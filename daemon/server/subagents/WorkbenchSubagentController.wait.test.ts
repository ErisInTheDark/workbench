/*
 * Exports:
 * - No production exports; protect subagent readiness (never while a child compacts), parent-message dependencies, subscription cleanup, and shared questionnaire reads.
 */
import assert from "node:assert/strict";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import type {
  ThreadPayload, WorkbenchPendingUserInputRequest, WorkbenchSubagentActivityFacts, WorkbenchSubagentRelationship, WorkbenchUserInputRequest,
} from "workbench-shared/types";
import type WorkbenchProvider from "../providers/WorkbenchProvider";
import type { AgentEndpointProjectResolution } from "../lib/workbench/project/agent-endpoint-project";
import WorkbenchSubagentController, { type WorkbenchSubagentControllerOptions } from "./WorkbenchSubagentController";

const noInbox: WorkbenchSubagentControllerOptions["inbox"] = { agentTurn: async () => { throw new Error("Waits send no agent messages."); } };
import WorkbenchSubagentStore from "./WorkbenchSubagentStore";
import { createThreadStateTestDatabase } from "../thread/workbench-thread-state-test-database";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import type { WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import WorkbenchMessageWaitController from "../agent/WorkbenchMessageWaitController";

const callerThreadId = fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("parent-thread");
const inactiveThreadId = "inactive-child";
const questionnaireThreadId = "questionnaire-child";
const noShellPolicy = { readShellPolicy: async () => [], writeShellPolicy: async () => {} };

function activeWaitFixture(activity?: WorkbenchSubagentActivityFacts) {
  const cwd = process.cwd();
  const projectId = testProjectIds.independent;
  const childId = fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("active-child");
  const record = summary({ cwd, projectId, name: "Mira", threadId: childId });
  const identity = (threadId: string) => ({
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId), projectId, projectRoot: cwd, bindings: [],
  });
  const subscribed = Promise.withResolvers<void>();
  const listeners = new Set<(threadId: typeof childId) => void>();
  let claims: { owners: Array<{ threadId: typeof childId; paths: string[] }> } | null = null;
  let lifecycleListener: ((projectId: string, entry: WorkbenchThreadSidebarEntry) => void) | undefined;
  const controller = new WorkbenchSubagentController({
    identities: { resolve: async ({ threadId }) => identity(threadId), knownThread: identity, provider: () => "codex" },
    publicThreadId: async threadId => fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    provider: () => { throw new Error("A working child has no terminal report to read."); },
    inbox: noInbox,
    stopThread: async () => { throw new Error("A wait must not stop children."); },
    onRelationshipCommitted: async () => {},
    resolveProjectFromCwd: async () => ({ cwd, project: { id: projectId }, root: {} }) as AgentEndpointProjectResolution,
    profileStore: { read: async () => ({ profiles: [] }), mutate: async () => ({ profiles: [] }) },
    subagentStore: {
      getOwnedMany: async () => [record],
      list: async () => ({ subagents: [record], nextCursor: null }),
      remove: async () => {}, replace: async () => {},
      reserve: async input => ({ ...input, directSubagentIndex: 0 }), ...noShellPolicy,
    },
    gitWaits: {
      read: () => claims,
      subscribe: listener => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
    threadState: {
      getEntry: async () => null,
      mutate: async () => { throw new Error("A wait must not change lifecycle."); },
      subscribe: listener => {
        lifecycleListener = listener;
        subscribed.resolve();
        return () => { lifecycleListener = undefined; };
      },
    },
    ...activity ? { readChildActivity: async () => activity } : {},
  });
  return {
    controller, childId, subscribed,
    params: { callerThreadId, cwd, threadIds: [childId], yieldUntil: Date.now() + 60_000 },
    block() {
      claims = { owners: [{ threadId: callerThreadId, paths: ["src/a.ts"] }] };
      for (const listener of listeners) listener(childId);
    },
    clean: () => !listeners.size && lifecycleListener === undefined,
  };
}

test("claim dependencies wake an already-waiting parent without ending the child", async context => {
  const fixture = activeWaitFixture();
  context.after(() => fixture.controller.dispose());
  const wait = fixture.controller.handleRequest({
    id: 1, method: "workbench/subagent/wait", params: { ...fixture.params, yieldUntil: Date.now() + 60_000 },
  });
  await fixture.subscribed.promise;
  fixture.block();
  let response: Awaited<typeof wait> | undefined;
  void wait.then(value => { response = value; });
  await new Promise<void>(resolve => setImmediate(resolve));
  try {
    assert.deepEqual((response?.result as { claimWait?: object } | undefined)?.claimWait, {
      threadId: fixture.childId, owners: [{ threadId: callerThreadId, paths: ["src/a.ts"] }],
    });
    assert.equal(fixture.clean(), true);
  } finally {
    fixture.controller.beginRuntimeDrain();
    await wait;
  }
});

test("yielding releases wait subscriptions, leaves the child working and permits another wait", async context => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const fixture = activeWaitFixture();
  context.after(() => fixture.controller.dispose());
  const wait = fixture.controller.handleRequest({
    id: 1, method: "workbench/subagent/wait", params: { ...fixture.params, yieldUntil: 2000 },
  });
  await fixture.subscribed.promise;
  context.mock.timers.tick(1000);
  let response: Awaited<typeof wait> | undefined;
  void wait.then(value => { response = value; });
  await new Promise<void>(resolve => setImmediate(resolve));
  try {
    assert.equal((response?.result as { yielded?: boolean } | undefined)?.yielded, true);
    assert.equal(fixture.clean(), true);
    const again = fixture.controller.handleRequest({
      id: 2, method: "workbench/subagent/wait", params: { ...fixture.params, yieldUntil: 3000 },
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    context.mock.timers.tick(1000);
    assert.equal(((await again).result as { yielded: boolean }).yielded, true);
  } finally {
    fixture.controller.beginRuntimeDrain();
    await wait;
  }
});

test("a yielded wait reports each selected child still waiting on its model, so a queued lane never reads as dead", async context => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const fixture = activeWaitFixture({ lastEditAt: null, runningCalls: [], modelWait: { since: 1_000_000 - 4 * 60_000 } });
  context.after(() => fixture.controller.dispose());
  const wait = fixture.controller.handleRequest({
    id: 1, method: "workbench/subagent/wait", params: { ...fixture.params, yieldUntil: 1_001_000 },
  });
  await fixture.subscribed.promise;
  context.mock.timers.tick(1000);
  const { output, yielded } = (await wait).result as { output: string; yielded: boolean };
  assert.equal(yielded, true);
  assert.match(output, /Mira[\s\S]*Waiting for model: 4m 1s/u);
});

for (const order of ["child-first", "parent-first", "during-read", "cancel", "reload", "provider-only"] as const) {
  test(`parent wait observes its selected child's message dependency (${order})`, async context => {
    const cwd = process.cwd();
    const projectId = testProjectIds.independent;
    const childId = fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("waiting-child");
    const record = summary({ cwd, projectId, name: "mira", threadId: childId });
    const identity = (threadId: string) => ({
      threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId), projectId, projectRoot: cwd, bindings: [],
    });
    const messages = new WorkbenchMessageWaitController();
    const childAbort = new AbortController();
    let childWait: ReturnType<WorkbenchMessageWaitController["wait"]> | undefined;
    const startChild = () => childWait = messages.wait({
      waitId: "child-wait", callerThreadId: childId, senderThreadIds: [callerThreadId],
    }, childAbort.signal);
    const subscribed = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    let stateListener: ((projectId: string, entry: WorkbenchThreadSidebarEntry) => void) | undefined;
    let reads = 0;
    let messageSubscriptions = 0;
    const controller = new WorkbenchSubagentController({
      identities: { resolve: async ({ threadId }) => identity(threadId), knownThread: identity, provider: () => "codex" },
      publicThreadId: async threadId => fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
      provider: () => { throw new Error("A waiting child has no completed turn to read."); },
      inbox: noInbox,
      stopThread: async () => { throw new Error("Do not stop the child."); },
      onRelationshipCommitted: async () => {},
      resolveProjectFromCwd: async () => ({ cwd, project: { id: projectId }, root: {} }) as AgentEndpointProjectResolution,
      profileStore: { read: async () => ({ profiles: [] }), mutate: async () => ({ profiles: [] }) },
      subagentStore: {
        getOwnedMany: async () => [record],
        list: async () => ({ subagents: [record], nextCursor: null }),
        remove: async () => {}, replace: async () => {},
        reserve: async input => ({ ...input, directSubagentIndex: 0 }),
        ...noShellPolicy,
      },
      messageWaits: {
        isWaitingFor: (caller, sender) => messages.isWaitingFor(caller, sender),
        subscribePending: listener => {
          messageSubscriptions++;
          const unsubscribe = messages.subscribePending(listener);
          return () => { messageSubscriptions--; unsubscribe(); };
        },
      },
      threadState: order === "provider-only" ? undefined : {
        getEntry: async () => {
          if (++reads === 2 && order === "during-read") {
            reading.resolve();
            await releaseRead.promise;
          }
          return null;
        },
        mutate: async () => { throw new Error("Do not change lifecycle."); },
        subscribe: listener => {
          stateListener = listener;
          subscribed.resolve();
          return () => { stateListener = undefined; };
        },
      },
    });
    context.after(async () => {
      childAbort.abort();
      await childWait?.catch(() => undefined);
      messages.dispose();
      await controller.dispose();
    });
    if (order === "child-first" || order === "provider-only") void startChild();
    const parentAbort = new AbortController();
    const parentWait = controller.handleRequest({
      id: 1, method: "workbench/subagent/wait",
      params: { callerThreadId, cwd, threadIds: [childId], yieldUntil: Date.now() + 60_000 },
    }, parentAbort.signal);
    if (order === "cancel" || order === "reload") {
      await subscribed.promise;
      if (order === "reload") controller.beginRuntimeDrain();
      else parentAbort.abort(new Error("Caller cancelled."));
      assert.ok((await parentWait).error);
      assert.equal(stateListener, undefined);
      assert.equal(messageSubscriptions, 0);
      return;
    }
    if (order === "during-read") {
      await reading.promise;
      void startChild();
      releaseRead.resolve();
    } else if (order === "parent-first") {
      await subscribed.promise;
      for (const [caller, sender] of [[childId, "sibling"], ["unselected-child", callerThreadId]]) {
        const unrelated = messages.wait({
          waitId: "unrelated", callerThreadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(caller),
          senderThreadIds: [fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(sender)],
        }, childAbort.signal);
        messages.receive(caller!, { senderThreadId: sender!, senderName: "other", message: "reply" });
        await unrelated;
        assert.equal(messageSubscriptions, 1, "unrelated dependencies must leave the parent's wait subscribed");
      }
      void startChild();
    }
    // A terminal event makes a missing dependency wake fail promptly rather than hang the suite.
    if (order !== "parent-first") await Promise.race([subscribed.promise, parentWait]);
    stateListener?.(projectId, {
      ...record, entryKind: "subagent", provider: "codex", threadId: childId,
      activityAt: 1, forwarded: false,
      lifecycle: { kind: "completed", reason: "agentCompleted", settled: false, agent: { agentStatus: "completed" } },
    });
    const result = await parentWait;
    const mira = { directSubagentIndex: 0, name: "mira", parentThreadId: callerThreadId, threadId: childId };
    assert.deepEqual(result, { id: 1, result: { output: "mira is waiting for a message from you.", subagentIdentities: [mira] } });
    assert.equal(messages.isWaitingFor(childId, callerThreadId), true);
    assert.equal(stateListener, undefined);
    assert.equal(messageSubscriptions, 0);
    assert.deepEqual(await controller.handleRequest({
      id: 3, method: "workbench/subagent/wait",
      params: { callerThreadId, cwd, threadIds: [childId], yieldUntil: Date.now() + 60_000 },
    }), { id: 3, result: { output: "mira is waiting for a message from you.", subagentIdentities: [mira] } });
    messages.receive(childId, { senderThreadId: callerThreadId, senderName: "parent", message: "continue" });
    assert.equal((await childWait)?.kind, "message");
  });
}

