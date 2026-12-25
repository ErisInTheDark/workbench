/*
 * WorkbenchDatabaseControllerOptions: construction inputs for the database lifecycle owner.
 * WorkbenchDatabaseRequestFailure: one rolled-back request that leaves the database lifecycle ready.
 * WorkbenchDatabaseFailure: stable controller failure carrying one bounded cause.
 * WorkbenchDatabaseController: owns the writer worker, the priority reader pool, the search worker and the delivery of the writer's
 *   history changes to it before each search call, their heap readings, named loops and per-request SQL time, the complete database lifecycle, step-sliced retention that
 *   stops waiting once aborted, slow writer-call and read reports, the running writer call, and one method per registered request
 *   (./workbench-database-requests).
 */
import type { Worker } from "node:worker_threads";
import type { CpuSampleProbe, LoopWorker } from "workbench-shared/process/cpu-profile";
import startBundledWorker from "../lib/bundled-worker";
import type {
    WorkbenchDatabaseQuery,
    WorkbenchDatabaseRow,
} from "workbench-shared/database/workbench-database-statements";
import type {
  WorkbenchStatsReadRequest, WorkbenchStatsSectionData,
} from "workbench-shared/workbench/stats/workbench-stats-contract";
import type { WorkbenchStoredStatsSection } from "./stats/WorkbenchStatsRepository.ts";
import type { WorkbenchGitClaimRename } from "../stats/git-claim-observation";
import type { WorkbenchProjectPersistence, WorkbenchProjectPreparation, WorkbenchProjectStartup } from "./project/workbench-project-persistence";
import { HistoryQueryError, type HistoryQuery } from "./history/history-query-contract";
import type { WorkbenchTranscriptRetentionCutoffs } from "./retention/WorkbenchTranscriptRetentionRepository.ts";
import type {
    WorkbenchDatabaseControllerState,
    WorkbenchDatabaseInventory,
    WorkbenchDatabaseRequest,
    WorkbenchDatabaseRequestPayload,
    WorkbenchDatabaseResponse,
    WorkbenchDatabaseWorkerMessage,
} from "./workbench-database-protocol";
import {
  getWorkbenchDatabaseCallDescription, getWorkbenchDatabaseReadClass, getWorkbenchDatabaseRequestOrdering, isWorkbenchDatabaseSearchRequest,
} from "./workbench-database-protocol";
import {
  workbenchDatabaseRequests,
  type WorkbenchDatabaseRequestArgs,
  type WorkbenchDatabaseRequestMethods,
  type WorkbenchDatabaseRequestName,
  type WorkbenchDatabaseRequestResult,
} from "./workbench-database-requests";
import WorkbenchDatabaseReadPool, { type WorkbenchDatabaseReader } from "./WorkbenchDatabaseReadPool";
import {
  formatWorkbenchDatabaseDiagnostic,
  type WorkbenchDatabaseDiagnosticEvent,
} from "workbench-shared/database/workbench-database-diagnostic";

/** Newly admitted assets may not be referenced yet; collection waits out this grace. */
const ASSET_ADMISSION_GRACE_MS = 3_600_000;
/** 1024 pages is about 4 MiB of file movement: short enough to keep each writer step well under a second. */
const RECLAIMED_PAGES_PER_STEP = 1_024;
/** Expired turns average ~240 items cascading through every item table (~20ms each on a real database), so ~0.3s a step. */
const EXPIRED_TURNS_PER_STEP = 16;
const SLOW_WRITER_CALL_MS = 1_000;
const SLOW_READ_MS = 1_000;
const DATABASE_PROBE_REQUESTS = 10;

