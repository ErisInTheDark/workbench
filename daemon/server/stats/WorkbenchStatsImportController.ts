/*
 * Keywords: stats, import, reconciliation, cancellation, durable writes.
 * Exports:
 * - WorkbenchStatsImportControllerOptions: SQLite queues, usage hydration, Git hydration, clock, and scheduler ports. Keywords: stats, import, lifecycle.
 * - default WorkbenchStatsImportController: own one resumable background import run, ending with paced turn work recording. Keywords: stats, import, controller, progress.
 */
import { randomUUID } from "node:crypto";
import type { WorkbenchHarness } from "workbench-shared/types";
import {
  EMPTY_WORKBENCH_STATS_IMPORT_PROGRESS,
  type WorkbenchStatsImportProgress,
} from "workbench-shared/workbench/stats/workbench-stats-contract";
import type {
  WorkbenchGitClaimImportCandidate,
  WorkbenchGitClaimImportDiscovery,
  WorkbenchGitClaimImportSettlement,
  WorkbenchStatsUsageImportCandidate,
  WorkbenchStatsUsageImportSettlement,
} from "../database/stats/WorkbenchStatsImportRepository";
import type { TurnWorkProgress } from "../database/stats/WorkbenchTurnWorkRepository";

export interface WorkbenchStatsImportControllerOptions {
  claims: {
    reconcile?(signal: AbortSignal): Promise<void>;
    discover(): Promise<{ candidates: WorkbenchGitClaimImportDiscovery[]; unsupported: number }>;
    hydrate(candidate: WorkbenchGitClaimImportCandidate): Promise<string[]>;
  };
  database: {
    addStatsClaimDiscoveries(runId: string, discoveries: WorkbenchGitClaimImportDiscovery[], now: number): Promise<WorkbenchStatsImportProgress>;
    beginStatsImport(runId: string, harnesses: WorkbenchHarness[], now: number): Promise<WorkbenchStatsImportProgress>;
    claimStatsClaimImport(runId: string, now: number): Promise<WorkbenchGitClaimImportCandidate | null>;
    claimStatsUsageImport(runId: string, harnesses: WorkbenchHarness[], now: number): Promise<WorkbenchStatsUsageImportCandidate | null>;
    readStatsImportProgress(state: WorkbenchStatsImportProgress["state"], revision: number, unsupported: number): Promise<WorkbenchStatsImportProgress>;
    recordTurnWork(after: number, maxTurns: number, now: number): Promise<TurnWorkProgress>;
    repairStatsAttributions(now: number, threadId?: string | null): Promise<object>;
    settleStatsClaimImport(runId: string, candidate: WorkbenchGitClaimImportCandidate, settlement: WorkbenchGitClaimImportSettlement, now: number): Promise<WorkbenchStatsImportProgress>;
    settleStatsUsageImport(runId: string, candidate: WorkbenchStatsUsageImportCandidate, settlement: WorkbenchStatsUsageImportSettlement, now: number): Promise<WorkbenchStatsImportProgress>;
  };
  harnesses: {
    hydrateUsage(candidate: WorkbenchStatsUsageImportCandidate): Promise<{ state: "completed" | "unavailable" }>;
    listUsageHydrationHarnesses(): Promise<WorkbenchHarness[]>;
  };
  createRunId?: () => string;
  now?: () => number;
  reportFailure?: (error: unknown) => void;
  yieldToEventLoop?: () => Promise<void>;
}

const PUBLISH_BATCH_SIZE = 25;
const TURN_WORK_BATCH_SIZE = 8;

export default class WorkbenchStatsImportController {
  private readonly lifetime = new AbortController();
  private pendingWrite: Promise<unknown> | null = null;
  private readonly listeners = new Set<(progress: WorkbenchStatsImportProgress) => void>();
  private progress: WorkbenchStatsImportProgress = EMPTY_WORKBENCH_STATS_IMPORT_PROGRESS;
  private revision = 0;
  private starting: Promise<WorkbenchStatsImportProgress> | null = null;
  private recordingTurnWork: Promise<void> | null = null;
  /** Storage position every turn up to which is recorded, expired, or beyond measuring. */
  private turnWorkFloor = 0;
  private unsupportedClaimCheckpoints = 0;
  private worker: Promise<void> | null = null;

  constructor(private readonly options: WorkbenchStatsImportControllerOptions) {}

  private get active() { return !this.lifetime.signal.aborted; }

  subscribe(listener: (progress: WorkbenchStatsImportProgress) => void) {
    this.listeners.add(listener);
    listener(this.progress);
    return () => this.listeners.delete(listener);
  }

  getProgress() {
    return this.progress;
  }

  hasPendingWork() { return Boolean(this.starting || this.worker || this.pendingWrite); }

  start(): Promise<WorkbenchStatsImportProgress> {
    if (!this.active) return Promise.reject(new Error("Workbench stats importer is disposed."));
    if (this.worker) return Promise.resolve(this.progress);
    if (this.starting) return this.starting;
    const starting = this.begin().finally(() => {
      if (this.starting === starting) this.starting = null;
    });
    this.starting = starting;
    return starting;
  }

  async dispose() {
    this.lifetime.abort();
    this.listeners.clear();
    // The worker includes expendable reads. Only an issued mutation is a durability barrier.
    await this.pendingWrite;
  }

  private async write<T>(operation: () => Promise<T>): Promise<T> {
    const pending = operation();
    this.pendingWrite = pending;
    try {
      return await pending;
    } finally {
      if (this.pendingWrite === pending) this.pendingWrite = null;
    }
  }

