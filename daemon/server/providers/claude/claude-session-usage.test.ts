/*
 * No production exports. Protect Claude session-log call dedupe, per-turn cumulative usage assignment, and log reads.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import ClaudeSessionLog from "./claude-session-log";
import { ClaudeSessionCallReader, ClaudeSessionUsage, claudeTurnUsage } from "./claude-session-usage";

const T0 = Date.parse("2026-10-02T00:00:00.000Z");

function line(input: {
  id: string; at: number; model?: string; sidechain?: boolean;
  input?: number; output?: number; read?: number; write?: number;
}) {
  return JSON.stringify({
    type: "assistant", isSidechain: input.sidechain ?? false, timestamp: new Date(input.at).toISOString(),
    message: {
      id: input.id, model: input.model ?? "claude-opus", content: [],
      usage: {
        input_tokens: input.input ?? 1, output_tokens: input.output ?? 10,
        cache_read_input_tokens: input.read ?? 100, cache_creation_input_tokens: input.write ?? 5,
      },
    },
  });
}

function read(lines: string[]) {
  const reader = new ClaudeSessionCallReader();
  for (const value of lines) reader.push(value);
  return reader;
}

const turn = (id: string, startedAt: number | null) => ({ id: WorkbenchTurnIdSchema.parse(id), startedAt });

test("content-block lines of one message count once with the message's final usage", () => {
  const reader = read([
    line({ id: "m1", at: T0 + 1, output: 2 }),
    line({ id: "m1", at: T0 + 2, output: 40 }),
    JSON.stringify({ type: "user", message: { content: "tool result" } }),
  ]);
  const calls = reader.read();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.usage.outputTokens, 40);
  assert.equal(calls[0]!.occurredAt, T0 + 1);
  assert.equal(reader.malformed, 0);
});

test("subagent sidechain calls and synthetic messages are not billed to the conversation", () => {
  const calls = read([
    line({ id: "main", at: T0 + 1 }),
    line({ id: "side", at: T0 + 2, sidechain: true }),
    line({ id: "local", at: T0 + 3, model: "<synthetic>" }),
  ]).read();
  assert.deepEqual(calls.map(call => call.model), ["claude-opus"]);
});

test("only a half-written final line is excused from the malformed count", () => {
  const truncated = line({ id: "m2", at: T0 + 2 }).slice(0, 60);
  assert.equal(read([line({ id: "m1", at: T0 + 1 }), truncated]).malformed, 0);
  assert.equal(read([truncated, line({ id: "m3", at: T0 + 3 })]).malformed, 1);
});

test("calls split across turns by start time and every started turn carries the cumulative total", () => {
  const calls = read([
    line({ id: "early", at: T0 - 5, input: 1, read: 0, write: 0, output: 1 }),
    line({ id: "a", at: T0 + 10, input: 10, read: 0, write: 0, output: 1 }),
    line({ id: "b", at: T0 + 30, input: 100, read: 0, write: 0, output: 1 }),
  ]).read();
  const usage = claudeTurnUsage(calls, [
    turn("third", T0 + 40), turn("first", T0), turn("second", T0 + 20), turn("unstarted", null),
  ]);
  assert.deepEqual(usage.map(row => [row.turnId, row.cumulative.inputTokens]), [
    ["first", 11], ["second", 111], ["third", 111],
  ]);
  assert.equal(usage[2]!.model, null);
});

test("a turn using several models reports its heaviest model as main and flags the mix", () => {
  const calls = read([
    line({ id: "helper", at: T0 + 1, model: "claude-haiku", input: 5, read: 0, write: 0 }),
    line({ id: "main", at: T0 + 2, model: "claude-opus", input: 5, read: 500, write: 0 }),
  ]).read();
  const [row] = claudeTurnUsage(calls, [turn("only", T0)]);
  assert.equal(row!.model, "claude-opus");
  assert.equal(row!.mixedModels, true);
});

async function sessionLog(t: test.TestContext, sessionId: string, lines: string[] | null) {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "claude-usage-"));
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true }));
  await fs.mkdir(path.join(dataRoot, "projects", "C--other"), { recursive: true });
  if (lines) {
    await fs.mkdir(path.join(dataRoot, "projects", "C--repo"), { recursive: true });
    await fs.writeFile(path.join(dataRoot, "projects", "C--repo", `${sessionId}.jsonl`), lines.join("\n"));
  }
  return new ClaudeSessionLog(dataRoot);
}

const usageThread = (sessionId: string) => ({
  threadId: WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000001"),
  sessionId,
  // A reload killed the second turn before Claude's result; only the session log knows its calls.
  turns: [turn("turn-completed", T0), turn("turn-killed", T0 + 1_000)],
});

test("every turn gets usage from the session log, including a turn that never reached its result", async (t) => {
  const sessionId = "00000000-0000-4000-8000-0000000000aa";
  const log = await sessionLog(t, sessionId, [
    line({ id: "a", at: T0 + 10, input: 5, read: 0, write: 0 }), line({ id: "b", at: T0 + 1_500, input: 7, read: 0, write: 0 }),
  ]);
  const usages = await new ClaudeSessionUsage(log).read(usageThread(sessionId));
  assert.deepEqual(usages?.map(usage => [usage.turnId, usage.cumulative.inputTokens]), [["turn-completed", 5], ["turn-killed", 12]]);
});

test("a thread without a session log has no usage to read", async (t) => {
  const sessionId = "00000000-0000-4000-8000-0000000000bb";
  assert.equal(await new ClaudeSessionUsage(await sessionLog(t, sessionId, null)).read(usageThread(sessionId)), null);
});
