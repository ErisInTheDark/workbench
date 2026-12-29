/*
 * No production exports. Tests protect the span agy pauses between steps, measured from its last update before a step to that
 * step's first output, which is how long its unannounced self-compaction shows.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { AcpSessionUpdateSchema, type AcpSessionUpdate } from "./acp-protocol";
import { antigravityStepTiming, antigravityStepTimingStart } from "./antigravity-step-timing";

const text = AcpSessionUpdateSchema.parse({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } });
const thought = AcpSessionUpdateSchema.parse({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "x" } });
const usage = AcpSessionUpdateSchema.parse({ sessionUpdate: "usage_update", used: 10, size: 100 });
const call = AcpSessionUpdateSchema.parse({ sessionUpdate: "tool_call", toolCallId: "call", status: "pending" });
const done = AcpSessionUpdateSchema.parse({ sessionUpdate: "tool_call_update", toolCallId: "call", status: "completed" });

/** Each update at its time; the window the last one returns. */
function windowAfter(startedAt: number, updates: [AcpSessionUpdate, number][]) {
  let state = antigravityStepTimingStart(startedAt);
  let window = null;
  for (const [update, now] of updates) ({ state, window } = antigravityStepTiming(state, update, now));
  return window;
}

test("a step's pause runs from the prior tool's end to its first thought", () => {
  assert.deepEqual(windowAfter(0, [[text, 1], [call, 2], [usage, 3], [done, 10], [thought, 24], [text, 25], [usage, 30]]),
    { from: 10, to: 24 });
});

test("a tool-only step's pause ends at its tool call", () => {
  assert.deepEqual(windowAfter(0, [[usage, 3], [done, 10], [call, 18], [usage, 19]]), { from: 10, to: 18 });
});

test("a step's pause counts from the turn's start before any update", () => {
  assert.deepEqual(windowAfter(100, [[thought, 130], [usage, 140]]), { from: 100, to: 130 });
});

test("a reply end with no output before it ends the pause there", () => {
  assert.deepEqual(windowAfter(0, [[usage, 3], [done, 10], [usage, 15]]), { from: 10, to: 15 });
});

test("only a reply end reports a window", () => {
  assert.equal(windowAfter(0, [[done, 10], [thought, 12]]), null);
});
