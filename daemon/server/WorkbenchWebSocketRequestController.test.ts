/*
 * No production exports. Tests protect routing, diagnostics, socket isolation, request cancellation and send failures.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { WorkbenchStatsImportProgress } from "workbench-shared/workbench/stats/workbench-stats-contract";
import { conformWorkbenchTranscriptSnapshot, type WorkbenchTranscriptSnapshot } from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import type { BridgeClient, JsonRpcRequest, JsonRpcResponse } from "./bridge-types";

import WorkbenchWebSocketRequestController, { type WorkbenchWebSocketRequestControllerOptions } from "./WorkbenchWebSocketRequestController";
import WorkbenchVoiceController from "./voice/WorkbenchVoiceController";
import { WEBSOCKET_SPY_QUERY_METHOD, WEBSOCKET_SPY_RESULT_METHOD } from "workbench-shared/process/WebSocketTrafficBuffer";
import { WORKBENCH_RPC_CANCEL_METHOD } from "workbench-shared/workbench/rpc-cancellation";

class FakeClock {
  nowMs = 0;
  private nextTimerId = 1;
  private readonly timers = new Map<number, { callback: () => void; dueAt: number }>();

  readonly clearTimeout = (timer: ReturnType<typeof setTimeout>) => {
    this.timers.delete(timer as unknown as number);
  };

  readonly setTimeout = (callback: () => void, delayMs: number) => {
    const id = this.nextTimerId++;
    this.timers.set(id, { callback, dueAt: this.nowMs + Math.max(0, delayMs) });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  advance(durationMs: number) {
    const target = this.nowMs + durationMs;
    while (true) {
      const next = [...this.timers.entries()]
        .filter(([, timer]) => timer.dueAt <= target)
        .sort((left, right) => left[1].dueAt - right[1].dueAt || left[0] - right[0])[0];
      if (!next) break;
      this.timers.delete(next[0]);
      this.nowMs = next[1].dueAt;
      next[1].callback();
    }
    this.nowMs = target;
  }
}

function createClient(send: BridgeClient["send"] = (_data, callback) => callback?.()): BridgeClient {
  return {
    OPEN: 1,
    close() {},
    on() {},
    once() {},
    readyState: 1,
    send,
  };
}

function createController(options: {
  clock: FakeClock;
  daemonRequests?: WorkbenchWebSocketRequestControllerOptions["daemonRequests"];
  initialState?: WorkbenchWebSocketRequestControllerOptions["initialState"];
  lines?: string[];
  reportDelivery?: WorkbenchWebSocketRequestControllerOptions["reportDelivery"];
  reload?: WorkbenchWebSocketRequestControllerOptions["reload"];
  stats?: WorkbenchWebSocketRequestControllerOptions["stats"];
  transcript?: WorkbenchWebSocketRequestControllerOptions["transcript"];
  transcriptReconciliation?: WorkbenchWebSocketRequestControllerOptions["transcriptReconciliation"];
  materialize?: (threadId: string, turnIds: string[]) => Promise<void>;
  voice?: WorkbenchWebSocketRequestControllerOptions["voice"];
}) {
  const lines = options.lines ?? [];
  const controller = new WorkbenchWebSocketRequestController({
    voice: options.voice,
    clearTimeout: options.clock.clearTimeout,
    ...(options.daemonRequests ? { daemonRequests: options.daemonRequests } : {}),
    harnesses: {
      resolveHarness: value => {
        if (value === "codex") return value;
        throw new Error("Unknown Workbench harness.");
      },
    },
    initialState: options.initialState,
    now: () => options.clock.nowMs,
    reportDelivery: options.reportDelivery ?? ((delivery) => controller.completeDelivery(delivery)),
    reload: options.reload ?? {
      getReloadDirtSnapshot: () => ({ dirtyScopes: [], error: null, pendingScopes: [] }),
      subscribeReloadDirt: () => () => undefined,
    },
    setTimeout: options.clock.setTimeout,
    stats: options.stats,
    threadActions: { materialize: options.materialize ?? (async () => { throw new Error("Unexpected materialisation"); }) },
    threadState: {
      handleRequest: async () => ({ result: { accepted: true, revision: 1 } }),
    },
    transcript: options.transcript ?? {
      read: async () => { throw new Error("Unexpected transcript read."); },
      subscribe: async () => undefined,
      unsubscribe: () => undefined,
    },
    transcriptReconciliation: options.transcriptReconciliation,
    writeLine: (line) => { lines.push(line); },
  });
  return { controller, lines };
}

test("voice RPC binds events and audio admission to the initiating connection", async () => {
  let audio = 0;
  let cancelled = 0;
  const voice = new WorkbenchVoiceController({
    recognizer: { async prepare() {}, async dispose() {}, async send(request) { if (request.type === "audio") audio++; } },
    async resolveSettings() { return { harness: "codex", model: "luna", reasoningEffort: "none", agentPath: null, agentSource: null, serviceTier: null }; },
    instructions: async () => "voice",
    provider: () => ({ async prepare() {}, async start() { return { directory: "/scratch" }; }, async input() {}, async finish() {}, async cancel() { cancelled++; } }),
  });
  const { controller } = createController({
    clock: new FakeClock(),
    voice: {
      controller: voice, agents: async () => [],
      settings: {} as NonNullable<WorkbenchWebSocketRequestControllerOptions["voice"]>["settings"],
    },
  });
  const received: { owner: string; method?: string; error?: object }[] = [];
  const client = (owner: string) => createClient((data, callback) => {
    received.push({ ...JSON.parse(String(data)), owner });
    callback?.();
  });
  const first = client("first");
  const second = client("second");
  const sessionId = "9d59d847-6d43-4616-8df7-f516abc8e19d";
  try {
    await controller.handleMessage(first, "first", frame("voice/start", 1, { params: { sessionId, text: "" } }), false);
    await controller.handleMessage(second, "second", frame("voice/audio", 2, { params: { sessionId, sequence: 0, pcm: "AAAA" } }), false);
    assert.equal(audio, 0);
    assert.equal(received.some(message => message.owner === "second" && message.error), true);
    assert.ok(received.filter(message => message.method === "voice/event").every(message => message.owner === "first"));
    await controller.disconnect(first, "first");
    assert.equal(cancelled, 1);
  } finally { controller.dispose(); await voice.dispose(); }
});

for (const kind of ["event", "response"] as const) {
  test(`a late ${kind} send failure settles through the current graph owner`, async () => {
    const clock = new FakeClock();
    let current!: WorkbenchWebSocketRequestController;
    const reportDelivery: NonNullable<WorkbenchWebSocketRequestControllerOptions["reportDelivery"]> = (
      delivery,
    ) => current.completeDelivery(delivery);
    const previous = createController({
      clock, reportDelivery,
      daemonRequests: {
        accepts: method => method === "project/catalog/read",
        handle: async request => ({ id: request.id ?? null, result: {} }),
      },
    }).controller;
    current = previous;
    let finish!: (error?: Error) => void;
    let sent!: () => void;
    const sendingStarted = new Promise<void>(resolve => { sent = resolve; });
    const client = createClient((data, callback) => {
      const message = JSON.parse(data);
      if (message.id === 7 || message.method === "item/agentMessage/delta") {
        finish = callback!;
        sent();
      } else callback?.();
    });
    const failure = new Error("socket write failed");
    const sending = kind === "event"
      ? previous.sendJsonToClient(client, { workbenchHarness: "codex", method: "item/agentMessage/delta", params: {} })
      : previous.handleMessage(client, "connection", frame("project/catalog/read", 7), false);
    const checked = assert.rejects(sending, (error) => error === failure);
    await sendingStarted;
    current = createController({ clock, initialState: previous.detachForReload(), reportDelivery }).controller;
    try {
      finish(failure);
      await checked;
      assert.equal(current.readEventStreamHealth().unacknowledgedEvents, 0);
      assert.deepEqual(current.detachForReload().pending, []);
    } finally {
      previous.dispose();
      current.dispose();
    }
  });
}

for (const optedIn of [false, true]) {
test(`tool previews are ${optedIn ? "delivered" : "withheld"} across subscription restoration`, async () => {
  const subscriptions = new Map<string, Parameters<WorkbenchWebSocketRequestControllerOptions["transcript"]["subscribe"]>[0]>();
  const sent: Array<{ method?: string }> = [];
  const { controller } = createController({
    clock: new FakeClock(),
    transcript: {
      read: async () => null,
      subscribe: async subscription => { subscriptions.set(subscription.id, subscription); },
      unsubscribe: id => { subscriptions.delete(id); },
    },
  });
  const client = createClient((data, callback) => { sent.push(JSON.parse(String(data))); callback?.(); });
  try {
    await controller.handleMessage(client, "connection", frame("workbench/transcript/subscribe", 1, {
      params: { threadId: "thread", turnLimit: 1, subscriptionId: "sub", protocolVersion: 4,
        ...(optedIn ? { toolPatchPreviews: true } : {}) },
    }), false);
    controller.detachForReload();
    await controller.resumeAfterFailedReload();
    const subscription = [...subscriptions.values()][0]!;
    subscription.publishStream!({ kind: "toolPatch", threadId: "thread", turnId: "turn", itemId: "item",
      files: [{ path: "a.ts", kind: { type: "add" } }] });
    assert.equal(sent.filter(entry => entry.method === "workbench/transcript/streamed").length, optedIn ? 1 : 0);
    subscription.publishStream!({ kind: "absent" });
    assert.equal(sent.filter(entry => entry.method === "workbench/transcript/streamed").length, optedIn ? 2 : 1);
  } finally { controller.dispose(); }
});
}

test("opening a transcript heals its thread's capture gaps, but restoring a subscription after reload does not", async () => {
  const healed: string[] = [];
  const recovered: string[] = [];
  const { controller } = createController({
    clock: new FakeClock(),
    transcript: { read: async () => null, subscribe: async () => undefined, unsubscribe: () => undefined },
    transcriptReconciliation: {
      healCaptureGaps: async threadId => { healed.push(threadId); },
      recoverObservedThread: async threadId => { recovered.push(threadId); },
    },
  });
  const client = createClient((_data, callback) => { callback?.(); });
  try {
    await controller.handleMessage(client, "connection", frame("workbench/transcript/read", 0, {
      params: { threadId: "thread", turnLimit: 1 },
    }), false);
    assert.deepEqual(recovered, []);
    await controller.handleMessage(client, "connection", frame("workbench/transcript/subscribe", 1, {
      params: { threadId: "thread", turnLimit: 1, subscriptionId: "sub", protocolVersion: 4 },
    }), false);
    controller.detachForReload();
    await controller.resumeAfterFailedReload();
    assert.deepEqual(healed, ["thread"]);
    assert.deepEqual(recovered, ["thread"]);
  } finally { controller.dispose(); }
});

for (const protocolVersion of [2, 3] as const) {
test(`rollback restores transcript protocol ${protocolVersion} without reviving old publication callbacks`, async () => {
  const subscriptions = new Map<string, Parameters<WorkbenchWebSocketRequestControllerOptions["transcript"]["subscribe"]>[0]>();
  const sent: Array<{ method?: string }> = [];
  const { controller } = createController({
    clock: new FakeClock(),
    transcript: {
      read: async () => null,
      subscribe: async (subscription) => { subscriptions.set(subscription.id, subscription); },
      unsubscribe: (id) => { subscriptions.delete(id); },
    },
  });
  const client = createClient((data, callback) => { sent.push(JSON.parse(String(data))); callback?.(); });
  try {
    await controller.handleMessage(client, "connection", frame("workbench/transcript/subscribe", 1, {
      params: { threadId: "thread", turnLimit: 1, subscriptionId: "sub", protocolVersion },
    }), false);
    const previous = [...subscriptions.values()][0]!;
    controller.detachForReload();
    assert.equal(subscriptions.size, 0);
    await controller.resumeAfterFailedReload();
    assert.equal(subscriptions.size, 1);
    const restored = [...subscriptions.values()][0]!;
    const method = protocolVersion === 3 ? "workbench/transcript/streamed" : "workbench/transcript/updated";
    if (protocolVersion === 3) {
      assert.ok(previous.publishStream);
      assert.ok(restored.publishStream);
      previous.publishStream({ kind: "absent" });
    } else {
      await previous.publish(null);
    }
    assert.equal(sent.filter((entry) => entry.method === method).length, 0);
    if (protocolVersion === 3) restored.publishStream!({ kind: "absent" });
    else await restored.publish(null);
    assert.equal(sent.filter((entry) => entry.method === method).length, 1);
  } finally {
    controller.dispose();
  }
});
}

test("traffic logs cover notifications in both directions without adding event logs for query replies", async () => {
  const clock = new FakeClock();
  const { controller, lines } = createController({ clock });
  const sent: string[] = [];
  const client = createClient((data, callback) => { sent.push(String(data)); callback?.(); });
  const incoming = Buffer.from(JSON.stringify({ method: "initialized", workbenchHarness: "codex" }));
  await controller.handleMessage(client, "connection", incoming, false);
  await controller.sendJsonToClient(client, { method: "workbench/thread-state/reset", params: {} });
  await controller.sendJsonToClient(client, { id: 300, result: {} });
  const traffic = lines.filter(line => / WS (in|out) /u.test(line));
  assert.ok(traffic.some(line => line.includes("in unknown:initialized") && line.includes(`in: ${incoming.length}B`)));
  const reset = sent.find(data => JSON.parse(data).method === "workbench/thread-state/reset")!;
  assert.ok(traffic.some(line => line.includes("out wb:thread-state/reset") && line.includes(`out: ${Buffer.byteLength(reset)}B`)));
  assert.ok(!traffic.some(line => line.includes("response")));
  controller.dispose();
});

test("outgoing traffic is counted only after a successful socket callback", async () => {
  const clock = new FakeClock();
  const { controller, lines } = createController({ clock });
  let finish: ((error?: Error) => void) | undefined;
  const client = createClient((_data, callback) => { finish = callback; });
  const message = { method: "workbench/thread-state/reset", params: {} };
  const sending = controller.sendJsonToClient(client, message);
  clock.advance(3_000);
  assert.ok(!lines.some(line => line.includes("out wb:thread-state/reset")));
  finish?.();
  await sending;
  assert.equal(lines.filter(line => line.includes("out wb:thread-state/reset")).length, 1);
  const error = new Error("socket write failed");
  const failing = controller.sendJsonToClient(client, message);
  finish?.(error);
  await assert.rejects(failing, caught => caught === error);
  clock.advance(2_000);
  assert.equal(lines.filter(line => line.includes("out wb:thread-state/reset")).length, 1);
  controller.dispose();
});

test("read and subscription replies honour each client's transcript protocol", async () => {
  const parsed = conformWorkbenchTranscriptSnapshot({
    thread: {
      id: "thread", project_id: "project", project_root: "/", title: "thread", archived: 0, pinned: 0, snoozed: 0,
      transcript_content_version: 3, next_turn_index: 1, created_at: 1, updated_at: 2, activity_at: 2,
    },
    turns: [], loadedTurnIds: [], hasPreviousTurns: false,
    rows: {
      itemIdentities: [{ id: "d0d57186-ee99-4d64-ab09-c8fd7f75b5ea", thread_id: "thread" }],
      itemSourceAliases: [{
        id: 1, turn_id: "turn", source_kind: "stable", reference: "fco",
        component_kind: "item", component_index: 0, thread_id: "thread",
        item_identity_id: "d0d57186-ee99-4d64-ab09-c8fd7f75b5ea",
      }],
      threadItems: [{
        id: 1, public_id: "d0d57186-ee99-4d64-ab09-c8fd7f75b5ea",
        thread_id: "thread", turn_id: "turn", item_position: 0,
        type: "functionCallOutput", created_at: 1, updated_at: 2,
      }],
      threadItemToolOutputs: [{ item_id: 1, item_type: "functionCallOutput", name: "context", namespace: null, body_kind: "text", body_text: "result", injection_accepted_at: null }],
    },
  });
  assert.ok(parsed.success);
  const publications: Array<(snapshot: WorkbenchTranscriptSnapshot) => void | Promise<void>> = [];
  const { controller } = createController({
    clock: new FakeClock(),
    transcript: {
      read: async () => parsed.data,
      subscribe: async ({ publish }) => { publications.push(publish); },
      unsubscribe: () => undefined,
    },
  });
  const sent: Array<{ id?: number; method?: string; result?: { snapshot: WorkbenchTranscriptSnapshot }; params?: { snapshot: WorkbenchTranscriptSnapshot } }> = [];
  const client = createClient((data, callback) => { sent.push(JSON.parse(String(data))); callback?.(); });
  try {
    for (const [offset, protocolVersion] of [undefined, 2].entries()) {
      const params = { threadId: "thread", turnLimit: 1, ...(protocolVersion ? { protocolVersion } : {}) };
      await controller.handleMessage(client, "connection", frame("workbench/transcript/read", offset + 1, { params }), false);
      await controller.handleMessage(client, "connection", frame("workbench/transcript/subscribe", offset + 3, { params: { ...params, subscriptionId: `sub-${offset}` } }), false);
    }
    assert.deepEqual(sent.filter(({ result }) => result?.snapshot).map(({ result }) => result!.snapshot.rows.threadItems[0]?.type), ["unknown", "functionCallOutput"]);
    for (const publish of publications) await publish(parsed.data);
    assert.deepEqual(sent.filter(({ method }) => method === "workbench/transcript/updated").map(({ params }) => params!.snapshot.rows.threadItems[0]?.type), ["unknown", "functionCallOutput"]);
  } finally {
    controller.dispose();
  }
});

test("stats import observers receive pushed progress and disconnect cleanly", async () => {
  const sent: Array<{ method?: string }> = [];
  let publish: (progress: WorkbenchStatsImportProgress) => void = () => {};
  const { controller } = createController({
    clock: new FakeClock(),
    daemonRequests: {
      accepts: (method) => method === "stats/import/start",
      handle: async (request) => ({ id: request.id ?? null, result: {} }),
    },
    stats: {
      subscribeImportProgress: (listener) => {
        publish = listener;
        return () => true;
      },
    },
  });
  const client = createClient((data, callback) => {
    sent.push(JSON.parse(String(data)) as { method?: string });
    callback?.();
  });
  await controller.handleMessage(client, "stats-connection", frame("stats/import/start", 1), false);
  publish({
    claims: { completed: 0, failed: 0, processed: 0, total: 0, unavailable: 0 },
    percent: 100, recentFailures: [], revision: 2, state: "complete",
    unsupportedClaimCheckpoints: 0,
    usage: { completed: 1, failed: 0, processed: 1, total: 1, unavailable: 0 },
    version: 2,
  });
  await Promise.resolve();
  assert.equal(sent.some(({ method }) => method === "workbench/stats/import/updated"), true);
  await controller.disconnect(client, "stats-connection");
  const notificationCount = sent.filter(({ method }) => method === "workbench/stats/import/updated").length;
  publish({
    claims: { completed: 0, failed: 0, processed: 0, total: 0, unavailable: 0 },
    percent: 100, recentFailures: [], revision: 3, state: "complete",
    unsupportedClaimCheckpoints: 0,
    usage: { completed: 1, failed: 0, processed: 1, total: 1, unavailable: 0 },
    version: 2,
  });
  await Promise.resolve();
  assert.equal(
    sent.filter(({ method }) => method === "workbench/stats/import/updated").length,
    notificationCount,
  );
  controller.dispose();
});

test("labels daemon and compatible Workbench requests with the wb namespace", async () => {
  const clock = new FakeClock();
  const { controller, lines } = createController({
    clock,
    daemonRequests: {
      accepts: (method) => method === "project/catalog/read",
      handle: async (request) => ({ id: request.id ?? null, result: { data: [], rootPath: "" } }),
    },
  });
  const client = createClient();

  await controller.handleMessage(client, "connection-1", frame("project/catalog/read", 1), false);
  await controller.handleMessage(client, "connection-1", frame("workbench/thread-state/read", 2), false);

  const requests = lines.filter(line => line.includes(" WS wb:"));
  assert.match(requests[0] ?? "", /WS wb:project\/catalog\/read .*ok/u);
  assert.match(requests[1] ?? "", /WS wb:thread-state\/read .*ok/u);
  controller.dispose();
});

test("a caller's cancellation aborts only its own in-flight daemon request", async () => {
  const signals = new Map<string, AbortSignal>();
  let started!: () => void;
  const allStarted = new Promise<void>(resolve => { started = resolve; });
  const { controller } = createController({
    clock: new FakeClock(),
    daemonRequests: {
      accepts: (method) => method === "git/arc/compare",
      handle: async (request, connectionId, signal) => {
        signals.set(`${connectionId}#${String(request.id)}`, signal!);
        if (signals.size === 3) started();
        await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
        return { id: request.id ?? null, error: { code: -32000, message: "aborted" } };
      },
    },
  });
  const client = createClient();
  const first = controller.handleMessage(client, "connection-1", frame("git/arc/compare", 1), false);
  const second = controller.handleMessage(client, "connection-1", frame("git/arc/compare", 2), false);
  const other = controller.handleMessage(client, "connection-2", frame("git/arc/compare", 1), false);
  await allStarted;

  await controller.handleMessage(client, "connection-1", notificationFrame(WORKBENCH_RPC_CANCEL_METHOD, { id: 1 }), false);
  await first;
  assert.equal(signals.get("connection-1#1")?.aborted, true);
  assert.equal(signals.get("connection-1#2")?.aborted, false, "a sibling request keeps running");
  assert.equal(signals.get("connection-2#1")?.aborted, false, "another connection's same id keeps running");

  await controller.handleMessage(client, "connection-2", notificationFrame(WORKBENCH_RPC_CANCEL_METHOD, { id: 1 }), false);
  await controller.handleMessage(client, "connection-1", notificationFrame(WORKBENCH_RPC_CANCEL_METHOD, { id: 2 }), false);
  await Promise.all([second, other]);
  controller.dispose();
});

function frame(method: string, id: number, extra: Record<string, unknown> = {}) {
  return Buffer.from(JSON.stringify({ id, method, ...extra }));
}

function notificationFrame(method: string, params: Record<string, unknown>) {
  return Buffer.from(JSON.stringify({ method, params }));
}

/** Stand in for a transcript subscription, which is what makes a connection demand a thread's provider events. */
function observeThread(controller: WorkbenchWebSocketRequestController, client: BridgeClient, threadId: string) {
  controller["transcriptSubscriptions"].set(`${threadId}-view`, {
    client, connectionId: "connection-1", subscriptionId: `${threadId}-view`, threadId, turnLimit: 1,
  });
}

