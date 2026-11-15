/* No production exports. Protect independent observations, generation fencing and retained failure facts. */
import assert from "node:assert/strict";
import { formatProcessLog } from "workbench-shared/process/process-log";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { NativeThreadIdSchema, ProjectIdSchema, ThreadReferenceSchema, WorkbenchThreadIdSchema, type ProjectId } from "workbench-shared/workbench/identity";
import type { DaemonWorkspaceObservation, DaemonWorkspaceQuery } from "workbench-shared/workbench/workspace/workspace-observation";
import type { WorkbenchThreadSidebarSnapshot } from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchThreadIdentityRecord } from "../database/thread-identity/workbench-thread-identity-types";
import WorkbenchWorkspaceObservationController, { type DaemonObservationChange } from "./WorkbenchWorkspaceObservationController";
import {
  applyObservationDelta, describeObservationDelta, observationWire, type ObservationDelta, type ObservationShape,
} from "workbench-shared/workbench/workspace/observation-patch";
import { daemonObservationShape } from "workbench-shared/workbench/workspace/workspace-observation";
import { WorkbenchQuestionnaireHistoryEntrySchema, type WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import type { InstallationUpdate } from "workbench-shared/workbench/installation-update";
import { createThreadSummary } from "workbench-shared/workbench/thread/thread-summary";
import WorkbenchThreadSummaryIndex from "../thread/WorkbenchThreadSummaryIndex";
import type { ProjectFileFact } from "../project/WorkbenchProjectFileController";

type Client = { id: string };
type Owners = ConstructorParameters<typeof WorkbenchWorkspaceObservationController<Client>>[0];
/** A receiver following published deltas from the value it last read. */
const follow = <View extends object>(view: View, delta: ObservationDelta, shape: ObservationShape) =>
  applyObservationDelta({ wire: observationWire(view), view }, delta, shape).view;

const a = ProjectIdSchema.parse("a");
const b = ProjectIdSchema.parse("b");
const threadId = WorkbenchThreadIdSchema.parse("10000000-0000-4000-8000-000000000001");
const sidebar = (projectId: ProjectId, revision = 1): WorkbenchThreadSidebarSnapshot => ({
  projectId, revision, entries: [], freshness: "fresh", error: null, displayOrder: {},
});

function fixture(context: TestContext, overrides: Partial<Owners> = {}) {
  const updates: Array<{ client: Client; value: DaemonWorkspaceObservation; change: DaemonObservationChange }> = [];
  const listeners = new Set<() => void>();
  let projectChanged: (id: ProjectId) => void = () => {};
  let identityChanged: (id: typeof threadId) => void = () => {};
  const warnings: string[] = [];
  const owners: Owners = {
    reload: { read: () => ({ dirtyScopes: [], pendingScopes: [], error: null }), subscribe: () => () => {} },
    catalogue: { getFacts: () => ({ revision: 0, phase: "pending", failure: null, catalogue: null, locations: null }),
      subscribe: () => () => {} },
    identities: { findThread: () => null, resolve: async () => null,
      subscribe: listener => { identityChanged = listener; return () => {}; } },
    threads: {
      peekProject: () => null, readProject: async projectId => sidebar(projectId),
      peekProjectSummary: () => null, getProjectThreadSummary: async () => { throw new Error("Unexpected summary read."); },
      readWorkspaceThread: async () => { throw new Error("Unexpected thread read."); },
      subscribeProjects: listener => { projectChanged = listener; return () => {}; },
    },
    projects: { getCurrentUpdate: () => null, observe: () => () => {} },
    publish: (client, value, change) => {
      updates.push({ client, value, change });
      for (const listener of [...listeners]) listener();
    },
    log: entry => warnings.push(formatProcessLog(entry)), cooperate: async () => {},
    ...overrides,
  };
  const owner = new WorkbenchWorkspaceObservationController(owners);
  context.after(() => owner.dispose());
  return { owner, owners, updates, warnings,
    projectChanged: (projectId: ProjectId) => projectChanged(projectId),
    identityChanged: () => identityChanged(threadId),
    observe: (query: DaemonWorkspaceQuery, id = randomUUID(), generation = 1, connectionId = "connection") =>
      owner.observe({ id: connectionId }, connectionId, { subscriptionId: id, generation, query }),
    wait: (predicate: (value: DaemonWorkspaceObservation) => boolean) => new Promise<DaemonWorkspaceObservation>(resolve => {
      const changed = () => {
        const latest = updates.find(update => predicate(update.value));
        if (!latest) return;
        listeners.delete(changed); resolve(latest.value);
      };
      listeners.add(changed); changed();
    }),
  };
}

test("file observations publish scoped failure facts and release replaced demand", context => {
  let fact: ProjectFileFact = { phase: "pending", failure: null, data: null };
  let changed = () => {};
  const released: string[] = [];
  const f = fixture(context, { files: {
    observe: (_projectId, path, listener) => {
      changed = listener;
      return { read: () => fact, release: () => { released.push(path); } };
    },
  } });
  const id = randomUUID();
  f.observe({ kind: "projectFile", projectId: a, path: "first.md" }, id);
  fact = { phase: "current", failure: null, data: {
    projectId: a, path: "first.md", content: "first", headContent: null,
    mtimeMs: 1, updatedAt: new Date(1).toISOString(), changeSummary: null,
  } };
  changed();
  fact = { ...fact, phase: "stale", failure: "temporarily unavailable" };
  changed();
  const latest = f.updates.at(-1)!.value;
  assert.equal(latest.kind, "projectFile");
  if (latest.kind !== "projectFile") return;
  assert.equal(latest.phase, "stale");
  assert.equal(latest.data?.content, "first");
  f.observe({ kind: "projectFile", projectId: b, path: "second.md" }, id, 2);
  assert.deepEqual(released, ["first.md"]);
  f.owner.release("connection", { subscriptionId: id, generation: 2 });
  assert.deepEqual(released, ["first.md", "second.md"]);
});

test("only explicit selected projects drive update demand across apps and release", context => {
  const reader: { read: ((projectId: ProjectId) => boolean) | null } = { read: null };
  const demands: boolean[] = [];
  const otherId = randomUUID();
  const f = fixture(context, { installationUpdate: {
    read: () => ({ state: "current", reason: null, upstream: "origin/main", behind: 0, ahead: 0,
      conflicts: [], lockfileChanged: false, checkedAt: 1, projectId: a, failure: null }),
    subscribe: () => () => {},
    trackProjectDemand: read => {
      reader.read = read;
      return { refresh: () => demands.push(read(a)), release: () => { reader.read = null; } };
    },
  } });
  f.observe({ kind: "projectTree", projectId: a });
  f.observe({ kind: "projectThreads", projectIds: [a] });
  const other = f.observe({ kind: "projectSelection", projectIds: [b] }, otherId);
  assert.equal(reader.read?.(a), false);
  const first = f.observe({ kind: "projectSelection", projectIds: [a] }, randomUUID(), 1, "first");
  assert.equal(demands.at(-1), true);
  f.owner.retarget("first", { subscriptionId: first.subscriptionId, generation: 1,
    query: { kind: "projectSelection", projectIds: [a, b] } });
  assert.equal(demands.at(-1), true);
  const second = f.observe({ kind: "projectSelection", projectIds: [a, b] }, randomUUID(), 1, "second");
  f.owner.release("first", { subscriptionId: first.subscriptionId, generation: first.generation });
  assert.equal(reader.read?.(a), true);
  f.owner.disconnect("second");
  assert.equal(demands.at(-1), false);
  f.observe({ kind: "projectSelection", projectIds: [a] }, otherId, 2);
  f.owner.release("connection", { subscriptionId: other.subscriptionId, generation: other.generation });
  assert.equal(reader.read?.(a), true);
  f.owner.release("second", { subscriptionId: second.subscriptionId, generation: second.generation });
  assert.equal(reader.read?.(a), true);
  f.owner.dispose();
  assert.equal(reader.read, null);
});

test("installation changes publish typed deltas only to update observers and release their owner", context => {
  let current: InstallationUpdate = {
    state: "current", reason: null, upstream: "origin/main", behind: 0, ahead: 0,
    conflicts: [], lockfileChanged: false, checkedAt: 1, projectId: a, failure: null,
  };
  let changed!: () => void;
  let released = 0;
  const f = fixture(context, { installationUpdate: {
    read: () => current,
    subscribe: listener => { changed = listener; return () => { released++; }; },
    trackProjectDemand: () => ({ refresh: () => {}, release: () => {} }),
  } });
  const initial = f.observe({ kind: "update" });
  f.observe({ kind: "runtime" });
  assert.equal(initial.kind, "update");
  if (initial.kind !== "update") throw new Error("Expected installation observation");
  assert.deepEqual(initial.data, current);
  current = { ...current, state: "available", behind: 1, checkedAt: 2 };
  changed();
  assert.equal(f.updates.length, 1);
  const pushed = f.updates[0]!;
  assert.equal(pushed.value.kind, "update");
  assert.ok(pushed.change);
  assert.deepEqual(follow(initial, pushed.change.delta, daemonObservationShape("update")), {
    ...pushed.value, revision: initial.revision,
  });
  f.owner.dispose();
  assert.equal(released, 1);
  changed();
  assert.equal(f.updates.length, 1);
});

type ThreadOverrides = Partial<Omit<Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }>, "lifecycle" | "pendingQuestionnaire">>;
const thread = (index: number, overrides: ThreadOverrides = {}): WorkbenchThreadSidebarEntry => ({
  entryKind: "thread", title: `Thread ${index} with a realistic title`, activityAt: 1_000 + index,
  provider: "codex", threadId: WorkbenchThreadIdSchema.parse(`${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`),
  metadata: { archived: false, pinned: false, snoozed: false },
  lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false }, waitingOnThreads: [],
  ...overrides,
});

