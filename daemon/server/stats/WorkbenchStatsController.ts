/*
 * Exports:
 * - WorkbenchStatsControllerOptions: database, harness, rename, tool catalogue, and warning ports.
 * - default WorkbenchStatsController: own imports, capture (including proposal sizes for run weights), agent feedback with change listeners and untriaged reads, streamed per-section stats observations (rename-aware claims, tool prompt cost, import status), one-shot tool and run reads for the CLI, limit history under each source's own account, refresh, failures, and disposal.
 */
import type {
  WorkbenchAccountIdentity, WorkbenchAccountLimits, WorkbenchRateLimitSnapshot, WorkbenchRateLimitWindow,
} from "workbench-shared/workbench/provider/provider-account";
import type { WorkbenchProviderObservation } from "workbench-shared/workbench/provider/provider-observation";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type WorkbenchProviderDispatcher from "../providers/WorkbenchProviderDispatcher";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import type { WorkbenchHarness } from "workbench-shared/types";
import type {
  WorkbenchStatsRange, WorkbenchStatsReadRequest, WorkbenchStatsResponse, WorkbenchStatsSectionData,
} from "workbench-shared/workbench/stats/workbench-stats-contract";
import type { WorkbenchRateLimitObservation, WorkbenchStoredStatsSection } from "../database/stats/WorkbenchStatsRepository.ts";
import type WorkbenchToolCatalogueTokens from "./WorkbenchToolCatalogueTokens.ts";
import type { WorkbenchToolPromptCost } from "./WorkbenchToolCatalogueTokens.ts";
import type { WorkbenchClaimedRoot } from "../database/stats/WorkbenchClaimStatsRepository.ts";
import type { WorkbenchUntriagedFeedback, WorkbenchUntriagedFeedbackRequest } from "../database/stats/WorkbenchFeedbackRepository.ts";
import type { WorkbenchGitClaimRename, WorkbenchGitClaimSnapshot, WorkbenchGitProposalSizeSnapshot } from "./git-claim-observation.ts";
import WorkbenchStatsImportController, { type WorkbenchStatsImportControllerOptions } from "./WorkbenchStatsImportController.ts";
import type WorkbenchClaimRenameController from "./WorkbenchClaimRenameController.ts";
import type { WorkbenchClaimRenameRead } from "./WorkbenchClaimRenameController.ts";
import WorkbenchStatsObservation, { type WorkbenchStatsInvalidation, type WorkbenchStatsObservationState } from "./WorkbenchStatsObservation.ts";
import type { WorkbenchClaimStatsRequest, WorkbenchClaimStatsResponse } from "workbench-shared/workbench/stats/workbench-stats-claims-contract";
import type {
  WorkbenchFeedbackReadRequest, WorkbenchFeedbackReadResponse, WorkbenchFeedbackRecord, WorkbenchFeedbackState,
} from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";