test("a child compacting after its turn ended keeps the wait open until the compaction ends", async context => {
  const cwd = process.cwd();
  const projectId = testProjectIds.independent;
  const childId = fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("compacting-child");
  const record = summary({ cwd, projectId, name: "Mira", threadId: childId });
  const identity = (threadId: string) => ({
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId), projectId, projectRoot: cwd, bindings: [],
  });
  const entry: WorkbenchThreadSidebarEntry = {
    ...record, entryKind: "subagent", provider: "codex", threadId: childId, activityAt: 1, forwarded: false,
    lifecycle: { kind: "needsAttention", reason: "interrupted", settled: false, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("ended-turn") },
  };
  let compacting = true;
  const compactionListeners = new Set<(threadId: string) => void>();
  let stateListener: ((projectId: string, entry: WorkbenchThreadSidebarEntry) => void) | undefined;
  const subscribed = Promise.withResolvers<void>();
  const controller = new WorkbenchSubagentController({
    identities: { resolve: async ({ threadId }) => identity(threadId), knownThread: identity, provider: () => "codex" },
    publicThreadId: async threadId => fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    provider: () => ({ threads: { readLatest: async () => thread(childId, cwd, false) } }) as never,
    inbox: noInbox,
    stopThread: async () => { throw new Error("A wait must not stop children."); },
    onRelationshipCommitted: async () => {},
    resolveProjectFromCwd: async () => ({ cwd, project: { id: projectId }, root: {} }) as AgentEndpointProjectResolution,
    profileStore: { read: async () => ({ profiles: [] }), mutate: async () => ({ profiles: [] }) },
    subagentStore: {
      getOwnedMany: async () => [record],
      list: async () => ({ subagents: [record], nextCursor: null }),
      remove: async () => {}, replace: async () => {},
      reserve: async input => ({ ...input, directSubagentIndex: 0 }), ...noShellPolicy,
    },
    threadState: {
      getEntry: async () => entry,
      mutate: async () => { throw new Error("A wait must not change lifecycle."); },
      subscribe: listener => {
        stateListener = listener;
        subscribed.resolve();
        return () => { stateListener = undefined; };
      },
    },
    compaction: {
      isCompacting: async () => compacting,
      subscribe: listener => {
        compactionListeners.add(listener);
        return () => { compactionListeners.delete(listener); };
      },
    },
  });
  context.after(() => controller.dispose());
  let response: { result?: unknown } | undefined;
  const wait = controller.handleRequest({
    id: 1, method: "workbench/subagent/wait", params: { callerThreadId, cwd, threadIds: [childId], yieldUntil: Date.now() + 60_000 },
  });
  void wait.then(value => { response = value; });
  await subscribed.promise;
  stateListener?.(projectId, entry);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(response, undefined, "the ended turn's lifecycle is stale while its hidden compaction runs");
  compacting = false;
  for (const listener of compactionListeners) listener(childId);
  const result = (await wait).result as { output: string };
  assert.match(result.output, /Turn was interrupted/u);
  assert.equal(compactionListeners.size, 0);
});

