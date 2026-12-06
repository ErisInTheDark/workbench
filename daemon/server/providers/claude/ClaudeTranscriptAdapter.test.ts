/* No production exports. Tests protect Claude streamed text admission (live deltas once, one durable body, no echo), exact live commentary-tool messages, native file-tool evidence, session-log turn recovery. */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { NativeThreadIdSchema, NativeTurnIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { projectWorkbenchTranscript } from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import { installWorkbenchDatabaseSchema } from "../../database/workbench-database-schema";
import WorkbenchTranscriptRepository from "../../database/transcript/WorkbenchTranscriptRepository";
import WorkbenchTranscriptIdentityRepository from "../../database/transcript/WorkbenchTranscriptIdentityRepository";
import { isAgentScreenshotSteerUserMessage } from "workbench-shared/workbench/thread/thread-steer-markers";
import ClaudeTranscriptAdapter from "./ClaudeTranscriptAdapter";
import { CLAUDE_COMMENTARY_TOOL_NAME } from "./claude-commentary-tool";
import WorkbenchThreadTimelineRepository from "../../database/history/WorkbenchThreadTimelineRepository";
import { analyseThreadTimeline } from "../../transcript/thread-timeline";

const threadId = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000001");
const turnId = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000002");

type Recorded = { kind: string; publicItemId?: string; lifecycle?: string; modelResponse?: string; item?: {
  type: string; text?: string; content?: string[]; status?: string; metadata?: unknown; phase?: string | null;
}; completedAt?: number | null; usage?: Record<string, number> | null };

function fixture(assets?: object) {
  const records: Recorded[] = [];
  const live: { itemId: string; text: string; append: boolean }[] = [];
  const adapter = new ClaudeTranscriptAdapter({
    threads: {
      observe: async () => ({ threadId }),
      observeTurn: async () => ({ turnId, turnIndex: 0 }),
    },
    items: {
      admit: async (requests: { sources: { reference: string }[] }[]) =>
        requests.map(request => ({ itemId: `item:${request.sources[0]!.reference}` })),
    },
    transcript: {
      record: async (observations: Recorded[]) => {
        records.push(...observations);
        return { changedThreadIds: [] };
      },
      acceptLiveUpdate: (update: { itemId: string; text: string; append: boolean }) => { live.push(update); },
      readContextUsage: async () => null,
    },
    ...(assets ? { assets } : {}),
  } as never);
  const items = () => records.filter(record => record.kind === "item"
    && record.item?.type !== "userMessage");
  return { adapter, items, live, records };
}

test("a delivered screenshot records as the marked image steer with its bytes stored as an asset", async () => {
  const writes: { threadId: string; mimeType: string }[] = [];
  const { adapter, records } = fixture({
    writeTranscriptAsset: async (input: { threadId: string; mimeType: string }) => {
      writes.push({ threadId: input.threadId, mimeType: input.mimeType });
      return { assetUrl: `/api/transcript-assets/${threadId}/${"a".repeat(64)}.png`, byteLength: 3, digest: "a".repeat(64), mimeType: "image/png" };
    },
  });
  await adapter.recordScreenshotSteer(threadId, turnId, "data:image/png;base64,AAAA");
  const item = records.find(record => record.kind === "item")?.item as unknown as Parameters<typeof isAgentScreenshotSteerUserMessage>[0];
  assert.ok(item && isAgentScreenshotSteerUserMessage(item));
  assert.deepEqual(writes, [{ threadId, mimeType: "image/png" }]);
  assert.equal(JSON.stringify(item).includes("base64"), false, "screenshot bytes belong in asset storage, not the transcript row");
});

const stream = (event: object) => ({ type: "stream_event", parent_tool_use_id: null, event }) as never;
const assistant = (content: object[], id = "msg_1") => ({
  type: "assistant", parent_tool_use_id: null, uuid: `uuid-${id}`,
  message: { id, content, usage: { input_tokens: 1, output_tokens: 1 } },
}) as never;

test("calls from one model response share its id and the next response's calls differ", async () => {
  const { adapter, items } = fixture();
  await workbenchCallStream(adapter, "start");
  await adapter.recordAssistant(threadId, turnId, assistant([
    { type: "tool_use", id: "first", name: "Bash", input: { command: "pwd" } },
  ]));
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "message_start", message: { id: "msg_2" } }));
  await adapter.recordAssistant(threadId, turnId, assistant([
    { type: "tool_use", id: "second", name: "Bash", input: { command: "ls" } },
  ], "msg_2"));
  const key = (reference: string) => items()
    .filter(record => record.publicItemId === reference && record.lifecycle !== "completed")
    .at(-1)?.modelResponse;
  assert.equal(key("item:tool:start"), "msg_1", "a reserved wb call keeps the response that wrote it");
  assert.equal(key("item:tool:first"), "msg_1");
  assert.equal(key("item:tool:second"), "msg_2");
});