export interface WorkbenchStatsControllerOptions {
  renames?: Pick<WorkbenchClaimRenameController, "read" | "dispose">;
  claims: WorkbenchStatsImportControllerOptions["claims"];
  database: {
    addStatsClaimDiscoveries: WorkbenchStatsImportControllerOptions["database"]["addStatsClaimDiscoveries"];
    beginStatsImport: import("./WorkbenchStatsImportController").WorkbenchStatsImportControllerOptions["database"]["beginStatsImport"];
    claimStatsClaimImport: WorkbenchStatsImportControllerOptions["database"]["claimStatsClaimImport"];
    claimStatsUsageImport: WorkbenchStatsImportControllerOptions["database"]["claimStatsUsageImport"];
    readStatsImportProgress: import("./WorkbenchStatsImportController").WorkbenchStatsImportControllerOptions["database"]["readStatsImportProgress"];
    readStats(
      request: WorkbenchStatsReadRequest & { section: WorkbenchStoredStatsSection }, now?: number, renames?: readonly WorkbenchGitClaimRename[], workbenchProjectId?: string | null,
      /** Abandons the read while it still waits for a database reader. */
      signal?: AbortSignal,
    ): Promise<WorkbenchStatsResponse>;
    readStatsClaimedRoots(projectIds: readonly string[] | null, range: WorkbenchStatsRange | "all", now?: number): Promise<WorkbenchClaimedRoot[]>;
    readClaimStats(request: WorkbenchClaimStatsRequest, now?: number, renames?: readonly WorkbenchGitClaimRename[]): Promise<WorkbenchClaimStatsResponse>;
    readFeedback(request: WorkbenchFeedbackReadRequest): Promise<WorkbenchFeedbackReadResponse>;
    readUntriagedFeedback(request: WorkbenchUntriagedFeedbackRequest): Promise<WorkbenchUntriagedFeedback>;
    setFeedbackState(ids: readonly number[], state: WorkbenchFeedbackState): Promise<number>;
    recordFeedback(entry: WorkbenchFeedbackRecord): Promise<number>;
    recordStatsClaimSnapshot(snapshot: WorkbenchGitClaimSnapshot): Promise<void>;
    recordStatsProposalSizes(snapshot: WorkbenchGitProposalSizeSnapshot): Promise<void>;
    recordStatsRateLimits(observation: WorkbenchRateLimitObservation): Promise<void>;
    recordTurnWork: WorkbenchStatsImportControllerOptions["database"]["recordTurnWork"];
    repairStatsAttributions: WorkbenchStatsImportControllerOptions["database"]["repairStatsAttributions"];
    settleStatsClaimImport: WorkbenchStatsImportControllerOptions["database"]["settleStatsClaimImport"];
    settleStatsUsageImport: WorkbenchStatsImportControllerOptions["database"]["settleStatsUsageImport"];
  };
  harnesses: {
    hydrateUsage: import("./WorkbenchStatsImportController").WorkbenchStatsImportControllerOptions["harnesses"]["hydrateUsage"];
    listUsageHydrationHarnesses: import("./WorkbenchStatsImportController").WorkbenchStatsImportControllerOptions["harnesses"]["listUsageHydrationHarnesses"];
  };
  providers: Pick<WorkbenchProviderDispatcher, "get">;
  log?: ProcessLogPort;
  /** The project that owns wb feedback; null means the catalogue lost the Workbench checkout. */
  resolveWorkbenchProjectId?(): Promise<string | null>;
  /** Always-on prompt cost per wb tool; absent leaves the tools section with calls only. */
  toolCatalogue?: Pick<WorkbenchToolCatalogueTokens, "read">;
}

function rateWindow(candidate: WorkbenchRateLimitWindow | null) {
  if (!candidate || !Number.isFinite(candidate.usedPercent)) return null;
  return {
    durationMinutes: typeof candidate.windowDurationMins === "number" && Number.isFinite(candidate.windowDurationMins)
      ? Math.max(0, candidate.windowDurationMins)
      : null,
    resetsAt: typeof candidate.resetsAt === "number" && Number.isFinite(candidate.resetsAt)
      ? Math.max(0, candidate.resetsAt * 1_000)
      : null,
    usedPercent: Math.min(100, Math.max(0, candidate.usedPercent)),
  };
}

function rateSnapshot(candidate: WorkbenchRateLimitSnapshot, fallbackId = "default") {
  return {
    limitId: typeof candidate.limitId === "string" && candidate.limitId.trim() ? candidate.limitId : fallbackId,
    limitName: typeof candidate.limitName === "string" && candidate.limitName.trim() ? candidate.limitName : null,
    primary: rateWindow(candidate.primary),
    secondary: rateWindow(candidate.secondary),
    tertiary: rateWindow(candidate.tertiary ?? null),
  };
}

