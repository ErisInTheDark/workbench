/*
 * Exports:
 * - WorkbenchTranscriptItemActivity: one committed admission of new thread items.
 * - WorkbenchTranscriptTurnEvent: one thread turn named by a committed observation.
 * - WorkbenchTranscriptContextUsage: one committed model step's context size.
 * - WorkbenchTranscriptAgentMessageDelivery: one agent message that reached its recipient's model.
 * - default WorkbenchTranscriptController: own readiness, recording, recovery, reads, body-deferred prefetch and body reads, subscriptions, item-activity, settled-thread, turn-start,
 *   turn-end, context-usage, held-steer, agent-message delivery, answered-questionnaire delivery and thread-moment publication, the
 *   moments backfill, and disposal.
 */
import { logProcess } from "workbench-shared/process/process-log";
import type { WorkbenchThreadId, WorkbenchTurnId } from "workbench-shared/workbench/identity";
import {
  readWorkbenchAgentMessageItem,
  splitWorkbenchAgentMessageInput,
  type WorkbenchAgentMessage,
} from "workbench-shared/workbench/thread/thread-agent-message";
import type { UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import type WorkbenchDatabaseController from "../WorkbenchDatabaseController.ts";
import type { WorkbenchTranscriptItemRange } from "../workbench-database-protocol.ts";
import WorkbenchTranscriptCaptureGapController from "./WorkbenchTranscriptCaptureGapController.ts";
import WorkbenchTranscriptRecorder from "./WorkbenchTranscriptRecorder.ts";
import WorkbenchTranscriptLiveController from "./WorkbenchTranscriptLiveController.ts";
import type { TranscriptLiveUpdate } from "workbench-shared/workbench/transcript/thread-transcript-stream";
import type { WorkbenchApprovalOutcomeEntry } from "workbench-shared/workbench/provider/provider-approval";
import WorkbenchTranscriptSubscriptionController, {
  type WorkbenchTranscriptSubscription,
} from "./WorkbenchTranscriptSubscriptionController.ts";
import { deferWorkbenchTranscriptBodies } from "workbench-shared/workbench/transcript/workbench-transcript-deferred-bodies";
import type {
  WorkbenchTranscriptBodiesRequest,
  WorkbenchTranscriptItemRangeRequest,
  WorkbenchTranscriptPrefetchRequest,
  WorkbenchTranscriptPrefetchResult,
  WorkbenchTranscriptSnapshot,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import {
  packWorkbenchTranscriptEnvelopes,
  splitWorkbenchTranscriptSnapshot,
} from "workbench-shared/workbench/transcript/workbench-transcript-envelope";
import type {
  WorkbenchTranscriptObservation,
  WorkbenchTranscriptReadRequest,
  WorkbenchTranscriptRecordingContext,
  WorkbenchTranscriptSettlement,
  WorkbenchTranscriptTurnSettlement,
} from "./workbench-transcript-types.ts";

const PREFETCH_DATABASE_RANGE_ITEMS = 256;
/** A read around a place lands a reader there; scrolling on from it loads the rest. */
const PREFETCH_AROUND_ITEMS = 96;

type WorkbenchTranscriptControllerDatabase = Pick<
  WorkbenchDatabaseController,
  "failure" | "readThreadContextUsage" | "readTranscript" | "settleTranscript" | "start"
> & Partial<Pick<WorkbenchDatabaseController,
  "readTranscriptMaterializedTurnIds" | "readTranscriptAbandonedHoldThreadIds" | "readTranscriptTurnExtents"
  | "readThreadMoments" | "backfillThreadMoments" | "recordThreadStop">> & {
  readTranscriptItemRange?(request: WorkbenchTranscriptItemRangeRequest): Promise<WorkbenchTranscriptItemRange | null>;
  readTranscriptItemBodies?(request: WorkbenchTranscriptBodiesRequest): Promise<WorkbenchTranscriptSnapshot>;
};

function mergeUnique<Value, Key>(
  left: readonly Value[],
  right: readonly Value[],
  key: (value: Value) => Key,
) {
  return [...new Map([...left, ...right].map(value => [key(value), value])).values()];
}

function mergePrefetchCatalog(
  current: WorkbenchTranscriptSnapshot | null,
  next: WorkbenchTranscriptSnapshot,
) {
  if (!current) return next;
  return {
    ...current,
    expiredTurnPayloads: mergeUnique(
      current.expiredTurnPayloads ?? [],
      next.expiredTurnPayloads ?? [],
      payload => payload.turnId,
    ),
    hasPreviousTurns: next.hasPreviousTurns,
    rows: {
      ...current.rows,
      threadHeldSteers: mergeUnique(
        current.rows.threadHeldSteers,
        next.rows.threadHeldSteers,
        steer => steer.id,
      ),
      threadHeldSteerParts: mergeUnique(
        current.rows.threadHeldSteerParts,
        next.rows.threadHeldSteerParts,
        part => `${part.steer_id}:${part.part_index}`,
      ),
      transcriptAssetRefs: mergeUnique(
        current.rows.transcriptAssetRefs,
        next.rows.transcriptAssetRefs,
        reference => reference.id,
      ),
      transcriptAssets: mergeUnique(
        current.rows.transcriptAssets,
        next.rows.transcriptAssets,
        asset => asset.digest,
      ),
    },
  };
}

function observationIdentity(observations: readonly WorkbenchTranscriptObservation[]) {
  const threadIds = new Set<WorkbenchThreadId>();
  const turnIds = new Set<WorkbenchTurnId>();
  for (const observation of observations) {
    if (observation.kind === "usageWindow" || observation.kind === "turnCatalog") {
      threadIds.add(observation.threadId);
      continue;
    }
    if (observation.kind === "canonicalWindow" || observation.kind === "providerTurnScope") {
      threadIds.add(observation.threadId);
      for (const turnId of observation.kind === "canonicalWindow"
        ? observation.materializedTurnIds
        : observation.completeTurnIds) {
        turnIds.add(turnId);
      }
      continue;
    }
    if (observation.kind === "questionnaire" || observation.kind === "steer") {
      threadIds.add(observation.entry.threadId);
      if (observation.entry.turnId) turnIds.add(observation.entry.turnId);
      continue;
    }
    if (observation.kind === "browse") {
      threadIds.add(observation.entry.threadId);
      turnIds.add(observation.entry.turnId);
      continue;
    }
    if (observation.threadId) threadIds.add(observation.threadId);
    if ("turnId" in observation && observation.turnId) turnIds.add(observation.turnId);
  }
  if (threadIds.size !== 1) {
    throw new Error("One SQLite transcript settlement failure must belong to exactly one thread.");
  }
  return {
    threadId: [...threadIds][0]!,
    turnIds: [...turnIds],
  };
}

export interface WorkbenchTranscriptItemActivity {
  /** Latest observed time among the newly admitted items. */
  activityAt: number;
  /** Running turns whose items a live provider settlement changed; empty for replays and Workbench records. Absent from older generations. */
  liveTurnIds?: string[];
  projectId: string;
  threadId: string;
}

function reportSettlementFailure(error: unknown, threadId: string) {
  logProcess({ source: "TRANSCRIPT", subject: `thread ${threadId.slice(0, 8)} settlement`, status: "failed", error });
}

function reportListenerFailure(listener: string) {
  return (error: unknown) => logProcess({ source: "TRANSCRIPT", subject: `${listener} listener`, status: "failed", error });
}

const reportItemActivityFailure = reportListenerFailure("item activity");

export interface WorkbenchTranscriptTurnEvent {
  threadId: WorkbenchThreadId;
  turnId: WorkbenchTurnId;
}

/** One model step's context size, and the window the provider measured it against when it reports one. */
export interface WorkbenchTranscriptContextUsage {
  threadId: WorkbenchThreadId;
  contextTokens: number;
  modelContextWindow: number | null;
}

const reportTurnStartFailure = reportListenerFailure("turn start");
const reportHeldSteerFailure = reportListenerFailure("held steer");
const reportAgentMessageDeliveryFailure = reportListenerFailure("agent message delivery");

export interface WorkbenchTranscriptAgentMessageDelivery {
  threadId: WorkbenchThreadId;
  message: WorkbenchAgentMessage;
}

/**
 * Codex delivers agent messages as completed tool-output items; Claude and OpenCode as sent steers or turn input. Input that opens a
 * turn can carry several held ones.
 */
function readDeliveredAgentMessages(observation: WorkbenchTranscriptObservation): WorkbenchTranscriptAgentMessageDelivery[] {
  const delivered = (threadId: WorkbenchThreadId, input: readonly UserInput[]) => (
    splitWorkbenchAgentMessageInput(input).messages.map(message => ({ threadId, message }))
  );
  if (observation.kind === "steer") return observation.entry.status === "sent" ? delivered(observation.entry.threadId, observation.entry.input) : [];
  if (observation.kind !== "item" || observation.lifecycle !== "completed") return [];
  const { item } = observation;
  if (item.type === "userMessage") return delivered(observation.threadId, item.content);
  const message = item.type === "functionCallOutput" ? readWorkbenchAgentMessageItem(item) : null;
  return message ? [{ threadId: observation.threadId, message }] : [];
}

/** Listener failure must never relabel a successful durable commit as a capture gap. */
function notifyListeners<Event>(listeners: ReadonlySet<(event: Event) => Promise<void> | void>, event: Event, report: (error: unknown) => void) {
  for (const listener of listeners) {
    try {
      void Promise.resolve(listener(event)).catch(report);
    } catch (error) {
      report(error);
    }
  }
}

function reportSubscriptionFailure(error: unknown) {
  logProcess({ source: "TRANSCRIPT", subject: "subscription latest-window refresh", status: "failed", error });
}

function requestsSubscriptionRefresh(
  observations: readonly WorkbenchTranscriptObservation[],
  source: WorkbenchTranscriptRecordingContext["source"],
) {
  return observations.some((observation) => {
    switch (observation.kind) {
      case "canonicalWindow":
      case "providerTurnScope":
      case "thread":
      case "questionnaire":
      case "browse":
      // Workbench-owned compaction can settle in an already-finished turn.
      case "contextCompaction":
        return true;
      case "turn":
        return observation.state === "completed"
          || observation.state === "interrupted"
          || observation.state === "failed";
      case "steer":
        return observation.entry.resolvedAt !== null;
      case "item":
        return source === "workbench";
      case "captureGap":
      case "nativeEvidence":
      case "usageWindow":
      case "turnCatalog":
      case "turnUsageContext":
      case "turnTokenUsage":
      case "modelResponse":
      case "toolResultSpill":
      case "threadContextUsage":
        return false;
    }
  });
}

/** Turns a provider window re-read completely; only these can reconcile capture-gap anchors. */
function rereadTurnIds(observations: readonly WorkbenchTranscriptObservation[]) {
  return [...new Set(observations.flatMap(observation => {
    if (observation.kind === "canonicalWindow") return observation.materializedTurnIds;
    if (observation.kind === "providerTurnScope") return observation.completeTurnIds;
    return [];
  }))];
}

export default class WorkbenchTranscriptController {
  readonly #captureGaps: WorkbenchTranscriptCaptureGapController;
  readonly #database: WorkbenchTranscriptControllerDatabase;
  readonly #recorder: WorkbenchTranscriptRecorder;
  readonly #subscriptions: WorkbenchTranscriptSubscriptionController;
  readonly #live = new WorkbenchTranscriptLiveController();
  readonly #itemActivityListeners = new Set<(activity: WorkbenchTranscriptItemActivity) => Promise<void> | void>();
  readonly #turnStartListeners = new Set<(event: WorkbenchTranscriptTurnEvent) => Promise<void> | void>();
  readonly #turnSettledListeners = new Set<(event: WorkbenchTranscriptTurnSettlement) => Promise<void> | void>();
  readonly #contextUsageListeners = new Set<(event: WorkbenchTranscriptContextUsage) => Promise<void> | void>();
  readonly #heldSteerListeners = new Set<(event: WorkbenchTranscriptTurnEvent) => Promise<void> | void>();
  readonly #agentMessageDeliveryListeners = new Set<(event: WorkbenchTranscriptAgentMessageDelivery) => Promise<void> | void>();
  readonly #settledListeners = new Set<(threadIds: readonly string[]) => void>();
  readonly #answeredQuestionnaireListeners = new Set<(threadId: string) => Promise<void> | void>();
  #disposed = false;
  #momentsBackfill: Promise<void> | null = null;

  constructor(
    database: WorkbenchTranscriptControllerDatabase,
    captureGaps: WorkbenchTranscriptCaptureGapController,
  ) {
    this.#database = database;
    this.#captureGaps = captureGaps;
    this.#recorder = new WorkbenchTranscriptRecorder(database);
    this.#subscriptions = new WorkbenchTranscriptSubscriptionController(
      (request) => this.read(request),
      reportSubscriptionFailure,
      this.#live,
      database.readThreadMoments?.bind(database),
    );
  }

  get failure() {
    return this.#database.failure;
  }

  get pendingRecoveryThreadIds() {
    return this.#captureGaps.pendingRecoveryThreadIds;
  }

  get observedThreadIds() {
    return this.#subscriptions.observedThreadIds;
  }

  isThreadObserved(threadId: string) {
    return this.#subscriptions.isThreadObserved(threadId);
  }

  readRecoveryGaps(threadId: WorkbenchThreadId) {
    this.#assertActive();
    return this.#captureGaps.readRecovery(threadId);
  }

  async readContextUsage(threadId: string) {
    this.#assertActive();
    return await this.#database.readThreadContextUsage(threadId);
  }

  assertReady() {
    this.#assertActive();
    if (this.#database.failure) throw this.#database.failure;
  }

  async start() {
    this.#assertActive();
    await this.#database.start();
    this.#momentsBackfill ??= this.#backfillMoments();
  }

  /** The thread's owner stopped it while this turn ran, so the turn's ending is one of the thread's moments. */
  async recordThreadStop(threadId: string, turnId: string) {
    this.#assertActive();
    try {
      const changes = await this.#database.recordThreadStop?.(threadId, turnId);
      if (changes?.moments.length) this.#subscriptions.publishMoments(threadId, changes);
    } catch (error) {
      // A missed moment must never fail the stop it marks.
      logProcess({ source: "TRANSCRIPT", subject: `thread ${threadId.slice(0, 8)} stop moment`, status: "failed", error });
    }
  }

  /** History from before moments existed is recorded a step at a time behind live work, observed threads first. */
  async #backfillMoments() {
    const step = this.#database.backfillThreadMoments?.bind(this.#database);
    if (!step) return;
    try {
      while (!this.#disposed) {
        const done = await step(this.#subscriptions.observedThreadIds);
        if (!done) return;
        if (done.changes.moments.length || done.changes.removedIds.length) this.#subscriptions.publishMoments(done.threadId, done.changes);
      }
    } catch (error) {
      if (!this.#disposed) logProcess({ source: "TRANSCRIPT", subject: "thread moments backfill", status: "failed", error });
    }
  }

  async record(
    observations: readonly WorkbenchTranscriptObservation[],
    context: WorkbenchTranscriptRecordingContext,
  ) {
    this.#assertActive();
    if (observations.length === 0) return { changedThreadIds: [] };
    const identity = observationIdentity(observations);
    // Retire at activity ingress, not settlement: database work may finish after a newer patch starts.
    // Window/catalogue observations replay history and must not end an unseen current megapatch.
    if (context.source !== "compatibility" && !context.recovery && observations.some(observation => {
      switch (observation.kind) {
        case "item":
        case "turn":
        case "questionnaire":
        case "steer":
        case "browse":
        case "contextCompaction":
          return true;
        case "turnUsageContext":
          return observation.modelChanged === true;
        default:
          return false;
      }
    })) this.#live.acceptActivity(identity.threadId);
    if (context.recovery) {
      if (context.source !== "provider") {
        throw new Error("SQLite transcript recovery must use provider-owned observations.");
      }
      const selected = context.recovery;
      const reread = rereadTurnIds(observations);
      const gaps = (await this.#captureGaps.readRecovery(identity.threadId)).filter(gap =>
        selected.gapIds.includes(gap.id) && gap.turnIds.some(turnId => reread.includes(turnId)));
      const recoveryObservations = [
        ...observations,
        ...gaps.map(gap => this.#captureGaps.createRecoveryObservation(gap, reread)),
      ];
      let settlement: WorkbenchTranscriptSettlement;
      try {
        settlement = await this.#recorder.record(recoveryObservations, selected.explicit ? "explicitRecovery" : "replay");
      } catch (error) {
        reportSettlementFailure(error, identity.threadId);
        throw await this.#captureGaps.captureFailure({
          error,
          recoverability: "provider",
          ...identity,
        });
      }
      this.#subscriptions.settle(settlement.changedThreadIds, {
        snapshots: requestsSubscriptionRefresh(recoveryObservations, context.source),
      });
      this.#publishSettlement(settlement, recoveryObservations, context.source, false);
      this.#publishSettled(settlement.changedThreadIds);
      return settlement;
    }
    let settlement: WorkbenchTranscriptSettlement;
    try {
      settlement = await this.#recorder.record(
        observations,
        context.source === "compatibility" ? "replay" : "live",
      );
    } catch (error) {
      if (context.source === "compatibility") throw error;
      reportSettlementFailure(error, identity.threadId);
      throw await this.#captureGaps.captureFailure({
        error,
        recoverability: context.source === "provider" ? "provider" : "unrecoverable",
        ...identity,
      });
    }
    this.#subscriptions.settle(settlement.changedThreadIds, {
      snapshots: requestsSubscriptionRefresh(observations, context.source),
    });
    this.#publishSettlement(settlement, observations, context.source, context.source === "provider");
    this.#publishSettled(settlement.changedThreadIds);
    this.#publishAnsweredQuestionnaires(settlement);
    // Compatibility imports replay history; their turns, steers and deliveries are not live news.
    if (context.source !== "compatibility") {
      this.#publishTurnEvents(observations);
      this.#publishTurnEndings(settlement);
      this.#publishAgentMessageDeliveries(observations);
    }
    return settlement;
  }

  async read(request: WorkbenchTranscriptReadRequest) {
    this.#assertActive();
    return this.#database.readTranscript(request);
  }

  async prefetch(request: WorkbenchTranscriptPrefetchRequest): Promise<WorkbenchTranscriptPrefetchResult> {
    this.#assertActive();
    if (!Number.isSafeInteger(request.maxBytes) || request.maxBytes <= 0) {
      throw new Error("Transcript prefetch byte budget must be a positive integer.");
    }
    const read = this.#database.readTranscriptItemRange?.bind(this.#database);
    if (!read) throw new Error("Transcript item prefetch is unavailable.");
    const absent = { catalog: null, envelopes: [], hasMore: false, retainedBytes: 0 };
    if (request.extents) {
      if (!this.#database.readTranscriptTurnExtents) throw new Error("Transcript turn extents are unavailable.");
      return { ...absent, turnExtents: await this.#database.readTranscriptTurnExtents(request.threadId) };
    }
    const bounds = { ...(request.before ? { before: request.before } : {}), ...(request.after ? { after: request.after } : {}) };

    if (request.around) {
      const range = await read({ ...bounds, around: request.around, limit: PREFETCH_AROUND_ITEMS, threadId: request.threadId });
      if (!range) return absent;
      const { catalog, envelopes } = splitWorkbenchTranscriptSnapshot(deferWorkbenchTranscriptBodies(range.snapshot));
      return {
        catalog, envelopes, hasMore: range.hasMore, hasNewer: range.hasNewer,
        retainedBytes: envelopes.reduce((sum, envelope) => sum + envelope.retainedBytes, 0),
      };
    }

    // The walk fills from one bound towards the other, a database range at a time, until the byte budget is spent.
    const newer = request.walk === "newer";
    let bound = newer ? request.after : request.before;
    let catalog: WorkbenchTranscriptSnapshot | null = null;
    const walked = [];
    let retainedBytes = 0;
    let more: boolean;
    while (true) {
      const range = await read({
        ...bounds, ...(bound ? newer ? { after: bound } : { before: bound } : {}), ...(newer ? { walk: "newer" as const } : {}),
        limit: PREFETCH_DATABASE_RANGE_ITEMS,
        threadId: request.threadId,
      });
      if (!range) return absent;
      const rangeHasMore = newer ? range.hasNewer : range.hasMore;
      // Slimmed before packing, so the byte budget counts what crosses the socket.
      const partition = splitWorkbenchTranscriptSnapshot(deferWorkbenchTranscriptBodies(range.snapshot));
      catalog = mergePrefetchCatalog(catalog, partition.catalog);
      const remainingBytes = request.maxBytes - retainedBytes;
      if (walked.length > 0 && remainingBytes <= 0) {
        more = partition.envelopes.length > 0 || rangeHasMore;
        break;
      }
      const packed = packWorkbenchTranscriptEnvelopes(
        newer ? partition.envelopes : [...partition.envelopes].reverse(),
        Math.max(1, remainingBytes),
      );
      walked.push(...packed.envelopes);
      retainedBytes += packed.retainedBytes;
      if (packed.hasMore) {
        more = true;
        break;
      }
      const next = newer ? range.lastCursor : range.firstCursor;
      if (!rangeHasMore || !next) {
        more = false;
        break;
      }
      if (retainedBytes >= request.maxBytes) {
        more = true;
        break;
      }
      bound = next;
    }
    return {
      catalog,
      envelopes: newer ? walked : walked.reverse(),
      // An upward walk starts right after its older bound, so nothing remains below it.
      ...(newer ? { hasMore: false, hasNewer: more } : { hasMore: more }),
      retainedBytes,
    };
  }

  async readBodies(request: WorkbenchTranscriptBodiesRequest): Promise<WorkbenchTranscriptSnapshot> {
    this.#assertActive();
    if (!this.#database.readTranscriptItemBodies) throw new Error("Transcript body reads are unavailable.");
    return this.#database.readTranscriptItemBodies(request);
  }

  /** Observe every committed admission of new thread items, from any source. */
  subscribeItemActivity(listener: (activity: WorkbenchTranscriptItemActivity) => Promise<void> | void) {
    this.#itemActivityListeners.add(listener);
    return () => { this.#itemActivityListeners.delete(listener); };
  }

  /** Observe live running-turn observations after their commit; recovery replays never fire. */
  subscribeTurnStarted(listener: (event: WorkbenchTranscriptTurnEvent) => Promise<void> | void) {
    this.#turnStartListeners.add(listener);
    return () => { this.#turnStartListeners.delete(listener); };
  }

  /** Observe live turn endings after their commit; recovery replays never fire. */
  subscribeTurnSettled(listener: (event: WorkbenchTranscriptTurnSettlement) => Promise<void> | void) {
    this.#turnSettledListeners.add(listener);
    return () => { this.#turnSettledListeners.delete(listener); };
  }

  /** Observe each live model step's context size after its commit; recovery replays never fire. */
  subscribeContextUsage(listener: (event: WorkbenchTranscriptContextUsage) => Promise<void> | void) {
    this.#contextUsageListeners.add(listener);
    return () => { this.#contextUsageListeners.delete(listener); };
  }

  /** Observe live held-steer changes after their commit; recovery replays never fire. */
  subscribeHeldSteers(listener: (event: WorkbenchTranscriptTurnEvent) => Promise<void> | void) {
    this.#heldSteerListeners.add(listener);
    return () => { this.#heldSteerListeners.delete(listener); };
  }

  /** Observe live agent messages reaching their recipient's model, after commit; recovery replays never fire. */
  subscribeAgentMessageDelivery(listener: (event: WorkbenchTranscriptAgentMessageDelivery) => Promise<void> | void) {
    this.#agentMessageDeliveryListeners.add(listener);
    return () => { this.#agentMessageDeliveryListeners.delete(listener); };
  }

  /** Observe threads whose committed input delivered answered background questionnaires, which left their list; from every source. */
  subscribeAnsweredQuestionnaires(listener: (threadId: string) => Promise<void> | void) {
    this.#answeredQuestionnaireListeners.add(listener);
    return () => { this.#answeredQuestionnaireListeners.delete(listener); };
  }

  #publishAnsweredQuestionnaires(settlement: WorkbenchTranscriptSettlement) {
    if (this.#disposed) return;
    for (const threadId of settlement.answeredQuestionnaireThreadIds ?? []) {
      notifyListeners(this.#answeredQuestionnaireListeners, threadId, reportListenerFailure("answered questionnaires"));
    }
  }

  /** Observe which threads each commit actually changed, from every source including recovery. */
  subscribeSettled(listener: (threadIds: readonly string[]) => void) {
    this.#settledListeners.add(listener);
    return () => { this.#settledListeners.delete(listener); };
  }

  #publishSettled(threadIds: readonly string[]) {
    if (this.#disposed || !threadIds.length) return;
    for (const listener of this.#settledListeners) {
      try { listener(threadIds); }
      catch (error) { reportListenerFailure("workbench-transcript-settled")(error); }
    }
  }

  acceptLiveUpdate(update: TranscriptLiveUpdate) {
    if (!this.#disposed) this.#live.acceptLiveUpdate(update);
  }

  /** Publish a durably recorded approval outcome to its thread's live views. */
  acceptApprovalOutcome(entry: WorkbenchApprovalOutcomeEntry) {
    if (!this.#disposed) this.#live.acceptApprovalOutcome(entry);
  }

  #publishSettlement(
    settlement: WorkbenchTranscriptSettlement,
    observations: readonly WorkbenchTranscriptObservation[],
    source: WorkbenchTranscriptRecordingContext["source"],
    live: boolean,
  ) {
    if (!settlement.changes) return;
    this.#publishItemActivity(settlement.changes, live);
    try {
      this.#live.settle(settlement.changes, {
        replaceLiveText: source === "provider" && observations.some(observation => observation.kind === "providerTurnScope"),
      });
    } catch (error) {
      // Publication failure must never relabel a successful durable commit as a capture gap.
      reportSubscriptionFailure(error);
    }
    for (const change of settlement.changes) {
      if (change.moments) this.#subscriptions.publishMoments(change.snapshot.thread.id, change.moments);
    }
  }

  /** Endings come from the commit, not the observations: providers often report a turn's end inside a scope or window. */
  #publishTurnEndings(settlement: WorkbenchTranscriptSettlement) {
    if (this.#disposed) return;
    for (const ended of settlement.settledTurns ?? []) {
      notifyListeners(this.#turnSettledListeners, ended, reportListenerFailure("workbench-transcript-turn-settled"));
    }
  }

  #publishTurnEvents(observations: readonly WorkbenchTranscriptObservation[]) {
    if (this.#disposed) return;
    for (const observation of observations) {
      if (observation.kind === "turn" && (observation.state === "inProgress" || observation.state === "admitted")) {
        notifyListeners(this.#turnStartListeners, { threadId: observation.threadId, turnId: observation.turnId }, reportTurnStartFailure);
      } else if (observation.kind === "threadContextUsage" && observation.snapshot.tokenUsage) {
        notifyListeners(this.#contextUsageListeners, {
          threadId: observation.threadId,
          contextTokens: observation.snapshot.tokenUsage.last.inputTokens,
          modelContextWindow: observation.snapshot.tokenUsage.modelContextWindow ?? null,
        }, reportListenerFailure("workbench-transcript-context-usage"));
      } else if (observation.kind === "steer" && observation.entry.turnId) {
        notifyListeners(this.#heldSteerListeners, {
          threadId: observation.entry.threadId, turnId: observation.entry.turnId,
        }, reportHeldSteerFailure);
      }
    }
  }

  #publishAgentMessageDeliveries(observations: readonly WorkbenchTranscriptObservation[]) {
    if (this.#disposed) return;
    for (const observation of observations) {
      for (const delivery of readDeliveredAgentMessages(observation)) {
        notifyListeners(this.#agentMessageDeliveryListeners, delivery, reportAgentMessageDeliveryFailure);
      }
    }
  }

  #publishItemActivity(changes: NonNullable<WorkbenchTranscriptSettlement["changes"]>, live: boolean) {
    if (this.#disposed) return;
    for (const change of changes) {
      if (change.itemActivityAt === null) continue;
      // Live provider items prove their turn is moving only while the transcript still has that turn running.
      const itemTurnIds = new Set(change.snapshot.rows.threadItems.map(item => item.turn_id));
      const liveTurnIds = live
        ? change.snapshot.turns.filter(turn => turn.state === "inProgress" && itemTurnIds.has(turn.id)).map(turn => turn.id)
        : [];
      const activity: WorkbenchTranscriptItemActivity = {
        activityAt: change.itemActivityAt, liveTurnIds, projectId: change.snapshot.thread.project_id, threadId: change.snapshot.thread.id,
      };
      for (const listener of this.#itemActivityListeners) {
        // Listener failure must never relabel a successful durable commit as a capture gap.
        try {
          void Promise.resolve(listener(activity)).catch(reportItemActivityFailure);
        } catch (error) {
          reportItemActivityFailure(error);
        }
      }
    }
  }

  async readMaterializedTurnIds(threadId: string, turnIds: readonly string[]) {
    this.#assertActive();
    if (!this.#database.readTranscriptMaterializedTurnIds) {
      throw new Error("Workbench transcript materialization reads are not configured");
    }
    return this.#database.readTranscriptMaterializedTurnIds(threadId, turnIds);
  }

  async readAbandonedHoldThreadIds(before: number, scope?: "compactionQueue") {
    this.#assertActive();
    if (!this.#database.readTranscriptAbandonedHoldThreadIds) {
      throw new Error("Workbench transcript abandoned hold reads are not configured");
    }
    return this.#database.readTranscriptAbandonedHoldThreadIds(before, scope);
  }

  /** A thread-wide provider read failed; the gap anchors the thread's latest stored turn. */
  captureProviderGap(threadId: string, error: unknown) {
    this.#assertActive();
    return this.#captureGaps.captureFailure({
      error,
      recoverability: "provider",
      threadId,
      turnIds: [],
    });
  }

  async subscribe(subscription: WorkbenchTranscriptSubscription) {
    this.#assertActive();
    return this.#subscriptions.subscribe(subscription);
  }

  unsubscribe(id: string) {
    this.#subscriptions.unsubscribe(id);
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#subscriptions.dispose();
  }

  #assertActive() {
    if (this.#disposed) throw new Error("Workbench transcript controller is disposed");
  }
}