test("caller abort ends a wait still resolving its children", async context => {
  const cwd = process.cwd();
  const projectId = testProjectIds.independent;
  const lookupStarted = Promise.withResolvers<void>();
  const controller = new WorkbenchSubagentController({
    identities: {
      resolve: async ({ threadId }) => ({ threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId), projectId, projectRoot: cwd, bindings: [] }),
      knownThread: threadId => ({ threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId), projectId, projectRoot: cwd, bindings: [] }),
      provider: () => "codex",
    },
    publicThreadId: async threadId => fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    provider: () => { throw new Error("An aborted wait reads no child."); },
    inbox: noInbox,
    stopThread: async () => { throw new Error("Do not stop the child."); },
    onRelationshipCommitted: async () => {},
    resolveProjectFromCwd: async () => ({ cwd, project: { id: projectId }, root: {} }) as AgentEndpointProjectResolution,
    profileStore: { read: async () => ({ profiles: [] }), mutate: async () => ({ profiles: [] }) },
    subagentStore: {
      getOwnedMany: () => {
        lookupStarted.resolve();
        return new Promise(() => {});
      },
      list: async () => ({ subagents: [], nextCursor: null }),
      remove: async () => {}, replace: async () => {},
      reserve: async input => ({ ...input, directSubagentIndex: 0 }),
      ...noShellPolicy,
    },
  });
  context.after(() => controller.beginRuntimeDrain());
  const abort = new AbortController();
  const wait = controller.handleRequest({
    id: 1, method: "workbench/subagent/wait", params: { callerThreadId, cwd, threadIds: ["slow-child"], yieldUntil: Date.now() + 60_000 },
  }, abort.signal);
  await lookupStarted.promise;
  abort.abort(new Error("Caller went away."));
  const settled = await Promise.race([wait, new Promise<null>(resolve => setImmediate(() => resolve(null)))]);
  assert.equal(settled?.error?.message, "Caller went away.");
});