test("a call whose request landed before its stream reservation still learns its response", async () => {
  const { adapter, items } = fixture();
  const call = await adapter.startToolTranscript({
    threadId, turnId, tool: "git_plan_start", arguments: { inherit: true }, toolUseId: "start",
  });
  await workbenchCallStream(adapter, "start");
  await adapter.finishToolTranscript(call, { content: [{ type: "text", text: "ok" }] });
  const records = items().filter(record => record.publicItemId === "item:tool:start");
  assert.equal(records.at(-1)?.modelResponse, "msg_1", "the call learns the response its own block proves");
  assert.equal(records.at(-1)?.item?.status, "completed");
});

test("streamed text shows each delta once and settles into one durable body without an echo", async () => {
  const { adapter, items, live } = fixture();
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "message_start", message: { id: "msg_1" } }));
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }));
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }));
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "content_block_stop", index: 0 }));
  await adapter.recordAssistant(threadId, turnId, assistant([{ type: "text", text: "Hello" }]));
  assert.deepEqual(live.map(update => [update.text, update.append]), [["Hel", true], ["lo", true]]);
  const bodies = items();
  assert.deepEqual(bodies.map(record => record.lifecycle), ["streaming", "completed"]);
  assert.equal(new Set(bodies.map(record => record.publicItemId)).size, 1, "the streamed item settles in place");
  assert.equal(bodies.at(-1)?.item?.text, "Hello");
});

test("each response times from the last harness boundary to its first block, tool time excluded, unstreamed output unknown", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const { adapter, records } = fixture();
  await adapter.startTurn({ threadId, sessionId: "session", cwd: "C:/repo", clientMessageId: turnId, content: [] });
  t.mock.timers.tick(1_000);
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "message_start", message: { id: "msg_1" } }));
  t.mock.timers.tick(2_000);
  await adapter.recordStreamEvent(threadId, turnId, stream({
    type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "native", name: "Bash", input: {} },
  }));
  t.mock.timers.tick(500);
  await adapter.recordAssistant(threadId, turnId, assistant([{ type: "tool_use", id: "native", name: "Bash", input: { command: "pwd" } }]));
  t.mock.timers.tick(500);
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "message_stop" }));
  t.mock.timers.tick(6_000);
  await adapter.recordNativeToolResults(threadId, toolResult("native", false));
  t.mock.timers.tick(1_000);
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "message_start", message: { id: "msg_2" } }));
  t.mock.timers.tick(2_000);
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
  t.mock.timers.tick(1_000);
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "message_stop" }));
  t.mock.timers.tick(6_000);
  await adapter.recordAssistant(threadId, turnId, assistant([{ type: "text", text: "whole" }], "msg_3"));
  assert.deepEqual(records.filter(record => record.kind === "modelResponse" && record.completedAt !== null).map(record => {
    const { modelResponse, requestedAt, firstOutputAt, completedAt } = record as unknown as Record<string, unknown>;
    return [modelResponse, requestedAt, firstOutputAt, completedAt];
  }), [
    ["msg_1", 0, 3_000, 4_000],
    ["msg_2", 10_000, 13_000, 14_000],
    ["msg_3", 14_000, null, 20_000],
  ]);
});