/** Settles with the abort reason as soon as `signal` fires; the abandoned call keeps running and its outcome is dropped. */
function unlessAborted<T>(call: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return call;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    call.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export interface WorkbenchDatabaseControllerOptions {
  beforeMigration?: (backupPath: string) => void;
  onDiagnostic?: (diagnostic: WorkbenchDatabaseDiagnosticEvent) => void;
  prepareProjects?: (signal: AbortSignal) => Promise<WorkbenchProjectPreparation>;
  databasePath: string;
  workerUrl?: URL;
}

export class WorkbenchDatabaseFailure extends Error {
  override readonly name = "WorkbenchDatabaseFailure";
}

export class WorkbenchDatabaseRequestFailure extends Error {
  override readonly name = "WorkbenchDatabaseRequestFailure";
}

interface PendingRequest {
  resolve: (response: WorkbenchDatabaseResponse) => void;
  reject: (error: Error) => void;
}

interface DatabaseSuspension {
  admission: Promise<void>;
  closed: Promise<void>;
  release(): void;
  retire(): void;
}

// Registered requests become methods of the same name; the constructor installs them.
// dxlint-ignore es-no-empty-interface es-no-empty-object-type es-no-unsafe-declaration-merging -- constructor installs request methods
interface WorkbenchDatabaseController extends WorkbenchDatabaseRequestMethods {}

// dxlint-ignore es-no-unsafe-declaration-merging -- constructor installs request methods
class WorkbenchDatabaseController implements WorkbenchProjectPersistence {
  readonly #beforeMigration: WorkbenchDatabaseControllerOptions["beforeMigration"];
  readonly #onDiagnostic: WorkbenchDatabaseControllerOptions["onDiagnostic"];
  readonly #prepareProjects: WorkbenchDatabaseControllerOptions["prepareProjects"];
  #preparation: AbortController | null = null;
  #initialProjects: WorkbenchProjectStartup | null = null;
  readonly #databasePath: string;
  readonly #workerUrl: URL;
  readonly #worker: Worker;
  /** Pure reads run here by priority; until the pool is ready they fall back to the writer. */
  readonly #readers: WorkbenchDatabaseReadPool;
  /** Owns the history index and runs every search; spawned beside the writer, replaced after each close. */
  #search: Worker | null;
  #searchReady = false;
  /** Drains the writer's history changes into the search worker; each search call waits for the latest one. */
  #searchFreshness: Promise<void> = Promise.resolve();
  readonly #pending = new Map<number, PendingRequest>();
  /** Writer calls in flight, in posting order; a slow one names the work queued ahead of it. */
  readonly #writerQueue = new Map<number, { ahead: string; describe: (() => string) | null; name: string; postedAt: number }>();
  #writerSettledAt = Number.NEGATIVE_INFINITY;
  /** Settled calls and their worker SQL time per request since start; profiles read differences. */
  readonly #runs = new Map<string, { count: number; ms: number }>();
  /** Pool reads in flight, so a slow one can be named when it settles. */
  readonly #reads = new Map<number, { describe: (() => string) | null; name: string; postedAt: number; readClass: string }>();
  // Thread-state reads retain write-before-read ordering across the writer and reader pool.
  #threadStateWrite: Promise<void> = Promise.resolve();
  #nextRequestId = 1;
  #state: WorkbenchDatabaseControllerState = "starting";
  #failure: WorkbenchDatabaseFailure | null = null;
  #startPromise: Promise<WorkbenchDatabaseInventory> | null = null;
  #suspension: DatabaseSuspension | null = null;
  #termination: Promise<number> | null = null;

  constructor({
    beforeMigration,
    onDiagnostic,
    prepareProjects,
    databasePath,
    workerUrl = new URL("./workbench-database-worker.ts", import.meta.url),
  }: WorkbenchDatabaseControllerOptions) {
    this.#beforeMigration = beforeMigration;
    this.#onDiagnostic = onDiagnostic;
    this.#prepareProjects = prepareProjects;
    this.#databasePath = databasePath;
    this.#workerUrl = workerUrl;
    for (const name of Object.keys(workbenchDatabaseRequests) as WorkbenchDatabaseRequestName[]) {
      Object.defineProperty(this, name, { configurable: true, writable: true, value: (...args: readonly unknown[]) => this.#call(name, args) });
    }
    this.#worker = startBundledWorker(workerUrl);
    this.#search = this.#spawnSearch();
    this.#readers = new WorkbenchDatabaseReadPool({
      create: () => startBundledWorker(workerUrl),
      settle: response => this.#settle(response),
      fail: error => this.#fail(error),
    });
    this.#worker.on("message", (message: WorkbenchDatabaseWorkerMessage) => this.#receive(message));
    this.#worker.on("error", (error) => this.#fail(error));
    this.#worker.on("exit", (code) => {
      if (this.#state !== "closed" && this.#state !== "failed") {
        this.#fail(new Error(`Workbench database worker exited unexpectedly with code ${code}`));
      }
    });
  }

  get state() {
    return this.#state;
  }

  get failure() {
    return this.#failure;
  }

  assertReady() {
    if (this.#state === "ready") return;
    if (this.#failure) throw this.#failure;
    throw new WorkbenchDatabaseFailure(`Workbench database is not ready: ${this.#state}`);
  }

  /** Starts once; the first caller's `reportPhase` hears each startup stage, later callers share that start. */
  start(reportPhase?: (phase: string) => void): Promise<WorkbenchDatabaseInventory> {
    if (this.#failure) return Promise.reject(this.#failure);
    if (this.#state === "closed") return Promise.reject(new WorkbenchDatabaseFailure("Workbench database is closed"));
    if (this.#suspension) return this.#suspension.admission.then(() => this.start(reportPhase));
    this.#startPromise ??= (async () => {
      let projects: WorkbenchProjectPreparation | undefined;
      if (this.#prepareProjects) {
        reportPhase?.("project discovery");
        const preparation = new AbortController();
        this.#preparation = preparation;
        try {
          projects = await this.#prepareProjects(preparation.signal);
          preparation.signal.throwIfAborted();
        } finally { this.#preparation = null; }
      }
      reportPhase?.("worker");
      const response = await this.#request({
        type: "initialize", databasePath: this.#databasePath, acknowledgeMigration: !!this.#beforeMigration, projects,
      });
      if (response.type !== "ready") throw new WorkbenchDatabaseFailure(`Unexpected database startup response: ${response.type}`);
      this.#initialProjects = response.projects ?? null;
      reportPhase?.("readers");
      await Promise.all([this.#openReaders(), this.#openSearch()]);
      this.#state = "ready";
      return response.inventory;
    })().catch((error: unknown) => {
      this.#fail(error);
      throw this.#failure ?? error;
    });
    return this.#startPromise;
  }

  readInitialProjectCatalog() {
    this.assertReady();
    return this.#initialProjects;
  }

  async suspend() {
    if (!this.#suspension) await this.start();
    if (this.#suspension) return await this.#suspension.closed;
    let release!: () => void;
    let rejectAdmission!: (error: Error) => void;
    const admission = new Promise<void>((resolve, reject) => { release = resolve; rejectAdmission = reject; });
    // The node can retire an unused gate. Individual callers still receive its rejection.
    void admission.catch(() => {});
    this.#state = "suspended";
    const closed = Promise.all([this.#closeReaders(), this.#closeSearch()]).then(() => this.#request({ type: "suspend" })).then((response) => {
      if (response.type !== "suspended") throw new WorkbenchDatabaseFailure(`Unexpected database suspension response: ${response.type}`);
    }).catch((error: unknown) => {
      this.#fail(error);
      throw error;
    });
    this.#suspension = {
      admission, closed, release,
      retire: () => rejectAdmission(new WorkbenchDatabaseFailure("Database request retired by a Workbench reload; retry it.")),
    };
    await closed;
  }

  retireSuspendedAdmission() {
    this.#suspension?.retire();
  }

  async resume(restoreBackupPath?: string) {
    const suspension = this.#suspension;
    if (!suspension) {
      this.assertReady();
      return;
    }
    await suspension.closed;
    this.#state = "starting";
    this.#startPromise = this.#request({ type: "resume", restoreBackupPath }).then((response) => {
      if (response.type !== "ready") throw new WorkbenchDatabaseFailure(`Unexpected database resume response: ${response.type}`);
      return Promise.all([this.#openReaders(), this.#openSearch()]).then(() => response);
    }).then((response) => {
      this.#state = "ready";
      this.#failure = null;
      this.#suspension = null;
      suspension.release();
      return response.inventory;
    }).catch((error: unknown) => {
      if (error instanceof WorkbenchDatabaseRequestFailure) {
        this.#state = "suspended";
        this.#failure = new WorkbenchDatabaseFailure(error.message);
        suspension.release();
      } else {
        this.#fail(error);
      }
      throw error;
    });
    await this.#startPromise;
  }

  async abortPreparation() {
    if (this.#state === "closed") { await this.#termination; return; }
    this.#state = "closed";
    const error = new WorkbenchDatabaseFailure("Candidate database preparation was retired.");
    this.#preparation?.abort(error);
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    this.#suspension?.release();
    this.#suspension = null;
    await Promise.all([this.#readers.terminate(), this.#terminateSearch()]);
    await (this.#termination ??= this.#worker.terminate());
    try { await this.#startPromise; }
    catch (failure) { if (failure !== error && failure !== this.#failure) throw failure; }
  }

  // Bound like the generated request methods, so callers and narrowed ports can pull any data method off the controller.
  readonly query = async <Row extends WorkbenchDatabaseRow>(statement: WorkbenchDatabaseQuery<Row>): Promise<Row[]> => (
    await this.readRows(statement) as Row[]
  );

  /** Search reads the search worker's history index; every other history action runs on the reader pool. */
  readonly queryHistory = async (request: HistoryQuery) => {
    const result = request.action === "search" ? await this.searchHistory(request) : await this.readHistory(request);
    if (result.ok === false) throw new HistoryQueryError(result.error);
    return result.page;
  };

  readonly readStats = async <Section extends WorkbenchStoredStatsSection>(
    request: WorkbenchStatsReadRequest & { section: Section },
    now?: number,
    renames: readonly WorkbenchGitClaimRename[] = [],
    workbenchProjectId: string | null = null,
    /** Abandons the read while it still waits for a reader. */
    signal?: AbortSignal,
  ): Promise<WorkbenchStatsSectionData<Section>> => {
    const result = await this.#call("readStatsSection", [request, now, renames, workbenchProjectId], signal);
    if (result.section !== request.section) throw new WorkbenchDatabaseFailure(`Unexpected stats response: ${result.section}`);
    return result as WorkbenchStatsSectionData<Section>;
  };

  /**
   * Runs retention as a sequence of short atomic writer steps so queued writes (and the thread-state reads gated
   * behind them) interleave instead of waiting out the whole pass. `signal` stops between steps.
   */
  async runRetention(
    cutoffs: WorkbenchTranscriptRetentionCutoffs,
    proposalCacheCutoff: number,
    signal?: AbortSignal,
    readObservedThreadIds?: () => string[],
  ) {
    await this.start();
    const startedAt = performance.now();
    this.#report({
      source: "database", operation: "retention", phase: "pending", level: "info",
      detail: `results before ${cutoffs.resultCutoff}, transcripts before ${cutoffs.transcriptCutoff}`,
      elapsedMs: null, progress: null,
    });
    // An aborted pass stops waiting at once: a running step cannot be interrupted, but its result would be discarded.
    const step = <Name extends WorkbenchDatabaseRequestName>(name: Name, ...args: WorkbenchDatabaseRequestArgs<Name>) => {
      signal?.throwIfAborted();
      return unlessAborted(this.#call(name, args, signal), signal);
    };
    const expiredResults = await step("expireRetainedResults", { expiredAt: cutoffs.expiredAt, resultCutoff: cutoffs.resultCutoff });
    let expiredTurns = 0;
    for (;;) {
      // Observed threads are sampled per batch, so a thread opened mid-pass keeps its remaining turns.
      const expired = await step("expireRetainedTurns", {
        expiredAt: cutoffs.expiredAt, transcriptCutoff: cutoffs.transcriptCutoff,
        observedThreadIds: readObservedThreadIds?.() ?? cutoffs.observedThreadIds ?? [],
      }, EXPIRED_TURNS_PER_STEP);
      expiredTurns += expired;
      if (expired < EXPIRED_TURNS_PER_STEP) break;
    }
    const expiry = { expiredResults, expiredTurns };
    const createdBefore = cutoffs.expiredAt - ASSET_ADMISSION_GRACE_MS;
    let expiredAssets = 0;
    const candidates = await step("listOrphanAssetCandidates", createdBefore);
    for (const digest of candidates.length ? await step("listUnreachableAssets", candidates, createdBefore) : []) {
      if (await step("collectOrphanAsset", digest, createdBefore)) expiredAssets += 1;
    }
    const expiredProposalCaches = await step("evictProposalCaches", proposalCacheCutoff);
    const expiredClosedFeedback = await step("expireClosedFeedback", cutoffs.expiredAt);
    let fullCompaction = false;
    let reclaimedPages = 0;
    for (;;) {
      const reclamation = await step("reclaimDatabasePages", RECLAIMED_PAGES_PER_STEP);
      fullCompaction ||= reclamation.fullCompaction;
      reclaimedPages += reclamation.reclaimedPages;
      if (!reclamation.remainingFreePages || !reclamation.reclaimedPages) break;
    }
    const result = {
      ...expiry, expiredAssets, expiredProposalCaches, expiredClosedFeedback, fullCompaction, reclaimedPages,
    };
    this.#report({
      source: "database", operation: "retention", phase: "completed", level: "info",
      detail: `${result.expiredResults} results, ${result.expiredTurns} turns, ${result.expiredAssets} assets, ${result.expiredProposalCaches} proposal caches, ${result.expiredClosedFeedback} resolved or archived feedback reports, ${result.reclaimedPages} pages`,
      elapsedMs: performance.now() - startedAt, progress: null,
    });
    return result;
  }

  async close() {
    this.#preparation?.abort(new WorkbenchDatabaseFailure("Database project preparation was cancelled by closure."));
    if (this.#state === "closed") { await this.#termination; return; }
    if (this.#suspension) {
      try { await this.#suspension.closed; }
      catch (error) {
        if (!this.#failure) throw error;
        // The suspension caller owns this failure; close still terminates its worker.
      }
    }
    if (this.#state === "starting" && this.#startPromise) {
      try { await this.#startPromise; }
      catch (error) {
        if (error !== this.#failure) throw error;
        // Startup already reported this failure. Close still owns worker cleanup.
      }
    }
    if (this.#state === "starting" && this.#startPromise === null) {
      this.#state = "closed";
      await Promise.all([this.#readers.terminate(), this.#terminateSearch()]);
      await (this.#termination ??= this.#worker.terminate());
      return;
    }
    if (this.#state === "failed") {
      await Promise.all([this.#closeReaders(), this.#terminateSearch()]);
      await (this.#termination ??= this.#worker.terminate());
      this.#state = "closed";
      return;
    }
    await Promise.all([this.#closeReaders(), this.#closeSearch()]);
    const response = await this.#request({ type: "close" });
    if (response.type !== "closed") throw new WorkbenchDatabaseFailure(`Unexpected database close response: ${response.type}`);
    this.#state = "closed";
    this.#suspension?.release();
    this.#suspension = null;
    await (this.#termination ??= this.#worker.terminate());
  }

  /** Each worker's own V8 heap; these sit outside the main thread's heap figures. `null` when a worker is not running. */
  async readWorkerHeaps() {
    const read = async (worker: Worker | null) => {
      if (!worker) return null;
      const { used_heap_size: used, total_heap_size: total } = await worker.getHeapStatistics();
      return { used, total };
    };
    const [writer, readers, search] = await Promise.all([
      read(this.#state === "closed" || this.#state === "failed" ? null : this.#worker),
      this.#readers.heaps(),
      read(this.#searchReady ? this.#search : null),
    ]);
    return { writer, readers, search };
  }

  /** Each running worker, named for CPU profile loop shares. */
  loopWorkers(): LoopWorker[] {
    return [
      ...this.#state === "closed" || this.#state === "failed" ? [] : [{ name: "database writer", worker: this.#worker }],
      ...this.#readers.readers.map((worker, index) => ({ name: `database reader ${index + 1}`, worker })),
      ...this.#searchReady && this.#search ? [{ name: "database search", worker: this.#search }] : [],
    ];
  }

  #spawnSearch() {
    const worker = startBundledWorker(this.#workerUrl);
    worker.on("message", (message: WorkbenchDatabaseWorkerMessage) => this.#receive(message));
    worker.on("error", (error) => this.#fail(error));
    worker.on("exit", (code) => {
      // Closing and termination detach the worker first; any other exit loses the index every search needs.
      if (this.#search === worker && this.#state !== "closed" && this.#state !== "failed") {
        this.#fail(new Error(`Workbench database search worker exited unexpectedly with code ${code}`));
      }
    });
    return worker;
  }

  async #openSearch() {
    if (this.#searchReady) return;
    const worker = this.#search ??= this.#spawnSearch();
    const response = await this.#request({ type: "initializeSearch", databasePath: this.#databasePath }, worker);
    if (response.type !== "ready") throw new WorkbenchDatabaseFailure(`Unexpected database search worker startup response: ${response.type}`);
    this.#searchReady = true;
  }

  /** Calls already posted finish first: the worker answers in order and closes on the close request. */
  async #closeSearch() {
    const worker = this.#search;
    if (!worker || !this.#searchReady) return await this.#terminateSearch();
    this.#search = null;
    this.#searchReady = false;
    const response = await this.#request({ type: "close" }, worker);
    if (response.type !== "closed") throw new WorkbenchDatabaseFailure(`Unexpected database search worker close response: ${response.type}`);
  }

  async #terminateSearch() {
    const worker = this.#search;
    this.#search = null;
    this.#searchReady = false;
    await worker?.terminate();
  }

  /**
   * The writer's change log marks every committed change to searchable text; moving those marks into the search worker before a
   * search call lets the search see every write committed before it. Chained, so marks reach the worker in drain order.
   */
  #freshenSearch() {
    const fresh = this.#searchFreshness.catch(() => {}).then(async () => {
      const drained = await this.#request({ type: "call", name: "drainHistoryChanges", args: [] });
      if (drained.type !== "result") throw new WorkbenchDatabaseFailure(`Unexpected drainHistoryChanges response: ${drained.type}`);
      const keys = drained.result as WorkbenchDatabaseRequestResult<"drainHistoryChanges">;
      if (keys.length) await this.#request({ type: "call", name: "applyHistoryChanges", args: [keys] });
    });
    this.#searchFreshness = fresh;
    return fresh;
  }

  async #openReaders() {
    await this.#readers.open(async (reader) => {
      const response = await this.#request({ type: "initializeReader", databasePath: this.#databasePath }, reader);
      if (response.type !== "ready") throw new WorkbenchDatabaseFailure(`Unexpected database reader startup response: ${response.type}`);
    });
  }

  async #closeReaders() {
    await this.#readers.close(async (reader) => {
      const response = await this.#request({ type: "close" }, reader);
      if (response.type !== "closed") throw new WorkbenchDatabaseFailure(`Unexpected database reader close response: ${response.type}`);
    });
  }

  /** One registered request: its local answer when it has one, otherwise a worker round trip once the database is started. */
  async #call<Name extends WorkbenchDatabaseRequestName>(
    name: Name, args: WorkbenchDatabaseRequestArgs<Name> | readonly unknown[], signal?: AbortSignal,
  ): Promise<WorkbenchDatabaseRequestResult<Name>> {
    const definition = workbenchDatabaseRequests[name] as { local?: (...args: readonly unknown[]) => { value: unknown } | undefined };
    const local = definition.local?.(...args);
    if (local) return local.value as WorkbenchDatabaseRequestResult<Name>;
    await this.start();
    const request = { type: "call", name, args } as const;
    if (isWorkbenchDatabaseSearchRequest(request)) await this.#freshenSearch();
    const response = await this.#request(request, undefined, signal);
    if (response.type !== "result") throw new WorkbenchDatabaseFailure(`Unexpected ${name} response: ${response.type}`);
    return response.result as WorkbenchDatabaseRequestResult<Name>;
  }

  /** `signal` abandons a read that is still queued for a reader; anything already running finishes. */
  async #request(request: WorkbenchDatabaseRequestPayload, target?: WorkbenchDatabaseReader, signal?: AbortSignal): Promise<WorkbenchDatabaseResponse> {
    const precedingThreadStateWrite = this.#threadStateWrite;
    if (this.#suspension && request.type !== "suspend" && request.type !== "resume"
      && request.type !== "close" && request.type !== "initializeReader" && request.type !== "initializeSearch") {
      await this.#suspension.admission;
    }
    const ordering = getWorkbenchDatabaseRequestOrdering(request);
    if (ordering === "threadStateRead") await precedingThreadStateWrite;
    if (this.#state === "failed") return Promise.reject(this.#failure);
    if (this.#state === "closed") return Promise.reject(new WorkbenchDatabaseFailure("Workbench database is closed"));
    const readClass = getWorkbenchDatabaseReadClass(request);
    const searchWorker = !target && request.type === "call" && isWorkbenchDatabaseSearchRequest(request) ? this.#search : undefined;
    if (searchWorker === null || (searchWorker && !this.#searchReady)) {
      return Promise.reject(new WorkbenchDatabaseFailure("Workbench database search worker is not running."));
    }
    const id = this.#nextRequestId++;
    const response = new Promise<WorkbenchDatabaseResponse>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      const message = { ...request, id } satisfies WorkbenchDatabaseRequest;
      if (target) target.postMessage(message);
      else if (searchWorker && request.type === "call") {
        this.#reads.set(id, {
          describe: getWorkbenchDatabaseCallDescription(request), name: request.name, postedAt: performance.now(), readClass: "search",
        });
        searchWorker.postMessage(message);
      } else if (readClass && this.#readers.ready) {
        if (request.type === "call") this.#reads.set(id, {
          describe: getWorkbenchDatabaseCallDescription(request), name: request.name, postedAt: performance.now(), readClass,
        });
        this.#readers.run(message, readClass, {
          signal,
          abandon: (reason) => {
            this.#pending.delete(id);
            this.#reads.delete(id);
            reject(reason instanceof Error ? reason : new Error("Database read was abandoned."));
          },
        });
      } else {
        if (request.type === "call") this.#writerQueue.set(id, {
          ahead: this.#describeWriterQueue(), describe: getWorkbenchDatabaseCallDescription(request), name: request.name, postedAt: performance.now(),
        });
        this.#worker.postMessage(message);
      }
    });
    if (ordering === "threadStateWrite") this.#threadStateWrite = response.then(() => undefined, () => undefined);
    return await response;
  }

  #settle(response: WorkbenchDatabaseResponse) {
    const pending = this.#pending.get(response.id);
    if (!pending) return;
    if (response.type === "migrationCheckpoint") {
      try {
        if (!this.#beforeMigration) throw new Error("Database requested an unowned migration checkpoint.");
        this.#beforeMigration(response.backupPath);
        this.#worker.postMessage({ id: response.id, type: "acknowledgeMigration" } satisfies WorkbenchDatabaseRequest);
      } catch (error) {
        this.#fail(error);
      }
      return;
    }
    this.#pending.delete(response.id);
    this.#reportSlowWriterCall(response.id, response.type === "result" ? response.runMs : undefined);
    this.#reportSlowRead(response.id, response.type === "result" ? response.runMs : undefined);
    if (response.type === "requestFailure") {
      pending.reject(new WorkbenchDatabaseRequestFailure(response.message));
      return;
    }
    if (response.type === "fatalFailure") {
      const failure = new WorkbenchDatabaseFailure(response.message);
      pending.reject(failure);
      this.#fail(failure);
      return;
    }
    pending.resolve(response);
  }

  /** The writer call running now and for how long, or null when the writer is idle. */
  describeRunningWrite() {
    const running = this.#writerQueue.values().next();
    if (running.done) return null;
    const startedAt = Math.max(running.value.postedAt, this.#writerSettledAt);
    return `${running.value.name} for ${((performance.now() - startedAt) / 1_000).toFixed(1)}s`;
  }

  /** Counts of writer calls still queued, most frequent first: what a newly posted call waits behind. */
  #describeWriterQueue() {
    if (!this.#writerQueue.size) return "";
    const counts = new Map<string, number>();
    for (const { name } of this.#writerQueue.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
    return `${this.#writerQueue.size} writes: ${[...counts].sort((left, right) => right[1] - left[1]).slice(0, 5)
      .map(([name, count]) => `${name}x${count}`).join(", ")}`;
  }

  /**
   * Writes share one worker, so a caller that waited (a steer's admission write) is named with what held it. The writer runs
   * calls one at a time in order, so a call's own run began when it was posted or when the call before it settled. That
   * span also counts message hops and this event loop being busy; the worker's own `sqlMs` separates slow SQL from those.
   */
  #reportSlowWriterCall(id: number, sqlMs: number | undefined) {
    const call = this.#writerQueue.get(id);
    if (!call) return;
    this.#writerQueue.delete(id);
    this.#recordRun(`writer ${call.name}`, sqlMs);
    const settledAt = performance.now();
    const ranMs = settledAt - Math.max(call.postedAt, this.#writerSettledAt);
    this.#writerSettledAt = settledAt;
    const elapsedMs = settledAt - call.postedAt;
    if (elapsedMs < SLOW_WRITER_CALL_MS) return;
    const seconds = (ms: number) => `${(ms / 1_000).toFixed(1)}s`;
    const inside = [sqlMs === undefined ? null : `sql ${seconds(sqlMs)}`, call.describe?.() ?? null].filter(Boolean).join("; ");
    const ran = `ran ${seconds(ranMs)}${inside ? ` (${inside})` : ""}`;
    this.#report({
      source: "database", operation: `writer ${call.name}`, phase: "completed", level: "warn",
      detail: call.ahead ? `${ran}, queued behind ${call.ahead}` : `${ran}, nothing queued ahead`, elapsedMs, progress: null,
    });
  }

  /**
   * Reads run beside the writer, so a slow one names itself rather than what it queued behind. Its span includes waiting
   * for a free reader and this event loop taking the reply; `sqlMs` separates the reader's own work from both.
   */
  #reportSlowRead(id: number, sqlMs: number | undefined) {
    const read = this.#reads.get(id);
    if (!read) return;
    this.#reads.delete(id);
    this.#recordRun(`${read.readClass} reader ${read.name}`, sqlMs);
    const elapsedMs = performance.now() - read.postedAt;
    if (elapsedMs < SLOW_READ_MS) return;
    const inside = [`${read.readClass} reader`, sqlMs === undefined ? null : `sql ${(sqlMs / 1_000).toFixed(1)}s`, read.describe?.() ?? null];
    this.#report({
      source: "database", operation: `reader ${read.name}`, phase: "completed", level: "warn",
      detail: inside.filter(Boolean).join("; "), elapsedMs, progress: null,
    });
  }

  #recordRun(label: string, sqlMs: number | undefined) {
    const run = this.#runs.get(label) ?? { count: 0, ms: 0 };
    run.count += 1;
    run.ms += sqlMs ?? 0;
    this.#runs.set(label, run);
  }

  /** Worker time each request spent in its own SQL during a CPU profile, heaviest first. */
  readonly runProbe: CpuSampleProbe = () => {
    const before = new Map([...this.#runs].map(([label, run]) => [label, { ...run }]));
    return () => {
      const spent = [...this.#runs].map(([label, run]) => ({
        label, count: run.count - (before.get(label)?.count ?? 0), ms: run.ms - (before.get(label)?.ms ?? 0),
      })).filter(run => run.count > 0).sort((left, right) => right.ms - left.ms);
      if (!spent.length) return [];
      return [
        "database work by request (worker sql time, calls):",
        ...spent.slice(0, DATABASE_PROBE_REQUESTS).map(run => `  ${run.ms.toFixed(0).padStart(7)}ms ${String(run.count).padStart(5)}x ${run.label}`),
      ];
    };
  };

  #receive(message: WorkbenchDatabaseWorkerMessage) {
    if (message.type !== "diagnostic") {
      this.#settle(message);
      return;
    }
    this.#report(message.diagnostic);
  }

  #report(diagnostic: WorkbenchDatabaseDiagnosticEvent) {
    const line = formatWorkbenchDatabaseDiagnostic(diagnostic);
    if (diagnostic.level === "warn") console.warn(line);
    else console.info(line);
    this.#onDiagnostic?.(diagnostic);
  }

  #fail(error: unknown) {
    if (this.#state === "failed" || this.#state === "closed") return;
    const message = error instanceof Error ? error.message : String(error);
    this.#failure = error instanceof WorkbenchDatabaseFailure ? error : new WorkbenchDatabaseFailure(message.slice(0, 1_000));
    this.#state = "failed";
    this.#preparation?.abort(this.#failure);
    this.#suspension?.release();
    this.#suspension = null;
    void this.#readers.terminate();
    void this.#terminateSearch();
    for (const pending of this.#pending.values()) pending.reject(this.#failure);
    this.#pending.clear();
    this.#writerQueue.clear();
    this.#reads.clear();
  }
}

export default WorkbenchDatabaseController;