test("one thread tick in a 1,000-row project publishes one small delta that names the thread", async context => {
  let current: WorkbenchThreadSidebarSnapshot = { ...sidebar(a), entries: Array.from({ length: 1_000 }, (_, index) => thread(index)) };
  const f = fixture(context);
  f.owners.threads.peekProject = () => current;
  f.owners.threads.readProject = async () => current;
  const first = f.observe({ kind: "projectThreads", projectIds: [a] });
  assert.equal(first.phase, "current");
  assert.equal(f.updates.length, 0, "The first value travels as the observe result, never as a push");
  current = { ...current, revision: 2,
    entries: current.entries.map((entry, index) => index === 500 && entry.entryKind === "thread" ? { ...entry, activityAt: 99_999 } : entry) };
  f.projectChanged(a);
  await f.wait(value => value.revision > first.revision);
  const [update] = f.updates;
  assert.ok(update?.change, "Every change after the first value is a delta");
  assert.ok(JSON.stringify(update.change.delta).length < 2_048, JSON.stringify(update.change.delta).slice(0, 300));
  assert.match(describeObservationDelta(update.change.delta), /00000500: activityAt/u);
  assert.deepEqual({ ...follow(first, update.change.delta, daemonObservationShape("projectThreads")), revision: update.value.revision },
    update.value);
});