test("socket spy merges daemon frames with the answering app's frames and reports a silent connection", async () => {
  const clock = new FakeClock();
  const { controller } = createController({ clock });
  const appEntry = { seq: 7, at: 0, direction: "out" as const, connection: "browser-1", label: "app:workspace thread", bytes: 12, truncated: false, preview: "{}" };
  const app = createClient((data, callback) => {
    callback?.();
    const message = JSON.parse(String(data)) as { method?: string; params?: { requestId: string } };
    if (message.method !== WEBSOCKET_SPY_QUERY_METHOD) return;
    queueMicrotask(() => void controller.handleMessage(app, "app", notificationFrame(WEBSOCKET_SPY_RESULT_METHOD, {
      requestId: message.params!.requestId,
      result: { action: "search", entries: [appEntry], retained: { count: 1, bytes: 2, oldestSeq: 7, newestSeq: 7 } },
    }), false));
  });
  const peer = createClient();
  const unknownAnswer = { requestId: "stale", result: { action: "read", entry: null } };
  await controller.handleMessage(app, "app", notificationFrame(WEBSOCKET_SPY_RESULT_METHOD, unknownAnswer), false);
  await controller.handleMessage(peer, "peer", notificationFrame(WEBSOCKET_SPY_RESULT_METHOD, unknownAnswer), false);

  const spying = controller.spy({ action: "search", limit: 40 }, "all", new AbortController().signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  clock.advance(2_000);
  const answer = await spying;

  assert.ok(answer.daemon?.action === "search" && answer.daemon.entries.some(entry => entry.direction === "in" && entry.connection === "peer"));
  const byConnection = new Map(answer.apps.map(item => [item.connection, item]));
  assert.deepEqual(byConnection.get("app")?.result, {
    action: "search", entries: [appEntry], retained: { count: 1, bytes: 2, oldestSeq: 7, newestSeq: 7 } });
  assert.equal(byConnection.get("peer")?.result, null);
  assert.match(byConnection.get("peer")?.failure ?? "", /no answer/u);
  controller.dispose();
});

test("thread-scoped provider events never reach browsers, even observers; thread-less events always do", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const client = createClient((data, callback) => { sent.push(JSON.parse(data) as Record<string, unknown>); callback?.(); });
  const { controller } = createController({ clock: new FakeClock() });
  observeThread(controller, client, "watched");
  for (const threadId of ["watched", "elsewhere"]) {
    // Thread content, goals and skills ride the thread observation and transcript stream.
    await controller.sendJsonToClient(client, { method: "item/started", params: { threadId, item: {} }, workbenchHarness: "codex" });
    await controller.sendJsonToClient(client, { method: "thread/started", params: { thread: { id: threadId } }, workbenchHarness: "codex" });
  }
  await controller.sendJsonToClient(client, { method: "account/rateLimits/updated", params: { rateLimits: {} }, workbenchHarness: "codex" });
  assert.deepEqual(sent.map(message => message.method), ["account/rateLimits/updated"]);
  controller.dispose();
});