test("each response reports its whole prompt as input, and its final delta's output count", async () => {
  const { adapter, records } = fixture();
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "message_start", message: { id: "msg_1" } }));
  await adapter.recordAssistant(threadId, turnId, {
    type: "assistant", parent_tool_use_id: null, uuid: "uuid-usage",
    message: {
      id: "msg_1", content: [{ type: "text", text: "hi" }],
      usage: { input_tokens: 3, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 2_000, output_tokens: 1 },
    },
  } as never);
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "message_delta", usage: { output_tokens: 750 } }));
  const usage = records.flatMap(record => record.kind === "modelResponse" && record.usage ? [record.usage] : []);
  assert.deepEqual(usage, [
    { inputTokens: 42_003, cachedInputTokens: 40_000, cacheWriteInputTokens: 2_000, outputTokens: 1 },
    { outputTokens: 750 },
  ]);
});

test("an unstreamed reply records its text without a live append", async () => {
  const { adapter, items, live } = fixture();
  await adapter.recordAssistant(threadId, turnId, assistant([{ type: "text", text: "Whole" }]));
  assert.deepEqual(live, []);
  assert.deepEqual(items().map(record => [record.lifecycle, record.item?.text]), [["completed", "Whole"]]);
});

const toolResult = (id: string, isError: boolean, toolUseResult?: object) => ({
  type: "user", parent_tool_use_id: null,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: isError ? "denied" : "ok", is_error: isError }] },
  ...(toolUseResult ? { tool_use_result: toolUseResult } : {}),
}) as never;

test("native and Workbench-hosted tools stay streaming until their results settle them", async () => {
  const { adapter, items } = fixture();
  await adapter.recordAssistant(threadId, turnId, assistant([{
    type: "tool_use", id: "native", name: "Bash", input: { command: "pwd" },
  }]));
  const workbench = await adapter.startToolTranscript({
    threadId, turnId, tool: "shell", arguments: { command: "pwd" },
  });

  assert.deepEqual(items().map(record => [record.item?.type, record.lifecycle]), [
    ["dynamicToolCall", "streaming"],
    ["mcpToolCall", "streaming"],
  ]);

  await adapter.recordNativeToolResults(threadId, toolResult("native", false));
  await adapter.finishToolTranscript(workbench, { content: [{ type: "text", text: "ok" }] });
  assert.deepEqual(items().slice(-2).map(record => [record.item?.type, record.lifecycle]), [
    ["dynamicToolCall", "completed"],
    ["mcpToolCall", "completed"],
  ]);
});

const commentaryStart = (id: string) => stream({
  type: "content_block_start", index: 1, content_block: { type: "tool_use", id, name: CLAUDE_COMMENTARY_TOOL_NAME, input: {} },
});
const inputDelta = (partial: string) => stream({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: partial } });

test("commentary tool input streams live as decoded text and settles in place to the exact authored message", async () => {
  const { adapter, items, live } = fixture();
  const exact = "<set-state mode=\"Inspect\" />\nhi \u03bb";
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "message_start", message: { id: "msg_1" } }));
  await adapter.recordStreamEvent(threadId, turnId, commentaryStart("say"));
  for (const partial of ["{\"te", "xt\": \"<set-state mode=\\", "\"Inspect\\\" />\\", "nhi \\u03", "bb\"}"]) {
    await adapter.recordStreamEvent(threadId, turnId, inputDelta(partial));
  }
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "content_block_stop", index: 1 }));
  await adapter.recordAssistant(threadId, turnId, assistant([{ type: "tool_use", id: "say", name: CLAUDE_COMMENTARY_TOOL_NAME, input: { text: exact } }]));
  await adapter.recordNativeToolResults(threadId, toolResult("say", false));
  assert.equal(live.map(update => update.text).join(""), exact);
  const bodies = items();
  assert.equal(new Set(bodies.map(record => record.publicItemId)).size, 1, "one message item, no tool item");
  assert.deepEqual([bodies.at(-1)?.item?.type, bodies.at(-1)?.item?.phase, bodies.at(-1)?.item?.text], ["agentMessage", "commentary", exact]);
});

const workbenchCallStream = async (adapter: ClaudeTranscriptAdapter, id: string) => {
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "message_start", message: { id: "msg_1" } }));
  await adapter.recordStreamEvent(threadId, turnId, stream({
    type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "mcp__wb__git_plan_start", input: {} },
  }));
  await adapter.recordStreamEvent(threadId, turnId, stream({
    type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"inherit\":true}" },
  }));
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "content_block_stop", index: 0 }));
};
const callOrder = (items: () => Recorded[]) => [...new Set(items().map(record => record.publicItemId))];

