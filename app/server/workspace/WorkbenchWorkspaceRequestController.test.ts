/* No production exports. Protect independent app queries, coalescing, daemon stats relay and caller disposal. */
import assert from "node:assert/strict";
import { plainProcessLog } from "workbench-shared/process/process-log";
import test, { type TestContext } from "node:test";
import fs from "node:fs/promises";
import WorkbenchTemporaryDirectory from "../../../shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createEmptyWorkbenchClientStateRows, type WorkbenchClientStateResponse } from "workbench-shared/state/workbench-client-state";
import type { WorkspaceObservation, WorkspaceObservationDelta } from "workbench-shared/workbench/workspace/workspace-observation";
import { DaemonIdSchema, LogicalProjectIdSchema, ProjectIdSchema, ProjectIdentityKeySchema, ThreadReferenceSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import WorkbenchPresentationRepository from "../state/WorkbenchPresentationRepository";
import WorkbenchPresentationController from "../state/WorkbenchPresentationController";
import type { WorkbenchDaemonTranscriptEvent } from "./WorkbenchDaemonSource";
import WorkbenchDaemonSources from "./WorkbenchDaemonSources";
import WorkbenchWorkspaceController from "./WorkbenchWorkspaceController";
import WorkbenchWorkspaceThreads from "./WorkbenchWorkspaceThreads";
import WorkbenchThreadPlacementController from "../state/WorkbenchThreadPlacementController";
import WorkbenchWorkspaceRequestController from "./WorkbenchWorkspaceRequestController";
import { WorkspaceCommandSchema } from "workbench-shared/workbench/workspace/workspace-commands";
import { THREAD_AUTO_COMPACT_DEFAULTS } from "workbench-shared/workbench/settings/thread-auto-compact";
import { EMPTY_WORKBENCH_STATS_FEEDBACK } from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import {
  emptyTranscriptSnapshotRows,
  type WorkbenchTranscriptPrefetchRequest,
  type WorkbenchTranscriptPrefetchResult,
  type WorkbenchTranscriptStreamedParams,
  type WorkbenchTranscriptUpdatedParams,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import { composeWorkbenchTranscriptWindow } from "workbench-shared/workbench/transcript/workbench-transcript-envelope";
import {
  applyTranscriptLayoutPatch, applyTranscriptStructure, type TranscriptLayout, type TranscriptStructureUpdate,
} from "workbench-shared/workbench/transcript/thread-transcript-stream";
import type { WorkbenchTranscriptProjection } from "workbench-shared/workbench/transcript/workbench-transcript-projection";

function transcriptPrefetch(threadId: string, count: number): WorkbenchTranscriptPrefetchResult {
  const turns = [{
    created_at: 1,
    duration_ms: null,
    ended_at: 1,
    harness_id: "codex",
    id: `${threadId}-turn`,
    identity_origin: "workbench" as const,
    native_location: "C:/project",
    native_thread_id: threadId,
    native_turn_id: `${threadId}-turn`,
    started_at: 1,
    state: "completed" as const,
    thread_id: threadId,
    turn_index: 0,
  }];
  const thread = {
    activity_at: 1,
    archived: 0 as const,
    created_at: 1,
    id: threadId,
    identity_origin: "workbench" as const,
    next_turn_index: 1,
    pinned: 0 as const,
    project_id: "project",
    project_root: "C:/project",
    snoozed: 0 as const,
    title: threadId,
    transcript_content_version: 1,
    updated_at: 1,
  };
  const catalog = {
    hasPreviousTurns: false,
    loadedTurnIds: [],
    rows: emptyTranscriptSnapshotRows(),
    thread,
    turns,
  };
  const envelopes = Array.from({ length: count }, (_, index) => {
    const rows = emptyTranscriptSnapshotRows();
    rows.threadItems.push({
      created_at: index,
      id: index + 1,
      item_position: index,
      public_id: `item-${index}`,
      thread_id: threadId,
      turn_id: turns[0]!.id,
      type: "assistantMessage",
      updated_at: index,
    });
    rows.itemIdentities.push({ id: `item-${index}`, thread_id: threadId });
    rows.threadItemAssistantMessages.push({
      item_id: index + 1,
      item_type: "assistantMessage",
      phase: "commentary",
      state: "completed",
      text: `message ${index}`,
    });
    const snapshot = { ...catalog, loadedTurnIds: [turns[0]!.id], rows };
    const value = {
      cursor: { itemId: `item-${index}`, itemPosition: index, turnIndex: 0 },
      itemId: `item-${index}`,
      snapshot,
    };
    return { ...value, retainedBytes: JSON.stringify(value).length * 2 };
  });
  return {
    catalog,
    envelopes,
    hasMore: false,
    retainedBytes: envelopes.reduce((sum, envelope) => sum + envelope.retainedBytes, 0),
  };
}

test("working-tree reads route through the observed folder's daemon and reject missing or unobserved scope", async context => {
  const daemonId = DaemonIdSchema.parse(randomUUID());
  const location = { daemonId, projectId: ProjectIdSchema.parse("observed-folder") };
  const calls: Array<{ method: string; params: object }> = [];
  const summary = { repositories: [], errors: [] };
  const source = {
    available: true,
    request: async (method: string, params: object) => { calls.push({ method, params }); return summary; },
  };
  const f = await fixture(context, { get: id => id === daemonId ? source : undefined });
  const snapshot = f.workspace.getSnapshot();
  context.mock.method(f.workspace, "getSnapshot", () => ({
    ...snapshot,
    observedProjects: [{
      identityKey: ProjectIdentityKeySchema.parse("local:///repo/folder"), registrationFailure: null,
      locations: [{ location, hostname: "remote", project: {
        id: location.projectId, kind: "git" as const, name: "folder", relativePath: "folder",
        rootPath: "/repo/folder", roots: [], lastCommitTimeMs: null,
      } }],
    }],
  }));
  assert.deepEqual(await f.owner.command(WorkspaceCommandSchema.parse({
    method: "git/working-tree/read", scope: { kind: "folder", location },
    params: { projectId: "wrong-project" },
  })), summary);
  assert.deepEqual(calls, [{ method: "git/working-tree/read", params: { projectId: location.projectId } }]);
  await assert.rejects(f.owner.command(WorkspaceCommandSchema.parse({
    method: "git/working-tree/read",
    scope: { kind: "folder", location: { ...location, projectId: ProjectIdSchema.parse("not-observed") } },
    params: { projectId: location.projectId },
  })), /not observed/);
  await assert.rejects(async () => f.owner.command(WorkspaceCommandSchema.parse({
    method: "git/working-tree/read", params: { projectId: location.projectId },
  })));
  assert.equal(calls.length, 1);
});

test("Git arc thread routing canonicalises the owner without forwarding project identity", async context => {
  const daemonId = DaemonIdSchema.parse(randomUUID());
  const projectId = ProjectIdSchema.parse("owner-project");
  const requestedThreadId = ThreadReferenceSchema.parse("provider-thread");
  const threadId = WorkbenchThreadIdSchema.parse(randomUUID());
  const calls: Array<{ method: string; params: object }> = [];
  const result = { conflictedPaths: [], phase: "stashed", stashedPaths: ["src/changed.ts"] };
  const owner = {
    phase: "current" as const,
    identity: { provider: "codex" as const, projectId, threadId },
    location: { daemonId, projectId },
    logicalProjectId: null,
  };
  const f = await fixture(context, undefined, {
    withThread: async (id, action) => {
      assert.equal(id, requestedThreadId);
      return await action({
        request: async (method: string, params: object) => {
          calls.push({ method, params });
          return result;
        },
      } as never, owner);
    },
  });

  assert.deepEqual(await f.owner.command(WorkspaceCommandSchema.parse({
    method: "git/arc/stash",
    params: { cwd: "C:/repo", threadId: requestedThreadId },
  })), result);
  assert.deepEqual(calls, [{
    method: "git/arc/stash",
    params: { cwd: "C:/repo", threadId },
  }]);
});

test("daemon compaction settings route to the selected installation without a project", async context => {
  const daemonId = DaemonIdSchema.parse(randomUUID());
  const calls: Array<{ method: string; params: object }> = [];
  const source = {
    available: true,
    request: async (method: string, params: { provider?: "claude"; settings?: { enabled?: boolean } }) => {
      calls.push({ method, params });
      return { settings: params.provider
        ? { ...THREAD_AUTO_COMPACT_DEFAULTS, [params.provider]: { ...THREAD_AUTO_COMPACT_DEFAULTS[params.provider], ...params.settings } }
        : THREAD_AUTO_COMPACT_DEFAULTS };
    },
  };
  const f = await fixture(context, { get: id => id === daemonId ? source : undefined });
  const scope = { kind: "installation", daemonId };
  assert.deepEqual(await f.owner.command(WorkspaceCommandSchema.parse({
    method: "thread-auto-compact/read", scope, params: {},
  })), { settings: THREAD_AUTO_COMPACT_DEFAULTS });
  const update = { provider: "claude" as const, settings: { enabled: false } };
  assert.deepEqual(await f.owner.command(WorkspaceCommandSchema.parse({
    method: "thread-auto-compact/update", scope, params: update,
  })), { settings: { ...THREAD_AUTO_COMPACT_DEFAULTS, claude: { ...THREAD_AUTO_COMPACT_DEFAULTS.claude, enabled: false } } });
  assert.deepEqual(calls, [
    { method: "thread-auto-compact/read", params: {} },
    { method: "thread-auto-compact/update", params: update },
  ]);
});

function state(revision: number): WorkbenchClientStateResponse {
  return { daemonRegistrationId: "registration", revision, kind: "snapshot", oldestAvailableRevision: 0,
    rows: createEmptyWorkbenchClientStateRows() };
}

test("selected logical projects relay demand to every location and clear it on deselection and disposal", async context => {
  const logicalId = LogicalProjectIdSchema.parse(randomUUID());
  const otherId = LogicalProjectIdSchema.parse(randomUUID());
  const locations = ["one", "two"].map(name => ({
    daemonId: DaemonIdSchema.parse(randomUUID()), projectId: ProjectIdSchema.parse(name),
  }));
  const demands: Array<{ daemonId: string; query: object; released: boolean }> = [];
  let shared = false;
  const sources = locations.map(location => ({
    id: location.daemonId, available: true, observe: (query: object) => {
      if (shared) assert.ok(demands.some(demand => demand.daemonId === location.daemonId && !demand.released));
      const demand = { daemonId: location.daemonId, query, released: false };
      demands.push(demand);
      return { getSnapshot: () => ({ phase: "current", failure: null, value: { kind: "projectSelection" } }),
        retarget: (next: object) => {
          if (shared) throw new Error("Shared observation");
          demand.query = next;
        },
        release: () => { demand.released = true; } };
    },
  }));
  const f = await fixture(context, { get: id => sources.find(source => source.id === id) });
  const snapshot = f.workspace.getSnapshot();
  context.mock.method(f.workspace, "getSnapshot", () => ({ ...snapshot, projects: [logicalId, otherId].map(id => ({
    id, matchKey: id, label: id, locations: locations.map(target => ({
      target: id === logicalId ? target : { ...target, projectId: ProjectIdSchema.parse("unselected") },
      daemonId: target.daemonId, hostname: target.daemonId, name: id, rootPath: `/${id}`, project: null,
    })),
  })) }));
  const subscriptionId = randomUUID();
  const observe = (generation: number, selected: boolean) => f.owner.observe({ subscriptionId, generation,
    query: { kind: "projectSelection", projects: selected ? [{ kind: "logical", projectId: logicalId }] : [] } });
  assert.equal(observe(1, true).phase, "current");
  assert.deepEqual(demands.map(({ daemonId, query }) => ({ daemonId, query })), locations.map(location => ({
    daemonId: location.daemonId, query: { kind: "projectSelection", projectIds: [location.projectId] },
  })));
  f.owner.retarget({ subscriptionId, generation: 1, query: { kind: "projectSelection", projects: [
    { kind: "logical", projectId: logicalId }, { kind: "logical", projectId: otherId },
  ] } });
  assert.equal(demands.length, 2);
  assert.ok(demands.every(demand => !demand.released));
  assert.deepEqual(demands.map(demand => demand.query), locations.map(location => ({
    kind: "projectSelection", projectIds: [location.projectId, "unselected"].sort(),
  })));
  shared = true;
  f.owner.retarget({ subscriptionId, generation: 1,
    query: { kind: "projectSelection", projects: [{ kind: "logical", projectId: logicalId }] } });
  assert.equal(demands.length, 4);
  assert.ok(demands.slice(0, 2).every(demand => demand.released));
  assert.ok(demands.slice(2).every(demand => !demand.released));
  shared = false;
  observe(2, false);
  assert.ok(demands.every(demand => demand.released));
  observe(3, true);
  f.owner.release({ subscriptionId, generation: 2 });
  assert.equal(demands.filter(demand => !demand.released).length, 2);
  f.owner.dispose();
  assert.ok(demands.every(demand => demand.released));
});

test("changing a row selection retargets each daemon's rows in place and reaches the browser as a delta", async context => {
  const logicalId = LogicalProjectIdSchema.parse(randomUUID());
  const otherId = LogicalProjectIdSchema.parse(randomUUID());
  const location = { daemonId: DaemonIdSchema.parse(randomUUID()), projectId: ProjectIdSchema.parse("one") };
  const other = ProjectIdSchema.parse("two");
  const calls: string[] = [];
  const source = {
    id: location.daemonId, available: true, observe: (query: { projectIds: string[] }) => {
      calls.push(`observe ${query.projectIds.join(",")}`);
      return { getSnapshot: () => ({ phase: "pending", failure: null, value: null }),
        retarget: (next: { projectIds: string[] }) => { calls.push(`retarget ${next.projectIds.join(",")}`); },
        release: () => { calls.push("release"); } };
    },
  };
  const f = await fixture(context, { get: id => id === source.id ? source : undefined });
  const snapshot = f.workspace.getSnapshot();
  context.mock.method(f.workspace, "getSnapshot", () => ({ ...snapshot, projects: [logicalId, otherId].map(id => ({
    id, matchKey: id, label: id, locations: [{ target: { ...location, projectId: id === logicalId ? location.projectId : other },
      daemonId: location.daemonId, hostname: "here", name: id, rootPath: `/${id}`, project: null }],
  })) }));
  const subscriptionId = randomUUID();
  f.owner.observe({ subscriptionId, generation: 1,
    query: { kind: "projectThreads", projects: [{ kind: "logical", projectId: logicalId }] } });
  const deltas = f.deltas.length;
  f.owner.retarget({ subscriptionId, generation: 1, query: { kind: "projectThreads", projects: [
    { kind: "logical", projectId: logicalId }, { kind: "logical", projectId: otherId },
  ] } });
  assert.deepEqual(calls, ["observe one", "retarget one,two"]);
  assert.ok(f.deltas.length > deltas, "the browser hears the new selection as a delta on the same subscription");
  assert.equal(f.deltas.at(-1)?.subscriptionId, subscriptionId);
});

test("a new listing waits for every reachable daemon's rows, publishing once, or what it has when the wait runs out", async context => {
  const logicalId = LogicalProjectIdSchema.parse(randomUUID());
  const projectId = ProjectIdSchema.parse("shared");
  const daemons = ["fast", "slow", "offline"].map(() => DaemonIdSchema.parse(randomUUID()));
  const answers = new Map<string, { phase: string; value: object | null }>();
  const listeners = new Map<string, () => void>();
  const answer = (daemonId: string, title: string) => {
    answers.set(daemonId, { phase: "current", value: { kind: "projectThreads", projects: [{ projectId, phase: "current", failure: null,
      sidebar: { projectId, revision: 1, displayOrder: {}, error: null, freshness: "fresh", entries: [{
        activityAt: 1_000, entryKind: "thread", provider: "codex", threadId: WorkbenchThreadIdSchema.parse(`${title}-thread`),
        lifecycle: { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working" } },
        metadata: { archived: false, pinned: false, snoozed: false }, title,
      }] } }] } });
    listeners.get(daemonId)?.();
  };
  // The offline daemon has no source, so nothing waits on it.
  const sources = daemons.slice(0, 2).map(id => ({ id, available: true, observe: (_query: object, listener: () => void) => {
    listeners.set(id, listener);
    return { getSnapshot: () => ({ failure: null, ...answers.get(id) ?? { phase: "pending", value: null } }),
      retarget: () => {}, release: () => {} };
  } }));
  const timers: Array<() => void> = [];
  const open = async () => {
    const f = await fixture(context, { get: id => sources.find(source => source.id === id) }, undefined,
      { delay: (_ms, run) => { timers.push(run); return () => {}; } });
    const snapshot = f.workspace.getSnapshot();
    context.mock.method(f.workspace, "getSnapshot", () => ({ ...snapshot, projects: [{
      id: logicalId, matchKey: logicalId, label: "shared", locations: daemons.map(daemonId => ({ target: { daemonId, projectId },
        daemonId, hostname: daemonId, name: "shared", rootPath: "/shared", project: null })),
    }] }));
    const value = f.owner.observe({ subscriptionId: randomUUID(), generation: 1,
      query: { kind: "projectThreads", projects: [{ kind: "logical", projectId: logicalId }] } });
    return { f, value };
  };
  const titles = (value: WorkspaceObservation) => value.kind === "projectThreads" ? value.data.members.map(member => member.title).sort() : [];

  answer(daemons[0]!, "fast");
  const waited = await open();
  assert.equal(waited.value.phase, "pending", "a partial listing is not shown");
  assert.deepEqual(titles(waited.value), []);
  answer(daemons[1]!, "slow");
  assert.equal(waited.f.deltas.length, 1, "both daemons' rows arrive in one publish");
  assert.deepEqual(titles(waited.f.updates.at(-1)!), ["fast", "slow"]);

  answers.delete(daemons[1]!);
  timers.length = 0;
  const timedOut = await open();
  assert.equal(timedOut.f.deltas.length, 0);
  for (const run of timers) run();
  assert.deepEqual(titles(timedOut.f.updates.at(-1)!), ["fast"], "the wait is bounded");
  answer(daemons[1]!, "slow");
  assert.deepEqual(titles(timedOut.f.updates.at(-1)!), ["fast", "slow"]);
});

test("peer previews route first-three and full-history demand to the selected checkout and release both", async context => {
  const daemonId = DaemonIdSchema.parse(randomUUID());
  const peer = { daemonId: DaemonIdSchema.parse(randomUUID()), projectId: ProjectIdSchema.parse("peer") };
  const location = { daemonId, projectId: ProjectIdSchema.parse("selected") };
  const observed: object[] = [];
  let released = 0;
  const source = { id: daemonId, observe: (query: object) => {
    observed.push(query);
    return { getSnapshot: () => ({ phase: "failed", failure: "Older daemon", value: null }),
      release: () => { released++; } };
  } };
  const f = await fixture(context, { get: id => id === daemonId ? source : undefined });
  for (const all of [false, true]) {
    const subscriptionId = randomUUID();
    const value = f.owner.observe({ subscriptionId, generation: 1,
      query: { kind: "gitPeerCommits", location, peer, branch: "main", action: "pull", all } });
    assert.equal(value.phase, "failed");
    assert.equal(value.failure, "Older daemon");
    assert.equal(value.kind, "gitPeerCommits");
    f.owner.release({ subscriptionId, generation: 1 });
  }
  assert.deepEqual(observed, [false, true].map(all => ({
    kind: "branchCommits", projectId: location.projectId, peer, branch: "main", action: "pull", all,
  })));
  assert.equal(released, 2);
});

test("file demand addresses only its own folder and releases independently of selection", async context => {
  const daemonId = DaemonIdSchema.parse(randomUUID());
  const location = { daemonId, projectId: ProjectIdSchema.parse("file-owner") };
  const observed: object[] = [];
  let released = 0;
  const source = { id: daemonId, observe: (query: object) => {
    observed.push(query);
    return { getSnapshot: () => ({ phase: "failed", failure: "Disconnected", value: null }),
      release: () => { released++; } };
  } };
  const f = await fixture(context, { get: id => id === daemonId ? source : undefined });
  const subscriptionId = randomUUID();
  const result = f.owner.observe({ subscriptionId, generation: 1,
    query: { kind: "projectFile", location, path: "notes.md" } });
  assert.equal(result.phase, "failed");
  assert.deepEqual(observed, [{ kind: "projectFile", projectId: location.projectId, path: "notes.md" }]);
  f.owner.release({ subscriptionId, generation: 1 });
  assert.equal(released, 1);
});

/** `daemons` replaces daemon lookup for the request owner only, standing in for connected sources. */
async function fixture(
  context: TestContext,
  daemons?: { get(daemonId: string): object | undefined; attached?: object; all?(): object[] },
  owners?: Partial<Pick<WorkbenchWorkspaceThreads, "observe" | "withThread">>,
  {
    schedule = queueMicrotask,
    // Listings answer at once unless a test drives the first-rows wait itself.
    delay = (_ms, run) => { run(); return () => {}; },
  }: { schedule?: (run: () => void) => void; delay?: (ms: number, run: () => void) => () => void } = {},
) {
  const temporary = await WorkbenchTemporaryDirectory.create("workspace-request-owner-");
  const directory = temporary.path;
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(directory, "presentation.sqlite3") });
  await repository.start();
  const presentation = new WorkbenchPresentationController(repository);
  const sources = new WorkbenchDaemonSources({ network: {
    daemonSources: () => ({ current: false, attached: null, localOrigin: null, discovery: { refreshing: true, peers: [] } }),
    canAccessPeer: () => null, memberPeer: () => null, subscribe: () => () => {},
  }, knownDaemons: { read: () => [], remember: () => {} }, log: () => {} });
  const warnings: string[] = [];
  const workspace = new WorkbenchWorkspaceController({ sources, presentation, log: entry => warnings.push(plainProcessLog(entry)) });
  const threads = new WorkbenchWorkspaceThreads({ sources, presentation, log: entry => warnings.push(plainProcessLog(entry)) });
  const placements = new WorkbenchThreadPlacementController({ sources, presentation, threads, log: entry => warnings.push(plainProcessLog(entry)) });
  const changes = new Set<() => void>();
  const updates: WorkspaceObservation[] = [];
  const deltas: WorkspaceObservationDelta[] = [];
  const providerEvents: Array<{ method: string; harness: string; daemonId: string }> = [];
  const transcriptEvents: Array<{ kind: string; data: WorkbenchTranscriptUpdatedParams | object }> = [];
  const transcriptListeners = new Set<() => void>();
  const listeners = new Set<() => void>();
  let read: () => Promise<WorkbenchClientStateResponse> = async () => state(0);
  const requestSources = daemons
    ? Object.assign(Object.create(sources) as typeof sources, { get: daemons.get, ...(daemons.all ? { all: daemons.all } : {}) })
    : sources;
  if (daemons?.attached) Object.defineProperty(requestSources, "attached", { value: daemons.attached });
  const owner = new WorkbenchWorkspaceRequestController({
    workspace, presentation,
    threads: owners ? Object.assign(Object.create(threads) as typeof threads, owners) : threads,
    placements,
    sources: requestSources,
    network: { read: () => ({ kind: "network", phase: "pending", failure: null, data: null }), subscribe: () => () => {} },
    runtime: { read: () => null, subscribe: () => () => {} },
    userAvailability: { read: () => ({ away: false }), subscribe: () => () => {} },
    appState: { read: () => read(), subscribe: (_id, listener) => {
      changes.add(listener); return () => { changes.delete(listener); };
    } },
    // Deltas are published after the owner records its new value; tests read that full value.
    publishDelta: delta => {
      deltas.push(delta);
      const value = (owner as unknown as { interests: Map<string, { value: WorkspaceObservation }> }).interests.get(delta.subscriptionId)?.value;
      if (value) updates.push(value);
      for (const listener of [...listeners]) listener();
    },
    publishVoice: () => {},
    publishThreadEvent: (notification, harness, daemonId) => {
      providerEvents.push({ method: notification.method, harness, daemonId });
    },
    publishTranscript: event => {
      transcriptEvents.push(event);
      for (const listener of [...transcriptListeners]) listener();
    },
    log: entry => warnings.push(plainProcessLog(entry)),
    schedule,
    delay,
  });
  context.after(async () => {
    owner.dispose(); placements.dispose(); threads.dispose(); workspace.dispose(); sources.dispose();
    presentation.close(); await repository.close(); await temporary.dispose();
  });
  return { owner, workspace, updates, deltas, providerEvents, transcriptEvents, warnings, changes, sources: requestSources,
    read: (operation: typeof read) => { read = operation; },
    changed: () => { for (const changed of [...changes]) changed(); },
    wait: (predicate: (value: WorkspaceObservation) => boolean) => new Promise<WorkspaceObservation>(resolve => {
      const changed = () => {
        const value = updates.find(predicate);
        if (!value) return;
        listeners.delete(changed); resolve(value);
      };
      listeners.add(changed); changed();
    }),
    waitTranscript: (
      predicate: (value: { kind: string; data: WorkbenchTranscriptUpdatedParams | object }) => boolean,
    ) => new Promise<{ kind: string; data: WorkbenchTranscriptUpdatedParams | object }>(resolve => {
      const changed = () => {
        const value = transcriptEvents.find(predicate);
        if (!value) return;
        transcriptListeners.delete(changed);
        resolve(value);
      };
      transcriptListeners.add(changed);
      changed();
    }),
  };
}

test("bounded transcript delivery streams only browser-relevant changes and releases its reservoir lease", async context => {
  const daemonId = DaemonIdSchema.parse(randomUUID());
  const projectId = ProjectIdSchema.parse("owner-project");
  const requestedThreadId = ThreadReferenceSchema.parse("provider-thread");
  const threadId = WorkbenchThreadIdSchema.parse(randomUUID());
  const owner = {
    phase: "current" as const,
    identity: { provider: "codex" as const, projectId, threadId },
    location: { daemonId, projectId },
    logicalProjectId: null,
  };
  const available = transcriptPrefetch(threadId, 6);
  const prefetched = { ...available, envelopes: available.envelopes.slice(0, 5) };
  assert.ok(prefetched.catalog);
  const fullSnapshot = composeWorkbenchTranscriptWindow(prefetched.catalog, prefetched.envelopes, {
    hasPreviousItems: false,
  });
  const liveSnapshot = composeWorkbenchTranscriptWindow(prefetched.catalog, [available.envelopes[5]!], {
    hasPreviousItems: true,
  });
  let daemonReads = 0;
  let upstreamReleased = false;
  let publishTranscript!: (event: WorkbenchDaemonTranscriptEvent) => void;
  const source = {
    id: daemonId,
    socket: {
      getSnapshot: () => ({ generation: 1 }),
      onNotification: () => () => {},
    },
    observeTranscript: (
      _query: object,
      publish: (event: WorkbenchDaemonTranscriptEvent) => void,
    ) => {
      publishTranscript = publish;
      publish({ kind: "transcriptSnapshot", data: {
        snapshot: fullSnapshot,
        stream: "workbench:transcript",
        subscriptionId: "upstream",
      } });
      return { release: () => { upstreamReleased = true; } };
    },
    // A daemon that predates turn extents answers a sizing read with an ordinary page; nothing draws as a gap.
    prefetchTranscript: async () => prefetched,
  };
  const f = await fixture(context, { get: id => id === daemonId ? source : undefined }, {
    observe: () => ({ getSnapshot: () => owner, release: () => {} }),
  });
  f.sources.transcriptReservoir.registerSource({
    daemonId,
    generation: 1,
    prefetch: async () => {
      daemonReads += 1;
      return prefetched;
    },
  });

  const subscriptionId = randomUUID();
  await f.owner.transcript({
    kind: "subscribe",
    params: { subscriptionId, threadId: requestedThreadId, turnLimit: 4, protocolVersion: 5, initialItemCredit: 2 },
  });
  const structures = () => f.transcriptEvents.flatMap(event => event.kind === "transcriptStream"
    && (event.data as WorkbenchTranscriptStreamedParams).subscriptionId === subscriptionId
    && (event.data as WorkbenchTranscriptStreamedParams).update.kind === "structure"
    ? [(event.data as WorkbenchTranscriptStreamedParams).update as TranscriptStructureUpdate] : []);
  const browser = { layout: null as TranscriptLayout | null, projection: null as WorkbenchTranscriptProjection | null, seen: 0 };
  const browserItems = () => {
    for (const update of structures().slice(browser.seen)) {
      browser.layout = applyTranscriptLayoutPatch(update.reset ? null : browser.layout, update.layout);
      browser.projection = applyTranscriptStructure(update.reset ? null : browser.projection, update, browser.layout);
    }
    browser.seen = structures().length;
    return browser.projection?.display.orderedItems.map(item => item.itemId) ?? [];
  };
  await f.waitTranscript(() => structures().length > 0);
  assert.equal(f.transcriptEvents.some(event => event.kind === "transcriptSnapshot"), false,
    "bounded delivery never republishes complete snapshots");
  assert.equal(structures()[0]!.reset, true);
  assert.deepEqual(browserItems(), ["item-3", "item-4"]);
  assert.equal(browser.projection?.hasPreviousTurns, true);

  const published = structures().length;
  publishTranscript({ kind: "transcriptStream", data: {
    subscriptionId: "upstream",
    update: {
      hasPreviousTurns: true,
      kind: "structure",
      layout: {
        items: {
          deleteCount: 0,
          offset: 0,
          values: [{ itemId: "item-0", itemIndex: 0, turnId: `${threadId}-turn` }],
        },
      },
      removedItemIds: [],
      reset: false,
      snapshot: composeWorkbenchTranscriptWindow(prefetched.catalog, [available.envelopes[0]!], {
        hasPreviousItems: false,
      }),
    },
  } });
  assert.equal(structures().length, published, "off-window history publishes nothing");
  publishTranscript({ kind: "transcriptStream", data: {
    subscriptionId: "upstream",
    update: { kind: "text", threadId, turnId: `${threadId}-turn`, itemId: "item-0",
      field: "agentMessageText", index: null, text: "x", append: true },
  } });
  publishTranscript({ kind: "transcriptStream", data: {
    subscriptionId: "upstream",
    update: { kind: "text", threadId, turnId: `${threadId}-turn`, itemId: "item-4",
      field: "agentMessageText", index: null, text: "x", append: true },
  } });
  assert.deepEqual(f.transcriptEvents.flatMap(event => event.kind === "transcriptStream"
    && (event.data as WorkbenchTranscriptStreamedParams).update.kind === "text"
    ? [((event.data as WorkbenchTranscriptStreamedParams).update as { itemId: string }).itemId] : []), ["item-4"],
  "text reaches the browser only for delivered items");

  publishTranscript({ kind: "transcriptStream", data: {
    subscriptionId: "upstream",
    update: {
      hasPreviousTurns: true,
      kind: "structure",
      layout: {
        items: {
          deleteCount: 0,
          offset: 894,
          values: [{ itemId: "item-5", itemIndex: 894, turnId: `${threadId}-turn` }],
        },
      },
      removedItemIds: [],
      reset: false,
      snapshot: liveSnapshot,
    },
  } });
  const live = structures().at(-1)!;
  assert.equal(live.reset, false);
  assert.deepEqual(live.snapshot.rows.threadItems.map(item => item.public_id), ["item-5"],
    "live changes travel alone, never with the delivered window");
  assert.deepEqual(browserItems(), ["item-3", "item-4", "item-5"]);

  const olderReceipt = await f.owner.transcript({ kind: "demand", params: { subscriptionId, itemCredit: 2 } });
  assert.deepEqual(olderReceipt, { demanded: true, loadedTurnIds: [`${threadId}-turn`] });
  assert.deepEqual(structures().at(-1)!.snapshot.rows.threadItems.map(item => item.public_id), ["item-1", "item-2"]);
  assert.deepEqual(browserItems(), ["item-1", "item-2", "item-3", "item-4", "item-5"]);
  assert.equal(daemonReads, 1);

  const completeReceipt = await f.owner.transcript({ kind: "demand", params: { subscriptionId, itemCredit: 2 } });
  assert.deepEqual(completeReceipt, { demanded: true, loadedTurnIds: [`${threadId}-turn`] });
  assert.deepEqual(browserItems(), ["item-0", "item-1", "item-2", "item-3", "item-4", "item-5"]);
  assert.equal(browser.projection?.hasPreviousTurns, false);

  publishTranscript({ kind: "transcriptSnapshot", data: {
    snapshot: fullSnapshot,
    stream: "workbench:transcript",
    subscriptionId: "upstream",
  } });
  assert.deepEqual(browserItems(), ["item-0", "item-1", "item-2", "item-3", "item-4", "item-5"]);

  publishTranscript({ kind: "transcriptStream", data: {
    subscriptionId: "upstream",
    update: {
      hasPreviousTurns: true,
      kind: "structure",
      layout: {},
      removedItemIds: ["item-3"],
      reset: false,
      snapshot: liveSnapshot,
    },
  } });
  assert.deepEqual(browserItems(), ["item-0", "item-1", "item-2", "item-4", "item-5"]);
  assert.equal(browser.projection?.hasPreviousTurns, false);

  await f.owner.transcript({ kind: "unsubscribe", params: { subscriptionId } });
  assert.equal(upstreamReleased, true);
  assert.equal(f.sources.transcriptReservoir.getDiagnostics().leases, 0);
});

test("history demanded around an item or inside a gap is read straight from the daemon, past the reservoir", async context => {
  const daemonId = DaemonIdSchema.parse(randomUUID());
  const projectId = ProjectIdSchema.parse("owner-project");
  const threadId = WorkbenchThreadIdSchema.parse(randomUUID());
  const owner = {
    phase: "current" as const,
    identity: { provider: "codex" as const, projectId, threadId },
    location: { daemonId, projectId },
    logicalProjectId: null,
  };
  const available = transcriptPrefetch(threadId, 12);
  assert.ok(available.catalog);
  const page = (from: number, to: number, remaining: { hasMore: boolean; hasNewer?: boolean }) =>
    ({ ...available, envelopes: available.envelopes.slice(from, to), ...remaining });
  const cursor = (index: number) => available.envelopes[index]!.cursor;
  let reservoirReads = 0;
  const directReads: WorkbenchTranscriptPrefetchRequest[] = [];
  const source = {
    id: daemonId,
    socket: { getSnapshot: () => ({ generation: 1 }), onNotification: () => () => {} },
    observeTranscript: (_query: object, publish: (event: WorkbenchDaemonTranscriptEvent) => void) => {
      publish({ kind: "transcriptSnapshot", data: {
        snapshot: composeWorkbenchTranscriptWindow(available.catalog!, available.envelopes.slice(10), { hasPreviousItems: true }),
        stream: "workbench:transcript",
        subscriptionId: "upstream",
      } });
      return { release: () => {} };
    },
    prefetchTranscript: async (request: WorkbenchTranscriptPrefetchRequest): Promise<WorkbenchTranscriptPrefetchResult> => {
      if (request.extents) {
        return { catalog: null, envelopes: [], hasMore: false, retainedBytes: 0, turnExtents: [
          { turnId: `${threadId}-turn`, turnIndex: 0, items: 12, firstPosition: 0, lastPosition: 11 },
        ] };
      }
      directReads.push(request);
      if (request.around) return page(3, 6, { hasMore: true, hasNewer: true });
      if (request.walk === "newer") return page(6, 10, { hasMore: false, hasNewer: false });
      return page(0, 3, { hasMore: false });
    },
  };
  const f = await fixture(context, { get: id => id === daemonId ? source : undefined }, {
    observe: () => ({ getSnapshot: () => owner, release: () => {} }),
  });
  f.sources.transcriptReservoir.registerSource({
    daemonId, generation: 1,
    prefetch: async () => { reservoirReads += 1; return page(10, 12, { hasMore: true }); },
  });

  const subscriptionId = randomUUID();
  await f.owner.transcript({
    kind: "subscribe",
    params: { subscriptionId, threadId: ThreadReferenceSchema.parse("provider-thread"), turnLimit: 4, protocolVersion: 5, initialItemCredit: 2 },
  });
  const structures = () => f.transcriptEvents.flatMap(event => event.kind === "transcriptStream"
    && (event.data as WorkbenchTranscriptStreamedParams).subscriptionId === subscriptionId
    && (event.data as WorkbenchTranscriptStreamedParams).update.kind === "structure"
    ? [(event.data as WorkbenchTranscriptStreamedParams).update as TranscriptStructureUpdate] : []);
  const browser = { layout: null as TranscriptLayout | null, projection: null as WorkbenchTranscriptProjection | null, seen: 0 };
  const display = () => {
    for (const update of structures().slice(browser.seen)) {
      browser.layout = applyTranscriptLayoutPatch(update.reset ? null : browser.layout, update.layout);
      browser.projection = applyTranscriptStructure(update.reset ? null : browser.projection, update, browser.layout);
    }
    browser.seen = structures().length;
    return {
      items: browser.projection?.display.orderedItems.map(item => item.itemId.replace("item-", "")).join(" "),
      gapsBefore: browser.projection?.display.gaps?.map(gap => gap.beforeItemId) ?? [],
    };
  };
  await f.waitTranscript(() => structures().some(update => update.layout.gaps));
  assert.deepEqual(display(), { items: "10 11", gapsBefore: ["item-10"] }, "sized by the daemon, unread history draws as a gap");

  await f.owner.transcript({ kind: "demand", params: { subscriptionId, itemCredit: 1, target: { itemId: "item-4" } } });
  assert.deepEqual(directReads.at(-1)?.around, { itemId: "item-4" });
  assert.deepEqual(display(), { items: "3 4 5 10 11", gapsBefore: ["item-3", "item-10"] });
  await f.owner.transcript({ kind: "demand", params: { subscriptionId, itemCredit: 1, target: { itemId: "item-4" } } });
  assert.equal(directReads.length, 1, "an item already delivered needs no read");

  const between = browser.projection!.display.gaps![1]!.id;
  await f.owner.transcript({ kind: "demand", params: { subscriptionId, itemCredit: 1, target: { gapId: between, place: 0 } } });
  assert.deepEqual([directReads.at(-1)?.after, directReads.at(-1)?.before, directReads.at(-1)?.walk], [cursor(5), cursor(10), "newer"]);
  assert.deepEqual(display(), { items: "3 4 5 6 7 8 9 10 11", gapsBefore: ["item-3"] });

  await f.owner.transcript({ kind: "demand", params: { subscriptionId, itemCredit: 2 } });
  assert.deepEqual(directReads.at(-1)?.before, cursor(3), "older history now continues the oldest range, not the reservoir's cursor");
  assert.deepEqual(display(), { items: "0 1 2 3 4 5 6 7 8 9 10 11", gapsBefore: [] });
  assert.equal(browser.projection?.hasPreviousTurns, false);
  assert.equal(reservoirReads, 1);
  await f.owner.transcript({ kind: "unsubscribe", params: { subscriptionId } });
});

test("item delivery starts from the live baseline and keeps live changes that race the first page", async context => {
  const daemonId = DaemonIdSchema.parse(randomUUID());
  const projectId = ProjectIdSchema.parse("owner-project");
  const threadId = WorkbenchThreadIdSchema.parse(randomUUID());
  const owner = {
    phase: "current" as const,
    identity: { provider: "codex" as const, projectId, threadId },
    location: { daemonId, projectId },
    logicalProjectId: null,
  };
  const available = transcriptPrefetch(threadId, 6);
  const prefetched = { ...available, envelopes: available.envelopes.slice(0, 5) };
  assert.ok(prefetched.catalog);
  const catalog = prefetched.catalog;
  let daemonReads = 0;
  const fill = Promise.withResolvers<WorkbenchTranscriptPrefetchResult>();
  let publishTranscript!: (event: WorkbenchDaemonTranscriptEvent) => void;
  const source = {
    id: daemonId,
    socket: { getSnapshot: () => ({ generation: 1 }), onNotification: () => () => {} },
    observeTranscript: (_query: object, publish: (event: WorkbenchDaemonTranscriptEvent) => void) => {
      publishTranscript = publish;
      return { release: () => {} };
    },
    prefetchTranscript: async () => prefetched,
  };
  const f = await fixture(context, { get: id => id === daemonId ? source : undefined }, {
    observe: () => ({ getSnapshot: () => owner, release: () => {} }),
  });
  f.sources.transcriptReservoir.registerSource({
    daemonId,
    generation: 1,
    prefetch: () => {
      daemonReads += 1;
      return fill.promise;
    },
  });

  const subscriptionId = randomUUID();
  await f.owner.transcript({
    kind: "subscribe",
    params: { subscriptionId, threadId: ThreadReferenceSchema.parse("provider-thread"), turnLimit: 4, protocolVersion: 5, initialItemCredit: 2 },
  });
  assert.equal(daemonReads, 0, "the reservoir is not read before the live baseline can refresh it");
  publishTranscript({ kind: "transcriptSnapshot", data: {
    snapshot: composeWorkbenchTranscriptWindow(catalog, prefetched.envelopes, { hasPreviousItems: false }),
    stream: "workbench:transcript",
    subscriptionId: "upstream",
  } });
  assert.equal(daemonReads, 1);
  publishTranscript({ kind: "transcriptStream", data: {
    subscriptionId: "upstream",
    update: {
      hasPreviousTurns: true,
      kind: "structure",
      layout: {},
      removedItemIds: [],
      reset: false,
      snapshot: composeWorkbenchTranscriptWindow(catalog, [available.envelopes[5]!], { hasPreviousItems: true }),
    },
  } });
  // The browser drops stream updates until its own baseline, so a list that beats the first page must wait for it.
  publishTranscript({ kind: "transcriptStream", data: {
    subscriptionId: "upstream", update: { kind: "moments", moments: [], removedIds: [], reset: true, threadId },
  } });
  fill.resolve(prefetched);

  const structures = () => f.transcriptEvents.flatMap(event => event.kind === "transcriptStream"
    && (event.data as WorkbenchTranscriptStreamedParams).subscriptionId === subscriptionId
    && (event.data as WorkbenchTranscriptStreamedParams).update.kind === "structure"
    ? [(event.data as WorkbenchTranscriptStreamedParams).update as TranscriptStructureUpdate] : []);
  await f.waitTranscript(() => structures().length >= 2);
  assert.deepEqual(f.transcriptEvents.flatMap(event => event.kind === "transcriptStream"
    && (event.data as WorkbenchTranscriptStreamedParams).subscriptionId === subscriptionId
    ? [(event.data as WorkbenchTranscriptStreamedParams).update.kind] : []).slice(0, 2), ["structure", "moments"]);
  let layout: TranscriptLayout | null = null;
  let projection: WorkbenchTranscriptProjection | null = null;
  for (const update of structures()) {
    layout = applyTranscriptLayoutPatch(update.reset ? null : layout, update.layout);
    projection = applyTranscriptStructure(update.reset ? null : projection, update, layout);
  }
  assert.equal(structures()[0]!.reset, true);
  assert.deepEqual(projection?.display.orderedItems.map(item => item.itemId), ["item-3", "item-4", "item-5"]);
  await f.owner.transcript({ kind: "unsubscribe", params: { subscriptionId } });
});

test("provider-wide model changes reach browsers without thread demand", async context => {
  const f = await fixture(context);
  let notify: (notification: { method: "models/updated"; params: object }, harness: "opencode") => void = () => {
    throw new Error("Provider listener was not registered.");
  };
  f.owner["observeProvider"]({
    id: "daemon",
    socket: { onNotification: (listener: typeof notify) => {
      notify = listener;
      return () => {};
    } },
  } as never);
  notify({ method: "models/updated", params: {} }, "opencode");
  assert.deepEqual(f.providerEvents, [{ method: "models/updated", harness: "opencode", daemonId: "daemon" }]);
});

test("update observations relay the local installation but expose no remote checkout update", async context => {
  const localId = DaemonIdSchema.parse(randomUUID());
  const remoteId = DaemonIdSchema.parse(randomUUID());
  const update = {
    state: "available" as const, reason: null, upstream: "origin/main", behind: 2, ahead: 0,
    conflicts: [], lockfileChanged: false, checkedAt: 1, projectId: null, failure: null,
  };
  let released = false;
  const local = {
    id: localId,
    observe: () => ({
      getSnapshot: () => ({ phase: "current", failure: null,
        value: { kind: "update", subscriptionId: randomUUID(), generation: 1, revision: 1,
          phase: "current", failure: null, data: update } }),
      release: () => { released = true; },
    }),
  };
  const remote = { id: remoteId, observe: () => assert.fail("Remote installation update should not be queried.") };
  const f = await fixture(context, { attached: local, get: id => id === localId ? local : id === remoteId ? remote : undefined });
  const subscriptionId = randomUUID();
  const received = f.owner.observe({ subscriptionId, generation: 1, query: { kind: "daemonUpdate", daemonId: localId } });
  assert.equal(received.kind, "daemonUpdate");
  if (received.kind === "daemonUpdate") assert.deepEqual(received.data, update);
  const remoteValue = f.owner.observe({ subscriptionId, generation: 2, query: { kind: "daemonUpdate", daemonId: remoteId } });
  assert.equal(remoteValue.kind, "daemonUpdate");
  if (remoteValue.kind === "daemonUpdate") assert.equal(remoteValue.data, null);
  assert.equal(released, true);
});

test("pending browser-state binding cannot block already-available app presentation", async context => {
  const f = await fixture(context);
  const pending = Promise.withResolvers<WorkbenchClientStateResponse>();
  f.read(() => pending.promise);
  const stateQuery = f.owner.observe({ subscriptionId: randomUUID(), generation: 1,
    query: { kind: "appState", browserStateId: null } });
  assert.equal(stateQuery.phase, "pending");
  const presentation = f.owner.observe({ subscriptionId: randomUUID(), generation: 1, query: { kind: "presentation" } });
  assert.equal(presentation.phase, "current");
  assert.ok(presentation.kind === "presentation" && presentation.data);
  pending.resolve(state(1));
  await f.wait(value => value.kind === "appState" && value.phase === "current");
});

test("project groups use their own observation response without changing projects", async context => {
  const f = await fixture(context);
  const groups = f.owner.observe({ subscriptionId: randomUUID(), generation: 1,
    query: { kind: "projectGroups" } });
  assert.equal(groups.kind, "projectGroups");
  if (groups.kind !== "projectGroups") return;
  assert.deepEqual(groups.data, {
    orderedProjectIds: [], unsettledProjectIds: [], unarchivedProjectIds: [],
  });
  const projects = f.owner.observe({ subscriptionId: randomUUID(), generation: 1,
    query: { kind: "projects" } });
  assert.equal(projects.kind, "projects");
  assert.equal(Object.hasOwn(projects, "projectGroups"), false);
});

test("state invalidations coalesce during one read and a final change is not lost", async context => {
  const f = await fixture(context);
  const first = Promise.withResolvers<WorkbenchClientStateResponse>();
  const last = Promise.withResolvers<WorkbenchClientStateResponse>();
  const secondEntered = Promise.withResolvers<void>();
  let calls = 0;
  f.read(() => {
    if (++calls === 1) return first.promise;
    secondEntered.resolve(); return last.promise;
  });
  f.owner.observe({ subscriptionId: randomUUID(), generation: 1, query: { kind: "appState", browserStateId: null } });
  for (let index = 0; index < 20; index++) f.changed();
  assert.equal(calls, 1);
  first.resolve(state(1));
  await secondEntered.promise;
  assert.equal(calls, 2);
  last.resolve(state(2));
  await f.wait(value => value.kind === "appState" && value.data?.revision === 2);
  assert.equal(calls, 2);
});

test("a failed app-state refresh retains usable facts and only a new invalidation retries", async context => {
  const f = await fixture(context);
  let calls = 0;
  f.read(async () => {
    if (++calls === 2) throw new Error("state storage unavailable");
    return state(calls);
  });
  f.owner.observe({ subscriptionId: randomUUID(), generation: 1, query: { kind: "appState", browserStateId: null } });
  await f.wait(value => value.kind === "appState" && value.phase === "current");
  f.changed();
  const failed = await f.wait(value => value.kind === "appState" && value.phase === "failed");
  assert.equal(failed.kind === "appState" ? failed.data?.revision : null, 1);
  assert.equal(calls, 2);
  assert.equal(f.warnings.length, 1);
  f.changed();
  await f.wait(value => value.kind === "appState" && value.data?.revision === 3);
});

/** A daemon source holding one stats observation; `connection` is what the app currently sees of the daemon. */
function statsDaemon() {
  const state = {
    id: DaemonIdSchema.parse(randomUUID()), observed: [] as object[], released: 0, notify: () => {},
    connection: { connection: "current", failure: null } as { connection: "current" | "connecting"; failure: string | null },
    snapshot: { phase: "pending", failure: null, value: null } as { phase: "pending" | "current" | "failed"; failure: string | null; value: object | null },
  };
  return Object.assign(state, {
    getSnapshot: () => ({ daemonId: state.id, hostname: "host", generation: 1, ...state.connection }),
    observe: (query: object, listener: () => void) => {
      state.observed.push(query);
      state.notify = listener;
      return { getSnapshot: () => state.snapshot, release: () => { state.released += 1; } };
    },
  });
}

const statsFeedback = (total: number) => ({
  section: "feedback", generatedAt: 1, feedback: { ...EMPTY_WORKBENCH_STATS_FEEDBACK, total },
});
const feedbackRequest = {
  feedbackId: null, model: null, period: null, pricing: "subscription" as const, provider: null, range: "7d" as const,
  section: "feedback" as const, tokenTypes: ["input" as const, "output" as const],
};

test("stats leave out a daemon the app cannot see, without waiting on it or reporting it, and take it back once it answers", async context => {
  const here = statsDaemon();
  const there = statsDaemon();
  there.connection = { connection: "connecting", failure: "Failed to connect to Workbench." };
  const f = await fixture(context, {
    get: (id) => [here, there].find((candidate) => candidate.id === id), all: () => [here, there], attached: here,
  });
  f.owner.observe({ subscriptionId: randomUUID(), generation: 1, query: { kind: "stats", projects: null, request: feedbackRequest } });
  here.snapshot = { phase: "current", failure: null, value: { kind: "stats", refinement: "current", data: statsFeedback(2) } };
  here.notify();
  const alone = await f.wait(value => value.kind === "stats" && value.data?.section === "feedback" && value.data.feedback.total === 2);
  assert.ok(alone.kind === "stats");
  assert.deepEqual([alone.phase, alone.refinement, alone.failure], ["current", "current", null]);

  there.connection = { connection: "current", failure: null };
  there.snapshot = { phase: "current", failure: null, value: { kind: "stats", refinement: "current", data: statsFeedback(3) } };
  there.notify();
  await f.wait(value => value.kind === "stats" && value.phase === "current" && value.data?.section === "feedback" && value.data.feedback.total === 5);

  for (const daemon of [here, there]) daemon.connection = { connection: "connecting", failure: "Failed to connect to Workbench." };
  here.notify();
  const nothing = await f.wait(value => value.kind === "stats" && value.data?.section === "feedback" && value.data.feedback.total === 0);
  assert.deepEqual([nothing.phase, nothing.failure], ["current", null], "with nothing visible the section is empty, not pending");
});

test("stats fan out to every daemon, merge once all answer, combine refinement, and release every source", async context => {
  const daemon = statsDaemon;
  const here = daemon();
  const there = daemon();
  const f = await fixture(context, {
    get: (id) => [here, there].find((candidate) => candidate.id === id), all: () => [here, there], attached: here,
  });
  const subscriptionId = randomUUID();
  const request = feedbackRequest;
  const initial = f.owner.observe({ subscriptionId, generation: 1, query: { kind: "stats", projects: null, request } });
  assert.ok(initial.kind === "stats" && initial.phase === "pending");
  // Every project on every daemon, including ones no catalogue registers.
  for (const source of [here, there]) assert.deepEqual(source.observed, [{ kind: "stats", request: { ...request, projectIds: null } }]);

  const feedback = (total: number) => ({
    section: "feedback", generatedAt: 1, feedback: { ...EMPTY_WORKBENCH_STATS_FEEDBACK, total },
  });
  here.snapshot = { phase: "current", failure: null, value: { kind: "stats", refinement: "current", data: feedback(2) } };
  there.snapshot = { phase: "current", failure: null, value: { kind: "stats", refinement: "pending", data: feedback(3) } };
  here.notify();
  const partial = await f.wait(value => value.kind === "stats" && value.data?.section === "feedback" && value.data.feedback.total === 5);
  assert.ok(partial.kind === "stats" && partial.phase === "current" && partial.refinement === "pending");
  there.snapshot = { ...there.snapshot, value: { kind: "stats", refinement: "current", data: feedback(3) } };
  there.notify();
  await f.wait(value => value.kind === "stats" && value.refinement === "current");
  // A daemon that rejects the request (say, an older version) never refines, so it must not hold refinement open.
  there.snapshot = { phase: "failed", failure: "Workspace observation request is invalid.", value: null };
  here.snapshot = { ...here.snapshot, value: { kind: "stats", refinement: "pending", data: feedback(2) } };
  here.notify();
  await f.wait(value => value.kind === "stats" && value.refinement === "pending" && value.data?.section === "feedback" && value.data.feedback.total === 2);
  here.snapshot = { ...here.snapshot, value: { kind: "stats", refinement: "current", data: feedback(2) } };
  here.notify();
  const settled = await f.wait(value => value.kind === "stats" && value.refinement === "current" && value.data?.section === "feedback" && value.data.feedback.total === 2);
  assert.ok(settled.kind === "stats" && settled.phase === "stale" && settled.failure?.includes("request is invalid"));
  f.owner.release({ subscriptionId, generation: 1 });
  assert.deepEqual([here.released, there.released], [1, 1]);
});

test("a thread summary batch asks every daemon once, locates each thread from its answers, and retargets as threads move", async context => {
  const [firstId, secondId, unknownId] = ["00000001", "00000002", "00000003"].map(prefix =>
    WorkbenchThreadIdSchema.parse(`${prefix}-0000-4000-8000-000000000000`));
  const summary = (threadId: string, title: string) => ({ facts: {}, row: {
    entryKind: "thread" as const, title, activityAt: 10_000,
    provider: "codex" as const, threadId,
    metadata: { archived: false as const, pinned: false, snoozed: false },
    lifecycle: { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false as const },
  } });
  type Snapshot = { phase: "pending" | "current" | "failed"; failure: string | null; value: object | null };
  function daemon(projectId: string, owned: Record<string, string>) {
    const state = {
      id: DaemonIdSchema.parse(randomUUID()), projectId: ProjectIdSchema.parse(projectId), calls: [] as string[], batch: [] as string[],
      notify: () => {}, snapshot: { phase: "pending", failure: null, value: null } as Snapshot,
      answer() {
        state.snapshot = { phase: "current", failure: null, value: { kind: "threadSummaries", summaries: Object.fromEntries(state.batch.map(id =>
          [id, owned[id] ? { projectId: state.projectId, summary: summary(id, owned[id]) } : null])) } };
        state.notify();
      },
    };
    return Object.assign(state, {
      observe: (query: { threadIds: string[] }, listener: () => void) => {
        state.calls.push(`observe ${query.threadIds.join(",")}`);
        state.batch = query.threadIds;
        state.notify = listener;
        return {
          getSnapshot: () => state.snapshot,
          retarget: (next: { threadIds: string[] }) => { state.calls.push(`retarget ${next.threadIds.join(",")}`); state.batch = next.threadIds; },
          release: () => { state.calls.push("release"); },
        };
      },
    });
  }
  const here = daemon("here-project", { [firstId]: "first" });
  const there = daemon("there-project", { [secondId]: "second" });
  let ownerLookups = 0;
  const f = await fixture(context, { get: id => [here, there].find(item => item.id === id), all: () => [here, there] }, {
    observe: () => { ownerLookups += 1; throw new Error("summaries must not resolve owners per thread"); },
  });
  const threadIds = (...ids: string[]) => ids.map(id => ThreadReferenceSchema.parse(id));
  const subscriptionId = randomUUID();
  const opened = f.owner.observe({ subscriptionId, generation: 1, query: { kind: "threadSummaries", threadIds: threadIds(unknownId, firstId, secondId) } });
  assert.equal(ownerLookups, 0);
  const sorted = [firstId, secondId, unknownId].join(",");
  for (const source of [here, there]) assert.deepEqual(source.calls, [`observe ${sorted}`], "one batch per daemon carries the whole set");
  assert.ok(opened.kind === "threadSummaries" && opened.phase === "pending");

  here.answer();
  const partial = await f.wait(value => value.kind === "threadSummaries" && Boolean(value.data[firstId]));
  assert.ok(partial.kind === "threadSummaries" && partial.phase === "pending");
  assert.deepEqual(partial.data[firstId]?.location, { daemonId: here.id, projectId: here.projectId });
  assert.ok(!(unknownId in partial.data), "a thread stays pending while another daemon may still own it");

  there.answer();
  const settled = await f.wait(value => value.kind === "threadSummaries" && value.phase === "current");
  assert.ok(settled.kind === "threadSummaries");
  assert.equal(settled.data[secondId]?.summary.row.title, "second");
  assert.deepEqual(settled.data[secondId]?.location, { daemonId: there.id, projectId: there.projectId });
  assert.equal(settled.data[unknownId], null, "every daemon disowning a thread reads as gone");

  // A daemon that cannot answer (say, an older version) never makes a thread read as gone.
  there.snapshot = { phase: "failed", failure: "Workspace observation request is invalid.", value: null };
  there.notify();
  const degraded = await f.wait(value => value.kind === "threadSummaries" && value.phase === "stale");
  assert.ok(degraded.kind === "threadSummaries" && degraded.failure?.includes("request is invalid"));
  assert.ok(degraded.data[firstId] && !(unknownId in degraded.data) && !(secondId in degraded.data));

  f.owner.retarget({ subscriptionId, generation: 1, query: { kind: "threadSummaries", threadIds: threadIds(firstId, secondId) } });
  for (const source of [here, there]) assert.equal(source.calls.at(-1), `retarget ${firstId},${secondId}`);
  assert.equal(f.deltas.at(-1)?.delta.objects?.data !== undefined, true, "the browser receives changes as deltas");
  // A browser patch lands on the ids the batch already holds.
  f.owner.retarget({ subscriptionId, generation: 1,
    patch: { kind: "threadSummaries", add: threadIds(unknownId), remove: threadIds(secondId) } });
  for (const source of [here, there]) assert.equal(source.calls.at(-1), `retarget ${firstId},${unknownId}`);
  assert.throws(() => f.owner.retarget({ subscriptionId, generation: 1,
    query: { kind: "threadOwner", threadId: ThreadReferenceSchema.parse(firstId) } }), /Only thread summary batches/u);
  f.owner.release({ subscriptionId, generation: 1 });
  for (const source of [here, there]) assert.equal(source.calls.at(-1), "release");
});

test("a burst of daemon summary deltas projects the batch once per turn, not once per delta", async context => {
  const threadIds = Array.from({ length: 50 }, (_, index) =>
    ThreadReferenceSchema.parse(`${String(index + 1).padStart(8, "0")}-0000-4000-8000-000000000000`));
  const answered = new Set<string>();
  let notify = () => {};
  const source = {
    id: DaemonIdSchema.parse(randomUUID()),
    observe: (_query: object, listener: () => void) => {
      notify = listener;
      return {
        getSnapshot: () => ({ phase: answered.size === threadIds.length ? "current" : "pending", failure: null,
          value: { kind: "threadSummaries", summaries: Object.fromEntries([...answered].map(id => [id, null])) } }),
        retarget: () => {}, release: () => {},
      };
    },
  };
  const queued: Array<() => void> = [];
  const f = await fixture(context, { get: id => id === source.id ? source : undefined, all: () => [source] }, undefined,
    { schedule: run => { queued.push(run); } });
  f.owner.observe({ subscriptionId: randomUUID(), generation: 1, query: { kind: "threadSummaries", threadIds } });
  const before = f.deltas.length;
  // An older daemon answers each unknown thread in its own message.
  for (const threadId of threadIds) { answered.add(threadId); notify(); }
  assert.equal(f.deltas.length, before, "nothing projects while the burst is still arriving");
  for (const run of queued.splice(0)) run();
  assert.equal(f.deltas.length, before + 1, "the whole burst lands as one browser delta");
  const value = f.updates.at(-1);
  assert.ok(value?.kind === "threadSummaries" && value.phase === "current");
  assert.equal(Object.keys(value.data).length, threadIds.length);
  answered.delete(threadIds[0]!);
  notify();
  assert.equal(queued.length, 1, "a later delta schedules its own projection");
});

test("two daemons both claiming a thread read as a conflict, not either owner", async context => {
  const threadId = WorkbenchThreadIdSchema.parse("00000004-0000-4000-8000-000000000000");
  const row = { facts: {}, row: {
    entryKind: "thread" as const, title: "twin", activityAt: 10_000,
    provider: "codex" as const, threadId,
    metadata: { archived: false as const, pinned: false, snoozed: false },
    lifecycle: { kind: "needsAttention" as const, reason: "noActiveTurn" as const, settled: false as const },
  } };
  const sources = ["a", "b"].map(projectId => ({
    id: DaemonIdSchema.parse(randomUUID()),
    observe: () => ({
      getSnapshot: () => ({ phase: "current", failure: null, value: { kind: "threadSummaries",
        summaries: { [threadId]: { projectId: ProjectIdSchema.parse(projectId), summary: row } } } }),
      retarget: () => {}, release: () => {},
    }),
  }));
  const f = await fixture(context, { get: id => sources.find(item => item.id === id), all: () => sources });
  const opened = f.owner.observe({ subscriptionId: randomUUID(), generation: 1,
    query: { kind: "threadSummaries", threadIds: [ThreadReferenceSchema.parse(threadId)] } });
  assert.ok(opened.kind === "threadSummaries" && opened.phase === "current");
  assert.equal(opened.data[threadId], null);
  assert.match(opened.failure ?? "", /conflicting daemon owners/u);
});

test("closing a caller stops invalidations and fences its pending state read", async context => {
  const f = await fixture(context);
  const pending = Promise.withResolvers<WorkbenchClientStateResponse>();
  f.read(() => pending.promise);
  f.owner.observe({ subscriptionId: randomUUID(), generation: 1, query: { kind: "appState", browserStateId: null } });
  f.owner.dispose();
  const count = f.updates.length;
  pending.resolve(state(1));
  await pending.promise;
  assert.equal(f.changes.size, 0);
  assert.equal(f.updates.length, count);
});
