/*
 * Exports:
 * - No production exports; Node tests cover deferred Browse result ownership, ordering, failure logging, and screenshot steering.
 */
import assert from "node:assert/strict";
import { plainProcessLog } from "workbench-shared/process/process-log";
import { test } from "node:test";

import type { ThreadPayload, WorkbenchBrowseResultEntry } from "workbench-shared/types";
import type { WorkbenchBrowseResultEvent } from "../lib/workbench/browse/browse-result-events";
import WorkbenchBrowseResultController, { type WorkbenchBrowseResultCallbacks } from "./WorkbenchBrowseResultController";
type ThreadReadResponse = { thread: Pick<ThreadPayload, "turns"> };

function deferred<TValue>() {
  let resolve!: (value: TValue) => void;
  const promise = new Promise<TValue>((nextResolve) => { resolve = nextResolve; });
  return { promise, resolve };
}

function createThreadResponse(
  turnId: string,
  items: ThreadReadResponse["thread"]["turns"][number]["items"] = [],
): ThreadReadResponse {
  return {
    thread: {
      turns: [{
        completedAt: null,
        durationMs: null,
        error: null,
        id: turnId,
        items,
        itemsView: "full",
        startedAt: 0,
        status: "inProgress",
      }],
    },
  };
}

function createEvent(action: string): WorkbenchBrowseResultEvent {
  return {
    action,
    actionIndex: 0,
    assetUrl: null,
    detailKind: "result",
    detailLabel: null,
    detailText: action,
    durationMs: 1,
    session: "research",
    state: "completed",
    threadId: "thread-1",
  };
}

function controllerWith(callbacks: Partial<WorkbenchBrowseResultCallbacks>) {
  return new WorkbenchBrowseResultController({
    log: () => undefined,
    readThread: async () => createThreadResponse("turn-1"),
    turnHarness: async () => "codex",
    recordResult: async () => undefined,
    screenshot: async () => { throw new Error("Unexpected screenshot"); },
    ...callbacks,
  });
}

test("expired enrichment cannot write or steer after rollback resumes the owner", async () => {
  const read = deferred<ThreadReadResponse>();
  const entered = deferred<void>();
  const writes: WorkbenchBrowseResultEntry[] = [];
  let steers = 0;
  const controller = controllerWith({
    readThread: async () => { entered.resolve(); return await read.promise; },
    recordResult: async entry => { writes.push(entry); },
    screenshot: async () => { steers++; return { kind: "steered", turnId: "turn" }; },
  });
  const capture = controller.captureOrigin("thread-1");
  const captureRejected = assert.rejects(capture, /retired/);
  const screenshot = controller.deliverScreenshot("thread-1", "data:image/png;base64,YQ==");
  const rejected = assert.rejects(screenshot, /retired/);
  await entered.promise;
  controller.expire();
  await controller.waitForIdle();
  controller.resume();
  read.resolve(createThreadResponse("turn"));
  await rejected;
  await captureRejected;
  controller.record(createEvent("new"), await controller.captureOrigin("thread-1"));
  await controller.waitForIdle();
  assert.deepEqual(writes.map(entry => entry.action), ["new"]);
  assert.equal(steers, 0);
});

test("expiry retains the barrier for a result write that has already started", async () => {
  const writing = deferred<void>();
  const release = deferred<void>();
  const controller = controllerWith({
    recordResult: async () => { writing.resolve(); await release.promise; },
  });
  controller.record(createEvent("issued"), await controller.captureOrigin("thread-1"));
  await writing.promise;
  controller.expire();
  let idle = false;
  const waiting = controller.waitForIdle().then(() => { idle = true; });
  await Promise.resolve();
  assert.equal(idle, false);
  release.resolve();
  await waiting;
});

test("records one thread's deferred results in emission order", async () => {
  const writeGate = deferred<void>();
  const recorded: WorkbenchBrowseResultEntry[] = [];
  const controller = controllerWith({
    recordResult: async (entry) => { await writeGate.promise; recorded.push(entry); },
  });

  const origin = await controller.captureOrigin("thread-1");
  controller.record(createEvent("first"), origin);
  controller.record(createEvent("second"), origin);
  assert.equal(recorded.length, 0);
  writeGate.resolve();
  await controller.waitForIdle();

  assert.deepEqual(recorded.map((entry) => entry.action), ["first", "second"]);
  assert.deepEqual(recorded.map((entry) => entry.turnId), ["turn-1", "turn-1"]);
});

