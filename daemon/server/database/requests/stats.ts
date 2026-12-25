/*
 * Exports:
 * - statsRequests: database requests for usage and claim statistics, rate limits, agent feedback, and turn work recording.
 */
import type { WorkbenchClaimStatsRequest } from "workbench-shared/workbench/stats/workbench-stats-claims-contract";
import type { WorkbenchStatsRange, WorkbenchStatsReadRequest } from "workbench-shared/workbench/stats/workbench-stats-contract";
import type {
  WorkbenchFeedbackReadRequest, WorkbenchFeedbackRecord, WorkbenchFeedbackState,
} from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import type { WorkbenchGitClaimRename, WorkbenchGitClaimSnapshot } from "../../stats/git-claim-observation.ts";
import WorkbenchClaimStatsRepository from "../stats/WorkbenchClaimStatsRepository.ts";
import WorkbenchFeedbackRepository, {
  type WorkbenchFiledFeedbackRequest, type WorkbenchUntriagedFeedbackRequest,
} from "../stats/WorkbenchFeedbackRepository.ts";
import type { WorkbenchRateLimitObservation, WorkbenchStoredStatsSection } from "../stats/WorkbenchStatsRepository.ts";
import WorkbenchTurnWorkRepository from "../stats/WorkbenchTurnWorkRepository.ts";
import { defineDatabaseRequest } from "./define-database-request.ts";

export const statsRequests = {
  recordStatsClaimSnapshot: defineDatabaseRequest({
    run: ({ stats }, snapshot: WorkbenchGitClaimSnapshot) => { stats.recordClaimSnapshot(snapshot); },
  }),
  recordStatsRateLimits: defineDatabaseRequest({
    run: ({ stats }, observation: WorkbenchRateLimitObservation) => { stats.recordRateLimits(observation); },
  }),
  readStatsSection: defineDatabaseRequest({
    read: "stats",
    run: (
      { stats },
      request: WorkbenchStatsReadRequest & { section: WorkbenchStoredStatsSection },
      now: number | undefined,
      renames: readonly WorkbenchGitClaimRename[],
      workbenchProjectId: string | null,
    ) => stats.read(request, now, renames, workbenchProjectId),
  }),
  readStatsClaimedRoots: defineDatabaseRequest({
    read: "stats",
    run: ({ stats }, projectIds: readonly string[] | null, range: WorkbenchStatsRange | "all", now?: number) => stats.claimedRoots(projectIds, range, now),
  }),
  readClaimStats: defineDatabaseRequest({
    read: "stats",
    run: ({ database }, request: WorkbenchClaimStatsRequest, now?: number, renames: readonly WorkbenchGitClaimRename[] = []) => (
      new WorkbenchClaimStatsRepository(database).read(request, now, renames)
    ),
  }),
  recordFeedback: defineDatabaseRequest({
    run: ({ database }, entry: WorkbenchFeedbackRecord, now: number = Date.now()) => new WorkbenchFeedbackRepository(database).record(entry, now).id,
  }),
  setFeedbackState: defineDatabaseRequest({
    run: ({ database }, ids: readonly number[], state: WorkbenchFeedbackState, now: number = Date.now()) => (
      new WorkbenchFeedbackRepository(database).setState(ids, state, now)
    ),
  }),
  readFeedback: defineDatabaseRequest({
    read: "stats",
    run: ({ database }, request: WorkbenchFeedbackReadRequest, now?: number) => new WorkbenchFeedbackRepository(database).read(request, now),
  }),
  readUntriagedFeedback: defineDatabaseRequest({
    read: "stats",
    run: ({ database }, request: WorkbenchUntriagedFeedbackRequest) => new WorkbenchFeedbackRepository(database).untriaged(request),
  }),
  readFiledFeedback: defineDatabaseRequest({
    read: "stats",
    run: ({ database }, request: WorkbenchFiledFeedbackRequest) => new WorkbenchFeedbackRepository(database).filedAfter(request),
  }),
  repairStatsAttributions: defineDatabaseRequest({
    run: ({ statsAttribution }, now: number) => ({ changes: statsAttribution.repair(now) }),
  }),
  recordTurnWork: defineDatabaseRequest({
    run: ({ database }, after: number, maxTurns: number, now: number) => new WorkbenchTurnWorkRepository(database).recordPending(after, maxTurns, now),
  }),
};
