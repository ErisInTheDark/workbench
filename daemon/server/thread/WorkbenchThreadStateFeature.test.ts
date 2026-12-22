/* Exports: none. Tests protect provider normalization, state routing, relationships, reconciliation, Git projection, retention, resume, and titles. */
import assert from "node:assert/strict";
import { formatProcessLog } from "workbench-shared/process/process-log";
import fs from "node:fs/promises";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import test from "node:test";

import type { ThreadPayload, WorkbenchHarness, WorkbenchSubagentRelationship } from "workbench-shared/types";
import { withWorkbenchThreadLifecycle, type WorkbenchDurableQuestionnaire, type WorkbenchThreadSidebarEntry, type WorkbenchThreadSidebarSnapshot } from "workbench-shared/workbench/thread/thread-state";
import type { JsonRpcNotification, JsonRpcRequest, JsonRpcResponse } from "../bridge-types";
import WorkbenchThreadStateFeature, { normalizeProviderSidebarEntry as normalizeSidebar, normalizeSubagentProviderLifecycle } from "./WorkbenchThreadStateFeature";
import { mapProviderLifecycleNotification as mapLifecycle, mapProviderTurnStartedNotification as mapTurnStarted } from "../providers/codex/CodexProviderObservations";
import type { ThreadReadResponse } from "workbench-shared/codex/generated/app-server/v2/ThreadReadResponse";
import { toThreadPayload } from "workbench-shared/codex/thread-adapter";
import { createThreadStateTestDatabase } from "./workbench-thread-state-test-database";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import CodexThreadOperations from "../providers/codex/CodexThreadOperations";
import type WorkbenchProvider from "../providers/WorkbenchProvider";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import { createWorktreeGitTransitions } from "../git/worktree-git-transitions";
import WorkbenchThreadTransitionCoordinator from "../turn/WorkbenchThreadTransitionCoordinator";

const canonicalFixtureLookup = {
  knownThread: (reference: fixtureIdentitySchemas.ThreadReference) => ({ threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(reference) }),
  knownTurn: (reference: fixtureIdentitySchemas.TurnReference) => ({ turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(reference) }),
};
const passthroughTransitions = {
  run: async <T>(_key: string, operation: () => Promise<T>) => await operation(),
  ownership: async <T>(_threadIds: readonly string[], operation: () => Promise<T>) => await operation(),
};
/** A project whose repositories hold no Git arcs. */
const noGitArcs = {
  blocksThreadSettlement: async () => false,
  findLifecycleState: async () => null,
  findPlanState: async () => null,
  listLifecycleStates: async () => [],
  listPlanStates: async () => [],
};
const storedRecordDefaults = {
  gitHistoryCleanedAt: null, mcpGeneration: null, profile: null, settledAt: null,
};
const mapProviderTurnStartedNotification = (notification: JsonRpcNotification) => mapTurnStarted(notification, canonicalFixtureLookup);
const mapProviderLifecycleNotification = (notification: JsonRpcNotification) => mapLifecycle(notification, canonicalFixtureLookup);
const normalizeProviderSidebarEntry = (harness: WorkbenchHarness, value: unknown) => normalizeSidebar(harness, value, canonicalFixtureLookup);

const fixtureIdentityValues = {
  NativeThreadId: {
    "thread": fixtureIdentitySchemas.NativeThreadIdSchema.parse("thread"),
  },
  ProjectId: {
    "project": testProjectIds.project,
    "project-a": testProjectIds.first,
    "project-b": testProjectIds.second,
  },
  WorkbenchThreadId: {
    "child": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("child"),
    "parent": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("parent"),
    "thread": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"),
  },
  WorkbenchTurnId: {
    "turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"),
  },
};