test("sequences provider events and consumes browser receipts without harness routing", async () => {
  const clock = new FakeClock();
  const sent: Array<Record<string, unknown>> = [];
  const client = createClient((data, callback) => {
    sent.push(JSON.parse(data) as Record<string, unknown>);
    callback?.();
  });
  const { controller, lines } = createController({
    clock,
  });
  observeThread(controller, client, "thread");

  await controller.sendJsonToClient(client, {
    method: "account/rateLimits/updated",
    params: { rateLimits: { limitName: "secret commentary" } },
    workbenchHarness: "codex",
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.workbenchEventStreamSequence, 1);
  assert.equal(controller.readEventStreamHealth().unacknowledgedEvents, 1);

  await controller.handleMessage(client, "connection-1", notificationFrame("workbench/event-stream/ack", { sequence: 1 }), false);
  assert.equal(controller.readEventStreamHealth().unacknowledgedEvents, 0);
  assert.ok(lines.some(line => line.includes("out codex:account/rateLimits/updated")));
  assert.ok(!lines.some(line => line.includes("in wb:event-stream/ack") || line.includes("secret commentary")));
  controller.dispose();
});

test("transcript dispatch decodes the exact shared operation before calling the repository", async () => {
  const clock = new FakeClock();
  const reads: unknown[] = [];
  const prefetches: unknown[] = [];
  const sent: unknown[] = [];
  const { controller } = createController({
    clock,
    transcript: {
      prefetch: async (request) => {
        prefetches.push(request);
        return { catalog: null, envelopes: [], hasMore: false, retainedBytes: 0 };
      },
      read: async (request) => {
        reads.push(request);
        return null;
      },
      subscribe: async () => undefined,
      unsubscribe: () => undefined,
    },
  });
  const client = createClient((data, callback) => {
    sent.push(JSON.parse(String(data)));
    callback?.();
  });

  await controller.handleMessage(client, "connection-1", frame("workbench/transcript/read", 1, {
    params: { threadId: " thread ", turnLimit: 20, futureOption: true },
  }), false);
  assert.deepEqual(reads, [{ threadId: "thread", turnLimit: 20 }]);

  await controller.handleMessage(client, "connection-1", frame("workbench/transcript/prefetch", 3, {
    params: { threadId: " thread ", maxBytes: 4096, protocolVersion: 5 },
  }), false);
  assert.deepEqual(prefetches, [{ threadId: "thread", maxBytes: 4096, protocolVersion: 5 }]);

  await controller.handleMessage(client, "connection-1", frame("workbench/transcript/read", 2, {
    params: { threadId: "thread", turnLimit: "20" },
  }), false);
  assert.equal(reads.length, 1);
  assert.ok(sent.some((message) => typeof message === "object" && message !== null && "error" in message));
});

test("transcript diagnostics log only decoded bounded evidence and acknowledge it", async () => {
  const clock = new FakeClock();
  const sent: unknown[] = [];
  const { controller, lines } = createController({ clock });
  const client = createClient((data, callback) => {
    sent.push(JSON.parse(String(data)));
    callback?.();
  });
  const conformance = {
    issues: [{ code: "invalidValue", path: ["rows", "threadItems", 2, "type"] }],
    method: "workbench/transcript/updated",
    repairedPaths: [["rows", "threadTurns"]],
  };

  await controller.handleMessage(client, "connection-1", frame("workbench/transcript/conformance/report", 1, {
    params: { ...conformance, receivedPayload: "private content" },
  }), false);
  assert.deepEqual(sent.filter((message) => typeof message === "object" && message !== null && "id" in message), [
    { id: 1, result: { reported: true } },
  ]);
  const evidence = lines.map(line => line.replace(/\u001b\[[0-9;]*m/gu, ""))
    .flatMap(line => /^ TRANSCRIPT client conformance warning \((.*)\)$/u.exec(line)?.[1] ?? []);
  assert.equal(evidence.length, 1);
  assert.deepEqual(JSON.parse(evidence[0]!), conformance);
  assert.ok(lines.every(line => !line.includes("private content")));

  await controller.handleMessage(client, "connection-1", frame("workbench/transcript/conformance/report", 3, {
    params: { ...conformance, method: "thread\nsecret" },
  }), false);
  assert.equal(lines.filter(line => line.includes(" TRANSCRIPT client conformance ")).length, 1);
  assert.ok(sent.some((message) => typeof message === "object" && message !== null && "error" in message));
  controller.dispose();
});

test("orders reload dirt observation across bootstrap, handoff, and disconnect", async () => {
  const clock = new FakeClock();
  const sent: Array<Record<string, unknown>> = [];
  let snapshot = {
    dirtyScopes: [{ dependantScopes: ["server:websocket"], description: "Core", destructive: false, scope: "server:core" }],
    error: null,
    pendingScopes: [] as string[],
  };
  const listeners = new Set<() => void>();
  let subscriptions = 0;
  let unsubscriptions = 0;
  const reload: WorkbenchWebSocketRequestControllerOptions["reload"] = {
    getReloadDirtSnapshot: () => snapshot,
    subscribeReloadDirt: (listener) => {
      subscriptions += 1;
      listeners.add(listener);
      return () => {
        unsubscriptions += 1;
        listeners.delete(listener);
      };
    },
  };
  const client = createClient((data, callback) => {
    sent.push(JSON.parse(data) as Record<string, unknown>);
    callback?.();
  });
  const first = createController({ clock, reload });
  await first.controller.start();
  await first.controller.handleMessage(client, "reload-observer", frame(
    "workbench/daemon/reload-dirt/read",
    11,
    { params: {} },
  ), false);
  assert.deepEqual(sent.find((message) => message.id === 11), {
    id: 11,
    result: { revision: 0, snapshot },
  });

  snapshot = { ...snapshot, pendingScopes: ["server:core"] };
  for (const listener of listeners) listener();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(sent.find((message) => message.method === "workbench/daemon/reload-dirt/updated"), {
    method: "workbench/daemon/reload-dirt/updated",
    params: { revision: 1, snapshot },
  });

  const state = first.controller.detachForReload();
  assert.equal(unsubscriptions, 1);
  const replacement = createController({ clock, initialState: state, reload });
  await replacement.controller.start();
  assert.equal(subscriptions, 2);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    sent.filter((message) => (
      message.method === "workbench/daemon/reload-dirt/updated"
      && (message.params as { revision?: number }).revision === 2
    )).length,
    1,
  );
  snapshot = { ...snapshot, pendingScopes: [] };
  for (const listener of listeners) listener();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    sent.filter((message) => (
      message.method === "workbench/daemon/reload-dirt/updated"
      && (message.params as { revision?: number }).revision === 3
    )).length,
    1,
  );

  await replacement.controller.disconnect(client, "reload-observer");
  for (const listener of listeners) listener();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(sent.filter((message) => message.method === "workbench/daemon/reload-dirt/updated").length, 3);
  replacement.controller.dispose();
});

