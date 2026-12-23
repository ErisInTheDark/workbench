/*
 * No production exports. Protect affected-fact commits and selection before payload reads.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { getProjectQualifiedThreadDisplayKey, getThreadDisplayThreadKey } from "workbench-shared/workbench/thread/thread-display-layout";
import { createWorkbenchProjectThreadSummary, type WorkbenchThreadDraft, type WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import { projectWorkbenchThreadStateEntry, type WorkbenchThreadStateRecord } from "../../thread/workbench-thread-state-record";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema";
import databaseReleases from "workbench-shared/workbench/database/schema/releases";
import WorkbenchThreadIdentityRepository from "../thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchThreadStateRelationalRepository from "./WorkbenchThreadStateRelationalRepository";
import { parseProjectDocument } from "./workbench-thread-state-document-source";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";

const fixtureIdentityValues = {
  DraftId: {
    "f8b1c9b1-9b70-43af-a3e7-8c9e7d7ee83f": fixtureIdentitySchemas.DraftIdSchema.parse("f8b1c9b1-9b70-43af-a3e7-8c9e7d7ee83f"),
  },
  ProjectId: {
    "other": testProjectIds.other,
    "project": testProjectIds.project,
  },
};

function openDatabase() {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  return database;
}

function seedIdentities(database: Database.Database, projectId: keyof typeof fixtureIdentityValues.ProjectId, ...nativeIds: string[]) {
  const owner = new WorkbenchThreadIdentityRepository(database);
  return nativeIds.map((nativeThreadId) => owner.observe({
    native: { harness: "codex", nativeLocation: `C:/${projectId}`, nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse(nativeThreadId) },
    projectId: fixtureIdentityValues.ProjectId[projectId], projectRoot: `C:/${projectId}`, title: nativeThreadId, createdAt: 1, updatedAt: 2, activityAt: 2,
  }).threadId);
}

test("agent completion intent round-trips without completing working or pending-input threads", () => {
  const database = openDatabase();
  try {
    const [threadId] = seedIdentities(database, "project", "intent");
    assert.ok(threadId);
    const repository = new WorkbenchThreadStateRelationalRepository(database);
    for (const agentStatus of ["completed", "blocked"] as const) {
      const lifecycles: WorkbenchThreadLifecycle[] = [
        { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus } },
        { kind: "needsAttention", reason: "pendingInput", settled: false, requestKey: "question", agent: { agentStatus } },
      ];
      for (const lifecycle of lifecycles) {
        repository.writeRecords([{
          entryKind: "thread", provider: "codex", threadId, title: "Intent", activityAt: 1,
          lifecycle, metadata: { archived: false, pinned: false, snoozed: false },
          profile: null, providerObserved: true, settledAt: null, gitHistoryCleanedAt: null,
          mcpGeneration: null,
        }]);
        assert.deepEqual(repository.readProject(testProjectIds.project).records[0]?.lifecycle, lifecycle);
      }
    }
  } finally { database.close(); }
});

test("an undecodable thread is left out of reads, never removed by the rewrite that follows them", () => {
  const database = openDatabase();
  try {
    const [broken, intact] = seedIdentities(database, "project", "broken", "intact");
    assert.ok(broken && intact);
    const warnings: string[] = [];
    const repository = new WorkbenchThreadStateRelationalRepository(database, undefined, detail => warnings.push(detail));
    repository.writeRecords([broken, intact].map(threadId => ({
      entryKind: "thread" as const, provider: "codex" as const, threadId, title: threadId, activityAt: 1,
      lifecycle: { kind: "stopped" as const, reason: "userMarkedStopped" as const, settled: false as const },
      metadata: { archived: false as const, pinned: false, snoozed: false },
      profile: null, providerObserved: true, settledAt: null, gitHistoryCleanedAt: null, mcpGeneration: null,
    })));
    database.prepare("DELETE FROM workbench_top_level_thread_states WHERE thread_id = ?").run(broken);
    const document = repository.readProject(testProjectIds.project);
    assert.deepEqual(document.records.map(record => record.threadId), [intact]);
    assert.match(warnings.join("\n"), new RegExp(`${broken}.*incomplete`, "u"));
    repository.writeProject(testProjectIds.project, document);
    assert.ok(database.prepare("SELECT 1 FROM workbench_thread_states WHERE thread_id = ?").get(broken), "the unreadable thread's state survives");
  } finally { database.close(); }
});

test("navigation summaries preserve lifecycle counts", () => {
  const database = openDatabase();
  try {
    const [pinned, stopped, working] = seedIdentities(database, "project", "pinned", "stopped", "working");
    assert.ok(pinned && stopped && working);
    const repository = new WorkbenchThreadStateRelationalRepository(database);
    const records: WorkbenchThreadStateRecord[] = [pinned, stopped, working].map((threadId, index) => ({
      entryKind: "thread", provider: "codex", threadId, title: `Thread ${index}`, activityAt: index + 1,
      lifecycle: index === 2
        ? { kind: "working", reason: "acceptedIntent", agent: { agentStatus: "working" }, settled: false }
        : { kind: "stopped", reason: "userMarkedStopped", settled: false },
      metadata: { archived: false, pinned: false, snoozed: false },
      profile: null, providerObserved: true, settledAt: null, gitHistoryCleanedAt: null, mcpGeneration: null,
      titleHistory: [{ title: `Renamed ${index}`, usedAt: 20 }, { title: `Previous ${index}`, usedAt: 10 }],
    }));
    repository.writeRecords(records);
    const full = repository.readProject(testProjectIds.project);
    const entries = full.records.flatMap(record => {
      const projected = projectWorkbenchThreadStateEntry(record);
      return projected ? [projected] : [];
    });
    const expected = createWorkbenchProjectThreadSummary(testProjectIds.project, entries, 0);
    const navigation = repository.readNavigationSummary(testProjectIds.project);
    assert.deepEqual(navigation, expected);
    assert.equal(navigation.counts.working, 1);
    assert.equal(navigation.counts.stopped, 2);
    assert.equal(navigation.unsettledThreads.find(entry => entry.threadId === pinned)?.title, "Renamed 0");
  } finally { database.close(); }
});

test("working recovery selection includes only unsettled threads from its provider across projects", () => {
  const database = openDatabase();
  try {
    const identities = new WorkbenchThreadIdentityRepository(database);
    const make = (harness: "opencode" | "codex", projectId: keyof typeof fixtureIdentityValues.ProjectId, nativeThreadId: string) =>
      identities.observe({
        native: { harness, nativeLocation: `C:/${projectId}`, nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse(nativeThreadId) },
        projectId: fixtureIdentityValues.ProjectId[projectId], projectRoot: `C:/${projectId}`,
        title: nativeThreadId, createdAt: 1, updatedAt: 2, activityAt: 2,
      }).threadId;
    const wanted = make("opencode", "project", "wanted");
    const otherProject = make("opencode", "other", "other-project");
    const wrongProvider = make("codex", "project", "wrong-provider");
    const settled = make("opencode", "project", "settled");
    const repository = new WorkbenchThreadStateRelationalRepository(database);
    const records = [
      [wanted, "opencode", false],
      [otherProject, "opencode", false],
      [wrongProvider, "codex", false],
      [settled, "opencode", true],
    ] as const;
    repository.writeRecords(records.map(([threadId, harness, isSettled]) => ({
      entryKind: "thread" as const,
      provider: harness, threadId,
      title: "Stored thread", activityAt: 1,
      lifecycle: isSettled
        ? { kind: "completed" as const, reason: "userCompleted" as const, settled: true }
        : { kind: "working" as const, reason: "acceptedIntent" as const, agent: { agentStatus: "working" as const }, settled: false },
      metadata: { archived: false, pinned: false, snoozed: false },
      profile: null, providerObserved: true, settledAt: null, gitHistoryCleanedAt: null, mcpGeneration: null,
    })));
    assert.deepEqual(
      new Set(repository.readRecords({ selection: "working", provider: "opencode" }).map(record => record.threadId)),
      new Set([wanted, otherProject]),
    );
  } finally { database.close(); }
});

test("full hydration query growth is per batch rather than per thread", () => {
  let queries = 0;
  const database = new Database(":memory:", { verbose: () => { queries++; } });
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  try {
    const ids = seedIdentities(database, "project", ...Array.from({ length: 40 }, (_, index) => `thread-${index}`));
    const repository = new WorkbenchThreadStateRelationalRepository(database);
    repository.writeRecords(ids.map(threadId => ({
      entryKind: "thread", provider: "codex", threadId, title: "Stored thread", activityAt: 1,
      lifecycle: { kind: "stopped", reason: "userMarkedStopped", settled: false },
      metadata: { archived: false, pinned: false, snoozed: false },
      profile: null, providerObserved: true, settledAt: null, gitHistoryCleanedAt: null, mcpGeneration: null,
    })));
    queries = 0;
    repository.readRecords({ selection: "threads", threadIds: ids.slice(0, 1) });
    const single = queries;
    queries = 0;
    const records = repository.readRecords({ selection: "threads", threadIds: ids });
    assert.equal(records.length, ids.length);
    assert.ok(queries < single * 2, `Hydrating ${ids.length} threads used ${queries} queries versus ${single} for one.`);
  } finally { database.close(); }
});

test("draft-only writes require admitted parents and retained addresses share profiles and layouts", () => {
  const database = openDatabase();
  const repository = new WorkbenchThreadStateRelationalRepository(database);
  const projectId = testProjectIds.independent;
  const legacy = fixtureIdentitySchemas.ProjectIdSchema.parse("old-drafts");
  const draft: WorkbenchThreadDraft = {
    draftId: fixtureIdentityValues.DraftId["f8b1c9b1-9b70-43af-a3e7-8c9e7d7ee83f"], projectId,
    prompt: "retained", profileId: null, attachments: [{ id: "image", url: "image:retained" }],
    composerSettings: { harness: "codex", agentPath: null, model: "model", reasoningEffort: null, serviceTier: null },
    clientUpdatedAt: 1, createdAt: 1, updatedAt: 1,
  };
  try {
    assert.throws(() => repository.readProject(projectId), /project/i);
    assert.throws(() => repository.readDrafts(projectId), /project/i);
    assert.throws(() => repository.readProjectProfile(projectId), /project/i);
    assert.throws(() => repository.readLayout({ kind: "project", projectId }), /project/i);
    assert.throws(() => repository.writeDrafts([{ draft, pinned: false, snoozed: false }]), /project/i);
    assert.equal(database.prepare("SELECT count(*) FROM workbench_projects").pluck().get(), 0);
    database.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(projectId);
    repository.writeDrafts([{ draft, pinned: false, snoozed: false }]);
    assert.ok(database.prepare("SELECT id FROM workbench_projects WHERE id = ?").get(projectId));
    database.prepare("INSERT INTO workbench_project_aliases(alias, project_id) VALUES (?, ?)").run(legacy, projectId);
    repository.commit({
      projectId: legacy,
      drafts: [{ draft: { ...draft, projectId: legacy, prompt: "edited" }, pinned: true, snoozed: false }],
      projectProfiles: [{ projectId: legacy, slot: "new-thread", profile: { kind: "custom", settings: draft.composerSettings } }],
      layouts: [{ owner: { kind: "project", projectId: legacy }, revision: 1, displayOrder: {} }],
    });
    assert.deepEqual(repository.readDrafts(legacy), repository.readDrafts(projectId));
    assert.equal(repository.readDrafts(projectId)[0]?.draft.prompt, "edited");
    assert.equal(repository.readDrafts(projectId)[0]?.draft.projectId, projectId);
    assert.deepEqual(repository.readProjectProfile(legacy), { kind: "custom", settings: draft.composerSettings });
    assert.deepEqual(repository.readLayout({ kind: "project", projectId }), { revision: 1, displayOrder: {} });
    assert.throws(() => repository.commit({
      drafts: [{ draft: { ...draft, prompt: "must roll back" }, pinned: false, snoozed: false }],
      layouts: [{ owner: { kind: "project", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("remote://unregistered/project") }, revision: 0, displayOrder: {} }],
    }), /project/i);
    assert.equal(repository.readDrafts(projectId)[0]?.draft.prompt, "edited");
    const draftKey = fixtureIdentitySchemas.ThreadDisplayKeySchema.parse(`draft:${draft.draftId}`);
    const position = { above: [], below: [] };
    repository.commit({ layouts: [{
      owner: { kind: "pinned" }, revision: 2,
      displayOrder: { pinned: { [getProjectQualifiedThreadDisplayKey(legacy, draftKey)]: position } },
    }] });
    assert.deepEqual(repository.readLayout({ kind: "pinned" }), {
      revision: 2, displayOrder: { pinned: { [getProjectQualifiedThreadDisplayKey(projectId, draftKey)]: position } },
    });
    repository.commit({ projectId, deletedDraftIds: [draft.draftId] });
    assert.deepEqual(repository.readDrafts(legacy), []);
  } finally { database.close(); }
});

test("draft writes reject empty content without rejecting attachment-only drafts", () => {
  const database = openDatabase();
  const repository = new WorkbenchThreadStateRelationalRepository(database);
  const projectId = fixtureIdentityValues.ProjectId.project;
  const draft: WorkbenchThreadDraft = {
    attachments: [],
    clientUpdatedAt: 1,
    composerSettings: { harness: "codex", agentPath: null, model: "model", reasoningEffort: null, serviceTier: null },
    createdAt: 1,
    draftId: fixtureIdentityValues.DraftId["f8b1c9b1-9b70-43af-a3e7-8c9e7d7ee83f"],
    profileId: null,
    projectId,
    prompt: " ",
    updatedAt: 1,
  };
  try {
    database.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(projectId);
    assert.throws(() => repository.writeDrafts([{ draft, pinned: false, snoozed: false }]), /content/i);
    repository.writeDrafts([{
      draft: { ...draft, attachments: [{ id: "shot", url: "image:shot" }] },
      pinned: false,
      snoozed: false,
    }]);
    assert.equal(repository.readDrafts(projectId).length, 1);
  } finally { database.close(); }
});

test("lifecycle upgrade preserves existing facts", () => {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  try {
    installWorkbenchDatabaseSchema(database, { targetVersion: 24 });
    const [threadId] = seedIdentities(database, "project", "thread");
    assert.ok(threadId);
    database.prepare(`INSERT INTO workbench_thread_lifecycle(thread_id, lifecycle_kind, reason, settled, agent_status, updated_at)
      VALUES (?, 'working', 'acceptedIntent', 0, 'working', 7)`).run(threadId);
    const before = database.prepare("SELECT * FROM workbench_thread_lifecycle").all();
    installWorkbenchDatabaseSchema(database, { targetVersion: databaseReleases.threadOwnedLifecycle.version });
    assert.deepEqual(database.prepare("SELECT * FROM workbench_thread_lifecycle").all(), before);
  } finally { database.close(); }
});

test("current lifecycle storage permits thread-owned turnless states", () => {
  const database = openDatabase();
  try {
    const [threadId] = seedIdentities(database, "project", "thread");
    assert.ok(threadId);
    const repository = new WorkbenchThreadStateRelationalRepository(database);
    const record: WorkbenchThreadStateRecord = {
      entryKind: "thread", provider: "codex", threadId, title: "Keep this title", activityAt: 7,
      lifecycle: { kind: "working", reason: "acceptedIntent", agent: { agentStatus: "working" }, settled: false },
      metadata: { archived: false, pinned: true, snoozed: false },
      profile: null, providerObserved: true, settledAt: null, gitHistoryCleanedAt: null, mcpGeneration: null,
    };
    const selection = { selection: "threads" as const, threadIds: [threadId] };
    for (const lifecycle of [
      { kind: "completed", reason: "agentCompleted", agent: { agentStatus: "completed" }, settled: false },
      { kind: "needsAttention", reason: "agentBlocked", agent: { agentStatus: "blocked" }, settled: false },
      { kind: "needsAttention", reason: "pendingInput", requestKey: "question", settled: false },
    ] satisfies WorkbenchThreadLifecycle[]) {
      repository.writeRecords([{ ...record, lifecycle }]);
      assert.deepEqual(repository.readRecords(selection)[0]?.lifecycle, lifecycle);
    }
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("relational batches roll back invalid references and preserve valid draft promotion", () => {
  const database = openDatabase();
  try {
    const [threadId] = seedIdentities(database, "project", "promoted");
    const draft: WorkbenchThreadDraft = {
      draftId: fixtureIdentityValues.DraftId["f8b1c9b1-9b70-43af-a3e7-8c9e7d7ee83f"], projectId: fixtureIdentityValues.ProjectId["project"],
      prompt: "retain this draft", profileId: null,
      composerSettings: { harness: "codex", agentPath: null, model: "model", reasoningEffort: null, serviceTier: null, contextWindowTokens: 500_000 },
      clientUpdatedAt: 1, createdAt: 1, updatedAt: 1,
      attachments: [{ id: "second", url: "image:second" }, { id: "first", url: "image:first" }],
    };
    const projectOwner = { kind: "project" as const, projectId: fixtureIdentityValues.ProjectId.project };
    const pinnedOwner = { kind: "pinned" as const };
    const draftKey = `draft:${draft.draftId}`;
    const threadKey = getThreadDisplayThreadKey(threadId!);
    const position = { above: [], below: [] };
    const projectOrder = { pinned: { [draftKey]: position } };
    const pinnedOrder = { pinned: { [getProjectQualifiedThreadDisplayKey(fixtureIdentityValues.ProjectId["project"], fixtureIdentitySchemas.ThreadDisplayKeySchema.parse(draftKey))]: position } };
    const repository = new WorkbenchThreadStateRelationalRepository(database);
    repository.commit({
      drafts: [{ draft, pinned: true, snoozed: false }],
      layouts: [
        { owner: projectOwner, revision: 1, displayOrder: projectOrder },
        { owner: pinnedOwner, revision: 1, displayOrder: pinnedOrder },
      ],
    });
    assert.deepEqual(repository.readDrafts(fixtureIdentityValues.ProjectId["project"]), [{ draft, pinned: true, snoozed: false }]);
    const record: WorkbenchThreadStateRecord = {
      entryKind: "thread", provider: "codex", threadId: threadId!, title: "promoted", activityAt: 1,
      lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
      metadata: { archived: false, pinned: false, snoozed: false },
      profile: { kind: "custom", settings: draft.composerSettings },
      providerObserved: true, settledAt: null, gitHistoryCleanedAt: null, mcpGeneration: null,
    };
    assert.throws(() => repository.commit({
      records: [record], deletedDraftIds: [draft.draftId],
      layouts: [
        { owner: projectOwner, revision: 2, displayOrder: { pinned: { [threadKey]: position } } },
        { owner: pinnedOwner, revision: 2, displayOrder: {
          pinned: { [getProjectQualifiedThreadDisplayKey(fixtureIdentityValues.ProjectId["project"], fixtureIdentitySchemas.ThreadDisplayKeySchema.parse("draft:missing"))]: position },
        } },
      ],
    }), /missing draft/);
    assert.deepEqual(repository.readDrafts(fixtureIdentityValues.ProjectId["project"]), [{ draft, pinned: true, snoozed: false }]);
    assert.deepEqual(repository.readRecords({ selection: "threads", threadIds: [threadId!] }), []);
    assert.deepEqual(repository.readLayout(projectOwner), { revision: 1, displayOrder: projectOrder });
    assert.deepEqual(repository.readLayout(pinnedOwner), { revision: 1, displayOrder: pinnedOrder });
    const nextPinned = { pinned: { [getProjectQualifiedThreadDisplayKey(fixtureIdentityValues.ProjectId["project"], fixtureIdentitySchemas.ThreadDisplayKeySchema.parse(threadKey))]: position } };
    repository.commit({
      records: [record], deletedDraftIds: [draft.draftId],
      layouts: [
        { owner: projectOwner, revision: 2, displayOrder: { pinned: { [threadKey]: position } } },
        { owner: pinnedOwner, revision: 2, displayOrder: nextPinned },
      ],
    });
    assert.deepEqual(repository.readDrafts(fixtureIdentityValues.ProjectId["project"]), []);
    assert.deepEqual(repository.readLayout(pinnedOwner), { revision: 2, displayOrder: nextPinned });
    assert.equal(repository.readRecords({ selection: "threads", threadIds: [threadId!] })[0]?.title, "promoted");
    assert.deepEqual(repository.readRecords({ selection: "threads", threadIds: [threadId!] })[0]?.profile, record.profile);
    repository.commit({ projectProfiles: [{ projectId: draft.projectId, slot: "new-thread", profile: record.profile }] });
    assert.deepEqual(repository.readProjectProfile(draft.projectId), record.profile);
    // The approval mode rides beside the profile selection for applied threads and new-thread defaults.
    const skipping = { ...record, profile: { kind: "custom" as const, settings: draft.composerSettings, approvalMode: "skip" as const } };
    repository.commit({ records: [skipping], projectProfiles: [{ projectId: draft.projectId, slot: "new-thread", profile: { ...skipping.profile, approvalMode: "auto" } }] });
    assert.equal(repository.readRecords({ selection: "threads", threadIds: [threadId!] })[0]?.profile?.approvalMode, "skip");
    assert.equal(repository.readProjectProfile(draft.projectId)?.approvalMode, "auto");
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("the git startup cache retains compact summaries and layer outlines while live acceptance never rewrites or drifts into it", () => {
  const database = openDatabase();
  try {
    const [threadId] = seedIdentities(database, "project", "arc");
    const record = (title: string, summaryTitle: string): WorkbenchThreadStateRecord => ({
      entryKind: "thread", provider: "codex", threadId: threadId!, title, activityAt: 1,
      lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
      metadata: { archived: false, pinned: false, snoozed: false },
      providerObserved: true, settledAt: null, gitHistoryCleanedAt: null, mcpGeneration: null,
      profile: null, titleHistory: [{ title, usedAt: 1 }],
      gitArc: {
        acceptance: { landingId: "proposal", queuedIds: [] },
        checkpointCommit: "a".repeat(40), claimedPaths: ["one.ts"], intentDescription: "", intentName: "arc", phase: "active",
        proposals: [{
          proposalId: "proposal", status: "proposed",
          summary: {
            committedSha: null, description: "", mode: "commit", title: summaryTitle,
            totals: { files: 1, premise: { additions: 2, deletions: 1 }, tests: { additions: 0, deletions: 0 } },
          },
        }],
        stackLayers: [{ layerId: "layer", proposalIds: ["proposal"], sealedAt: "sealed", title: "layer" }],
        stashedPaths: [],
        updatedAt: "now",
      },
    });
    const repository = new WorkbenchThreadStateRelationalRepository(database);
    repository.writeRecords([record("first", "observed title")]);
    database.exec(`
      CREATE TEMP TRIGGER reject_cache_rewrite BEFORE UPDATE ON workbench_thread_git_observations
      BEGIN SELECT RAISE(ABORT, 'unchanged cache rewritten'); END
    `);
    // Acceptance remains a live Git fact: the unchanged persisted subset is not rewritten.
    repository.commit({ projectId: testProjectIds.project, records: [record("updated", "observed title")] });
    const loaded = repository.readRecords({ selection: "threads", threadIds: [threadId!] })[0]!;
    assert.equal(loaded.title, "updated");
    assert.deepEqual(loaded.gitArc?.proposals, [{
      proposalId: "proposal",
      status: "proposed",
      summary: {
        committedSha: null,
        description: "",
        mode: "commit",
        title: "observed title",
        totals: { files: 1, premise: { additions: 2, deletions: 1 }, tests: { additions: 0, deletions: 0 } },
      },
    }]);
    assert.deepEqual(loaded.gitArc?.stackLayers, [{ layerId: "layer", proposalIds: ["proposal"], sealedAt: "sealed", title: "layer" }]);
    assert.equal(loaded.gitArc && "acceptance" in loaded.gitArc ? loaded.gitArc.acceptance : undefined, undefined);
  } finally { database.close(); }
});

test("permanent commit history is promoted on write but only read per thread, never with project records", () => {
  const database = openDatabase();
  try {
    const [threadId] = seedIdentities(database, "project", "arc");
    const record = (title: string): WorkbenchThreadStateRecord => ({
      entryKind: "thread", provider: "codex", threadId: threadId!, title, activityAt: 1,
      lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
      metadata: { archived: false, pinned: false, snoozed: false },
      providerObserved: true, settledAt: null, gitHistoryCleanedAt: null, mcpGeneration: null,
      profile: null, titleHistory: [{ title, usedAt: 1 }],
      gitArc: {
        checkpointCommit: "a".repeat(40), claimedPaths: [], intentDescription: "", intentName: "arc", phase: "resolved",
        proposals: [{
          proposalId: "proposal", rootId: "root", status: "committed",
          summary: { committedAt: "2026-10-16T00:00:00.000Z", committedSha: "b".repeat(40), description: "", mode: "commit", title: "landed", totals: null },
        }],
        stashedPaths: [],
        updatedAt: "now",
      },
    });
    const repository = new WorkbenchThreadStateRelationalRepository(database);
    repository.writeRecords([record("first")]);
    const history = [{
      committedAt: "2026-10-16T00:00:00.000Z", commitSha: "b".repeat(40), description: "", historyIndex: 0,
      rootId: "root", sourceProposalId: "proposal", title: "landed",
    }];
    assert.deepEqual(repository.readGitCommits([threadId!]), [{ commits: history, threadId }]);
    assert.deepEqual(repository.readGitCommitRefs([threadId!]), [{
      commits: [{ committedAt: "2026-10-16T00:00:00.000Z", commitSha: "b".repeat(40), historyIndex: 0, rootId: "root" }], threadId,
    }]);
    const projectRecords = repository.readProject(testProjectIds.project).records;
    assert.ok(projectRecords.every((stored) => !("gitCommitHistory" in stored)));
    assert.ok(projectRecords.every((stored) => stored.entryKind === "thread" && stored.hasAcceptedCommits), "project reads say which threads have history");

    // An unchanged arc never touches permanent history on later writes.
    database.exec(`
      CREATE TEMP TRIGGER reject_history_rewrite BEFORE UPDATE ON workbench_thread_git_commits
      BEGIN SELECT RAISE(ABORT, 'history rewritten'); END
    `);
    repository.commit({ projectId: testProjectIds.project, records: [record("updated")] });
    assert.deepEqual(repository.readGitCommits([threadId!]), [{ commits: history, threadId }]);
  } finally { database.close(); }
});

test("only a promotion turns a subagent's stored state top-level, for local and remote parents alike", () => {
  const database = openDatabase();
  try {
    const [parentId, localId, remoteId] = seedIdentities(database, "project", "parent", "local-child", "remote-child");
    const repository = new WorkbenchThreadStateRelationalRepository(database);
    const lifecycle = { kind: "needsAttention", reason: "noActiveTurn", settled: false } as const;
    const internal = { profile: null, providerObserved: true, settledAt: null, gitHistoryCleanedAt: null, mcpGeneration: null };
    const top = (threadId: string, title: string): Extract<WorkbenchThreadStateRecord, { entryKind: "thread" }> => ({
      entryKind: "thread", provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
      title, activityAt: 1, lifecycle, metadata: { archived: false, pinned: false, snoozed: false }, ...internal,
    });
    const child = (threadId: string, parent: Record<string, string>): WorkbenchThreadStateRecord => ({
      entryKind: "subagent", provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
      title: threadId, activityAt: 1, lifecycle, createdAt: 1, updatedAt: 1, cwd: "C:/project", directSubagentIndex: 0,
      name: threadId, parentThreadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(parent.threadId!), forwarded: true,
      profileId: "default", profileName: "Default", projectId: testProjectIds.project, ...internal,
      ...(parent.daemonId ? { parentDaemonId: fixtureIdentitySchemas.DaemonIdSchema.parse(parent.daemonId), parentHostname: "tower" } : {}),
    });
    repository.writeRecords([
      top(parentId!, "parent"), child(localId!, { threadId: parentId! }),
      child(remoteId!, { threadId: "remote-parent", daemonId: "22222222-2222-4222-8222-222222222222" }),
    ]);
    assert.throws(() => repository.writeRecords([top(localId!, "discovered")]), /subagent cannot be replaced/u);
    const promoted = (threadId: string, title: string, parent: string): WorkbenchThreadStateRecord => ({
      ...top(threadId, title), promotedFrom: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(parent),
    });
    repository.commit({
      projectId: testProjectIds.project, records: [promoted(localId!, "local", parentId!), promoted(remoteId!, "remote", "remote-parent")],
      promotedThreadIds: [localId!, remoteId!],
    });
    // A promoted thread keeps the name its parent gave it, and a stored name never changes.
    repository.writeRecords([{ ...top(localId!, "local"), name: "renamed" }]);
    const kinds = repository.readRecords({ selection: "threads", threadIds: [localId!, remoteId!] })
      .map(record => [record.threadId, `${record.entryKind}:${record.name}:${record.entryKind === "thread" ? record.promotedFrom : ""}`] as const);
    assert.deepEqual(new Map(kinds), new Map([
      [localId, `thread:${localId}:${parentId}`], [remoteId, `thread:${remoteId}:remote-parent`],
    ]), "a promoted thread remembers the parent it came from, on any daemon");
    assert.deepEqual(database.prepare(`SELECT COUNT(*) AS count FROM workbench_subagent_thread_states`).get(), { count: 0 });
    assert.deepEqual(database.prepare(`SELECT COUNT(*) AS count FROM workbench_remote_subagent_thread_states`).get(), { count: 0 });
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("affected-record writes preserve unchanged caches and roll back an entire failed batch", () => {
  const database = openDatabase();
  try {
    const [firstId, secondId, thirdId] = seedIdentities(database, "project", "first", "second", "third");
    const record = (threadId: string, title: string): WorkbenchThreadStateRecord => ({
      entryKind: "thread", provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId), title, activityAt: 1,
      lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
      metadata: { archived: false, pinned: false, snoozed: false },
      providerObserved: true, settledAt: null, gitHistoryCleanedAt: null, mcpGeneration: null,
      profile: null, titleHistory: [{ title, usedAt: 1 }],
      gitArcPlan: {
        checkpointCommit: "a".repeat(40), intentName: "retained", intentDescription: "",
        scopePaths: ["path.ts"], updatedAt: "retained timestamp",
      },
    });
    const first = record(firstId!, "first");
    const second = record(secondId!, "second");
    const third = record(thirdId!, "third");
    second.titleHistory = [{ title: "Renamed second", usedAt: 2 }];
    const repository = new WorkbenchThreadStateRelationalRepository(database);
    repository.writeRecords([first, second, third]);
    database.exec(`
      CREATE TEMP TRIGGER reject_cache_rewrite BEFORE UPDATE ON workbench_thread_git_observations
      BEGIN SELECT RAISE(ABORT, 'unchanged cache rewritten'); END
    `);
    database.exec(`
      CREATE TEMP TRIGGER reject_neighbour_rewrite BEFORE UPDATE ON workbench_thread_states
      WHEN OLD.thread_id = '${secondId}' BEGIN SELECT RAISE(ABORT, 'neighbour rewritten'); END
    `);
    repository.commit({ projectId: fixtureIdentityValues.ProjectId["project"], records: [{ ...first, title: "updated" }] });
    const loaded = repository.readRecords({ selection: "threads", threadIds: [firstId!] })[0]!;
    assert.equal(loaded.title, "updated");
    assert.deepEqual(loaded.gitArcPlan, first.gitArcPlan);
    assert.deepEqual(loaded.titleHistory, first.titleHistory);
    assert.throws(() => repository.writeRecords([
      { ...first, title: "rolled back" }, { ...second, title: "reject" },
    ]), /neighbour rewritten/);
    assert.equal(repository.readRecords({ selection: "threads", threadIds: [firstId!] })[0]?.title, "updated");
    assert.equal(repository.readRecords({ selection: "threads", threadIds: [secondId!] })[0]?.title, "second");
    const [foreignId] = seedIdentities(database, "other", "foreign");
    assert.throws(() => repository.commit({
      projectId: fixtureIdentityValues.ProjectId["project"],
      records: [{ ...first, title: "not committed" }, record(foreignId!, "foreign")],
    }), /project/i);
    assert.equal(repository.readRecords({ selection: "threads", threadIds: [firstId!] })[0]?.title, "updated");
    assert.deepEqual(repository.readRecords({ selection: "threads", threadIds: [foreignId!] }), []);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("a thread error persists with its failed turn and disappears when the lifecycle moves on", () => {
  const database = openDatabase();
  try {
    const [threadId] = seedIdentities(database, "project", "failed");
    const turnId = fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("failed-turn");
    database.prepare(`INSERT INTO thread_turns(id, thread_id, turn_index, harness_id, native_location, native_thread_id, state, created_at)
      VALUES (?, ?, 0, 'codex', 'C:/project', 'failed', 'failed', 1)`).run(turnId, threadId);
    const repository = new WorkbenchThreadStateRelationalRepository(database);
    const record = (lifecycle: WorkbenchThreadLifecycle): WorkbenchThreadStateRecord => ({
      entryKind: "thread", provider: "codex", threadId: threadId!, title: "Failed", activityAt: 1, lifecycle,
      metadata: { archived: false, pinned: false, snoozed: false },
      profile: null, providerObserved: true, settledAt: null, gitHistoryCleanedAt: null, mcpGeneration: null,
    });
    const failed: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "providerFailed", settled: false, turnId, error: "Model at capacity." };
    repository.writeRecords([record(failed)]);
    const read = () => repository.readRecords({ selection: "threads", threadIds: [threadId!] })[0]?.lifecycle;
    assert.deepEqual(read(), failed);
    repository.writeRecords([record({ ...failed, error: "Different failure." })]);
    assert.deepEqual(read(), { ...failed, error: "Different failure." });
    // Auto resume's arm is the lifecycle, so a restart must read back exactly what it waits for.
    for (const armed of [{ ...failed, resumeAt: 5_000 }, { ...failed, resumeWhenReachable: true as const }, failed]) {
      repository.writeRecords([record(armed)]);
      assert.deepEqual(read(), armed);
    }
    repository.writeRecords([record({ kind: "working", reason: "acceptedIntent", agent: { agentStatus: "working", turnId }, settled: false })]);
    assert.equal(read()?.kind, "working");
    assert.equal(database.prepare("SELECT error_text FROM workbench_thread_lifecycle WHERE thread_id = ?").pluck().get(threadId), null);
  } finally { database.close(); }
});

test("unsupported draft attachments fail source admission rather than disappearing during repair", () => {
  assert.throws(() => parseProjectDocument(JSON.stringify({
    version: 4, records: [], drafts: [{
      draftId: fixtureIdentitySchemas.DraftIdSchema.parse("16263085-fd8e-4555-ac66-adf75d59f7c2"), harness: "codex",
      attachments: [{ provider: "opaque" }],
    }],
  }), fixtureIdentityValues.ProjectId["project"]), /unsupported draft attachments/);
});

test("live reads retain parent-status inputs without decoding settled history", () => {
  const database = openDatabase();
  try {
    database.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(fixtureIdentityValues.ProjectId.other);
    const [live, settled, archived, later, child] = seedIdentities(database, "project", "live", "settled", "archived", "later", "child");
    for (const [index, threadId] of [live!, settled!, archived!, later!, child!].entries()) {
      const isSettled = threadId !== live && threadId !== child;
      database.prepare(`
        INSERT INTO workbench_thread_states(thread_id, thread_kind, title, activity_at, provider_observed)
        VALUES (?, ?, ?, ?, 1)
      `).run(threadId, threadId === child ? "subagent" : "topLevel", threadId, index + 1);
      database.prepare(`
        INSERT INTO workbench_thread_lifecycle(thread_id, lifecycle_kind, reason, settled, updated_at) VALUES (?, ?, ?, ?, 1)
      `).run(threadId, isSettled ? "completed" : "needsAttention", isSettled ? "providerInactive" : "noActiveTurn", Number(isSettled));
      database.prepare("INSERT INTO workbench_thread_retention(thread_id, settled_at) VALUES (?, ?)").run(threadId, isSettled ? index + 1 : null);
      if (threadId === child) {
        database.prepare(`
          INSERT INTO workbench_subagent_thread_states(
            thread_id, thread_kind, parent_thread_id, cwd, profile_id, profile_name,
            direct_subagent_index, created_at, updated_at, pinned
          ) VALUES (?, 'subagent', ?, 'C:/project', 'profile', 'profile', 0, 1, 1, 0)
        `).run(threadId, live);
        database.prepare("INSERT INTO workbench_thread_agent_names(thread_id, name, named_at) VALUES (?, 'child', 1)").run(threadId);
      } else {
        database.prepare(`
          INSERT INTO workbench_top_level_thread_states(thread_id, thread_kind, archived)
          VALUES (?, 'topLevel', ?)
        `).run(threadId, Number(threadId === archived));
      }
    }
    database.prepare(`
      INSERT INTO workbench_thread_git_observations(id, thread_id, observation_kind, has_value)
      VALUES ('incomplete-archive-observation', ?, 'arc', 1)
    `).run(archived);
    const warnings: string[] = [];
    const repository = new WorkbenchThreadStateRelationalRepository(database, undefined, detail => warnings.push(detail));
    assert.deepEqual(new Set(repository.readRecords({ selection: "live", projectId: fixtureIdentityValues.ProjectId["project"] }).map(record => record.threadId)), new Set([live, child]));
    assert.deepEqual(repository.readRecords({ selection: "children", parentThreadId: live! }).map(record => record.threadId), [child]);
    assert.deepEqual(repository.readRecords({ selection: "threads", projectId: fixtureIdentityValues.ProjectId["other"], threadIds: [live!] }), []);
    assert.equal(repository.readNextArchiveEligibility(), 2);
    assert.deepEqual(repository.readArchiveEligible(2).map(({ record }) => record.threadId), [settled]);
    database.prepare("UPDATE workbench_thread_retention SET settled_at = 10 WHERE thread_id = ?").run(settled);
    assert.equal(repository.readNextArchiveEligibility(), 4, "settling after the last item restarts the archive clock, so a later settled thread comes due first");
    assert.deepEqual(repository.readArchiveEligible(2), []);
    database.prepare("UPDATE workbench_thread_retention SET settled_at = 2 WHERE thread_id = ?").run(settled);
    assert.equal(repository.readProjectActivity(fixtureIdentityValues.ProjectId["project"]), 5);
    const [incomplete] = repository.readRecords({ selection: "threads", threadIds: [archived!] });
    assert.equal(incomplete?.gitArc, undefined, "an incomplete cached arc reads as absent");
    assert.match(warnings.join("\n"), /unique summary/);
    database.prepare("DELETE FROM workbench_thread_git_observations WHERE thread_id = ?").run(archived);
    assert.equal(repository.readRecords({ selection: "project", projectId: fixtureIdentityValues.ProjectId["project"] }).length, 5);
    database.prepare("UPDATE workbench_thread_lifecycle SET lifecycle_kind = 'completed', reason = 'providerInactive', settled = 1 WHERE thread_id = ?").run(live);
    assert.deepEqual(new Set(repository.readRecords({ selection: "live", projectId: fixtureIdentityValues.ProjectId["project"] }).map(record => record.threadId)), new Set([live, child]));
    database.prepare("UPDATE workbench_thread_lifecycle SET lifecycle_kind = 'completed', reason = 'providerInactive', settled = 1 WHERE thread_id = ?").run(child);
    assert.deepEqual(repository.readRecords({ selection: "live", projectId: fixtureIdentityValues.ProjectId["project"] }), []);
  } finally { database.close(); }
});