async function waitFor(predicate: () => boolean | Promise<boolean>, message: string) {
  const deadline = Date.now() + 1_000;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function deferred<TValue>() {
  let resolve!: (value: TValue) => void;
  const promise = new Promise<TValue>((nextResolve) => { resolve = nextResolve; });
  return { promise, resolve };
}

function createHarnesses(
  request: (harness: WorkbenchHarness, value: JsonRpcRequest) => Promise<JsonRpcResponse>,
  resumeThread: (harness: WorkbenchHarness, threadId: string) => Promise<void> = async () => undefined,
) {
  return {
    listHarnesses: () => ["codex", "copilot", "opencode"] satisfies WorkbenchHarness[],
    request,
    resumeThread,
  };
}

function createThreadStateDatabase(cwd?: string, threads: readonly [string, WorkbenchHarness][] = []) {
  const database = createThreadStateTestDatabase();
  database.sqlite.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(fixtureIdentityValues.ProjectId.project);
  for (const [threadId, harness] of threads) {
    database.admitThread(fixtureIdentityValues.ProjectId.project, threadId, harness, `native:${threadId}`, cwd);
  }
  return database;
}

function providerThread(cwd: string, threadId: string, fields: Partial<ThreadReadResponse["thread"]> = {}): ThreadReadResponse["thread"] {
  return {
    cwd, id: `native:${threadId}`, projectId: null, status: { type: "idle" }, turns: [], updatedAt: 1,
    agentNickname: null, agentRole: null, canAcceptDirectInput: null, cliVersion: "", createdAt: 1,
    environments: null, originator: null, daybreakEnabled: null, daybreakProgramPropagationEnrolled: null,
    ephemeral: false, extra: null, forkedFromId: null, attachedToThreadId: null, gitInfo: null, historyMode: "legacy",
    model: null, modelProvider: "openai", name: null, parentThreadId: null, path: null, preview: "",
    reasoningEffort: null, recencyAt: null, section: null, sectionEnteredAt: null,
    sessionId: `native:${threadId}`, source: "cli", threadSource: null, ...fields,
  };
}

function createFeature(options: Omit<ConstructorParameters<typeof WorkbenchThreadStateFeature>[0], "identities" | "database" | "providers" | "harnesses"> & {
  database: ReturnType<typeof createThreadStateDatabase>;
  harnesses: ReturnType<typeof createHarnesses>;
  onProject?: (snapshot: WorkbenchThreadSidebarSnapshot) => void;
  interruptRetainingQuestionnaire?: (threadId: string, requestKey: string, interrupt: () => Promise<boolean>) => Promise<boolean>;
  /** The thread's latest turn as its canonical transcript records it, by native turn id on its running binding. */
  canonicalTurn?: () => { id: string; status: "inProgress" | "interrupted" | "completed" } | null;
}) {
  const identities = options.database.identities.threads;
  const reader = {
    latestTurn: async (threadId: string) => {
      const turn = options.canonicalTurn?.();
      const identity = turn ? await identities.resolve({ threadId: fixtureIdentitySchemas.ThreadReferenceSchema.parse(threadId) }) : null;
      const binding = identity?.bindings[0];
      if (!turn || !identity || !binding) return null;
      const native = { ...binding, nativeTurnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse(turn.id) };
      await identities.observeTurns([{
        kind: "turn", threadId: identity.threadId, turnId: native.nativeTurnId, nativeTurnId: native.nativeTurnId,
        nativeThreadId: native.nativeThreadId, nativeLocation: native.nativeLocation, harnessId: native.harness,
        state: turn.status, createdAt: 1, startedAt: 1, endedAt: null, durationMs: null,
      }]);
      return {
        id: identities.workbenchTurnIdForNative(native), items: [], itemsView: "notLoaded" as const, status: turn.status,
        error: null, startedAt: 1, completedAt: null, durationMs: null,
      };
    },
  };
  const operationsByHarness = new Map<WorkbenchHarness, CodexThreadOperations>();
  const getOperations = (harness: WorkbenchHarness) => {
    let operations = operationsByHarness.get(harness);
    if (operations) return operations;
    operations = new CodexThreadOperations({
      reconciliation: { reconcile: async () => { throw new Error("Unexpected recovery"); } },
      bridge: {
        injectAgentContext: async () => { assert.fail("Unexpected passive context"); },
        reconcileSqliteTranscriptWindow: async () => { throw new Error("Unexpected native recovery"); },
        canDeliverQuestionnaire: () => false,
        deliverApproval: () => false,
        ensureInitialized: async () => {},
        handleServerRequest: request => options.harnesses.request(harness, request),
      },
      identities: options.database.identities,
      resolveProject: async cwd => (await options.resolveProjectFromCwd(cwd)).project,
      reader,
      questionnaires: {
        canDeliver: () => false,
        deliver: async () => { throw new Error("Unexpected questionnaire delivery"); },
        interruptRetainingQuestionnaire: options.interruptRetainingQuestionnaire ?? (async () => {
          throw new Error("Unexpected questionnaire interruption");
        }),
      },
    });
    operationsByHarness.set(harness, operations);
    return operations;
  };
  const unused = async (): Promise<never> => { throw new Error("Unexpected configuration read"); };
  const getProvider = (harness: WorkbenchHarness): WorkbenchProvider => {
    const operations = getOperations(harness);
    return {
      threads: operations, interactions: operations.interactions,
      configuration: { modelContext: { read: unused }, models: { read: unused }, guidance: { contains: unused } },
    };
  };
  const feature = new WorkbenchThreadStateFeature({
    ...options, identities: options.database.identities,
    providers: { get: getProvider },
    refreshThread: (harness, target) => { void options.harnesses.resumeThread(harness, target.threadId); },
    getProjectCatalog: () => {
      const catalog = options.getProjectCatalog();
      const admitted = options.database.sqlite.prepare("SELECT id FROM workbench_projects ORDER BY id").all() as { id: string }[];
      return { ...catalog, aliases: [...catalog.aliases ?? [], ...admitted.map(({ id }) => ({
        alias: `fixture/${encodeURIComponent(id)}`, projectId: fixtureIdentitySchemas.ProjectIdSchema.parse(id),
      }))] };
    },
  });
  feature.controller.subscribeProjects(projectId => {
    const snapshot = feature.controller.peekProject(projectId);
    if (snapshot) options.onProject?.(snapshot);
  });
  return Object.assign(feature, {
    observeThread: async (thread: ThreadReadResponse["thread"], harness: WorkbenchHarness = "codex"): Promise<ThreadPayload> => {
      if (harness === "codex") return await getOperations(harness).observeThread(thread);
      // Codex operations always bind codex; other providers' threads need their own running binding.
      const { project } = await options.resolveProjectFromCwd(thread.cwd);
      const [identity] = await options.database.identities.threads.observeMany([{
        native: { harness, nativeLocation: thread.cwd, nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse(thread.id) },
        projectId: project.id, projectRoot: project.rootPath, title: thread.name ?? "",
        createdAt: thread.createdAt * 1_000, updatedAt: thread.updatedAt * 1_000, activityAt: thread.updatedAt * 1_000,
      }]);
      return { ...toThreadPayload({ ...thread, id: identity!.threadId }, harness, thread.model), isDraft: false as const };
    },
  });
}

function discoveredProject(rootPath: string) {
  return {
    rootPath: path.dirname(rootPath),
    data: [{
      id: fixtureIdentityValues.ProjectId.project, kind: "git" as const, name: "Project", relativePath: ".", rootPath,
      lastCommitTimeMs: null,
      roots: [{ id: "root", isPrimary: true, name: "Project", relativePath: ".", rootPath }],
    }],
  };
}

test("project reads reject unknown owners before loading or writing state", async () => {
  const database = createThreadStateDatabase("C:/project", [["thread", "codex"]]);
  const projectId = fixtureIdentityValues.ProjectId.project;
  const feature = createFeature({
    database,
    getProjectCatalog: () => ({
      ...discoveredProject("C:/project"),
      data: [{ ...discoveredProject("C:/project").data[0]!, kind: "daemon" }],
      aliases: [{ alias: "old/project", projectId }],
    }),
    gitArcs: {
      blocksThreadSettlement: async () => { throw new Error("Non-worktree threads must not read Git."); },
      findLifecycleState: async () => { throw new Error("Non-worktree threads must not read Git."); },
      findPlanState: async () => { throw new Error("Non-worktree threads must not read Git."); },
      listLifecycleStates: async () => { throw new Error("Non-worktree projects must not read Git."); },
      listPlanStates: async () => { throw new Error("Non-worktree projects must not read Git."); },
    },
    listSubagents: async () => ({ subagents: [] }),
    harnesses: createHarnesses(async () => ({ id: null, result: { data: [] } })),
    resolveProjectById: async id => {
      assert.equal(id, projectId);
      return { id: projectId, rootPath: "C:/project" };
    },
    resolveProjectFromCwd: async cwd => ({ cwd, project: { id: projectId, rootPath: "C:/project" } }),
    transitions: passthroughTransitions,
  });
  try {
    await feature.controller.readProject(fixtureIdentitySchemas.ProjectIdSchema.parse("old/project"));
    const sidebar = normalizeProviderSidebarEntry("codex", { id: "thread", status: { type: "idle" }, name: "Idle", updatedAt: 1 });
    assert.ok(sidebar?.entryKind === "thread");
    await feature.controller.ensureProviderEntry(projectId,
      withWorkbenchThreadLifecycle(sidebar, { kind: "needsAttention", reason: "noActiveTurn", settled: false }));
    const completed = await feature.controller.handleRequest("observer", {
      method: "workbench/thread-state/status/set", projectId, threadId: sidebar.threadId, status: "completed",
    });
    assert.equal(completed.error, undefined);
    const saved = await feature.controller.getCanonicalThreadEntry(projectId, sidebar.threadId);
    assert.ok(saved?.entryKind === "thread" && saved.lifecycle.kind === "completed");
    const before = database.sqlite.prepare("SELECT * FROM workbench_sidebar_project_layouts").all();
    database.operations.length = 0;
    for (const id of ["remote:/example.test/project", "remote://example.test/unregistered"]) {
      await assert.rejects(feature.controller.readProject(fixtureIdentitySchemas.ProjectIdSchema.parse(id)), /project/i);
    }
    assert.deepEqual(database.operations, []);
    assert.deepEqual(database.sqlite.prepare("SELECT * FROM workbench_sidebar_project_layouts").all(), before);
  } finally { await feature.dispose(); }
});

test("Workbench Library threads project their Git arc proposals", async () => {
  const projectId = fixtureIdentityValues.ProjectId.project;
  const threadId = fixtureIdentityValues.WorkbenchThreadId.thread;
  const lifecycle = {
    checkpointCommit: "a".repeat(40), claimedPaths: ["skills/note.md"],
    intentDescription: "", intentName: "library edit", phase: "active" as const,
    proposals: [{ proposalId: "library-proposal", status: "proposed" as const }],
    threadId, updatedAt: "2026-10-19T00:00:00.000Z",
  };
  const feature = createFeature({
    database: createThreadStateDatabase("C:/library", [["thread", "codex"]]),
    getProjectCatalog: () => ({
      ...discoveredProject("C:/library"),
      data: [{ ...discoveredProject("C:/library").data[0]!, kind: "workbench-library" }],
    }),
    gitArcs: { ...noGitArcs, findLifecycleState: async () => lifecycle },
    listSubagents: async () => ({ subagents: [] }),
    harnesses: createHarnesses(async () => ({ id: null, result: { data: [] } })),
    resolveProjectById: async () => ({ id: projectId, rootPath: "C:/library" }),
    resolveProjectFromCwd: async cwd => ({ cwd, project: { id: projectId, rootPath: "C:/library" } }),
    transitions: passthroughTransitions,
  });
  try {
    const sidebar = normalizeProviderSidebarEntry("codex", { id: "thread", status: { type: "idle" }, name: "Idle", updatedAt: 1 });
    assert.ok(sidebar?.entryKind === "thread");
    await feature.controller.ensureProviderEntry(projectId, sidebar);
    const refreshed = await feature.controller.refreshGitArcState(projectId, threadId);
    assert.ok(refreshed?.entryKind === "thread");
    assert.deepEqual(refreshed.gitArc?.proposals, lifecycle.proposals);
  } finally { await feature.dispose(); }
});

async function questionnaireHarness(harness: WorkbenchHarness = "codex") {
  const requests: JsonRpcRequest[] = [];
  const contexts: Array<{ harness: string; threadId: string; text: string }> = [];
  const releases: string[] = [];
  const questionnaire: WorkbenchDurableQuestionnaire = {
    itemId: "b5bf699f-ea4b-45cf-9583-7449b536ea44",
    requestKey: "workbench-mcp:question",
    turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
    request: {
      id: "question", title: "Choose", summary: "", submitLabel: "Submit",
      questions: [{ id: "choice", header: "choice", question: "Proceed?", options: [], allowOther: true, isSecret: false }],
    },
  };
  const provider: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1, entryKind: "thread", provider: harness, threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: questionnaire.requestKey, settled: false, turnId: fixtureIdentityValues.WorkbenchTurnId["turn"] },
    metadata: { archived: false, pinned: false, snoozed: false }, title: "Task", pendingQuestionnaire: questionnaire,
  };
  const state = {
    turn: { id: "native:turn", status: "inProgress" as "inProgress" | "interrupted", items: [] },
    failInterrupt: false,
    retainingQuestionnaire: false,
    beforeRelease: async () => {},
  };
  const options = {
    agentContext: { publish: async (target: { harness: string; threadId: string }, text: string) => {
      contexts.push({ ...target, text });
      return "admitted" as const;
    } },
    database: createThreadStateDatabase(),
    getProjectCatalog: () => ({ data: [], rootPath: "C:/workspace" }),
    gitArcs: noGitArcs,
    listSubagents: async () => ({ subagents: [] }),
    interruptRetainingQuestionnaire: async (_threadId: string, requestKey: string, interrupt: () => Promise<boolean>) => {
      await state.beforeRelease();
      state.retainingQuestionnaire = true;
      try {
        return await interrupt();
      } finally {
        state.retainingQuestionnaire = false;
        releases.push(requestKey);
      }
    },
    harnesses: createHarnesses(async (_harness, request) => {
      requests.push(request);
      if (request.method === "thread/read") return { id: request.id ?? null, result: { thread:
        { ...providerThread("C:/workspace", "thread"), turns: [state.turn] },
      } };
      if (request.method === "thread/list" && _harness === harness) {
        return { id: request.id ?? null, result: { data: [{
          id: "native:thread", cwd: "C:/workspace", createdAt: 1, name: "Task", status: { type: "active" },
          currentTurnId: state.turn.id, turns: [state.turn], updatedAt: 1,
        }], nextCursor: null } };
      }
      if (request.method === "turn/interrupt" && harness === "codex") {
        assert.equal(state.retainingQuestionnaire, true);
      }
      if (request.method === "turn/interrupt" && state.failInterrupt) throw new Error("interrupt failed");
      return { id: request.id ?? null, result: { data: [], nextCursor: null } };
    }),
    resolveProjectById: async () => ({ id: fixtureIdentityValues.ProjectId.project, rootPath: "C:/workspace" }),
    resolveProjectFromCwd: async (cwd: string) => ({ cwd, project: { id: fixtureIdentityValues.ProjectId.project, rootPath: cwd } }),
    transitions: passthroughTransitions,
    canonicalTurn: () => state.turn,
  };
  options.database.admitThread(fixtureIdentityValues.ProjectId.project, "thread", harness, "native:thread", "C:/workspace");
  options.database.admitThread(fixtureIdentityValues.ProjectId.project, "parent", harness, "native:parent", "C:/workspace");
  options.database.admitRecord({ ...storedRecordDefaults, ...provider, providerObserved: true });
  for (const turnId of ["new-turn", "resumed"]) {
    options.database.admitRecord({ ...storedRecordDefaults, ...provider, providerObserved: true,
      lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: questionnaire.requestKey, settled: false,
        turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(turnId) },
    });
  }
  await options.database.identities.threads.start();
  for (const turnId of ["turn", "new-turn", "resumed"]) {
    await options.database.identities.threads.resolveTurn({
      threadId: provider.threadId, turnId: fixtureIdentitySchemas.TurnReferenceSchema.parse(turnId),
    });
  }
  const feature = createFeature(options);
  await feature.controller.readProject(fixtureIdentityValues.ProjectId["project"]);
  await feature.controller.refresh(fixtureIdentityValues.ProjectId["project"]);
  await feature.controller.ensureProviderEntry(fixtureIdentityValues.ProjectId["project"], provider);
  await feature.controller.observeLifecycle(fixtureIdentityValues.WorkbenchThreadId["thread"], {
    kind: "pendingInput", questionnaire, requestKey: questionnaire.requestKey, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"),
  });
  requests.length = 0;
  return {
    feature, provider, questionnaire, releases, requests, state, contexts,
    read: async () => (await feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"])).entries.find((entry) => entry.entryKind === "thread"),
    complete: () => feature.controller.handleRequest("observer", {
      threadId: provider.threadId, method: "workbench/thread-state/status/set", projectId: fixtureIdentityValues.ProjectId.project, status: "completed",
    }),
  };
}

test("answered provider evidence publishes context for the canonical thread and stale evidence does not reopen it", async () => {
  const h = await questionnaireHarness();
  const threadId = fixtureIdentityValues.WorkbenchThreadId.thread;
  try {
    await h.feature.controller.applyLifecycle(fixtureIdentityValues.ProjectId.project, threadId, { kind: "agentStatus", status: "blocked" });
    const resolve = (requestKey: string) => h.feature.observeProviderNotification("codex", {
      lifecycle: { threadId, event: { kind: "inputResolved", requestKey, answered: true } },
      turnStarted: null, displayLabel: null,
    });
    await resolve("stale");
    assert.equal(h.contexts.length, 0);
    await resolve(h.questionnaire.requestKey);
    assert.equal(h.contexts.length, 1);
    assert.equal(h.contexts[0]?.threadId, threadId);
    assert.equal(h.contexts[0]?.harness, "codex");
    await resolve(h.questionnaire.requestKey);
    assert.equal(h.contexts.length, 1);
  } finally { await h.feature.dispose(); }
});