function responseRateSnapshots(candidate: WorkbenchAccountLimits) {
  const byId = candidate.rateLimitsByLimitId;
  const snapshots = byId
    ? Object.entries(byId).flatMap(([id, value]) => {
      return [rateSnapshot(value, id)];
    })
    : [];
  const primary = rateSnapshot(candidate.rateLimits);
  if (primary && !snapshots.some(({ limitId }) => limitId === primary.limitId)) snapshots.push(primary);
  return snapshots;
}

export default class WorkbenchStatsController {
  private active = true;
  private failures: Array<{ harness: string | null; message: string; source: "capture" | "refresh" }> = [];
  private toolCatalogueFailure: string | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly importer: WorkbenchStatsImportController;
  private readonly observations = new Set<WorkbenchStatsObservation>();
  private readonly feedbackListeners = new Set<() => void>();
  private readonly stopImportInvalidation: () => void;
  /** The account each provider's latest limits read reported. */
  private readonly accounts = new Map<WorkbenchHarness, WorkbenchAccountIdentity | null>();
  /** Providers whose account changed since their latest limits read. */
  private readonly switchingAccounts = new Set<WorkbenchHarness>();

  constructor(private readonly options: WorkbenchStatsControllerOptions) {
    this.importer = new WorkbenchStatsImportController({
      claims: options.claims,
      database: options.database,
      harnesses: options.harnesses,
      reportFailure: (error) => {
        this.reportFailure(
          null,
          `history import stopped: ${error instanceof Error ? error.message : String(error)}`,
          "capture",
        );
      },
    });
    // Imported usage refreshes cheaply as it lands; claim history is re-walked once the import settles.
    let importState = this.importer.getProgress().state;
    this.stopImportInvalidation = this.importer.subscribe((progress) => {
      const settled = importState === "running" && progress.state !== "running";
      importState = progress.state;
      this.invalidate("import");
      if (settled) this.invalidate("claims");
    });
  }

  start() {
    void this.importer.start().catch((error) => {
      this.reportCaptureFailure(null, "history import startup", error);
    });
  }

  startImport() { return this.importer.start(); }
  subscribeImportProgress(listener: Parameters<WorkbenchStatsImportController["subscribe"]>[0]) {
    return this.importer.subscribe(listener);
  }

  observeClaimSnapshot(snapshot: WorkbenchGitClaimSnapshot) {
    this.enqueue(null, "claim snapshot", () => this.options.database.recordStatsClaimSnapshot(snapshot), "claims");
  }

  observeProposalSizes(snapshot: WorkbenchGitProposalSizeSnapshot) {
    if (!snapshot.proposals.length) return;
    this.enqueue(null, "proposal sizes", () => this.options.database.recordStatsProposalSizes(snapshot), "activity");
  }

  /**
   * Limit notifications name no account, so they belong to the account the provider's latest limits read reported.
   * After the provider says its account changed, they are dropped until a fresh read says who is signed in.
   */
  observeProviderNotification(harness: WorkbenchHarness, observation: WorkbenchProviderObservation) {
    const installed = installedProviderKeys.find((key) => key === harness);
    if (observation.accountChanged && installed) {
      this.switchingAccounts.add(harness);
      void this.refreshHarnessLimits(installed).catch((error: unknown) => {
        this.reportFailure(harness, error instanceof Error ? error.message : "Rate-limit refresh failed.", "refresh");
      });
    }
    if (observation.accountLimits && !this.switchingAccounts.has(harness)) this.recordRateLimits({
      account: this.accounts.get(harness) ?? null, harness, observedAt: Date.now(), snapshots: [rateSnapshot(observation.accountLimits)],
    });
  }