test("attaches Browse sidecars to the active wbex MCP Browse item, recorded as its turn's own provider", async () => {
  const recorded: Array<{ entry: WorkbenchBrowseResultEntry; harness: string }> = [];
  const response = createThreadResponse("turn-1", [{
    appContext: null,
    arguments: { commands: ["snapshot --compact"] },
    durationMs: null,
    error: null,
    id: "mcp-browse-1",
    pluginId: null,
    readOnlyHint: false,
    result: null,
    server: "wbex",
    status: "inProgress",
    tool: "browse_run",
    type: "mcpToolCall",
  }]);
  const controller = controllerWith({
    readThread: async () => response,
    turnHarness: async (threadId, turnId) => {
      assert.deepEqual([threadId, turnId], ["thread-1", "turn-1"]);
      return "claude";
    },
    recordResult: async (entry, harness) => { recorded.push({ entry, harness }); },
  });

  controller.record(createEvent("snapshot"), await controller.captureOrigin("thread-1"));
  await controller.waitForIdle();

  assert.deepEqual(recorded.map(({ entry, harness }) => [entry.commandItemId, harness]), [["mcp-browse-1", "claude"]]);
});

test("logs background metadata failures without rejecting Browse execution", async () => {
  const errors: string[] = [];
  const controller = controllerWith({
    log: entry => { errors.push(plainProcessLog(entry)); },
    readThread: async () => { throw new Error("thread unavailable"); },
  });

  controller.record(createEvent("status"), await controller.captureOrigin("thread-1"));
  await controller.waitForIdle();
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /result origin failed\n.*thread unavailable/u);
});

test("delayed results keep their originating command after a newer turn starts", async () => {
  const recorded: WorkbenchBrowseResultEntry[] = [];
  const controller = controllerWith({
    log: entry => assert.fail(entry.subject),
    readThread: async () => createThreadResponse("new-turn"),
    recordResult: async entry => { recorded.push(entry); },
  });
  controller.record(createEvent("click"), {
    commandItemId: "original-command", harness: "codex", turnId: "original-turn",
  });
  await controller.waitForIdle();
  assert.equal(recorded[0]?.turnId, "original-turn");
  assert.equal(recorded[0]?.commandItemId, "original-command");
});

test("screenshot delivery targets the canonical turn its command ran in", async () => {
  const delivered: object[] = [];
  const controller = controllerWith({
    log: entry => assert.fail(entry.subject),
    readThread: async () => createThreadResponse("public-turn"),
    screenshot: async (threadId, request) => {
      delivered.push({ threadId, ...request });
      return { kind: "injected", acceptedAt: 1, turnId: "public-turn" };
    },
  });
  await controller.deliverScreenshot("thread-1", "image", undefined, { hidden: true });
  await controller.deliverScreenshot("thread-1", "image", { commandItemId: null, harness: "codex", turnId: "command-turn" });
  assert.deepEqual(delivered, [
    { threadId: "thread-1", turnId: "public-turn", imageUrl: "image", hidden: true },
    { threadId: "thread-1", turnId: "command-turn", imageUrl: "image" },
  ]);
});

test("screenshot delivery never wakes stopped targets and propagates delivery failure", async () => {
  let active = false;
  let injections = 0;
  const controller = controllerWith({
    readThread: async () => {
      const response = createThreadResponse("turn-1");
      if (!active) response.thread.turns[0]!.status = "completed";
      return response;
    },
    screenshot: async () => { injections++; throw new Error("provider rejected injection"); },
  });
  assert.deepEqual(await controller.deliverScreenshot("thread-1", "image"), { kind: "turnEnded" });
  assert.equal(injections, 0);
  active = true;
  await assert.rejects(controller.deliverScreenshot("thread-1", "image"), /provider rejected injection/);
  assert.equal(injections, 1);
});