  private async begin() {
    const runId = (this.options.createRunId ?? randomUUID)();
    const harnesses = await this.options.harnesses.listUsageHydrationHarnesses();
    if (!this.active) return this.progress;
    const progress = await this.write(() => this.options.database.beginStatsImport(runId, harnesses, this.now()));
    if (!this.active) return this.progress;
    this.install(progress, "running");
    if (!this.active) return this.progress;
    this.worker = this.run(runId, harnesses)
      .catch((error) => {
        this.options.reportFailure?.(error);
        if (this.active) this.install(this.progress, "complete");
      })
      .finally(() => { this.worker = null; });
    return this.progress;
  }

  private async run(runId: string, harnesses: WorkbenchHarness[]) {
    try {
      await this.options.claims.reconcile?.(this.lifetime.signal);
    } catch (error) {
      if (error !== this.lifetime.signal.reason) this.options.reportFailure?.(error);
    }
    if (!this.active) return;
    await this.write(() => this.options.database.repairStatsAttributions(this.now()));
    if (!this.active) return;
    try {
      const discovery = await this.options.claims.discover();
      if (!this.active) return;
      this.unsupportedClaimCheckpoints = discovery.unsupported;
      await this.write(() => this.options.database.addStatsClaimDiscoveries(runId, discovery.candidates, this.now()));
    } catch (error) {
      this.options.reportFailure?.(new Error(`claim history discovery failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    let preferClaims = true;
    let settled = 0;
    while (this.active) {
      const claimCandidate = preferClaims ? await this.write(() => this.options.database.claimStatsClaimImport(runId, this.now())) : null;
      if (!this.active) return;
      const usageCandidate = claimCandidate ? null : await this.write(() => this.options.database.claimStatsUsageImport(runId, harnesses, this.now()));
      if (!this.active) return;
      const fallbackClaim = claimCandidate || usageCandidate ? null : await this.write(() => this.options.database.claimStatsClaimImport(runId, this.now()));
      if (!this.active) return;
      const candidate = claimCandidate ?? usageCandidate ?? fallbackClaim;
      if (!candidate) break;
      let progress: WorkbenchStatsImportProgress;
      if (candidate.kind === "claims") {
        let settlement: WorkbenchGitClaimImportSettlement;
        try {
          settlement = { paths: await this.options.claims.hydrate(candidate), state: "completed" };
        } catch (error) {
          if (!this.active) {
            this.options.reportFailure?.(error);
            return;
          }
          settlement = { error: error instanceof Error ? error.message : String(error), state: "failed" };
        }
        if (!this.active) return;
        progress = await this.write(() => this.options.database.settleStatsClaimImport(runId, candidate, settlement, this.now()));
      } else {
        let settlement: WorkbenchStatsUsageImportSettlement;
        try {
          settlement = await this.options.harnesses.hydrateUsage(candidate);
        } catch (error) {
          if (!this.active) {
            this.options.reportFailure?.(error);
            return;
          }
          settlement = { error: error instanceof Error ? error.message : String(error), state: "failed" };
        }
        if (!this.active) return;
        progress = await this.write(() => this.options.database.settleStatsUsageImport(runId, candidate, settlement, this.now()));
        if (!this.active) return;
        if (settlement.state !== "failed") await this.write(() => this.options.database.repairStatsAttributions(this.now(), candidate.threadId));
      }
      if (!this.active) return;
      settled += 1;
      preferClaims = !preferClaims;
      if (settled % PUBLISH_BATCH_SIZE === 0 || progress.recentFailures.length > this.progress.recentFailures.length) {
        this.install(progress, "running");
      }
      await this.yield();
    }
    await this.recordTurnWork();
    if (this.active) {
      this.install(await this.options.database.readStatsImportProgress(
        "complete",
        ++this.revision,
        this.unsupportedClaimCheckpoints,
      ), "complete");
    }
  }

  /**
   * Records the work of every ended turn that still lacks it, a few turns per writer hold; callers share one walk.
   * Turn work is measured from items retention will delete, and run statistics read nothing else.
   */
  recordTurnWork(): Promise<void> {
    if (!this.active) return Promise.resolve();
    this.recordingTurnWork ??= this.walkTurnWork().finally(() => { this.recordingTurnWork = null; });
    return this.recordingTurnWork;
  }

  private async walkTurnWork() {
    let cursor = this.turnWorkFloor;
    let firstLive: number | null = null;
    while (this.active) {
      const step = await this.write(() => this.options.database.recordTurnWork(cursor, TURN_WORK_BATCH_SIZE, this.now()));
      firstLive ??= step.firstLive;
      cursor = step.cursor;
      if (step.done) {
        // The next walk resumes before the oldest turn still running, so its work is recorded once it ends.
        this.turnWorkFloor = firstLive === null ? cursor : firstLive - 1;
        return;
      }
      await this.yield();
    }
  }

  private yield() {
    return (this.options.yieldToEventLoop ?? (() => new Promise<void>((resolve) => setImmediate(resolve))))();
  }

  private install(progress: WorkbenchStatsImportProgress, state: WorkbenchStatsImportProgress["state"]) {
    if (!this.active) return;
    this.revision += 1;
    this.progress = {
      ...progress,
      revision: this.revision,
      state,
      unsupportedClaimCheckpoints: this.unsupportedClaimCheckpoints,
    };
    for (const listener of this.listeners) listener(this.progress);
  }

  private now() {
    return (this.options.now ?? Date.now)();
  }
}
