/*
 * No production exports. Tests protect direct live text recording, maintenance executions owning no user turn, one terminal canonical settlement, usage hydration at every ended execution, and turns OpenCode resumed itself.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { OpenCodeEvent } from "@opencode/client";
import { ProjectIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchProviderObservation, WorkbenchTranscriptNotification } from "workbench-shared/workbench/provider/provider-observation";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import OpenCodeEventController from "./OpenCodeEventController";
import type OpenCodeTranscriptAdapter from "./OpenCodeTranscriptAdapter";
import { OPENCODE_COMMENTARY_TOOL_NAME } from "./opencode-workbench-rpc";
import { readTranscriptText } from "workbench-shared/workbench/transcript/thread-transcript-stream";

test("a maintenance execution settles without accepting a user turn or continuing its task", async () => {
  let active = false;
  const owner = new OpenCodeEventController({
    observe: async () => { assert.fail("Maintenance cannot change the task lifecycle"); },
    broadcast: () => { assert.fail("Maintenance cannot announce a user turn"); },
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId }),
      syncNative: async () => ({ threadId, latestTurnId: turnId, maintenance: true, turn: turn() }),
      markExecutionStarted: () => { active = true; },
      markExecutionSettled: () => { active = false; },
    },
    transcript: {
      appendText: () => undefined,
      recordItem: async () => "item" as never,
      recordTurnState: async () => { assert.fail("Maintenance cannot reopen a settled user turn"); },
    },
  });
  for (const type of ["session.inbox.delivered", "session.execution.started", "session.execution.succeeded"]) {
    await owner.accept(event({ type, created: 1, data: { sessionID: "session", inboxID: "compaction" } }));
  }
  assert.equal(active, false);
});

test("reasoning deltas target the visible canonical section before completion", async () => {
  const deltas: Parameters<OpenCodeTranscriptAdapter["appendText"]>[0][] = [];
  const owner = new OpenCodeEventController({
    observe: async () => undefined,
    threads: { ...executionLifecycle, currentTurn: () => ({ threadId, turnId }),
      syncNative: async () => ({ threadId, turn: turn() }) },
    transcript: { recordItem: async () => "item" as never, recordTurnState: async () => undefined,
      appendText: input => { deltas.push(input); } },
  });
  await owner.accept(event({ type: "session.reasoning.started", created: 1,
    data: { sessionID: "session", assistantMessageID: "assistant", ordinal: 0 } }));
  await owner.accept(event({ type: "session.reasoning.delta", created: 2,
    data: { sessionID: "session", assistantMessageID: "assistant", ordinal: 0, delta: "partial thought" } }));
  const canonical = { type: "reasoning" as const, id: "item", summary: [""], content: [] as string[] };
  const update = deltas[0]!;
  const sections = update.field === "reasoningSummary" ? canonical.summary : canonical.content;
  if (sections[update.index ?? 0] !== undefined) sections[update.index ?? 0] += update.text;
  assert.equal(readTranscriptText(canonical, "reasoningSummary", 0), "partial thought");
});

test("previews join exact native calls in either order and cannot survive request replacement or interruption", async () => {
  const previews: Parameters<OpenCodeTranscriptAdapter["previewToolPatch"]>[0][] = [];
  const items: Parameters<OpenCodeTranscriptAdapter["recordItem"]>[0][] = [];
  const owner = new OpenCodeEventController({
    observe: async () => undefined,
    threads: { ...executionLifecycle, currentTurn: () => ({ threadId, turnId }),
      syncNative: async () => ({ threadId, turn: turn() }) },
    transcript: {
      appendText: () => undefined, recordTurnState: async () => undefined,
      recordItem: async input => { items.push(input); return `canonical-${input.source.reference}` as never; },
      previewToolPatch: input => { previews.push(input); },
    },
  });
  const request = { sessionID: "session", requestID: "request-a" };
  const file = { path: "first.ts", kind: { type: "add" as const }, additions: 2 };
  owner.acceptPatchPreview({ ...request, kind: "request" });
  owner.acceptPatchPreview({ ...request, kind: "preview", callID: "a", tool: "patch", files: [file] });
  assert.equal(previews.length, 0);
  await owner.accept(event({ type: "session.tool.input.started", created: 1, data: { sessionID: "session", id: "a", name: "patch" } }));
  assert.equal(previews.at(-1)?.itemId, "canonical-a");
  assert.equal(previews.at(-1)?.files[0]?.path, "first.ts");
  await owner.accept(event({ type: "session.tool.input.started", created: 2, data: { sessionID: "session", id: "b", name: "write" } }));
  owner.acceptPatchPreview({ ...request, kind: "preview", callID: "b", tool: "write", files: [{ ...file, path: "second.ts" }] });
  assert.equal(previews.at(-1)?.itemId, "canonical-b");
  owner.acceptPatchPreview({ ...request, kind: "request", requestID: "request-b" });
  assert.deepEqual(previews.slice(-2).map(preview => preview.files), [[], []]);
  const count = previews.length;
  owner.acceptPatchPreview({ ...request, kind: "preview", callID: "a", tool: "patch", files: [file] });
  assert.equal(previews.length, count);
  owner.acceptPatchPreview({ ...request, requestID: "request-b", kind: "preview", callID: "b", tool: "write", files: [file] });
  await owner.accept(event({ type: "session.execution.interrupted", created: 3, data: { sessionID: "session" } }));
  assert.deepEqual(previews.at(-1)?.files, []);
  owner.dispose();
});

test("native error metadata marks success events failed while retaining complete metadata and pinned turn", async () => {
  const items: Parameters<OpenCodeTranscriptAdapter["recordItem"]>[0][] = [];
  let current = turnId;
  const owner = new OpenCodeEventController({
    observe: async () => undefined,
    threads: { ...executionLifecycle, currentTurn: () => ({ threadId, turnId: current }),
      syncNative: async () => ({ threadId, turn: { ...turn(), id: current } }) },
    transcript: { appendText: () => undefined, recordTurnState: async () => undefined,
      recordItem: async input => { items.push(input); return "canonical" as never; } },
  });
  await owner.accept(event({ type: "session.tool.input.started", created: 1, data: { sessionID: "session", id: "call", name: "execute" } }));
  current = WorkbenchTurnIdSchema.parse("new-turn");
  const metadata = { error: true, toolCalls: [{ tool: "search", status: "error" }] };
  await owner.accept(event({ type: "session.tool.success", created: 3,
    data: { sessionID: "session", id: "call", metadata, content: [{ type: "text", text: "actual failure output" }] } }));
  const final = items.at(-1)!;
  assert.equal(final.turnId, turnId);
  assert.ok(final.item.type === "dynamicToolCall");
  assert.equal(final.item.status, "failed");
  assert.deepEqual(final.item.metadata, metadata);
  assert.equal(final.item.toolCallGroupId, "call");
});

test("commentary tool input records exact commentary on one item and never a tool call", async () => {
  const items: Parameters<OpenCodeTranscriptAdapter["recordItem"]>[0][] = [];
  const owner = new OpenCodeEventController({
    observe: async () => undefined,
    threads: { ...executionLifecycle, currentTurn: () => ({ threadId, turnId }), syncNative: async () => ({ threadId, turn: turn() }) },
    transcript: { appendText: () => undefined, recordTurnState: async () => undefined,
      recordItem: async input => { items.push(input); return "canonical" as never; } },
  });
  const data = { sessionID: "session", id: "message" };
  await owner.accept(event({ type: "session.tool.input.started", created: 1, data: { ...data, name: OPENCODE_COMMENTARY_TOOL_NAME } }));
  await owner.accept(event({ type: "session.tool.input.ended", created: 2, data: { ...data, text: "{\"text\":\"**on it**\"}" } }));
  await owner.accept(event({ type: "session.tool.called", created: 3, data: { ...data, input: { text: "**on it**" } } }));
  await owner.accept(event({ type: "session.tool.success", created: 4,
    data: { ...data, metadata: {}, content: [{ type: "text", text: "Message delivered to user." }] } }));
  assert.ok(items.length > 0);
  for (const recorded of items) {
    assert.equal(recorded.source.reference, items[0]!.source.reference);
    assert.deepEqual(recorded.item.type === "agentMessage" && [recorded.item.text, recorded.item.phase], ["**on it**", "commentary"]);
  }
});

test("write settlement replaces its live preview on the same canonical item for success and failure", async () => {
  for (const outcome of ["session.tool.success", "session.tool.failed"] as const) {
    const items: Parameters<OpenCodeTranscriptAdapter["recordItem"]>[0][] = [];
    const previews: Parameters<OpenCodeTranscriptAdapter["previewToolPatch"]>[0][] = [];
    const owner = new OpenCodeEventController({
      observe: async () => undefined,
      threads: { ...executionLifecycle, currentTurn: () => ({ threadId, turnId }),
        syncNative: async () => ({ threadId, turn: turn() }) },
      transcript: { appendText: () => undefined, recordTurnState: async () => undefined,
        recordItem: async input => { items.push(input); return "canonical-write" as never; },
        previewToolPatch: input => { previews.push(input); } },
    });
    const request = { sessionID: "session", requestID: "request" };
    owner.acceptPatchPreview({ ...request, kind: "request" });
    await owner.accept(event({ type: "session.tool.input.started", created: 1,
      data: { sessionID: "session", id: "write", name: "write" } }));
    owner.acceptPatchPreview({ ...request, kind: "preview", callID: "write", tool: "write",
      files: [{ path: "new.ts", kind: { type: "add" }, additions: 5 }] });
    const metadata = { files: [{ file: "new.ts", status: "added", patch: outcome === "session.tool.success" ? "+actual" : "" }] };
    await owner.accept(event({ type: outcome, created: 2,
      data: { sessionID: "session", id: "write", metadata, content: [],
        ...(outcome === "session.tool.failed" ? { executed: true, error: { type: "tool", message: "denied" } } : {}) } }));
    assert.equal(previews[0]?.itemId, "canonical-write");
    const final = items.at(-1)!;
    assert.deepEqual(final.source, items[0]?.source);
    assert.ok(final.item.type === "dynamicToolCall");
    assert.deepEqual(final.item.metadata, metadata);
    assert.equal(final.item.patchPreview, undefined);
    assert.equal(final.item.status, outcome === "session.tool.success" ? "completed" : "failed");
    const count = previews.length;
    owner.acceptPatchPreview({ ...request, kind: "preview", callID: "write", tool: "write",
      files: [{ path: "stale.ts", kind: { type: "add" }, additions: 99 }] });
    assert.equal(previews.length, count);
    owner.dispose();
  }
});

const executionLifecycle = {
  acceptExecutionEvent: () => true,
  markExecutionSettled: (_sessionID: string) => undefined,
  markExecutionStarted: (_sessionID: string) => undefined,
  recordUsage: async () => null,
  refreshUsage: (_threadId: string) => undefined,
};

test("invalidates cached model catalogues on provider catalogue events", async () => {
  let invalidations = 0;
  const notifications: string[] = [];
  const controller = new OpenCodeEventController({
    broadcast: notification => { notifications.push(notification.method); },
    invalidateModelCatalogs: () => { invalidations++; },
    observe: async () => undefined,
    threads: {
      ...executionLifecycle,
      currentTurn: () => null,
      syncNative: async () => { throw new Error("session sync must not run"); },
    },
    transcript: {
      appendText: () => undefined,
      recordItem: async () => "item" as never,
      recordTurnState: async () => undefined,
    },
  });
  await controller.accept({ type: "model.updated" } as never);
  await controller.accept({ type: "provider.updated" } as never);
  assert.equal(invalidations, 2);
  assert.deepEqual(notifications, ["models/updated", "models/updated"]);
});

test("live tool events carry the assistant message that issued them as the model response", async () => {
  const items: Parameters<OpenCodeTranscriptAdapter["recordItem"]>[0][] = [];
  const owner = new OpenCodeEventController({
    observe: async () => undefined,
    threads: { ...executionLifecycle, currentTurn: () => ({ threadId, turnId }), syncNative: async () => ({ threadId, turn: turn() }) },
    transcript: { appendText: () => undefined, recordTurnState: async () => undefined,
      recordItem: async input => { items.push(input); return `canonical-${input.source.reference}` as never; } },
  });
  await owner.accept(event({ type: "session.tool.input.started", created: 1,
    data: { sessionID: "session", assistantMessageID: "assistant-1", id: "call", name: "execute" } }));
  await owner.accept(event({ type: "session.tool.success", created: 2,
    data: { sessionID: "session", assistantMessageID: "assistant-1", id: "call", content: [{ type: "text", text: "ok" }], executed: true } }));
  await owner.accept(event({ type: "session.tool.input.started", created: 3,
    data: { sessionID: "session", assistantMessageID: "assistant-2", id: "next", name: "execute" } }));
  assert.deepEqual(items.map(input => [input.source.reference, input.modelResponse]), [
    ["call", "assistant-1"],
    ["call", "assistant-1"],
    ["next", "assistant-2"],
  ]);
});

test("live step events record when each model response was requested, first answered and ended", async () => {
  const responses: Parameters<OpenCodeTranscriptAdapter["recordModelResponse"]>[0][] = [];
  const owner = new OpenCodeEventController({
    observe: async () => undefined,
    threads: { ...executionLifecycle, currentTurn: () => ({ threadId, turnId }), syncNative: async () => ({ threadId, turn: turn() }) },
    transcript: { appendText: () => undefined, recordTurnState: async () => undefined, recordItem: async () => "item" as never,
      recordModelResponse: async input => { responses.push(input); } },
  });
  await owner.accept(event({ type: "session.step.started", created: 11,
    data: { sessionID: "session", assistantMessageID: "a1", agent: "build", model: { id: "m", providerID: "p" }, started: 10 } }));
  await owner.accept(event({ type: "session.step.streamed", created: 20, data: { sessionID: "session", assistantMessageID: "a1" } }));
  await owner.accept(event({ type: "session.step.ended", created: 30,
    data: { sessionID: "session", assistantMessageID: "a1", finish: "stop", tokens: {} } }));
  await owner.accept(event({ type: "session.step.started", created: 40,
    data: { sessionID: "session", assistantMessageID: "a2", agent: "build", model: { id: "m", providerID: "p" }, started: 40 } }));
  await owner.accept(event({ type: "session.step.failed", created: 50,
    data: { sessionID: "session", assistantMessageID: "a2", error: { type: "aborted", message: "Step interrupted" } } }));
  assert.deepEqual(responses.map(({ modelResponse, requestedAt, firstOutputAt, completedAt }) =>
    [modelResponse, requestedAt, firstOutputAt, completedAt]), [
    ["a1", 10, null, null],
    ["a1", null, 20, null],
    ["a1", null, null, 30],
    ["a2", 40, null, null],
    ["a2", null, null, 50],
  ]);
  assert.ok(responses.every(response => response.threadId === threadId && response.turnId === turnId));
});

test("direct wb tool events stay hidden and own no settlement", async () => {
  for (const name of ["wbex_compaction_start", "wbex_git_arc_status", "wb_thread_state"]) {
    await assertDirectWorkbenchToolHidden(name);
  }
});

async function assertDirectWorkbenchToolHidden(name: string) {
  const lifecycle: string[] = [];
  const owner = new OpenCodeEventController({
    observe: async () => undefined,
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId }),
      syncNative: async () => ({ threadId, turn: turn() }),
    },
    transcript: {
      appendText: () => undefined,
      recordTurnState: async () => undefined,
      recordItem: async () => assert.fail(`${name} must not record a dynamic tool item`),
    },
  });
  await owner.accept(event({
    type: "session.tool.input.started",
    created: 1,
    data: { sessionID: "session", id: "compact", name },
  }));
  await owner.accept(event({
    type: "session.tool.input.ended",
    created: 2,
    data: { sessionID: "session", id: "compact", text: "{\"summary\":\"handoff\"}" },
  }));
  await owner.accept(event({
    type: "session.tool.success",
    created: 3,
    data: { sessionID: "session", id: "compact", metadata: {}, content: [] },
  }));
  assert.deepEqual(lifecycle, []);
}

test("persists and publishes live cumulative usage for the active OpenCode turn", async () => {
  const tokenUsage = {
    last: {
      cacheWriteInputTokens: 0, cachedInputTokens: 0, inputTokens: 10,
      outputTokens: 2, reasoningOutputTokens: 1, totalTokens: 13,
    },
    total: {
      cacheWriteInputTokens: 0, cachedInputTokens: 0, inputTokens: 20,
      outputTokens: 4, reasoningOutputTokens: 1, totalTokens: 25,
    },
    modelContextWindow: 200_000,
  };
  const notifications: WorkbenchTranscriptNotification[] = [];
  const controller = new OpenCodeEventController({
    broadcast: notification => { notifications.push(notification); },
    observe: async () => undefined,
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId }),
      syncNative: async () => ({ threadId }),
      recordUsage: async (_sessionID, tokens, observedAt) => {
        assert.deepEqual(tokens, { input: 20, output: 4, reasoning: 1, cache: { read: 0, write: 0 } });
        assert.equal(observedAt, 3);
        return { contextTokens: tokens.input, threadId, turnId, tokenUsage };
      },
    },
    transcript: {
      appendText: () => undefined,
      recordItem: async () => "item" as never,
      recordTurnState: async () => undefined,
    },
  });
  await controller.accept(event({
    id: "usage", created: 3, type: "session.usage.updated",
    data: {
      sessionID: "session", cost: 0,
      tokens: { input: 20, output: 4, reasoning: 1, cache: { read: 0, write: 0 } },
    },
  }));
  assert.deepEqual(notifications, [{
    method: "thread/tokenUsage/updated",
    params: { threadId, turnId, tokenUsage },
  }]);
});

const threadId = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000001");
const turnId = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000002");
const durable = { aggregateID: "session", seq: 1, version: 1 as const };

function event(value: object) {
  return { durable, ...value } as OpenCodeEvent;
}

function turn(status: Turn["status"] = "inProgress", id: string = turnId): Turn {
  return {
    completedAt: status === "inProgress" ? null : 2,
    durationMs: null,
    error: null,
    id,
    items: [],
    itemsView: "notLoaded",
    startedAt: 1,
    status,
  };
}


test("terminal notification waits for canonical settlement when native history still reports an active turn", async () => {
  const calls: string[] = [];
  const controller = new OpenCodeEventController({
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId }),
      syncNative: async () => ({ threadId, latestTurnId: turnId, turn: turn("inProgress") }),
    },
    transcript: {
      appendText: () => undefined,
      recordItem: async () => "item" as never,
      recordTurnState: async input => { calls.push(`record:${input.state}`); },
    },
    observe: async () => { calls.push("observe"); },
    broadcast: notification => { calls.push(notification.method); },
  });
  await controller.accept(event({
    id: "end", created: 3, type: "session.execution.succeeded", durable,
    data: { sessionID: "session" },
  }));
  assert.deepEqual(calls, [
    "record:completed", "observe", "turn/completed", "thread/status/changed",
  ]);
});

test("connection reconciliation restores active work and settles missed terminal work from native evidence", async () => {
  const calls: string[] = [];
  const projects: string[] = [];
  const projectId = ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003");
  let active = true;
  const controller = new OpenCodeEventController({
    threads: {
      ...executionLifecycle,
      reconcileActivity: async () => [{
        sessionID: "session", threadId, projectId, turn: turn("inProgress"),
        active, outcome: active ? null : "succeeded", idleAt: active ? null : 4, maintenance: false,
      }],
      markExecutionStarted: () => { calls.push("started"); },
      markExecutionSettled: () => { calls.push("settled"); },
    } as never,
    transcript: {
      appendText: () => undefined, recordItem: async () => "item" as never,
      recordTurnState: async input => { calls.push(`record:${input.state}`); },
    },
    observe: async facts => {
      calls.push(facts.lifecycle?.event.kind ?? "none");
      projects.push(facts.projectId ?? "");
    },
    broadcast: notification => { calls.push(notification.method); },
  });
  await controller.reconcileConnection(new AbortController().signal, () => false);
  assert.deepEqual(calls, ["models/updated", "started", "acceptedIntent", "thread/status/changed", "turn/started"]);
  assert.deepEqual(projects, [projectId]);
  calls.length = 0;
  projects.length = 0;
  active = false;
  await controller.reconcileConnection(new AbortController().signal, () => false);
  assert.deepEqual(calls, [
    "models/updated", "record:completed", "settled", "turnCompleted", "turn/completed", "thread/status/changed",
  ]);
  assert.deepEqual(projects, [projectId]);
});

test("a turn OpenCode resumed itself is adopted with that fact, at the connection baseline or when its execution starts late", async () => {
  const projectId = ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003");
  const resumed: Array<WorkbenchProviderObservation["resumedAfterRestart"]> = [];
  const started: string[] = [];
  let resumption: "resumed" | "interrupted" | null = "resumed";
  const controller = new OpenCodeEventController({
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId }),
      syncNative: async () => ({ threadId, latestTurnId: turnId, turn: turn("inProgress") }),
      markExecutionStarted: sessionID => { started.push(sessionID); },
      restartResumption: async () => resumption,
      reconcileActivity: async () => [{
        sessionID: "session", threadId, projectId, turn: turn("inProgress"),
        active: true, outcome: null, idleAt: null, maintenance: false, resumedAfterRestart: true,
      }],
    },
    transcript: { appendText: () => undefined, recordItem: async () => "item" as never, recordTurnState: async () => undefined },
    observe: async facts => { if (facts.lifecycle?.event.kind === "acceptedIntent") resumed.push(facts.resumedAfterRestart); },
  });
  await controller.reconcileConnection(new AbortController().signal, () => false);
  const start = (seq: number) => controller.accept(event({
    id: `start-${seq}`, created: seq, type: "session.execution.started", durable: { ...durable, seq }, data: { sessionID: "session" },
  }));
  await start(1);
  resumption = null;
  await start(2);
  resumption = "interrupted";
  await start(3);
  assert.deepEqual(resumed, [{ threadId, turnId }, { threadId, turnId }, undefined]);
  assert.deepEqual(started, ["session", "session", "session"], "an interrupted session left by its thread is never adopted");
});

test("connection reconciliation isolates one session's failure and scopes single-session rebaselines", async t => {
  const warnings: string[] = [];
  t.mock.method(console, "error", (message: string) => { warnings.push(message); });
  const calls: string[] = [];
  const scopes: (string | undefined)[] = [];
  let poisoned = true;
  const projectId = ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003");
  const fact = (sessionID: string) => ({
    sessionID, threadId, projectId, turn: turn("inProgress"), active: false, outcome: "succeeded" as const, idleAt: 4, maintenance: false,
  });
  const controller = new OpenCodeEventController({
    threads: {
      ...executionLifecycle,
      reconcileActivity: async (_signal: AbortSignal, _touched: unknown, sessionID?: string) => {
        scopes.push(sessionID);
        return sessionID ? [fact(sessionID)] : [fact("poisoned"), fact("healthy")];
      },
      markExecutionSettled: (sessionID: string) => { calls.push(`settled:${sessionID}`); },
    } as never,
    transcript: {
      appendText: () => undefined, recordItem: async () => "item" as never, recordTurnState: async () => {
        if (!poisoned) return;
        poisoned = false;
        throw new Error("settlement failed");
      },
    },
    observe: async () => undefined,
    broadcast: notification => { if (notification.method === "models/updated") calls.push("models/updated"); },
  });
  await controller.reconcileConnection(new AbortController().signal, () => false);
  assert.deepEqual(calls, ["models/updated", "settled:healthy"]);
  assert.ok(warnings.some(message => message.includes("session poisoned") && message.includes("settlement failed")));
  calls.length = 0;
  await controller.reconcileConnection(new AbortController().signal, () => false, "healthy");
  assert.deepEqual(calls, ["settled:healthy"]);
  assert.deepEqual(scopes, [undefined, "healthy"]);
});

test("terminal reconciliation uses one snapshot and never settles a newer user turn", async () => {
  let current = turnId;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const settled: string[] = [];
  const controller = new OpenCodeEventController({
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId: current }),
      syncNative: async () => {
        entered.resolve();
        await release.promise;
        return { threadId, latestTurnId: turnId, turn: turn() };
      },
      markExecutionSettled: () => { settled.push("settled"); },
    },
    observe: async () => { settled.push("observed"); },
    transcript: { appendText: () => undefined, recordItem: async () => "item" as never,
      recordTurnState: async () => { settled.push("recorded"); } },
  });
  const completion = controller.accept(event({ type: "session.execution.succeeded",
    id: "end", created: 3, data: { sessionID: "session" } }));
  await entered.promise;
  current = WorkbenchTurnIdSchema.parse("new-turn");
  release.resolve();
  await completion;
  assert.deepEqual(settled, []);
});

test("every ended execution hydrates its thread's usage, even one whose settlement belongs to a newer turn", async () => {
  let current = turnId;
  const hydrated: string[] = [];
  const settled: string[] = [];
  const controller = new OpenCodeEventController({
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId: current }),
      syncNative: async () => {
        current = WorkbenchTurnIdSchema.parse("new-turn");
        return { threadId, latestTurnId: turnId, turn: turn() };
      },
      markExecutionSettled: () => { settled.push("settled"); },
      refreshUsage: id => { hydrated.push(id); },
    },
    observe: async () => { settled.push("observed"); },
    transcript: { appendText: () => undefined, recordItem: async () => "item" as never,
      recordTurnState: async () => { settled.push("recorded"); } },
  });
  await controller.accept(event({ type: "session.execution.interrupted", id: "end", created: 3, data: { sessionID: "session" } }));
  assert.deepEqual(settled, []);
  assert.deepEqual(hydrated, [threadId]);
});

test("streams text directly with canonical reads only at execution boundaries", async () => {
  let syncs = 0;
  const started: string[] = [];
  const settled: string[] = [];
  const recorded: { source: object; lifecycle: string; text: string }[] = [];
  const deltas: string[] = [];
  const lifecycle: string[] = [];
  const turnStates: string[] = [];
  const controller = new OpenCodeEventController({
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId }),
      markExecutionSettled: sessionID => { settled.push(sessionID); },
      markExecutionStarted: sessionID => { started.push(sessionID); },
      syncNative: async () => {
        syncs++;
        return { threadId, turn: turn("completed") };
      },
    },
    transcript: {
      recordTurnState: async input => { turnStates.push(input.state); },
      recordItem: async input => {
        recorded.push({
          source: input.source,
          lifecycle: input.lifecycle,
          text: input.item.type === "agentMessage" ? input.item.text : "",
        });
        return "00000000-0000-4000-8000-000000000003" as never;
      },
      appendText: input => { deltas.push(input.text); },
    },
    observe: async facts => {
      if (facts.turnStarted) lifecycle.push("started");
      if (facts.lifecycle?.event.kind === "turnCompleted") lifecycle.push(facts.lifecycle.event.status);
    },
  });

  await controller.accept(event({
    id: "execution-start", created: 1, type: "session.execution.started", durable,
    data: { sessionID: "session" },
  }));
  assert.equal(syncs, 1);
  await controller.accept(event({
    id: "text-start", created: 2, type: "session.text.started", durable,
    data: { sessionID: "session", assistantMessageID: "assistant", ordinal: 0 },
  }));
  await controller.accept(event({
    id: "delta-1", created: 3, type: "session.text.delta",
    data: { sessionID: "session", assistantMessageID: "assistant", ordinal: 0, delta: "hello " },
  }));
  await controller.accept(event({
    id: "delta-2", created: 4, type: "session.text.delta",
    data: { sessionID: "session", assistantMessageID: "assistant", ordinal: 0, delta: "world" },
  }));
  await controller.accept(event({
    id: "text-end", created: 5, type: "session.text.ended", durable,
    data: { sessionID: "session", assistantMessageID: "assistant", ordinal: 0, text: "hello world" },
  }));
  await controller.accept(event({
    id: "execution-end", created: 6, type: "session.execution.succeeded", durable,
    data: { sessionID: "session" },
  }));

  assert.deepEqual(recorded, [
    {
      source: { reference: "assistant", component: { kind: "text", index: 0 } },
      lifecycle: "streaming",
      text: "",
    },
    {
      source: { reference: "assistant", component: { kind: "text", index: 0 } },
      lifecycle: "completed",
      text: "hello world",
    },
  ]);
  assert.deepEqual(deltas, ["hello ", "world"]);
  assert.deepEqual(lifecycle, ["started", "completed"]);
  assert.deepEqual(turnStates, ["inProgress"],
    "Successful settlement must preserve the canonical history timestamp");
  assert.equal(syncs, 2);
  assert.deepEqual(started, ["session"]);
  assert.deepEqual(settled, ["session"]);
});

test("keeps reused tool ids isolated by native session", async () => {
  const recorded: Array<{ content: unknown; source: object; tool: string }> = [];
  const controller = new OpenCodeEventController({
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId }),
      syncNative: async () => ({ threadId, turn: null }),
    },
    transcript: {
      recordTurnState: async () => undefined,
      recordItem: async input => {
        if (input.item.type === "dynamicToolCall") {
          recorded.push({
            content: input.item.contentItems,
            source: input.source,
            tool: input.item.tool,
          });
        }
        return "00000000-0000-4000-8000-000000000003" as never;
      },
      appendText: () => undefined,
    },
    observe: async () => undefined,
  });

  await controller.accept(event({
    id: "tool-a-start", created: 1, type: "session.tool.input.started", durable,
    data: { sessionID: "session-a", id: "tool-1", name: "read" },
  }));
  await controller.accept(event({
    id: "tool-b-start", created: 2, type: "session.tool.input.started", durable,
    data: { sessionID: "session-b", id: "tool-1", name: "write" },
  }));
  await controller.accept(event({
    id: "tool-a-end", created: 3, type: "session.tool.success", durable,
    data: { sessionID: "session-a", id: "tool-1", output: "", content: [] },
  }));

  assert.deepEqual(recorded.at(-1), {
    content: null,
    source: { reference: "tool-1", component: { kind: "item", index: 0 } },
    tool: "read",
  });

  await controller.accept(event({
    id: "tool-b-end", created: 4, type: "session.tool.failed", durable,
    data: {
      sessionID: "session-b", id: "tool-1", executed: true,
      error: { type: "tool", message: "permission denied" },
    },
  }));
  assert.deepEqual(recorded.at(-1), {
    content: [{ type: "inputText", text: "permission denied" }],
    source: { reference: "tool-1", component: { kind: "item", index: 0 } },
    tool: "write",
  });
});

test("materialises an admitted steer only when OpenCode delivers its inbox item", async () => {
  let syncs = 0;
  const controller = new OpenCodeEventController({
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId }),
      syncNative: async () => {
        syncs++;
        return { threadId, turn: turn() };
      },
    },
    transcript: {
      recordTurnState: async () => undefined,
      recordItem: async () => "00000000-0000-4000-8000-000000000003" as never,
      appendText: () => undefined,
    },
    observe: async () => undefined,
  });

  await controller.accept(event({
    id: "tool-end", created: 1, type: "session.tool.success", durable,
    data: { sessionID: "session", id: "tool-1", output: "", content: [] },
  }));
  assert.equal(syncs, 0);

  await controller.accept(event({
    id: "steer-delivered", created: 2, type: "session.inbox.delivered", durable,
    data: { sessionID: "session", inboxID: "inbox-1" },
  }));
  assert.equal(syncs, 1);
});

test("does not complete a WB turn while its next OpenCode steer is pending", async () => {
  const lifecycle: string[] = [];
  const notifications: WorkbenchTranscriptNotification[] = [];
  const controller = new OpenCodeEventController({
    broadcast: notification => { notifications.push(notification); },
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId }),
      syncNative: async () => ({ threadId, hasPendingSteers: true, turn: turn() }),
    },
    transcript: {
      recordTurnState: async () => undefined,
      recordItem: async () => "00000000-0000-4000-8000-000000000003" as never,
      appendText: () => undefined,
    },
    observe: async facts => {
      if (facts.lifecycle?.event.kind === "turnCompleted") lifecycle.push(facts.lifecycle.event.status);
    },
  });

  await controller.accept(event({
    id: "execution-end", created: 3, type: "session.execution.succeeded", durable,
    data: { sessionID: "session" },
  }));
  assert.deepEqual(lifecycle, []);
  assert.deepEqual(notifications, [], "A pending steer keeps the app's turn active.");
});

test("broadcasts one settled turn and idle status when an execution ends", async () => {
  const notifications: WorkbenchTranscriptNotification[] = [];
  const controller = new OpenCodeEventController({
    broadcast: notification => { notifications.push(notification); },
    observe: async () => undefined,
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId }),
      syncNative: async () => ({ threadId, latestTurnId: turnId, turn: turn("completed") }),
    },
    transcript: { appendText: () => undefined, recordItem: async () => "item" as never,
      recordTurnState: async () => undefined },
  });

  await controller.accept(event({
    id: "execution-end", created: 3, type: "session.execution.succeeded", durable,
    data: { sessionID: "session" },
  }));

  assert.deepEqual(notifications, [
    { method: "turn/completed", params: { threadId, turn: turn("completed") } },
    { method: "thread/status/changed", params: { threadId, status: { type: "idle" } } },
  ]);
});

test("broadcasts an inbox-delivered turn as the app's active turn", async () => {
  const notifications: WorkbenchTranscriptNotification[] = [];
  const controller = new OpenCodeEventController({
    broadcast: notification => { notifications.push(notification); },
    observe: async () => undefined,
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId }),
      syncNative: async () => ({ threadId, turn: turn() }),
    },
    transcript: { appendText: () => undefined, recordItem: async () => "item" as never,
      recordTurnState: async () => undefined },
  });

  await controller.accept(event({
    id: "steer-delivered", created: 2, type: "session.inbox.delivered", durable,
    data: { sessionID: "session", inboxID: "inbox-1" },
  }));

  assert.deepEqual(notifications, [
    { method: "thread/status/changed", params: { threadId, status: { type: "active", activeFlags: [] } } },
    { method: "turn/started", params: { threadId, turn: turn() } },
  ]);
});

test("a delivered synthetic hint is not user intent, so it keeps the agent's task status", async () => {
  const lifecycle: string[] = [];
  const controller = new OpenCodeEventController({
    broadcast: () => undefined,
    observe: async facts => { if (facts.lifecycle) lifecycle.push(facts.lifecycle.event.kind); },
    threads: { ...executionLifecycle, currentTurn: () => ({ threadId, turnId }),
      syncNative: async () => ({ threadId, turn: turn() }) },
    transcript: { appendText: () => undefined, recordItem: async () => "item" as never,
      recordTurnState: async () => undefined },
  });
  const enqueued = (inboxID: string, type: "user" | "synthetic") => event({
    type: "session.inbox.enqueued", created: 1,
    data: { sessionID: "session", inboxID, item: { type, payload: { text: "x" }, delivery: "steer" } },
  });
  const delivered = (inboxID: string) => event({ type: "session.inbox.delivered", created: 2, data: { sessionID: "session", inboxID } });

  await controller.accept(enqueued("hint", "synthetic"));
  await controller.accept(delivered("hint"));
  assert.deepEqual(lifecycle, []);
  await controller.accept(enqueued("steer", "user"));
  await controller.accept(delivered("steer"));
  assert.deepEqual(lifecycle, ["acceptedIntent"], "a user steer is still new intent");
});

test("maps OpenCode cancellation failure to interrupted after a WB stop", async () => {
  const lifecycle: string[] = [];
  const states: string[] = [];
  const notifications: WorkbenchTranscriptNotification[] = [];
  const controller = new OpenCodeEventController({
    broadcast: notification => { notifications.push(notification); },
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId }),
      consumeRequestedInterrupt: () => true,
      syncNative: async () => ({ threadId, hasPendingSteers: false, turn: turn() }),
    },
    transcript: {
      recordTurnState: async input => { states.push(input.state); },
      recordItem: async () => "00000000-0000-4000-8000-000000000003" as never,
      appendText: () => undefined,
    },
    observe: async facts => {
      if (facts.lifecycle?.event.kind === "turnCompleted") lifecycle.push(facts.lifecycle.event.status);
    },
  });

  await controller.accept(event({
    id: "execution-failed", created: 3, type: "session.execution.failed", durable,
    data: { sessionID: "session", error: { name: "Cancelled", message: "cancelled" } },
  }));
  assert.deepEqual(states, ["interrupted"]);
  assert.deepEqual(lifecycle, ["interrupted"]);
  assert.deepEqual(notifications, [
    { method: "turn/completed", params: { threadId, turn: { ...turn(), status: "interrupted" } } },
    { method: "thread/status/changed", params: { threadId, status: { type: "idle" } } },
  ]);
});

test("settles an OpenCode execution failure with the provider error message", async () => {
  const completions: unknown[] = [];
  const controller = new OpenCodeEventController({
    threads: {
      ...executionLifecycle,
      currentTurn: () => ({ threadId, turnId }),
      consumeRequestedInterrupt: () => false,
      syncNative: async () => ({ threadId, hasPendingSteers: false, turn: turn() }),
    },
    transcript: {
      recordTurnState: async () => undefined,
      recordItem: async () => "00000000-0000-4000-8000-000000000003" as never,
      appendText: () => undefined,
    },
    observe: async facts => {
      if (facts.lifecycle?.event.kind === "turnCompleted") completions.push(facts.lifecycle.event);
    },
  });

  await controller.accept(event({
    id: "execution-failed", created: 3, type: "session.execution.failed", durable,
    data: { sessionID: "session", error: { type: "AI.Error", message: "This API key has expired." } },
  }));
  assert.deepEqual(completions, [
    { kind: "turnCompleted", turnId: turn().id, status: "failed", error: "This API key has expired." },
  ]);
});

test("a lost connection, timeout or server-side failure is transient; a refused request is not", async () => {
  for (const [error, transient] of [
    [{ type: "provider.transport", message: "fetch failed" }, true],
    [{ type: "provider.timeout", message: "timed out" }, true],
    [{ type: "AI.Error", message: "Bad gateway", status: 502 }, true],
    [{ type: "provider.auth", message: "fetch failed" }, false],
    [{ type: "provider.invalid-request", message: "fetch failed", status: 400 }, false],
  ] as const) {
    const completions: unknown[] = [];
    const controller = new OpenCodeEventController({
      threads: {
        ...executionLifecycle,
        currentTurn: () => ({ threadId, turnId }),
        consumeRequestedInterrupt: () => false,
        syncNative: async () => ({ threadId, hasPendingSteers: false, turn: turn() }),
      },
      transcript: {
        recordTurnState: async () => undefined,
        recordItem: async () => "00000000-0000-4000-8000-000000000003" as never,
        appendText: () => undefined,
      },
      observe: async facts => {
        if (facts.lifecycle?.event.kind === "turnCompleted") completions.push(facts.lifecycle.event);
      },
    });
    await controller.accept(event({
      id: "execution-failed", created: 3, type: "session.execution.failed", durable, data: { sessionID: "session", error },
    }));
    assert.deepEqual(completions, [{
      kind: "turnCompleted", turnId: turn().id, status: "failed", error: error.message, ...(transient ? { transient: true } : {}),
    }], error.type);
  }
});

test("a 429 execution failure reports a usage limit, resuming after any retry delay it names", async () => {
  for (const [retry, resumeAt] of [[{ retryAfterMs: 60_000 }, 60_003], [{}, null]] as const) {
    const completions: unknown[] = [];
    const controller = new OpenCodeEventController({
      threads: {
        ...executionLifecycle,
        currentTurn: () => ({ threadId, turnId }),
        consumeRequestedInterrupt: () => false,
        syncNative: async () => ({ threadId, hasPendingSteers: false, turn: turn() }),
      },
      transcript: {
        recordTurnState: async () => undefined,
        recordItem: async () => "00000000-0000-4000-8000-000000000003" as never,
        appendText: () => undefined,
      },
      observe: async facts => {
        if (facts.lifecycle?.event.kind === "turnCompleted") completions.push(facts.lifecycle.event);
      },
    });
    await controller.accept(event({
      id: "execution-failed", created: 3, type: "session.execution.failed", durable,
      data: { sessionID: "session", error: { type: "AI.Error", message: "Too many requests.", status: 429, ...retry } },
    }));
    assert.deepEqual(completions, [
      { kind: "turnCompleted", turnId: turn().id, status: "failed", error: "Too many requests.", usageLimit: { resumeAt } },
    ]);
  }
});