test("a Workbench call keeps its authored place above commentary that starts streaming before its request lands", async () => {
  const { adapter, items } = fixture();
  await workbenchCallStream(adapter, "start");
  await adapter.recordStreamEvent(threadId, turnId, commentaryStart("say"));
  const call = await adapter.startToolTranscript({ threadId, turnId, tool: "git_plan_start", arguments: { inherit: true }, toolUseId: "start" });
  await adapter.finishToolTranscript(call, { content: [{ type: "text", text: "ok" }] });
  assert.deepEqual(callOrder(items), ["item:tool:start", "item:tool:say"]);
  const last = items().filter(record => record.publicItemId === "item:tool:start").at(-1);
  assert.deepEqual([last?.item?.status, last?.lifecycle], ["completed", "completed"]);
});

test("a request that lands before the stream reserves its call is never overwritten by that late reservation", async () => {
  const { adapter, items } = fixture();
  const call = await adapter.startToolTranscript({ threadId, turnId, tool: "git_plan_start", arguments: { inherit: true }, toolUseId: "start" });
  await adapter.finishToolTranscript(call, { content: [{ type: "text", text: "ok" }] });
  await workbenchCallStream(adapter, "start");
  await adapter.recordAssistant(threadId, turnId, assistant([{ type: "tool_use", id: "start", name: "mcp__wb__git_plan_start", input: { inherit: true } }]));
  assert.equal(items().at(-1)?.item?.status, "completed");
});

test("a Workbench call that never reached its tool settles from its result, and one with no result fails with the turn", async () => {
  const previous = fixture();
  await previous.adapter.startTurn({ threadId, sessionId: "session", cwd: "C:/repo", clientMessageId: turnId, content: [] });
  await previous.adapter.recordAssistant(threadId, turnId, assistant([
    { type: "tool_use", id: "invalid", name: "mcp__wb__git_arc_start", input: { ref: 1 } },
    { type: "tool_use", id: "lost", name: "mcp__wb__git_arc_status", input: {} },
  ]));
  await previous.adapter.recordNativeToolResults(threadId, toolResult("invalid", true));
  const status = (items: () => Recorded[], id: string) => items().filter(record => record.publicItemId === `item:tool:${id}`).at(-1)?.item?.status;
  assert.equal(status(previous.items, "invalid"), "failed");
  assert.equal(status(previous.items, "lost"), "inProgress");
  // The reservation outlives a bridge reload, so the next generation still settles it.
  const next = fixture();
  next.adapter.restoreTurn(previous.adapter.captureTurn(turnId)!);
  await next.adapter.settleTurn(turnId, "completed");
  assert.equal(status(next.items, "lost"), "failed");
});

test("commentary cut off across a bridge reload settles with the text that streamed", async () => {
  const previous = fixture();
  await previous.adapter.startTurn({ threadId, sessionId: "session", cwd: "C:/repo", clientMessageId: turnId, content: [] });
  await previous.adapter.recordStreamEvent(threadId, turnId, stream({ type: "message_start", message: { id: "msg_1" } }));
  await previous.adapter.recordStreamEvent(threadId, turnId, commentaryStart("say"));
  await previous.adapter.recordStreamEvent(threadId, turnId, inputDelta("{\"text\": \"par"));
  const state = previous.adapter.captureTurn(turnId);
  assert.ok(state);
  const next = fixture();
  next.adapter.restoreTurn(state);
  await next.adapter.recordStreamEvent(threadId, turnId, inputDelta("tial\\"));
  await next.adapter.settleTurn(turnId, "interrupted");
  assert.deepEqual(next.live.map(update => update.text), ["tial"]);
  assert.deepEqual(next.items().map(record => [record.lifecycle, record.item?.text]), [["completed", "partial"]]);
});

const fileTool = (id: string, tool: string, filePath: string) => assistant([{ type: "tool_use", id, name: tool, input: { file_path: filePath } }]);

