/*
 * Exports: none. Tests protect headless thread ownership, mutations, durability, and publication fences.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { formatProcessLog, type ProcessLogEntry } from "workbench-shared/process/process-log";
import { stripTerminalStyle } from "workbench-shared/process/terminal-style";
import WorkbenchThreadStateControllerOwner, { type WorkbenchThreadStateControllerOptions } from "./WorkbenchThreadStateController";
import WorkbenchTurnRecoveryController from "../WorkbenchTurnRecoveryController";
import type { WorkbenchComposerProfile, WorkbenchComposerProfileTargetSelection } from "workbench-shared/types";
import { WorkbenchThreadStateMutationResultSchema, WorkbenchThreadTitleMutationResultSchema, type WorkbenchGitArcLifecycleState, type WorkbenchThreadGitCommit, type WorkbenchThreadObservationSnapshot, type WorkbenchThreadSidebarEntry, type WorkbenchThreadSidebarSnapshot } from "workbench-shared/workbench/thread/thread-state";
import WorkbenchDatabaseController from "../database/WorkbenchDatabaseController";
import WorkbenchThreadStateStore, { type WorkbenchStoredThreadTitleHistory, type WorkbenchThreadStatePersistence } from "./WorkbenchThreadStateStore";
import { normalizeProviderSidebarEntry as normalizeSidebarEntry } from "./WorkbenchThreadStateFeature";
import { parseProjectDocument } from "../database/thread-state/workbench-thread-state-document-source";
import { createWorkbenchProjectThreadSummary, getWorkbenchAutoResumeCause, withWorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import { projectWorkbenchThreadStateEntry } from "./workbench-thread-state-record";
import { SETTLED_ARCHIVE_AGE_MS } from "./WorkbenchThreadArchiveController";

import { DaemonIdSchema, ProjectIdSchema, WorkbenchTurnIdSchema, WorkbenchThreadIdSchema, type ProjectId, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";

const plainLog = (entry: ProcessLogEntry) => stripTerminalStyle(formatProcessLog(entry));

function normalizeProviderSidebarEntry(harness: Parameters<typeof normalizeSidebarEntry>[0], value: unknown) {
  return normalizeSidebarEntry(harness, value, {
    knownThread: reference => ({ threadId: WorkbenchThreadIdSchema.parse(reference) }),
    knownTurn: reference => ({ turnId: WorkbenchTurnIdSchema.parse(reference) }),
  });
}

const fixtureProjectIds = {
  "alpha": ProjectIdSchema.parse("alpha"),
  "beta": ProjectIdSchema.parse("beta"),
  "owner": ProjectIdSchema.parse("owner"),
  "project": ProjectIdSchema.parse("project"),
  "project-a": ProjectIdSchema.parse("project-a"),
  "project-b": ProjectIdSchema.parse("project-b"),
  "viewed": ProjectIdSchema.parse("viewed"),
};

const fixtureTurnIds = {
  "active-turn": WorkbenchTurnIdSchema.parse("active-turn"),
  "child-turn": WorkbenchTurnIdSchema.parse("child-turn"),
  "named-turn": WorkbenchTurnIdSchema.parse("named-turn"),
  "neutral-turn": WorkbenchTurnIdSchema.parse("neutral-turn"),
  "new-turn": WorkbenchTurnIdSchema.parse("new-turn"),
  "next-turn": WorkbenchTurnIdSchema.parse("next-turn"),
  "old-turn": WorkbenchTurnIdSchema.parse("old-turn"),
  "pending-turn": WorkbenchTurnIdSchema.parse("pending-turn"),
  "turn": WorkbenchTurnIdSchema.parse("turn"),
};

const fixtureThreadIds = {
  "a": WorkbenchThreadIdSchema.parse("a"),
  "accepted": WorkbenchThreadIdSchema.parse("accepted"),
  "active": WorkbenchThreadIdSchema.parse("active"),
  "attention": WorkbenchThreadIdSchema.parse("attention"),
  "b": WorkbenchThreadIdSchema.parse("b"),
  "c": WorkbenchThreadIdSchema.parse("c"),
  "child": WorkbenchThreadIdSchema.parse("child"),
  "child-thread": WorkbenchThreadIdSchema.parse("child-thread"),
  "existing": WorkbenchThreadIdSchema.parse("existing"),
  "headless": WorkbenchThreadIdSchema.parse("headless"),
  "history-thread": WorkbenchThreadIdSchema.parse("history-thread"),
  "kept-thread": WorkbenchThreadIdSchema.parse("kept-thread"),
  "known": WorkbenchThreadIdSchema.parse("known"),
  "late": WorkbenchThreadIdSchema.parse("late"),
  "materialized": WorkbenchThreadIdSchema.parse("materialized"),
  "named": WorkbenchThreadIdSchema.parse("named"),
  "neutral": WorkbenchThreadIdSchema.parse("neutral"),
  "old": WorkbenchThreadIdSchema.parse("old"),
  "ordinary": WorkbenchThreadIdSchema.parse("ordinary"),
  "parent": WorkbenchThreadIdSchema.parse("parent"),
  "pending": WorkbenchThreadIdSchema.parse("pending"),
  "provider": WorkbenchThreadIdSchema.parse("provider"),
  "questionnaire": WorkbenchThreadIdSchema.parse("questionnaire"),
  "retained": WorkbenchThreadIdSchema.parse("retained"),
  "root-thread": WorkbenchThreadIdSchema.parse("root-thread"),
  "snooze-question": WorkbenchThreadIdSchema.parse("snooze-question"),
  "source": WorkbenchThreadIdSchema.parse("source"),
  "stale": WorkbenchThreadIdSchema.parse("stale"),
  "target": WorkbenchThreadIdSchema.parse("target"),
  "terminal": WorkbenchThreadIdSchema.parse("terminal"),
  "thread": WorkbenchThreadIdSchema.parse("thread"),
  "top": WorkbenchThreadIdSchema.parse("top"),
  "waiting-thread": WorkbenchThreadIdSchema.parse("waiting-thread"),
  "working": WorkbenchThreadIdSchema.parse("working"),
};

type DefaultedOption = "resolveProjectId" | "settleGitArc" | "resolveGitArc" | "resolveGitArcPlan"
  | "runGitArcOwnershipTransition" | "threadStateStore" | "threadProvider";
type TestControllerOptions = Omit<WorkbenchThreadStateControllerOptions, DefaultedOption>
  & Partial<Pick<WorkbenchThreadStateControllerOptions, DefaultedOption>>
  & {
    storageRoot: string;
    onProject?: (snapshot: WorkbenchThreadSidebarSnapshot) => void;
  };

class MemoryThreadStatePersistence implements WorkbenchThreadStatePersistence {
  readonly projects = new Map<ProjectId, object>();
  readonly titleHistories = new Map<string, WorkbenchStoredThreadTitleHistory[]>();

  async writeChanges(projectId: ProjectId, changes: Parameters<WorkbenchThreadStatePersistence["writeChanges"]>[1]) {
    const document = parseProjectDocument(JSON.stringify(this.projects.get(projectId) ?? { version: 4, records: [], drafts: [] }), projectId);
    const records = new Map(document.records.map(record => [record.threadId, record]));
    for (const record of changes.records ?? []) records.set(record.threadId, record);
    for (const threadId of changes.deletedThreadIds ?? []) records.delete(threadId);
    const drafts = new Map(document.drafts.map(draft => [draft.draftId, draft]));
    for (const stored of changes.drafts ?? []) drafts.set(stored.draft.draftId, { ...stored.draft, pinned: stored.pinned, snoozed: stored.snoozed });
    for (const draftId of changes.deletedDraftIds ?? []) drafts.delete(draftId);
    const histories = new Map((this.titleHistories.get(projectId) ?? []).map(history => [history.threadId, history]));
    for (const record of changes.records ?? []) {
      if (record.titleHistory !== undefined) histories.set(record.threadId, { threadId: record.threadId, titles: record.titleHistory });
    }
    const layout = changes.layouts?.find(layout => layout.owner.kind === "project" && layout.owner.projectId === projectId);
    const profile = changes.projectProfiles?.find(profile => profile.projectId === projectId);
    this.projects.set(projectId, structuredClone({
      ...document, version: 4, records: [...records.values()], drafts: [...drafts.values()],
      ...(layout ? { displayOrder: layout.displayOrder } : {}),
      ...(profile ? { newThreadProfile: profile.profile } : {}),
    }));
    this.titleHistories.set(projectId, structuredClone([...histories.values()]));
  }

  async readArchiveEligible(activeBefore: number) {
    return [...this.projects].flatMap(([projectId, document]) =>
      parseProjectDocument(JSON.stringify(document), projectId).records
        .filter(record => record.entryKind === "thread" && record.lifecycle.settled
          && !record.metadata.archived && record.activityAt <= activeBefore)
        .map(record => ({ projectId, record })));
  }

  async readNextArchiveEligibility() {
    const records = await this.readArchiveEligible(Number.MAX_SAFE_INTEGER);
    return records.length ? Math.min(...records.map(({ record }) => record.activityAt)) : null;
  }

  async readTitleHistories(projectId: string) {
    return structuredClone(this.titleHistories.get(projectId) ?? []);
  }

  readonly gitCommitReads: string[][] = [];
  readonly gitCommits = new Map<string, WorkbenchThreadGitCommit[]>();

  async readGitCommits(threadIds: readonly WorkbenchThreadId[]) {
    this.gitCommitReads.push([...threadIds]);
    return threadIds.flatMap(threadId => {
      const commits = this.gitCommits.get(threadId);
      return commits?.length ? [{ commits: structuredClone(commits), threadId }] : [];
    });
  }

  readonly gitCommitRefReads: string[][] = [];

  async readGitCommitRefs(threadIds: readonly WorkbenchThreadId[]) {
    this.gitCommitRefReads.push([...threadIds]);
    return threadIds.flatMap(threadId => {
      const commits = this.gitCommits.get(threadId);
      return commits?.length ? [{
        commits: commits.map(({ committedAt, commitSha, historyIndex, rootId }) => ({ ...(committedAt ? { committedAt } : {}), commitSha, historyIndex, rootId })),
        threadId,
      }] : [];
    });
  }

  async recordGitCommitTimes(threadId: WorkbenchThreadId, times: ReadonlyArray<{ commitSha: string; committedAt: string; rootId: string }>) {
    this.gitCommits.set(threadId, (this.gitCommits.get(threadId) ?? []).map(commit => {
      const time = commit.committedAt ? undefined : times.find(({ commitSha, rootId }) => commitSha === commit.commitSha && rootId === commit.rootId);
      return time ? { ...commit, committedAt: time.committedAt } : commit;
    }));
  }

  async readProject(projectId: string) {
    return structuredClone(this.projects.get(ProjectIdSchema.parse(projectId)) ?? null);
  }

  async readNavigationSummary(projectId: ProjectId) {
    const stored = parseProjectDocument(JSON.stringify(this.projects.get(projectId)
      ?? { version: 4, records: [], drafts: [] }), projectId);
    return createWorkbenchProjectThreadSummary(projectId, stored.records.flatMap(record => {
      const entry = projectWorkbenchThreadStateEntry(record);
      return entry ? [entry] : [];
    }), 0);
  }

  async writeProject(projectId: string, document: object, titleHistories?: readonly WorkbenchStoredThreadTitleHistory[]) {
    this.projects.set(ProjectIdSchema.parse(projectId), structuredClone(document));
    if (titleHistories) this.titleHistories.set(projectId, structuredClone([...titleHistories]));
  }
}

const testPersistenceByRoot = new Map<string, MemoryThreadStatePersistence>();

test("retained project reads and mutations use canonical ownership without creating alias storage", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const persistence = new MemoryThreadStatePersistence();
  const source = testProjectIds.project;
  const destination = testProjectIds.other;
  const controller = new WorkbenchThreadStateController({
    storageRoot: "canonical-project-requests", threadStateStore: persistence,
    resolveProjectId: id => {
      if (id === fixtureProjectIds.alpha || id === source) return source;
      if (id === fixtureProjectIds.beta || id === destination) return destination;
      throw new Error("Project ownership has not been admitted.");
    },
    getProjectCatalog: () => ({ data: [projectOption(source, "C:/source"), projectOption(destination, "C:/destination")], rootPath: "C:/" }),
    reconcileProject: async () => [],
  });
  try {
    const opened = await controller.readProject(fixtureProjectIds.alpha);
    assert.equal(opened.projectId, source);
    const before = structuredClone(persistence.projects);
    for (const id of ["remote:/example.test/source", "remote://example.test/unknown"]) {
      await assert.rejects(controller.readProject(ProjectIdSchema.parse(id)), /project/i);
    }
    assert.deepEqual(persistence.projects, before);
    const entry = pinnedRecord("thread", "retained");
    await controller.ensureProviderEntry(fixtureProjectIds.alpha, entry);
    assert.equal((await controller.getSnapshot(source)).entries.length, 1);
    assert.ok(!persistence.projects.has(fixtureProjectIds.alpha));
    await controller.handleRequest("connection", {
      method: "workbench/thread-state/pin/set", projectId: fixtureProjectIds.alpha,
      threadId: entry.threadId, pinned: false,
    });
    assert.equal(controller.peekProject(fixtureProjectIds.alpha)?.projectId, source);
    assert.equal((await controller.getProjectThreadSummary(fixtureProjectIds.alpha)).projectId, source);
    assert.equal((await controller.readProject(destination)).entries.length, 0);
  } finally { await controller.dispose(); }
});

test("thread mutations do not replace their project document", async () => {
  const persistence = new MemoryThreadStatePersistence();
  const controller = new WorkbenchThreadStateController({
    storageRoot: "isolated-thread-writes", threadStateStore: persistence,
    getProjectCatalog: () => ({ data: [], rootPath: "" }), reconcileProject: async () => [],
  });
  const provider = normalizeProviderSidebarEntry("codex", { id: "isolated", name: "original", updatedAt: 1 });
  assert.ok(provider && provider.entryKind === "thread");
  try {
    await controller.ensureProviderEntry(fixtureProjectIds["project"], provider);
    const neighbour = normalizeProviderSidebarEntry("copilot", { id: "neighbour", name: "untouched", updatedAt: 1 });
    assert.ok(neighbour && neighbour.entryKind === "thread");
    await controller.ensureProviderEntry(fixtureProjectIds["project"], neighbour);
    await controller.setComposerProfileTarget({ kind: "thread", projectId: fixtureProjectIds["project"], threadId: provider.threadId }, {
      kind: "custom", settings: { ...EMPTY_CODEX_SETTINGS, model: "isolated-model" },
    });
    await controller.refresh(fixtureProjectIds["project"]);
    await controller.readProject(fixtureProjectIds["project"]);
    const writeChanges = persistence.writeChanges.bind(persistence);
    persistence.writeChanges = async (projectId, changes) => {
      assert.ok(changes.records?.every(record => record.threadId === provider.threadId) ?? true,
        "an unrelated thread entered the operation's write");
      assert.equal(changes.projectProfiles, undefined);
      assert.equal(changes.drafts, undefined);
      await writeChanges(projectId, changes);
    };
    persistence.writeProject = async () => { throw new Error("unrelated project records entered a thread write"); };
    const profile = await controller.prepareComposerProfileTarget({
      kind: "thread", projectId: fixtureProjectIds["project"], threadId: provider.threadId,
    });
    assert.equal(profile.selection.settings.model, "isolated-model");
    await controller.setTitle(fixtureProjectIds["project"], provider.threadId, "renamed");
    await controller.setMcpGeneration(fixtureProjectIds["project"], provider.threadId, "generation");
    assert.equal(await controller.getMcpGeneration(fixtureProjectIds["project"], provider.threadId), "generation");
    for (const request of [
      { method: "workbench/thread-state/status/set" as const, threadId: provider.threadId, status: "completed" as const },
      { method: "workbench/thread-state/settle" as const, threadId: provider.threadId },
    ]) {
      const response = await controller.handleRequest("isolated-viewer", { ...request, projectId: fixtureProjectIds["project"] });
      assert.equal(response.error, undefined);
    }
    const document = parseProjectDocument(JSON.stringify(await persistence.readProject("project")), fixtureProjectIds["project"]);
    assert.equal(document.records.find(record => record.threadId === neighbour.threadId)?.title, "untouched");
    assert.equal(document.records.find(record => record.threadId === provider.threadId)?.lifecycle.settled, true);
  } finally {
    await controller.dispose();
  }
});

test("failed provider installation does not leave a new entry in project memory", async () => {
  const persistence = new MemoryThreadStatePersistence();
  const controller = new WorkbenchThreadStateController({
    storageRoot: "failed-provider-install", threadStateStore: persistence,
    getProjectCatalog: () => ({ data: [], rootPath: "" }), reconcileProject: async () => [],
  });
  const provider = normalizeProviderSidebarEntry("codex", { id: "rejected-install", name: "rejected", updatedAt: 1 });
  assert.ok(provider && provider.entryKind === "thread");
  try {
    await controller.getSnapshot(fixtureProjectIds["project"]);
    await controller.refresh(fixtureProjectIds["project"]);
    persistence.writeChanges = async () => { throw new Error("storage rejected installation"); };
    await assert.rejects(controller.ensureProviderEntry(fixtureProjectIds["project"], provider), /storage rejected installation/);
    assert.equal(await controller.getThreadEntry(fixtureProjectIds["project"], provider.threadId), null);
  } finally {
    await controller.dispose();
  }
});

test("a queued title write retains the profile committed ahead of it", async () => {
  const persistence = new MemoryThreadStatePersistence();
  let enter!: () => void;
  let release!: () => void;
  let titleStarted!: () => void;
  const writing = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const titleStarting = new Promise<void>(resolve => { titleStarted = resolve; });
  let onNow = () => {};
  const controller = new WorkbenchThreadStateController({
    storageRoot: "queued-thread-facts", threadStateStore: persistence,
    now: () => { onNow(); return 10; },
    getProjectCatalog: () => ({ data: [], rootPath: "" }), reconcileProject: async () => [],
  });
  const provider = normalizeProviderSidebarEntry("codex", { id: "queued-profile", name: "original", updatedAt: 1 });
  assert.ok(provider && provider.entryKind === "thread");
  try {
    await controller.ensureProviderEntry(fixtureProjectIds["project"], provider);
    await controller.refresh(fixtureProjectIds["project"]);
    const write = persistence.writeChanges.bind(persistence);
    let first = true;
    persistence.writeChanges = async (projectId, changes) => {
      if (first) { first = false; enter(); await gate; }
      await write(projectId, changes);
    };
    const selection = { kind: "custom" as const, settings: { ...EMPTY_CODEX_SETTINGS, model: "new-profile" } };
    const profileSave = controller.setComposerProfileTarget({
      kind: "thread", projectId: fixtureProjectIds["project"], threadId: provider.threadId,
    }, selection);
    await writing;
    onNow = titleStarted;
    const titleSave = controller.setTitle(fixtureProjectIds["project"], provider.threadId, "new title");
    await titleStarting;
    release();
    await Promise.all([profileSave, titleSave]);
    const document = parseProjectDocument(JSON.stringify(await persistence.readProject("project")), fixtureProjectIds["project"]);
    assert.equal(document.records[0]?.title, "new title");
    assert.deepEqual(document.records[0]?.profile, selection);
  } finally {
    release();
    await controller.dispose();
  }
});

test("failed discovery rollback preserves a newer title and its eventual save", async () => {
  const persistence = new MemoryThreadStatePersistence();
  let enter!: () => void;
  let release!: () => void;
  let titleStarted!: () => void;
  const writing = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const titleStarting = new Promise<void>(resolve => { titleStarted = resolve; });
  const provider = normalizeProviderSidebarEntry("codex", { id: "discovery-race", name: "original", updatedAt: 1 });
  assert.ok(provider && provider.entryKind === "thread");
  let discover = false;
  let onNow = () => {};
  const controller = new WorkbenchThreadStateController({
    storageRoot: "discovery-write-race", threadStateStore: persistence,
    now: () => { onNow(); return 10; },
    getProjectCatalog: () => ({ data: [], rootPath: "" }),
    reconcileProject: async (_projectId, _signal, accept) => {
      if (discover) await accept("codex", [{ ...provider, title: "discovery title" }], { complete: false });
      return [];
    },
  });
  try {
    await controller.ensureProviderEntry(fixtureProjectIds["project"], provider);
    await controller.refresh(fixtureProjectIds["project"]);
    const write = persistence.writeChanges.bind(persistence);
    let first = true;
    persistence.writeChanges = async (projectId, changes) => {
      if (first) { first = false; enter(); await gate; throw new Error("discovery save failed"); }
      await write(projectId, changes);
    };
    discover = true;
    const refresh = controller.refresh(fixtureProjectIds["project"]);
    await writing;
    onNow = titleStarted;
    const titleSave = controller.setTitle(fixtureProjectIds["project"], provider.threadId, "newer title");
    await titleStarting;
    release();
    await Promise.all([refresh, titleSave]);
    assert.equal((await controller.getThreadEntry(fixtureProjectIds["project"], provider.threadId))?.title, "newer title");
    const document = parseProjectDocument(JSON.stringify(await persistence.readProject("project")), fixtureProjectIds["project"]);
    assert.equal(document.records[0]?.title, "newer title");
    assert.match((await controller.getSnapshot(fixtureProjectIds["project"])).error ?? "", /discovery save failed/);
  } finally {
    release();
    await controller.dispose();
  }
});

test("retiring thread state fences project storage reads before repair writes", async () => {
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  let release!: (value: null) => void;
  const gate = new Promise<null>(resolve => { release = resolve; });
  const persistence = new MemoryThreadStatePersistence();
  persistence.readProject = async () => { enter(); return await gate; };
  const controller = new WorkbenchThreadStateController({
    storageRoot: "retired-project", threadStateStore: persistence,
    getProjectCatalog: () => ({ data: [], rootPath: "" }),
    reconcileProject: async () => [],
  });
  const reading = controller.getSnapshot(fixtureProjectIds["project"]);
  const rejected = assert.rejects(reading, /retired/);
  await entered;
  const writesBeforeRetirement = persistence.projects.size;
  const disposing = controller.dispose();
  await disposing;
  release(null);
  await rejected;
  assert.equal(persistence.projects.size, writesBeforeRetirement);
});

test("thread-state retirement retains an already-issued document write", async () => {
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const persistence = new MemoryThreadStatePersistence();
  const write = persistence.writeProject.bind(persistence);
  persistence.writeProject = async (...args) => { enter(); await gate; await write(...args); };
  const controller = new WorkbenchThreadStateController({
    storageRoot: "retired-issued-write", threadStateStore: persistence,
    getProjectCatalog: () => ({ data: [], rootPath: "" }),
    reconcileProject: async () => [],
  });
  const reading = controller.getSnapshot(fixtureProjectIds["project"]);
  const settlement = Promise.allSettled([reading]);
  await entered;
  let disposed = false;
  const disposing = controller.dispose().then(() => { disposed = true; });
  await Promise.resolve();
  assert.equal(disposed, false);
  release();
  await disposing;
  await settlement;
  assert.equal(persistence.projects.has(fixtureIdentitySchemas.ProjectIdSchema.parse("project")), true);
});

test("first explicit title is durable before a rename and keeps its timestamp after restart", async () => {
  const persistence = new MemoryThreadStatePersistence();
  const identity = { harness: "codex" as const, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("existing-thread") };
  await persistence.writeProject("project", {
    drafts: [],
    records: [{
      activityAt: 1,
      entryKind: "thread",
      identity,
      lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
      metadata: { archived: false, pinned: false, snoozed: false },
      title: "existing title",
    }],
    version: 4,
  });
  const options: TestControllerOptions = {
    storageRoot: "initial-title-history",
    threadStateStore: persistence,
    now: () => 10,
    getProjectCatalog: () => ({ data: [], rootPath: "" }),
    reconcileProject: async () => [],
  };
  const first = new WorkbenchThreadStateController(options);
  try {
    await first.getSnapshot(fixtureProjectIds["project"]);
    const observed = normalizeProviderSidebarEntry("codex", { id: identity.threadId, name: "existing title", updatedAt: 1 });
    assert.ok(observed && observed.entryKind !== "draft");
    await first.ensureProviderEntry(fixtureProjectIds["project"], observed);
    assert.deepEqual((await persistence.readTitleHistories("project")).flatMap((row) => row.titles), []);
    await first.setTitle(fixtureProjectIds["project"], identity.threadId, "existing title");
    assert.deepEqual(await persistence.readTitleHistories("project"), [{
      threadId: identity.threadId, titles: [{ title: "existing title", usedAt: 10 }],
    }]);
  } finally {
    await first.dispose();
  }
  const restarted = new WorkbenchThreadStateController({ ...options, now: () => 20 });
  try {
    await restarted.setTitle(fixtureProjectIds["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(identity.threadId), "next title");
    const entry = (await restarted.getSnapshot(fixtureProjectIds["project"])).entries[0]!;
    assert.deepEqual("previousTitles" in entry ? entry.previousTitles : undefined, [{ title: "existing title", usedAt: 10 }]);
  } finally {
    await restarted.dispose();
  }
});

test("title history records user renames, ignores repeated observations, and survives reconciliation", async () => {
  let now = 10;
  const controller = new WorkbenchThreadStateController({
    storageRoot: "title-history-owner",
    now: () => now,
    getProjectCatalog: () => ({ data: [], rootPath: "" }),
    reconcileProject: async () => [],
    renameThread: async (_project, _thread, title) => {
      if (title === "rejected") throw new Error("Provider rejected rename.");
      return title;
    },
  });
  const provider: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["history-thread"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "original",
  };
  try {
    await controller.readProject(fixtureProjectIds["project"]);
    const originalProvider = normalizeProviderSidebarEntry("codex", { id: provider.threadId, name: provider.title, updatedAt: 1 });
    assert.ok(originalProvider && originalProvider.entryKind !== "draft");
    await controller.ensureProviderEntry(fixtureProjectIds["project"], originalProvider);
    await controller.setTitle(fixtureProjectIds["project"], fixtureThreadIds["history-thread"], "original");
    now = 20;
    const renamed = await controller.handleRequest("viewer", {
      method: "workbench/thread-state/title/set", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), threadId: provider.threadId, title: "renamed",
    });
    assert.equal(renamed.error, undefined);
    const snapshot = () => controller.getSnapshot(fixtureProjectIds["project"]);
    const renamedEntry = (await snapshot()).entries[0]!;
    assert.deepEqual("previousTitles" in renamedEntry ? renamedEntry.previousTitles : undefined, [{ title: "original", usedAt: 10 }]);
    now = 30;
    await controller.observeDisplayLabel(fixtureThreadIds["history-thread"], "renamed");
    const renamedProvider = normalizeProviderSidebarEntry("codex", { id: provider.threadId, name: "renamed", updatedAt: 1 });
    assert.ok(renamedProvider && renamedProvider.entryKind !== "draft");
    await controller.ensureProviderEntry(fixtureProjectIds["project"], renamedProvider);
    assert.deepEqual((await snapshot()).entries[0], renamedEntry);
    const rejected = await controller.handleRequest("viewer", {
      method: "workbench/thread-state/title/set", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), threadId: provider.threadId, title: "rejected",
    });
    assert.equal(rejected.error?.code, "threadTitleMutationFailed");
    assert.deepEqual((await snapshot()).entries[0], renamedEntry);
    const dismissRequest = {
      method: "workbench/thread-state/title/dismiss" as const, projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), threadId: provider.threadId, title: "original",
    };
    const dismissed = await controller.handleRequest("another-socket", dismissRequest);
    assert.equal(dismissed.error, undefined);
    await controller.ensureProviderEntry(fixtureProjectIds["project"], renamedProvider);
    const afterDismissal = (await snapshot()).entries[0]!;
    assert.deepEqual("previousTitles" in afterDismissal ? afterDismissal.previousTitles : undefined, []);
    now = 40;
    await controller.setTitle(fixtureProjectIds["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("history-thread"), "original");
    const reapplied = (await snapshot()).entries[0]!;
    assert.deepEqual("previousTitles" in reapplied ? reapplied.previousTitles : undefined, [{ title: "renamed", usedAt: 20 }]);
  } finally {
    await controller.dispose();
  }
});

test("fallback displays never enter history through load, reconciliation, lifecycle, or rename", async () => {
  const persistence = new MemoryThreadStatePersistence();
  const identity = { harness: "codex" as const, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("fallback-thread") };
  const fallback = normalizeProviderSidebarEntry("codex", { id: identity.threadId, updatedAt: 1 });
  assert.ok(fallback && fallback.entryKind !== "draft");
  await persistence.writeProject("project", { drafts: [], records: [fallback], version: 4 });
  const options: TestControllerOptions = {
    storageRoot: "fallback-title-history",
    threadStateStore: persistence,
    now: () => 10,
    getProjectCatalog: () => ({ data: [], rootPath: "" }),
    reconcileProject: async () => [],
  };
  const first = new WorkbenchThreadStateController(options);
  try {
    await first.getSnapshot(fixtureProjectIds["project"]);
    assert.deepEqual((await persistence.readTitleHistories("project")).flatMap((row) => row.titles), []);
    await first.ensureProviderEntry(fixtureProjectIds["project"], fallback);
    const preview = normalizeProviderSidebarEntry("codex", { id: identity.threadId, preview: "first user request", updatedAt: 2 });
    assert.ok(preview && preview.entryKind !== "draft");
    await first.ensureProviderEntry(fixtureProjectIds["project"], preview);
    await first.applyLifecycle(fixtureProjectIds["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(identity.threadId), { kind: "acceptedIntent", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") }, preview);
    assert.deepEqual((await persistence.readTitleHistories("project")).flatMap((row) => row.titles), []);
    const named = normalizeProviderSidebarEntry("codex", { id: identity.threadId, name: "provider name", updatedAt: 3 });
    assert.ok(named && named.entryKind !== "draft");
    await first.ensureProviderEntry(fixtureProjectIds["project"], named);
    assert.deepEqual((await persistence.readTitleHistories("project")).flatMap((row) => row.titles), []);
    assert.equal(
      (await first.getThreadEntry(fixtureProjectIds["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(identity.threadId)))?.title,
      "provider name",
    );
    await first.setTitle(fixtureProjectIds["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(identity.threadId), "actual name");
    assert.deepEqual((await persistence.readTitleHistories("project")).flatMap((row) => row.titles), [{ title: "actual name", usedAt: 10 }]);
  } finally {
    await first.dispose();
  }
  const restarted = new WorkbenchThreadStateController({ ...options, now: () => 20 });
  try {
    await restarted.setTitle(fixtureProjectIds["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(identity.threadId), "first user request");
    const entry = (await restarted.getSnapshot(fixtureProjectIds["project"])).entries[0]!;
    assert.deepEqual("previousTitles" in entry ? entry.previousTitles : undefined, [{ title: "actual name", usedAt: 10 }]);
    assert.deepEqual((await persistence.readTitleHistories("project")).flatMap((row) => row.titles), [
      { title: "first user request", usedAt: 20 }, { title: "actual name", usedAt: 10 },
    ]);
  } finally {
    await restarted.dispose();
  }
});

test("renaming to a drifted provider label still advances the recorded title", async () => {
  let now = 10;
  const controller = new WorkbenchThreadStateController({
    storageRoot: "explicit-title-drift-rename",
    now: () => now,
    getProjectCatalog: () => ({ data: [], rootPath: "" }),
    reconcileProject: async () => [],
  });
  const identity = { harness: "codex" as const, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("drift-thread") };
  const entry = async () => (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(
    (candidate) => candidate.entryKind !== "draft" && candidate.threadId === identity.threadId,
  )!;
  const providerEntry = (name: string) => {
    const observed = normalizeProviderSidebarEntry("codex", { id: identity.threadId, name, updatedAt: 1 });
    assert.ok(observed && observed.entryKind === "thread");
    return observed;
  };
  try {
    await controller.readProject(fixtureProjectIds["project"]);
    await controller.ensureProviderEntry(fixtureProjectIds["project"], providerEntry("A"));
    await controller.setTitle(fixtureProjectIds["project"], identity.threadId, "A");
    now = 20;
    await controller.setTitle(fixtureProjectIds["project"], identity.threadId, "B");
    now = 30;
    // The provider reports the older explicit title back as a display label.
    await controller.ensureProviderEntry(fixtureProjectIds["project"], providerEntry("A"));
    assert.equal((await entry()).title, "B");
    now = 40;
    await controller.setTitle(fixtureProjectIds["project"], identity.threadId, "A");
    const renamed = await entry();
    assert.equal(renamed.title, "A");
    assert.deepEqual("previousTitles" in renamed ? renamed.previousTitles : undefined, [{ title: "B", usedAt: 20 }]);
  } finally {
    await controller.dispose();
  }
});

test("dismissal protects the recorded title rather than a drifted provider label", async () => {
  let now = 10;
  const controller = new WorkbenchThreadStateController({
    storageRoot: "explicit-title-drift-dismiss",
    now: () => now,
    getProjectCatalog: () => ({ data: [], rootPath: "" }),
    reconcileProject: async () => [],
  });
  const identity = { harness: "codex" as const, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("drift-dismiss-thread") };
  const entry = async () => (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(
    (candidate) => candidate.entryKind !== "draft" && candidate.threadId === identity.threadId,
  )!;
  const providerEntry = (name: string) => {
    const observed = normalizeProviderSidebarEntry("codex", { id: identity.threadId, name, updatedAt: 1 });
    assert.ok(observed && observed.entryKind === "thread");
    return observed;
  };
  const dismiss = (title: string) => controller.handleRequest("viewer", {
    method: "workbench/thread-state/title/dismiss", projectId: fixtureProjectIds["project"], threadId: identity.threadId, title,
  });
  try {
    await controller.readProject(fixtureProjectIds["project"]);
    await controller.ensureProviderEntry(fixtureProjectIds["project"], providerEntry("A"));
    await controller.setTitle(fixtureProjectIds["project"], identity.threadId, "A");
    now = 20;
    await controller.setTitle(fixtureProjectIds["project"], identity.threadId, "B");
    now = 30;
    await controller.ensureProviderEntry(fixtureProjectIds["project"], providerEntry("A"));
    const protectedCurrent = await dismiss("B");
    assert.equal(protectedCurrent.error, undefined);
    assert.equal((protectedCurrent.result as { accepted?: boolean } | undefined)?.accepted, false);
    const driftedLabel = await dismiss("A");
    assert.equal(driftedLabel.error, undefined);
    assert.equal((driftedLabel.result as { accepted?: boolean } | undefined)?.accepted, true);
    assert.equal((await entry()).title, "B");
  } finally {
    await controller.dispose();
  }
});

test("provider observations keep a top-level thread's agent name", async () => {
  const controller = new WorkbenchThreadStateController({
    storageRoot: "agent-name-provider-observation",
    getProjectCatalog: () => ({ data: [], rootPath: "" }),
    reconcileProject: async () => [],
    claimAgentName: async (_threadId, candidates) => ({ kind: "named", name: candidates[0]! }),
  });
  const threadId = fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("named-agent-thread");
  const observed = () => {
    const entry = normalizeProviderSidebarEntry("codex", { id: threadId, name: "Task", updatedAt: 1 });
    assert.ok(entry && entry.entryKind === "thread");
    return entry;
  };
  const entry = async () => (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(
    (candidate) => candidate.entryKind !== "draft" && candidate.threadId === threadId,
  );
  try {
    await controller.readProject(fixtureProjectIds["project"]);
    await controller.ensureProviderEntry(fixtureProjectIds["project"], observed());
    await controller.claimAgentName(fixtureProjectIds["project"], threadId, ["lumi"], null);
    await controller.ensureProviderEntry(fixtureProjectIds["project"], observed());
    const named = await entry();
    assert.equal(named?.entryKind === "thread" ? named.name : null, "lumi");
  } finally {
    await controller.dispose();
  }
});

function testPersistence(storageRoot: string) {
  const existing = testPersistenceByRoot.get(storageRoot);
  if (existing) return existing;
  const created = new MemoryThreadStatePersistence();
  testPersistenceByRoot.set(storageRoot, created);
  return created;
}

class WorkbenchThreadStateController extends WorkbenchThreadStateControllerOwner {
  constructor(options: TestControllerOptions) {
    const {
      storageRoot,
      onProject,
      threadStateStore = testPersistence(storageRoot),
      ...controllerOptions
    } = options;
    super({
      resolveProjectId: id => id,
      settleGitArc: async () => true,
      resolveGitArc: async () => null,
      resolveGitArcPlan: async () => null,
      runGitArcOwnershipTransition: async (_threadId, operation) => await operation(),
      // Most tests admit threads through provider rows alone; a test that switches providers names the binding.
      threadProvider: () => null,
      ...controllerOptions,
      threadStateStore,
    });
    if (onProject) this.subscribeProjects(projectId => {
      const snapshot = this.peekProject(projectId);
      if (snapshot) onProject(snapshot);
    });
  }
}

function projectCatalog() {
  return { data: [], rootPath: "C:/projects" };
}

function projectOption(id: string, rootPath: string) {
  return {
    id: ProjectIdSchema.parse(id),
    kind: "git" as const,
    lastCommitTimeMs: null,
    name: id,
    relativePath: id,
    rootPath,
    roots: [{ id, isPrimary: true, name: id, relativePath: id, rootPath }],
  };
}

test("settlement publishes the affected entry while discovery is held, including headless subscribers", async () => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const publications: WorkbenchThreadSidebarSnapshot[] = [];
  const observed: WorkbenchThreadSidebarEntry[] = [];
  const controller = new WorkbenchThreadStateController({
    storageRoot: "immediate-incremental-settlement",
    getProjectCatalog: () => ({ data: [projectOption("project", "C:/project")], rootPath: "C:/" }),
    onProject: snapshot => publications.push(snapshot),
    reconcileProject: async () => { entered(); await gate; return []; },
  });
  let refreshing: Promise<WorkbenchThreadSidebarSnapshot> | null = null;
  try {
    for (const threadId of ["changed", "unrelated"]) await controller.ensureProviderEntry(fixtureProjectIds["project"], {
      entryKind: "thread", provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId), activityAt: 1, title: threadId,
      metadata: { archived: false, pinned: false, snoozed: false },
      lifecycle: { kind: "completed", reason: "userCompleted", settled: false },
    });
    await controller.readProject(fixtureProjectIds["project"]);
    refreshing = controller.refresh(fixtureProjectIds["project"]);
    await started;
    publications.length = 0;
    await controller.handleRequest("viewer", {
      method: "workbench/thread-state/settle", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("changed"),
    });
    const settled = publications.at(-1)?.entries.find(entry => entry.entryKind !== "draft" && entry.threadId === "changed");
    assert.ok(settled && settled.entryKind !== "draft" && settled.lifecycle.settled);
    publications.length = 0;
    await controller.setTitle(fixtureProjectIds["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("unrelated"), "visible title");
    const title = publications.at(-1)?.entries.find(entry => entry.entryKind !== "draft" && entry.threadId === "unrelated");
    assert.equal(title?.title, "visible title");
    const stop = controller.subscribe((_projectId, entry) => observed.push(entry));
    await controller.setTitle(fixtureProjectIds["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("unrelated"), "headless change");
    stop();
    assert.equal(observed.at(-1)?.title, "headless change");
  } finally {
    release();
    await refreshing;
    await controller.dispose();
  }
});

test("a demanded thread read includes questionnaire state independently of project discovery failure", async () => {
  const identity = { harness: "codex" as const, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("foreign-thread") };
  const provider: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1, entryKind: "thread", title: "Foreign", provider: identity.harness, threadId: identity.threadId,
    metadata: { archived: false, pinned: true, snoozed: false },
    lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
  };
  const controller = new WorkbenchThreadStateController({
    storageRoot: "foreign-thread-observation",
    threadStateStore: new MemoryThreadStatePersistence(),
    getProjectCatalog: () => ({
      data: [projectOption("alpha", "C:/alpha"), projectOption("beta", "C:/beta")],
      rootPath: "C:/",
    }),
    reconcileProject: async () => [{ harness: "opencode", message: "Unrelated provider is unavailable." }],
  });
  try {
    await controller.ensureProviderEntry(fixtureProjectIds["beta"], provider);
    await controller.refresh(fixtureProjectIds["beta"]);
    await controller.readProject(fixtureProjectIds["alpha"]);
    const subscriptionId = "4f603f09-c04c-43ab-b879-6fbe4133b94a";
    const read = () => controller.readWorkspaceThread({
      projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("beta"),
      subscriptionId,
      target: { kind: "provider", threadId: identity.threadId },
    });
    const result = await read();
    assert.equal(result.entries[0]?.entryKind, "thread");
    assert.equal(result.error, null);
    assert.equal(result.freshness, "fresh");
    assert.ok((await controller.getSnapshot(fixtureProjectIds["beta"])).error, "the project retains its own reconciliation failure");
    const question = {
      itemId: "6f78b24c-db99-4161-a768-40f1cab6b58d",
      requestKey: "pending",
      turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"),
      request: { id: "question", title: "Continue?", summary: "", submitLabel: "Send", questions: [
        { id: "choice", header: "choice", question: "Proceed?", options: [], allowOther: true, isSecret: false },
      ] },
    };
    await controller.observeLifecycle(fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(identity.threadId), {
      kind: "pendingInput", questionnaire: question, requestKey: question.requestKey, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(question.turnId),
    });
    const pending = (await read()).entries[0];
    assert.ok(pending && pending.entryKind !== "draft");
    assert.deepEqual(pending.pendingQuestionnaire, question);
    await controller.observeLifecycle(fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(identity.threadId), { kind: "inputResolved", requestKey: question.requestKey });
    const cleared = (await read()).entries[0];
    assert.ok(cleared && cleared.entryKind !== "draft");
    assert.equal(cleared.pendingQuestionnaire, null);
  } finally {
    await controller.dispose();
  }
});

async function readProjectState<T extends object>(storageRoot: string, projectId: string) {
  return await testPersistence(storageRoot).readProject(projectId) as T;
}

test("accepted questionnaire response returns its thread to working", async () => {
  const notices: string[] = [];
  const question = {
    itemId: "b5bf699f-ea4b-45cf-9583-7449b536ea44",
    requestKey: "request",
    turnId: fixtureTurnIds["turn"],
    request: {
      id: "request",
      title: "Choose",
      summary: "",
      submitLabel: "Submit",
      questions: [{ id: "choice", header: "choice", question: "Proceed?", options: [], allowOther: true, isSecret: false }],
    },
  };
  const provider: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1,
    entryKind: "thread",
    title: "Task",
    provider: "codex", threadId: fixtureThreadIds["thread"],
    metadata: { archived: false, pinned: false, snoozed: false },
    lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: question.requestKey, settled: false },
    pendingQuestionnaire: question,
  };
  const controller = new WorkbenchThreadStateController({
    storageRoot: "accepted-questionnaire-working",
    publishAgentContext: async (_threadId, text) => { notices.push(text); },
    threadStateStore: new MemoryThreadStatePersistence(),
    getProjectCatalog: projectCatalog,
    reconcileProject: async (_project, _signal, accept) => {
      await accept("codex", [provider], { complete: true });
      return [];
    },
  });
  try {
    await controller.readProject(fixtureProjectIds["project"]);
    await controller.refresh(fixtureProjectIds["project"]);
    const response = { answers: { choice: { answers: ["yes"] } } };
    const result = await controller.resolvePendingQuestionnaire({
      projectId: fixtureProjectIds["project"],
      requestKey: question.requestKey,
      resolvedAt: 2,
      response,
      threadId: fixtureThreadIds["thread"],
    }, async () => ({
      delivery: "delivered",
      insertAfterItemId: null,
      insertAfterItemIndex: null,
      turnId: question.turnId,
    }));

    assert.equal(result?.delivery, "delivered");
    assert.equal(notices.length, 1);
    const current = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(
      entry => entry.entryKind === "thread" && entry.threadId === fixtureThreadIds["thread"],
    );
    assert.deepEqual(current?.entryKind === "thread" ? current.lifecycle : null, {
      agent: { agentStatus: "working", turnId: question.turnId },
      kind: "working",
      reason: "acceptedIntent",
      settled: false,
    });
    assert.equal(current?.entryKind === "thread" ? current.pendingQuestionnaire : null, null);
    assert.deepEqual(result?.historyEntry.response, response);

    const replacement = {
      ...question,
      itemId: "984090b6-1d94-44cc-ab26-e6470965597e",
      requestKey: "replacement",
      turnId: question.turnId,
    };
    await controller.observeLifecycle(fixtureThreadIds["thread"], {
      kind: "pendingInput",
      questionnaire: replacement,
      requestKey: replacement.requestKey,
      turnId: replacement.turnId,
    });
    await controller.resolvePendingQuestionnaire({
      projectId: fixtureProjectIds["project"],
      requestKey: replacement.requestKey,
      resolvedAt: 3,
      response,
      threadId: fixtureThreadIds["thread"],
    }, async () => {
      await controller.applyLifecycle(
        fixtureProjectIds["project"],
        fixtureThreadIds["thread"],
        { kind: "userStopped" },
      );
      return {
        delivery: "delivered",
        insertAfterItemId: null,
        insertAfterItemIndex: null,
        turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("later-turn"),
      };
    });
    const stopped = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(
      entry => entry.entryKind === "thread" && entry.threadId === fixtureThreadIds["thread"],
    );
    assert.deepEqual(stopped?.entryKind === "thread" ? stopped.lifecycle : null, {
      kind: "stopped",
      reason: "userMarkedStopped",
      settled: false,
    });
    assert.equal(stopped?.entryKind === "thread" ? stopped.pendingQuestionnaire : null, null);
    assert.equal(notices.length, 1);
  } finally {
    await controller.dispose();
  }
});

test("agent status reported while a live answer settles applies after that answer", async () => {
  const question = {
    itemId: "b5bf699f-ea4b-45cf-9583-7449b536ea44",
    requestKey: "request",
    turnId: fixtureTurnIds["turn"],
    request: {
      id: "request", title: "Choose", summary: "", submitLabel: "Submit",
      questions: [{ id: "choice", header: "choice", question: "Proceed?", options: [], allowOther: true, isSecret: false }],
    },
  };
  const provider: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1, entryKind: "thread", title: "Task",
    provider: "codex", threadId: fixtureThreadIds["thread"],
    metadata: { archived: false, pinned: false, snoozed: false },
    lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: question.requestKey, turnId: question.turnId, settled: false },
    pendingQuestionnaire: question,
  };
  const controller = new WorkbenchThreadStateController({
    storageRoot: "agent-status-after-live-answer",
    threadStateStore: new MemoryThreadStatePersistence(),
    getProjectCatalog: projectCatalog,
    reconcileProject: async (_project, _signal, accept) => {
      await accept("codex", [provider], { complete: true });
      return [];
    },
  });
  try {
    await controller.readProject(fixtureProjectIds["project"]);
    await controller.refresh(fixtureProjectIds["project"]);
    let delivering!: () => void;
    const delivered = new Promise<void>(resolve => { delivering = resolve; });
    let finishDelivery!: () => void;
    const deliveryFinished = new Promise<void>(resolve => { finishDelivery = resolve; });
    const resolution = controller.resolvePendingQuestionnaire({
      projectId: fixtureProjectIds["project"], requestKey: question.requestKey,
      resolvedAt: 2, response: { answers: { choice: { answers: ["yes"] } } }, threadId: fixtureThreadIds["thread"],
    }, async () => {
      delivering();
      await deliveryFinished;
      return { delivery: "live", insertAfterItemId: null, insertAfterItemIndex: null, turnId: question.turnId };
    });
    await delivered;
    // The resumed agent reports from its own request, outside the answer's delivery.
    const status = controller.setAgentStatus(fixtureProjectIds["project"], fixtureThreadIds["thread"], "completed");
    for (let attempt = 0; attempt < 20; attempt++) await Promise.resolve();
    finishDelivery();
    await Promise.all([resolution, status]);
    const current = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(
      entry => entry.entryKind === "thread" && entry.threadId === fixtureThreadIds["thread"],
    );
    assert.deepEqual(current?.entryKind === "thread" ? current.lifecycle : null, {
      agent: { agentStatus: "completed", turnId: question.turnId },
      kind: "working",
      reason: "acceptedIntent",
      settled: false,
    });
    assert.equal(current?.entryKind === "thread" ? current.pendingQuestionnaire : null, null);
  } finally {
    await controller.dispose();
  }
});

test("task status requires every direct child to be settled without changing rejected parent intent", async () => {
  for (const status of ["completed", "blocked"] as const) {
    const controller = new WorkbenchThreadStateController({
      storageRoot: "task-child-settlement", threadStateStore: new MemoryThreadStatePersistence(),
      getProjectCatalog: projectCatalog, reconcileProject: async () => [],
    });
    try {
      const parent = pinnedRecord("thread", "Parent");
      const unrelated = pinnedRecord("target", "Unrelated");
      await controller.ensureProviderEntry(fixtureProjectIds.project, parent);
      await controller.ensureProviderEntry(fixtureProjectIds.project, unrelated);
      const { metadata: _metadata, pendingQuestionnaire: _question, ...common } = parent;
      const child: Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }> = {
        ...common, entryKind: "subagent", provider: "opencode", threadId: fixtureThreadIds.child,
        lifecycle: { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working" } },
        createdAt: 1, updatedAt: 1, cwd: "C:/workspace", directSubagentIndex: 0,
        name: "mimi", parentThreadId: parent.threadId, forwarded: false,
        profileId: "profile", profileName: "profile", projectId: fixtureProjectIds.project,
      };
      await controller.ensureProviderEntry(fixtureProjectIds.project, child);
      const before = await controller.getCanonicalThreadEntry(fixtureProjectIds.project, parent.threadId);
      for (const event of [
        null,
        { kind: "agentStatus", status: "completed" },
        { kind: "userStopped" },
      ] as const) {
        if (event) await controller.applyLifecycle(fixtureProjectIds.project, child.threadId, event);
        await assert.rejects(controller.setAgentStatus(fixtureProjectIds.project, parent.threadId, status), error => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /mimi/);
          assert.match(error.message, /wb subagent list/);
          assert.match(error.message, /wb subagent settle/);
          return true;
        });
        assert.deepEqual(await controller.getCanonicalThreadEntry(fixtureProjectIds.project, parent.threadId), before);
      }
      await controller.setAgentStatus(fixtureProjectIds.project, unrelated.threadId, status);
      const settled = await controller.handleRequest("observer", {
        method: "workbench/thread-state/settle", projectId: fixtureProjectIds.project, threadId: child.threadId,
      });
      assert.equal(WorkbenchThreadStateMutationResultSchema.parse(settled.result).accepted, true);
      const applied = await controller.setAgentStatus(fixtureProjectIds.project, parent.threadId, status);
      assert.equal("agent" in applied.lifecycle && applied.lifecycle.agent?.agentStatus, status);
    } finally {
      await controller.dispose();
    }
  }
});

test("a child on another daemon holds its parent's task status until it settles", async () => {
  let remote = [{ daemonId: DaemonIdSchema.parse("22222222-2222-4222-8222-222222222222"), threadId: fixtureThreadIds.child, name: "bea" }];
  const controller = new WorkbenchThreadStateController({
    storageRoot: "task-remote-child-settlement", threadStateStore: new MemoryThreadStatePersistence(),
    getProjectCatalog: projectCatalog, reconcileProject: async () => [], readRemoteSubagents: async () => remote,
  });
  try {
    const parent = pinnedRecord("thread", "Parent");
    await controller.ensureProviderEntry(fixtureProjectIds.project, parent);
    await assert.rejects(controller.setAgentStatus(fixtureProjectIds.project, parent.threadId, "completed"), /bea/);
    remote = [];
    await controller.setAgentStatus(fixtureProjectIds.project, parent.threadId, "completed");
  } finally {
    await controller.dispose();
  }
});

test("status notices follow committed input transitions, not repeats or notification success", async () => {
  const notices: string[] = [];
  const statesAtPublication: Array<string | null> = [];
  const warnings: string[] = [];
  const controller = new WorkbenchThreadStateController({
    storageRoot: "status-notices",
    threadStateStore: new MemoryThreadStatePersistence(),
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => [],
    publishAgentContext: async (threadId, text) => {
      notices.push(text);
      const entry = await controller.getCanonicalThreadEntry(fixtureProjectIds.project, threadId);
      statesAtPublication.push(entry?.entryKind === "thread" ? entry.lifecycle.kind : null);
      throw new Error("notification rejected");
    },
    log: entry => { warnings.push(plainLog(entry)); },
  });
  try {
    const entry = pinnedRecord("thread", "Task");
    await controller.ensureProviderEntry(fixtureProjectIds.project, entry);
    for (const status of ["blocked", "completed"] as const) {
      await controller.applyLifecycle(fixtureProjectIds.project, fixtureThreadIds.thread, { kind: "agentStatus", status });
      await controller.applyLifecycle(fixtureProjectIds.project, fixtureThreadIds.thread,
        { kind: "turnCompleted", status: "completed", turnId: fixtureTurnIds.turn });
      await controller.acceptAdmission(fixtureProjectIds.project, fixtureThreadIds.thread,
        { kind: "started", turnId: fixtureTurnIds.turn });
      await controller.acceptAdmission(fixtureProjectIds.project, fixtureThreadIds.thread,
        { kind: "started", turnId: fixtureTurnIds.turn });
    }
    const { metadata: _metadata, ...common } = entry;
    await controller.ensureProviderEntry(fixtureProjectIds.project, {
      ...common, entryKind: "subagent", provider: "codex", threadId: fixtureThreadIds.child,
      createdAt: 1, updatedAt: 1, cwd: "C:/workspace", directSubagentIndex: 0,
      name: "child", parentThreadId: fixtureThreadIds.thread, forwarded: false,
      profileId: "profile", profileName: "profile", projectId: fixtureProjectIds.project,
    });
    await controller.applyLifecycle(fixtureProjectIds.project, fixtureThreadIds.child, { kind: "agentStatus", status: "blocked" });
    await controller.acceptAdmission(fixtureProjectIds.project, fixtureThreadIds.child,
      { kind: "started", turnId: fixtureTurnIds.turn });
    assert.equal(notices.length, 2);
    assert.deepEqual(statesAtPublication, ["working", "working"]);
    assert.equal(warnings.length, 2);
    const entryAfter = await controller.getCanonicalThreadEntry(fixtureProjectIds.project, fixtureThreadIds.thread);
    assert.equal(entryAfter?.entryKind === "thread" ? entryAfter.lifecycle.kind : null, "working");
  } finally {
    await controller.dispose();
  }
});

test("questionnaire completion revalidates the captured item after interruption and never grants subagent authority", async () => {
  for (const outcome of ["complete", "replace", "fail", "subagent"] as const) {
    const question = {
      itemId: "b5bf699f-ea4b-45cf-9583-7449b536ea44", requestKey: "request", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"),
      request: { id: "request", title: "Choose", summary: "", submitLabel: "Submit", questions: [
        { id: "choice", header: "choice", question: "Proceed?", options: [], allowOther: true, isSecret: false },
      ] },
    };
    const provider: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
      activityAt: 1, entryKind: "thread", title: "Task", provider: "codex", threadId: fixtureThreadIds["thread"],
      metadata: { archived: false, pinned: false, snoozed: false },
      lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: "request", turnId: fixtureTurnIds["turn"], settled: false },
      pendingQuestionnaire: question,
    };
    let interrupts = 0;
    const { metadata: _metadata, ...common } = provider;
    const record: Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }> = outcome === "subagent" ? {
      ...common, entryKind: "subagent", createdAt: 1, updatedAt: 1, cwd: "C:/workspace", directSubagentIndex: 0,
      name: "child", parentThreadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("parent"), forwarded: false, profileId: "profile", profileName: "profile", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    } : provider;
    const controller = new WorkbenchThreadStateController({
      storageRoot: `questionnaire-completion-${outcome}`, threadStateStore: new MemoryThreadStatePersistence(),
      getProjectCatalog: projectCatalog,
      reconcileProject: async (_project, _signal, accept) => {
        await accept("codex", [record], { complete: true });
        return [];
      },
      interruptQuestionnaire: async () => {
        interrupts++;
        if (outcome === "fail") throw new Error("stop failed");
        if (outcome === "replace") await controller.observeLifecycle(fixtureThreadIds["thread"], {
          kind: "pendingInput", requestKey: "request", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"),
          questionnaire: { ...question, itemId: "984090b6-1d94-44cc-ab26-e6470965597e" },
        });
        return true;
      },
    });
    try {
      await controller.readProject(fixtureProjectIds["project"]);
      await controller.refresh(fixtureProjectIds["project"]);
      await controller.ensureProviderEntry(fixtureProjectIds["project"], record);
      await controller.observeLifecycle(fixtureThreadIds["thread"], {
        kind: "pendingInput", questionnaire: question, requestKey: question.requestKey, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(question.turnId),
      });
      const completing = controller.handleRequest("observer", {
        method: "workbench/thread-state/status/set", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), threadId: provider.threadId, status: "completed",
      });
      if (outcome === "fail") await assert.rejects(completing, /stop failed/u);
      else {
        const response = await completing;
        assert.equal("result" in response && (response.result as { accepted: boolean }).accepted, outcome === "complete", outcome);
      }
      assert.equal(interrupts, outcome === "subagent" ? 0 : 1);
      const current = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(entry => entry.entryKind !== "draft" && entry.threadId === "thread");
      assert.equal(current?.entryKind !== "draft" && current?.lifecycle.kind, outcome === "complete" ? "completed" : "needsAttention");
      assert.equal(Boolean(current && current.entryKind !== "draft" && current.pendingQuestionnaire), outcome !== "complete", "completion dismisses the question like stop");
    } finally { await controller.dispose(); }
  }
});

test("overdue settlement archives retroactively, old daemon pins included, and restore clears archival", async () => {
  const persistence = new MemoryThreadStatePersistence();
  const now = 20 * 24 * 60 * 60 * 1_000;
  const records = ["overdue", "pinned", "recent", "missing-time"].map(threadId => ({
    activityAt: threadId === "recent" ? now - 1 : 1, entryKind: "thread", title: threadId, provider: "codex", threadId,
    metadata: { archived: false, pinned: threadId === "pinned", snoozed: false },
    lifecycle: threadId === "missing-time"
      ? { kind: "stopped", reason: "userMarkedStopped", settled: true }
      : { kind: "completed", reason: "providerInactive", settled: true },
    settledAt: threadId === "missing-time" ? null : 1,
  }));
  await persistence.writeProject("project", { drafts: [], records, version: 4 });
  const controller = new WorkbenchThreadStateController({
    storageRoot: "retroactive-archive", threadStateStore: persistence, now: () => now,
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => [],
  });
  const read = async (id: string) => (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(entry => entry.entryKind === "thread" && entry.threadId === id);
  try {
    for (const id of ["overdue", "pinned", "recent", "missing-time"]) {
      const entry = await read(id);
      assert.ok(entry?.entryKind === "thread");
      assert.equal(entry.metadata.archived, id !== "recent");
      assert.equal(entry.lifecycle.kind, id === "missing-time" ? "stopped" : "completed");
    }
    await controller.handleRequest("observer", {
      method: "workbench/thread-state/restore", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("overdue"),
    });
    const restored = await read("overdue");
    assert.ok(restored?.entryKind === "thread");
    assert.equal(restored.metadata.archived, false);
    assert.equal(restored.lifecycle.settled, false);
    await controller.handleRequest("observer", {
      method: "workbench/thread-state/settle", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("overdue"),
    });
    const resettled = await read("overdue");
    assert.ok(resettled?.entryKind === "thread");
    assert.equal(resettled.lifecycle.settled, true);
    assert.equal(resettled.metadata.archived, false, "settling a thread with old item activity restarts its archive clock");
  } finally { await controller.dispose(); }
});

test("failed retroactive archival preserves the visible thread and its settled position", async () => {
  const persistence = new MemoryThreadStatePersistence();
  await persistence.writeProject("project", {
    version: 4, drafts: [],
    records: [{
      activityAt: 1, title: "Thread", entryKind: "thread", provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("overdue"),
      lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
      metadata: { archived: false, pinned: false, snoozed: false }, settledAt: 1,
    }],
    displayOrder: { settled: { "thread:overdue": { above: [], below: [] } } },
  });
  const write = persistence.writeChanges.bind(persistence);
  persistence.writeChanges = async (projectId, changes) => {
    if (changes.records?.some(record => record.entryKind === "thread" && record.metadata.archived)) {
      throw new Error("archive save failed");
    }
    await write(projectId, changes);
  };
  const controller = new WorkbenchThreadStateController({
    storageRoot: "archive-save-failure", threadStateStore: persistence, now: () => 20 * 24 * 60 * 60 * 1_000,
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => [],
  });
  try {
    await assert.rejects(controller.getSnapshot(fixtureProjectIds["project"]), /archive save failed/u);
    const snapshot = await controller.getSnapshot(fixtureProjectIds["project"]);
    const entry = snapshot.entries[0];
    assert.ok(entry?.entryKind === "thread");
    assert.equal(entry.metadata.archived, false);
    assert.deepEqual(Object.keys(snapshot.displayOrder?.settled ?? {}), ["thread:overdue"]);
  } finally { await controller.dispose(); }
});

test("questionnaire hold retains input through interruption for codex and claude", async context => {
  const question = {
    itemId: "b5bf699f-ea4b-45cf-9583-7449b536ea44", requestKey: "request", turnId: null,
    request: { id: "request", title: "Choose", summary: "", submitLabel: "Submit", questions: [
      { id: "choice", header: "choice", question: "Proceed?", options: [], allowOther: true, isSecret: false },
    ] },
  };
  for (const harness of ["codex", "claude"] as const) {
    await context.test(harness, async () => {
      const provider: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
        activityAt: 1, entryKind: "thread", title: "Task", provider: harness, threadId: fixtureThreadIds["snooze-question"],
        metadata: { archived: false, pinned: false, snoozed: false },
        lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: "request", turnId: fixtureTurnIds["turn"], settled: false },
        pendingQuestionnaire: question,
      };
      let interrupts = 0;
      const controller = new WorkbenchThreadStateController({
        storageRoot: `questionnaire-snooze-${harness}`, threadStateStore: new MemoryThreadStatePersistence(),
        getProjectCatalog: projectCatalog,
        reconcileProject: async (_project, _signal, accept) => { await accept(harness, [provider], { complete: true }); return []; },
        interruptQuestionnaire: async () => {
          interrupts++;
          await controller.applyLifecycle(fixtureProjectIds["project"], provider.threadId, {
            kind: "turnCompleted", status: "interrupted", turnId: fixtureTurnIds.turn,
          });
          return true;
        },
      });
      try {
        await controller.readProject(fixtureProjectIds["project"]);
        await controller.refresh(fixtureProjectIds["project"]);
        const hold = (requestKey: string) => controller.handleRequest("observer", {
          method: "workbench/thread-state/questionnaire/hold", projectId: fixtureProjectIds.project,
          threadId: provider.threadId, requestKey,
        });
        assert.equal(WorkbenchThreadStateMutationResultSchema.parse((await hold("other")).result).accepted, false);
        assert.equal(interrupts, 0);
        assert.equal(WorkbenchThreadStateMutationResultSchema.parse((await hold(question.requestKey)).result).accepted, true);
        assert.equal(interrupts, 1);
        const read = async () => (await controller.getSnapshot(fixtureProjectIds.project)).entries
          .find(entry => entry.entryKind === "thread" && entry.threadId === provider.threadId);
        let entry = await read();
        assert.ok(entry?.entryKind === "thread");
        assert.equal(entry.lifecycle.kind, "needsAttention");
        assert.deepEqual(entry.pendingQuestionnaire, question);
        await controller.applyLifecycle(fixtureProjectIds.project, provider.threadId, {
          kind: "turnCompleted", status: "interrupted", turnId: fixtureTurnIds.turn,
        });
        entry = await read();
        assert.ok(entry?.entryKind === "thread");
        assert.equal(entry.lifecycle.kind, "needsAttention");
        await controller.handleRequest("observer", {
          method: "workbench/thread-state/stop", projectId: fixtureProjectIds.project,
          threadId: provider.threadId, requestKey: question.requestKey,
        });
        entry = await read();
        assert.ok(entry?.entryKind === "thread");
        assert.equal(entry.lifecycle.kind, "stopped");
        assert.equal(entry.pendingQuestionnaire, null);
      } finally { await controller.dispose(); }
    });
  }
});

test("stop marks a working thread stopped without waiting for its interrupt event", async () => {
  const working: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1, entryKind: "thread", title: "Task", provider: "codex", threadId: fixtureThreadIds["active"],
    metadata: { archived: false, pinned: false, snoozed: false },
    lifecycle: { agent: { agentStatus: "working", turnId: fixtureTurnIds["turn"] }, kind: "working", reason: "acceptedIntent", settled: false },
  };
  const target: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1, entryKind: "thread", title: "Target", provider: "codex", threadId: fixtureThreadIds["target"],
    metadata: { archived: false, pinned: false, snoozed: false },
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
  };
  const controller = new WorkbenchThreadStateController({
    storageRoot: "thread-stop", threadStateStore: new MemoryThreadStatePersistence(),
    getProjectCatalog: projectCatalog,
    reconcileProject: async (_project, _signal, accept) => { await accept("codex", [working, target], { complete: true }); return []; },
  });
  try {
    await controller.readProject(fixtureProjectIds["project"]);
    await controller.refresh(fixtureProjectIds["project"]);
    const response = await controller.handleRequest("observer", {
      method: "workbench/thread-state/stop", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), threadId: working.threadId,
    });
    assert.deepEqual(response.result && typeof response.result === "object" && "accepted" in response.result && response.result.accepted, true);
    await controller.applyLifecycle(fixtureProjectIds["project"], working.threadId, { kind: "turnCompleted", status: "interrupted", turnId: fixtureTurnIds["turn"] });
    const entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries
      .find(candidate => candidate.entryKind === "thread" && candidate.threadId === working.threadId);
    assert.ok(entry?.entryKind === "thread");
    assert.equal(entry.lifecycle.kind, "stopped");
  } finally { await controller.dispose(); }
});

test("stopping a subagent questionnaire leaves the child stopped instead of provider-owned", async () => {
  const question = {
    itemId: "c3f0a1d2-5b6e-4f7a-8b9c-0d1e2f3a4b5c", requestKey: "child-request", turnId: null,
    request: { id: "child-request", title: "Choose", summary: "", submitLabel: "Submit", questions: [
      { id: "choice", header: "choice", question: "Proceed?", options: [], allowOther: true, isSecret: false },
    ] },
  };
  const child: Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }> = {
    activityAt: 1, createdAt: 1, cwd: "C:/project", directSubagentIndex: 0, entryKind: "subagent",
    provider: "codex", threadId: fixtureThreadIds["child"],
    lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: "child-request", settled: false },
    name: "Child", parentThreadId: fixtureThreadIds["parent"], forwarded: false, profileId: "default", profileName: "Default",
    projectId: fixtureProjectIds["project"], title: "Child", updatedAt: 1,
    pendingQuestionnaire: question,
  };
  const controller = new WorkbenchThreadStateController({
    storageRoot: "subagent-questionnaire-stop", threadStateStore: new MemoryThreadStatePersistence(),
    getProjectCatalog: projectCatalog,
    reconcileProject: async (_project, _signal, accept) => { await accept("codex", [child], { complete: true }); return []; },
  });
  try {
    await controller.readProject(fixtureProjectIds["project"]);
    await controller.refresh(fixtureProjectIds["project"]);
    const response = await controller.handleRequest("subagent-controller", {
      method: "workbench/thread-state/stop", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), threadId: child.threadId, requestKey: question.requestKey,
    });
    assert.equal(response.error, undefined);
    const entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries
      .find(candidate => candidate.entryKind === "subagent" && candidate.threadId === child.threadId);
    assert.ok(entry?.entryKind === "subagent");
    assert.equal(entry.lifecycle.kind, "stopped");
    assert.equal(entry.pendingQuestionnaire ?? null, null);
  } finally { await controller.dispose(); }
});

async function seedProjectState(storageRoot: string, projectId: string, document: object) {
  await testPersistence(storageRoot).writeProject(projectId, document);
}

function pinnedRecord(threadId: string, title: string): Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> {
  return {
    activityAt: 1,
    entryKind: "thread" as const,
    provider: "codex" as const, threadId: WorkbenchThreadIdSchema.parse(threadId),
    lifecycle: { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false },
    metadata: { archived: false as const, pinned: true, snoozed: false },
    title,
  };
}

const EMPTY_CODEX_SETTINGS = {
  agentPath: null,
  harness: "codex" as const,
  model: "",
  reasoningEffort: null,
  serviceTier: null,
};

async function waitFor(predicate: () => boolean | Promise<boolean>, message: string) {
  const deadline = Date.now() + 1_000;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test("independent project subscribers and warm reads do not own background reconciliation", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-state-");
  const root = temporary.path;
  const published: Array<{ connectionId: string; revision: number }> = [];
  let reconciliations = 0;
  const knownEntry: WorkbenchThreadSidebarEntry = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["known"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Known",
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      reconciliations += 1;
      await acceptProviderSnapshot("codex", [knownEntry], { complete: true });
      return [];
    },
    storageRoot: root,
  });
  const observe = (connectionId: string) => controller.subscribeProjects(projectId => {
    const snapshot = controller.peekProject(projectId);
    if (snapshot) published.push({ connectionId, revision: snapshot.revision });
  });
  const stopA = observe("a");
  const first = await controller.readProject(fixtureProjectIds["project"]);
  assert.equal(first.freshness, "loading");
  await waitFor(() => reconciliations === 1, "Initial reconciliation did not start.");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const stopB = observe("b");
  const second = await controller.readProject(fixtureProjectIds["project"]);
  assert.equal(second.freshness, "fresh", second.error ?? "Reconciliation did not become fresh.");
  assert.equal(second.entries.some((entry) => entry.entryKind !== "draft" && entry.threadId === "known"), true);
  assert.equal(reconciliations, 1);
  await controller.refresh(fixtureProjectIds["project"]);
  assert.equal(reconciliations, 2);
  assert.deepEqual(new Set(published.map((entry) => entry.connectionId)), new Set(["a", "b"]));
  for (const connectionId of ["a", "b"]) {
    const revisions = published.filter((entry) => entry.connectionId === connectionId).map((entry) => entry.revision);
    assert.deepEqual(revisions, [...revisions].sort((left, right) => left - right));
    assert.equal(new Set(revisions).size, revisions.length);
  }
  stopA();
  const before = published.filter(item => item.connectionId === "a").length;
  await controller.refresh(fixtureProjectIds["project"]);
  assert.equal(published.filter(item => item.connectionId === "a").length, before);
  assert.ok(published.filter(item => item.connectionId === "b").length > 0);
  stopB();
  await controller.readProject(fixtureProjectIds["project"]);
  assert.equal(reconciliations, 2, "Removing and adding consumers must not restart the in-flight refresh.");
  await controller.dispose();
});

test("a failed write restores the last durably written state, not the failed change", async () => {
  const persistence = new MemoryThreadStatePersistence();
  await persistence.writeProject("project", { drafts: [], records: [pinnedRecord("thread", "Thread")], version: 4 });
  const controller = new WorkbenchThreadStateController({
    storageRoot: "failed-write-rollback", threadStateStore: persistence,
    getProjectCatalog: projectCatalog, reconcileProject: async () => [],
  });
  const identity = { harness: "codex" as const, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread") };
  const lifecycle = async () => {
    const entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(candidate => candidate.entryKind === "thread");
    return entry?.entryKind === "thread" ? entry.lifecycle.kind : null;
  };
  const setStatus = (status: "completed" | "stopped") => controller.handleRequest("observer", {
    method: "workbench/thread-state/status/set", projectId: fixtureProjectIds["project"], threadId: identity.threadId, status,
  });
  try {
    await controller.readProject(fixtureProjectIds["project"]);
    const writeChanges = persistence.writeChanges.bind(persistence);
    persistence.writeChanges = async () => { throw new Error("Project persistence unavailable."); };
    await assert.rejects(setStatus("completed"), /Project persistence unavailable/u);
    assert.equal(await lifecycle(), "needsAttention", "a failed first write returns to the loaded state");

    persistence.writeChanges = writeChanges;
    await setStatus("completed");
    persistence.writeChanges = async () => { throw new Error("Project persistence unavailable."); };
    await assert.rejects(setStatus("stopped"), /Project persistence unavailable/u);
    assert.equal(await lifecycle(), "completed", "a failed later write returns to the last successful write");
  } finally { await controller.dispose(); }
});

test("reconciled project thread state persists authoritatively in SQLite across controller restart", async () => {
  const projectId = testProjectIds.project;
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-sqlite-authority-");
  const root = temporary.path;
  await fs.mkdir(path.join(root, ".workbench"), { recursive: true });
  const database = new WorkbenchDatabaseController({ databasePath: path.join(root, ".workbench", "workbench.sqlite3") });
  const store = new WorkbenchThreadStateStore(database);
  const [alpha, beta] = await database.observeThreadIdentities(["alpha", "beta"].map(nativeThreadId => ({
    native: { harness: "codex" as const, nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse(nativeThreadId), nativeLocation: root },
    projectId, projectRoot: root, title: nativeThreadId, createdAt: 1, updatedAt: 1, activityAt: 1,
  })));
  const providerEntries: WorkbenchThreadSidebarEntry[] = [
    pinnedRecord(alpha!.threadId, "Private alpha title"),
    pinnedRecord(beta!.threadId, "Private beta title"),
  ];
  const createController = () => new WorkbenchThreadStateController({
    getProjectCatalog: () => ({ data: [{ ...projectOption("project", root), id: projectId }], rootPath: root }),
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", providerEntries, { complete: true });
      return [];
    },
    storageRoot: root,
    threadStateStore: store,
  });
  let controller = createController();
  try {
    await controller.readProject(projectId);
    await waitFor(async () => (await controller.getSnapshot(projectId)).entries.length === 2, "Provider entries did not reconcile.");
    const projectDocument = await store.readProject(projectId) as { records?: unknown[] } | null;
    assert.equal(projectDocument?.records?.length, 2);

    await controller.dispose();
    controller = createController();
    const reopened = await controller.getSnapshot(projectId);
    assert.deepEqual(reopened.entries.map(entry => entry.title).sort(), ["Private alpha title", "Private beta title"]);
  } finally {
    await controller.dispose();
    await database.close();
    await temporary.dispose();
  }
});

test("authoritative SQLite read and write failures surface at the controller boundary", async () => {
  const readTemporary = await WorkbenchTemporaryDirectory.create("workbench-thread-sqlite-read-failure-");
  const readRoot = readTemporary.path;
  const readStore = new MemoryThreadStatePersistence();
  readStore.readProject = async () => { throw new Error("sqlite read unavailable"); };
  const readController = new WorkbenchThreadStateController({
    getProjectCatalog: () => ({ data: [projectOption("project", readRoot)], rootPath: readRoot }),
    reconcileProject: async () => [],
    storageRoot: readRoot,
    threadStateStore: readStore,
  });
  try {
    await assert.rejects(readController.getSnapshot(fixtureProjectIds["project"]), /sqlite read unavailable/u);
  } finally {
    await readController.dispose();
    await readTemporary.dispose();
  }

  const writeTemporary = await WorkbenchTemporaryDirectory.create("workbench-thread-sqlite-write-failure-");
  const writeRoot = writeTemporary.path;
  const writeStore = new MemoryThreadStatePersistence();
  const writeController = new WorkbenchThreadStateController({
    getProjectCatalog: () => ({ data: [projectOption("project", writeRoot)], rootPath: writeRoot }),
    reconcileProject: async () => [],
    storageRoot: writeRoot,
    threadStateStore: writeStore,
  });
  try {
    await writeController.readProject(fixtureProjectIds["project"]);
    writeStore.writeChanges = async () => { throw new Error("sqlite write unavailable"); };
    await assert.rejects(writeController.ensureProviderEntry(fixtureProjectIds["project"],
      pinnedRecord("thread", "Rejected write")), /sqlite write unavailable/u);
  } finally {
    await writeController.dispose();
    await writeTemporary.dispose();
  }
});


test("project subscribers receive activity and transient wait state without socket-owned observations", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const root = "workspace-activity-and-wait";
  let now = 10;
  const entry: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["waiting-thread"],
    lifecycle: { agent: { agentStatus: "working", turnId: fixtureTurnIds["turn"] }, kind: "working", reason: "acceptedIntent", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Waiting thread",
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    now: () => now,
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", [entry], { complete: true });
      return [];
    },
    storageRoot: root,
  });
  context.after(() => controller.dispose());
  await controller.refresh(fixtureProjectIds.project);
  const received: WorkbenchThreadSidebarSnapshot[] = [];
  let otherUpdates = 0;
  const stop = controller.subscribeProjects(projectId => received.push(controller.peekProject(projectId)!));
  controller.subscribeProjects(() => otherUpdates++);
  now = 20;
  await controller.observeItemActivity(fixtureProjectIds.project, entry.threadId, now);
  assert.equal(received.at(-1)?.entries[0]?.activityAt, now);
  controller.setThreadWaitState(fixtureThreadIds["waiting-thread"], ["subagent_wait"]);
  const waiting = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind === "thread");
  assert.equal(waiting?.entryKind === "thread" ? waiting.waitingFor : null, "subagents");
  await controller.observeDisplayLabel(fixtureThreadIds["waiting-thread"], "Still waiting");
  const stored = await readProjectState<{ records: Array<{ waitingFor?: string }> }>(root, "project");
  assert.equal(stored.records[0]?.waitingFor, undefined);
  stop();
  const releasedCount = received.length;
  const liveCount = otherUpdates;
  controller.setThreadWaitState(fixtureThreadIds["waiting-thread"], []);
  const cleared = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind === "thread");
  assert.equal(cleared?.entryKind === "thread" ? cleared.waitingFor : null, undefined);
  assert.equal(received.length, releasedCount);
  assert.ok(otherUpdates > liveCount);
});

test("an observed project represents a missing thread as an empty observation", async () => {
  const controller = new WorkbenchThreadStateController({
    storageRoot: "missing-thread-observation",
    threadStateStore: new MemoryThreadStatePersistence(),
    getProjectCatalog: () => ({
      data: [projectOption("alpha", "C:/alpha")],
      rootPath: "C:/",
    }),
    reconcileProject: async () => [],
  });
  try {
    await controller.readProject(fixtureProjectIds["alpha"]);
    const expectedFreshness = (await controller.getSnapshot(fixtureProjectIds["alpha"])).freshness;
    const observation = await controller.readWorkspaceThread({
      projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("alpha"),
      subscriptionId: "709113f5-ca7c-4ba0-b26b-10bd31af8648",
      target: {
        kind: "provider",
        threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("missing-thread"),
      },
    });
    assert.deepEqual(observation.entries, []);
    assert.equal(observation.freshness, expectedFreshness);
  } finally {
    await controller.dispose();
  }
});

test("a subagent observation includes its root without granting authority through socket selection", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-pinned-context-");
  const root = temporary.path;
  const pinnedRoot: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 3,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["root-thread"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: true, snoozed: false },
    title: "Pinned root",
  };
  const directSubagent: Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }> = {
    activityAt: 2,
    createdAt: 1,
    cwd: path.join(root, "owner"),
    directSubagentIndex: 0,
    entryKind: "subagent",
    provider: "opencode", threadId: fixtureThreadIds["child-thread"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    name: "Child",
    parentThreadId: fixtureThreadIds["root-thread"],
    forwarded: false,
    profileId: "default",
    profileName: "Default",
    projectId: fixtureProjectIds["owner"],
    title: "Child",
    updatedAt: 2,
  };
  const settledSubagent: typeof directSubagent = {
    ...directSubagent, activityAt: 1, directSubagentIndex: 1, name: "Settled",
    provider: "opencode", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("settled-child"),
    lifecycle: { kind: "completed", reason: "providerInactive", settled: true }, title: "Settled",
  };
  const forwardedSubagent: typeof directSubagent = {
    ...directSubagent, directSubagentIndex: 2, name: "Kiko", forwarded: true, title: "Kiko",
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("forwarded-child"),
  };
  const grandchild: typeof directSubagent = {
    ...directSubagent, name: "Mochi", title: "Mochi", parentThreadId: forwardedSubagent.threadId,
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("grandchild"),
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: () => ({
      data: [projectOption("viewed", path.join(root, "viewed")), projectOption("owner", path.join(root, "owner"))],
      rootPath: root,
    }),
    renameThread: async (_projectId, _threadId, title) => title,
    reconcileProject: async (projectId, _signal, acceptProviderSnapshot) => {
      if (projectId === "owner") {
        await acceptProviderSnapshot("codex", [pinnedRoot], { complete: true });
        await acceptProviderSnapshot("opencode", [directSubagent, settledSubagent, forwardedSubagent, grandchild], { complete: true });
      }
      return [];
    },
    storageRoot: root,
  });
  await controller.readProject(fixtureProjectIds["owner"]);
  await waitFor(async () => (await controller.getSnapshot(fixtureProjectIds["owner"])).entries.length === 5, "Pinned owner did not load.");
  const ids = (snapshot: WorkbenchThreadObservationSnapshot) => snapshot.entries.map(entry =>
    entry.entryKind === "draft" ? entry.draft.draftId : entry.threadId);
  const read = (focus: "child-thread" | "settled-child", settledSince?: number) => controller.readWorkspaceThread({
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("owner"),
    subscriptionId: "8a1f2219-334a-48ce-a016-bd3c595402ee",
    target: { kind: "subagent", parentThreadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("root-thread"), threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(focus) },
    ...(settledSince === undefined ? {} : { settledSince }),
  });
  const observed = await read("child-thread");
  assert.deepEqual(ids(observed), ["root-thread", "forwarded-child", "child-thread", "settled-child"],
    "without a cutoff every settled child lists, as older browsers expect");
  const hidden = await read("child-thread", 2);
  assert.deepEqual(ids(hidden), ["root-thread", "forwarded-child", "child-thread"]);
  assert.equal(hidden.olderSettledSubagents, 1, "the tab strip learns that older settled children remain");
  assert.deepEqual(ids(await read("settled-child", 2)), ["root-thread", "forwarded-child", "child-thread", "settled-child"],
    "an opened settled tab stays listed however long ago it settled");
  const ownView = await controller.readWorkspaceThread({
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("owner"),
    subscriptionId: "8a1f2219-334a-48ce-a016-bd3c595402ee",
    target: { kind: "provider", threadId: forwardedSubagent.threadId },
  });
  assert.deepEqual(ids(ownView), ["forwarded-child", "grandchild"], "a forwarded child opens as its own family's root");
  const markStatus = async (threadId: string) => {
    const response = await controller.handleRequest("viewer", {
      threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId), method: "workbench/thread-state/status/set",
      projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("owner"), status: "needsAttention",
    });
    return "result" in response ? (response.result as { accepted?: boolean }).accepted ?? false : false;
  };
  assert.equal(await markStatus("forwarded-child"), true, "the user sets a forwarded child's status like a sidebar thread's");
  assert.equal(await markStatus("child-thread"), false, "a managed child's status stays its parent's to read");

  const renamed = await controller.handleRequest("viewer", {
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("root-thread"),
    method: "workbench/thread-state/title/set",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("owner"),
    title: "Renamed while open",
  });
  assert.equal(WorkbenchThreadTitleMutationResultSchema.parse(renamed.result).title, "Renamed while open");

  const foreign = await controller.handleRequest("viewer", {
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("root-thread"),
    method: "workbench/thread-state/title/set",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("viewed"),
    title: "Must not rename",
  });
  assert.equal(foreign.error?.code, "invalidThreadOwner");
  await controller.dispose();
  await temporary.dispose();
});

test("accepted commits stay on a thread after its arc clears and providers re-report it", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-accepted-commits-");
  const plain: WorkbenchThreadSidebarEntry = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["old"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Committed work",
  };
  const committed: WorkbenchThreadSidebarEntry = {
    ...plain,
    gitArc: {
      checkpointCommit: "a".repeat(40), claimedPaths: [], intentDescription: "", intentName: "work", phase: "resolved",
      proposals: [{ proposalId: "accepted", status: "committed" }], updatedAt: "2026-11-09T00:00:00.000Z",
    },
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot, acceptGitArcSnapshot) => {
      await acceptProviderSnapshot("codex", [committed], { complete: true });
      await acceptGitArcSnapshot({ arcs: [], plans: [] });
      await acceptProviderSnapshot("codex", [plain], { complete: true });
      return [];
    },
    storageRoot: temporary.path,
  });
  try {
    await controller.readProject(fixtureProjectIds["project"]);
    await waitFor(async () => (await controller.getSnapshot(fixtureProjectIds["project"])).freshness === "fresh", "Reconciliation did not finish.");
    const entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(candidate => candidate.entryKind === "thread");
    assert.equal(entry?.entryKind === "thread" ? entry.gitArc : undefined, null);
    assert.equal(entry?.entryKind === "thread" && entry.hasAcceptedCommits, true);
  } finally {
    await controller.dispose();
    await temporary.dispose();
  }
});

test("provider omission retains saved threads through partial, complete, and reopened snapshots", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-progressive-");
  const root = temporary.path;
  const oldEntry: WorkbenchThreadSidebarEntry = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["old"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Old",
  };
  const newEntry = { ...oldEntry, activityAt: 2, provider: "codex" as const, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("new"), title: "New" };
  const initialInstalled = Promise.withResolvers<void>();
  const incompleteInstalled = Promise.withResolvers<void>();
  const completeInstalled = Promise.withResolvers<void>();
  const finalGate = Promise.withResolvers<void>();
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", [oldEntry], { complete: true });
      initialInstalled.resolve();
      return [];
    },
    storageRoot: root,
  });
  try {
    await controller.readProject(fixtureProjectIds["project"]);
    await initialInstalled.promise;
    await controller.dispose();
    const refreshing = new WorkbenchThreadStateController({
      getProjectCatalog: projectCatalog,
      reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
        await acceptProviderSnapshot("codex", [newEntry], { complete: false });
        incompleteInstalled.resolve();
        await finalGate.promise;
        await acceptProviderSnapshot("codex", [newEntry], { complete: true });
        completeInstalled.resolve();
        return [];
      },
      storageRoot: root,
    });
    try {
      await refreshing.readProject(fixtureProjectIds["project"]);
      await incompleteInstalled.promise;
      const incomplete = await refreshing.getSnapshot(fixtureProjectIds["project"]);
      assert.deepEqual(incomplete.entries.filter((entry) => entry.entryKind !== "draft").map((entry) => entry.threadId).sort(), ["new", "old"]);
      finalGate.resolve();
      await completeInstalled.promise;
      const complete = await refreshing.getSnapshot(fixtureProjectIds["project"]);
      assert.deepEqual(complete.entries.filter((entry) => entry.entryKind !== "draft").map((entry) => entry.threadId).sort(), ["new", "old"]);
    } finally {
      finalGate.resolve();
      await refreshing.dispose();
    }
    const reopened = new WorkbenchThreadStateController({
      getProjectCatalog: projectCatalog,
      reconcileProject: async () => [], storageRoot: root,
    });
    try {
      const snapshot = await reopened.getSnapshot(fixtureProjectIds["project"]);
      assert.deepEqual(snapshot.entries.filter((entry) => entry.entryKind !== "draft").map((entry) => entry.threadId).sort(), ["new", "old"]);
    } finally {
      await reopened.dispose();
    }
  } finally {
    finalGate.resolve();
    await controller.dispose();
    await temporary.dispose();
  }
});

test("concurrent first reads share one project initialization and reconciliation", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-concurrent-open-");
  const root = temporary.path;
  let releaseRead: () => void = () => {};
  const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
  const persistence = testPersistence(root);
  const readProject = persistence.readProject.bind(persistence);
  let projectLoads = 0;
  persistence.readProject = async (projectId) => {
    projectLoads += 1;
    await readGate;
    return await readProject(projectId);
  };
  let reconciliations = 0;
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => { reconciliations += 1; return []; },
    storageRoot: root,
  });
  const firstOpen = controller.readProject(fixtureProjectIds["project"]);
  const secondOpen = controller.readProject(fixtureProjectIds["project"]);
  await waitFor(() => projectLoads === 1, "Shared project initialization did not read persisted state.");
  assert.equal(projectLoads, 1);
  releaseRead();
  await Promise.all([firstOpen, secondOpen]);
  assert.equal(projectLoads, 1);
  await waitFor(() => reconciliations === 1, "Shared reconciliation did not start.");
  assert.equal(reconciliations, 1);
  await controller.dispose();
  await temporary.dispose();
});

test("missing SQLite project state initializes empty and the first mutation persists", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-sqlite-empty-");
  const storageRoot = temporary.path;
  const persistence = testPersistence(storageRoot);
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: () => ({ data: [projectOption("project", storageRoot)], rootPath: storageRoot }),
    reconcileProject: async () => [],
    storageRoot,
  });

  assert.equal(await persistence.readProject("project"), null);
  const opened = await controller.readProject(fixtureProjectIds["project"]);
  assert.deepEqual(opened.entries, []);
  assert.deepEqual(await persistence.readProject("project"), {
    drafts: [],
    newThreadProfile: null,
    records: [],
    version: 4,
  });
  await controller.ensureProviderEntry(fixtureProjectIds.project, pinnedRecord("thread", "Persisted thread"));
  const stored = await persistence.readProject("project") as { records: Array<{ threadId: string }> };
  assert.deepEqual(stored.records.map(record => record.threadId), ["thread"]);
  await controller.dispose();
  await temporary.dispose();
});

test("stored state repairs invalid leaves without erasing thread or draft siblings", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-conformance-");
  const root = temporary.path;
  const record = {
    activityAt: 10,
    entryKind: "thread",
    gitArc: {
      checkpointCommit: "invalid",
      claimedPaths: ["webapp"],
      intentDescription: "",
      intentName: "work",
      phase: "active",
      proposals: [],
      updatedAt: "now",
    },
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("kept-thread"),
    lifecycle: { agent: { agentStatus: "working" }, kind: "working", reason: "acceptedIntent", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    providerObserved: true,
    title: "Kept title",
  };
  const draft = {
    agent: null,
    attachments: [{ id: "kept", url: "data:text/plain,kept" }, { id: "also-kept", url: "data:text/plain,also-kept" }],
    clientUpdatedAt: 2,
    composerSettings: {},
    createdAt: 1,
    draftId: fixtureIdentitySchemas.DraftIdSchema.parse("00000000-0000-4000-8000-000000000099"),
    harness: "codex",
    model: null,
    pinned: true,
    profileId: null,
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("old-project"),
    prompt: "Kept draft",
    reasoningEffort: null,
    serviceTier: null,
    snoozed: false,
    updatedAt: 2,
  };
  await seedProjectState(root, "project", { drafts: [draft], records: [record], version: 3 });

  let reconciliations = 0;
  const logs: string[] = [];
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    log: entry => logs.push(plainLog(entry)),
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      reconciliations += 1;
      await acceptProviderSnapshot("codex", [{
        activityAt: 11,
        entryKind: "thread",
        provider: "codex", threadId: fixtureThreadIds["kept-thread"],
        lifecycle: { agent: { agentStatus: "working" }, kind: "working", reason: "acceptedIntent", settled: false },
        metadata: { archived: false, pinned: false, snoozed: false },
        title: "Provider title",
      }], { complete: true });
      return [];
    },
    storageRoot: root,
  });

  const opened = await controller.readProject(fixtureProjectIds["project"]);
  const openedThread = opened.entries.find((entry) => entry.entryKind === "thread");
  const openedDraft = opened.entries.find((entry) => entry.entryKind === "draft");
  assert.deepEqual(openedThread?.entryKind === "thread" ? {
    gitArc: openedThread.gitArc,
    lifecycle: openedThread.lifecycle,
    metadata: openedThread.metadata,
    title: openedThread.title,
  } : null, {
    gitArc: undefined,
    lifecycle: record.lifecycle,
    metadata: record.metadata,
    title: "Kept title",
  });
  assert.deepEqual(openedDraft?.entryKind === "draft" ? {
    attachments: openedDraft.draft.attachments,
    metadata: openedDraft.metadata,
    projectId: openedDraft.draft.projectId,
    prompt: openedDraft.draft.prompt,
  } : null, {
    attachments: [{ id: "kept", url: "data:text/plain,kept" }, { id: "also-kept", url: "data:text/plain,also-kept" }],
    metadata: { archived: false, pinned: true, snoozed: false },
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    prompt: "Kept draft",
  });
  await waitFor(() => reconciliations === 1, "Reconciliation did not start after conformant state installation.");
  const reconciled = await controller.getSnapshot(fixtureProjectIds["project"]);
  const reconciledThread = reconciled.entries.find((entry) => entry.entryKind === "thread");
  assert.equal(reconciledThread?.entryKind === "thread" ? reconciledThread.lifecycle.kind : null, "working");
  assert.equal(logs.some((message) => message.includes("paths gitArc")), true);
  assert.equal(logs.some((message) => message.includes("projectId")), true);
  await controller.dispose();
  await temporary.dispose();
});

test("legacy presentation export pages drafts and reads inline attachments without copying full data URLs", async context => {
  const persistence = new MemoryThreadStatePersistence();
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => [], storageRoot: "presentation-export", threadStateStore: persistence,
  });
  context.after(() => controller.dispose());
  const projectId = fixtureProjectIds.project;
  const firstId = fixtureIdentitySchemas.DraftIdSchema.parse("11111111-1111-4111-8111-111111111111");
  const secondId = fixtureIdentitySchemas.DraftIdSchema.parse("22222222-2222-4222-8222-222222222222");
  const image = Buffer.from("legacy-image");
  const draft = {
    projectId, profileId: null, composerSettings: EMPTY_CODEX_SETTINGS,
    prompt: "preserve", attachments: [{ id: "image-1", url: `data:image/png;base64,${image.toString("base64")}` }],
    clientUpdatedAt: 1, createdAt: 1, updatedAt: 1,
  };
  persistence.projects.set(projectId, { version: 4, records: [],
    drafts: [firstId, secondId].map(draftId => ({ ...draft, draftId })) });
  // dxlint-ignore es-no-deprecated -- legacy presentation export still ships
  const first = await controller.exportPresentationPage({ projectId, limit: 1 });
  assert.equal(first.drafts.length, 1);
  assert.equal(first.drafts[0]?.attachments[0]?.kind, "inline");
  // dxlint-ignore es-no-deprecated -- legacy presentation export still ships
  const chunk = await controller.readPresentationAttachmentChunk({
    projectId, draftId: firstId, attachmentId: "image-1", offset: 0,
  });
  assert.deepEqual(Buffer.from(chunk.bytes, "base64"), image);
  assert.equal(chunk.nextOffset, null);
  // dxlint-ignore es-no-deprecated -- legacy presentation export still ships
  const second = await controller.exportPresentationPage({ projectId, cursor: first.nextCursor, limit: 1 });
  assert.equal(second.drafts[0]?.draftId, secondId);
  assert.equal(second.nextCursor, null);
  // dxlint-ignore es-no-deprecated -- legacy presentation export still ships
  const selected = await controller.exportPresentationPage({ projectId, draftIds: [secondId] });
  assert.deepEqual(selected.drafts.map(item => item.draftId), [secondId],
    "missing-source transfer must not reread an already receipted draft");
  await controller.ensureProviderEntry(projectId, pinnedRecord("thread", "export-revision"));
  await controller.setTitle(projectId, fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"), "changed revision");
  // dxlint-ignore es-no-deprecated -- legacy presentation export still ships
  await assert.rejects(controller.exportPresentationPage({ projectId, cursor: first.nextCursor, limit: 1 }),
    /source changed/u);
});

test("presentation manifest identifies missing sources without exporting every empty project", async context => {
  const projectId = fixtureProjectIds.alpha;
  const emptyProjectId = fixtureProjectIds.beta;
  const draftId = fixtureIdentitySchemas.DraftIdSchema.parse("11111111-1111-4111-8111-111111111111");
  const persistence = new MemoryThreadStatePersistence();
  persistence.projects.set(projectId, { version: 4, records: [], drafts: [{
    draftId, projectId, profileId: null, composerSettings: EMPTY_CODEX_SETTINGS,
    prompt: "keep", attachments: [], clientUpdatedAt: 1, createdAt: 1, updatedAt: 1,
  }] });
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: () => ({
      data: [projectOption(projectId, "C:/alpha"), projectOption(emptyProjectId, "C:/beta")],
      rootPath: "C:/",
    }),
    reconcileProject: async () => [], storageRoot: "presentation-manifest",
    threadStateStore: persistence,
  });
  context.after(() => controller.dispose());
  // dxlint-ignore es-no-deprecated -- legacy presentation export still ships
  const manifest = await controller.exportPresentationManifestPage({ limit: 100 });
  assert.deepEqual(manifest.sources, [
    { kind: "draft", projectId, sourceId: draftId },
  ]);
  assert.equal(manifest.nextCursor, null);
});

test("draft targets are provider-agnostic and adopt any addressed provider", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-draft-provider-");
  const root = temporary.path;
  const projectId = fixtureProjectIds.project;
  const draftId = fixtureIdentitySchemas.DraftIdSchema.parse("11111111-1111-4111-8111-111111111111");
  const settings = { harness: "codex" as const, model: "codex-model", agentPath: null, reasoningEffort: null, serviceTier: null };
  const selection = { kind: "custom" as const, settings };
  await seedProjectState(root, "project", {
    drafts: [{ draftId, projectId, profileId: null, composerSettings: settings, prompt: "Keep this", attachments: [], clientUpdatedAt: 1, createdAt: 1, updatedAt: 1 }],
    records: [], version: 3, newThreadProfile: selection,
  });
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => [], storageRoot: root,
    readComposerProfiles: async () => ({ profiles: [{ id: "named", name: "Named", createdAt: 1, updatedAt: 1, agentPath: null, harness: "opencode", model: "opencode-model", reasoningEffort: null, serviceTier: null }] }),
  });
  try {
    const oldSlot = { kind: "draft" as const, projectId, draftId };
    const next = { kind: "custom" as const, settings: { ...settings, harness: "copilot" as const, model: "copilot-model" } };
    assert.equal(await controller.setComposerProfileTarget(oldSlot, next), true);
    assert.deepEqual(await controller.readComposerProfileTarget(oldSlot), next);
    const profileSelection = { kind: "profile" as const, profileId: "named", settings: { ...settings, harness: "opencode" as const, model: "opencode-model" } };
    assert.equal(await controller.setComposerProfileTarget(oldSlot, profileSelection), true);
    assert.deepEqual(await controller.readComposerProfileTarget(oldSlot), profileSelection);
    assert.deepEqual(await controller.readComposerProfileTarget({ kind: "new-thread", projectId }), profileSelection);
    const awaitingModels = { kind: "custom" as const, settings: { ...settings, harness: "opencode" as const, model: "" } };
    assert.equal(await controller.setComposerProfileTarget(oldSlot, awaitingModels), true);
    assert.deepEqual(await controller.readComposerProfileTarget(oldSlot), awaitingModels);
    assert.deepEqual(await controller.readComposerProfileTarget({ kind: "new-thread", projectId }), awaitingModels);
    await assert.rejects(controller.prepareComposerProfileTarget({ kind: "new-thread", projectId }), /model/u);
    const entry = (await controller.getSnapshot(projectId)).entries.find(entry => entry.entryKind === "draft");
    assert.equal(entry?.entryKind === "draft" ? entry.draft.prompt : null, "Keep this");
  } finally {
    await controller.dispose();
    await temporary.dispose();
  }
});

test("legacy profiles migrate and accepted provider work retains its configured profile", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-profiles-");
  const root = temporary.path;
  const profiles: WorkbenchComposerProfile[] = [];
  const draftId = fixtureIdentitySchemas.DraftIdSchema.parse("11111111-1111-4111-8111-111111111111");
  await seedProjectState(root, "project", {
    drafts: [{
      agent: "legacy-agent.md",
      attachments: [],
      clientUpdatedAt: 1,
      composerSettings: {},
      createdAt: 1,
      draftId,
      harness: "codex",
      model: "legacy-model",
      profileId: "legacy-profile",
      projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
      prompt: "Profile draft",
      reasoningEffort: "high",
      serviceTier: "fast",
      updatedAt: 2,
    }],
    records: [],
    version: 3,
  });
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => [],
    readComposerProfiles: async () => ({ profiles }),
    storageRoot: root,
  });
  await controller.readProject(fixtureProjectIds["project"]);

  const migrated = {
    kind: "profile",
    profileId: "legacy-profile",
    settings: {
      agentPath: "legacy-agent.md",
      harness: "codex",
      model: "legacy-model",
      reasoningEffort: "high",
      serviceTier: "fast",
    },
  } satisfies WorkbenchComposerProfileTargetSelection;
  profiles.push({ ...migrated.settings, id: migrated.profileId, name: "Legacy", createdAt: 1, updatedAt: 1 });
  assert.deepEqual(await controller.readComposerProfileTarget({ kind: "new-thread", projectId: fixtureProjectIds["project"] }), migrated);
  assert.deepEqual(await controller.readComposerProfileTarget({ draftId, kind: "draft", projectId: fixtureProjectIds["project"] }), migrated);

  const selected = {
    kind: "profile",
    profileId: "current-profile",
    settings: {
      agentPath: "library:agents/current.md",
      harness: "codex",
      model: "current-model",
      reasoningEffort: "medium",
      serviceTier: null,
    },
  } satisfies WorkbenchComposerProfileTargetSelection;
  profiles.push({ ...selected.settings, id: selected.profileId, name: "Current", createdAt: 1, updatedAt: 1 });
  assert.equal(
    await controller.setComposerProfileTarget({ draftId, kind: "draft", projectId: fixtureProjectIds["project"] }, selected),
    true,
  );
  assert.deepEqual(await controller.readComposerProfileTarget({ kind: "new-thread", projectId: fixtureProjectIds["project"] }), selected);

  const providerEntry: Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }> = {
    activityAt: 3,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["materialized"],
    lifecycle: { agent: { agentStatus: "working", turnId: fixtureTurnIds["turn"] }, kind: "working", reason: "acceptedIntent", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Provider title",
  };
  await controller.ensureProviderEntry(fixtureProjectIds["project"], providerEntry);
  const threadSlot = { kind: "thread" as const, projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("materialized") };
  await controller.setComposerProfileTarget(threadSlot, selected);
  assert.equal(await controller.setComposerProfileTarget(threadSlot, {
    kind: "custom", settings: { ...selected.settings, model: "" },
  }), false);
  await controller.acceptAdmission(fixtureProjectIds["project"], fixtureThreadIds["materialized"],
    { kind: "started", turnId: fixtureTurnIds["turn"] });
  assert.deepEqual(await controller.readComposerProfileTarget(threadSlot), selected);

  const stored = await readProjectState<{
    drafts: unknown[];
    newThreadProfile: WorkbenchComposerProfileTargetSelection;
    records: Array<{ threadId: string; profile: WorkbenchComposerProfileTargetSelection | null }>;
    version: number;
  }>(root, "project");
  assert.equal(stored.version, 4);
  assert.equal(stored.drafts.length, 1, "Provider acceptance does not consume legacy import data.");
  assert.deepEqual(stored.newThreadProfile, selected);
  assert.deepEqual(stored.records.find((record) => record.threadId === "materialized")?.profile, selected);
  await controller.setComposerProfileTarget({ kind: "new-thread", projectId: fixtureProjectIds["project"] }, migrated);
  await controller.acceptAdmission(fixtureProjectIds["project"], fixtureThreadIds["materialized"],
    { kind: "started", turnId: fixtureTurnIds["next-turn"] });
  assert.deepEqual(await controller.readComposerProfileTarget(threadSlot), selected);
  await controller.dispose();
  await temporary.dispose();
});

test("an unidentified stored record cannot reconcile or overwrite its source file", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-unidentified-");
  const root = temporary.path;
  const source = {
    drafts: [],
    records: [{
      activityAt: 1,
      entryKind: "thread",
      identity: { harness: "codex" },
      lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
      metadata: { archived: false, pinned: false, snoozed: false },
      title: "Unidentified",
    }],
    version: 3,
  };
  await seedProjectState(root, "project", source);
  let reconciliations = 0;
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => { reconciliations += 1; return []; },
    storageRoot: root,
  });

  await assert.rejects(controller.readProject(fixtureProjectIds["project"]), /without a recoverable identity/u);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(reconciliations, 0);
  assert.deepEqual(await readProjectState(root, "project"), source);
  await controller.dispose();
  await temporary.dispose();
});

test("headless provider refresh preserves Git lifecycle and MCP generation without leaking internal fields", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-headless-mcp-");
  const root = temporary.path;
  const gitArc = {
    checkpointCommit: "a".repeat(40), claimedPaths: ["owned.ts"], intentDescription: "", intentName: "Retain Git state",
    phase: "active" as const, proposals: [{ proposalId: "proposal-one", status: "proposed" as const }], updatedAt: new Date(0).toISOString(),
  };
  const gitArcPlan = {
    checkpointCommit: "b".repeat(40), intentDescription: "", intentName: "Retain plan state",
    scopePaths: ["planned.ts"], updatedAt: new Date(1).toISOString(),
  };
  const createController = () => new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => [],
    resolveGitArc: async () => gitArc,
    resolveGitArcPlan: async () => gitArcPlan,
    storageRoot: root,
  });
  const providerEntry: Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }> = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["headless"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Headless thread",
  };

  const controller = createController();
  await controller.ensureProviderEntry(fixtureProjectIds["project"], providerEntry);
  await controller.setMcpGeneration(fixtureProjectIds["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("headless"), "epoch:2");
  await controller.refreshGitArcState(fixtureProjectIds["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("headless"));
  await controller.ensureProviderEntry(fixtureProjectIds["project"], providerEntry);
  assert.equal(await controller.getMcpGeneration(fixtureProjectIds["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("headless")), "epoch:2");
  const projected = await controller.getSnapshot(fixtureProjectIds["project"]);
  const projectedEntry = projected.entries.find((entry) => entry.entryKind !== "draft" && entry.threadId === "headless");
  assert.deepEqual(projectedEntry?.entryKind === "thread" ? { gitArc: projectedEntry.gitArc, gitArcPlan: projectedEntry.gitArcPlan } : null, { gitArc: { ...gitArc, stashedPaths: [] }, gitArcPlan });
  assert.equal(projected.entries.some((entry) => entry.entryKind !== "draft" && entry.threadId === "headless"), true);
  assert.equal(JSON.stringify(projected).includes("mcpGeneration"), false);
  assert.equal(JSON.stringify(projected).includes("providerObserved"), false);
  await controller.dispose();

  const reopened = createController();
  assert.equal(await reopened.getMcpGeneration(fixtureProjectIds["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("headless")), "epoch:2");
  const reopenedEntry = (await reopened.getSnapshot(fixtureProjectIds["project"])).entries.find((entry) => entry.entryKind !== "draft" && entry.threadId === "headless");
  assert.deepEqual(reopenedEntry?.entryKind === "thread" ? { gitArc: reopenedEntry.gitArc, gitArcPlan: reopenedEntry.gitArcPlan } : null, { gitArc: { ...gitArc, stashedPaths: [] }, gitArcPlan });
  await reopened.dispose();
  await temporary.dispose();
});

test("Git arc acceptance progress publishes transiently without resolving or persisting Git state", async () => {
  const persistence = new MemoryThreadStatePersistence();
  const publications: WorkbenchThreadSidebarSnapshot[] = [];
  let resolves = 0;
  let gitArc: WorkbenchGitArcLifecycleState = {
    checkpointCommit: "a".repeat(40), claimedPaths: ["owned.ts"], intentDescription: "", intentName: "Commit stack",
    phase: "active" as const, proposals: [{ proposalId: "one", status: "proposed" as const }], updatedAt: new Date(0).toISOString(),
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    onProject: snapshot => publications.push(snapshot),
    reconcileProject: async () => [],
    resolveGitArc: async () => { resolves += 1; return gitArc; },
    storageRoot: "transient-git-acceptance",
    threadStateStore: persistence,
  });
  await controller.ensureProviderEntry(fixtureProjectIds["project"], {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["thread"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Commit stack",
  });
  await controller.refreshGitArcState(fixtureProjectIds["project"], fixtureThreadIds["thread"]);
  assert.equal(resolves, 1);
  publications.length = 0;

  await controller.publishGitArcAcceptance(fixtureProjectIds["project"], fixtureThreadIds["thread"], {
    landingId: "two",
    queuedIds: ["three"],
  });

  const transient = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(
    entry => entry.entryKind !== "draft" && entry.threadId === fixtureThreadIds["thread"],
  );
  assert.deepEqual(transient?.entryKind === "thread" ? transient.gitArc?.acceptance : null, {
    landingId: "two",
    queuedIds: ["three"],
  });
  assert.equal(resolves, 1);
  const stored = await persistence.readProject(fixtureProjectIds["project"]) as {
    records: Array<{ gitArc?: { acceptance?: unknown } }>;
  };
  assert.equal(stored.records.some(record => record.gitArc?.acceptance !== undefined), false);
  assert.equal(publications.length, 1);
  const published = publications[0]?.entries.find(
    entry => entry.entryKind !== "draft" && entry.threadId === fixtureThreadIds["thread"],
  );
  assert.deepEqual(published?.entryKind === "thread" ? published.gitArc?.acceptance : null, {
    landingId: "two",
    queuedIds: ["three"],
  });

  gitArc = {
    ...gitArc,
    checkpointCommit: "b".repeat(40),
    proposals: [{ proposalId: "two", status: "committed" as const }],
    updatedAt: new Date(1).toISOString(),
  };
  await controller.refreshGitArcState(fixtureProjectIds["project"], fixtureThreadIds["thread"]);
  const durable = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(
    entry => entry.entryKind !== "draft" && entry.threadId === fixtureThreadIds["thread"],
  );
  assert.equal(durable?.entryKind === "thread" ? durable.gitArc?.acceptance : null, undefined);
  assert.deepEqual(durable?.entryKind === "thread" ? durable.gitArc?.proposals : null, gitArc.proposals);
  assert.equal(resolves, 2);
  await controller.dispose();
});

test("an unreadable arc keeps the thread's last arc, so live claims never read as released", async () => {
  const gitArc: WorkbenchGitArcLifecycleState = {
    checkpointCommit: "a".repeat(40), claimedPaths: ["owned.ts"], intentDescription: "", intentName: "Claims",
    phase: "active" as const, proposals: [], stashedPaths: [], updatedAt: new Date(0).toISOString(),
  };
  let resolved: WorkbenchGitArcLifecycleState | undefined = gitArc;
  let unreadableSnapshot = false;
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async (_projectId, _signal, _acceptProviderSnapshot, acceptGitArcSnapshot) => {
      if (unreadableSnapshot) await acceptGitArcSnapshot({ arcs: [], plans: [], unreadableArcThreadIds: [fixtureThreadIds["thread"]] });
      return [];
    },
    resolveGitArc: async () => resolved,
    storageRoot: "unreadable-git-arc",
    threadStateStore: new MemoryThreadStatePersistence(),
  });
  await controller.ensureProviderEntry(fixtureProjectIds["project"], {
    activityAt: 1, entryKind: "thread", provider: "codex", threadId: fixtureThreadIds["thread"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false }, title: "Claims",
  });
  const arcOf = async () => {
    const entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(
      candidate => candidate.entryKind !== "draft" && candidate.threadId === fixtureThreadIds["thread"],
    );
    return entry?.entryKind === "thread" ? entry.gitArc : null;
  };
  await controller.refreshGitArcState(fixtureProjectIds["project"], fixtureThreadIds["thread"]);
  assert.deepEqual(await arcOf(), gitArc);
  resolved = undefined;
  await controller.refreshGitArcState(fixtureProjectIds["project"], fixtureThreadIds["thread"]);
  assert.deepEqual(await arcOf(), gitArc, "an unreadable refresh keeps the last arc");
  unreadableSnapshot = true;
  await controller.refresh(fixtureProjectIds["project"]);
  await waitFor(async () => (await controller.getSnapshot(fixtureProjectIds["project"])).freshness === "fresh", "Refresh did not finish.");
  assert.deepEqual(await arcOf(), gitArc, "an unreadable project snapshot keeps the last arc");
  await controller.dispose();
});

test("legacy settled thread metadata receives a fresh persisted retention grace window", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-v2-mcp-");
  const root = temporary.path;
  await seedProjectState(root, "project", {
    drafts: [],
    threads: [{
      archived: false,
      harness: "codex",
      lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
      mcpGeneration: "legacy:4",
      pinned: false,
      snoozed: false,
      threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("legacy-thread"),
      titleFallback: "Legacy thread",
    }],
    version: 2,
  });
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    now: () => 1_234,
    reconcileProject: async () => [],
    storageRoot: root,
  });

  assert.equal(await controller.getMcpGeneration(fixtureProjectIds["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("legacy-thread")), "legacy:4");
  assert.equal((await controller.getSnapshot(fixtureProjectIds["project"])).entries.some((entry) => entry.entryKind !== "draft" && entry.threadId === "legacy-thread"), true);
  const migrated = await readProjectState<{ records: Array<{ gitHistoryCleanedAt?: number | null; mcpGeneration?: string | null; settledAt?: number | null }>; version?: number }>(root, "project");
  assert.equal(migrated.version, 4);
  assert.deepEqual(migrated.records.map(({ gitHistoryCleanedAt, mcpGeneration, settledAt }) => ({ gitHistoryCleanedAt, mcpGeneration, settledAt })), [{ gitHistoryCleanedAt: null, mcpGeneration: "legacy:4", settledAt: 1_234 }]);
  await controller.ensureProviderEntry(fixtureProjectIds["project"], {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("legacy-thread"),
    lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Legacy thread",
  });
  const stored = await readProjectState<{ records: Array<{ gitHistoryCleanedAt?: number | null; mcpGeneration?: string | null; providerObserved?: boolean; settledAt?: number | null }>; version?: number }>(root, "project");
  assert.equal(stored.version, 4);
  assert.deepEqual(stored.records.map(({ gitHistoryCleanedAt, mcpGeneration, providerObserved, settledAt }) => ({ gitHistoryCleanedAt, mcpGeneration, providerObserved, settledAt })), [{ gitHistoryCleanedAt: null, mcpGeneration: "legacy:4", providerObserved: true, settledAt: 1_234 }]);
  await controller.dispose();
  await temporary.dispose();
});

test("saved work survives settlement until the settled-archive window passes, and unsettling restarts the window", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-saved-work-");
  const root = temporary.path;
  let now = 1_000;
  const evicted: string[][] = [];
  const gitArc = {
    checkpointCommit: "a".repeat(40), claimedPaths: [], dirtStashes: ["perf-a"], intentDescription: "", intentName: "perf",
    phase: "resolved" as const, proposals: [], stashedPaths: ["one.ts"], updatedAt: new Date(0).toISOString(),
  };
  const providerEntry: WorkbenchThreadSidebarEntry = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["retained"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Stashing thread",
  };
  const controller = new WorkbenchThreadStateController({
    evictSettledSavedGitWork: async (_projectId, threadIds) => { evicted.push([...threadIds]); },
    getProjectCatalog: projectCatalog,
    now: () => now,
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", [providerEntry], { complete: true });
      return [];
    },
    resolveGitArc: async () => gitArc,
    storageRoot: root,
  });
  const project = fixtureIdentitySchemas.ProjectIdSchema.parse("project");
  const settle = async (method: "workbench/thread-state/settle" | "workbench/thread-state/restore") => {
    await controller.handleRequest("observer", { threadId: providerEntry.threadId, method, projectId: project });
  };
  const refresh = async () => {
    await controller.refresh(fixtureProjectIds["project"]);
    await waitFor(async () => (await controller.getSnapshot(fixtureProjectIds["project"])).freshness === "fresh", "Refresh did not reconcile.");
  };
  try {
    await controller.readProject(fixtureProjectIds["project"]);
    await waitFor(async () => (await controller.getSnapshot(fixtureProjectIds["project"])).freshness === "fresh", "Initial reconciliation did not finish.");
    await controller.refreshGitArcState(fixtureProjectIds["project"], providerEntry.threadId);
    await settle("workbench/thread-state/settle");
    const settled = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(entry => entry.entryKind !== "draft" && entry.threadId === providerEntry.threadId);
    assert.equal(settled?.entryKind === "thread" && settled.lifecycle.settled, true, "saved work never holds settlement");

    now += SETTLED_ARCHIVE_AGE_MS - 1;
    await refresh();
    assert.deepEqual(evicted, [], "saved work stays inside the window");
    await settle("workbench/thread-state/restore");
    await settle("workbench/thread-state/settle");
    now += SETTLED_ARCHIVE_AGE_MS - 1;
    await refresh();
    assert.deepEqual(evicted, [], "unsettling restarted the window");
    now += 2;
    await refresh();
    assert.deepEqual(evicted, [[providerEntry.threadId]]);
  } finally {
    await controller.dispose();
    await temporary.dispose();
  }
});

test("continuous settlement prunes once per durable epoch, retries failures, and resets on restore", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-git-retention-");
  const root = temporary.path;
  let now = 1_000;
  const pruned: Array<Array<{ threadId: string }>> = [];
  let rejectNextPrune = false;
  let deferNextPrune = false;
  const providerEntry: WorkbenchThreadSidebarEntry = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["retained"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Retained thread",
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    now: () => now,
    pruneExpiredGitState: async (_projectId, identities) => {
      if (deferNextPrune) {
        deferNextPrune = false;
        return identities;
      }
      if (rejectNextPrune) {
        rejectNextPrune = false;
        throw new Error("Retention cleanup failed.");
      }
      pruned.push(identities);
    },
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", [providerEntry], { complete: true });
      return [];
    },
    storageRoot: root,
  });
  await controller.readProject(fixtureProjectIds["project"]);
  await waitFor(async () => (await controller.getSnapshot(fixtureProjectIds["project"])).freshness === "fresh", "Initial reconciliation did not finish.");
  await controller.handleRequest("observer", {
    threadId: providerEntry.threadId, method: "workbench/thread-state/settle", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  });
  let stored = await readProjectState<{ records: Array<{ gitHistoryCleanedAt?: number | null; settledAt?: number | null }> }>(root, "project");
  assert.equal(stored.records[0]?.settledAt, 1_000);
  assert.equal(stored.records[0]?.gitHistoryCleanedAt, null);

  now += 23 * 60 * 60 * 1_000;
  await controller.refresh(fixtureProjectIds["project"]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(pruned.length, 0);
  await controller.handleRequest("observer", {
    threadId: providerEntry.threadId, method: "workbench/thread-state/restore", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  });
  stored = await readProjectState<{ records: Array<{ settledAt?: number | null }> }>(root, "project");
  assert.equal(stored.records[0]?.settledAt, null);

  now += 20 * 24 * 60 * 60 * 1_000;
  await controller.refresh(fixtureProjectIds["project"]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(pruned.length, 0);
  await controller.handleRequest("observer", {
    threadId: providerEntry.threadId, method: "workbench/thread-state/settle", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  });
  now += 24 * 60 * 60 * 1_000 + 1;
  deferNextPrune = true;
  await controller.refresh(fixtureProjectIds["project"]);
  await waitFor(async () => (await controller.getSnapshot(fixtureProjectIds["project"])).freshness === "fresh", "Deferred retention did not reconcile.");
  stored = await readProjectState<{ records: Array<{ gitHistoryCleanedAt?: number | null }> }>(root, "project");
  assert.equal(stored.records[0]?.gitHistoryCleanedAt, null);
  assert.equal((await controller.getSnapshot(fixtureProjectIds["project"])).error, null);
  await controller.refresh(fixtureProjectIds["project"]);
  await waitFor(() => pruned.length === 1, "Expired settlement did not trigger Git retention cleanup.");
  assert.deepEqual(pruned[0], [{ threadId: providerEntry.threadId }]);
  await waitFor(async () => {
    const persisted = await readProjectState<{ records: Array<{ gitHistoryCleanedAt?: number | null }> }>(root, "project");
    return persisted.records[0]?.gitHistoryCleanedAt === now;
  }, "Successful retention cleanup was not persisted.");
  stored = await readProjectState<{ records: Array<{ gitHistoryCleanedAt?: number | null; settledAt?: number | null }> }>(root, "project");
  assert.equal(stored.records[0]?.gitHistoryCleanedAt, now);
  await controller.refresh(fixtureProjectIds["project"]);
  await waitFor(async () => (await controller.getSnapshot(fixtureProjectIds["project"])).freshness === "fresh", "Repeated reconciliation did not finish.");
  assert.equal(pruned.length, 1);

  await controller.handleRequest("observer", {
    threadId: providerEntry.threadId, method: "workbench/thread-state/restore", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  });
  stored = await readProjectState<{ records: Array<{ gitHistoryCleanedAt?: number | null; settledAt?: number | null }> }>(root, "project");
  assert.deepEqual(stored.records.map(({ gitHistoryCleanedAt, settledAt }) => ({ gitHistoryCleanedAt, settledAt })), [{ gitHistoryCleanedAt: null, settledAt: null }]);
  await controller.handleRequest("observer", {
    threadId: providerEntry.threadId, method: "workbench/thread-state/settle", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  });
  now += 24 * 60 * 60 * 1_000 + 1;
  rejectNextPrune = true;
  await controller.refresh(fixtureProjectIds["project"]);
  await waitFor(async () => (await controller.getSnapshot(fixtureProjectIds["project"])).error?.includes("git-retention: Retention cleanup failed.") === true, "Failed retention cleanup did not surface.");
  await new Promise<void>((resolve) => setImmediate(resolve));
  stored = await readProjectState<{ records: Array<{ gitHistoryCleanedAt?: number | null }> }>(root, "project");
  assert.equal(stored.records[0]?.gitHistoryCleanedAt, null);
  await controller.refresh(fixtureProjectIds["project"]);
  await waitFor(() => pruned.length === 2, "Failed retention cleanup was not retried.");
  await waitFor(async () => {
    const persisted = await readProjectState<{ records: Array<{ gitHistoryCleanedAt?: number | null }> }>(root, "project");
    return persisted.records[0]?.gitHistoryCleanedAt === now;
  }, "Retried retention cleanup was not persisted.");
  stored = await readProjectState<{ records: Array<{ gitHistoryCleanedAt?: number | null }> }>(root, "project");
  assert.equal(stored.records[0]?.gitHistoryCleanedAt, now);
  await controller.dispose();
  await temporary.dispose();
});

test("resolved Git history expires after 24 hours independently of thread settlement", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-resolved-git-retention-");
  const resolvedAt = Date.parse("2026-09-01T00:00:00.000Z");
  let now = resolvedAt + 24 * 60 * 60 * 1_000;
  let cleaned = false;
  const pruned: Array<Array<{ threadId: string }>> = [];
  const providerEntry: WorkbenchThreadSidebarEntry = {
    activityAt: resolvedAt,
    entryKind: "thread",
    gitArc: {
      checkpointCommit: "a".repeat(40),
      claimedPaths: [],
      intentDescription: "",
      intentName: "resolved work",
      phase: "resolved",
      proposals: [{
        proposalId: "accepted",
        status: "committed",
        summary: {
          committedSha: "b".repeat(40), description: "", mode: "commit", title: "accepted",
          totals: { files: 0, premise: { additions: 0, deletions: 0 }, tests: { additions: 0, deletions: 0 } },
        },
      }],
      updatedAt: new Date(resolvedAt).toISOString(),
    },
    provider: "codex", threadId: fixtureThreadIds.retained,
    lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Resolved work",
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    now: () => now,
    pruneExpiredGitState: async (_projectId, identities) => {
      pruned.push(identities);
      cleaned = true;
    },
    reconcileProject: async (projectId, _signal, acceptProviderSnapshot, acceptGitArcSnapshot) => {
      await acceptProviderSnapshot("codex", [providerEntry], { complete: true });
      if (cleaned) {
        // Pruning alone must leave the projection; only the next Git snapshot may change it.
        afterPrune = controller.peekProject(projectId);
        await acceptGitArcSnapshot({ arcs: [], plans: [] });
      }
      return [];
    },
    storageRoot: temporary.path,
  });
  let afterPrune: WorkbenchThreadSidebarSnapshot | null = null;
  await controller.readProject(fixtureProjectIds.project);
  await waitFor(async () => (await controller.getSnapshot(fixtureProjectIds.project)).freshness === "fresh", "Initial resolved state did not reconcile.");

  await controller.refresh(fixtureProjectIds.project);
  await waitFor(async () => (await controller.getSnapshot(fixtureProjectIds.project)).freshness === "fresh", "Boundary refresh did not finish.");
  assert.deepEqual(pruned, [], "the exact 24-hour boundary is retained");

  now += 1;
  await controller.refresh(fixtureProjectIds.project);
  await waitFor(() => pruned.length === 1, "Resolved Git state did not expire after 24 hours.");
  assert.deepEqual(pruned[0], [{ threadId: providerEntry.threadId }]);
  await waitFor(() => afterPrune !== null, "Reconciliation after pruning never reached the Git snapshot.");
  const retained = afterPrune!.entries.find(entry => entry.entryKind !== "draft");
  assert.equal(retained?.lifecycle.settled, false);
  assert.deepEqual(retained?.entryKind === "thread" ? retained.gitArc?.proposals : null, providerEntry.gitArc?.proposals);
  await controller.dispose();
  await temporary.dispose();
});

test("constructing and disposing does not enumerate projects or start migration", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-no-startup-migration-");
  const root = temporary.path;
  let catalogReads = 0;
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: () => { catalogReads += 1; throw new Error("catalog unavailable"); },
    reconcileProject: async () => [],
    storageRoot: root,
  });
  assert.equal(catalogReads, 0);
  await controller.dispose();
  assert.equal(catalogReads, 0);
  await temporary.dispose();
});

test("disposal fences late reconciliation without awaiting its provider request", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-dispose-reconcile-");
  const root = temporary.path;
  const publications: WorkbenchThreadSidebarSnapshot[] = [];
  let reconciliationStarted = false;
  let releaseReconciliation: () => void = () => {};
  const reconciliationGate = new Promise<void>((resolve) => { releaseReconciliation = resolve; });
  const lateEntry: WorkbenchThreadSidebarEntry = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["late"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Late",
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    onProject: snapshot => { publications.push(snapshot); },
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      reconciliationStarted = true;
      await reconciliationGate;
      await acceptProviderSnapshot("codex", [lateEntry], { complete: true });
      return [];
    },
    storageRoot: root,
  });
  await controller.readProject(fixtureProjectIds["project"]);
  await waitFor(() => reconciliationStarted, "Reconciliation did not start.");
  let disposed = false;
  await controller.dispose().then(() => { disposed = true; });
  assert.equal(disposed, true);
  publications.length = 0;
  releaseReconciliation();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(publications, []);
  await temporary.dispose();
});

test("background reconciliation survives UI disconnect and a warm reopen", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-warm-reopen-");
  const root = temporary.path;
  let reconciliationCount = 0;
  let staleAccept = null as ((harness: "codex", entries: WorkbenchThreadSidebarEntry[], options: { complete: boolean }) => void) | null;
  let releaseStale: () => void = () => {};
  const known = {
    activityAt: 1,
    entryKind: "thread" as const,
    provider: "codex" as const, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("known"),
    lifecycle: { kind: "completed" as const, reason: "providerInactive" as const, settled: true },
    metadata: { archived: false as const, pinned: false, snoozed: false },
    title: "Known",
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      reconciliationCount += 1;
      if (reconciliationCount === 1) {
        await acceptProviderSnapshot("codex", [known], { complete: true });
        return [];
      }
      staleAccept = acceptProviderSnapshot as typeof staleAccept;
      return await new Promise((resolve) => { releaseStale = () => resolve([]); });
    },
    storageRoot: root,
  });
  const stop = controller.subscribeProjects(() => {});
  await controller.readProject(fixtureProjectIds["project"]);
  await waitFor(() => reconciliationCount === 1, "Initial reconciliation did not start.");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal((await controller.getSnapshot(fixtureProjectIds["project"])).freshness, "fresh");

  await controller.refresh(fixtureProjectIds["project"]);
  assert.equal(reconciliationCount, 2);
  assert.equal((await controller.getSnapshot(fixtureProjectIds["project"])).freshness, "fresh");
  stop();
  const reopened = await controller.readProject(fixtureProjectIds["project"]);
  assert.equal(reopened.freshness, "fresh");
  assert.equal(reopened.entries.some((entry) => entry.entryKind !== "draft" && entry.threadId === "known"), true);
  assert.equal(reconciliationCount, 2);

  staleAccept?.("codex", [{ ...known, provider: "codex", threadId: fixtureThreadIds["stale"], title: "Stale" }], { complete: true });
  releaseStale();
  await waitFor(async () => (await controller.getSnapshot(fixtureProjectIds["project"])).entries.some((entry) => entry.entryKind !== "draft" && entry.threadId === "stale"), "Headless reconciliation did not publish after the UI reconnected.");
  await controller.dispose();
});

test("request telemetry reports bounded validation evidence without logging request values", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-telemetry-");
  const root = temporary.path;
  const logs: string[] = [];
  let now = 10;
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    log: entry => logs.push(plainLog(entry)),
    now: () => now++,
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", [], { complete: true });
      return [];
    },
    storageRoot: root,
  });
  const response = await controller.handleRequest("observer", { method: "not-a-real-method", secret: "never-log-me" });
  assert.equal("error" in response, true);
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? "", /state not-a-real-method invalid \(issueCode=invalid_union issuePath=method/u);
  assert.doesNotMatch(logs[0] ?? "", /request (?:started|completed)/u);
  assert.equal(logs.join("\n").includes("never-log-me"), false);
  await controller.dispose();
});

test("invalid title intent telemetry identifies strict-contract drift without logging field values", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-invalid-intent-");
  const root = temporary.path;
  const logs: string[] = [];
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    log: entry => logs.push(plainLog(entry)),
    reconcileProject: async () => [],
    storageRoot: root,
  });
  const response = await controller.handleRequest("observer", {
    correlationHandle: "secret-correlation-value",
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("secret-thread-id"),
    method: "workbench/thread-state/title/set",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("secret-project-id"),
    title: "secret title contents",
    turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("secret-turn-id"),
  });
  assert.equal("error" in response, true);
  const diagnostic = logs.find((message) => message.includes(" invalid (")) ?? "";
  assert.match(diagnostic, /issueCode=unrecognized_keys issuePath=root/u);
  assert.match(diagnostic, /issueMessage=Unrecognized key/u);
  assert.match(diagnostic, /keys=correlationHandle,method,projectId,threadId,title,turnId/u);
  assert.match(diagnostic, /fields=projectId=string\(17\),threadId=string\(16\),title=string\(21\),turnId=string\(14\)/u);
  for (const secret of ["secret-correlation-value", "secret-thread-id", "secret-project-id", "secret title contents", "secret-turn-id"]) {
    assert.equal(logs.join("\n").includes(secret), false);
  }
  await controller.dispose();
});

test("accepted intent survives provider discovery lag and remains visible after its lifecycle advances", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-accepted-");
  const root = temporary.path;
  const published: WorkbenchThreadSidebarEntry[] = [];
  const publishedSnapshots: WorkbenchThreadSidebarSnapshot[] = [];
  let now = 42;
  let providerEntries: WorkbenchThreadSidebarEntry[] = [];
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    now: () => now,
    onProject: snapshot => {
      publishedSnapshots.push(snapshot);
      if (!("entries" in snapshot)) return;
      const entry = snapshot.entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "provider");
      if (entry) published.push(entry);
    },
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", providerEntries, { complete: true });
      return [];
    },
    storageRoot: root,
    threadProvider: () => "codex",
  });
  await controller.readProject(fixtureProjectIds["project"]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  publishedSnapshots.length = 0;
  await controller.acceptAdmission(fixtureProjectIds.project, fixtureThreadIds.provider,
    { kind: "started", turnId: fixtureTurnIds.turn }, "First user message");
  const entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "provider");
  assert.ok(entry && entry.entryKind !== "draft");
  assert.equal(entry?.title, "First user message");
  assert.equal(entry.lifecycle.kind, "working");
  assert.deepEqual(entry.entryKind === "thread" ? entry.metadata : null, { archived: false, pinned: false, snoozed: false });
  assert.equal(entry?.activityAt, 42);
  assert.equal(entry.entryKind === "thread" ? entry.orderAt : null, 42);
  assert.equal(published.at(-1)?.title, "First user message");
  assert.equal(publishedSnapshots.length, 1);
  assert.equal("entries" in publishedSnapshots[0]!, true);
  if ("entries" in publishedSnapshots[0]!) {
    assert.equal(publishedSnapshots[0].entries.some((candidate) => candidate.entryKind === "draft"), false);
    assert.equal(publishedSnapshots[0].entries.some((candidate) => candidate.entryKind === "thread" && candidate.threadId === "provider"), true);
  }
  publishedSnapshots.length = 0;
  const readProvider = async () => (await controller.getSnapshot(fixtureProjectIds["project"])).entries
    .find((candidate) => candidate.entryKind === "thread" && candidate.threadId === "provider");
  now = 50;
  await controller.observeItemActivity(fixtureProjectIds.project, fixtureThreadIds.provider, 48);
  let observed = await readProvider();
  assert.equal(observed?.activityAt, 48, "an admitted item moves activity to its observed time");
  assert.equal(observed?.entryKind === "thread" ? observed.orderAt : null, 42);
  now = 60;
  await controller.observeTurnStarted(fixtureThreadIds["provider"], 55);
  observed = await readProvider();
  assert.equal(observed?.activityAt, 48, "a turn start orders the thread without being activity");
  assert.equal(observed?.entryKind === "thread" ? observed.orderAt : null, 55);
  const turnStartUpdate = publishedSnapshots.at(-1)?.entries.find(candidate => candidate.entryKind === "thread"
    && candidate.threadId === "provider");
  assert.equal(turnStartUpdate?.entryKind === "thread" ? turnStartUpdate.orderAt : null, 55);
  await controller.observeItemActivity(fixtureProjectIds.project, fixtureThreadIds.provider, 45);
  assert.equal((await readProvider())?.activityAt, 48, "an older admission never moves activity backwards");
  now = 70;
  await controller.observeItemActivity(fixtureProjectIds.project, fixtureThreadIds.provider, 70);
  const stored = await readProjectState<{ drafts: unknown[]; records: Array<{ activityAt: number; threadId: string; orderAt?: number }> }>(root, "project");
  assert.deepEqual(stored.drafts, []);
  const storedProvider = stored.records.find((candidate) => candidate.threadId === "provider");
  assert.equal(storedProvider?.orderAt, 55);
  assert.equal(storedProvider?.activityAt, 70, "item activity is durable, not only published");
  providerEntries = [{
    activityAt: 999,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["provider"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
    metadata: { archived: false, pinned: false, snoozed: false },
    orderAt: 999,
    title: "New thread",
  }];
  await controller.refresh(fixtureProjectIds["project"]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const laggingEntry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "provider");
  assert.equal(laggingEntry?.activityAt, 70);
  assert.equal(laggingEntry?.title, "First user message");
  assert.equal(laggingEntry?.entryKind === "thread" ? laggingEntry.orderAt : null, 55);
  providerEntries = [];
  now = 90;
  const completedLifecycle = await controller.observeLifecycle(fixtureThreadIds["provider"], { kind: "turnCompleted", status: "completed", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") });
  assert.deepEqual(completedLifecycle, { kind: "needsAttention", reason: "noActiveTurn", settled: false });
  assert.equal((await readProvider())?.activityAt, 70, "lifecycle transitions never move activity");
  await controller.refresh(fixtureProjectIds["project"]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const retained = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "provider");
  assert.ok(retained && retained.entryKind !== "draft");
  assert.deepEqual(retained.lifecycle, completedLifecycle);
  await controller.dispose();
});

test("a reconciliation snapshot cannot replace a lifecycle transition made while it was in flight", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-reconcile-fence-");
  const inactive: WorkbenchThreadSidebarEntry[] = [{
    activityAt: 1, entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["provider"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
    metadata: { archived: false, pinned: false, snoozed: false }, orderAt: 1, title: "New thread",
  }];
  let hold: { taken: () => void; released: Promise<void> } | null = null;
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    now: () => 42,
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      const snapshot = inactive;
      if (hold) {
        hold.taken();
        await hold.released;
      }
      await acceptProviderSnapshot("codex", snapshot, { complete: true });
      return [];
    },
    storageRoot: temporary.path,
  });
  const lifecycle = async () => {
    const entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries
      .find(candidate => candidate.entryKind !== "draft" && candidate.threadId === "provider");
    return entry && entry.entryKind !== "draft" ? entry.lifecycle : undefined;
  };
  const reconcileHeld = async (during: () => Promise<unknown>) => {
    const taken = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    hold = { taken: taken.resolve, released: released.promise };
    await controller.refresh(fixtureProjectIds["project"]);
    await taken.promise;
    await during();
    hold = null;
    released.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  await controller.readProject(fixtureProjectIds["project"]);
  await new Promise(resolve => setTimeout(resolve, 0));
  await controller.acceptAdmission(fixtureProjectIds["project"], fixtureThreadIds["provider"],
    { kind: "started", turnId: fixtureTurnIds["old-turn"] });
  await controller.observeLifecycle(fixtureThreadIds["provider"], { kind: "turnCompleted", status: "completed", turnId: fixtureTurnIds["old-turn"] });

  await reconcileHeld(() => controller.acceptAdmission(
    fixtureProjectIds["project"], fixtureThreadIds["provider"],
    { kind: "started", turnId: fixtureTurnIds["next-turn"] }));
  assert.deepEqual(await lifecycle(), {
    agent: { agentStatus: "working", turnId: "next-turn" }, kind: "working", reason: "acceptedIntent", settled: false,
  }, "the turn accepted mid-reconciliation must stay working");
  await controller.dispose();
});

test("accepted intent replaces only a neutral headless provider title with the first message", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-accepted-title-");
  const root = temporary.path;
  const published: WorkbenchThreadSidebarEntry[] = [];
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    onProject: snapshot => {
      if (!("entries" in snapshot)) return;
      published.push(...snapshot.entries.filter((entry) => entry.entryKind !== "draft"));
    },
    reconcileProject: async () => [],
    storageRoot: root,
  });
  const providerEntry = (threadId: string, title: string): Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }> => ({
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title,
  });

  await controller.readProject(fixtureProjectIds["project"]);
  await controller.ensureProviderEntry(fixtureProjectIds["project"], providerEntry("neutral", "New thread"));
  await controller.acceptAdmission(fixtureProjectIds.project, fixtureThreadIds.neutral,
    { kind: "started", turnId: fixtureTurnIds["neutral-turn"] }, "First user message");
  await controller.ensureProviderEntry(fixtureProjectIds["project"], providerEntry("named", "Meaningful provider title"));
  await controller.acceptAdmission(fixtureProjectIds.project, fixtureThreadIds.named,
    { kind: "started", turnId: fixtureTurnIds["named-turn"] }, "Different user message");

  const snapshot = await controller.getSnapshot(fixtureProjectIds["project"]);
  assert.equal(snapshot.entries.find((entry) => entry.entryKind === "thread" && entry.threadId === "neutral")?.title, "First user message");
  assert.equal(snapshot.entries.find((entry) => entry.entryKind === "thread" && entry.threadId === "named")?.title, "Meaningful provider title");
  await controller.observeDisplayLabel(fixtureThreadIds["neutral"], "New thread", fixtureProjectIds["project"]);
  const retained = await controller.getCanonicalThreadEntry(fixtureProjectIds["project"], fixtureThreadIds["neutral"]);
  assert.equal(retained?.title, "First user message");
  assert.deepEqual(retained?.entryKind === "thread" ? retained.titleHistory : null, []);
  assert.equal(published.filter((entry) => entry.entryKind !== "draft" && entry.threadId === "neutral").at(-1)?.title, "First user message");
  const stored = await readProjectState<{ records: Array<{ threadId: string; title: string }> }>(root, "project");
  assert.equal(stored.records.find((entry) => entry.threadId === "neutral")?.title, "First user message");
  assert.equal(stored.records.find((entry) => entry.threadId === "named")?.title, "Meaningful provider title");
  await controller.dispose();
});

test("a provider switch keeps one row that follows the running provider, which the old provider cannot take back or unobserve", async () => {
  let running: "codex" | "opencode" = "codex";
  type AcceptSnapshot = Parameters<WorkbenchThreadStateControllerOptions["reconcileProject"]>[2];
  let accept: AcceptSnapshot | null = null;
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => { accept = acceptProviderSnapshot; return []; },
    storageRoot: "provider-switch",
    threadStateStore: new MemoryThreadStatePersistence(),
    threadProvider: () => running,
  });
  const row = (provider: "codex" | "opencode"): Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }> => ({
    activityAt: 1, entryKind: "thread", provider, threadId: fixtureThreadIds.thread, title: "Switching",
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
  });
  const rows = async () => (await controller.getSnapshot(fixtureProjectIds.project)).entries
    .flatMap(entry => entry.entryKind !== "draft" && entry.threadId === fixtureThreadIds.thread ? [entry] : []);
  const stored = async () => {
    const entry = await controller.getCanonicalThreadEntry(fixtureProjectIds.project, fixtureThreadIds.thread);
    return [(await rows()).length, entry?.entryKind === "draft" ? null : entry?.provider, entry?.entryKind === "draft" ? null : entry?.providerObserved];
  };
  try {
    await controller.readProject(fixtureProjectIds.project);
    await new Promise(resolve => setTimeout(resolve, 0));
    const acceptSnapshot = accept as AcceptSnapshot | null;
    assert.ok(acceptSnapshot);
    await controller.ensureProviderEntry(fixtureProjectIds.project, row("codex"));
    running = "opencode";
    await controller.refreshThreadProvider(fixtureThreadIds.thread);
    assert.deepEqual((await rows()).map(entry => entry.provider), ["opencode"]);

    await acceptSnapshot("codex", [row("codex")], { complete: true });
    await acceptSnapshot("codex", [], { complete: true });
    assert.deepEqual(await stored(), [1, "opencode", true]);
    await acceptSnapshot("opencode", [row("opencode")], { complete: true });
    assert.deepEqual(await stored(), [1, "opencode", true]);
  } finally {
    await controller.dispose();
  }
});

test("provider admission keeps a first-message display fallback separate from explicit titles", async () => {
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => [],
    storageRoot: "launch-display-fallback",
    threadStateStore: new MemoryThreadStatePersistence(),
    threadProvider: () => "codex",
  });
  try {
    await controller.acceptAdmission(fixtureProjectIds.project, fixtureThreadIds.thread,
      { kind: "started", turnId: fixtureTurnIds.turn }, "First user message");
    let entry = await controller.getCanonicalThreadEntry(fixtureProjectIds.project, fixtureThreadIds.thread);
    assert.equal(entry?.title, "First user message");
    assert.deepEqual(entry?.entryKind === "thread" ? entry.titleHistory : null, []);

    await controller.acceptAdmission(fixtureProjectIds.project, fixtureThreadIds.thread,
      { kind: "started", turnId: fixtureTurnIds.turn }, "Later message");
    entry = await controller.getCanonicalThreadEntry(fixtureProjectIds.project, fixtureThreadIds.thread);
    assert.equal(entry?.title, "First user message");

    await controller.setTitle(fixtureProjectIds.project, fixtureThreadIds.thread, "Explicit title");
    await controller.acceptAdmission(fixtureProjectIds.project, fixtureThreadIds.thread,
      { kind: "started", turnId: fixtureTurnIds.turn }, "Even later message");
    entry = await controller.getCanonicalThreadEntry(fixtureProjectIds.project, fixtureThreadIds.thread);
    assert.equal(entry?.title, "Explicit title");
    assert.equal(entry?.entryKind === "thread" ? entry.titleHistory?.[0]?.title : null, "Explicit title");

    await controller.ensureProviderEntry(fixtureProjectIds.project, {
      activityAt: 1,
      entryKind: "thread",
      provider: "codex", threadId: fixtureThreadIds.child,
      lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
      metadata: { archived: false, pinned: false, snoozed: false },
      title: "Provider name",
    });
    await controller.acceptAdmission(fixtureProjectIds.project, fixtureThreadIds.child,
      { kind: "started", turnId: fixtureTurnIds.turn }, "First child message");
    entry = await controller.getCanonicalThreadEntry(fixtureProjectIds.project, fixtureThreadIds.child);
    assert.equal(entry?.title, "Provider name");
    assert.deepEqual(entry?.entryKind === "thread" ? entry.titleHistory : null, []);
  } finally {
    await controller.dispose();
  }
});

test("successful user input keeps questionnaire turn order", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-user-input-wake-");
  const root = temporary.path;
  let discovered = false;
  let now = 30;
  const accepted: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 10,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["accepted"],
    lifecycle: { agent: { agentStatus: "working", turnId: fixtureTurnIds["old-turn"] }, kind: "working", reason: "acceptedIntent", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    orderAt: 10,
    title: "Accepted",
  };
  const pending: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 20,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["pending"],
    lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: "request", settled: false, turnId: fixtureTurnIds["pending-turn"] },
    metadata: { archived: false, pinned: false, snoozed: false },
    orderAt: 20,
    title: "Pending",
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    now: () => now,
    onProject: snapshot => {
      if ("entries" in snapshot && snapshot.entries.length === 2) discovered = true;
    },
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", [accepted, pending], { complete: true });
      return [];
    },
    storageRoot: root,
  });
  await controller.readProject(fixtureProjectIds["project"]);
  await waitFor(() => discovered, "Threads were not discovered.");

  await controller.acceptAdmission(fixtureProjectIds.project, fixtureThreadIds.accepted,
    { kind: "started", turnId: fixtureTurnIds["new-turn"] }, "Accepted");
  let entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind === "thread" && candidate.threadId === "accepted");
  assert.equal(entry?.entryKind === "thread" ? entry.orderAt : null, 30);

  now = 40;
  await controller.observeLifecycle(fixtureThreadIds["pending"], { kind: "inputResolved", requestKey: "request" });
  entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind === "thread" && candidate.threadId === "pending");
  assert.equal(entry?.entryKind === "thread" ? entry.lifecycle.kind : null, "working");
  assert.equal(entry?.activityAt, 20, "resolving input is a lifecycle transition, not a thread item");
  assert.equal(entry?.entryKind === "thread" ? entry.orderAt : null, 20);

  await controller.dispose();
  await temporary.dispose();
});

test("replayed questionnaire lifecycle does not invent fresh thread activity", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-questionnaire-replay-");
  const root = temporary.path;
  const publications: WorkbenchThreadSidebarSnapshot[] = [];
  let now = 20;
  const providerEntry: WorkbenchThreadSidebarEntry = {
    activityAt: 10,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["questionnaire"],
    lifecycle: { agent: { agentStatus: "working", turnId: fixtureTurnIds["turn"] }, kind: "working", reason: "acceptedIntent", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Questionnaire",
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    now: () => now,
    onProject: snapshot => { publications.push(snapshot); },
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", [providerEntry], { complete: true });
      return [];
    },
    storageRoot: root,
  });
  await controller.readProject(fixtureProjectIds["project"]);
  await waitFor(() => publications.some((snapshot) => "entries" in snapshot && snapshot.entries.some((entry) => entry.entryKind !== "draft" && entry.threadId === "questionnaire")), "Questionnaire thread was not discovered.");
  publications.length = 0;

  await controller.observeLifecycle(fixtureThreadIds["questionnaire"], { kind: "pendingInput", questionnaire: null, requestKey: "request", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") });
  let observed = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((entry) => entry.entryKind !== "draft" && entry.threadId === "questionnaire");
  assert.equal(observed?.activityAt, 10, "the questionnaire item, not its lifecycle, records activity");
  assert.equal(publications.length, 1);

  now = 30;
  await controller.observeLifecycle(fixtureThreadIds["questionnaire"], { kind: "pendingInput", questionnaire: null, requestKey: "request", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") });
  observed = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((entry) => entry.entryKind !== "draft" && entry.threadId === "questionnaire");
  assert.equal(observed?.activityAt, 10);
  assert.equal(publications.length, 1);

  await controller.dispose();
  await temporary.dispose();
});

test("provider reconciliation cannot release a questionnaire its turn still owns", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-inactive-questionnaire-");
  const root = temporary.path;
  const working = (threadId: string): Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> => ({
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    lifecycle: { agent: { agentStatus: "working", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(`${threadId}-turn`) }, kind: "working", reason: "acceptedIntent", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: threadId,
  });
  const child: Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }> = {
    activityAt: 1,
    createdAt: 1,
    cwd: root,
    directSubagentIndex: 0,
    entryKind: "subagent",
    provider: "codex", threadId: fixtureThreadIds["child"],
    lifecycle: { agent: { agentStatus: "working", turnId: fixtureTurnIds["child-turn"] }, kind: "working", reason: "acceptedIntent", settled: false },
    name: "Child",
    parentThreadId: fixtureThreadIds["parent"],
    forwarded: false,
    profileId: "default",
    profileName: "Default",
    projectId: fixtureProjectIds["project"],
    title: "Child",
    updatedAt: 1,
  };
  let providerEntries: WorkbenchThreadSidebarEntry[] = [working("top"), child];
  let publishedEntries: WorkbenchThreadSidebarEntry[] = [];
  let freshRevision = -1;
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    onProject: snapshot => {
      if ("entries" in snapshot) publishedEntries = snapshot.entries;
      if (!("updateKind" in snapshot) && snapshot.freshness === "fresh") freshRevision = snapshot.revision;
    },
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", providerEntries, { complete: true });
      return [];
    },
    storageRoot: root,
  });
  await controller.readProject(fixtureProjectIds["project"]);
  await waitFor(() => publishedEntries.length === 2, "Provider threads were not discovered.");
  await controller.observeLifecycle(fixtureThreadIds["top"], { kind: "pendingInput", questionnaire: null, requestKey: "top-request", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("top-turn") });
  await controller.observeLifecycle(fixtureThreadIds["child"], { kind: "pendingInput", questionnaire: null, requestKey: "child-request", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("child-turn") });

  // A provider list can call the waiting turn idle; only that turn's events (or the cold-start sweep) end the wait.
  providerEntries = [
    withWorkbenchThreadLifecycle(working("top"), { kind: "completed", reason: "providerInactive", settled: true }),
    { ...child, lifecycle: { kind: "completed", reason: "providerInactive", settled: false } },
  ];
  const beforeRefresh = freshRevision;
  await controller.refresh(fixtureProjectIds["project"]);
  await waitFor(() => freshRevision > beforeRefresh, "Inactive provider reconciliation did not finish.");
  assert.deepEqual(publishedEntries.map((entry) => entry.entryKind === "draft" ? null : entry.lifecycle.reason), ["pendingInput", "pendingInput"]);

  await controller.dispose();
  await temporary.dispose();
});

function lifecycleFixture(storageRoot: string, notices: Array<{ threadId: string; text: string }> = []) {
  const project = fixtureProjectIds["project"];
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => [],
    storageRoot,
    threadStateStore: new MemoryThreadStatePersistence(),
    publishAgentContext: async (threadId, text) => { notices.push({ threadId, text }); },
  });
  const working = (turnId?: string) => ({
    agent: { agentStatus: "working" as const, ...(turnId ? { turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(turnId) } : {}) },
    kind: "working" as const, reason: "acceptedIntent" as const, settled: false as const,
  });
  const top = (lifecycle: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }>["lifecycle"]): Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> => ({
    activityAt: 1, entryKind: "thread", provider: "codex", threadId: fixtureThreadIds["top"],
    lifecycle, metadata: { archived: false, pinned: false, snoozed: false }, title: "Top",
  });
  const child = (lifecycle: Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }>["lifecycle"], forwarded = false): Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }> => ({
    activityAt: 1, createdAt: 1, cwd: "C:/repo", directSubagentIndex: 0, entryKind: "subagent",
    provider: "codex", threadId: fixtureThreadIds["child"], lifecycle, name: "Child",
    parentThreadId: fixtureThreadIds["parent"], forwarded, profileId: "default", profileName: "Default",
    projectId: project, title: "Child", updatedAt: 1,
  });
  const read = async (threadId: string) => {
    const entry = await controller.getCanonicalThreadEntry(project, fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId));
    return entry && entry.entryKind !== "draft" ? entry : null;
  };
  return { child, controller, project, read, top, working };
}

test("provider rows cannot end or revive a lifecycle whose turn Workbench knows", async () => {
  const { child, controller, project, read, top, working } = lifecycleFixture("known-turn-lifecycle");
  try {
    await controller.ensureProviderEntry(project, top(working("top-turn")));
    await controller.ensureProviderEntry(project, child(working("child-turn")));
    // A provider list can report a live turn as idle, or omit it; only that turn's own events end it.
    await controller.ensureProviderEntry(project, top({ kind: "completed", reason: "providerInactive", settled: true }));
    await controller.ensureProviderEntry(project, child({ kind: "completed", reason: "providerInactive", settled: false }));
    assert.deepEqual((await read("top"))?.lifecycle, working("top-turn"));
    assert.deepEqual((await read("child"))?.lifecycle, working("child-turn"));

    await controller.applyLifecycle(project, fixtureThreadIds["top"], {
      kind: "turnCompleted", status: "completed", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("top-turn"),
    });
    await controller.applyLifecycle(project, fixtureThreadIds["child"], {
      kind: "agentStatus", status: "blocked", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("child-turn"),
    });
    const ended = [(await read("top"))?.lifecycle, (await read("child"))?.lifecycle];
    await controller.ensureProviderEntry(project, top(working("other-turn")));
    await controller.ensureProviderEntry(project, child(working("other-turn")));
    assert.deepEqual([(await read("top"))?.lifecycle, (await read("child"))?.lifecycle], ended);
  } finally {
    await controller.dispose();
  }
});

test("a subagent's status waits for turn end, so a settle cannot race its wind-down", async () => {
  const { child, controller, project, read, working } = lifecycleFixture("subagent-deferred-status");
  const turnEnd = { kind: "turnCompleted" as const, status: "completed" as const, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("child-turn") };
  const settle = async () => (await controller.handleRequest("subagent-controller", {
    threadId: fixtureThreadIds["child"], method: "workbench/thread-state/settle", projectId: project,
  })).result;
  try {
    await controller.ensureProviderEntry(project, child(working("child-turn")));
    await controller.setAgentStatus(project, fixtureThreadIds["child"], "completed");
    assert.equal((await read("child"))?.lifecycle.kind, "working");
    assert.equal((await settle() as { accepted: boolean }).accepted, false, "a child still in its turn is not settleable");

    await controller.applyLifecycle(project, fixtureThreadIds["child"], turnEnd);
    assert.equal((await read("child"))?.lifecycle.kind, "completed");
    assert.equal((await settle() as { accepted: boolean }).accepted, true);
    await controller.applyLifecycle(project, fixtureThreadIds["child"], turnEnd);
    assert.equal((await read("child"))?.lifecycle.settled, true, "a repeated turn end leaves the settle alone");
  } finally {
    await controller.dispose();
  }
  const blocked = lifecycleFixture("subagent-deferred-blocked");
  try {
    await blocked.controller.ensureProviderEntry(blocked.project, blocked.child(blocked.working("child-turn")));
    await blocked.controller.setAgentStatus(blocked.project, fixtureThreadIds["child"], "blocked");
    await blocked.controller.applyLifecycle(blocked.project, fixtureThreadIds["child"], turnEnd);
    const lifecycle = (await blocked.read("child"))?.lifecycle;
    assert.equal(lifecycle?.kind === "needsAttention" ? lifecycle.reason : null, "agentBlocked", "turn end must not turn a blocked child into completed");
  } finally {
    await blocked.controller.dispose();
  }
});

test("a forwarded child's turns end like a sidebar thread's: unmarked ends need attention and new input after completing says it works again", async () => {
  const turn = (id: string) => fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(id);
  for (const forwarded of [true, false]) {
    const notices: Array<{ threadId: string; text: string }> = [];
    const { child, controller, project, read, working } = lifecycleFixture(`forwarded-turn-end-${forwarded}`, notices);
    try {
      await controller.ensureProviderEntry(project, child(working("first"), forwarded));
      await controller.applyLifecycle(project, fixtureThreadIds["child"], { kind: "turnCompleted", status: "completed", turnId: turn("first") });
      const unmarked = (await read("child"))?.lifecycle;
      assert.deepEqual(unmarked, forwarded
        ? { kind: "needsAttention", reason: "noActiveTurn", settled: false }
        : { agent: { agentStatus: "completed", turnId: turn("first") }, kind: "completed", reason: "agentCompleted", settled: false },
      forwarded ? "an unmarked end leaves a forwarded child for the unfinished-turn nudge" : "a managed child's unmarked end completes");

      await controller.applyLifecycle(project, fixtureThreadIds["child"], { kind: "acceptedIntent", turnId: turn("second") });
      await controller.setAgentStatus(project, fixtureThreadIds["child"], "completed");
      await controller.applyLifecycle(project, fixtureThreadIds["child"], { kind: "turnCompleted", status: "completed", turnId: turn("second") });
      assert.equal((await read("child"))?.lifecycle.kind, "completed");
      const before = notices.length;
      await controller.applyLifecycle(project, fixtureThreadIds["child"], { kind: "acceptedIntent", turnId: turn("third") });
      assert.equal(notices.slice(before).filter(notice => notice.text.includes("thread-status")).length, forwarded ? 1 : 0,
        forwarded ? "new input after completing tells a forwarded child it works again" : "a managed child is never told");
    } finally {
      await controller.dispose();
    }
  }
});

test("promotion turns an unsettled subagent into a top-level thread that keeps its turn, and refuses settled ones", async () => {
  const { child, controller, project, read, working } = lifecycleFixture("subagent-promotion");
  const identity = { harness: "codex" as const, threadId: fixtureThreadIds["child"] };
  try {
    await controller.ensureProviderEntry(project, { ...child(working("child-turn")), forwarded: true });
    assert.deepEqual(await controller.promoteSubagent(project, identity.threadId), { accepted: true });
    const promoted = await read("child");
    assert.equal(promoted?.entryKind, "thread");
    assert.deepEqual(promoted?.lifecycle, working("child-turn"));
    assert.deepEqual(promoted?.entryKind === "thread" ? promoted.metadata : null, { archived: false, pinned: false, snoozed: false });
    assert.equal(promoted?.entryKind === "thread" ? promoted.promotedFrom : null, fixtureThreadIds["parent"]);
    assert.deepEqual(await controller.promoteSubagent(project, identity.threadId), { accepted: false }, "promotion is one way");
  } finally {
    await controller.dispose();
  }
  const settled = lifecycleFixture("settled-subagent-promotion");
  try {
    await settled.controller.ensureProviderEntry(settled.project, settled.child({ kind: "completed", reason: "userCompleted", settled: true }));
    assert.deepEqual(await settled.controller.promoteSubagent(settled.project, identity.threadId), { accepted: false });
    assert.equal((await settled.read("child"))?.entryKind, "subagent");
  } finally {
    await settled.controller.dispose();
  }
});

test("provider rows still end a working lifecycle whose turn Workbench cannot identify", async () => {
  const { child, controller, project, read, top, working } = lifecycleFixture("unknown-turn-lifecycle");
  try {
    await controller.ensureProviderEntry(project, top(working()));
    await controller.ensureProviderEntry(project, child(working()));
    await controller.ensureProviderEntry(project, top({ kind: "completed", reason: "providerInactive", settled: true }));
    await controller.ensureProviderEntry(project, child({ kind: "completed", reason: "providerInactive", settled: false }));
    assert.deepEqual((await read("top"))?.lifecycle, { kind: "needsAttention", reason: "noActiveTurn", settled: false });
    assert.deepEqual((await read("child"))?.lifecycle, { kind: "completed", reason: "providerInactive", settled: false });
  } finally {
    await controller.dispose();
  }
});

test("a steered admission keeps the live turn's questionnaire while a started turn replaces it", async () => {
  const { controller, project, read, top, working } = lifecycleFixture("steered-admission");
  const turnId = fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("question-turn");
  const questionnaire = {
    itemId: "question-item", requestKey: "workbench-mcp:question", turnId,
    request: {
      id: "workbench-mcp:question", title: "Continue?", summary: "", submitLabel: "Send",
      questions: [{ id: "choice", header: "", question: "Continue?", options: [], allowOther: true, isSecret: false }],
    },
  };
  try {
    await controller.ensureProviderEntry(project, top(working("question-turn")));
    await controller.applyLifecycle(project, fixtureThreadIds["top"], {
      kind: "pendingInput", requestKey: questionnaire.requestKey, turnId,
    }, undefined, { kind: "set", questionnaire });
    const waiting = await read("top");
    assert.equal(waiting?.lifecycle.kind === "needsAttention" ? waiting.lifecycle.reason : null, "pendingInput");

    await controller.acceptAdmission(project, fixtureThreadIds["top"], { kind: "steered", turnId });
    const steered = await read("top");
    assert.deepEqual(steered?.lifecycle, waiting?.lifecycle);
    assert.deepEqual(steered?.pendingQuestionnaire, questionnaire);

    await controller.acceptAdmission(project, fixtureThreadIds["top"], { kind: "started", turnId });
    const accepted = await read("top");
    assert.deepEqual(accepted?.lifecycle, waiting?.lifecycle,
      "late admission of the question's own turn must not dismiss it");
    assert.deepEqual(accepted?.pendingQuestionnaire, questionnaire);

    await controller.acceptAdmission(project, fixtureThreadIds["top"], {
      kind: "started", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("next-turn"),
    });
    const started = await read("top");
    assert.deepEqual(started?.lifecycle, working("next-turn"));
    assert.equal(started?.pendingQuestionnaire ?? null, null);
  } finally {
    await controller.dispose();
  }
});

test("items streaming into a live turn revive a lifecycle only a turn end left behind", async () => {
  const { controller, project, read, top, working } = lifecycleFixture("live-item-heal");
  try {
    await controller.ensureProviderEntry(project, top(working("top-turn")));
    await controller.applyLifecycle(project, fixtureThreadIds["top"], {
      kind: "turnCompleted", status: "completed", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("top-turn"),
    });
    await controller.observeItemActivity(project, fixtureThreadIds["top"], 5, []);
    assert.deepEqual((await read("top"))?.lifecycle, { kind: "needsAttention", reason: "noActiveTurn", settled: false },
      "activity outside a live turn is not evidence of work");
    await controller.observeItemActivity(project, fixtureThreadIds["top"], 6, [fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("live-turn")]);
    assert.deepEqual((await read("top"))?.lifecycle, working("live-turn"));
  } finally {
    await controller.dispose();
  }
});

test("proper questionnaires and late-response history survive controller restarts", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-questionnaire-");
  const root = temporary.path;
  const persistence = testPersistence(root);
  const providerEntry: WorkbenchThreadSidebarEntry = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["thread"],
    lifecycle: { agent: { agentStatus: "working", turnId: fixtureTurnIds["turn"] }, kind: "working", reason: "acceptedIntent", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Thread",
  };
  const createController = () => new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", [providerEntry], { complete: true });
      return [];
    },
    storageRoot: root,
  });
  const questionnaire = {
    itemId: "item",
    request: {
      id: "request",
      questions: [{ allowOther: false, header: "Route", id: "route", isSecret: false, options: [{ description: "Continue", label: "Approve" }], question: "Continue?" }],
      submitLabel: "Send",
      summary: "Choose",
      title: "Questionnaire",
    },
    requestKey: "request-key",
    turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"),
  };

  const first = createController();
  await first.readProject(fixtureProjectIds["project"]);
  await waitFor(async () => (await first.getSnapshot(fixtureProjectIds["project"])).entries.length > 0, "Provider thread was not discovered.");
  const writeChanges = persistence.writeChanges.bind(persistence);
  let writes = 0;
  persistence.writeChanges = async (projectId, changes) => {
    writes += 1;
    await writeChanges(projectId, changes);
  };
  await first.observeLifecycle(fixtureThreadIds["thread"], { kind: "pendingInput", questionnaire, requestKey: questionnaire.requestKey, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(questionnaire.turnId) });
  assert.equal(writes, 1);
  const pending = (await first.getSnapshot(fixtureProjectIds["project"])).entries[0];
  assert.equal(pending?.entryKind === "thread"
    ? pending.pendingQuestionnaire?.requestKey
    : null, "request-key");
  await first.dispose();

  const second = createController();
  await second.readProject(fixtureProjectIds["project"]);
  await waitFor(async () => {
    const entry = (await second.getSnapshot(fixtureProjectIds["project"])).entries.find(
      (candidate): candidate is Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> => candidate.entryKind === "thread",
    );
    return entry?.pendingQuestionnaire?.requestKey === "request-key";
  }, "Persisted questionnaire was not restored after controller restart.");
  const restored = (await second.getSnapshot(fixtureProjectIds["project"])).entries.find((entry) => entry.entryKind === "thread");
  assert.equal(restored?.entryKind === "thread" ? restored.pendingQuestionnaire?.requestKey : null, "request-key");
  assert.deepEqual(second.listPendingQuestionnaires("codex"), [{
    harness: "codex",
    ...questionnaire,
    threadId: fixtureThreadIds["thread"],
  }]);
  assert.deepEqual(second.listPendingQuestionnaires("opencode"), []);
  const rejectedDismissal = await second.handleRequest("second", {
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"),
    method: "workbench/thread-state/stop",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    requestKey: "different-request",
  });
  assert.equal("result" in rejectedDismissal && (rejectedDismissal.result as { accepted?: boolean }).accepted, false);
  const dismissal = await second.handleRequest("second", {
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"),
    method: "workbench/thread-state/stop",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    requestKey: "request-key",
  });
  assert.equal("result" in dismissal && (dismissal.result as { accepted?: boolean }).accepted, true);
  const dismissed = (await second.getSnapshot(fixtureProjectIds["project"])).entries.find((entry) => entry.entryKind === "thread");
  assert.equal(dismissed?.entryKind === "thread" ? dismissed.pendingQuestionnaire ?? null : null, null);
  await second.dispose();

  const third = createController();
  await third.readProject(fixtureProjectIds["project"]);
  await waitFor(async () => (await third.getSnapshot(fixtureProjectIds["project"])).entries.some((entry) => entry.entryKind === "thread"), "Dismissed questionnaire thread was not restored.");
  const reloadedDismissal = (await third.getSnapshot(fixtureProjectIds["project"])).entries.find((entry) => entry.entryKind === "thread");
  assert.equal(reloadedDismissal?.entryKind === "thread" ? reloadedDismissal.pendingQuestionnaire ?? null : null, null);
  const repeatedDismissal = await third.handleRequest("third", {
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"),
    method: "workbench/thread-state/stop",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    requestKey: "request-key",
  });
  assert.equal("result" in repeatedDismissal && (repeatedDismissal.result as { accepted?: boolean }).accepted, true);

  const unplacedQuestionnaire = { ...questionnaire, turnId: null };
  await third.observeLifecycle(fixtureThreadIds["thread"], {
    kind: "pendingInput",
    questionnaire: unplacedQuestionnaire,
    requestKey: unplacedQuestionnaire.requestKey,
    turnId: null,
  });
  const response = { answers: { route: { answers: ["Approve"] } } };
  const resolutionInput = {
    harness: "codex" as const,
    insertAfterItemId: "item",
    insertAfterItemIndex: 0,
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    requestKey: unplacedQuestionnaire.requestKey,
    resolvedAt: 3,
    response,
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"),
  };
  await assert.rejects(
    third.resolvePendingQuestionnaire(resolutionInput, async () => {
      throw new Error("delivery failed");
    }),
    /delivery failed/u,
  );
  const retainedAfterFailure = (await third.getSnapshot(fixtureProjectIds["project"])).entries.find((entry) => entry.entryKind === "thread");
  assert.equal(retainedAfterFailure?.entryKind === "thread" ? retainedAfterFailure.pendingQuestionnaire?.requestKey : null, "request-key");

  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const repeatedKeyQuestionnaire = {
    ...questionnaire,
    itemId: "item-2",
    request: { ...questionnaire.request, id: "request-2", title: "Questionnaire 2" },
  };
  let deliveries = 0;
  const firstResolution = third.resolvePendingQuestionnaire(resolutionInput, async ({ questionnaire: deliveredQuestionnaire }) => {
    deliveries += 1;
    assert.equal(deliveredQuestionnaire.requestKey, unplacedQuestionnaire.requestKey);
    enter();
    await gate;
    await third.setMcpGeneration(fixtureProjectIds["project"], fixtureThreadIds["thread"], "questionnaire-admission");
    await third.observeLifecycle(fixtureThreadIds["thread"], {
      kind: "pendingInput",
      questionnaire: repeatedKeyQuestionnaire,
      requestKey: repeatedKeyQuestionnaire.requestKey,
      turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(repeatedKeyQuestionnaire.turnId),
    });
    return {
      delivery: "delivered",
      insertAfterItemId: null,
      insertAfterItemIndex: null,
      turnId: fixtureTurnIds["turn"],
    };
  });
  await entered;
  const competingResolution = third.resolvePendingQuestionnaire(resolutionInput, async () => {
    deliveries += 1;
    return {
      delivery: "duplicate",
      insertAfterItemId: null,
      insertAfterItemIndex: null,
      turnId: fixtureTurnIds["turn"],
    };
  });
  await Promise.resolve();
  assert.equal(deliveries, 1);
  release();
  const [resolved, duplicate] = await Promise.all([firstResolution, competingResolution]);
  assert.equal(resolved?.delivery, "delivered");
  assert.equal(duplicate, null);
  assert.equal(deliveries, 1);
  const completed = (await third.getSnapshot(fixtureProjectIds["project"])).entries.find((entry) => entry.entryKind === "thread");
  assert.equal(await third.getMcpGeneration(fixtureProjectIds["project"], fixtureThreadIds["thread"]), "questionnaire-admission");
  assert.deepEqual(completed?.entryKind === "thread" ? completed.pendingQuestionnaire : null, repeatedKeyQuestionnaire);
  assert.equal(completed?.lifecycle.kind, "needsAttention");
  assert.deepEqual(resolved?.historyEntry, {
    ...unplacedQuestionnaire,
    insertAfterItemId: null,
    insertAfterItemIndex: null,
    resolvedAt: 3,
    response,
    threadId: fixtureThreadIds["thread"],
    turnId: fixtureTurnIds["turn"],
  });
  await third.dispose();
  await temporary.dispose();
});

test("a held questionnaire never leaves the thread in the automatic recovery state", async () => {
  const question = {
    itemId: "3d9b1f6a-2f2e-4a4e-9f2d-6b1c0f5a7c11",
    requestKey: "held-question",
    turnId: fixtureTurnIds["turn"],
    request: {
      id: "held-question",
      title: "Choose",
      summary: "",
      submitLabel: "Submit",
      questions: [{ id: "choice", header: "choice", question: "Proceed?", options: [], allowOther: true, isSecret: false }],
    },
  };
  const waiting: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["questionnaire"],
    lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: question.requestKey, settled: false, turnId: fixtureTurnIds["turn"] },
    metadata: { archived: false, pinned: false, snoozed: false },
    pendingQuestionnaire: question,
    title: "Waiting",
  };
  const settled: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["retained"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Settled",
  };
  const controller = new WorkbenchThreadStateController({
    storageRoot: "held-questionnaire-recovery",
    threadStateStore: new MemoryThreadStatePersistence(),
    getProjectCatalog: projectCatalog,
    reconcileProject: async (_projectId, _signal, accept) => {
      await accept("codex", [waiting, settled], { complete: true });
      return [];
    },
  });
  const recovery = new WorkbenchTurnRecoveryController(() => undefined);
  const readEntry = async (threadId: typeof fixtureThreadIds["questionnaire"]) => {
    const entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find(
      candidate => candidate.entryKind === "thread" && candidate.threadId === threadId,
    );
    assert.ok(entry && entry.entryKind === "thread");
    return entry;
  };
  const waitingRequestKey = (entry: Awaited<ReturnType<typeof readEntry>>) =>
    entry.lifecycle.kind === "needsAttention" && entry.lifecycle.reason === "pendingInput"
      ? entry.lifecycle.requestKey : null;
  try {
    await controller.readProject(fixtureProjectIds["project"]);
    await controller.refresh(fixtureProjectIds["project"]);

    // A provider failure walks an idle thread to needsAttention/noActiveTurn, the one state the
    // shared recovery gate treats as resumable. A thread waiting on a question must not become it.
    await controller.observeLifecycle(fixtureThreadIds["questionnaire"], { kind: "providerSystemError" });
    let entry = await readEntry(fixtureThreadIds["questionnaire"]);
    assert.equal(waitingRequestKey(entry), question.requestKey);
    assert.equal(recovery.shouldContinue(entry.lifecycle), false);

    // A completed turn must not walk it there either, and the question stays answerable.
    await controller.observeLifecycle(fixtureThreadIds["questionnaire"], { kind: "turnCompleted", status: "completed", turnId: fixtureTurnIds["turn"] });
    entry = await readEntry(fixtureThreadIds["questionnaire"]);
    assert.equal(waitingRequestKey(entry), question.requestKey);
    assert.equal(recovery.shouldContinue(entry.lifecycle), false);
    assert.equal(entry.pendingQuestionnaire?.requestKey, question.requestKey);

    // Nor may a failed or interrupted turn arm auto resume, which would start a turn over the question.
    for (const status of ["failed", "interrupted"] as const) {
      await controller.observeLifecycle(fixtureThreadIds["questionnaire"], { kind: "turnCompleted", status, turnId: fixtureTurnIds["turn"], usageLimit: { resumeAt: 5_000 } });
      entry = await readEntry(fixtureThreadIds["questionnaire"]);
      assert.equal(waitingRequestKey(entry), question.requestKey);
      assert.equal(getWorkbenchAutoResumeCause(entry.lifecycle), null);
    }

    // A question observed without an owning turn still asserts the waiting state.
    const turnless = { ...question, itemId: "1f2e3d4c-5b6a-4798-8a9b-0c1d2e3f4a5b", requestKey: "turnless-question", turnId: null };
    await controller.observeLifecycle(fixtureThreadIds["retained"], {
      kind: "pendingInput", questionnaire: turnless, requestKey: turnless.requestKey, turnId: null,
    });
    const turnlessEntry = await readEntry(fixtureThreadIds["retained"]);
    assert.equal(waitingRequestKey(turnlessEntry), turnless.requestKey);
    assert.equal(recovery.shouldContinue(turnlessEntry.lifecycle), false);
  } finally {
    await controller.dispose();
  }
});

test("profile-less threads use defaults and reads cannot overtake a failed profile save", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-profile-admission-");
  const root = temporary.path;
  let failWrite = false;
  let release!: () => void;
  let entered!: () => void;
  const writing = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const persistence = new MemoryThreadStatePersistence();
  const write = persistence.writeChanges.bind(persistence);
  persistence.writeChanges = async (projectId, changes) => {
    if (failWrite) {
      entered();
      await gate;
      throw new Error("Profile disk failure");
    }
    await write(projectId, changes);
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => [], storageRoot: root, threadStateStore: persistence,
  });
  context.after(async () => { release(); await controller.dispose(); await temporary.dispose(); });
  const defaultSlot = { kind: "new-thread" as const, projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project") };
  const threadSlot = { kind: "thread" as const, projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("existing") };
  const original = { kind: "custom" as const, settings: { ...EMPTY_CODEX_SETTINGS, model: "saved-model" } };
  await controller.ensureProviderEntry(fixtureProjectIds["project"], pinnedRecord("existing", "Existing"));
  await controller.setComposerProfileTarget(defaultSlot, original);
  assert.deepEqual(await controller.readComposerProfileTarget(threadSlot), original);
  failWrite = true;
  const saving = controller.setComposerProfileTarget(defaultSlot, { kind: "custom", settings: { ...original.settings, model: "unsaved-model" } });
  const rejectedSave = assert.rejects(saving, /Profile disk failure/u);
  await writing;
  const reading = controller.readComposerProfileTarget(defaultSlot);
  const rejectedRead = assert.rejects(reading, /Profile disk failure/u);
  const rejectedAdmission = assert.rejects(controller.prepareComposerProfileTarget(threadSlot), /Profile disk failure/u);
  release();
  await Promise.all([rejectedSave, rejectedRead, rejectedAdmission]);
  assert.deepEqual(await controller.readComposerProfileTarget(defaultSlot), original);
});

test("restarted preview refreshes linked profiles, retains deleted snapshots and recovers subagent profiles", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-profile-restart-");
  const root = temporary.path;
  const persistence = new MemoryThreadStatePersistence();
  let profiles: WorkbenchComposerProfile[] = [{
    ...EMPTY_CODEX_SETTINGS, id: "named", name: "Named", model: "original",
    createdAt: 1, updatedAt: 1,  }];
  const create = () => new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    readComposerProfiles: async () => ({ profiles }),
    reconcileProject: async () => [], storageRoot: root, threadStateStore: persistence,
  });
  const first = create();
  const slot = { kind: "thread" as const, projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("existing") };
  const selection = { kind: "profile" as const, profileId: "named", settings: { ...EMPTY_CODEX_SETTINGS, model: "original" } };
  await first.ensureProviderEntry(fixtureProjectIds["project"], pinnedRecord("existing", "Existing"));
  await first.setComposerProfileTarget(slot, selection);
  await first.dispose();
  profiles = [{ ...profiles[0]!, agentPath: "library:agents/lily.md", model: "latest" }];
  const restarted = create();
  context.after(async () => { await restarted.dispose(); await temporary.dispose(); });
  const effective = await restarted.readComposerProfileTarget(slot);
  assert.equal(effective?.settings.model, "latest");
  const candidate = (await restarted.prepareComposerProfileTarget(slot)).selection;
  assert.equal(candidate.settings.agentPath, "library:agents/lily.md");
  assert.equal(candidate.settings.model, "latest");
  assert.deepEqual(await restarted.readComposerProfileTarget(slot), candidate);
  profiles = [];
  assert.deepEqual((await restarted.prepareComposerProfileTarget(slot)).selection, { kind: "custom", settings: selection.settings });
  profiles = [{ ...selection.settings, id: "named", name: "Named", harness: "copilot", createdAt: 1, updatedAt: 1 }];
  assert.deepEqual((await restarted.prepareComposerProfileTarget(slot)).selection, { kind: "custom", settings: selection.settings });
  profiles = [];
  await restarted.setComposerProfileTarget({ kind: "new-thread", projectId: fixtureProjectIds["project"] }, selection);
  const child: Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }> = {
    activityAt: 1, title: "Child", provider: "codex", threadId: fixtureThreadIds["child"],
    lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
    entryKind: "subagent", createdAt: 1, cwd: root,
    directSubagentIndex: 0, name: "child", parentThreadId: fixtureThreadIds["existing"], profileId: "missing",
    profileName: "Child", forwarded: false, projectId: fixtureProjectIds["project"], updatedAt: 1,
  };
  await restarted.ensureProviderEntry(fixtureProjectIds["project"], child);
  const childSlot = { ...slot, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("child") };
  await assert.rejects(restarted.prepareComposerProfileTarget(childSlot), /no available daemon composer profile/u);
  profiles = [{ ...selection.settings, id: "missing", name: "Child", createdAt: 1, updatedAt: 1 }];
  assert.equal((await restarted.prepareComposerProfileTarget(childSlot)).selection.settings.model, "original");
  await restarted.setComposerProfileTarget(childSlot, { ...selection, profileId: "missing" });
  assert.equal((await restarted.prepareComposerProfileTarget(childSlot)).selection.kind, "profile");
  await restarted.ensureProviderEntry(fixtureProjectIds["project"], pinnedRecord("child", "Provider child"));
  assert.equal((await restarted.prepareComposerProfileTarget(childSlot)).subagentName, "child");
  profiles = [{ ...profiles[0]!, harness: "copilot" }];
  // The linked definition drifted providers; the child previews its saved Custom snapshot instead of throwing.
  assert.deepEqual((await restarted.prepareComposerProfileTarget(childSlot)).selection, { kind: "custom", settings: selection.settings });
});

test("adopting an idle settled top-level row as a subagent starts the child unsettled", async (context) => {
  const controller = new WorkbenchThreadStateController({
    storageRoot: "subagent-adoption", threadStateStore: new MemoryThreadStatePersistence(),
    getProjectCatalog: projectCatalog, reconcileProject: async () => [], now: () => 1234,
  });
  context.after(() => controller.dispose());
  const identity = { provider: "codex" as const, threadId: fixtureThreadIds["child"] };
  await controller.ensureProviderEntry(fixtureProjectIds["project"], {
    activityAt: 1, entryKind: "thread", ...identity,
    lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
    metadata: { archived: false, pinned: false, snoozed: false }, title: "Child",
  });
  // An idle adopted child has no later provider event, so observers learn of it only from the adoption itself.
  const published: string[] = [];
  controller.subscribe((_projectId, entry) => { if (entry.entryKind !== "draft" && entry.threadId === identity.threadId) published.push(entry.entryKind); });
  const adopted = await controller.ensureProviderEntry(fixtureProjectIds["project"], {
    activityAt: 1, title: "Child", ...identity,
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    entryKind: "subagent", createdAt: 1, cwd: "C:/project",
    directSubagentIndex: 0, name: "child", parentThreadId: fixtureThreadIds["existing"], profileId: "named",
    profileName: "Named", forwarded: false, projectId: fixtureProjectIds["project"], updatedAt: 1,
  });
  assert.equal(adopted?.entryKind, "subagent");
  assert.equal(adopted?.lifecycle.settled, false);
  assert.equal(adopted?.settledAt, null);
  assert.deepEqual(published, ["subagent"]);
});

test("profile admission publishes only accepted candidates and orders later edits without blocking lifecycle writes", async (context) => {
  const persistence = new MemoryThreadStatePersistence();
  const usage: Array<{ id: string; at: number }> = [];
  const modelUsage: Array<{ harness: string; model: string; at: number }> = [];
  const original = { kind: "profile" as const, profileId: "named", settings: { ...EMPTY_CODEX_SETTINGS, model: "old" }, approvalMode: "skip" as const };
  const latest = { ...original.settings, model: "new" };
  const controller = new WorkbenchThreadStateController({
    storageRoot: "profile-admission", threadStateStore: persistence,
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => [],
    now: () => 1234,
    recordComposerProfileUsage: async (id: string, at: number) => { usage.push({ id, at }); },
    recordComposerModelUsage: async (harness, model, at) => { modelUsage.push({ harness, model, at }); },
    readComposerProfiles: async () => ({ profiles: [{ ...latest, id: "named", name: "Named", createdAt: 1, updatedAt: 1 }] }),
  });
  context.after(() => controller.dispose());
  const slot = { kind: "thread" as const, projectId: fixtureProjectIds["project"], threadId: fixtureThreadIds["existing"] };
  await controller.ensureProviderEntry(slot.projectId, pinnedRecord("existing", "Existing"));
  await controller.setComposerProfileTarget(slot, original);
  const signal = new AbortController().signal;
  const rejected = await controller.withComposerProfileAdmission(slot, "codex", async ({ selection }) => {
    assert.equal(selection.settings.model, latest.model);
    assert.equal(selection.approvalMode, "skip");
    return { accepted: false, result: "not sent" };
  }, signal);
  assert.equal(rejected.accepted, false);
  assert.deepEqual(await controller.readComposerProfileSnapshot(slot), original);
  assert.deepEqual((await controller.readComposerProfileTarget(slot))?.settings, latest);
  assert.equal((await controller.readComposerProfileSnapshot(slot))?.approvalMode, "skip");
  await assert.rejects(controller.withComposerProfileAdmission(slot, "codex", async () => {
    throw new Error("Native start failed");
  }, signal), /Native start failed/);
  assert.deepEqual(await controller.readComposerProfileSnapshot(slot), original);
  assert.deepEqual((await controller.readComposerProfileTarget(slot))?.settings, latest);
  assert.deepEqual(usage, []);
  assert.deepEqual(modelUsage, []);
  const accepted = await controller.withComposerProfileAdmission(slot, "codex", async () => ({ accepted: true, result: "sent" }), signal);
  assert.equal(accepted.profilePersistenceError, null);
  assert.deepEqual(usage, [{ id: "named", at: 1234 }]);
  assert.deepEqual(modelUsage, [{ harness: "codex", model: "new", at: 1234 }]);
  assert.deepEqual((await controller.readComposerProfileTarget(slot))?.settings, latest);

  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  context.after(() => release());
  const admission = controller.withComposerProfileAdmission(slot, "codex", async () => {
    enter();
    await gate;
    return { accepted: true, result: "sent again" };
  }, signal);
  await entered;
  const edited = { kind: "custom" as const, settings: { ...latest, model: "user-edit" }, approvalMode: "auto" as const };
  assert.equal(await controller.setComposerProfileTarget(slot, edited), true, "a profile edit never waits on a native launch");
  await controller.setTitle(slot.projectId, slot.threadId, "Event update");
  release();
  await admission;
  assert.deepEqual(await controller.readComposerProfileTarget(slot), edited, "an edit made during the launch outlives its acceptance");
});

test("a selection staged on another provider admits that provider's last applied profile and is never saved over", async context => {
  const applied = { kind: "custom" as const, settings: { ...EMPTY_CODEX_SETTINGS, model: "codex-applied" } };
  const claudeSettings = { ...EMPTY_CODEX_SETTINGS, harness: "claude" as const, model: "opus" };
  const usage: string[] = [];
  const controller = new WorkbenchThreadStateController({
    storageRoot: "staged-switch", threadStateStore: new MemoryThreadStatePersistence(),
    getProjectCatalog: projectCatalog, reconcileProject: async () => [],
    readLatestTurnProfile: async (_threadId, harness) => harness === "codex" ? applied : null,
    readComposerProfiles: async () => ({ profiles: [{ ...claudeSettings, id: "deep", name: "Deep", createdAt: 1, updatedAt: 1 }] }),
    recordComposerModelUsage: async (_harness, model) => { usage.push(model); },
  });
  context.after(() => controller.dispose());
  const slot = { kind: "thread" as const, projectId: fixtureProjectIds["project"], threadId: fixtureThreadIds["existing"] };
  await controller.ensureProviderEntry(slot.projectId, pinnedRecord("existing", "Existing"));
  const staged = { kind: "profile" as const, profileId: "deep", settings: claudeSettings };
  assert.equal(await controller.setComposerProfileTarget(slot, staged), true, "a codex thread accepts a claude selection");
  assert.equal((await controller.readComposerProfileTarget(slot))?.kind, "profile",
    "a linked profile on the saved selection's provider stays linked while the thread still runs elsewhere");

  const outcome = await controller.withComposerProfileAdmission(slot, "codex", async ({ selection }) => {
    assert.deepEqual(selection, applied, "the running provider's turns keep their last applied settings");
    return { accepted: true, result: "compaction turn" };
  }, new AbortController().signal);
  assert.equal(outcome.profilePersistenceError, null);
  assert.deepEqual(await controller.readComposerProfileSnapshot(slot), staged, "the staged pick survives the old provider's turn");
  assert.deepEqual(await controller.readComposerProfileSnapshot(slot, "codex"), applied);
  assert.deepEqual(await controller.readComposerProfileSnapshot(slot, "claude"), staged);
  assert.deepEqual(usage, [], "a fallback turn never counts as using the selection");
});

test("a running provider's live profile follows linked definition edits, and keeps its applied profile while another provider is staged", async context => {
  const applied = { kind: "custom" as const, settings: { ...EMPTY_CODEX_SETTINGS, model: "applied", contextWindowTokens: 200_000 } };
  let definition = { ...EMPTY_CODEX_SETTINGS, model: "linked", contextWindowTokens: 300_000 };
  const controller = new WorkbenchThreadStateController({
    storageRoot: "live-profile", threadStateStore: new MemoryThreadStatePersistence(),
    getProjectCatalog: projectCatalog, reconcileProject: async () => [],
    readLatestTurnProfile: async (_threadId, harness) => harness === "codex" ? applied : null,
    readComposerProfiles: async () => ({ profiles: [{ ...definition, id: "linked", name: "Linked", createdAt: 1, updatedAt: 1 }] }),
  });
  context.after(() => controller.dispose());
  const slot = { kind: "thread" as const, projectId: fixtureProjectIds["project"], threadId: fixtureThreadIds["existing"] };
  await controller.ensureProviderEntry(slot.projectId, pinnedRecord("existing", "Existing"));
  await controller.setComposerProfileTarget(slot, { kind: "profile", profileId: "linked", settings: definition });
  definition = { ...definition, contextWindowTokens: 400_000 };
  assert.equal((await controller.readComposerProfileSnapshot(slot, "codex"))?.settings.contextWindowTokens, 300_000);
  assert.equal((await controller.readComposerProfileTarget(slot, "codex"))?.settings.contextWindowTokens, 400_000);

  await controller.setComposerProfileTarget(slot, { kind: "custom", settings: { ...EMPTY_CODEX_SETTINGS, harness: "claude", model: "opus" } });
  assert.deepEqual(await controller.readComposerProfileTarget(slot, "codex"), applied);
});

test("a warm compaction turn admits the thread's last applied profile instead of a linked edit, and saves nothing", async context => {
  const original = { kind: "profile" as const, profileId: "named", settings: { ...EMPTY_CODEX_SETTINGS, model: "old" } };
  const edited = { ...original.settings, model: "edited" };
  const applied = { ...original, settings: { ...original.settings, model: "applied" } };
  let warm = true;
  let hasApplied = true;
  const usage: string[] = [];
  const controller = new WorkbenchThreadStateController({
    storageRoot: "warm-compaction", threadStateStore: new MemoryThreadStatePersistence(),
    getProjectCatalog: projectCatalog, reconcileProject: async () => [],
    keepsAppliedProfile: () => warm,
    readLatestTurnProfile: async (_threadId, harness) => hasApplied && harness === "codex" ? applied : null,
    readComposerProfiles: async () => ({ profiles: [{ ...edited, id: "named", name: "Named", createdAt: 1, updatedAt: 1 }] }),
    recordComposerModelUsage: async (_harness, model) => { usage.push(model); },
  });
  context.after(() => controller.dispose());
  const slot = { kind: "thread" as const, projectId: fixtureProjectIds["project"], threadId: fixtureThreadIds["existing"] };
  await controller.ensureProviderEntry(slot.projectId, pinnedRecord("existing", "Existing"));
  await controller.setComposerProfileTarget(slot, original);
  const admit = () => controller.withComposerProfileAdmission(slot, "codex", async ({ selection }) => (
    { accepted: true, result: selection.settings.model }
  ), new AbortController().signal);

  assert.equal((await admit()).result, "applied", "the warm session keeps the settings its cache was built with");
  hasApplied = false;
  assert.equal((await admit()).result, "old", "without an applied record it keeps the saved snapshot, unrefreshed");
  assert.deepEqual(await controller.readComposerProfileSnapshot(slot), original, "a compaction turn never saves its profile");
  assert.deepEqual(usage, [], "nor counts as using the selection");
  warm = false;
  assert.equal((await admit()).result, "edited", "the next ordinary turn picks up the edit");
});

test("approval selections survive provider observations, accepted turns and controller recreation", async context => {
  const persistence = new MemoryThreadStatePersistence();
  const create = () => new WorkbenchThreadStateController({
    storageRoot: "approval-selection", threadStateStore: persistence,
    getProjectCatalog: projectCatalog, reconcileProject: async () => [],
    readComposerProfiles: async () => ({ profiles: [{
      ...EMPTY_CODEX_SETTINGS, model: "latest", id: "named", name: "Named",
      createdAt: 1, updatedAt: 1,
    }] }),
  });
  let controller = create();
  context.after(() => controller.dispose());
  const slot = { kind: "thread" as const, projectId: fixtureProjectIds["project"], threadId: fixtureThreadIds["existing"] };
  await controller.ensureProviderEntry(slot.projectId, pinnedRecord("existing", "Existing"));
  for (const approvalMode of ["skip", "auto", "approvals"] as const) {
    const selection = {
      kind: "profile" as const, profileId: "named",
      settings: { ...EMPTY_CODEX_SETTINGS, model: "saved" }, approvalMode,
    };
    await controller.setComposerProfileTarget(slot, selection);
    await controller.ensureProviderEntry(slot.projectId, pinnedRecord("existing", "Observed"));
    assert.deepEqual(await controller.readComposerProfileSnapshot(slot), selection);
    const accepted = await controller.withComposerProfileAdmission(slot, "codex", async ({ selection: applied }) => {
      assert.equal(applied.settings.model, "latest");
      assert.equal(applied.approvalMode, approvalMode);
      return { accepted: true, result: "sent" };
    }, new AbortController().signal);
    assert.equal(accepted.profilePersistenceError, null);
    await controller.dispose();
    controller = create();
    assert.equal((await controller.readComposerProfileSnapshot(slot))?.approvalMode, approvalMode);
    assert.equal((await controller.readComposerProfileTarget(slot))?.approvalMode, approvalMode);
  }
});

test("usage failure retains accepted success and still saves the applied profile", async (context) => {
  const persistence = new MemoryThreadStatePersistence();
  const logs: string[] = [];
  let usages = 0;
  const original = { kind: "profile" as const, profileId: "named", settings: { ...EMPTY_CODEX_SETTINGS, model: "old" } };
  const controller = new WorkbenchThreadStateController({
    storageRoot: "profile-usage-failure", threadStateStore: persistence,
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => [], log: entry => logs.push(plainLog(entry)),
    readComposerProfiles: async () => ({ profiles: [{ ...original.settings, model: "new", id: "named", name: "Named", createdAt: 1, updatedAt: 1 }] }),
    recordComposerProfileUsage: async () => { usages++; throw new Error("Usage unavailable"); },
  });
  context.after(() => controller.dispose());
  const slot = { kind: "thread" as const, projectId: fixtureProjectIds["project"], threadId: fixtureThreadIds["existing"] };
  await controller.ensureProviderEntry(slot.projectId, pinnedRecord("existing", "Existing"));
  await controller.setComposerProfileTarget(slot, original);
  const outcome = await controller.withComposerProfileAdmission(slot, "codex", async () => ({ accepted: true, result: "native" }), new AbortController().signal);
  assert.equal(outcome.accepted, true);
  assert.equal(outcome.result, "native");
  assert.ok(outcome.profilePersistenceError);
  assert.ok(logs.length);
  assert.equal((await controller.readComposerProfileSnapshot(slot))?.settings.model, "new");
  await controller.setComposerProfileTarget(slot, { kind: "custom", settings: original.settings });
  await controller.withComposerProfileAdmission(slot, "codex", async () => ({ accepted: true, result: "custom" }), new AbortController().signal);
  assert.equal(usages, 1);
  await controller.setComposerProfileTarget(slot, original);
  persistence.writeChanges = async () => { throw new Error("Snapshot unavailable"); };
  const bothFailed = await controller.withComposerProfileAdmission(slot, "codex", async () => ({ accepted: true, result: "native-again" }), new AbortController().signal);
  assert.equal(bothFailed.accepted, true);
  assert.match(bothFailed.profilePersistenceError ?? "", /Snapshot unavailable/);
  assert.match(bothFailed.profilePersistenceError ?? "", /Usage unavailable/);
});

test("profile persistence failure after native acceptance retains success and exposes the failed snapshot write", async (context) => {
  const persistence = new MemoryThreadStatePersistence();
  const logs: string[] = [];
  const controller = new WorkbenchThreadStateController({
    storageRoot: "profile-failed-commit", threadStateStore: persistence,
    getProjectCatalog: projectCatalog,
    reconcileProject: async () => [], log: entry => logs.push(plainLog(entry)),
  });
  context.after(() => controller.dispose());
  const slot = { kind: "thread" as const, projectId: fixtureProjectIds["project"], threadId: fixtureThreadIds["existing"] };
  await controller.ensureProviderEntry(slot.projectId, pinnedRecord("existing", "Existing"));
  const original = { kind: "custom" as const, settings: { ...EMPTY_CODEX_SETTINGS, model: "saved" } };
  await controller.setComposerProfileTarget(slot, original);
  persistence.writeChanges = async () => { throw new Error("Disk unavailable"); };
  const accepted = await controller.withComposerProfileAdmission(slot, "codex", async () => ({ accepted: true, result: "native-turn" }), new AbortController().signal);
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.result, "native-turn");
  assert.ok(accepted.profilePersistenceError);
  assert.ok(logs.length);
  assert.deepEqual(await controller.readComposerProfileTarget(slot), original);
});

test("provider completion auto-completes subagents while top-level turns still need an explicit status", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-lifecycle-");
  const root = temporary.path;
  const working = (threadId: string): Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> => ({
    activityAt: 1, entryKind: "thread", provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    lifecycle: { agent: { agentStatus: "working", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(`${threadId}-turn`) }, kind: "working", reason: "acceptedIntent", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false }, title: threadId,
  });
  const child: WorkbenchThreadSidebarEntry = {
    activityAt: 1, createdAt: 1, cwd: root, directSubagentIndex: 0, entryKind: "subagent", provider: "codex", threadId: fixtureThreadIds["child"],
    lifecycle: { agent: { agentStatus: "working", turnId: fixtureTurnIds["child-turn"] }, kind: "working", reason: "acceptedIntent", settled: false },
    name: "Child", parentThreadId: fixtureThreadIds["parent"], forwarded: false, profileId: "default", profileName: "Default", projectId: fixtureProjectIds["project"], title: "Child", updatedAt: 1,
  };
  const parent = withWorkbenchThreadLifecycle(working("parent"), { kind: "completed", reason: "providerInactive", settled: true });
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", [parent, working("top"), child], { complete: true });
      return [];
    },
    storageRoot: root,
  });
  await controller.readProject(fixtureProjectIds["project"]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const lifecycleOf = (snapshot: Awaited<ReturnType<typeof controller.getSnapshot>>, threadId: string) => {
    const entry = snapshot.entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === threadId);
    return entry?.entryKind === "draft" ? null : entry?.lifecycle.kind;
  };
  assert.equal(lifecycleOf(await controller.getSnapshot(fixtureProjectIds["project"]), "parent"), "completed");
  await controller.observeLifecycle(fixtureThreadIds["child"], { kind: "turnCompleted", status: "completed", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("child-turn") });
  await controller.observeLifecycle(fixtureThreadIds["top"], { kind: "turnCompleted", status: "completed", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("top-turn") });
  const snapshot = await controller.getSnapshot(fixtureProjectIds["project"]);
  assert.equal(lifecycleOf(snapshot, "child"), "completed");
  assert.equal(lifecycleOf(snapshot, "top"), "needsAttention");
  assert.equal(lifecycleOf(snapshot, "parent"), "completed");
  await controller.dispose();
});

test("restoring a terminal thread persists across provider reconciliation", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-restore-");
  const root = temporary.path;
  const persistence = testPersistence(root);
  let publications = 0;
  const terminal: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["terminal"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Terminal",
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    onProject: () => { publications += 1; },
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", [terminal], { complete: true });
      return [];
    },
    storageRoot: root,
  });
  await controller.readProject(fixtureProjectIds["project"]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  publications = 0;
  const writeChanges = persistence.writeChanges.bind(persistence);
  let writes = 0;
  persistence.writeChanges = async (projectId, changes) => {
    writes += 1;
    await writeChanges(projectId, changes);
  };
  const responses = await Promise.all(Array.from({ length: 10 }, () => controller.handleRequest("observer", {
    threadId: terminal.threadId,
    method: "workbench/thread-state/restore",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  })));
  assert.equal(writes, 1);
  assert.equal(publications, 1);
  assert.equal(new Set(responses.map((response) => (response as { result?: { revision?: number } }).result?.revision ?? null)).size, 1);
  const restored = (await controller.getSnapshot(fixtureProjectIds["project"])).entries[0];
  assert.equal(restored?.entryKind === "thread" ? restored.lifecycle.settled : null, false);
  await controller.refresh(fixtureProjectIds["project"]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const reconciled = (await controller.getSnapshot(fixtureProjectIds["project"])).entries[0];
  assert.equal(reconciled?.entryKind === "thread" ? reconciled.lifecycle.settled : null, false);
  await controller.dispose();
});

test("manual status persists, restores settled threads, and rejects provider-owned lifecycles", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-manual-attention-");
  const root = temporary.path;
  const published: WorkbenchThreadSidebarSnapshot[] = [];
  let insideGitArcTransition: string | null = null;
  let gitArcTransitions = 0;
  let terminalHasGitArc = false;
  let terminalGitArcResolved = false;
  let terminalHasRequiredTodos = false;
  const terminal: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureThreadIds["terminal"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Terminal",
  };
  const pending: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    ...terminal,
    provider: "codex", threadId: fixtureThreadIds["pending"],
    lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: "request", settled: false, turnId: fixtureTurnIds["turn"] },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Pending",
  };
  const working: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    ...terminal,
    provider: "codex", threadId: fixtureThreadIds["working"],
    lifecycle: { agent: { agentStatus: "working", turnId: fixtureTurnIds["turn"] }, kind: "working", reason: "acceptedIntent", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Working",
  };
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    settleGitArc: async (_projectId, threadId) => {
      assert.equal(insideGitArcTransition, threadId);
      return !(terminalHasGitArc && !terminalGitArcResolved && threadId === "terminal");
    },
    settlementHold: async threadId => terminalHasRequiredTodos && threadId === "terminal" ? "requiredTodos" : null,
    onProject: snapshot => { published.push(snapshot); },
    reconcileProject: async (_projectId, _signal, acceptProviderSnapshot) => {
      await acceptProviderSnapshot("codex", [terminal, pending, working], { complete: true });
      return [];
    },
    runGitArcOwnershipTransition: async (threadId, operation) => {
      gitArcTransitions += 1;
      insideGitArcTransition = threadId;
      try {
        return await operation();
      } finally {
        insideGitArcTransition = null;
      }
    },
    storageRoot: root,
  });
  await controller.readProject(fixtureProjectIds["project"]);
  await controller.refresh(fixtureProjectIds["project"]);
  const settledSameStatus = await controller.handleRequest("observer", {
    threadId: terminal.threadId, method: "workbench/thread-state/status/set", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), status: "completed",
  });
  assert.equal("result" in settledSameStatus ? (settledSameStatus.result as { accepted?: boolean }).accepted : false, true);
  let entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "terminal");
  assert.deepEqual(entry?.entryKind === "thread" ? entry.lifecycle : null, terminal.lifecycle);
  assert.deepEqual(entry?.entryKind === "thread" ? entry.metadata : null, terminal.metadata);
  const marked = await controller.handleRequest("observer", {
    threadId: terminal.threadId, method: "workbench/thread-state/status/set", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), status: "needsAttention",
  });
  assert.equal("result" in marked ? (marked.result as { accepted?: boolean }).accepted : false, true);
  entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "terminal");
  assert.deepEqual(entry?.entryKind === "thread" ? entry.lifecycle : null, { kind: "needsAttention", reason: "noActiveTurn", settled: false });
  assert.deepEqual(entry?.entryKind === "thread" ? entry.metadata : null, { ...terminal.metadata, snoozed: false });
  await controller.refresh(fixtureProjectIds["project"]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "terminal");
  assert.deepEqual(entry?.entryKind === "thread" ? entry.lifecycle : null, { kind: "needsAttention", reason: "noActiveTurn", settled: false });
  const settledAttention = await controller.handleRequest("observer", {
    threadId: terminal.threadId, method: "workbench/thread-state/settle", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  });
  assert.equal("result" in settledAttention ? (settledAttention.result as { accepted?: boolean }).accepted : false, true);
  entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "terminal");
  assert.deepEqual(entry?.entryKind === "thread" ? entry.lifecycle : null, { kind: "completed", reason: "userCompleted", settled: true });
  assert.deepEqual(entry?.entryKind === "thread" ? entry.metadata : null, { ...terminal.metadata, snoozed: false });
  const lastPublished = published.at(-1);
  const publishedEntry = lastPublished && "entries" in lastPublished
    ? lastPublished.entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "terminal")
    : null;
  assert.deepEqual(publishedEntry?.entryKind === "thread" ? publishedEntry.lifecycle : null, { kind: "completed", reason: "userCompleted", settled: true });
  await controller.refresh(fixtureProjectIds["project"]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "terminal");
  assert.deepEqual(entry?.entryKind === "thread" ? entry.lifecycle : null, { kind: "completed", reason: "userCompleted", settled: true });
  const rejected = await controller.handleRequest("observer", {
    threadId: pending.threadId, method: "workbench/thread-state/status/set", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), status: "completed",
  });
  assert.equal("result" in rejected ? (rejected.result as { accepted?: boolean }).accepted : true, false);
  const pendingAfter = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "pending");
  assert.deepEqual(pendingAfter?.entryKind === "thread" ? pendingAfter.lifecycle : null, pending.lifecycle);
  const pendingSettleRejected = await controller.handleRequest("observer", {
    threadId: pending.threadId, method: "workbench/thread-state/settle", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  });
  assert.equal("result" in pendingSettleRejected ? (pendingSettleRejected.result as { accepted?: boolean }).accepted : true, false);
  const pendingAfterSettle = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "pending");
  assert.deepEqual(pendingAfterSettle?.entryKind === "thread" ? pendingAfterSettle.lifecycle : null, pending.lifecycle);
  const workingRejected = await controller.handleRequest("observer", {
    threadId: working.threadId, method: "workbench/thread-state/status/set", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), status: "stopped",
  });
  assert.equal("result" in workingRejected ? (workingRejected.result as { accepted?: boolean }).accepted : true, false);
  const workingAfter = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "working");
  assert.deepEqual(workingAfter?.entryKind === "thread" ? workingAfter.lifecycle : null, working.lifecycle);
  const sameStatus = await controller.handleRequest("observer", {
    threadId: terminal.threadId, method: "workbench/thread-state/status/set", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), status: "needsAttention",
  });
  assert.equal("result" in sameStatus ? (sameStatus.result as { accepted?: boolean }).accepted : false, true);
  entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "terminal");
  assert.deepEqual(entry?.entryKind === "thread" ? entry.lifecycle : null, { kind: "needsAttention", reason: "noActiveTurn", settled: false });
  terminalHasGitArc = true;
  terminalGitArcResolved = true;
  const resolvedSettle = await controller.handleRequest("observer", {
    threadId: terminal.threadId, method: "workbench/thread-state/settle", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  });
  assert.equal("result" in resolvedSettle ? (resolvedSettle.result as { accepted?: boolean }).accepted : false, true);
  await controller.handleRequest("observer", {
    threadId: terminal.threadId, method: "workbench/thread-state/status/set", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), status: "needsAttention",
  });
  terminalGitArcResolved = false;
  const claimedSettle = await controller.handleRequest("observer", {
    threadId: terminal.threadId, method: "workbench/thread-state/settle", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  });
  assert.equal("result" in claimedSettle ? (claimedSettle.result as { accepted?: boolean }).accepted : true, false);
  terminalGitArcResolved = true;
  const proposedSettle = await controller.handleRequest("observer", {
    threadId: terminal.threadId, method: "workbench/thread-state/settle", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  });
  assert.equal("result" in proposedSettle ? (proposedSettle.result as { accepted?: boolean }).accepted : false, true);
  assert.equal(gitArcTransitions, 5);
  entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "terminal");
  assert.deepEqual(entry?.entryKind === "thread" ? entry.lifecycle : null, { kind: "completed", reason: "userCompleted", settled: true });
  await controller.handleRequest("observer", {
    threadId: terminal.threadId, method: "workbench/thread-state/status/set", projectId: fixtureProjectIds["project"], status: "stopped",
  });
  terminalHasRequiredTodos = true;
  const todoSettle = await controller.handleRequest("observer", {
    threadId: terminal.threadId, method: "workbench/thread-state/settle", projectId: fixtureProjectIds["project"],
  });
  assert.equal("result" in todoSettle ? (todoSettle.result as { accepted?: boolean }).accepted : true, false, "required todos hold settlement like live claims");
  terminalHasRequiredTodos = false;
  const stoppedSettle = await controller.handleRequest("observer", {
    threadId: terminal.threadId, method: "workbench/thread-state/settle", projectId: fixtureProjectIds["project"],
  });
  assert.equal("result" in stoppedSettle ? (stoppedSettle.result as { accepted?: boolean }).accepted : false, true);
  const stoppedLifecycle = { kind: "stopped", reason: "userMarkedStopped", settled: true };
  entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "terminal");
  assert.deepEqual(entry?.entryKind === "thread" ? entry.lifecycle : null, stoppedLifecycle);
  const publishedStop = published.at(-1)?.entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "terminal");
  assert.deepEqual(publishedStop?.entryKind === "thread" ? publishedStop.lifecycle : null, stoppedLifecycle);
  await controller.refresh(fixtureProjectIds["project"]);
  entry = (await controller.getSnapshot(fixtureProjectIds["project"])).entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "terminal");
  assert.deepEqual(entry?.entryKind === "thread" ? entry.lifecycle : null, stoppedLifecycle);
  await controller.dispose();
  await temporary.dispose();
});

test("only an observed thread's untimed commits learn their times from Git, after the observation is served, once", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-commit-time-backfill-");
  const root = temporary.path;
  const commit = (sha: string, historyIndex: number, committedAt?: string) => ({
    ...(committedAt ? { committedAt } : {}),
    commitSha: sha.repeat(40), description: "", historyIndex, rootId: "root", sourceProposalId: sha, title: sha,
  });
  const recorded = "2026-10-01T00:00:00.000Z";
  const backfilled = "2026-10-16T00:00:00.000Z";
  await seedProjectState(root, "project", {
    drafts: [],
    records: [pinnedRecord("a", "A"), pinnedRecord("unobserved", "Unobserved")],
    version: 3,
  });
  const persistence = testPersistence(root);
  persistence.gitCommits.set("a", [commit("a", 0, recorded), commit("b", 1), commit("c", 2)]);
  persistence.gitCommits.set("unobserved", [commit("d", 0)]);
  const requests: Array<Array<{ commitShas: string[]; rootId: string }>> = [];
  let answer!: (times: ReadonlyMap<string, string>) => void;
  const times = new Promise<ReadonlyMap<string, string>>((resolve) => { answer = resolve; });
  let publishes = 0;
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog,
    onProject: () => { publishes += 1; },
    readGitCommitTimes: async (_projectId, request) => {
      requests.push(request);
      return await times;
    },
    reconcileProject: async () => [],
    storageRoot: root,
  });
  const observe = async (threadId: string) => {
    const served = await controller.readWorkspaceThread({
      projectId: fixtureProjectIds["project"], subscriptionId: "observer",
      target: { kind: "provider", threadId: WorkbenchThreadIdSchema.parse(threadId) },
    });
    const entry = served.entries[0];
    return entry?.entryKind === "thread" ? entry.gitCommitHistory?.revision ?? null : null;
  };
  const refTimes = async () => (await controller.readGitCommitRefs(WorkbenchThreadIdSchema.parse("a"))).map(({ committedAt }) => committedAt);
  const settle = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  try {
    // Loading the project holds no commit history and reads none.
    const snapshot = await controller.getSnapshot(fixtureProjectIds["project"]);
    assert.ok(snapshot.entries.every((entry) => entry.entryKind === "draft" || entry.gitCommitHistory === undefined));
    await settle();
    assert.equal(persistence.gitCommitRefReads.length, 0);
    assert.equal(requests.length, 0);

    // The observation reads only its own thread's refs from SQL, never commit messages, and is served before Git answers.
    const untimedRevision = await observe("a");
    assert.deepEqual(persistence.gitCommitRefReads, [["a"]]);
    assert.deepEqual(await refTimes(), [recorded, undefined, undefined]);
    await waitFor(() => requests.length === 1, "backfill never asked Git for commit times");
    assert.deepEqual(requests, [[{ commitShas: ["b".repeat(40), "c".repeat(40)], rootId: "root" }]]);

    const before = publishes;
    answer(new Map([[`root\0${"b".repeat(40)}`, backfilled]]));
    await waitFor(() => publishes > before, "backfill never nudged observations to re-read");
    assert.deepEqual(await refTimes(), [recorded, backfilled, undefined]);
    assert.notEqual(await observe("a"), untimedRevision, "views holding refs learn that a time arrived");

    // Re-observing never asks Git again, even for the commit it could not find; the unobserved thread is never read.
    await settle();
    assert.equal(requests.length, 1);
    assert.ok(persistence.gitCommitRefReads.every((threadIds) => !threadIds.includes(WorkbenchThreadIdSchema.parse("unobserved"))));
    assert.deepEqual(persistence.gitCommitReads, []);
  } finally {
    await controller.dispose();
    await temporary.dispose();
  }
});

test("an observed thread carries only its accepted-commit count; refs and then asked-for details load on demand", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-commit-refs-");
  const root = temporary.path;
  const commit = (sha: string, historyIndex: number) => ({
    committedAt: "2026-10-01T00:00:00.000Z", commitSha: sha.repeat(40), description: `${sha} body`, historyIndex,
    rootId: "root", sourceProposalId: `proposal-${sha}`, title: `${sha} title`,
  });
  await seedProjectState(root, "project", { drafts: [], records: [pinnedRecord("a", "A")], version: 3 });
  const persistence = testPersistence(root);
  persistence.gitCommits.set("a", [commit("a", 0), commit("b", 1), commit("c", 2)]);
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog, reconcileProject: async () => [], storageRoot: root,
  });
  try {
    const served = await controller.readWorkspaceThread({
      projectId: fixtureProjectIds["project"], subscriptionId: "observer",
      target: { kind: "provider", threadId: WorkbenchThreadIdSchema.parse("a") },
    });
    const entry = served.entries[0];
    assert.ok(entry?.entryKind === "thread");
    assert.equal(entry.gitCommitHistory?.count, 3);
    assert.equal("gitCommits" in entry, false, "the thread value never lists the history itself");
    assert.deepEqual(await controller.readGitCommitRefs(WorkbenchThreadIdSchema.parse("a")), ["a", "b", "c"].map((sha, historyIndex) => ({
      committedAt: "2026-10-01T00:00:00.000Z", commitSha: sha.repeat(40), historyIndex, rootId: "root",
    })), "titles, descriptions and source proposals stay home until a group opens");
    const details = await controller.readGitCommitDetails(WorkbenchThreadIdSchema.parse("a"), [
      { commitSha: "c".repeat(40), rootId: "root" }, { commitSha: "f".repeat(40), rootId: "root" },
    ]);
    assert.deepEqual(details, [commit("c", 2)]);
  } finally {
    await controller.dispose();
    await temporary.dispose();
  }
});

test("durable proposal ids are the source proposals of each thread's permanent commits", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-durable-proposals-");
  const root = temporary.path;
  const persistence = testPersistence(root);
  const commit = (proposalId: string, historyIndex: number) => ({
    commitSha: "a".repeat(40), description: "", historyIndex, rootId: "root", sourceProposalId: proposalId, title: proposalId,
  });
  persistence.gitCommits.set("a", [commit("first", 0), commit("second", 1)]);
  const controller = new WorkbenchThreadStateController({
    getProjectCatalog: projectCatalog, reconcileProject: async () => [], storageRoot: root,
  });
  try {
    const durable = await controller.readDurableProposalIds(["a", "without-history"]);
    assert.deepEqual([...durable.get("a") ?? []].sort(), ["first", "second"]);
    assert.equal(durable.has("without-history"), false);
    assert.deepEqual((await controller.readDurableProposalIds([])).size, 0);
  } finally {
    await controller.dispose();
    await temporary.dispose();
  }
});