test("retargeting selected project rows keeps rows already held and ships only the change as a delta", async context => {
  const f = fixture(context);
  const rows = { [a]: { ...sidebar(a), entries: [thread(0)] }, [b]: { ...sidebar(b), entries: [thread(1)] } };
  let loaded = new Set<ProjectId>([a]);
  f.owners.threads.peekProject = projectId => loaded.has(projectId) ? rows[projectId as "a" | "b"] : null;
  f.owners.threads.readProject = async projectId => { loaded = new Set([...loaded, projectId]); return rows[projectId as "a" | "b"]; };
  const first = f.observe({ kind: "projectThreads", projectIds: [a] });
  assert.equal(first.phase, "current");
  f.owner.retarget("connection", { subscriptionId: first.subscriptionId, generation: 1,
    query: { kind: "projectThreads", projectIds: [a, b] } });
  const grown = await f.wait(value => value.subscriptionId === first.subscriptionId && value.phase === "current"
    && value.kind === "projectThreads" && value.projects.length === 2);
  assert.ok(f.updates.every(update => update.change), "a retarget publishes deltas, never a fresh value");
  assert.doesNotMatch(JSON.stringify(f.updates.map(update => update.change?.delta)), /Thread 0 with/u,
    "rows the observer already holds are not resent");
  assert.ok(grown.kind === "projectThreads");
  assert.deepEqual(grown.projects.map(project => project.sidebar?.entries[0]?.title),
    ["Thread 0 with a realistic title", "Thread 1 with a realistic title"]);
  f.owner.retarget("connection", { subscriptionId: first.subscriptionId, generation: 1,
    query: { kind: "projectThreads", projectIds: [b] } });
  const shrunk = f.updates.at(-1)!.value;
  assert.ok(shrunk.kind === "projectThreads");
  assert.deepEqual(shrunk.projects.map(project => project.projectId), [b]);
});

test("lean rows leave out archived threads and their subagents but count them", context => {
  const archived = thread(1, { metadata: { archived: true, pinned: false, snoozed: false } });
  const child: WorkbenchThreadSidebarEntry = {
    entryKind: "subagent", title: "child", activityAt: 5, createdAt: 5, updatedAt: 5, cwd: "C:/a", directSubagentIndex: 0,
    provider: "codex", threadId: WorkbenchThreadIdSchema.parse("00000002-0000-4000-8000-000000000000"),
    lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false }, name: "child",
    parentThreadId: archived.entryKind === "thread" ? archived.threadId : threadId,
    pinned: false, profileId: "", profileName: "", projectId: a,
  };
  const project = { ...sidebar(a), entries: [thread(0, { questionnaireHistory: [], previousTitles: [{ title: "old", usedAt: 1 }] }), archived, child] };
  const lean = fixture(context);
  lean.owners.threads.peekProject = () => project;
  const value = lean.observe({ kind: "projectThreads", projectIds: [a] });
  assert.ok(value.kind === "projectThreads");
  const rows = value.projects[0]?.sidebar;
  assert.deepEqual(rows?.entries.map(entry => entry.title), ["Thread 0 with a realistic title"]);
  assert.ok(rows && "archivedCount" in rows && rows.archivedCount === 1);
  assert.equal("previousTitles" in rows.entries[0]!, false);
});