test("controller subscribes to the exact saved window without native work and drops it on reload", async () => {
  const clock = new FakeClock();
  const events: string[] = [];
  const harnessRequests: JsonRpcRequest[] = [];
  const sent: Array<Record<string, unknown>> = [];
  const subscriptions: unknown[] = [];
  const unsubscriptions: string[] = [];
  const client = createClient((data, callback) => {
    sent.push(JSON.parse(String(data)) as Record<string, unknown>);
    callback?.();
  });
  const transcript = {
    read: async () => { throw new Error("Unexpected transcript read."); },
    subscribe: async ({ id, request }: {
      id: string;
      request: { threadId: string; turnIds?: string[]; turnLimit: number };
    }) => {
      events.push("subscribe");
      subscriptions.push({ id, request });
    },
    unsubscribe: (id: string) => { unsubscriptions.push(id); },
  };
  const first = createController({
    clock,
    materialize: async (threadId, turnIds) => {
      events.push("materialise");
      harnessRequests.push({ params: { threadId, turnIds } });
    },
    transcript,
  });
  await first.controller.handleMessage(client, "connection-1", frame("thread/read", 1), false);
  await first.controller.handleMessage(client, "connection-1", frame("workbench/transcript/subscribe", 2, {
    params: {
      subscriptionId: "selected-thread",
      threadId: "thread",
      turnIds: ["turn-2", "turn-4"],
      turnLimit: 4,
    },
  }), false);
  assert.equal(
    sent.filter((message) => message.method === "workbench/transcript/capabilities").length,
    1,
  );
  assert.deepEqual(subscriptions, [{
    id: "connection-1\0selected-thread",
    request: {
      threadId: "thread",
      turnIds: ["turn-2", "turn-4"],
      turnLimit: 4,
    },
  }]);
  assert.deepEqual(events, ["subscribe"]);
  assert.deepEqual(harnessRequests, []);

  const state = first.controller.detachForReload();
  assert.deepEqual(unsubscriptions, ["connection-1\0selected-thread"]);
  const replacement = createController({ clock, initialState: state, transcript });
  await replacement.controller.start();
  assert.equal(subscriptions.length, 1);
  await replacement.controller.handleMessage(client, "connection-1", frame("account/read", 3), false);
  assert.equal(
    sent.filter((message) => message.method === "workbench/transcript/capabilities").length,
    2,
  );
  replacement.controller.dispose();
});

