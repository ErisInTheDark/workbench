/*
 * No exports. Tests protect provider-free cold serving of durable thread state, and reconciliation that rewrites nothing
 * when providers report what is already stored.
 */
import assert from "node:assert/strict";
import type { ProcessLogEntry, ProcessLogPort } from "workbench-shared/process/process-log";
import { test } from "node:test";
import Database from "better-sqlite3";
import WorkbenchThreadStateController from "./WorkbenchThreadStateController";
import { createThreadStateTestDatabase } from "./workbench-thread-state-test-database";
import { parseWorkbenchThreadStateEntry } from "./workbench-thread-state-record";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import type { WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";

const fixtureIdentityValues = {
  ProjectId: {
    "project": testProjectIds.project,
  },
};

function record(value: object) {
  const entry = parseWorkbenchThreadStateEntry(value);
  assert.ok(entry.entryKind !== "draft");
  return entry;
}

type ReconcileProject = ConstructorParameters<typeof WorkbenchThreadStateController>[0]["reconcileProject"];

function controller(database: ReturnType<typeof createThreadStateTestDatabase>, log?: ProcessLogPort,
  reconcileProject: ReconcileProject = async () => []) {
  return new WorkbenchThreadStateController({
    ...(log ? { log } : {}),
    resolveProjectId: id => {
      if (id !== fixtureIdentityValues.ProjectId.project) throw new Error("Unknown fixture project.");
      return id;
    },
    getProjectCatalog: () => ({
      data: [{ id: fixtureIdentityValues.ProjectId.project, kind: "git", name: "Project", relativePath: "repo", rootPath: "/repo",
        roots: [{ id: "repo", name: "Repo", relativePath: ".", rootPath: "/repo", isPrimary: true }],
        lastCommitTimeMs: null }],
      rootPath: "/",
    }),
    hasGitArcBlockingSettlement: async () => false,
    resolveGitArc: async () => null,
    resolveGitArcPlan: async () => null,
    runGitArcOwnershipTransition: async (_threadId, operation) => await operation(),
    reconcileProject,
    threadStateStore: database.persistence,
  });
}

test("cold relational startup preserves canonical entries and layout across reopen without provider metadata reads", async () => {
  const sqlite = new Database(":memory:");
  const database = createThreadStateTestDatabase(sqlite);
  const threadId = "43596355-c379-497b-b1e0-2f2619c977a1";
  const turnId = "8997417f-de30-47a7-b63b-fb41e6e8b4e5";
  database.admitThread(fixtureIdentityValues.ProjectId.project, threadId);
  const storedRecord = record({
    entryKind: "thread", identity: { harness: "codex", threadId },
    title: "Saved", activityAt: 2,
    metadata: { archived: false, pinned: false, snoozed: false },
    lifecycle: { kind: "working", reason: "acceptedIntent", settled: false,
      agent: { agentStatus: "completed", turnId } },
  });
  database.admitRecord(storedRecord);
  await database.commitThreadState({
    records: [storedRecord],
    layouts: [{ owner: { kind: "project", projectId: fixtureIdentityValues.ProjectId["project"] },
      revision: 1, displayOrder: { pinned: { [`codex:${threadId}`]: { above: [], below: [] } } } }],
  });
  let current = controller(database);
  try {
    const first = await current.readProject(fixtureIdentityValues.ProjectId.project);
    const entry = first.entries[0]!;
    assert.equal(entry.entryKind, "thread");
    assert.ok(entry.entryKind === "thread");
    assert.equal(entry.identity.threadId, threadId);
    assert.equal(entry.lifecycle.kind, "working");
    assert.ok("agent" in entry.lifecycle && entry.lifecycle.agent && "turnId" in entry.lifecycle.agent);
    assert.equal(entry.lifecycle.agent.turnId, turnId);
    assert.deepEqual(sqlite.prepare("SELECT COUNT(*) AS count FROM thread_items").get(), { count: 0 });
    await current.dispose();
    current = controller(createThreadStateTestDatabase(sqlite));
    const reopened = await current.readProject(fixtureIdentityValues.ProjectId.project);
    assert.deepEqual(reopened.entries, first.entries);
    assert.deepEqual(reopened.displayOrder, first.displayOrder);
    assert.deepEqual(sqlite.pragma("foreign_key_check"), []);
  } finally {
    await current.dispose();
  }
});

test("reopening an already canonical project never rewrites it, with or without a saved layout", async () => {
  for (const layout of [false, true]) {
    const sqlite = new Database(":memory:");
    const database = createThreadStateTestDatabase(sqlite);
    const threadId = "43596355-c379-497b-b1e0-2f2619c977a1";
    database.admitThread(fixtureIdentityValues.ProjectId.project, threadId);
    const storedRecord = record({
      entryKind: "thread", identity: { harness: "codex", threadId }, title: "Saved", activityAt: 2,
      metadata: { archived: false, pinned: false, snoozed: false },
      lifecycle: { kind: "working", reason: "acceptedIntent", settled: false,
        agent: { agentStatus: "completed", turnId: "8997417f-de30-47a7-b63b-fb41e6e8b4e5" } },
    });
    database.admitRecord(storedRecord);
    await database.commitThreadState({
      records: [storedRecord],
      ...(layout ? { layouts: [{ owner: { kind: "project" as const, projectId: fixtureIdentityValues.ProjectId.project },
        revision: 1, displayOrder: { pinned: { [`codex:${threadId}`]: { above: [], below: [] } } } }] } : {}),
    });
    // The first load may canonicalise what the fixture wrote; every later load must not rewrite.
    const first = controller(database);
    await first.readProject(fixtureIdentityValues.ProjectId.project);
    await first.dispose();
    const messages: ProcessLogEntry[] = [];
    const reopened = controller(createThreadStateTestDatabase(sqlite), entry => messages.push(entry));
    try {
      await reopened.readProject(fixtureIdentityValues.ProjectId.project);
      assert.deepEqual(messages.filter(entry => entry.subject?.endsWith("stored state")), [], `layout=${layout}`);
    } finally {
      await reopened.dispose();
    }
  }
});

test("a provider snapshot that matches stored threads rewrites none of them after reopen", async () => {
  const sqlite = new Database(":memory:");
  const threadId = "43596355-c379-497b-b1e0-2f2619c977a1";
  createThreadStateTestDatabase(sqlite).admitThread(fixtureIdentityValues.ProjectId.project, threadId);
  const provider: WorkbenchThreadSidebarEntry = {
    activityAt: 2, entryKind: "thread", title: "Saved",
    identity: { harness: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId) },
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
  };
  const open = async (database: ReturnType<typeof createThreadStateTestDatabase>) => {
    const reconciled = Promise.withResolvers<void>();
    const current = controller(database, undefined, async (_projectId, _signal, accept) => {
      await accept("codex", [provider], { complete: true });
      reconciled.resolve();
      return [];
    });
    await current.readProject(fixtureIdentityValues.ProjectId.project);
    await reconciled.promise;
    return current;
  };
  await (await open(createThreadStateTestDatabase(sqlite))).dispose();

  const database = createThreadStateTestDatabase(sqlite);
  const rewritten: string[] = [];
  const writeChanges = database.persistence.writeChanges.bind(database.persistence);
  database.persistence.writeChanges = async (projectId, changes) => {
    rewritten.push(...(changes.records ?? []).map(record => record.identity.threadId));
    await writeChanges(projectId, changes);
  };
  const reopened = await open(database);
  try {
    assert.deepEqual(rewritten, []);
  } finally {
    await reopened.dispose();
  }
});