test("thread summary reads and announcements publish one delta per task", async context => {
  const entries = [thread(0), thread(1)].map(entry => {
    if (entry.entryKind !== "thread") throw new Error("Expected thread fixture.");
    return entry;
  });
  const summaries = new Map(entries.map(entry => [
    entry.threadId as string,
    { projectId: a, summary: createThreadSummary(entry, {}) },
  ]));
  const known = new Set<string>();
  let announce: (threadId: string) => void = () => {};
  const f = fixture(context, { summaries: {
    peek: threadId => known.has(threadId) ? summaries.get(threadId) ?? null : null,
    read: async threadId => { known.add(threadId); return summaries.get(threadId) ?? null; },
    subscribe: listener => { announce = listener; return () => {}; },
  } });
  const threadIds = entries.map(entry => entry.threadId);
  const opened = f.observe({ kind: "threadSummaries", threadIds: threadIds.map(id => ThreadReferenceSchema.parse(id)) });
  assert.equal(opened.phase, "pending");
  const loaded = await f.wait(value => value.subscriptionId === opened.subscriptionId && value.phase === "current");
  assert.ok(loaded.kind === "threadSummaries");
  assert.equal(f.updates.filter(update => update.value.subscriptionId === opened.subscriptionId).length, 1,
    "reads settling together publish one batch");

  for (const [index, entry] of entries.entries()) {
    summaries.set(entry.threadId, {
      projectId: a, summary: createThreadSummary(entry, { requiredTodoCount: index + 1 }),
    });
    announce(entry.threadId);
  }
  const changed = await f.wait(value => value.subscriptionId === opened.subscriptionId && value.revision > loaded.revision);
  assert.ok(changed.kind === "threadSummaries");
  assert.equal(f.updates.filter(update => update.value.subscriptionId === opened.subscriptionId).length, 2,
    "synchronous announcements publish one later batch");
  assert.deepEqual(threadIds.map(id => changed.summaries[id]?.summary.facts.requiredTodoCount), [1, 2]);

  announce(threadIds[0]!);
  f.owner.retarget("connection", {
    subscriptionId: opened.subscriptionId, generation: opened.generation,
    query: { kind: "threadSummaries", threadIds: [ThreadReferenceSchema.parse(threadIds[1])] },
  });
  await Promise.resolve();
  const retargeted = f.updates.at(-1)!.value;
  assert.ok(retargeted.kind === "threadSummaries");
  assert.deepEqual(Object.keys(retargeted.summaries), [threadIds[1]]);
  assert.equal(f.updates.filter(update => update.value.subscriptionId === opened.subscriptionId).length, 3,
    "retargeting clears an obsolete queued summary without another publication");
});