const questionnaire: WorkbenchUserInputRequest = {
  id: "questionnaire-1",
  questions: [{
    allowOther: true,
    header: "Direction",
    id: "direction",
    isSecret: false,
    options: [{ description: "Proceed.", label: "Continue" }],
    question: "Continue?",
  }],
  submitLabel: "Send",
  summary: "A decision is required.",
  title: "Direction",
};

function thread(threadId: string, cwd: string, active: boolean): ThreadPayload {
  return {
    cwd,
    id: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    harness: "codex",
    name: threadId,
    preview: "",
    source: "appServer",
    status: active ? "active" : "idle",
    turns: [{
      id: `${threadId}-turn`,
      items: active ? [] : [{ id: "final", memoryCitation: null, phase: "final_answer", text: "Finished", type: "agentMessage", delivery: null, questions: null }],
      itemsView: "full",
      status: active ? "inProgress" : "completed",
      completedAt: null, durationMs: null, startedAt: null, error: null,
    }],
    updatedAt: 1,
    createdAt: 1, path: null, agentNickname: null, agentRole: null, isDraft: false,
    model: null, reasoningEffort: null, serviceTier: null, agentPath: null, tokenUsage: null, turnHistory: [],
  };
}

function summary({ cwd, name, projectId, threadId }: { cwd: string; name: string; projectId: string; threadId: string }): WorkbenchSubagentRelationship {
  return {
    createdAt: 1,
    cwd,
    directSubagentIndex: 0,
    name,
    parentThreadId: callerThreadId,
    profileId: "profile-1",
    profileName: "Lily",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse(projectId),
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    title: `${name} task`,
    updatedAt: 1,
  };
}