test("complete cold serving isolates projects and retains settled cross-harness children", async () => {
  const database = createThreadStateTestDatabase();
  const parentId = fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("7b6a28d5-0aad-4bed-8997-4d3cec747e68");
  const childId = "17cbfbd0-4b9e-41e0-925e-6e5edb833904";
  const foreignId = fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("f5efad70-c326-4947-b0ce-6b389d04cab3");
  for (const [projectId, id] of [[fixtureIdentityValues.ProjectId.project, parentId], [fixtureIdentityValues.ProjectId.project, childId], [testProjectIds.other, foreignId]]) {
    database.admitThread(projectId!, id!);
  }
  await database.commitThreadState({ records: [
    ...[parentId, foreignId].map(threadId => record({
      entryKind: "thread", identity: { harness: "codex", threadId }, title: threadId, activityAt: 2,
      metadata: { archived: false, pinned: true, snoozed: false },
      lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    })),
    record({
      entryKind: "subagent", identity: { harness: "opencode", threadId: childId },
      parentThreadId: parentId, projectId: fixtureIdentityValues.ProjectId.project, name: "Child", profileId: "profile", profileName: "Profile",
      cwd: "/repo", title: "Child", activityAt: 2, createdAt: 1, updatedAt: 2,
      directSubagentIndex: 0, pinned: false,
      lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
    }),
  ] });
  const current = controller(database);
  try {
    const opened = await current.readProject(fixtureIdentityValues.ProjectId.project);
    assert.deepEqual(new Set(opened.entries.map(entry => entry.entryKind !== "draft" && entry.identity.threadId)), new Set([parentId, childId]));
    const children = await database.readThreadStateRecords({ selection: "children", parentThreadId: parentId });
    assert.equal(children.length, 1);
    assert.ok(children[0]?.entryKind === "subagent");
    assert.equal(children[0].parentThreadId, parentId);
    assert.equal(children[0].identity.harness, "opencode");
    assert.deepEqual(await database.readThreadStateRecords({ selection: "threads", projectId: fixtureIdentityValues.ProjectId["project"], threadIds: [foreignId] }), []);
  } finally {
    await current.dispose();
  }
});