test("thread summary reads settling across separate tasks still publish one batch", async context => {
  const entries = [thread(0), thread(1), thread(2)].map(entry => {
    if (entry.entryKind !== "thread") throw new Error("Expected thread fixture.");
    return entry;
  });
  const reads = new Map<string, (value: null) => void>();
  const f = fixture(context, { summaries: {
    peek: () => null,
    // Threads another daemon owns resolve one owner lookup at a time.
    read: threadId => new Promise(resolve => { reads.set(threadId, resolve); }),
    subscribe: () => () => {},
  } });
  const threadIds = entries.map(entry => entry.threadId);
  const opened = f.observe({ kind: "threadSummaries", threadIds: threadIds.map(id => ThreadReferenceSchema.parse(id)) });
  const published = () => f.updates.filter(update => update.value.subscriptionId === opened.subscriptionId);
  for (const threadId of threadIds) {
    reads.get(threadId)!(null);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  const settled = await f.wait(value => value.subscriptionId === opened.subscriptionId && value.phase === "current");
  assert.ok(settled.kind === "threadSummaries");
  assert.deepEqual(threadIds.map(id => settled.summaries[id]), [null, null, null]);
  assert.equal(published().length, 1, "unknown threads answer in one delta, not one per thread");
});

test("a thread summary batch reads unknown threads, retargets as deltas, and follows summary changes", async context => {
  const [first, second] = [thread(0), thread(1)];
  if (first.entryKind !== "thread" || second.entryKind !== "thread") throw new Error("Expected thread fixtures.");
  const summaries = new Map([first, second].map(entry => [entry.threadId as string, { projectId: a, summary: createThreadSummary(entry, {}) }]));
  const known = new Set<string>();
  let announce: (threadId: string) => void = () => {};
  const f = fixture(context, { summaries: {
    peek: threadId => known.has(threadId) ? summaries.get(threadId) ?? null : null,
    read: async threadId => { known.add(threadId); return summaries.get(threadId) ?? null; },
    subscribe: listener => { announce = listener; return () => {}; },
  } });
  const [firstId, secondId] = [first.threadId, second.threadId];
  const opened = f.observe({ kind: "threadSummaries", threadIds: [ThreadReferenceSchema.parse(firstId)] });
  assert.equal(opened.phase, "pending");
  const loaded = await f.wait(value => value.kind === "threadSummaries" && value.phase === "current");
  assert.ok(loaded.kind === "threadSummaries");
  assert.deepEqual(Object.keys(loaded.summaries), [firstId]);

  const retarget = (threadIds: string[]) => f.owner.retarget("connection", {
    subscriptionId: opened.subscriptionId, generation: opened.generation,
    query: { kind: "threadSummaries", threadIds: threadIds.map(id => ThreadReferenceSchema.parse(id)) },
  });
  retarget([firstId, secondId]);
  const grown = await f.wait(value => value.kind === "threadSummaries" && secondId in value.summaries);
  assert.ok(grown.kind === "threadSummaries" && f.updates.at(-1)?.change, "a retarget publishes a delta, never a fresh value");
  assert.equal(grown.summaries[firstId], loaded.summaries[firstId], "kept threads keep their value");

  // An id patch lands on the ids the batch already holds.
  f.owner.retarget("connection", { subscriptionId: opened.subscriptionId, generation: opened.generation,
    patch: { kind: "threadSummaries", add: [], remove: [ThreadReferenceSchema.parse(firstId)] } });
  const shrunk = f.updates.at(-1)!.value;
  assert.ok(shrunk.kind === "threadSummaries");
  assert.deepEqual(Object.keys(shrunk.summaries), [secondId]);

  summaries.set(secondId, { projectId: a, summary: createThreadSummary(second, { requiredTodoCount: 4 }) });
  announce(secondId);
  const counted = await f.wait(value => value.subscriptionId === opened.subscriptionId && value.revision > shrunk.revision);
  assert.ok(counted.kind === "threadSummaries");
  assert.equal(counted.summaries[secondId]?.projectId, a);
  assert.deepEqual(counted.summaries[secondId]?.summary.facts, { requiredTodoCount: 4 });

  const placement = f.observe({ kind: "projectPlacement" });
  assert.throws(() => f.owner.retarget("connection", {
    subscriptionId: placement.subscriptionId, generation: placement.generation, query: { kind: "projectPlacement" },
  }), /Only thread summary batches/u);
});

function indexedSummaries(context: TestContext) {
  const entries = Array.from({ length: 20 }, (_, index) => thread(index)).map(entry => {
    if (entry.entryKind !== "thread") throw new Error("Expected thread fixture.");
    return entry;
  });
  const firstIds = entries.slice(0, -1).map(entry => ThreadReferenceSchema.parse(entry.threadId));
  const otherId = ThreadReferenceSchema.parse(entries.at(-1)!.threadId);
  const held = Promise.withResolvers<WorkbenchThreadSidebarSnapshot>();
  const entered = Promise.withResolvers<void>();
  const reads: ProjectId[] = [];
  let queue = Promise.resolve();
  const index = new WorkbenchThreadSummaryIndex({
    resolveProject: async id => id === otherId ? b : a,
    peekProject: () => null,
    readProject: projectId => {
      reads.push(projectId);
      if (projectId === b) return Promise.resolve({ ...sidebar(b), entries: entries.slice(-1) });
      const read = queue.then(() => { entered.resolve(); return held.promise; });
      queue = read.then(() => {});
      return read;
    },
    subscribeProjects: () => () => {},
    seedFacts: async () => new Map(),
    log: entry => { throw new Error(entry.subject); },
  });
  context.after(() => index.dispose());
  const f = fixture(context, { summaries: index });
  return { ...f, index, firstIds, otherId, reads, entered,
    finish: () => { held.resolve({ ...sidebar(a), entries: entries.slice(0, -1) }); } };
}

test("real summary reads publish one cold project batch while another project remains independent", async context => {
  const f = indexedSummaries(context);
  const opened = f.observe({ kind: "threadSummaries", threadIds: [...f.firstIds, f.otherId] });
  await f.entered.promise;
  const partial = await f.wait(value => value.kind === "threadSummaries" && Boolean(value.summaries[f.otherId]));
  assert.equal(partial.phase, "pending");
  f.finish();
  const complete = await f.wait(value => value.subscriptionId === opened.subscriptionId && value.phase === "current");
  assert.ok(complete.kind === "threadSummaries");
  assert.deepEqual(new Set(Object.keys(complete.summaries)), new Set([...f.firstIds, f.otherId]));
  assert.equal(f.updates.length, 2, "each independently ready project publishes its summaries together");
  assert.deepEqual(f.reads, [a, b]);
  let applied = opened;
  for (const update of f.updates) {
    assert.ok(update.change);
    applied = { ...follow(applied, update.change.delta, daemonObservationShape("threadSummaries")),
      revision: update.value.revision } as DaemonWorkspaceObservation;
  }
  assert.deepEqual(applied, complete);
});

test("retargeting or disconnecting during a real summary read never restores departed threads", async context => {
  const f = indexedSummaries(context);
  const opened = f.observe({ kind: "threadSummaries", threadIds: f.firstIds });
  const departed = f.observe({ kind: "threadSummaries", threadIds: f.firstIds }, randomUUID(), 1, "departed");
  await f.entered.promise;
  f.owner.retarget("connection", {
    subscriptionId: opened.subscriptionId, generation: opened.generation,
    query: { kind: "threadSummaries", threadIds: [f.otherId] },
  });
  const retargeted = await f.wait(value => value.subscriptionId === opened.subscriptionId && value.phase === "current");
  f.owner.disconnect("departed");
  const retainedRead = f.index.read(f.firstIds[0]!);
  f.finish();
  await retainedRead;
  await Promise.resolve();
  assert.ok(retargeted.kind === "threadSummaries");
  assert.deepEqual(Object.keys(retargeted.summaries), [f.otherId]);
  assert.equal(f.updates.some(update => update.value.subscriptionId === departed.subscriptionId), false);
  assert.equal(f.updates.at(-1)?.value, retargeted);
});

test("one held project read does not block a different caller's selected project", async context => {
  const f = fixture(context);
  const held = Promise.withResolvers<WorkbenchThreadSidebarSnapshot>();
  const entered = Promise.withResolvers<void>();
  f.owners.threads.readProject = async projectId => {
    if (projectId === a) { entered.resolve(); return held.promise; }
    return sidebar(projectId);
  };
  const first = f.observe({ kind: "projectThreads", projectIds: [a] }, randomUUID(), 1, "first");
  assert.equal(first.phase, "pending");
  await entered.promise;
  const second = f.observe({ kind: "projectThreads", projectIds: [b] }, randomUUID(), 1, "second");
  await f.wait(value => value.subscriptionId === second.subscriptionId && value.phase === "current");
  assert.equal(f.updates.some(update => update.value.subscriptionId === first.subscriptionId && update.value.phase === "current"), false);
  f.owner.disconnect("second");
  held.resolve(sidebar(a));
  await f.wait(value => value.subscriptionId === first.subscriptionId && value.phase === "current");
  assert.equal(f.owner.captureInterests().length, 1);
});

test("replacing an observation fences its pending result and old releases cannot close the replacement", async context => {
  const f = fixture(context);
  const held = Promise.withResolvers<WorkbenchThreadSidebarSnapshot>();
  const entered = Promise.withResolvers<void>();
  f.owners.threads.readProject = async projectId => {
    if (projectId === a) { entered.resolve(); return held.promise; }
    return sidebar(projectId);
  };
  const id = randomUUID();
  f.observe({ kind: "projectThreads", projectIds: [a] }, id);
  await entered.promise;
  f.observe({ kind: "projectThreads", projectIds: [b] }, id, 2);
  f.owner.release("connection", { subscriptionId: id, generation: 1 });
  await f.wait(value => value.generation === 2 && value.phase === "current");
  held.resolve(sidebar(a));
  await held.promise;
  assert.equal(f.updates.some(update => update.value.generation === 1 && update.value.phase === "current"), false);
  assert.equal(f.owner.captureInterests()[0]?.request.generation, 2);
});

test("two tree observations release only their own subscriptions", context => {
  const stops: ProjectId[] = [];
  const f = fixture(context, { projects: {
    getCurrentUpdate: () => null,
    observe: projectId => () => { stops.push(ProjectIdSchema.parse(projectId)); },
  } });
  const first = f.observe({ kind: "projectTree", projectId: a }, randomUUID(), 1, "first");
  f.observe({ kind: "projectTree", projectId: b }, randomUUID(), 1, "second");
  f.owner.release("first", { subscriptionId: first.subscriptionId, generation: first.generation });
  assert.deepEqual(stops, [a]);
  assert.equal(f.owner.captureInterests().length, 1);
  f.owner.dispose();
  assert.deepEqual(stops, [a, b]);
});

test("a working-tree summary rereads only when changed paths or claims move, never on thread activity", async context => {
  let reads = 0;
  let dirty = true;
  let publishTree!: (update: Parameters<Parameters<Owners["projects"]["observe"]>[1]>[0]) => void;
  let current: WorkbenchThreadSidebarSnapshot = { ...sidebar(a), entries: [thread(1)] };
  const tree = (paths: string[]) => ({ projectId: a, revision: 1, updateKind: "project" as const, snapshot: {
    projectId: a, root: "C:/a", rootPath: "C:/a", roots: [], workbenchStorageRootPath: "C:/a/.workbench", tree: [],
    changes: Object.fromEntries(paths.map(path => [path, { additions: 1, deletions: 0 }])),
  } });
  let stopped = 0;
  const f = fixture(context, {
    projects: { getCurrentUpdate: () => tree(["a.ts"]), observe: (_projectId, publish) => {
      publishTree = publish;
      publish(tree(["a.ts"]));
      return () => { stopped++; };
    } },
    workingTree: { summary: async () => { reads++; return { repositories: [{ rootId: "r", label: "a", dirty }], errors: [] }; } },
  });
  f.owners.threads.peekProject = () => current;
  const opened = f.observe({ kind: "workingTreeSummary", projectId: a });
  await f.wait(value => value.kind === "workingTreeSummary" && value.summary !== null);
  assert.equal(reads, 1, "opening reads once, even though the tree publishes its current value on subscribe");
  current = { ...current, entries: [thread(1, { activityAt: 99_999 })] };
  f.projectChanged(a);
  publishTree({ ...tree(["a.ts"]), revision: 2 });
  await Promise.resolve();
  assert.equal(reads, 1, "thread activity and tree-only changes publish nothing and read nothing");
  dirty = false;
  current = { ...current, entries: [thread(1, { gitArc: {
    phase: "active", checkpointCommit: "a".repeat(40), intentDescription: "", intentName: "arc", claimedPaths: ["a.ts"],
    stashedPaths: [], proposals: [], updatedAt: "now",
  } })] };
  f.projectChanged(a);
  await f.wait(value => value.kind === "workingTreeSummary" && value.summary?.repositories[0]?.dirty === false);
  assert.equal(reads, 2, "a claim change rereads");
  publishTree(tree(["a.ts", "b.ts"]));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 3, "a new changed path rereads");
  f.owner.release("connection", { subscriptionId: opened.subscriptionId, generation: opened.generation });
  assert.equal(stopped, 1);
});