test("controller subscribes to an empty exact transcript window without native work", async () => {
  const clock = new FakeClock();
  const events: string[] = [];
  const harnessRequests: JsonRpcRequest[] = [];
  const client = createClient((_data, callback) => { callback?.(); });
  const { controller } = createController({
    clock,
    materialize: async (threadId, turnIds) => {
      events.push("materialise");
      harnessRequests.push({ params: { threadId, turnIds } });
    },
    transcript: {
      read: async () => { throw new Error("Unexpected transcript read."); },
      subscribe: async () => { events.push("subscribe"); },
      unsubscribe: () => undefined,
    },
  });

  await controller.handleMessage(client, "connection-1", frame("workbench/transcript/subscribe", 1, {
    params: {
      subscriptionId: "connecting-thread",
      threadId: "thread",
      turnIds: [],
      turnLimit: 4,
    },
  }), false);

  assert.deepEqual(events, ["subscribe"]);
  assert.deepEqual(harnessRequests, []);
  controller.dispose();
});

test("provider materialisation failure cannot prevent a saved transcript subscription", async () => {
  const clock = new FakeClock();
  const sent: Array<Record<string, unknown>> = [];
  let subscriptions = 0;
  const { controller } = createController({
    clock,
    materialize: async () => { throw new Error("historical window is missing"); },
    transcript: {
      read: async () => { throw new Error("Unexpected transcript read."); },
      subscribe: async () => { subscriptions += 1; },
      unsubscribe: () => undefined,
    },
  });
  const client = createClient((data, callback) => {
    sent.push(JSON.parse(String(data)) as Record<string, unknown>);
    callback?.();
  });

  await controller.handleMessage(client, "connection-1", frame("workbench/transcript/subscribe", 2, {
    params: {
      subscriptionId: "selected-thread",
      threadId: "thread",
      turnIds: ["missing-turn"],
      turnLimit: 4,
    },
  }), false);

  assert.equal(subscriptions, 1);
  assert.equal(sent.find(message => message.id === 2)?.error, undefined);
  controller.dispose();
});