test("manual questionnaire completion dismisses its question like stop and survives a late interrupted notification", async () => {
  const h = await questionnaireHarness();
  try {
    const response = await h.complete();
    assert.deepEqual(response, { result: { accepted: true, revision: (await h.feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"])).revision } });
    assert.deepEqual(h.releases, [h.questionnaire.requestKey]);
    await h.feature.observeProviderNotification("codex", {
      lifecycle: { threadId: fixtureIdentityValues.WorkbenchThreadId.thread, event: {
        kind: "turnCompleted", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"), status: "interrupted",
      } }, turnStarted: null, displayLabel: null,
    });
    const entry = await h.read();
    assert.ok(entry && entry.entryKind === "thread");
    assert.equal(entry.lifecycle.kind, "completed");
    assert.equal(entry.pendingQuestionnaire ?? null, null);
  } finally { await h.feature.dispose(); }
});

test("completing an agent-blocked sidebar questionnaire fences late events from its interrupted turn", async () => {
  const h = await questionnaireHarness();
  try {
    await h.feature.controller.observeLifecycle(fixtureIdentityValues.WorkbenchThreadId["thread"], { kind: "agentStatus", status: "blocked", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") });
    await h.complete();
    await h.feature.observeProviderNotification("codex", {
      lifecycle: { threadId: fixtureIdentityValues.WorkbenchThreadId.thread, event: {
        kind: "turnCompleted", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"), status: "interrupted",
      } }, turnStarted: null, displayLabel: null,
    });
    assert.equal((await h.read())?.lifecycle.kind, "completed");
  } finally { await h.feature.dispose(); }
});

test("failed interruption cannot mark the thread complete or discard its question", async () => {
  const h = await questionnaireHarness();
  try {
    h.state.failInterrupt = true;
    await assert.rejects(h.complete(), /interrupt failed/u);
    const entry = await h.read();
    assert.equal(entry?.lifecycle.kind, "needsAttention");
    assert.deepEqual(entry?.entryKind === "thread" && entry.pendingQuestionnaire, h.questionnaire);
  } finally { await h.feature.dispose(); }
});

test("questionnaire hold preserves provider questionnaires and fences failures or raced answers", async context => {
  const harness = "codex";
  for (const outcome of ["hold", "fail", "answer"] as const) {
    await context.test(outcome, async () => {
      const h = await questionnaireHarness(harness);
      try {
        h.state.failInterrupt = outcome === "fail";
        if (outcome === "answer" && harness === "codex") h.state.beforeRelease = async () => {
          await h.feature.controller.observeLifecycle(fixtureIdentityValues.WorkbenchThreadId["thread"], { kind: "inputResolved", requestKey: h.questionnaire.requestKey });
        };
        const hold = h.feature.controller.handleRequest("observer", {
          method: "workbench/thread-state/questionnaire/hold", projectId: fixtureIdentityValues.ProjectId.project,
          threadId: "thread", requestKey: h.questionnaire.requestKey,
        });
        if (outcome === "fail") await assert.rejects(hold, /interrupt failed/u);
        else {
          const response = await hold;
          assert.equal("result" in response && (response.result as { accepted: boolean }).accepted, outcome !== "answer" || harness !== "codex");
        }
        const entry = await h.read();
        assert.ok(entry?.entryKind === "thread");
        const answered = outcome === "answer" && harness === "codex";
        if (!answered) assert.deepEqual(entry.pendingQuestionnaire, h.questionnaire);
        if (outcome === "hold") {
          assert.equal(entry.lifecycle.kind, "needsAttention");
          assert.equal(entry.lifecycle.reason, "pendingInput");
          assert.equal(entry.lifecycle.kind === "needsAttention" && entry.lifecycle.reason === "pendingInput"
            ? entry.lifecycle.requestKey : null, h.questionnaire.requestKey);
          await h.feature.controller.observeLifecycle(fixtureIdentityValues.WorkbenchThreadId["thread"], { kind: "acceptedIntent", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("resumed") });
          const resumed = await h.read();
          assert.ok(resumed?.entryKind === "thread");
          assert.equal(resumed.lifecycle.kind, "working");
          assert.equal(resumed.pendingQuestionnaire, null);
        }
      } finally { await h.feature.dispose(); }
    });
  }
});

test("questionnaire completion interrupts current work rather than its historical turn", async () => {
  for (const newer of [false, true]) {
    const h = await questionnaireHarness();
    try {
      h.state.turn = newer ? { id: "native:new-turn", status: "inProgress", items: [] } : { id: "native:turn", status: "interrupted", items: [] };
      const response = await h.complete();
      assert.equal("result" in response && (response.result as { accepted: boolean }).accepted, true);
      assert.deepEqual(h.requests.map(request => request.method), newer
        ? ["turn/interrupt"] : []);
      assert.deepEqual(h.releases, [h.questionnaire.requestKey]);
      if (newer) assert.equal((h.requests.at(-1)?.params as { turnId: string }).turnId, "native:new-turn");
    } finally { await h.feature.dispose(); }
  }
});

test("answer or newer-turn observations during release prevent stale completion without blocking the mutation queue", async () => {
  for (const answer of [false, true]) {
    const h = await questionnaireHarness();
    try {
      h.state.beforeRelease = async () => {
        await h.feature.controller.observeLifecycle(fixtureIdentityValues.WorkbenchThreadId["thread"], answer
          ? { kind: "inputResolved", requestKey: h.questionnaire.requestKey }
          : { kind: "acceptedIntent", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("new-turn") });
      };
      const response = await h.complete();
      assert.equal("result" in response && (response.result as { accepted: boolean }).accepted, false);
      assert.equal(h.requests.some(request => request.method === "turn/interrupt"), false);
    } finally { await h.feature.dispose(); }
  }
});

test("provider sidebar normalization converts seconds at the reloadable feature boundary", () => {
  const entry = normalizeProviderSidebarEntry("codex", {
    id: "thread",
    recencyAt: 1_700_000_000,
    status: { type: "idle" },
    turns: [{ startedAt: 1_710_000_000 }, { startedAt: 1_720_000_000 }],
    updatedAt: 1_723_456_789,
  });
  assert.equal(entry?.activityAt, 1_723_456_789_000);
  assert.equal(entry?.entryKind === "thread" ? entry.orderAt : null, 1_720_000_000_000);
  const fallback = normalizeProviderSidebarEntry("codex", { id: "fallback", recencyAt: 1_700_000_000, status: { type: "idle" }, turns: [], updatedAt: 1_723_456_789 });
  assert.equal(fallback?.entryKind === "thread" ? fallback.orderAt : null, 1_700_000_000_000);
});

test("WB active flags retain working sidebar state", () => {
  const entry = normalizeProviderSidebarEntry("codex", {
    id: "thread", status: "active:waitingOnUserInput", updatedAt: 1, turns: [],
  });
  assert.ok(entry?.entryKind === "thread");
  assert.equal(entry.lifecycle.kind, "working");
});

test("provider-pending current turn does not require an admitted turn identity", () => {
  const entry = normalizeSidebar("codex", {
    id: "thread", status: { type: "active" }, currentTurnId: "pending-turn",
    turns: [{ id: "pending-turn", status: "inProgress", workbenchAdmission: "providerPending" }],
    updatedAt: 1,
  }, {
    ...canonicalFixtureLookup,
    knownTurn: () => { throw new Error("Pending turn has not been admitted."); },
  });
  assert.ok(entry?.entryKind === "thread");
  assert.deepEqual(entry.lifecycle, {
    agent: { agentStatus: "working" }, kind: "working", reason: "acceptedIntent", settled: false,
  });
});

test("provider sidebar normalization keeps provider names as display labels only", () => {
  const id = "123e4567-e89b-42d3-a456-426614174000";
  const entry = normalizeProviderSidebarEntry("codex", { id, name: id, preview: "First request", status: { type: "idle" }, updatedAt: 1 });
  assert.equal(entry?.title, "First request");
  assert.equal(entry && "workbenchTitle" in entry ? entry.workbenchTitle : undefined, undefined);
  const named = normalizeProviderSidebarEntry("codex", { id: "thread", name: "First request", preview: "First request", updatedAt: 1 });
  assert.equal(named?.title, "First request");
  assert.equal(named && "workbenchTitle" in named ? named.workbenchTitle : undefined, undefined);
  for (const provider of [{}, { name: "New thread" }, { name: "thread" }, { preview: "First request" }]) {
    const fallback = normalizeProviderSidebarEntry("codex", { id: "thread", ...provider, updatedAt: 1 });
    assert.equal(fallback && "workbenchTitle" in fallback ? fallback.workbenchTitle : undefined, undefined);
  }
});

test("a launched thread keeps its launch and first-message name through untitled provider snapshots", async () => {
  const projectId = fixtureIdentityValues.ProjectId.project;
  const database = createThreadStateDatabase("C:/project", [["thread", "codex"]]);
  await database.identities.threads.start();
  const feature = createFeature({
    database,
    getProjectCatalog: () => discoveredProject("C:/project"),
    gitArcs: noGitArcs,
    listSubagents: async () => ({ subagents: [] }),
    harnesses: createHarnesses(async () => ({ id: null, result: { data: [] } })),
    resolveProjectById: async () => ({ id: projectId, rootPath: "C:/project" }),
    resolveProjectFromCwd: async cwd => ({ cwd, project: { id: projectId, rootPath: "C:/project" } }),
    transitions: passthroughTransitions,
  });
  try {
    const created = { id: "thread", harness: "codex", name: null, preview: "", status: { type: "idle" }, updatedAt: 1 };
    const launchId = "dc085242-b595-4a51-9bd0-099013ead304";
    await feature.admitLaunchedThread(projectId, created as never, {
      launchId, firstMessagePreview: "Fix the login redirect\nthen add a test",
    });
    const untitled = normalizeProviderSidebarEntry("codex", created);
    assert.ok(untitled?.entryKind === "thread");
    await feature.controller.ensureProviderEntry(projectId, untitled);
    const entry = await feature.controller.getCanonicalThreadEntry(projectId, untitled.threadId);
    assert.ok(entry?.entryKind === "thread");
    assert.equal(entry.title, "Fix the login redirect");
    assert.equal(entry.launchId, launchId);
  } finally { await feature.dispose(); }
});

test("a launched draft's title names its thread natively and outlasts the first message and untitled snapshots", async () => {
  const projectId = fixtureIdentityValues.ProjectId.project;
  const database = createThreadStateDatabase("C:/project", [["thread", "codex"]]);
  await database.identities.threads.start();
  const titleRequests: unknown[] = [];
  const feature = createFeature({
    database,
    getProjectCatalog: () => discoveredProject("C:/project"),
    gitArcs: noGitArcs,
    listSubagents: async () => ({ subagents: [] }),
    harnesses: createHarnesses(async (_harness, request) => {
      if (request.method === "thread/name/set") titleRequests.push(request.params);
      return { id: request.id ?? null, result: request.method === "thread/name/set" ? {} : { data: [] } };
    }),
    resolveProjectById: async () => ({ id: projectId, rootPath: "C:/project" }),
    resolveProjectFromCwd: async cwd => ({ cwd, project: { id: projectId, rootPath: "C:/project" } }),
    transitions: passthroughTransitions,
  });
  try {
    const created = { id: "thread", harness: "codex", name: null, preview: "", status: { type: "idle" }, updatedAt: 1 };
    await feature.admitLaunchedThread(projectId, created as never, {
      launchId: "dc085242-b595-4a51-9bd0-099013ead304", firstMessagePreview: "Fix the login redirect", title: "Login bug",
    });
    assert.deepEqual(titleRequests, [{ name: "Login bug", threadId: "native:thread" }]);
    const untitled = normalizeProviderSidebarEntry("codex", created);
    assert.ok(untitled?.entryKind === "thread");
    await feature.controller.ensureProviderEntry(projectId, untitled);
    const shown = (await feature.controller.getSnapshot(projectId)).entries
      .find(entry => entry.entryKind !== "draft" && entry.threadId === untitled.threadId);
    assert.equal(shown?.title, "Login bug");
  } finally { await feature.dispose(); }
});

test("inactive subagents remain completed but unsettled until an explicit settlement overlay exists", () => {
  assert.deepEqual(normalizeSubagentProviderLifecycle({ kind: "completed", reason: "providerInactive", settled: true }), {
    kind: "completed",
    reason: "providerInactive",
    settled: false,
  });
  const explicitlySettled = { agent: { agentStatus: "completed" as const, turnId: fixtureIdentityValues.WorkbenchTurnId.turn }, kind: "completed" as const, reason: "agentCompleted" as const, settled: true };
  assert.equal(normalizeSubagentProviderLifecycle(explicitlySettled), explicitlySettled);
});

test("provider lifecycle notification mapping is exact and bounded", () => {
  assert.deepEqual(mapProviderLifecycleNotification({
    method: "item/started",
    params: { item: { id: "user", type: "userMessage" }, threadId: "child", turnId: "turn" },
  }), {
    event: { kind: "userInputDelivered", turnId: "turn" }, threadId: "child",
  });
  assert.deepEqual(mapProviderLifecycleNotification({
    method: "turn/started",
    params: { threadId: "child", turn: { id: "new-turn", items: [{ id: "user", type: "userMessage" }] } },
  }), {
    event: { kind: "userInputDelivered", turnId: "new-turn" }, threadId: "child",
  });
  assert.deepEqual(mapProviderLifecycleNotification({ method: "turn/completed", params: { threadId: "child", turn: { id: "turn", status: "completed" } } }), {
    event: { kind: "turnCompleted", status: "completed", turnId: "turn" }, threadId: "child",
  });
  assert.deepEqual(mapProviderLifecycleNotification({ method: "questionnaire/requested", params: { requestKey: "question", threadId: "child", turnId: null } }), {
    event: { kind: "pendingInput", questionnaire: null, requestKey: "question", turnId: null }, threadId: "child",
  });
  // A parent's message reaches its child as Workbench tool output, not a user message, yet still resumes work.
  const agentMessage = { id: "fco", type: "functionCallOutput", namespace: "workbench", name: "agent_message", output: "hi" };
  assert.deepEqual(mapProviderLifecycleNotification({
    method: "item/completed",
    params: { item: agentMessage, threadId: "child", turnId: "turn" },
  }), {
    event: { kind: "userInputDelivered", turnId: "turn" }, threadId: "child",
  });
  assert.deepEqual(mapProviderLifecycleNotification({
    method: "turn/started",
    params: { threadId: "child", turn: { id: "agent-turn", items: [agentMessage] } },
  }), {
    event: { kind: "userInputDelivered", turnId: "agent-turn" }, threadId: "child",
  });
  assert.equal(mapProviderLifecycleNotification({
    method: "item/completed",
    params: { item: { ...agentMessage, name: "patch_recovery" }, threadId: "child", turnId: "turn" },
  }), null, "passive tool context does not count as delivered input");
  assert.equal(mapProviderLifecycleNotification({
    method: "item/completed",
    params: { item: { id: "agent", type: "agentMessage" }, threadId: "child", turnId: "turn" },
  }), null);
  assert.equal(mapProviderLifecycleNotification({ method: "turn/completed", params: { threadId: "child", turn: { id: "turn", status: "inProgress" } } }), null);
});

test("provider notification observation returns the persisted lifecycle result", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-observation-result-");
  const storageRoot = temporary.path;
  const database = createThreadStateDatabase(storageRoot, [["thread", "codex"]]);
  const provider: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1,
    entryKind: "thread" as const,
    provider: "codex" as const, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"),
    lifecycle: { agent: { agentStatus: "working" as const, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") }, kind: "working" as const, reason: "acceptedIntent" as const, settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Thread",
  };
  database.admitRecord({ ...storedRecordDefaults, ...provider, providerObserved: true });
  await database.identities.threads.start();
  const feature = createFeature({
    database,
    getProjectCatalog: () => ({ data: [], rootPath: storageRoot }),
    gitArcs: noGitArcs,
    harnesses: createHarnesses(async (_harness, request) => ({ id: request.id ?? null, result: { data: [], nextCursor: null } })),
    listSubagents: async () => ({ subagents: [] }),
    resolveProjectById: async () => ({ id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot }),
    resolveProjectFromCwd: async (cwd) => ({ cwd, project: { id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot } }),
    transitions: passthroughTransitions,
  });
  await feature.controller.ensureProviderEntry(fixtureIdentityValues.ProjectId["project"], provider);

  assert.deepEqual(await feature.observeProviderNotification("codex", {
    lifecycle: { threadId: fixtureIdentityValues.WorkbenchThreadId.thread, event: {
      kind: "turnCompleted", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"), status: "completed",
    } }, turnStarted: null, displayLabel: null,
  }), {
    event: { kind: "turnCompleted", status: "completed", turnId: "turn" },
    lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
    threadId: "thread",
  });
  assert.deepEqual((await database.readThreadStateRecords({
    selection: "threads", projectId: fixtureIdentityValues.ProjectId["project"], threadIds: [fixtureIdentityValues.WorkbenchThreadId["thread"]],
  }))[0]?.lifecycle, { kind: "needsAttention", reason: "noActiveTurn", settled: false });

  await feature.dispose();
  await temporary.dispose();
});

test("settlement succeeds when the thread's project worktree is gone", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-settle-missing-worktree-");
  const storageRoot = temporary.path;
  const database = createThreadStateDatabase(storageRoot, [["thread-one", "codex"]]);
  const entry: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread-one"),
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Thread one",
  };
  database.admitRecord({ ...storedRecordDefaults, ...entry, providerObserved: true });
  const feature = createFeature({
    database,
    getProjectCatalog: () => ({ data: [], rootPath: storageRoot }),
    gitArcs: noGitArcs,
    harnesses: createHarnesses(async (_harness, request) => ({ id: request.id ?? null, result: { data: [], nextCursor: null } })),
    listSubagents: async () => ({ subagents: [] }),
    // The project folder is gone, so its worktree cannot be resolved.
    resolveProjectById: async () => { throw new Error("Project is missing a .git marker."); },
    resolveProjectFromCwd: async cwd => ({ cwd, project: { id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot } }),
    transitions: passthroughTransitions,
  });
  await feature.controller.readProject(fixtureIdentityValues.ProjectId.project);
  await feature.controller.ensureProviderEntry(fixtureIdentityValues.ProjectId.project, entry);
  const settled = await feature.controller.handleRequest("observer", {
    threadId: entry.threadId, method: "workbench/thread-state/settle", projectId: fixtureIdentityValues.ProjectId.project,
  });
  assert.equal("result" in settled ? (settled.result as { accepted?: boolean }).accepted : false, true);
  const [record] = await database.readThreadStateRecords({
    selection: "threads", projectId: fixtureIdentityValues.ProjectId.project, threadIds: [entry.threadId],
  });
  assert.equal(record?.lifecycle.settled, true);
  await feature.dispose();
  await temporary.dispose();
});

test("settlement waits only on Git ownership of the settling thread, never on unrelated repository writes", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-settle-ownership-");
  const storageRoot = temporary.path;
  const database = createThreadStateDatabase(storageRoot, [["thread-one", "codex"]]);
  const entry: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread-one"),
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Thread one",
  };
  database.admitRecord({ ...storedRecordDefaults, ...entry, providerObserved: true });
  const transitions = createWorktreeGitTransitions(new WorkbenchThreadTransitionCoordinator());
  let transferredClaims = false;
  const feature = createFeature({
    database,
    getProjectCatalog: () => discoveredProject(storageRoot),
    gitArcs: { ...noGitArcs, blocksThreadSettlement: async () => transferredClaims },
    harnesses: createHarnesses(async (_harness, request) => ({ id: request.id ?? null, result: { data: [], nextCursor: null } })),
    listSubagents: async () => ({ subagents: [] }),
    resolveProjectById: async () => ({ id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot }),
    resolveProjectFromCwd: async cwd => ({ cwd, project: { id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot } }),
    transitions,
  });
  await feature.controller.readProject(fixtureIdentityValues.ProjectId.project);
  await feature.controller.ensureProviderEntry(fixtureIdentityValues.ProjectId.project, entry);
  const settle = async () => {
    const response = await feature.controller.handleRequest("observer", {
      threadId: entry.threadId, method: "workbench/thread-state/settle", projectId: fixtureIdentityValues.ProjectId.project,
    });
    return "result" in response ? (response.result as { accepted?: boolean }).accepted : false;
  };
  const drain = async () => { for (let index = 0; index < 20; index += 1) await new Promise<void>(resolve => setImmediate(resolve)); };

  const unrelatedWrite = deferred<void>();
  let settledDuringWrite = false;
  const held = transitions.run(storageRoot, async () => await unrelatedWrite.promise);
  const settling = settle().then(accepted => { settledDuringWrite = accepted === true; });
  await drain();
  const settledBeforeRelease = settledDuringWrite;
  unrelatedWrite.resolve();
  await Promise.all([held, settling]);
  assert.equal(settledBeforeRelease, true);

  const restored = await feature.controller.handleRequest("observer", {
    threadId: entry.threadId, method: "workbench/thread-state/restore", projectId: fixtureIdentityValues.ProjectId.project,
  });
  assert.equal("result" in restored ? (restored.result as { accepted?: boolean }).accepted : false, true);
  const transfer = deferred<void>();
  let settleResult: boolean | undefined;
  const transferring = transitions.ownership([entry.threadId], async () => {
    await transfer.promise;
    transferredClaims = true;
  });
  const blocked = settle().then(accepted => { settleResult = accepted; });
  await drain();
  assert.equal(settleResult, undefined);
  transfer.resolve();
  await Promise.all([transferring, blocked]);
  assert.equal(settleResult, false);

  await feature.dispose();
  await temporary.dispose();
});

test("provider turn-start mapping normalizes the provider start time", () => {
  assert.deepEqual(mapProviderTurnStartedNotification({ method: "turn/started", params: { threadId: "thread", turn: { id: "turn", startedAt: 1_723_456_789 } } }), {
    startedAt: 1_723_456_789_000, threadId: "thread",
  });
  assert.deepEqual(mapProviderTurnStartedNotification({ method: "turn/started", params: { threadId: "thread", turn: { id: "turn" } } }), {
    startedAt: null, threadId: "thread",
  });
});

test("creation installs captured settings before first admission and refreshes only on continuation", async () => {
  for (const harness of ["codex", "copilot", "opencode"] as const) {
    const projectId = fixtureIdentityValues.ProjectId.project;
    const settings = { harness, model: "captured-model", agentPath: null, reasoningEffort: "high", serviceTier: null };
    let model = "later-definition";
    let catalogueReads = 0;
    const database = createThreadStateDatabase();
    await database.seedProject(fixtureIdentityValues.ProjectId["project-b"], { version: 4 });
    const feature = createFeature({
      database,
      getProjectCatalog: () => ({ data: [], rootPath: "C:/workspace" }),
      gitArcs: noGitArcs,
      harnesses: createHarnesses(async () => ({ id: 0, result: { data: [], nextCursor: null } })),
      listSubagents: async () => ({ subagents: [] }),
      readComposerProfiles: async () => {
        catalogueReads++;
        return { profiles: [{ ...settings, model, id: "profile", name: "Profile", createdAt: 1, updatedAt: 1 }] };
      },
      resolveProjectById: async () => ({ id: projectId, rootPath: "C:/workspace" }),
      resolveProjectFromCwd: async cwd => ({ cwd, project: { id: projectId, rootPath: "C:/workspace" } }),
      transitions: passthroughTransitions,
    });
    try {
      const captured = await feature.captureCreationProfile(harness, "C:/workspace", {
        kind: "snapshot", selection: { kind: "profile", profileId: "profile", settings },
      });
      const native = { ...await feature.observeThread(providerThread("C:/workspace", "created"), harness), harness };
      await feature.installCreatedProfile(harness, native, captured.selection);
      assert.equal(catalogueReads, 0);
      assert.deepEqual((await feature.readProviderProfile(harness, native)).selection, captured.selection);
      const signal = new AbortController().signal;
      const first = await feature.withProviderProfileAdmission(harness, native, async profile => {
        assert.equal(profile.selection.settings.model, "captured-model");
        return { accepted: true, result: "first" };
      }, signal, false);
      assert.equal(first.result, "first");
      assert.equal(catalogueReads, 0);
      await feature.withProviderProfileAdmission(harness, native, async profile => {
        assert.equal(profile.selection.settings.model, "later-definition");
        return { accepted: true, result: "continued" };
      }, signal);
      assert.equal(catalogueReads, 1);
      assert.equal((await feature.readProviderProfile(harness, native)).selection.settings.model, "later-definition");
      const entries = (await feature.controller.getSnapshot(projectId)).entries;
      const created = entries.find(entry => entry.entryKind !== "draft");
      assert.ok(created);
      const slot = { kind: "thread" as const, projectId, threadId: created.threadId };
      model = "preview-definition";
      assert.equal((await feature.controller.readComposerProfileTarget(slot))?.settings.model, model);
      assert.equal((await feature.readProviderProfile(harness, native)).selection.settings.model, "later-definition");
      model = "rejected-definition";
      await assert.rejects(feature.withProviderProfileAdmission(harness, native, async () => {
        throw new Error("Native admission failed");
      }, signal), /Native admission failed/);
      assert.equal((await feature.readProviderProfile(harness, native)).selection.settings.model, "later-definition");
      assert.equal((await feature.controller.readComposerProfileTarget(slot))?.settings.model, model);
      await assert.rejects(feature.captureCreationProfile(harness, "C:/workspace", {
        kind: "target", slot: { kind: "new-thread", projectId: fixtureIdentityValues.ProjectId["project-b"] },
      }), /another project/);
    } finally { await feature.dispose(); }
  }
});

test("accepted newer work drops an unchanged questionnaire before a hold can act", async () => {
  const h = await questionnaireHarness();
  try {
    await h.feature.controller.observeLifecycle(h.provider.threadId, {
      kind: "acceptedIntent", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("new-turn"),
    });
    h.state.turn = { id: "native:new-turn", status: "inProgress", items: [] };
    const result = await h.feature.controller.handleRequest("observer", {
      method: "workbench/thread-state/questionnaire/hold", projectId: fixtureIdentityValues.ProjectId.project,
      threadId: h.provider.threadId, requestKey: h.questionnaire.requestKey,
    });
    assert.equal("result" in result && (result.result as { accepted: boolean }).accepted, false);
    const entry = await h.read();
    assert.ok(entry?.entryKind === "thread");
    assert.equal(entry.lifecycle.kind, "working");
    assert.equal(entry.pendingQuestionnaire, null);
  } finally { await h.feature.dispose(); }
});

test("agent status records completion without dismissing pending input or reading the provider", async () => {
  const h = await questionnaireHarness();
  try {
    await h.feature.controller.observeLifecycle(h.provider.threadId, { kind: "recoveryFailed" });
    h.requests.length = 0;
    const result = await h.feature.handleManagedThreadRequest({
      id: "status", method: "workbench/thread/status",
      params: { callerThreadId: h.provider.threadId, cwd: "C:/workspace", status: "completed" },
    });
    assert.equal(result.error, undefined);
    const entry = await h.read();
    assert.equal(entry?.lifecycle.kind, "needsAttention");
    assert.ok(entry && "agent" in entry.lifecycle);
    assert.equal(entry.lifecycle.agent?.agentStatus, "completed");
    assert.ok(result.result && typeof result.result === "object" && "agentStatus" in result.result);
    assert.equal(result.result.agentStatus, "completed");
    assert.deepEqual(h.requests, []);
  } finally { await h.feature.dispose(); }
});

test("agent status lands on the canonical live turn before that turn's acceptance is published", async () => {
  const h = await questionnaireHarness();
  try {
    await h.feature.controller.observeLifecycle(h.provider.threadId, { kind: "recoveryFailed" });
    h.state.turn = { id: "native:new-turn", status: "inProgress", items: [] };
    const result = await h.feature.handleManagedThreadRequest({
      id: "status", method: "workbench/thread/status",
      params: { callerThreadId: h.provider.threadId, cwd: "C:/workspace", status: "completed" },
    });
    assert.equal(result.error, undefined);
    const marked = await h.read();
    assert.ok(marked?.entryKind === "thread" && marked.lifecycle.kind === "working");
    const liveTurnId = marked.lifecycle.agent.turnId;
    assert.ok(liveTurnId);
    assert.equal(marked.lifecycle.agent.agentStatus, "completed");
    await h.feature.controller.observeLifecycle(h.provider.threadId, { kind: "acceptedIntent", turnId: liveTurnId });
    await h.feature.controller.observeLifecycle(h.provider.threadId, { kind: "turnCompleted", status: "completed", turnId: liveTurnId });
    assert.equal((await h.read())?.lifecycle.kind, "completed");
  } finally { await h.feature.dispose(); }
});

test("MCP admission consumes translated metadata without additional provider reads", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-mcp-admission-");
  const storageRoot = temporary.path;
  const requests: JsonRpcRequest[] = [];
  const resolvedCwds: string[] = [];
  const feature = createFeature({
    database: createThreadStateDatabase(),
    getProjectCatalog: () => ({ data: [], rootPath: storageRoot }),
    gitArcs: noGitArcs,
    harnesses: createHarnesses(async (_harness, request) => {
      requests.push(request);
      return {
        id: request.id ?? null,
        result: {
          thread: providerThread(storageRoot, "thread", {
            id: "thread",
            name: "Thread",
            status: { type: "idle" },
            turns: [],
            updatedAt: 1,
            createdAt: 1,
          }),
        },
      };
    }),
    listSubagents: async () => ({ subagents: [] }),
    resolveProjectById: async () => ({ id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot }),
    resolveProjectFromCwd: async (cwd) => {
      resolvedCwds.push(cwd);
      if (cwd !== storageRoot) throw new Error("Unowned cwd");
      return { cwd, project: { id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot } };
    },
    transitions: passthroughTransitions,
  });

  const observed = await feature.observeThread(providerThread(storageRoot, "thread", { id: "thread" }));
  assert.deepEqual(await feature.getProviderMcpState(observed), {
    generation: null,
    projectId: fixtureIdentityValues.ProjectId.project,
  });
  assert.deepEqual(requests, []);
  const selection = {
    kind: "custom" as const,
    settings: {
      agentPath: "library:agents/lily.md", harness: "codex" as const,
      model: "daemon-model", reasoningEffort: null, serviceTier: null,
    },
  };
  const savedEntry = (await feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"])).entries.find(entry => entry.entryKind === "thread");
  assert.ok(savedEntry?.entryKind === "thread");
  await feature.controller.setComposerProfileTarget({ kind: "thread", projectId: fixtureIdentityValues.ProjectId["project"], threadId: savedEntry.threadId }, selection);
  const provider: ThreadReadResponse["thread"] = {
    cwd: storageRoot, id: "thread", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("untrusted-provider-project"), status: { type: "notLoaded" }, turns: [], updatedAt: 1,
    agentNickname: null, agentRole: null, canAcceptDirectInput: null, cliVersion: "", createdAt: 1,
    environments: null, originator: null, daybreakEnabled: null, daybreakProgramPropagationEnrolled: null,
    ephemeral: false, extra: null, forkedFromId: null, attachedToThreadId: null, gitInfo: null, historyMode: "legacy",
    model: null, modelProvider: "openai", name: null, parentThreadId: null, path: null, preview: "",
    reasoningEffort: null, recencyAt: null, section: null, sectionEnteredAt: null,
    sessionId: "thread", source: "cli", threadSource: null,
  };
  assert.deepEqual(await feature.readProviderProfile("codex", await feature.observeThread(provider)), {
    cwd: storageRoot, projectId: fixtureIdentityValues.ProjectId.project, selection, subagentName: null,
  });
  assert.equal(resolvedCwds.at(-1), storageRoot);
  await assert.rejects(async () => feature.readProviderProfile("codex", await feature.observeThread({ ...provider, cwd: "/unowned" })), /Unowned cwd/u);

  await feature.dispose();
  await temporary.dispose();
});

for (const foreignPage of ["first", "last"] as const) {
  test(`foreign provider rows on the ${foreignPage} page cannot poison Codex message preparation`, async () => {
    const projectId = fixtureIdentityValues.ProjectId["project-a"];
    const otherProjectId = fixtureIdentityValues.ProjectId["project-b"];
    const database = createThreadStateDatabase();
    await database.seedProject(projectId, { version: 4 });
    await database.seedProject(otherProjectId, { version: 4 });
    const local = providerThread("C:/project-a", "local");
    const neighbour = providerThread("C:/project-a", "copilot-neighbour");
    const foreign = providerThread("C:/project-b", "foreign");
    const releaseListing = deferred<void>();
    const reconciled = deferred<void>();
    const selection = {
      kind: "custom" as const,
      settings: {
        agentPath: null, harness: "codex" as const,
        model: "selected-model", reasoningEffort: null, serviceTier: null,
      },
    };
    const feature = createFeature({
      database,
      getProjectCatalog: () => ({ data: [], rootPath: "C:/" }),
      gitArcs: noGitArcs,
      harnesses: createHarnesses(async (harness, request) => {
        if (request.method === "thread/read") return { id: request.id ?? null, result: { thread: local } };
        await releaseListing.promise;
        if (harness !== "codex") return { id: request.id ?? null, result: { data: [], nextCursor: null } };
        const last = Boolean((request.params as { cursor?: string }).cursor);
        return { id: request.id ?? null, result: {
          data: [...(!last ? [neighbour] : []), ...(last === (foreignPage === "last") ? [foreign] : [])],
          nextCursor: last ? null : "last",
        } };
      }),
      listSubagents: async () => ({ subagents: [] }),
      onProject: snapshot => {
        if ("freshness" in snapshot && (snapshot.freshness === "fresh" || snapshot.error)) reconciled.resolve();
      },
      resolveProjectById: async id => ({ id: fixtureIdentitySchemas.ProjectIdSchema.parse(id), rootPath: id === projectId ? local.cwd : foreign.cwd }),
      resolveProjectFromCwd: async cwd => ({ cwd, project: {
        id: cwd === local.cwd ? projectId : otherProjectId, rootPath: cwd,
      } }),
      transitions: passthroughTransitions,
    });
    try {
      await feature.controller.setComposerProfileTarget({ kind: "new-thread", projectId }, selection);
      await feature.controller.readProject(projectId);
      releaseListing.resolve();
      await reconciled.promise;
      const observed = await feature.observeThread(local);
      await feature.getProviderMcpState(observed);
      const localIdentity = await database.identities.threads.resolve({
        threadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse(local.id), harness: "codex",
      });
      assert.ok(localIdentity);
      await feature.controller.setComposerProfileTarget({ kind: "thread", projectId, threadId: localIdentity.threadId }, selection);
      const neighbourIdentity = await database.identities.threads.resolve({
        threadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse(neighbour.id), harness: "codex",
      });
      assert.ok(neighbourIdentity);
      const neighbourBefore = database.repository.readRecords({ selection: "threads", threadIds: [neighbourIdentity.threadId] });
      const commit = database.commitThreadState.bind(database);
      database.commitThreadState = async changes => {
        assert.ok(changes.records?.every(record => record.threadId !== neighbourIdentity.threadId) ?? true);
        await commit(changes);
      };
      assert.deepEqual(await feature.readProviderProfile("codex", observed), {
        cwd: local.cwd, projectId, selection, subagentName: null,
      });
      assert.deepEqual(await feature.getProviderMcpState(observed), { generation: null, projectId });
      await feature.setProviderMcpGeneration(projectId, localIdentity.threadId, "generation");
      assert.deepEqual(await feature.getProviderMcpState(observed), { generation: "generation", projectId });
      const snapshot = await feature.controller.getSnapshot(projectId);
      assert.equal(snapshot.error, null);
      assert.equal(snapshot.entries.length, 2);
      const foreignIdentity = await database.identities.threads.resolve({
        threadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse(foreign.id), harness: "codex",
      });
      assert.equal(foreignIdentity?.projectId, otherProjectId);
      assert.equal(database.repository.readProject(projectId).records.length, 2);
      assert.deepEqual(database.repository.readRecords({ selection: "threads", threadIds: [neighbourIdentity.threadId] }), neighbourBefore);
      assert.equal(database.repository.readProject(otherProjectId).records.length, 0);
    } finally {
      releaseListing.resolve();
      await feature.dispose();
    }
  });
}

test("a relationship committed during provider pagination remains a subagent after final reconciliation", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-subagent-race-");
  const storageRoot = temporary.path;
  const secondPageStarted = deferred<void>();
  const releaseSecondPage = deferred<void>();
  let relationships: WorkbenchSubagentRelationship[] = [];
  const relationship: WorkbenchSubagentRelationship = {
    createdAt: 1,
    cwd: storageRoot,
    directSubagentIndex: 0,
    name: "Mimi",
    parentThreadId: fixtureIdentityValues.WorkbenchThreadId["parent"],
    profileId: "profile",
    profileName: "Lily",
    projectId: fixtureIdentityValues.ProjectId["project"],
    threadId: fixtureIdentityValues.WorkbenchThreadId["child"],
    title: "Inspect code",
    updatedAt: 2,
  };
  const feature = createFeature({
    database: createThreadStateDatabase(storageRoot, [["child", "codex"], ["parent", "codex"]]),
    getProjectCatalog: () => ({ data: [], rootPath: storageRoot }),
    gitArcs: noGitArcs,
    harnesses: createHarnesses(async (harness, request) => {
      if (request.method === "thread/read") {
        return { id: request.id ?? null, result: { thread: providerThread(storageRoot, "child", { name: "Child", updatedAt: 2 }) } };
      }
      const cursor = (request.params as { cursor?: string | null }).cursor ?? null;
      if (harness !== "codex") return { id: request.id ?? null, result: { data: [], nextCursor: null } };
      if (!cursor) return { id: request.id ?? null, result: { data: [providerThread(storageRoot, "child", { name: "Child", updatedAt: 2 })], nextCursor: "next" } };
      secondPageStarted.resolve();
      await releaseSecondPage.promise;
      return { id: request.id ?? null, result: { data: [], nextCursor: null } };
    }),
    listSubagents: async () => ({ subagents: relationships }),
    resolveProjectById: async () => ({ id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot }),
    resolveProjectFromCwd: async (cwd) => ({ cwd, project: { id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot } }),
    transitions: passthroughTransitions,
  });

  await feature.controller.readProject(fixtureIdentityValues.ProjectId["project"]);
  await secondPageStarted.promise;
  relationships = [relationship];
  await feature.installSubagentRelationship(relationship);
  releaseSecondPage.resolve();
  await waitFor(async () => (await feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"])).freshness === "fresh", "Final provider reconciliation did not finish.");
  const child = (await feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"])).entries.find((entry) => entry.entryKind !== "draft" && entry.threadId === "child");
  assert.equal(child?.entryKind, "subagent");
  await feature.dispose();
  await temporary.dispose();
});

test("a project gone from the catalogue reconciles quietly as stored, without asking providers or failing", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-feature-");
  const providerCalls: string[] = [];
  const logs: string[] = [];
  const feature = createFeature({
    database: createThreadStateDatabase(temporary.path, [["child", "codex"]]),
    getProjectCatalog: () => ({ data: [], rootPath: temporary.path }),
    gitArcs: noGitArcs,
    harnesses: createHarnesses(async (harness, request) => {
      providerCalls.push(`${harness}:${request.method}`);
      return { id: request.id ?? null, result: { data: [], nextCursor: null } };
    }),
    listSubagents: async () => ({ subagents: [] }),
    log: entry => logs.push(formatProcessLog(entry).replace(/\u001b\[[0-9;]*m/gu, "")),
    resolveProjectById: async () => { throw new Error("Unknown project."); },
    resolveProjectFromCwd: async () => { throw new Error("Unknown project."); },
    transitions: passthroughTransitions,
  });
  try {
    await feature.controller.readProject(fixtureIdentityValues.ProjectId["project"]);
    await waitFor(async () => (await feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"])).freshness === "fresh",
      "Reconciliation of a vanished project did not finish fresh.");
    const snapshot = await feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"]);
    assert.equal(snapshot.error, null);
    assert.deepEqual(providerCalls.filter(call => call.endsWith("thread/list")), []);
    assert.deepEqual(logs.filter(message => /Unknown project/u.test(message)), []);
  } finally {
    await feature.dispose();
    await temporary.dispose();
  }
});

test("provider reconciliation publishes its first page before deeper history and retains relationship and git state", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-feature-");
  const storageRoot = temporary.path;
  const publications: WorkbenchThreadSidebarSnapshot[] = [];
  const starts: string[] = [];
  const codexCursors: Array<string | null> = [];
  const codexRequests: Array<Record<string, unknown>> = [];
  let releaseCodexNext: () => void = () => {};
  const codexNextGate = new Promise<void>((resolve) => { releaseCodexNext = resolve; });
  const lifecycleState = {
    checkpointCommit: "a".repeat(40),
    claimedPaths: ["one.txt"],
    intentDescription: "Keep the parent claim visible.",
    intentName: "parent claim",
    phase: "active" as const,
    proposals: [
      { proposalId: "proposal-one", status: "proposed" as const },
      { proposalId: "proposal-two", status: "committed" as const },
    ],
    reloadScopes: ["server:mcp" as const],
    threadId: fixtureIdentityValues.WorkbenchThreadId.parent,
    updatedAt: "2026-08-19T00:00:00.000Z",
  };
  const planState = {
    checkpointCommit: "b".repeat(40),
    intentDescription: "Plan around the active owner.",
    intentName: "planned overlap",
    scopePaths: ["one.txt", "two.txt"],
    reloadScopes: ["server:core" as const],
    threadId: fixtureIdentityValues.WorkbenchThreadId.parent,
    updatedAt: "2026-08-20T00:00:00.000Z",
  };
  let lifecycleListCalls = 0;
  const gitArcs = {
    blocksThreadSettlement: async () => true,
    findLifecycleState: async () => lifecycleState,
    findPlanState: async () => planState,
    listLifecycleStates: async () => { lifecycleListCalls += 1; return [lifecycleState]; },
    listPlanStates: async () => [planState],
  };
  const feature = createFeature({
    database: createThreadStateDatabase(storageRoot, [["parent", "codex"], ["child", "codex"]]),
    getProjectCatalog: () => discoveredProject(storageRoot),
    gitArcs,
    listSubagents: async () => ({
      subagents: [{
        createdAt: 1,
        cwd: "C:/projects/project",
        directSubagentIndex: 0,
        name: "Child",
        parentThreadId: fixtureIdentityValues.WorkbenchThreadId.parent,
        profileId: "default",
        profileName: "Default",
        projectId: fixtureIdentityValues.ProjectId.project,
        threadId: fixtureIdentityValues.WorkbenchThreadId.child,
        title: "Child",
        updatedAt: 2,
      }],
    }),
    onProject: snapshot => { publications.push(snapshot); },
    harnesses: createHarnesses(async (harness, request) => {
      const params = request.params as { cursor?: string | null };
      if (!starts.includes(harness)) starts.push(harness);
      if (harness === "codex") {
        codexRequests.push(request);
        codexCursors.push(params.cursor ?? null);
        if (params.cursor) {
          await codexNextGate;
          return { id: request.id ?? null, result: { data: [providerThread(storageRoot, "parent", { name: "Parent", updatedAt: 3 })], nextCursor: null } };
        }
        return { id: request.id ?? null, result: { data: [providerThread(storageRoot, "child", { name: "Child provider", updatedAt: 2 })], nextCursor: "codex-next" } };
      }
      return { id: request.id ?? null, result: { data: [], nextCursor: null } };
    }),
    resolveProjectById: async () => ({ id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot }),
    resolveProjectFromCwd: async cwd => ({ cwd, project: { id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot } }),
    transitions: passthroughTransitions,
  });

  await feature.controller.readProject(fixtureIdentityValues.ProjectId["project"]);
  await waitFor(() => publications.some((snapshot) => "entries" in snapshot && snapshot.entries.some((entry) => entry.entryKind !== "draft" && entry.provider === "codex")), "First page did not publish while deeper history remained pending.");
  assert.deepEqual(starts, installedProviderKeys);
  assert.deepEqual(codexCursors, [null, "codex-next"]);
  assert.equal(codexRequests[0]?.workbenchRequestSource, "autoRefresh");
  assert.deepEqual(codexRequests[0]?.params, {
    archived: false,
    cursor: null,
    cwd: storageRoot,
    limit: 50,
    sortDirection: "desc",
    sortKey: "updated_at",
    useStateDbOnly: true,
  });
  const progressive = [...publications].reverse().find((snapshot) => "entries" in snapshot && snapshot.entries.some((entry) => entry.entryKind === "subagent"));
  assert.equal(progressive && "entries" in progressive ? progressive.freshness : null, "partial");

  releaseCodexNext();
  await waitFor(() => publications.some((snapshot) => "entries" in snapshot && snapshot.entries.some((entry) => entry.entryKind !== "draft" && entry.threadId === "parent")), "Deep Codex page did not publish its claimed parent.");
  const final = [...publications].reverse().find((snapshot) => "entries" in snapshot);
  assert.ok(final && "entries" in final);
  assert.equal(final.freshness, "fresh");
  assert.equal(final.error, null);
  assert.equal(final.entries.some((entry) => entry.entryKind === "subagent" && entry.threadId === "child"), true);
  const parent = final.entries.find((entry) => entry.entryKind !== "draft" && entry.threadId === "parent");
  assert.ok(parent && parent.entryKind !== "draft");
  assert.deepEqual({ gitArc: parent.gitArc, gitArcPlan: parent.gitArcPlan, lifecycleListCalls }, {
    gitArc: {
      checkpointCommit: lifecycleState.checkpointCommit,
      claimedPaths: ["one.txt"],
      intentDescription: lifecycleState.intentDescription,
      intentName: lifecycleState.intentName,
      phase: "active",
      proposals: lifecycleState.proposals,
      stashedPaths: [],
      updatedAt: lifecycleState.updatedAt,
    },
    gitArcPlan: {
      checkpointCommit: planState.checkpointCommit,
      intentDescription: planState.intentDescription,
      intentName: planState.intentName,
      scopePaths: planState.scopePaths,
      updatedAt: planState.updatedAt,
    },
    lifecycleListCalls: 2,
  });
  const refreshedParent = await feature.controller.refreshGitArcState(fixtureIdentityValues.ProjectId["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("parent"));
  assert.equal(refreshedParent?.threadId, "parent");
  assert.deepEqual((refreshedParent as { gitArc?: unknown } | null)?.gitArc, {
    checkpointCommit: lifecycleState.checkpointCommit,
    claimedPaths: ["one.txt"],
    intentDescription: lifecycleState.intentDescription,
    intentName: lifecycleState.intentName,
    phase: "active",
    proposals: lifecycleState.proposals,
    stashedPaths: [],
    updatedAt: lifecycleState.updatedAt,
  });
  assert.deepEqual(refreshedParent?.entryKind === "thread" ? refreshedParent.gitArcPlan : null, {
    checkpointCommit: planState.checkpointCommit,
    intentDescription: planState.intentDescription,
    intentName: planState.intentName,
    scopePaths: planState.scopePaths,
    updatedAt: planState.updatedAt,
  });
  await feature.dispose();
  await temporary.dispose();
});

test("deep provider pages serialize across projects while both newest pages start immediately", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-pagination-");
  const storageRoot = temporary.path;
  const projectRoots = new Map<string, string>([
    [fixtureIdentityValues.ProjectId["project-a"], path.join(storageRoot, "project-a")],
    [fixtureIdentityValues.ProjectId["project-b"], path.join(storageRoot, "project-b")],
  ]);
  await Promise.all([...projectRoots.values()].map((rootPath) => fs.mkdir(rootPath)));
  const firstDeepGate = deferred<void>();
  const secondDeepGate = deferred<void>();
  const firstPages: string[] = [];
  const deepPages: string[] = [];
  let activeDeepPages = 0;
  let maximumActiveDeepPages = 0;
  const database = createThreadStateDatabase();
  for (const id of projectRoots.keys()) await database.seedProject(fixtureIdentitySchemas.ProjectIdSchema.parse(id), { version: 4 });
  const feature = createFeature({
    database,
    getProjectCatalog: () => ({ data: [], rootPath: "C:/projects" }),
    gitArcs: noGitArcs,
    listSubagents: async () => ({ subagents: [] }),
    harnesses: createHarnesses(async (harness, request) => {
      const params = request.params as { cursor?: string | null; cwd: string };
      if (harness !== "codex") return { id: request.id ?? null, result: { data: [], nextCursor: null } };
      if (!params.cursor) {
        firstPages.push(params.cwd);
        return { id: request.id ?? null, result: { data: [], nextCursor: "next" } };
      }
      deepPages.push(params.cwd);
      activeDeepPages += 1;
      maximumActiveDeepPages = Math.max(maximumActiveDeepPages, activeDeepPages);
      await (deepPages.length === 1 ? firstDeepGate.promise : secondDeepGate.promise);
      activeDeepPages -= 1;
      return { id: request.id ?? null, result: { data: [], nextCursor: null } };
    }),
    resolveProjectById: async (projectId) => ({ id: fixtureIdentitySchemas.ProjectIdSchema.parse(projectId), rootPath: projectRoots.get(projectId) ?? storageRoot }),
    resolveProjectFromCwd: async () => { throw new Error("Not used by this test."); },
    transitions: passthroughTransitions,
  });

  await Promise.all([feature.controller.readProject(fixtureIdentityValues.ProjectId["project-a"]), feature.controller.readProject(fixtureIdentityValues.ProjectId["project-b"])]);
  await waitFor(() => firstPages.length === 2 && deepPages.length === 1, "Newest pages did not start before serialized continuation work.");
  assert.deepEqual(new Set(firstPages), new Set(projectRoots.values()));
  assert.equal(maximumActiveDeepPages, 1);
  firstDeepGate.resolve();
  await waitFor(() => deepPages.length === 2, "Second deep page did not start after the first completed.");
  assert.equal(maximumActiveDeepPages, 1);
  secondDeepGate.resolve();
  await feature.dispose();
  await temporary.dispose();
});

test("managed title commands use the workbench-recorded title as the mutation precondition", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-managed-title-");
  const storageRoot = temporary.path;
  const requests: Array<{ harness: string; method: string; params: unknown }> = [];
  let providerName: string | null = "Current task";
  let providerPreview: string | null = "Initial request";
  const feature = createFeature({
    database: createThreadStateDatabase("C:/workspace", [["thread-one", "codex"]]),
    getProjectCatalog: () => ({ data: [], rootPath: "C:/projects" }),
    gitArcs: noGitArcs,
    listSubagents: async () => ({ subagents: [] }),
    harnesses: createHarnesses(async (harness, request) => {
      requests.push({ harness, method: request.method ?? "<no method>", params: request.params });
      if (harness !== "codex") return { id: request.id ?? null, error: { code: -32000, message: "Not found" } };
      if (request.method === "thread/name/set") {
        providerName = String((request.params as { name?: unknown }).name ?? "");
        return { id: request.id ?? null, result: {} };
      }
      return {
        id: request.id ?? null,
        result: {
          thread: providerThread("C:/workspace", "thread-one", {
            name: providerName,
            preview: providerPreview ?? "",
          }),
        },
      };
    }),
    resolveProjectById: async () => ({ id: fixtureIdentityValues.ProjectId.project, rootPath: "C:/workspace" }),
    resolveProjectFromCwd: async (cwd) => ({ cwd, project: { id: fixtureIdentityValues.ProjectId.project, rootPath: "C:/workspace" } }),
    transitions: passthroughTransitions,
  });

  const response = await feature.handleManagedThreadRequest({
    id: 1,
    method: "workbench/thread/title",
    params: { action: "get", callerThreadId: "thread-one", cwd: "C:/workspace" },
  });

  assert.deepEqual(response, {
    id: 1,
    result: { threadId: "thread-one", title: "" },
  });
  assert.deepEqual(requests[0], {
    harness: "codex",
    method: "thread/read",
    params: { includeTurns: false, threadId: "native:thread-one" },
  });
  await waitFor(
    () => requests.some(({ method }) => method === "thread/list"),
    "Provider reconciliation did not run after the managed title read.",
  );

  requests.length = 0;
  const initiallyNamed = await feature.handleManagedThreadRequest({
    id: 2,
    method: "workbench/thread/title",
    params: { action: "set", callerThreadId: "thread-one", cwd: "C:/workspace", title: "Current task" },
  });
  assert.deepEqual(initiallyNamed, {
    id: 2,
    result: { changed: true, threadId: "thread-one", title: "Current task" },
  });

  const named = await feature.handleManagedThreadRequest({
    id: 3,
    method: "workbench/thread/title",
    params: { action: "get", callerThreadId: "thread-one", cwd: "C:/workspace" },
  });
  assert.deepEqual(named, {
    id: 3,
    result: { threadId: "thread-one", title: "Current task" },
  });

  const providerSetCount = requests.filter(({ method }) => method === "thread/name/set").length;
  for (const [id, currentTitle] of [[31, undefined], [32, "Stale task"]] as const) {
    const alreadyCurrent = await feature.handleManagedThreadRequest({
      id,
      method: "workbench/thread/title",
      params: {
        action: "set",
        callerThreadId: "thread-one",
        ...(currentTitle ? { currentTitle } : {}),
        cwd: "C:/workspace",
        title: "Current task",
      },
    });
    assert.deepEqual(alreadyCurrent, {
      id,
      result: { changed: false, threadId: "thread-one", title: "Current task" },
    });
  }
  assert.equal(requests.filter(({ method }) => method === "thread/name/set").length, providerSetCount);

  const missingCurrentTitle = await feature.handleManagedThreadRequest({
    id: 4,
    method: "workbench/thread/title",
    params: { action: "set", callerThreadId: "thread-one", cwd: "C:/workspace", title: "Narrow sidequest" },
  });
  assert.equal(missingCurrentTitle.id, 4);
  assert.equal(missingCurrentTitle.error?.code, -32000);
  assert.match(missingCurrentTitle.error?.message ?? "", /Current title: "Current task"/u);

  const staleCurrentTitle = await feature.handleManagedThreadRequest({
    id: 5,
    method: "workbench/thread/title",
    params: {
      action: "set",
      callerThreadId: "thread-one",
      currentTitle: "Wrong title",
      cwd: "C:/workspace",
      title: "Narrow sidequest",
    },
  });
  assert.equal(staleCurrentTitle.id, 5);
  assert.equal(staleCurrentTitle.error?.code, -32000);
  assert.match(staleCurrentTitle.error?.message ?? "", /Current title: "Current task"/u);

  const renamed = await feature.handleManagedThreadRequest({
    id: 6,
    method: "workbench/thread/title",
    params: {
      action: "set",
      callerThreadId: "thread-one",
      currentTitle: "Current task",
      cwd: "C:/workspace",
      title: "New overarching task",
    },
  });
  assert.deepEqual(renamed, {
    id: 6,
    result: { changed: true, threadId: "thread-one", title: "New overarching task" },
  });
  // Only the two accepted sets may rename the provider.
  assert.equal(requests.filter(({ method }) => method === "thread/name/set").length, 2);

  const titleEntry = (await feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"])).entries.find((entry) => (
    entry.entryKind !== "draft" && entry.threadId === "thread-one"
  ));
  assert.deepEqual(
    titleEntry && "previousTitles" in titleEntry
      ? (titleEntry.previousTitles as Array<{ title: string }>).map((entry) => entry.title)
      : [],
    ["Current task"],
  );

  providerName = "New thread";
  providerPreview = "Initial request";
  const providerLabelCannotClear = await feature.handleManagedThreadRequest({
    id: 7,
    method: "workbench/thread/title",
    params: { action: "get", callerThreadId: "thread-one", cwd: "C:/workspace" },
  });
  assert.deepEqual(providerLabelCannotClear, {
    id: 7,
    result: { threadId: "thread-one", title: "New overarching task" },
  });

  const stillNamed = await feature.handleManagedThreadRequest({
    id: 8,
    method: "workbench/thread/title",
    params: { action: "set", callerThreadId: "thread-one", cwd: "C:/workspace", title: "Second useful title" },
  });
  assert.equal(stillNamed.error?.code, -32000);
  assert.match(stillNamed.error?.message ?? "", /Current title: "New overarching task"/u);
  assert.equal(requests.filter(({ method }) => method === "thread/name/set").length, 2);
  await feature.dispose();
  await temporary.dispose();
});

test("Git snapshot reconciliation failures reach the bounded feature log", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-git-failure-");
  const storageRoot = temporary.path;
  const logs: string[] = [];
  const feature = createFeature({
    database: createThreadStateDatabase(),
    getProjectCatalog: () => discoveredProject("C:/workspace"),
    gitArcs: { ...noGitArcs, listLifecycleStates: async () => { throw new Error("Git snapshot exploded."); } },
    listSubagents: async () => ({ subagents: [] }),
    log: entry => logs.push(formatProcessLog(entry).replace(/\u001b\[[0-9;]*m/gu, "")),
    harnesses: createHarnesses(async () => { throw new Error("Provider reconciliation must not start after the initial Git snapshot fails."); }),
    resolveProjectById: async () => ({ id: fixtureIdentityValues.ProjectId.project, rootPath: "C:/workspace" }),
    resolveProjectFromCwd: async (cwd) => ({ cwd, project: { id: fixtureIdentityValues.ProjectId.project, rootPath: "C:/workspace" } }),
    transitions: passthroughTransitions,
  });

  await feature.controller.readProject(fixtureIdentityValues.ProjectId["project"]);
  await waitFor(() => logs.length === 1, "Git snapshot reconciliation failure was not logged.");
  assert.ok(logs[0]?.includes(fixtureIdentityValues.ProjectId.project));
  assert.match(logs[0] ?? "", /reconciliation failed\n.*Git snapshot exploded\./u);
  assert.equal((await feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"])).error, "Git snapshot exploded.");
  await feature.dispose();
  await temporary.dispose();
});

test("expired settled threads reach repository retention through the feature boundary", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-retention-feature-");
  const storageRoot = temporary.path;
  const identity = { harness: "codex" as const, threadId: "expired-thread" };
  const database = createThreadStateDatabase();
  await database.seedProject(fixtureIdentityValues.ProjectId.project, {
    drafts: [],
    records: [{
      activityAt: 1,
      entryKind: "thread",
      identity,
      lifecycle: { kind: "completed", reason: "userCompleted", settled: true },
      metadata: { archived: false, pinned: false, snoozed: false },
      providerObserved: true,
      settledAt: Date.now() - (15 * 24 * 60 * 60 * 1_000),
      title: "Expired thread",
    }],
    version: 3,
  });
  const pruned: Array<{ projectId: string; identities: ReadonlyArray<{ threadId: string }> }> = [];
  const feature = createFeature({
    database,
    getProjectCatalog: () => ({ data: [], rootPath: storageRoot }),
    gitArcs: {
      ...noGitArcs,
      pruneThreadHistories: async (projectId, identities) => {
        pruned.push({ projectId, identities });
        return { deferredIdentities: [] };
      },
    },
    harnesses: createHarnesses(async (_harness, request) => ({ id: request.id ?? null, result: { data: [], nextCursor: null } })),
    listSubagents: async () => ({ subagents: [] }),
    resolveProjectById: async () => ({ id: fixtureIdentityValues.ProjectId.project, rootPath: "C:/workspace" }),
    resolveProjectFromCwd: async (cwd) => ({ cwd, project: { id: fixtureIdentityValues.ProjectId.project, rootPath: "C:/workspace" } }),
    transitions: passthroughTransitions,
  });

  await feature.controller.readProject(fixtureIdentityValues.ProjectId["project"]);
  await waitFor(() => pruned.length === 1, "Expired thread did not reach Git retention through the feature.");
  assert.deepEqual(pruned, [{ projectId: fixtureIdentityValues.ProjectId.project, identities: [{ threadId: identity.threadId }] }]);
  await feature.dispose();
  await temporary.dispose();
});

test("provider reconciliation cannot overwrite a newer resolved Git arc projection", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-git-reconcile-");
  const storageRoot = temporary.path;
  const secondPageGate = deferred<void>();
  let resolved = false;
  let secondPageStarted = false;
  let transitionCount = 0;
  const activeClaim = { checkpointCommit: "a".repeat(40), claimedPaths: ["owned.ts"], updatedAt: "2026-08-23T00:00:00.000Z" };
  const lifecycleState = () => ({
    checkpointCommit: resolved ? "b".repeat(40) : activeClaim.checkpointCommit,
    claimedPaths: resolved ? [] : activeClaim.claimedPaths,
    intentDescription: "",
    intentName: "settle projection",
    phase: resolved ? "resolved" as const : "active" as const,
    proposals: resolved
      ? [{
        proposalId: "proposal-two",
        rootId: "root",
        status: "committed" as const,
        summary: {
          committedSha: "f".repeat(40),
          description: "accepted description",
          mode: "commit" as const,
          title: "accepted title",
          totals: null,
        },
      }]
      : [{ proposalId: "proposal-one", status: "proposed" as const }],
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread-one"),
    updatedAt: resolved ? "2026-08-23T00:01:00.000Z" : activeClaim.updatedAt,
  });
  const planState = {
    checkpointCommit: "c".repeat(40), intentDescription: "",
    intentName: "old plan", scopePaths: ["owned.ts"], threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread-one"), updatedAt: "2026-08-23T00:00:00.000Z",
  };
  const feature = createFeature({
    database: createThreadStateDatabase(storageRoot, [["thread-one", "codex"]]),
    getProjectCatalog: () => discoveredProject(storageRoot),
    gitArcs: {
      blocksThreadSettlement: async () => !resolved,
      findLifecycleState: async () => lifecycleState(),
      findPlanState: async () => resolved ? null : planState,
      listLifecycleStates: async () => [lifecycleState()],
      listPlanStates: async () => resolved ? [] : [planState],
    },
    listSubagents: async () => ({ subagents: [] }),
    harnesses: createHarnesses(async (harness, request) => {
      if (harness !== "codex") return { error: { code: -32000, message: `${harness} unavailable` }, id: request.id ?? null };
      const cursor = (request.params as { cursor?: string | null }).cursor;
      if (cursor) {
        secondPageStarted = true;
        await secondPageGate.promise;
        return { id: request.id ?? null, result: { data: [], nextCursor: null } };
      }
      return {
        id: request.id ?? null,
        result: { data: [providerThread(storageRoot, "thread-one", { name: "Thread one" })], nextCursor: "next" },
      };
    }),
    resolveProjectById: async () => ({ id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot }),
    resolveProjectFromCwd: async cwd => ({ cwd, project: { id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot } }),
    transitions: {
      ...passthroughTransitions,
      run: async (_key, operation) => {
        transitionCount += 1;
        return await operation();
      },
    },
  });

  await feature.controller.ensureProviderEntry(fixtureIdentityValues.ProjectId["project"], {
    activityAt: 1,
    entryKind: "thread",
    gitArc: {
      checkpointCommit: "d".repeat(40), claimedPaths: ["stale.ts"], intentDescription: "", intentName: "stale arc",
      phase: "active", proposals: [{ proposalId: "stale-proposal", status: "proposed" }], updatedAt: "2026-08-22T00:00:00.000Z",
    },
    gitArcPlan: {
      checkpointCommit: "e".repeat(40), intentDescription: "", intentName: "stale plan",
      scopePaths: ["stale.ts"], updatedAt: "2026-08-22T00:00:00.000Z",
    },
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread-one"),
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Thread one",
  });
  await feature.controller.readProject(fixtureIdentityValues.ProjectId["project"]);
  await waitFor(async () => {
    const snapshot = await feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"]);
    const entry = snapshot.entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "thread-one");
    return transitionCount === 1 && secondPageStarted && entry?.entryKind === "thread"
      && entry.gitArc?.checkpointCommit === activeClaim.checkpointCommit
      && entry.gitArcPlan?.checkpointCommit === planState.checkpointCommit;
  }, "The initial Git snapshot did not repair stale state before provider pagination.");
  resolved = true;
  const refreshed = await feature.controller.refreshGitArcState(fixtureIdentityValues.ProjectId["project"], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread-one"));
  assert.equal(refreshed?.entryKind === "thread" ? refreshed.gitArc?.phase : null, "resolved");
  secondPageGate.resolve();
  await waitFor(async () => {
    const snapshot = await feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"]);
    const entry = snapshot.entries.find((candidate) => candidate.entryKind !== "draft" && candidate.threadId === "thread-one");
    return transitionCount === 2 && entry?.entryKind === "thread" && entry.gitArc?.phase === "resolved" && entry.gitArcPlan === null;
  }, "The final reconciliation did not preserve the resolved Git projection.");
  assert.equal(transitionCount, 2);
  const final = await feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"]);
  const thread = final.entries.find((entry) => entry.entryKind !== "draft" && entry.threadId === "thread-one");
  assert.ok(thread && thread.entryKind === "thread");
  assert.deepEqual(thread.gitArc, {
    checkpointCommit: "b".repeat(40), claimedPaths: [], intentDescription: "", intentName: "settle projection",
    phase: "resolved",
    proposals: [{
      proposalId: "proposal-two",
      rootId: "root",
      status: "committed",
      summary: {
        committedSha: "f".repeat(40),
        description: "accepted description",
        mode: "commit",
        title: "accepted title",
        totals: null,
      },
    }],
    stashedPaths: [],
    updatedAt: "2026-08-23T00:01:00.000Z",
  });
  assert.equal(thread.gitArcPlan, null);
  // The accepted proposal became permanent history, which only the thread observation carries.
  assert.equal(thread.gitCommitHistory, undefined);
  const observed = await feature.controller.readWorkspaceThread({
    projectId: fixtureIdentityValues.ProjectId["project"], subscriptionId: "observer",
    target: { kind: "provider", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread-one") },
  });
  const observedThread = observed.entries[0];
  const ref = { commitSha: "f".repeat(40), historyIndex: 0, rootId: "root" };
  // The live arc still shows the accepted proposal, so accepted history does not count it twice.
  assert.equal(observedThread?.entryKind === "thread" ? observedThread.gitCommitHistory?.count : null, 0);
  assert.deepEqual(await feature.controller.readGitCommitRefs(fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread-one")), [ref]);
  assert.deepEqual(await feature.controller.readGitCommitDetails(
    fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread-one"), [ref],
  ), [{ ...ref, description: "accepted description", sourceProposalId: "proposal-two", title: "accepted title" }]);
  await feature.dispose();
  await temporary.dispose();
});

test("managed resume validates the provider thread before requesting lifecycle-owned replacement", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-managed-resume-");
  const storageRoot = temporary.path;
  const resumes: Array<{ harness: string; threadId: string }> = [];
  const database = createThreadStateDatabase(storageRoot, [["thread-one", "codex"]]);
  database.admitRecord({
    ...storedRecordDefaults,
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread-one"),
    entryKind: "thread", activityAt: 1, title: "Current task", providerObserved: true,
    metadata: { archived: false, pinned: false, snoozed: false },
    lifecycle: { kind: "working", reason: "acceptedIntent", settled: false,
      agent: { agentStatus: "working", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn-one") } },
  });
  const feature = createFeature({
    database,
    getProjectCatalog: () => ({ data: [], rootPath: storageRoot }),
    gitArcs: noGitArcs,
    listSubagents: async () => ({ subagents: [] }),
    canonicalTurn: () => ({ id: "native:turn-one", status: "inProgress" }),
    harnesses: createHarnesses(async (harness, request) => {
      if (request.method === "thread/read" && harness === "codex") {
        assert.equal((request.params as { includeTurns: boolean }).includeTurns, false);
        return {
          id: request.id ?? null,
          result: {
            thread: providerThread(storageRoot, "thread-one", {
              name: "Current task",
              preview: "Initial request",
              status: { type: "active", activeFlags: [] },
              turns: [],
              updatedAt: 1,
            }),
          },
        };
      }
      return { id: request.id ?? null, result: { data: [], nextCursor: null } };
    }, async (harness, threadId) => { resumes.push({ harness, threadId }); }),
    resolveProjectById: async () => ({ id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot }),
    resolveProjectFromCwd: async (cwd) => ({ cwd, project: { id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot } }),
    transitions: passthroughTransitions,
  });

  const response = await feature.handleManagedThreadRequest({
    id: 2,
    method: "workbench/thread/resume",
    params: { callerThreadId: "thread-one", cwd: storageRoot },
  });

  assert.deepEqual(response, {
    id: 2,
    result: { accepted: true, threadId: "thread-one", turnId: "turn-one" },
  });
  assert.deepEqual(resumes, [{ harness: "codex", threadId: "thread-one" }]);
  await feature.dispose();
  await temporary.dispose();
});

test("observed title mutations update the provider and published sidebar together", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-thread-title-");
  const storageRoot = temporary.path;
  const publications: WorkbenchThreadSidebarSnapshot[] = [];
  const titleRequests: Array<{ harness: string; params: unknown }> = [];
  let rejectTitle = false;
  const feature = createFeature({
    database: createThreadStateDatabase(storageRoot, [["thread-one", "codex"]]),
    getProjectCatalog: () => ({ data: [], rootPath: storageRoot }),
    gitArcs: noGitArcs,
    listSubagents: async () => ({ subagents: [] }),
    onProject: snapshot => { publications.push(snapshot); },
    harnesses: createHarnesses(async (harness, request) => {
      if (request.method === "thread/name/set") {
        titleRequests.push({ harness, params: request.params });
        return rejectTitle
          ? { error: { code: -32000, message: "Provider rejected title" }, id: request.id ?? null }
          : { id: request.id ?? null, result: {} };
      }
      return {
        id: request.id ?? null,
        result: {
          data: harness === "codex"
            ? [providerThread(storageRoot, "thread-one", { name: "Old title" })]
            : [],
          nextCursor: null,
        },
      };
    }),
    resolveProjectById: async () => ({ id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot }),
    resolveProjectFromCwd: async (cwd) => ({ cwd, project: { id: fixtureIdentityValues.ProjectId.project, rootPath: storageRoot } }),
    transitions: passthroughTransitions,
  });

  await feature.controller.readProject(fixtureIdentityValues.ProjectId["project"]);
  await waitFor(() => publications.some((snapshot) => (
    "entries" in snapshot
    && snapshot.entries.some((entry) => entry.entryKind !== "draft" && entry.threadId === "thread-one")
  )), "Provider title entry did not load.");
  publications.length = 0;

  const renamed = await feature.controller.handleRequest("observer", {
    threadId: "thread-one",
    method: "workbench/thread-state/title/set",
    projectId: fixtureIdentityValues.ProjectId.project,
    title: '  "Renamed   thread..."  ',
  });

  assert.deepEqual(renamed, {
    result: { threadId: "thread-one", ok: true, title: "Renamed thread" },
  });
  assert.deepEqual(titleRequests, [{
    harness: "codex",
    params: { name: "Renamed thread", threadId: "native:thread-one" },
  }]);
  const renamedEntry = (await feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"])).entries.find((entry) => entry.entryKind !== "draft" && entry.threadId === "thread-one");
  assert.equal(renamedEntry?.title, "Renamed thread");
  const lastPublication = publications.at(-1);
  const publishedEntry = lastPublication && "entries" in lastPublication
    ? lastPublication.entries.find((entry) => entry.entryKind !== "draft" && entry.threadId === "thread-one")
    : null;
  assert.equal(publishedEntry?.title, "Renamed thread");

  rejectTitle = true;
  const publicationCount = publications.length;
  const rejected = await feature.controller.handleRequest("observer", {
    threadId: "thread-one",
    method: "workbench/thread-state/title/set",
    projectId: fixtureIdentityValues.ProjectId.project,
    title: "Rejected title",
  });
  assert.deepEqual(rejected, { error: { code: "threadTitleMutationFailed", message: "Provider rejected title" } });
  assert.equal(publications.length, publicationCount);
  assert.equal((await feature.controller.getSnapshot(fixtureIdentityValues.ProjectId["project"])).entries.find((entry) => entry.entryKind !== "draft" && entry.threadId === "thread-one")?.title, "Renamed thread");

  await feature.dispose();
  await temporary.dispose();
});