test("identity admission during a pending lookup is visible even if that lookup returns absence", async context => {
  const f = fixture(context);
  const read = Promise.withResolvers<WorkbenchThreadIdentityRecord | null>();
  let admitted: WorkbenchThreadIdentityRecord | null = null;
  f.owners.identities.findThread = () => admitted;
  f.owners.identities.resolve = () => read.promise;
  f.observe({ kind: "threadIdentity", threadId: ThreadReferenceSchema.parse(threadId) });
  admitted = { threadId, projectId: a, projectRoot: "C:/a", bindings: [{
    harness: "codex", nativeLocation: "C:/a", nativeThreadId: NativeThreadIdSchema.parse("native"),
    pending: false, turnIndex: null,
  }] };
  f.identityChanged();
  read.resolve(null);
  const value = await f.wait(value => value.kind === "threadIdentity" && value.phase === "current");
  assert.equal(value.kind === "threadIdentity" ? value.identity?.threadId : null, threadId);
});

test("a thread family's runtime is one batched read, and releasing during it publishes nothing", async context => {
  const entries = [thread(0), thread(1), thread(2)];
  const firstRead = Promise.withResolvers<void>();
  const heldRuntime = Promise.withResolvers<ReadonlyMap<string, { tokenUsage: null; autoCompactCause: null }>>();
  const runtimeReads: string[][] = [];
  const f = fixture(context, { runtime: {
    readMany: async requested => {
      runtimeReads.push(requested.map(entry => entry.threadId));
      firstRead.resolve();
      return heldRuntime.promise;
    },
    readTokenUsage: async () => null,
    subscribe: () => () => {},
  } });
  f.owners.identities.findThread = () => ({ threadId, projectId: a, projectRoot: "C:/a", bindings: [] });
  f.owners.threads.readWorkspaceThread = async request => ({
    entries, error: null, freshness: "fresh", projectId: a, revision: 1, subscriptionId: request.subscriptionId,
    target: { kind: "provider", threadId, harness: "codex" }, updateKind: "threadObservation", version: 2,
  });
  const observation = f.observe({ kind: "thread", projectId: a, threadId: ThreadReferenceSchema.parse(threadId) });
  await firstRead.promise;
  assert.deepEqual(runtimeReads, [entries.map(entry => entry.entryKind === "draft" ? "" : entry.threadId)]);
  f.owner.release("connection", { subscriptionId: observation.subscriptionId, generation: observation.generation });
  heldRuntime.resolve(new Map());
  await heldRuntime.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtimeReads.length, 1);
  assert.equal(f.updates.some(update => update.value.kind === "thread" && update.value.phase === "current"), false);
});