  /** Providers without limit notifications (such as Claude) report limits only when read. */
  observeAccountLimits(harness: WorkbenchHarness, limits: WorkbenchAccountLimits) {
    const account = limits.identity ?? null;
    this.accounts.set(harness, account);
    this.switchingAccounts.delete(harness);
    // Snapshots read from separate sources belong to separate accounts.
    const byAccount = new Map<string, { account: WorkbenchAccountIdentity | null; snapshots: ReturnType<typeof responseRateSnapshots> }>();
    for (const snapshot of responseRateSnapshots(limits)) {
      const owner = limits.identitiesByLimitId?.[snapshot.limitId] ?? account;
      const key = owner?.fingerprint ?? "";
      const group = byAccount.get(key) ?? { account: owner, snapshots: [] };
      group.snapshots.push(snapshot);
      byAccount.set(key, group);
    }
    const observedAt = Date.now();
    for (const group of byAccount.values()) this.recordRateLimits({ ...group, harness, observedAt });
  }

  private async refreshHarnessLimits(harness: (typeof installedProviderKeys)[number]) {
    const account = this.options.providers.get(harness).account;
    if (account) this.observeAccountLimits(harness, await account.limits.read());
  }

  async refreshRateLimits() {
    const harnesses = installedProviderKeys;
    const results = await Promise.allSettled(harnesses.map((harness) => this.refreshHarnessLimits(harness)));
    results.forEach((result, index) => {
      if (result.status === "fulfilled") return;
      const harness = harnesses[index] ?? null;
      this.reportFailure(harness, result.reason instanceof Error ? result.reason.message : "Rate-limit refresh failed.", "refresh");
    });
    await this.queue;
  }

  /**
   * Stream one scope's statistics. Reads never wait for queued capture writes; those writes
   * invalidate the observation when they land, so it re-reads and publishes again.
   */
  observe(request: WorkbenchStatsReadRequest, publish: (state: WorkbenchStatsObservationState) => void) {
    if (!this.active) throw new Error("Stats controller is disposed.");
    const observation = new WorkbenchStatsObservation(request, {
      read: (scope, history, signal) => this.readSection(scope, history, signal),
      readRenames: (scope) => this.readRenames(scope.projectIds, scope.range),
      log: entry => this.options.log?.(entry),
    }, publish);
    this.observations.add(observation);
    observation.start();
    return {
      invalidate: (kind: WorkbenchStatsInvalidation) => observation.invalidate(kind),
      release: () => {
        observation.release();
        this.observations.delete(observation);
      },
    };
  }

  private async readSection(request: WorkbenchStatsReadRequest, history: WorkbenchClaimRenameRead, signal?: AbortSignal): Promise<WorkbenchStatsResponse> {
    switch (request.section) {
      case "status": return await this.readStatus();
      case "usage":
      case "limits": return await this.readStored({ ...request, section: request.section }, [], null, signal);
      case "runs": return await this.readRuns(request, signal);
      case "feedback": {
        const workbenchProjectId = this.options.resolveWorkbenchProjectId ? await this.options.resolveWorkbenchProjectId() : null;
        if (this.options.resolveWorkbenchProjectId && !workbenchProjectId) {
          this.options.log?.({ source: "STATS", subject: "feedback", status: "unavailable", detail: "Workbench checkout missing from the project catalogue" });
        }
        return await this.readStored({ ...request, section: "feedback" }, [], workbenchProjectId, signal);
      }
      case "claims": return {
        ...await this.readStored({ ...request, section: "claims" }, history.renames, null, signal),
        historyFailures: history.failures.map(({ message }) => message.replaceAll(/[\r\n]+/gu, " ").slice(0, 500)).slice(-20),
      };
      case "tools": return await this.withToolCosts(await this.readStored({ ...request, section: "tools" }, [], null, signal));
    }
  }

  private async readStored<Section extends WorkbenchStoredStatsSection>(
    request: WorkbenchStatsReadRequest & { section: Section },
    renames: readonly WorkbenchGitClaimRename[] = [],
    workbenchProjectId: string | null = null,
    signal?: AbortSignal,
  ): Promise<WorkbenchStatsSectionData<Section>> {
    const result = await this.options.database.readStats(request, undefined, renames, workbenchProjectId, signal);
    if (result.section !== request.section) throw new Error(`Statistics answered ${result.section} for a ${request.section} read.`);
    return result as WorkbenchStatsSectionData<Section>;
  }

