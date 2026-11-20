/*
 * No production exports. Protect OpenCode per-turn cumulative usage, its billed message kinds, incremental checkpoints, and
 * totals carried across a thread's sessions.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { SessionMessageInfo } from "@opencode/client";
import { WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import { OpenCodeSessionUsage, openCodeTurnUsage } from "./opencode-session-usage";

const tokens = (input: number, output = 0, reasoning = 0, read = 0) => ({ input, output, reasoning, cache: { read, write: 0 } });
const user = (id: string): SessionMessageInfo => ({ id, type: "user", text: id, time: { created: 1 } });
const assistant = (id: string, input: number, options: { model?: string; completed?: boolean; output?: number; reasoning?: number } = {}): SessionMessageInfo => ({
  id, type: "assistant", agent: "build", model: { id: options.model ?? "flash", providerID: "go" }, content: [],
  time: { created: 1, ...(options.completed === false ? {} : { completed: 2 }) },
  tokens: tokens(input, options.output, options.reasoning),
});
const idle = (id: string): SessionMessageInfo => ({ id, type: "idle", outcome: "interrupted", time: { created: 3 } });
const inputs = (rows: { cumulative: { inputTokens: number } }[]) => rows.map(row => row.cumulative.inputTokens);

test("each turn carries the session total through its last message, counting compaction calls and reasoning", () => {
  const { usages } = openCodeTurnUsage([
    user("one"), assistant("a1", 10, { output: 1, reasoning: 4 }),
    { id: "compact", type: "compaction", status: "completed", reason: "auto", summary: "s", time: { created: 2 }, tokens: tokens(3) },
    user("two"), assistant("a2", 5), idle("end"),
  ], null);
  assert.deepEqual(usages.map(usage => usage.nativeTurnId), ["one", "two"]);
  assert.deepEqual(inputs(usages), [13, 18]);
  assert.equal(usages[0]!.cumulative.outputTokens, 5);
});

test("a turn without model calls still gets a row carrying the previous total", () => {
  const { usages } = openCodeTurnUsage([user("one"), assistant("a1", 10), user("two"), idle("end")], null);
  assert.deepEqual(inputs(usages), [10, 10]);
  assert.equal(usages[1]!.model, null);
});

test("the heaviest model names the turn and a second model flags the mix", () => {
  const [usage] = openCodeTurnUsage([user("one"), assistant("helper", 2, { model: "mini" }), assistant("main", 50)], null).usages;
  assert.equal(usage!.model, "go/flash");
  assert.equal(usage!.mixedModels, true);
});

test("continuing from a checkpoint matches a full read and rewrites only the turns that grew", () => {
  const all = [user("one"), assistant("a1", 10), user("two"), assistant("a2", 5), assistant("a3", 7), idle("end")];
  const full = openCodeTurnUsage(all, null);
  const first = openCodeTurnUsage(all.slice(0, 4), null);
  const rest = openCodeTurnUsage(all.slice(4), first.checkpoint);
  assert.deepEqual(rest.usages, full.usages.slice(1));
  assert.deepEqual(rest.checkpoint, full.checkpoint);
});

function thread(sessions: Record<string, SessionMessageInfo[]>, admitted: Set<string>) {
  let listed = 0;
  const pageSize = 2;
  const client = {
    message: {
      list: async (input: { sessionID: string; cursor?: string }) => {
        const descending = [...sessions[input.sessionID]!].reverse();
        const start = input.cursor ? Number(input.cursor) : 0;
        const data = descending.slice(start, start + pageSize);
        listed += data.length;
        return { data, cursor: { next: start + pageSize < descending.length ? String(start + pageSize) : undefined } };
      },
    },
  };
  const reader = new OpenCodeSessionUsage(async () => client as never, {
    resolveTurn: async ({ turnId }) => admitted.has(turnId) ? { turnId: WorkbenchTurnIdSchema.parse(`wb-${turnId}`) } as never : null,
  });
  const threadId = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000001");
  return {
    listed: () => listed,
    async read() {
      const derived = await reader.read(threadId, Object.keys(sessions), new AbortController().signal);
      derived.recorded?.();
      return derived.usages.map(usage => [usage.turnId, usage.cumulative.inputTokens]);
    },
  };
}

test("a thread read lists only the messages its session added since the last recorded read", async () => {
  const messages = [user("one"), assistant("a1", 10), user("two"), assistant("a2", 5), idle("end")];
  const reader = thread({ session: messages }, new Set(["one", "two", "three"]));
  assert.deepEqual(await reader.read(), [["wb-one", 10], ["wb-two", 15]]);
  const before = reader.listed();
  messages.push(user("three"), assistant("a3", 1), idle("end-3"));
  assert.deepEqual(await reader.read(), [["wb-three", 16]]);
  assert.ok(reader.listed() - before < messages.length, "the second read stops at the checkpoint");
});

test("a turn admitted after the read that first saw it gets its row once its messages continue", async () => {
  const admitted = new Set(["one"]);
  const messages = [user("one"), assistant("a1", 10), idle("end"), user("two")];
  const reader = thread({ session: messages }, admitted);
  assert.deepEqual(await reader.read(), [["wb-one", 10]]);
  admitted.add("two");
  messages.push(assistant("a2", 5), idle("end-2"));
  assert.deepEqual(await reader.read(), [["wb-two", 15]]);
});

test("a thread moved onto a fresh session keeps climbing from the earlier sessions' totals", async () => {
  const reader = thread({
    first: [user("one"), assistant("a1", 10), idle("end")],
    // The fresh session opens with a billed prelude before its first prompt; that prelude belongs to the next turn.
    second: [assistant("prelude", 2), user("two"), assistant("a2", 5), idle("end-2")],
  }, new Set(["one", "two"]));
  assert.deepEqual(await reader.read(), [["wb-one", 10], ["wb-two", 17]]);
});

test("a checkpoint reverted out of the session recounts the whole session", async () => {
  const messages = [user("one"), assistant("a1", 10), assistant("a2", 5), idle("end")];
  const reader = thread({ session: messages }, new Set(["one"]));
  await reader.read();
  messages.splice(2, 2, assistant("a2-retry", 3), idle("end-retry"));
  assert.deepEqual(await reader.read(), [["wb-one", 13]]);
});

test("the checkpoint stops before a step still streaming, until an idle marker ends its execution", () => {
  const streaming = openCodeTurnUsage([user("one"), assistant("a1", 10), assistant("a2", 4, { completed: false })], null);
  assert.equal(streaming.checkpoint?.messageId, "a1");
  const ended = openCodeTurnUsage([user("one"), assistant("a1", 10), assistant("a2", 4, { completed: false }), idle("end")], null);
  assert.equal(ended.checkpoint?.messageId, "end");
});
