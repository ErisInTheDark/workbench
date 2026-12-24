/*
 * Exports:
 * - createThreadStateTestDatabase: real relational repositories with explicit synthetic provider metadata admission.
 */
import { after } from "node:test";
import Database from "better-sqlite3";
import { installWorkbenchDatabaseSchema } from "../database/workbench-database-schema";
import WorkbenchThreadStateRelationalRepository from "../database/thread-state/WorkbenchThreadStateRelationalRepository";
import WorkbenchTurnProfileRepository from "../database/thread-state/WorkbenchTurnProfileRepository";
import WorkbenchThreadAgentNameStore from "../database/thread-state/WorkbenchThreadAgentNameStore";
import type WorkbenchDatabaseController from "../database/WorkbenchDatabaseController";
import WorkbenchSubagentRelationshipRepository from "../database/thread-state/WorkbenchSubagentRelationshipRepository";
import WorkbenchTranscriptIdentityRepository from "../database/transcript/WorkbenchTranscriptIdentityRepository";
import WorkbenchThreadIdentityRepository from "../database/thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchProjectRepository from "../database/project/WorkbenchProjectRepository";
import WorkbenchThreadIdentityController from "./WorkbenchThreadIdentityController";
import WorkbenchTranscriptIdentityController from "../transcript/WorkbenchTranscriptIdentityController";
import WorkbenchThreadStateStore from "./WorkbenchThreadStateStore";
import type { WorkbenchThreadStateStoreDatabase } from "./WorkbenchThreadStateStore";
import type { WorkbenchSubagentPersistence, WorkbenchThreadStateCommit } from "../database/thread-state/workbench-thread-state-persistence";
import type { WorkbenchThreadStateRecord } from "./workbench-thread-state-record";
import { getWorkbenchLifecycleTurnId, type WorkbenchHarnessId } from "workbench-shared/workbench/thread/thread-state";
import { parseProjectDocument } from "../database/thread-state/workbench-thread-state-document-source";
import { normalizeThreadDisplayLayout } from "workbench-shared/workbench/thread/thread-display-layout";
import { ProjectIdSchema, WorkbenchItemIdSchema } from "workbench-shared/workbench/identity";