class FakeProvider {
  questionnaireVisible = true;
  questionnaireListCalls = 0;
  threadReadCalls = 0;
  readonly contentReads: string[] = [];
  private readonly cwd: string;

  constructor(cwd: string) { this.cwd = cwd; }
  private unused = async () => { throw new Error("unexpected provider operation"); };
  readonly threads: WorkbenchProvider["threads"] = {
    reconcile: async () => { throw new Error("Unexpected recovery"); },
    relocate: async () => { throw new Error("Unexpected relocation"); },
    read: async threadId => {
      this.threadReadCalls++;
      return { ...thread(threadId, this.cwd, threadId === questionnaireThreadId), turns: [] };
    },
    readLatest: async threadId => {
      this.contentReads.push(threadId);
      return thread(threadId, this.cwd, threadId === questionnaireThreadId);
    },
    create: this.unused, list: this.unused, submit: this.unused,
    messageAgent: this.unused, rename: this.unused, replaceSession: this.unused, interrupt: this.unused, isTurnLive: this.unused,
    latestTurn: this.unused, admitTurn: this.unused, materialize: this.unused,
    history: { materialize: this.unused },
  };
  readonly interactions: NonNullable<WorkbenchProvider["interactions"]> = {
    pending: async () => {
      this.questionnaireListCalls += 1;
      return this.questionnaireVisible ? [{
        harness: "codex",
        itemId: "item-1",
        request: questionnaire,
        requestKey: "request-key",
        threadId: questionnaireThreadId,
        turnId: `${questionnaireThreadId}-turn`,
      }] : [];
    },
    interruptRetaining: this.unused, canDeliver: this.unused, deliver: this.unused,
    respond: this.unused, supplement: this.unused, record: this.unused,
  };
}