  private async readStatus(): Promise<WorkbenchStatsSectionData<"status">> {
    const progress = this.importer.getProgress();
    const historyImport = await this.options.database.readStatsImportProgress(progress.state, progress.revision, progress.unsupportedClaimCheckpoints);
    return { failures: this.failures.slice(-20), generatedAt: Date.now(), historyImport, section: "status" };
  }

  /** Calls come from SQLite; prompt cost is daemon-owned. Without a catalogue the calls still show. */
  private async withToolCosts(section: WorkbenchStatsSectionData<"tools">): Promise<WorkbenchStatsSectionData<"tools">> {
    let cost: WorkbenchToolPromptCost | null = null;
    if (this.options.toolCatalogue) {
      try {
        cost = await this.options.toolCatalogue.read();
        this.toolCatalogueFailure = null;
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).replaceAll(/[\r\n]+/gu, " ").slice(0, 500);
        // Every activity tick re-reads tools; one warning per distinct failure is enough.
        if (message !== this.toolCatalogueFailure) this.options.log?.({ source: "STATS", subject: "tool prompt cost", status: "unavailable", error });
        this.toolCatalogueFailure = message;
      }
    }
    const { bucketStarts, workbench } = section.tools;
    const calls = new Map(workbench.map((row) => [row.tool, row]));
    const tools = [...new Set([...calls.keys(), ...(cost?.tools.keys() ?? [])])].map((tool) => {
      const row = calls.get(tool);
      const tokens = cost?.tools.get(tool);
      return {
        buckets: row?.buckets ?? bucketStarts.map(() => 0),
        bucketThreads: row?.bucketThreads ?? [],
        calls: row?.calls ?? 0,
        docsTokens: tokens?.docsTokens ?? 0,
        failed: row?.failed ?? 0,
        // Docs can still name a tool no provider serves any more; only a served spec has a spec cost.
        specTokens: tokens?.specTokens ? tokens.specTokens : null,
        threads: row?.threads ?? 0,
        tool,
      };
    }).sort((left, right) => right.calls - left.calls || left.tool.localeCompare(right.tool)).slice(0, 300);
    return {
      ...section,
      tools: {
        ...section.tools,
        catalogue: cost ? {
          docsTokens: cost.docsTokens,
          specTokens: cost.specTokens,
          tools: [...cost.tools.values()].filter(({ specTokens }) => specTokens > 0).length,
        } : null,
        workbench: tools,
      },
    };
  }

  private invalidate(kind: WorkbenchStatsInvalidation) {
    for (const observation of this.observations) observation.invalidate(kind);
  }

  /** One tools section for the CLI, through the same path observations use, so both report the same figures. */
  async readTools(request: Omit<WorkbenchStatsReadRequest, "section">) {
    if (!this.active) throw new Error("Stats controller is disposed.");
    return await this.withToolCosts(await this.readStored({ ...request, section: "tools" }));
  }

  /** One runs section, for observations and the CLI alike. Ended turns are recorded first, so a thread that just finished counts. */
  async readRuns(request: Omit<WorkbenchStatsReadRequest, "section">, signal?: AbortSignal) {
    if (!this.active) throw new Error("Stats controller is disposed.");
    await this.importer.recordTurnWork();
    return await this.readStored({ ...request, section: "runs" }, [], null, signal);
  }

  async readClaims(request: WorkbenchClaimStatsRequest) {
    await this.queue;
    const history = await this.readRenames([request.projectId], request.range);
    if (history.failures.length) throw new Error("Committed rename history is unavailable for this claim report.");
    return await this.options.database.readClaimStats(request, undefined, history.renames);
  }

  /** Agents wait for the write so a failed submission reaches them; open stats views and feedback listeners refresh once it lands. */
  async recordFeedback(entry: WorkbenchFeedbackRecord) {
    if (!this.active) throw new Error("Stats controller is disposed.");
    const id = await this.options.database.recordFeedback(entry);
    this.feedbackChanged();
    return id;
  }

  async setFeedbackState(ids: readonly number[], state: WorkbenchFeedbackState) {
    if (!this.active) throw new Error("Stats controller is disposed.");
    const changed = await this.options.database.setFeedbackState(ids, state);
    this.feedbackChanged();
    return changed;
  }

  /** Called after every feedback write, such as for event sources watching untriaged feedback; returns its removal. */
  onFeedbackChanged(listener: () => void) {
    this.feedbackListeners.add(listener);
    return () => { this.feedbackListeners.delete(listener); };
  }

  async readUntriagedFeedback(request: WorkbenchUntriagedFeedbackRequest) {
    if (!this.active) throw new Error("Stats controller is disposed.");
    return await this.options.database.readUntriagedFeedback(request);
  }

  private feedbackChanged() {
    this.invalidate("feedback");
    for (const listener of [...this.feedbackListeners]) {
      try { listener(); }
      catch (error) { this.options.log?.({ source: "STATS", subject: "feedback listener", status: "failed", error }); }
    }
  }

  async readFeedback(request: WorkbenchFeedbackReadRequest) {
    if (!this.active) throw new Error("Stats controller is disposed.");
    return await this.options.database.readFeedback(request);
  }

  /** Only roots with claims in the window need history, and only after their earliest claim. */
  private async readRenames(projectIds: readonly string[] | null, range: WorkbenchStatsRange | "all"): Promise<WorkbenchClaimRenameRead> {
    if (!this.active) throw new Error("Stats controller is disposed.");
    if (!this.options.renames) return { renames: [], failures: [] };
    let history: WorkbenchClaimRenameRead;
    try {
      const claimed = await this.options.database.readStatsClaimedRoots(projectIds, range);
      history = await this.options.renames.read(claimed.map(({ projectId, rootId, earliestClaimedDay }) => ({
        projectId, rootId, since: earliestClaimedDay,
      })));
    } catch (error) {
      if (!this.active) throw error;
      history = { renames: [], failures: [{ projectId: "", rootId: "", message: "Committed rename history discovery is unavailable." }] };
    }
    for (const failure of history.failures) {
      this.options.log?.({ source: "STATS", subject: "claim rename history", status: "failed", detail: failure.projectId || undefined, error: failure.message });
    }
    return history;
  }

  async dispose() {
    this.active = false;
    this.stopImportInvalidation();
    for (const observation of this.observations) observation.release();
    this.observations.clear();
    await Promise.all([this.importer.dispose(), this.options.renames?.dispose()]);
    await this.queue;
  }

  hasPendingWork() { return this.importer.hasPendingWork(); }

  reportCaptureFailure(harness: string | null, label: string, error: unknown) {
    this.reportFailure(harness, `${label} capture failed: ${error instanceof Error ? error.message : String(error)}`, "capture");
  }

  private recordRateLimits(observation: WorkbenchRateLimitObservation) {
    this.enqueue(observation.harness, "rate limits", () => this.options.database.recordStatsRateLimits(observation), "limits");
  }

  private enqueue(harness: string | null, label: string, operation: () => Promise<void>, changes: WorkbenchStatsInvalidation) {
    if (!this.active) return;
    this.queue = this.queue.then(operation).then(() => this.invalidate(changes)).catch((error) => {
      this.reportFailure(harness, `${label} capture failed: ${error instanceof Error ? error.message : String(error)}`, "capture");
    });
  }

  private reportFailure(harness: string | null, message: string, source: "capture" | "refresh") {
    const bounded = message.replaceAll(/[\r\n]+/gu, " ").slice(0, 500);
    this.failures = [...this.failures, { harness, message: bounded, source }].slice(-20);
    this.options.log?.({ source: "STATS", subject: harness ? `${source} ${harness}` : source, status: "failed", error: bounded });
    this.invalidate("status");
  }
}