test("native Edit and Write record the effective diff Claude applied, not the call's arguments", async () => {
  const { adapter, items } = fixture();
  await adapter.recordAssistant(threadId, turnId, fileTool("edit", "Edit", "C:/repo/a.ts"));
  await adapter.recordNativeToolResults(threadId, toolResult("edit", false, {
    filePath: "C:/repo/a.ts", oldString: "b", newString: "B", originalFile: "a\nb\nc\n", replaceAll: false, userModified: false,
    structuredPatch: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [" a", "-b", "+B", " c"] }],
  }));
  await adapter.recordAssistant(threadId, turnId, fileTool("write", "Write", "C:/repo/new.ts"));
  await adapter.recordNativeToolResults(threadId, toolResult("write", false, {
    type: "create", filePath: "C:/repo/new.ts", content: "one\ntwo\n", structuredPatch: [], originalFile: null,
  }));
  await adapter.recordAssistant(threadId, turnId, fileTool("stray", "Edit", "C:/repo/target.ts"));
  await adapter.recordNativeToolResults(threadId, toolResult("stray", false, {
    filePath: "C:/repo/other.ts", structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-x", "+y"] }],
  }));
  const settled = items().filter(record => record.item?.status === "completed").map(record => record.item?.metadata);
  assert.deepEqual(settled, [
    { fileChange: { kind: "update", diff: "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c" } },
    { fileChange: { kind: "add", diff: "one\ntwo\n" } },
    undefined,
  ], "a result for a different path is never attributed to the call");
});

test("a claim denial marks only the denied call's failed result as unclaimed", async () => {
  const { adapter, items } = fixture();
  adapter.recordNativeToolDenial(turnId, "denied");
  await adapter.recordAssistant(threadId, turnId, fileTool("denied", "Write", "C:/repo/a.ts"));
  await adapter.recordAssistant(threadId, turnId, fileTool("broken", "Edit", "C:/repo/b.ts"));
  await adapter.recordNativeToolResults(threadId, toolResult("denied", true));
  await adapter.recordNativeToolResults(threadId, toolResult("broken", true));
  assert.deepEqual(items().filter(record => record.item?.status === "failed").map(record => record.item?.metadata),
    [{ workbenchFailureKind: "unclaimed" }, undefined]);
});

test("a turn captured by one bridge generation settles its stream and native tool through the next", async () => {
  const previous = fixture();
  await previous.adapter.startTurn({ threadId, sessionId: "session", cwd: "C:/repo", clientMessageId: turnId, content: [] });
  await previous.adapter.recordAssistant(threadId, turnId, fileTool("write", "Write", "C:/repo/a.ts"));
  await previous.adapter.recordStreamEvent(threadId, turnId, stream({ type: "message_start", message: { id: "msg_2" } }));
  await previous.adapter.recordStreamEvent(threadId, turnId, stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
  await previous.adapter.recordStreamEvent(threadId, turnId, stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "par" } }));
  const state = previous.adapter.captureTurn(turnId);
  assert.ok(state);
  const next = fixture();
  next.adapter.recordNativeToolDenial(turnId, "write");
  next.adapter.restoreTurn(state);
  await next.adapter.recordStreamEvent(threadId, turnId, stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "tial" } }));
  await next.adapter.recordNativeToolResults(threadId, toolResult("write", true));
  await next.adapter.settleTurn(turnId, "interrupted");
  assert.deepEqual(next.items().map(record => [record.item?.type, record.item?.status ?? record.item?.text, record.item?.metadata]), [
    ["dynamicToolCall", "failed", { workbenchFailureKind: "unclaimed" }],
    ["agentMessage", "partial", undefined],
  ]);
  assert.equal(next.records.at(-1)?.kind, "turn");
});

test("settling a turn completes a block that was cut off mid-stream with the text that arrived", async () => {
  const { adapter, items } = fixture();
  await adapter.startTurn({ threadId, sessionId: "session", cwd: "C:/repo", clientMessageId: turnId, content: [] });
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "message_start", message: { id: "msg_1" } }));
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }));
  await adapter.recordStreamEvent(threadId, turnId, stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "par" } }));
  await adapter.settleTurn(turnId, "interrupted");
  const last = items().at(-1);
  assert.equal(last?.lifecycle, "completed");
  assert.deepEqual(last?.item?.content, ["par"]);
});

