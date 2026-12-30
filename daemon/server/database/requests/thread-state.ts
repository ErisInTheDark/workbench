/*
 * Exports:
 * - threadStateRequests: database requests for relational thread state (project documents, records, drafts, profiles, layouts,
 *   archive facts, Git commits), immutable turn profiles, subagent relationships, parents' shell policies and each thread's durable usage-limited provider and reset time; each runs in its own transaction.
 */
import type { WorkbenchHarness, WorkbenchSubagentRelationship } from "workbench-shared/types";
import { WorkbenchHarnessSchema } from "workbench-shared/workbench/thread/thread-state";
import type { SiblingRosterEntry } from "workbench-shared/workbench/network/network-remote-calls";
import type { AgentNameOrigin } from "workbench-shared/workbench/thread/agent-name";
import type { DaemonId, ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { WorkbenchSubagentReservation } from "../../subagents/workbench-subagent-record.ts";
import type { SubagentShellLimitRule, SubagentShellRule } from "../../lib/workbench/subagent/subagent-shell-policy.ts";
import type { WorkbenchStoredThreadTitleHistory } from "../../thread/WorkbenchThreadStateStore.ts";
import WorkbenchSubagentRelationshipRepository from "../thread-state/WorkbenchSubagentRelationshipRepository.ts";
import type { WorkbenchThreadGitCommitTime } from "../thread-state/WorkbenchThreadStateGitRepository.ts";
import type { WorkbenchThreadLayoutOwner } from "../thread-state/WorkbenchThreadStateLayoutRepository.ts";
import type {
  WorkbenchSubagentRelationshipRead,
  WorkbenchThreadRecordQuery,
  WorkbenchThreadStateCommit,
  WorkbenchThreadStateProjectDocument,
} from "../thread-state/workbench-thread-state-persistence.ts";
import { defineDatabaseRequest, type WorkbenchDatabaseWorkerContext } from "./define-database-request.ts";
import WorkbenchTurnProfileRepository from "../thread-state/WorkbenchTurnProfileRepository.ts";
import type { WorkbenchComposerProfileTargetSelection } from "workbench-shared/types";

type ThreadState = WorkbenchDatabaseWorkerContext["threadState"];

function inTransaction<Result>(context: WorkbenchDatabaseWorkerContext, run: (threadState: ThreadState) => Result) {
  return context.database.transaction(() => run(context.threadState))();
}

function subagents<Result>(context: WorkbenchDatabaseWorkerContext, run: (repository: WorkbenchSubagentRelationshipRepository) => Result) {
  const repository = new WorkbenchSubagentRelationshipRepository(context.database);
  return context.database.transaction(() => run(repository))();
}

const stateRead = { read: "core", ordering: "threadStateRead" } as const;

export const threadStateRequests = {
  recordTurnProfile: defineDatabaseRequest({
    run: ({ database }, threadId: string, turnId: string, profile: WorkbenchComposerProfileTargetSelection) => {
      new WorkbenchTurnProfileRepository(database).record(threadId, turnId, profile);
    },
  }),
  readLatestTurnProfile: defineDatabaseRequest({
    ...stateRead, run: ({ database }, threadId: string, harness: string) => new WorkbenchTurnProfileRepository(database).latest(threadId, harness),
  }),
  readThreadStateNavigationSummary: defineDatabaseRequest({
    ...stateRead, run: (context, projectId: ProjectId) => inTransaction(context, state => state.readNavigationSummary(projectId)),
  }),
  readThreadStateProject: defineDatabaseRequest({
    ...stateRead, run: (context, projectId: ProjectId) => inTransaction(context, state => state.readProject(projectId)),
  }),
  readThreadStateTitleHistories: defineDatabaseRequest({
    ...stateRead, run: (context, projectId: ProjectId) => inTransaction(context, state => state.readTitleHistories(projectId)),
  }),
  readThreadStateRecords: defineDatabaseRequest({
    ...stateRead, run: (context, query: WorkbenchThreadRecordQuery) => inTransaction(context, state => state.readRecords(query)),
  }),
  readThreadStateDrafts: defineDatabaseRequest({
    ...stateRead, run: (context, projectId: ProjectId) => inTransaction(context, state => state.readDrafts(projectId)),
  }),
  readThreadStateProfile: defineDatabaseRequest({
    ...stateRead, run: (context, projectId: ProjectId) => inTransaction(context, state => state.readProjectProfile(projectId)),
  }),
  readThreadStateLayout: defineDatabaseRequest({
    ...stateRead, run: (context, owner: WorkbenchThreadLayoutOwner) => inTransaction(context, state => state.readLayout(owner)),
  }),
  readThreadStateArchiveDeadline: defineDatabaseRequest({
    ...stateRead, run: context => inTransaction(context, state => state.readNextArchiveEligibility()),
  }),
  readThreadStateActivity: defineDatabaseRequest({
    ...stateRead, run: (context, projectId: ProjectId) => inTransaction(context, state => state.readProjectActivity(projectId)),
  }),
  readThreadStateArchiveEligible: defineDatabaseRequest({
    ...stateRead, run: (context, activeBefore: number) => inTransaction(context, state => state.readArchiveEligible(activeBefore)),
  }),
  writeThreadStateProject: defineDatabaseRequest({
    ordering: "threadStateWrite",
    run: (context, projectId: ProjectId, document: WorkbenchThreadStateProjectDocument, titleHistories?: readonly WorkbenchStoredThreadTitleHistory[]) => {
      inTransaction(context, state => state.writeProject(projectId, document, titleHistories));
    },
  }),
  commitThreadState: defineDatabaseRequest({
    ordering: "threadStateWrite",
    run: (context, changes: WorkbenchThreadStateCommit) => { inTransaction(context, state => state.commit(changes)); },
    describe: changes => [
      `${changes.records?.length ?? 0} records`, `${changes.drafts?.length ?? 0} drafts`,
      `${(changes.deletedThreadIds?.length ?? 0) + (changes.deletedDraftIds?.length ?? 0)} deletions`,
      `${changes.layouts?.length ?? 0} layouts`,
    ].join(", "),
  }),
  readThreadGitCommits: defineDatabaseRequest({
    read: "core",
    run: (context, threadIds: readonly WorkbenchThreadId[]) => inTransaction(context, state => state.readGitCommits(threadIds)),
    local: threadIds => threadIds.length ? undefined : { value: [] },
  }),
  readThreadGitCommitRefs: defineDatabaseRequest({
    read: "core",
    run: (context, threadIds: readonly WorkbenchThreadId[]) => inTransaction(context, state => state.readGitCommitRefs(threadIds)),
    local: threadIds => threadIds.length ? undefined : { value: [] },
  }),
  recordThreadGitCommitTimes: defineDatabaseRequest({
    run: (context, threadId: WorkbenchThreadId, times: readonly WorkbenchThreadGitCommitTime[]) => {
      inTransaction(context, state => state.recordGitCommitTimes(threadId, times));
    },
    local: (_threadId, times) => times.length ? undefined : { value: undefined },
  }),
  findThreadGitCommitOwners: defineDatabaseRequest({
    read: "core",
    run: (context, projectId: ProjectId, commitShas: readonly string[]) => inTransaction(context, state => state.findGitCommitOwners(projectId, commitShas)),
  }),
  readSubagents: defineDatabaseRequest({
    read: "core",
    run: (context, query: WorkbenchSubagentRelationshipRead) => subagents(context, repository => {
      const records = repository.read(query);
      if (records === null) throw new Error("Unexpected subagent list response.");
      return records;
    }),
  }),
  readOwnedSubagents: defineDatabaseRequest({
    read: "core",
    run: (context, parentThreadId: WorkbenchThreadId, projectId: ProjectId, threadIds: readonly WorkbenchThreadId[]) => (
      subagents(context, repository => repository.getOwnedMany(parentThreadId, projectId, threadIds))
    ),
  }),
  reserveSubagent: defineDatabaseRequest({
    run: (context, record: Omit<WorkbenchSubagentReservation, "directSubagentIndex">, origin: AgentNameOrigin) => (
      subagents(context, repository => repository.reserve(record, origin))
    ),
  }),
  activateSubagent: defineDatabaseRequest({
    run: (context, parentThreadId: WorkbenchThreadId, reservationId: string, record: WorkbenchSubagentRelationship) => {
      subagents(context, repository => repository.activate(parentThreadId, reservationId, record));
    },
  }),
  removeSubagent: defineDatabaseRequest({
    run: (context, parentThreadId: WorkbenchThreadId, identifier: string) => {
      subagents(context, repository => repository.remove(parentThreadId, identifier));
    },
  }),
  renameSubagent: defineDatabaseRequest({
    run: (context, threadId: WorkbenchThreadId, name: string, at: number) => {
      subagents(context, repository => repository.renameChild(threadId, name, at));
    },
  }),
  setRemoteSubagentSettled: defineDatabaseRequest({
    run: (context, parentThreadId: WorkbenchThreadId, threadId: WorkbenchThreadId, settledAt: number | null) => (
      subagents(context, repository => repository.setRemoteSettled(parentThreadId, threadId, settledAt))
    ),
  }),
  writeSubagentRoster: defineDatabaseRequest({
    run: (context, threadId: WorkbenchThreadId, siblings: readonly SiblingRosterEntry[]) => {
      subagents(context, repository => repository.writeRoster(threadId, siblings));
    },
  }),
  readRemoteSubagentParents: defineDatabaseRequest({
    read: "core",
    run: (context, daemonId: DaemonId, threadId: WorkbenchThreadId) => subagents(context, repository => repository.parentsOfRemoteChild(daemonId, threadId)),
  }),
  readRemoteSubagentIds: defineDatabaseRequest({
    read: "core",
    run: (context, parentThreadId: WorkbenchThreadId) => subagents(context, repository => repository.remoteChildIds(parentThreadId)[parentThreadId] ?? []),
  }),
  readUnsettledRemoteSubagents: defineDatabaseRequest({
    read: "core",
    run: context => subagents(context, repository => repository.unsettledRemoteChildren()),
  }),
  readSubagentRoster: defineDatabaseRequest({
    read: "core",
    run: (context, threadId: WorkbenchThreadId) => subagents(context, repository => repository.readRoster(threadId)),
  }),
  writeSubagentShellPolicy: defineDatabaseRequest({
    run: (context, parentThreadId: WorkbenchThreadId, rules: readonly SubagentShellRule[]) => {
      subagents(context, repository => repository.writeShellPolicy(parentThreadId, rules));
    },
  }),
  readSubagentShellPolicy: defineDatabaseRequest({
    read: "core",
    run: (context, parentThreadId: WorkbenchThreadId) => subagents(context, repository => repository.readShellPolicy(parentThreadId)),
  }),
  writePushedSubagentShellRules: defineDatabaseRequest({
    run: (context, threadId: WorkbenchThreadId, rules: readonly SubagentShellLimitRule[]) => {
      subagents(context, repository => repository.writePushedShellRules(threadId, rules));
    },
  }),
  readSubagentShellLimitRules: defineDatabaseRequest({
    read: "core",
    run: (context, threadId: WorkbenchThreadId) => subagents(context, repository => repository.readShellLimitRules(threadId)),
  }),
  readUsageLimitedProvider: defineDatabaseRequest({
    ...stateRead,
    run: (context, threadId: string, now: number): WorkbenchHarness | null => {
      const row = context.database.prepare(
        "SELECT harness FROM workbench_thread_usage_limits WHERE thread_id = ? AND limited_until > ?",
      ).get(threadId, now) as { harness: string } | undefined;
      return row ? WorkbenchHarnessSchema.parse(row.harness) : null;
    },
  }),
  /** A reset on the same provider only ever moves later; a limit on another provider replaces it, the thread having moved there. */
  recordThreadUsageLimit: defineDatabaseRequest({
    ordering: "threadStateWrite",
    run: (context, threadId: string, harness: WorkbenchHarness, limitedUntil: number) => {
      context.database.prepare(`
        INSERT INTO workbench_thread_usage_limits (thread_id, harness, limited_until) VALUES (?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET
          limited_until = CASE WHEN harness = excluded.harness THEN MAX(limited_until, excluded.limited_until) ELSE excluded.limited_until END,
          harness = excluded.harness
      `).run(threadId, harness, limitedUntil);
    },
  }),
  clearProviderUsageLimits: defineDatabaseRequest({
    ordering: "threadStateWrite",
    run: (context, harness: WorkbenchHarness) => {
      context.database.prepare("DELETE FROM workbench_thread_usage_limits WHERE harness = ?").run(harness);
    },
  }),
  /** Only while the thread still waits on that provider, so a limit recorded on another one stands. */
  clearThreadUsageLimit: defineDatabaseRequest({
    ordering: "threadStateWrite",
    run: (context, threadId: string, harness: WorkbenchHarness) => {
      context.database.prepare("DELETE FROM workbench_thread_usage_limits WHERE thread_id = ? AND harness = ?").run(threadId, harness);
    },
  }),
};