test("multiplexed wait immediately prefers questionnaires, then inactive turns", async (context) => {
  const cwd = process.cwd();
  const projectId = testProjectIds.independent;
  const inactive = summary({ cwd, name: "Yuzu", projectId, threadId: inactiveThreadId });
  const waiting = summary({ cwd, name: "Momo", projectId, threadId: questionnaireThreadId });
  const database = createThreadStateTestDatabase();
  for (const threadId of [callerThreadId, inactiveThreadId, questionnaireThreadId]) database.admitThread(projectId, threadId);
  const subagentStore = new WorkbenchSubagentStore(database);
  for (const record of [inactive, waiting]) {
    const { threadId: _threadId, directSubagentIndex: _index, ...metadata } = record;
    const reservationId = randomUUID();
    const reservation = await subagentStore.reserve({ ...metadata, reservationId }, { kind: "given" });
    await subagentStore.replace(callerThreadId, reservationId, { ...record, directSubagentIndex: reservation.directSubagentIndex });
  }
  const client = new FakeProvider(cwd);
  let liveApprovals: WorkbenchPendingUserInputRequest[] = [];
  const controller = new WorkbenchSubagentController({
    pendingInputs: async () => [...liveApprovals, ...await client.interactions.pending()],
    identities: database.identities.threads,
    publicThreadId: async (threadId, projectId) => {
      const identity = await database.identities.threads.resolve({ threadId, projectId });
      assert.ok(identity);
      return identity.threadId;
    },
    provider: () => client,
    inbox: noInbox,
    stopThread: async () => { throw new Error("Waits do not stop threads."); },
    onRelationshipCommitted: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd, project: { id: projectId }, root: {} }) as AgentEndpointProjectResolution,
    profileStore: { read: async () => ({ profiles: [] }), mutate: async () => ({ profiles: [] }) },
    subagentStore,
  });
  context.after(() => controller.dispose());
  const params = { callerThreadId, cwd, threadIds: [inactiveThreadId, questionnaireThreadId], yieldUntil: Date.now() + 60_000 };

  const questionnaireResult = await controller.handleRequest({
    id: 1,
    method: "workbench/subagent/wait",
    params,
  });
  assert.match(String((questionnaireResult.result as { output?: string } | undefined)?.output), /^Subagent Momo \(questionnaire-child\) needs interaction\./u);
  assert.equal(client.questionnaireListCalls, 1);
  assert.equal(client.threadReadCalls, 2);
  assert.deepEqual(client.contentReads, [questionnaireThreadId]);

  client.questionnaireVisible = false;
  const inactiveResult = await controller.handleRequest({
    id: 2,
    method: "workbench/subagent/wait",
    params,
  });
  assert.equal((inactiveResult.result as { output?: string } | undefined)?.output, "Subagent Yuzu (inactive-child) finished its current turn.\n\nFinished");
  assert.equal(client.questionnaireListCalls, 2);
  assert.equal(client.threadReadCalls, 4);
  assert.deepEqual(client.contentReads, [questionnaireThreadId, inactiveThreadId]);

  // Workbench owns live approvals outside the provider list; a child blocked on one still needs interaction.
  liveApprovals = [{
    harness: "codex", itemId: "item-2", request: { ...questionnaire, id: "approval-1" },
    requestKey: "approval-key", threadId: questionnaireThreadId, turnId: `${questionnaireThreadId}-turn`,
  }];
  const approvalResult = await controller.handleRequest({
    id: 3,
    method: "workbench/subagent/wait",
    params,
  });
  assert.match(String((approvalResult.result as { output?: string } | undefined)?.output), /^Subagent Momo \(questionnaire-child\) needs interaction\./u);
});