test("an explicit recovery rebuilds a retention-expired turn from its session log lines", async () => {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  const repository = new WorkbenchTranscriptRepository(database);
  const identities = new WorkbenchTranscriptIdentityRepository(database);
  const nativeThreadId = NativeThreadIdSchema.parse("session");
  const turn = {
    kind: "turn" as const, threadId, turnId, turnIndex: 0, harnessId: "claude", nativeLocation: "C:/repo",
    nativeThreadId, nativeTurnId: NativeTurnIdSchema.parse(turnId), state: "completed" as const,
    createdAt: 1, startedAt: 1, endedAt: 9, durationMs: 8,
  };
  const adapter = new ClaudeTranscriptAdapter({
    threads: {} as never,
    items: { admit: async (requests: Parameters<typeof identities.admit>[0][]) => requests.map(request => identities.admit(request)) },
    transcript: {
      record: async (observations: Parameters<typeof repository.settle>[0], context: { recovery?: { explicit?: true } }) =>
        repository.settle(observations, context.recovery?.explicit ? "explicitRecovery" : "replay"),
    },
  } as never);
  const line = (type: string, uuid: string, fields: object) => ({ type: type as "user" | "assistant", uuid, occurredAt: 2, line: { type, uuid, ...fields } });
  const records = [
    line("user", "prompt", { promptSource: "sdk", message: { role: "user", content: "fix it" } }),
    line("assistant", "a1", { apiBlockIndex: 0, message: { id: "msg", content: [{ type: "thinking", thinking: "" }] } }),
    line("assistant", "a2", { apiBlockIndex: 1, message: { id: "msg", content: [{ type: "text", text: "on it" }] } }),
    line("assistant", "a3", { apiBlockIndex: 2, message: { id: "msg", content: [{ type: "tool_use", id: "bash", name: "Bash", input: { command: "pwd" } }] } }),
    line("assistant", "a4", { apiBlockIndex: 3, message: { id: "msg", content: [{ type: "tool_use", id: "rg", name: "mcp__wb__rg", input: { args: ["x"] } }] } }),
    { ...line("assistant", "a5", { apiBlockIndex: 4, message: { id: "msg2", content: [{ type: "tool_use", id: "wait", name: "mcp__wb__request_user_input", input: { questions: [] } }] } }), occurredAt: 3 },
    { ...line("user", "r1", { message: { content: [{ type: "tool_result", tool_use_id: "bash", content: "C:/repo" }] } }), occurredAt: 6 },
    { ...line("user", "r2", { message: { content: [{ type: "tool_result", tool_use_id: "wait", content: "answered" }] } }), occurredAt: 8 },
    line("user", "meta", { isMeta: true, message: { content: [{ type: "text", text: "hidden context" }] } }),
  ];
  try {
    repository.settle([{
      kind: "thread", threadId, projectId: testProjectIds.project, projectRoot: "C:/repo", title: "t", createdAt: 1, updatedAt: 1, activityAt: 1,
    }, turn]);
    database.prepare("INSERT INTO thread_turn_payload_retention(turn_id, expired_at) VALUES (?, 5)").run(turnId);
    await adapter.recoverTurn(turn, records, { gapIds: [], explicit: true });
    const snapshot = repository.read({ threadId, turnIds: [turnId], turnLimit: 1 });
    assert.ok(snapshot);
    const projected = projectWorkbenchTranscript(snapshot);
    assert.ok(projected.success);
    assert.deepEqual(projected.data.turns[0]!.items.map(item => [item.type, "status" in item ? item.status : null]), [
      ["userMessage", null], ["agentMessage", null], ["dynamicToolCall", "completed"], ["mcpToolCall", "failed"], ["mcpToolCall", "completed"],
    ], "empty thinking and meta context are skipped; a call without a logged result ended with its turn");
    assert.equal(database.prepare("SELECT count(*) FROM thread_turn_payload_retention").pluck().get(), 0);
    const nativeCall = projected.data.turns[0]!.items.find(item => item.type === "dynamicToolCall");
    assert.ok(nativeCall?.type === "dynamicToolCall");
    assert.equal(nativeCall.durationMs, 4);
    const facts = new WorkbenchThreadTimelineRepository(database).read(threadId, { since: null, until: null, window: null })!;
    const waiting = facts.events.find(event => event.call?.tool === "request_user_input")!.call!;
    assert.deepEqual([waiting.startedAt, waiting.endedAt], [3, 8]);
    assert.equal(analyseThreadTimeline(facts).timing.waitMs, 5);
  } finally { database.close(); }
});