test("thread observers get the family without questionnaire history, which has its own paged read", async context => {
  const history = [WorkbenchQuestionnaireHistoryEntrySchema.parse({
    itemId: null, requestKey: "asked", turnId: "turn", threadId, resolvedAt: 1,
    insertAfterItemId: null, insertAfterItemIndex: null, response: { answers: {} },
    request: { id: "asked", submitLabel: "", summary: "", title: "",
      questions: [{ allowOther: false, header: "", id: "q", isSecret: false, options: [], question: "?" }] },
  })];
  const entries = [thread(0, { questionnaireHistory: history }), thread(1)];
  const f = fixture(context, { runtime: { readMany: async () => new Map(), readTokenUsage: async () => null, subscribe: () => () => {} } });
  f.owners.identities.findThread = () => ({ threadId, projectId: a, projectRoot: "C:/a", bindings: [] });
  f.owners.threads.readWorkspaceThread = async request => ({
    entries, error: null, freshness: "fresh", projectId: a, revision: 1, subscriptionId: request.subscriptionId,
    target: { kind: "provider", threadId, harness: "codex" }, updateKind: "threadObservation", version: 2,
  });
  const observation = f.observe({ kind: "thread", projectId: a, threadId: ThreadReferenceSchema.parse(threadId) });
  const current = await f.wait(value => value.subscriptionId === observation.subscriptionId && value.phase === "current");
  assert.ok(current.kind === "thread" && current.data);
  assert.deepEqual(current.data.entries.map(entry => entry.title), entries.map(entry => entry.title));
  assert.ok(current.data.entries.every(entry => !("questionnaireHistory" in entry)));
});

