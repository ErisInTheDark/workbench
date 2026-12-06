/*
 * Exports:
 * - transcriptRequests: database requests that settle and read canonical transcripts, their assets, context usage, undelivered user
 *   steers, deferred item bodies, held and delivered agent messages, pending compaction handoffs and their delivery, thread moments and their backfill, history queries, history index change delivery, shell command audits, approval outcomes,
 *   workflow ledgers, built thread timelines and their live activity facts. Settlement and transcript reads name their thread
 *   in slow-request reports.
 */
import type {
  WorkbenchTranscriptBodiesRequest,
  WorkbenchTranscriptItemRangeRequest,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import type { WorkbenchApprovalOutcomeEntry } from "workbench-shared/workbench/provider/provider-approval";
import { HistoryQueryError, type HistoryPage, type HistoryQuery } from "../history/history-query-contract.ts";
import WorkbenchHistoryQueryRepository from "../history/WorkbenchHistoryQueryRepository.ts";
import WorkbenchThreadTimelineRepository, { type ThreadTimelineRange } from "../history/WorkbenchThreadTimelineRepository.ts";
import WorkbenchCommandAuditRepository, { type CommandAuditSelection } from "../history/WorkbenchCommandAuditRepository.ts";
import type { RemoteCommandAuditQuery } from "workbench-shared/workbench/network/network-remote-calls";
import WorkbenchApprovalOutcomeRepository from "../transcript/WorkbenchApprovalOutcomeRepository.ts";
import WorkbenchWorkflowLedgerRepository from "../transcript/WorkbenchWorkflowLedgerRepository.ts";
import WorkbenchTranscriptAssetStore, {
  type TranscriptAssetRead, type TranscriptAssetWrite, type TranscriptCallComponentTarget, type TranscriptComponentTarget,
} from "../transcript/WorkbenchTranscriptAssetStore.ts";
import type { ThreadComponentNode } from "workbench-shared/workbench/thread/thread-component-tree";
import type {
  WorkbenchTranscriptObservation,
  WorkbenchTranscriptReadRequest,
  WorkbenchTranscriptSettlement,
  WorkbenchTranscriptSettlementMode,
} from "../transcript/workbench-transcript-types.ts";
import { defineDatabaseRequest } from "./define-database-request.ts";

function historyAnswer(read: () => HistoryPage): { ok: true; page: HistoryPage } | { ok: false; error: string } {
  try {
    return { ok: true, page: read() };
  } catch (error) {
    if (!(error instanceof HistoryQueryError)) throw error;
    return { ok: false, error: error.message };
  }
}

export const transcriptRequests = {
  settleTranscript: defineDatabaseRequest({
    run: ({ transcripts }, observations: readonly WorkbenchTranscriptObservation[], mode: WorkbenchTranscriptSettlementMode = "live"): WorkbenchTranscriptSettlement => (
      transcripts.settle(observations, mode)
    ),
    local: (...[observations]): { value: WorkbenchTranscriptSettlement } | undefined => (
      observations.length ? undefined : { value: { changedThreadIds: [] } }
    ),
    describe: (observations, mode = "live") => {
      const kinds = new Map<string, number>();
      const threads = new Set<string>();
      let nested = 0;
      for (const observation of observations) {
        kinds.set(observation.kind, (kinds.get(observation.kind) ?? 0) + 1);
        if ("threadId" in observation && typeof observation.threadId === "string") threads.add(observation.threadId);
        if ("observations" in observation) nested += observation.observations.length;
        if ("catalog" in observation) nested += observation.catalog.length;
      }
      // A lone thread is named, since settlement cost follows that thread's size more than the batch's.
      const scope = threads.size === 1 ? `thread ${[...threads][0]!.slice(0, 8)}` : `${threads.size} threads`;
      return `${mode} ${[...kinds].map(([kind, count]) => `${kind}x${count}`).join(", ")}; ${scope}, ${nested} nested`;
    },
  }),
  readTranscript: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, request: WorkbenchTranscriptReadRequest) => transcripts.read(request),
    describe: request => `thread ${request.threadId.slice(0, 8)}, ${request.turnIds ? `${request.turnIds.length} named turns` : `${request.turnLimit} turns`}`,
  }),
  readTranscriptItemRange: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, request: WorkbenchTranscriptItemRangeRequest) => transcripts.readItemRange(request),
    describe: request => `thread ${request.threadId.slice(0, 8)}, ${request.limit} items${request.around ? " around a place" : request.walk ? " newer" : ""}`,
  }),
  readTranscriptTurnExtents: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, threadId: string) => transcripts.readTurnExtents(threadId),
    describe: threadId => `thread ${threadId.slice(0, 8)}`,
  }),
  /** Moment requests all run on the writer, so a list read lands in commit order between the changes published around it. */
  readThreadMoments: defineDatabaseRequest({
    run: ({ transcripts }, threadId: string) => transcripts.readMoments(threadId),
    describe: threadId => `thread ${threadId.slice(0, 8)}`,
  }),
  recordThreadStop: defineDatabaseRequest({
    run: ({ transcripts }, threadId: string, turnId: string) => transcripts.recordStop(threadId, turnId),
  }),
  backfillThreadMoments: defineDatabaseRequest({
    run: ({ transcripts }, preferred: readonly string[]) => transcripts.backfillMoments(preferred),
  }),
  readTranscriptItemBodies: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, request: WorkbenchTranscriptBodiesRequest) => transcripts.readItemBodies(request),
    describe: request => `thread ${request.threadId.slice(0, 8)}, ${request.itemIds.length} item bodies`,
  }),
  readTranscriptProviderCursor: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, threadId: string, turnId: string) => transcripts.readProviderPreviousCursor(threadId, turnId),
  }),
  readTranscriptCompactionExecution: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, input: { harnessId: string; nativeLocation: string; nativeThreadId: string; nativeTurnId: string }) => (
      transcripts.readCompactionExecution(input)
    ),
  }),
  readTranscriptContext: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, threadId: string) => transcripts.readContext(threadId),
  }),
  readTranscriptHeldSteers: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, threadId: string) => transcripts.readHeldSteers(threadId),
  }),
  readPendingCompactionHandoff: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, threadId: string) => transcripts.readPendingCompactionHandoff(threadId),
  }),
  markCompactionHandoffDelivered: defineDatabaseRequest({
    run: ({ transcripts }, threadId: string, itemId: string, deliveredAt: number) => {
      transcripts.markCompactionHandoffDelivered(threadId, itemId, deliveredAt);
    },
  }),
  readStaleTurnUsageThreadIds: defineDatabaseRequest({
    read: "query",
    run: ({ transcripts }, harness: string, since: number) => transcripts.readStaleTurnUsageThreadIds(harness, since),
  }),
  readTurnNativeThreadIds: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, threadId: string, harness: string) => transcripts.readTurnNativeThreadIds(threadId, harness),
  }),
  readThreadContextUsage: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, threadId: string) => transcripts.readContextUsage(threadId),
  }),
  readTranscriptMaterializedTurnIds: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, threadId: string, turnIds: readonly string[]) => transcripts.readMaterializedTurnIds(threadId, turnIds),
    local: (_threadId, turnIds) => turnIds.length ? undefined : { value: [] },
  }),
  readTranscriptAbandonedHoldThreadIds: defineDatabaseRequest({
    read: "query",
    run: ({ transcripts }, before: number, scope?: "compactionQueue") => transcripts.readAbandonedHoldThreadIds(before, scope),
  }),
  readThreadTimeline: defineDatabaseRequest({
    read: "query",
    run: ({ database }, threadId: string, range: ThreadTimelineRange) =>
      new WorkbenchThreadTimelineRepository(database).read(threadId, range),
    describe: (threadId, range) => `thread ${threadId.slice(0, 8)} timeline, `
      + (range.window !== null ? `context window ${range.window}` : range.since === null ? "all time" : "from a start time"),
  }),
  readThreadActivity: defineDatabaseRequest({
    read: "query",
    run: ({ database }, threadId: string) => new WorkbenchThreadTimelineRepository(database).readActivity(threadId),
    describe: threadId => `thread ${threadId.slice(0, 8)} activity`,
  }),
  readTranscriptHasUndeliveredUserSteer: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, threadId: string) => transcripts.hasUndeliveredUserSteer(threadId),
  }),
  readTranscriptHeldAgentMessageCount: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, threadId: string) => transcripts.countHeldAgentMessages(threadId),
  }),
  readTranscriptDeliveredAgentMessages: defineDatabaseRequest({
    read: "transcript",
    run: ({ transcripts }, threadId: string) => transcripts.readDeliveredAgentMessages(threadId),
  }),
  /** Query errors are an expected answer, so they cross the worker boundary as a value. Search needs the search worker's index. */
  readHistory: defineDatabaseRequest({
    read: "query",
    run: ({ database }, request: HistoryQuery) => historyAnswer(() => new WorkbenchHistoryQueryRepository(database).read(request)),
  }),
  drainHistoryChanges: defineDatabaseRequest({
    run: ({ historyChanges }) => historyChanges.drain(),
  }),
  applyHistoryChanges: defineDatabaseRequest({
    worker: "search",
    run: ({ history }, keys: readonly number[]) => { history.apply(keys); },
    describe: keys => `${keys.length} changed documents`,
  }),
  readCommandAudit: defineDatabaseRequest({
    read: "query",
    run: ({ database }, selection: CommandAuditSelection, query: RemoteCommandAuditQuery) =>
      new WorkbenchCommandAuditRepository(database).read(selection, query),
  }),
  searchHistory: defineDatabaseRequest({
    worker: "search",
    run: ({ database, history }, request: HistoryQuery) => historyAnswer(() => new WorkbenchHistoryQueryRepository(database, history).read(request)),
  }),
  writeTranscriptAsset: defineDatabaseRequest({
    run: ({ database }, input: TranscriptAssetWrite) => new WorkbenchTranscriptAssetStore(database).write(input),
  }),
  readTranscriptAsset: defineDatabaseRequest({
    read: "transcript",
    run: ({ database }, input: TranscriptAssetRead) => new WorkbenchTranscriptAssetStore(database).read(input),
  }),
  readTranscriptComponent: defineDatabaseRequest({
    read: "transcript",
    run: ({ database }, input: TranscriptComponentTarget) => new WorkbenchTranscriptAssetStore(database).readComponent(input),
  }),
  writeTranscriptComponent: defineDatabaseRequest({
    run: ({ database }, input: TranscriptComponentTarget, result: ThreadComponentNode) =>
      new WorkbenchTranscriptAssetStore(database).writeComponent(input, result),
  }),
  readTranscriptCallComponent: defineDatabaseRequest({
    read: "transcript",
    run: ({ database }, input: TranscriptCallComponentTarget) => new WorkbenchTranscriptAssetStore(database).readCallComponent(input),
  }),
  writeTranscriptCallComponent: defineDatabaseRequest({
    run: ({ database }, input: TranscriptCallComponentTarget, result: ThreadComponentNode) =>
      new WorkbenchTranscriptAssetStore(database).writeCallComponent(input, result),
  }),
  recordApprovalOutcome: defineDatabaseRequest({
    run: ({ database }, entry: WorkbenchApprovalOutcomeEntry) => { new WorkbenchApprovalOutcomeRepository(database).record(entry); },
  }),
  readApprovalOutcomes: defineDatabaseRequest({
    read: "core",
    run: ({ database }, threadId: string, turnIds?: readonly string[]) => new WorkbenchApprovalOutcomeRepository(database).read(threadId, turnIds),
  }),
  readWorkflowLedger: defineDatabaseRequest({
    read: "transcript",
    run: ({ database }, threadId: string) => new WorkbenchWorkflowLedgerRepository(database).read(threadId),
  }),
  readLegacyWorkflowSettings: defineDatabaseRequest({
    read: "transcript",
    run: ({ database }, threadId: string) => new WorkbenchWorkflowLedgerRepository(database).readLegacySettings(threadId),
  }),
};