test("a superseded saved transcript subscription cannot publish stale content", async () => {
  const clock = new FakeClock();
  const publications: Array<(snapshot: WorkbenchTranscriptSnapshot) => void | Promise<void>> = [];
  const { controller } = createController({
    clock,
    transcript: {
      read: async () => { throw new Error("Unexpected transcript read."); },
      subscribe: async ({ publish }) => { publications.push(publish); },
      unsubscribe: () => undefined,
    },
  });
  const sent: Array<{ method?: string }> = [];
  const client = createClient((data, callback) => {
    sent.push(JSON.parse(String(data)));
    callback?.();
  });
  const subscribe = (id: number, turnId: string) => controller.handleMessage(
    client,
    "connection-1",
    frame("workbench/transcript/subscribe", id, {
      params: {
        subscriptionId: "selected-thread",
        threadId: "thread",
        turnIds: [turnId],
        turnLimit: 4,
      },
    }),
    false,
  );

  await subscribe(1, "turn-1");
  await subscribe(2, "turn-2");
  const parsed = conformWorkbenchTranscriptSnapshot({
    thread: {
      id: "thread", project_id: "project", project_root: "/", title: "thread", archived: 0, pinned: 0, snoozed: 0,
      transcript_content_version: 3, next_turn_index: 1, created_at: 1, updated_at: 2, activity_at: 2,
    },
    turns: [], loadedTurnIds: [], hasPreviousTurns: false, rows: {},
  });
  assert.ok(parsed.success);
  await publications[0]!(parsed.data);
  assert.equal(sent.filter(message => message.method === "workbench/transcript/updated").length, 0);
  await publications[1]!(parsed.data);
  assert.equal(sent.filter(message => message.method === "workbench/transcript/updated").length, 1);
  controller.dispose();
});

