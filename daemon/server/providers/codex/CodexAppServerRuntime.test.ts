/*
 * No production exports. Node tests protect pre-gate page-read draining, during-handoff ingress, late retired-handoff expiry, failed-reload reopening, and stalled-ingress logs.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type CodexAppServer from "./CodexAppServer";
import CodexAppServerRuntime from "./CodexAppServerRuntime";
import { formatProcessLog } from "workbench-shared/process/process-log";
import { stripTerminalStyle } from "workbench-shared/process/terminal-style";
import type CodexStdioBridge from "./CodexStdioBridge";

function deferred<TValue = void>() {
  let resolve!: (value: TValue) => void;
  const promise = new Promise<TValue>((nextResolve) => { resolve = nextResolve; });
  return { promise, resolve };
}

function runtimeOwner(stopAsync = async () => {}, retirePrevious = async () => {}) {
  let deliver!: (message: unknown) => void;
  const appServer = { stopAsync, retirePrevious } as unknown as CodexAppServer;
  const ports = {
    appServer: {
      log() {},
      projectRoot: "C:/repo", resolveExecutable: () => "codex",
    },
    onFatalExit() {},
  };
  const runtime = new CodexAppServerRuntime(ports, {
    createAppServer(options) {
      deliver = options.onMessage;
      return appServer;
    },
  });
  return { deliver: (message: unknown) => deliver(message), runtime };
}

test("shutdown requests current and predecessor process retirement before waiting for either", async () => {
  const previous = deferred();
  const current = deferred();
  let previousStarted = false;
  let currentStarted = false;
  const { runtime } = runtimeOwner(
    async () => { currentStarted = true; await current.promise; },
    async () => { previousStarted = true; await previous.promise; },
  );
  const stopping = runtime.stop();
  try {
    assert.equal(previousStarted, true);
    assert.equal(currentStarted, true);
  } finally {
    previous.resolve();
    current.resolve();
    await stopping;
  }
});

test("shutdown retains failures from both current and predecessor retirement", async () => {
  const current = new Error("current retirement failed");
  const previous = new Error("previous retirement failed");
  const { runtime } = runtimeOwner(
    async () => { throw current; },
    async () => { throw previous; },
  );
  await assert.rejects(runtime.stop(), error => error instanceof AggregateError
    && error.errors.includes(current) && error.errors.includes(previous));
});

test("failed predecessor readiness can be retried before the process generation becomes ready", async () => {
  const failure = new Error("predecessor retirement failed");
  let attempts = 0;
  const appServer = {
    async retirePrevious() {
      attempts++;
      if (attempts === 1) throw failure;
    },
    async stopAsync() {},
  } as unknown as CodexAppServer;
  const runtime = new CodexAppServerRuntime({
    appServer: { projectRoot: "C:/repo", resolveExecutable: () => "codex" },
    onFatalExit() {},
  }, {
    createAppServer: () => appServer,
    previousAppServer: {} as CodexAppServer,
  });
  const firstReadiness = runtime.waitUntilReady();
  await assert.rejects(runtime.retirePrevious(), error => error === failure);
  await assert.rejects(firstReadiness, error => error === failure);
  const retryReadiness = runtime.waitUntilReady();
  await runtime.retirePrevious();
  await retryReadiness;
  assert.equal(attempts, 2);
});

test("process retirement is not held hostage by an old message handler", async () => {
  let stopped = false;
  const { deliver, runtime } = runtimeOwner(async () => { stopped = true; });
  const entered = deferred();
  const release = deferred();
  runtime.attachBridge({
    async handleUpstreamMessage() { entered.resolve(); await release.promise; },
  } as unknown as CodexStdioBridge);
  deliver("old message");
  await entered.promise;
  const stopping = runtime.stop();
  try {
    assert.equal(stopped, true);
  } finally {
    release.resolve();
    await stopping;
  }
});

test("expired handoff keeps queued ingress private until the replacement is committed", async () => {
  const { deliver, runtime } = runtimeOwner();
  const entered = deferred();
  const release = deferred();
  const received = deferred();
  const messages: unknown[] = [];
  const oldBridge = {
    async prepareForReload() {},
    async waitForIdle() {},
    expireForReload() {},
    async handleUpstreamMessage() { entered.resolve(); await release.promise; },
    async detachForReload() { return { pendingResponses: new Map() }; },
    async retireAfterHandoff() {},
    resumeAfterReloadFailure() {},
  } as unknown as CodexStdioBridge;
  const replacement = {
    async handleUpstreamMessage(message: unknown) { messages.push(message); received.resolve(); },
  } as unknown as CodexStdioBridge;
  runtime.attachBridge(oldBridge);
  deliver("old read");
  await entered.promise;
  try {
    const handoff = runtime.beginBridgeHandoff(oldBridge);
    handoff.expire();
    await handoff.detach();
    runtime.attachBridge(replacement, { publish: false });
    deliver("queued fact");
    await Promise.resolve();
    assert.deepEqual(messages, []);
    await handoff.commit();
    runtime.attachBridge(replacement);
    await received.promise;
    assert.deepEqual(messages, ["queued fact"]);
  } finally {
    release.resolve();
    await runtime.stop();
  }
});

test("replies arriving before the first bridge attaches wait for its commit instead of being dropped", async () => {
  const { deliver, runtime } = runtimeOwner();
  const messages: unknown[] = [];
  const bridge = {
    async handleUpstreamMessage(message: unknown) { messages.push(message); },
  } as unknown as CodexStdioBridge;
  const settle = () => new Promise(resolve => setImmediate(resolve));
  try {
    deliver({ id: 0, result: {} });
    await settle();
    runtime.attachBridge(bridge, { publish: false });
    await settle();
    assert.deepEqual(messages, []);
    runtime.attachBridge(bridge);
    await settle();
    assert.deepEqual(messages, [{ id: 0, result: {} }]);
  } finally {
    await runtime.stop();
  }
});

test("a retired handoff expiring after its replacement commits cannot close the replacement's ingress", async () => {
  const { deliver, runtime } = runtimeOwner();
  const received = deferred();
  const messages: unknown[] = [];
  const oldBridge = {
    async prepareForReload() {},
    async waitForIdle() {},
    expireForReload() {},
    async detachForReload() { return { pendingResponses: new Map() }; },
    async retireAfterHandoff() {},
    resumeAfterReloadFailure() {},
  } as unknown as CodexStdioBridge;
  const replacement = {
    async handleUpstreamMessage(message: unknown) { messages.push(message); received.resolve(); },
  } as unknown as CodexStdioBridge;
  runtime.attachBridge(oldBridge);
  const handoff = runtime.beginBridgeHandoff(oldBridge);
  await handoff.detach();
  runtime.attachBridge(replacement, { publish: false });
  runtime.attachBridge(replacement);
  // Reload grace already expired, so old-node retirement expires the committed handoff late.
  handoff.expire();
  await handoff.commit();
  assert.equal(runtime.isTransitioning(), false);
  deliver("after retirement");
  await received.promise;
  assert.deepEqual(messages, ["after retirement"]);
  await runtime.stop();
});

test("a late detach cannot clear a different attached bridge", async () => {
  const { deliver, runtime } = runtimeOwner();
  const entered = deferred();
  const release = deferred();
  const delivered = deferred();
  const oldBridge = {
    async prepareForReload() {},
    async detachForReload() { entered.resolve(); await release.promise; return { pendingResponses: new Map() }; },
    resumeAfterReloadFailure() {},
  } as unknown as CodexStdioBridge;
  runtime.attachBridge(oldBridge);
  const detaching = runtime.detachBridge(oldBridge);
  await entered.promise;
  runtime.attachBridge({ async handleUpstreamMessage() { delivered.resolve(); } } as unknown as CodexStdioBridge);
  release.resolve();
  await detaching;
  assert.equal(runtime.isAvailable(), true);
  deliver("new message");
  await delivered.promise;
});

test("page reads drain before the upstream handoff gate closes", async () => {
  const { deliver, runtime } = runtimeOwner();
  const prepare = deferred();
  const detachStarted = deferred();
  const finishDetach = deferred();
  const oldDelivered = deferred();
  const newDelivered = deferred();
  const oldMessages: unknown[] = [];
  const newMessages: unknown[] = [];
  const oldBridge = {
    async prepareForReload() { await prepare.promise; },
    async detachForReload() {
      detachStarted.resolve();
      await finishDetach.promise;
      return { pendingResponses: new Map() };
    },
    async handleUpstreamMessage(message: unknown) {
      oldMessages.push(message);
      oldDelivered.resolve();
    },
    resumeAfterReloadFailure() {},
  } as unknown as CodexStdioBridge;
  const newBridge = {
    async handleUpstreamMessage(message: unknown) {
      newMessages.push(message);
      newDelivered.resolve();
    },
  } as unknown as CodexStdioBridge;
  runtime.attachBridge(oldBridge);

  const detach = runtime.detachBridge(oldBridge);
  deliver("during-page-drain");
  await oldDelivered.promise;
  assert.deepEqual(oldMessages, ["during-page-drain"]);

  prepare.resolve();
  await detachStarted.promise;
  deliver("during-handoff");
  await Promise.resolve();
  assert.deepEqual(oldMessages, ["during-page-drain"]);
  finishDetach.resolve();
  await detach;
  runtime.attachBridge(newBridge);
  await newDelivered.promise;
  assert.deepEqual(newMessages, ["during-handoff"]);
});

test("failed bridge detach reopens page reads before releasing the old runtime", async () => {
  const { runtime } = runtimeOwner();
  const events: string[] = [];
  const bridge = {
    async prepareForReload() { events.push("prepare"); },
    async detachForReload() {
      events.push("detach");
      throw new Error("reload failed");
    },
    resumeAfterReloadFailure() { events.push("resume"); },
  } as unknown as CodexStdioBridge;
  runtime.attachBridge(bridge);

  await assert.rejects(runtime.detachBridge(bridge), /reload failed/u);
  assert.deepEqual(events, ["prepare", "detach", "resume"]);
  assert.equal(runtime.isAvailable(), true);
  assert.equal(runtime.isTransitioning(), false);
});

function stallFixture() {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { due: number; callback: () => void }>();
  const errors: string[] = [];
  let deliver!: (message: unknown) => void;
  const runtime = new CodexAppServerRuntime({
    appServer: {
      projectRoot: "C:/repo", resolveExecutable: () => "codex",
      log: (entry) => { errors.push(stripTerminalStyle(formatProcessLog(entry))); },
    },
    onFatalExit() {},
  }, {
    createAppServer(options) {
      deliver = options.onMessage;
      return { async stopAsync() {}, async retirePrevious() {} } as unknown as CodexAppServer;
    },
    timers: {
      now: () => now,
      setTimeout: (callback, delayMs) => {
        const id = ++nextId;
        timers.set(id, { due: now + delayMs, callback });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: timer => { timers.delete(timer as unknown as number); },
    },
  });
  const advance = (duration: number) => {
    const target = now + duration;
    for (;;) {
      const next = [...timers.entries()].filter(([, timer]) => timer.due <= target)
        .sort((left, right) => left[1].due - right[1].due)[0];
      if (!next) break;
      now = next[1].due;
      timers.delete(next[0]);
      next[1].callback();
    }
    now = target;
  };
  return { runtime, errors, timers, advance, deliver: (message: unknown) => deliver(message) };
}

test("a stuck upstream handler is named in the log until it finishes, and healthy traffic logs nothing", async () => {
  const { runtime, errors, timers, advance, deliver } = stallFixture();
  const entered = deferred();
  const release = deferred();
  const handled = deferred();
  let calls = 0;
  runtime.attachBridge({
    async handleUpstreamMessage() {
      calls++;
      if (calls === 1) { handled.resolve(); return; }
      entered.resolve();
      await release.promise;
    },
  } as unknown as CodexStdioBridge);
  deliver({ id: 4, result: {} });
  await handled.promise;
  await new Promise(resolve => setImmediate(resolve));
  advance(60_000);
  assert.deepEqual(errors, []);

  deliver({ id: 7, method: "model/list" });
  await entered.promise;
  advance(9_999);
  assert.deepEqual(errors, []);
  advance(1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /upstream request model\/list id=7 handler pending after 10\.0s/u);
  advance(30_000);
  assert.equal(errors.length, 2);
  release.resolve();
  await runtime.stop();
  assert.equal(timers.size, 0);
});

test("slow-but-moving ingress names the message that waited too long in the queue", async () => {
  const { runtime, errors, advance, deliver } = stallFixture();
  const releases = [deferred(), deferred(), deferred()];
  const entered = [deferred(), deferred(), deferred()];
  let calls = 0;
  runtime.attachBridge({
    async handleUpstreamMessage() {
      const index = calls++;
      entered[index].resolve();
      await releases[index].promise;
    },
  } as unknown as CodexStdioBridge);
  deliver({ method: "item/commandExecution/outputDelta" });
  deliver({ method: "item/commandExecution/outputDelta" });
  deliver({ id: 9, result: {} });
  await entered[0].promise;
  advance(6_000);
  releases[0].resolve();
  await entered[1].promise;
  assert.deepEqual(errors, []);
  advance(6_000);
  releases[1].resolve();
  await entered[2].promise;
  assert.equal(errors.length, 1, "no single handler stalled, but the queue did");
  assert.match(errors[0], /upstream response id=9 ingress queue slow in 12\.0s/u);
  releases[2].resolve();
  await runtime.stop();
});

test("a message held behind a closed handoff gate is named in the log", async () => {
  const { runtime, errors, advance, deliver } = stallFixture();
  const bridge = { async handleUpstreamMessage() {} } as unknown as CodexStdioBridge;
  runtime.attachBridge(bridge);
  runtime.deactivateBridge(bridge);
  deliver({ method: "turn/completed" });
  await Promise.resolve();
  await Promise.resolve();
  advance(10_000);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /upstream notification turn\/completed waiting for the bridge handoff gate/u);
  await runtime.stop();
});