export function createThreadStateTestDatabase(sqlite = new Database(":memory:")) {
  sqlite.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(sqlite);
  for (const harness of ["codex", "copilot", "opencode"]) {
    sqlite.prepare("INSERT OR IGNORE INTO workbench_harnesses(id) VALUES (?)").run(harness);
  }
  after(() => { if (sqlite.open) sqlite.close(); });
  const repository = new WorkbenchThreadStateRelationalRepository(sqlite);
  const relationships = new WorkbenchSubagentRelationshipRepository(sqlite);
  const items = new WorkbenchTranscriptIdentityRepository(sqlite);
  const threadRepository = new WorkbenchThreadIdentityRepository(sqlite);
  const projects = new WorkbenchProjectRepository(sqlite);
  const identities = {
    threads: new WorkbenchThreadIdentityController({
      listThreadIdentities: async () => threadRepository.list(),
      readNativeLocationRelocations: async () => threadRepository.readNativeLocationRelocations(),
      settleThreadRelocation: async (threadId, harness, location) => threadRepository.settleRelocation(threadId, harness, location),
      observeThreadIdentities: async inputs => threadRepository.observeMany(inputs),
      observeTurnIdentities: async inputs => threadRepository.observeTurns(inputs),
      resolveThreadIdentity: async input => threadRepository.resolve(input),
      resolveNativeThreadIdentity: async input => threadRepository.resolveNative(input),
      resolveTurnIdentity: async input => threadRepository.resolveTurn(input),
      reserveReplacementBinding: async input => threadRepository.reserveReplacementBinding(input),
      releaseReplacementBinding: async input => threadRepository.releaseReplacementBinding(input),
    }),
    items: new WorkbenchTranscriptIdentityController({
      admitTranscriptItemIdentities: async inputs => items.admitMany(inputs),
      resolveTranscriptItemIdentity: async input => items.resolve(input),
    }),
  };
  after(() => {
    identities.threads.dispose();
    identities.items.dispose();
  });
  const operations: string[] = [];

  const admitThread = (projectId: string, threadId: string, harness: WorkbenchHarnessId = "codex", nativeThreadId = `native:${threadId}`, nativeLocation = `C:/${projectId}`) => {
    if (threadId === nativeThreadId) throw new Error("Fixture native and canonical thread IDs must differ.");
    projectId = projects.admit(projectId);
    sqlite.prepare("INSERT OR IGNORE INTO workbench_harnesses(id) VALUES (?)").run(harness);
    sqlite.prepare(`
      INSERT OR IGNORE INTO workbench_threads(
        id, project_id, project_root, title, transcript_content_version, created_at, updated_at, activity_at, identity_origin
      ) VALUES (?, ?, ?, ?, 0, 1, 1, 1, 'workbench')
    `).run(threadId, projectId, nativeLocation, threadId);
    const owner = sqlite.prepare("SELECT project_id FROM workbench_threads WHERE id = ?").get(threadId) as { project_id: string };
    if (owner.project_id !== projectId) return;
    sqlite.prepare(`
      INSERT INTO workbench_pending_import_threads(thread_id, harness_id, native_location, native_thread_id, discovered_at, last_seen_at)
      VALUES (?, ?, ?, ?, 1, 1) ON CONFLICT(thread_id) DO UPDATE SET harness_id = excluded.harness_id
    `).run(threadId, harness, nativeLocation, nativeThreadId);
  };
  const admitTurn = (record: WorkbenchThreadStateRecord, turnId: string) => {
    const binding = sqlite.prepare("SELECT native_location, native_thread_id FROM workbench_pending_import_threads WHERE thread_id = ?")
      .get(record.threadId) as { native_location: string; native_thread_id: string };
    sqlite.prepare(`
      INSERT OR IGNORE INTO thread_turns(
        id, thread_id, turn_index, harness_id, native_location, native_thread_id, native_turn_id, state, created_at, identity_origin
      ) VALUES (?, ?, (SELECT COALESCE(MAX(turn_index) + 1, 0) FROM thread_turns WHERE thread_id = ?), ?, ?, ?, ?, 'inProgress', 1, 'workbench')
    `).run(turnId, record.threadId, record.threadId, record.provider, binding.native_location, binding.native_thread_id, `native:${turnId}`);
    sqlite.prepare("UPDATE workbench_threads SET next_turn_index = (SELECT MAX(turn_index) + 1 FROM thread_turns WHERE thread_id = ?) WHERE id = ?")
      .run(record.threadId, record.threadId);
  };
  const admitRecord = (record: WorkbenchThreadStateRecord) => {
    const owner = sqlite.prepare("SELECT project_id FROM workbench_threads WHERE id = ?")
      .get(record.threadId) as { project_id: string } | undefined;
    if (!owner) throw new Error(`Fixture provider did not admit thread ${record.threadId}`);
    admitThread(owner.project_id, record.threadId, record.provider);
    if (record.entryKind === "subagent") admitThread(record.projectId, record.parentThreadId);
    const lifecycle = record.lifecycle;
    const turnId = getWorkbenchLifecycleTurnId(lifecycle);
    if (turnId) admitTurn(record, turnId);
    const questionnaire = record.pendingQuestionnaire;
    if (questionnaire?.turnId) admitTurn(record, questionnaire.turnId);
    if (questionnaire?.itemId) items.admit({ threadId: record.threadId, itemId: WorkbenchItemIdSchema.parse(questionnaire.itemId), sources: [] });
  };
  const database: WorkbenchThreadStateStoreDatabase & WorkbenchSubagentPersistence
    & Pick<WorkbenchDatabaseController, "recordTurnProfile" | "readLatestTurnProfile" | "claimThreadAgentName"> & {
    commitThreadState(changes: WorkbenchThreadStateCommit): Promise<void>;
  } = {
    claimThreadAgentName: async (threadId, candidates, at, currentName) => (
      new WorkbenchThreadAgentNameStore(sqlite).claim(threadId, candidates, at, currentName)
    ),
    recordTurnProfile: async (threadId, turnId, profile) => {
      new WorkbenchTurnProfileRepository(sqlite).record(threadId, turnId, profile);
    },
    readLatestTurnProfile: async (threadId, harness) => new WorkbenchTurnProfileRepository(sqlite).latest(threadId, harness),
    readThreadStateProject: async projectId => {
      operations.push("read:project");
      return repository.readProject(projectId);
    },
    readThreadStateNavigationSummary: async projectId => repository.readNavigationSummary(projectId),
    readThreadStateTitleHistories: async projectId => repository.readTitleHistories(projectId),
    readThreadGitCommits: async threadIds => repository.readGitCommits(threadIds),
    readThreadGitCommitRefs: async threadIds => repository.readGitCommitRefs(threadIds),
    recordThreadGitCommitTimes: async (threadId, times) => { repository.recordGitCommitTimes(threadId, times); },
    writeThreadStateProject: async (projectId, document, titleHistories) => {
      operations.push("commit");
      sqlite.transaction(() => {
        repository.writeProject(projectId, document, titleHistories);
      })();
    },
    readThreadStateArchiveDeadline: async () => repository.readNextArchiveEligibility(),
    readThreadStateArchiveEligible: async before => repository.readArchiveEligible(before),
    commitThreadState: async changes => {
      operations.push("commit");
      sqlite.transaction(() => {
        repository.commit(changes);
      })();
    },
    readSubagents: async query => relationships.read(query),
    readOwnedSubagents: async (parent, project, ids) => relationships.getOwnedMany(parent, project, ids),
    reserveSubagent: async record => {
      return relationships.reserve(record);
    },
    activateSubagent: async (parent, reservation, record) => {
      relationships.activate(parent, reservation, record);
    },
    removeSubagent: async (parent, identifier) => { relationships.remove(parent, identifier); },
    renameSubagent: async (threadId, name, at) => { relationships.renameChild(threadId, name, at); },
    setRemoteSubagentSettled: async (parent, threadId, settledAt) => relationships.setRemoteSettled(parent, threadId, settledAt),
    writeSubagentRoster: async (threadId, siblings) => { relationships.writeRoster(threadId, siblings); },
    readSubagentRoster: async threadId => relationships.readRoster(threadId),
    readRemoteSubagentParents: async (daemonId, threadId) => relationships.parentsOfRemoteChild(daemonId, threadId),
    readRemoteSubagentIds: async parent => relationships.remoteChildIds(parent)[parent] ?? [],
    readUnsettledRemoteSubagents: async () => relationships.unsettledRemoteChildren(),
    writeSubagentShellPolicy: async (parent, rules) => { relationships.writeShellPolicy(parent, rules); },
    readSubagentShellPolicy: async parent => relationships.readShellPolicy(parent),
    writePushedSubagentShellRules: async (threadId, rules) => { relationships.writePushedShellRules(threadId, rules); },
    readSubagentShellLimitRules: async threadId => relationships.readShellLimitRules(threadId),
  };
  const persistence = new WorkbenchThreadStateStore(database);
  return {
    ...database, operations, sqlite, repository, persistence, identities, admitThread, admitRecord,
    async readThreadStateRecords(query: import("../database/thread-state/workbench-thread-state-persistence").WorkbenchThreadRecordQuery) {
      return repository.readRecords(query);
    },
    async seedProject(projectId: string, source: object) {
      const ownerProjectId = projects.admit(projectId);
      const project = parseProjectDocument(JSON.stringify(source), ownerProjectId);
      for (const record of project.records) {
        admitThread(ownerProjectId, record.threadId, record.provider);
        admitRecord(record);
      }
      await database.commitThreadState({
        records: project.records,
        drafts: project.drafts.map(({ pinned, snoozed, ...draft }) => ({ draft, pinned, snoozed })),
        projectProfiles: [{ projectId: ownerProjectId, slot: "new-thread", profile: project.newThreadProfile }],
        layouts: [{ owner: { kind: "project", projectId: ownerProjectId }, revision: 0, displayOrder: project.displayOrder }],
      });
    },
  };
}