test("an unknown request fails only itself while WB requests remain available", async () => {
  const clock = new FakeClock();
  const replies: JsonRpcResponse[] = [];
  let closed = false;
  const client = createClient((data, callback) => {
    const message = JSON.parse(data);
    if ("id" in message) replies.push(message);
    callback?.();
  });
  client.close = () => { closed = true; };
  const { controller } = createController({
    clock,
    daemonRequests: {
      accepts: method => method === "project/catalog/read",
      handle: async request => ({ id: request.id ?? null, result: { data: [] } }),
    },
  });
  try {
    await controller.handleMessage(client, "connection-1", frame("workbench/transcript/read/fake", 1, { params: {} }), false);
    await controller.handleMessage(client, "connection-1", frame("project/catalog/read", 2), false);
    assert.equal(replies[0]?.error?.code, -32601);
    assert.deepEqual(replies[1], { id: 2, result: { data: [] } });
    assert.equal(closed, false);
  } finally {
    controller.dispose();
  }
});

test("pending WB requests retain client isolation and settle through replacement delivery receipts", async () => {
  const clock = new FakeClock();
  const gates: Array<(response: JsonRpcResponse) => void> = [];
  let admitted!: () => void;
  const bothAdmitted = new Promise<void>(resolve => { admitted = resolve; });
  const firstClient = createClient();
  const secondClient = createClient();
  const previous = createController({
    clock,
    daemonRequests: {
      accepts: method => method === "project/catalog/read",
      handle: () => new Promise(resolve => {
        gates.push(resolve);
        if (gates.length === 2) admitted();
      }),
    },
  }).controller;
  const requests = [firstClient, secondClient].map((client, index) =>
    previous.handleMessage(client, `connection-${index}`, frame("project/catalog/read", 1), false));
  const retired = requests.map(request => assert.rejects(request, /detached|disposed|retired/i));
  await bothAdmitted;
  clock.advance(2_000);
  const state = previous.detachForReload();
  assert.equal(state.pending.length, 2);
  const replacement = createController({ clock, initialState: state }).controller;
  try {
    for (const resolve of gates) resolve({ id: 1, result: {} });
    await Promise.all(retired);
    await replacement.sendJsonToClient(firstClient, { id: 1, result: {} });
    const surviving = replacement.detachForReload();
    assert.equal(surviving.pending.length, 1);
    assert.equal(surviving.pending[0]?.client, secondClient);
    await replacement.resumeAfterFailedReload();
    await replacement.sendJsonToClient(secondClient, { id: 1, error: { code: -32000, message: "request failed" } });
    assert.deepEqual(replacement.detachForReload().pending, []);
  } finally {
    previous.dispose();
    replacement.dispose();
  }
});