test("a failed refresh retains previous rows and waits for a new fact instead of retrying itself", async context => {
  const f = fixture(context);
  let reads = 0;
  f.owners.threads.readProject = async projectId => {
    if (++reads > 1) throw new Error("storage unavailable");
    return sidebar(projectId);
  };
  const observation = f.observe({ kind: "projectThreads", projectIds: [a] });
  await f.wait(value => value.subscriptionId === observation.subscriptionId && value.phase === "current");
  f.projectChanged(a);
  const failed = await f.wait(value => value.subscriptionId === observation.subscriptionId && value.phase === "stale");
  assert.equal(failed.kind === "projectThreads" ? failed.projects[0]?.sidebar?.projectId : null, a);
  assert.match(failed.failure ?? "", /storage unavailable/);
  assert.equal(reads, 2);
  assert.equal(f.warnings.length, 1);
});

test("placement observation tracks settled unarchived work without publishing thread rows", async context => {
  const f = fixture(context);
  f.owners.catalogue.getFacts = () => ({
    revision: 1, phase: "current", failure: null, locations: null,
    catalogue: { data: [{ id: a, kind: "git", name: "a", rootPath: "C:/a",
      relativePath: "a", lastCommitTimeMs: null, roots: [] }], aliases: [], rootPath: "" },
  });
  const settled = {
    activityAt: 1, entryKind: "thread" as const,
    provider: "codex" as const, threadId,
    lifecycle: { kind: "completed" as const, reason: "providerInactive" as const, settled: true },
    metadata: { archived: false, pinned: false, snoozed: false }, title: "Settled",
  };
  let archived = false;
  f.owners.threads.readProject = async projectId => ({
    ...sidebar(projectId), entries: [{ ...settled,
      metadata: archived
        ? { archived: true as const, pinned: false as const, snoozed: false as const }
        : { archived: false as const, pinned: false as const, snoozed: false as const } }],
  });
  const observation = f.observe({ kind: "projectPlacement" });
  const first = await f.wait(value => value.subscriptionId === observation.subscriptionId
    && value.kind === "projectPlacement" && value.projects[0]?.hasUnarchivedWork === true);
  assert.equal(first.kind === "projectPlacement" ? first.projects[0]?.hasUnarchivedWork : null, true);
  archived = true;
  f.projectChanged(a);
  const next = await f.wait(value => value.subscriptionId === observation.subscriptionId
    && value.kind === "projectPlacement" && value.projects[0]?.hasUnarchivedWork === false);
  assert.equal(next.kind === "projectPlacement" ? next.projects[0]?.hasUnarchivedWork : null, false);
});

test("placement read failure retains the last usable project fact and surfaces the failure", async context => {
  const f = fixture(context);
  f.owners.catalogue.getFacts = () => ({
    revision: 1, phase: "current", failure: null, locations: null,
    catalogue: { data: [{ id: a, kind: "git", name: "a", rootPath: "C:/a",
      relativePath: "a", lastCommitTimeMs: null, roots: [] }], aliases: [], rootPath: "" },
  });
  let reads = 0;
  f.owners.threads.readProject = async projectId => {
    if (++reads > 1) throw new Error("placement storage unavailable");
    return { ...sidebar(projectId), entries: [{
      activityAt: 1, entryKind: "thread",
      provider: "codex", threadId,
      lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
      metadata: { archived: false, pinned: false, snoozed: false }, title: "Settled",
    }] };
  };
  const observation = f.observe({ kind: "projectPlacement" });
  await f.wait(value => value.subscriptionId === observation.subscriptionId
    && value.kind === "projectPlacement" && value.phase === "current");
  f.projectChanged(a);
  const failed = await f.wait(value => value.subscriptionId === observation.subscriptionId
    && value.kind === "projectPlacement" && value.phase === "stale");
  assert.equal(failed.kind === "projectPlacement" ? failed.projects[0]?.hasUnarchivedWork : null, true);
  assert.match(failed.failure ?? "", /placement storage unavailable/u);
  assert.equal(f.warnings.length, 1);
});

test("canonical project publications refresh an observation opened through a retained alias", async context => {
  const f = fixture(context);
  f.owners.catalogue.getFacts = () => ({ revision: 1, phase: "current", failure: null, locations: null,
    catalogue: { data: [], aliases: [{ alias: b, projectId: a }], rootPath: "" } });
  let reads = 0;
  // A revision bump alone is not observable; the refreshed read also changes a visible fact.
  f.owners.threads.readProject = async () => ({ ...sidebar(a, ++reads), freshness: reads > 1 ? "partial" as const : "fresh" as const });
  const observation = f.observe({ kind: "projectThreads", projectIds: [b] });
  await f.wait(value => value.subscriptionId === observation.subscriptionId && value.phase === "current");
  f.projectChanged(a);
  const next = await f.wait(value => value.kind === "projectThreads" && value.projects[0]?.sidebar?.revision === 2);
  assert.equal(next.kind === "projectThreads" ? next.projects[0]?.projectId : null, b);
  assert.equal(reads, 2);
});
