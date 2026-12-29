/*
 * No production exports. Tests protect when an Antigravity steer counts as read: never during the reply in flight when it was
 * sent, and at the first text, thought or reply end of a step begun after it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { AcpSessionUpdateSchema, type AcpSessionUpdate } from "./acp-protocol";
import { antigravitySteerBoundary, antigravitySteerQueued, type AntigravitySteerState } from "./antigravity-steers";

const text = AcpSessionUpdateSchema.parse({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } });
const thought = AcpSessionUpdateSchema.parse({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "x" } });
const usage = AcpSessionUpdateSchema.parse({ sessionUpdate: "usage_update", used: 10, size: 100 });
const tool = AcpSessionUpdateSchema.parse({ sessionUpdate: "tool_call_update", toolCallId: "call", status: "completed" });

function run(state: AntigravitySteerState<string>, updates: AcpSessionUpdate[]) {
  const delivered: string[][] = [];
  for (const update of updates) {
    const boundary = antigravitySteerBoundary(state, update);
    state = boundary.state;
    delivered.push(boundary.delivered);
  }
  return { state, delivered };
}

const idle: AntigravitySteerState<string> = { queued: [], replyOpen: false };

test("a steer sent while a tool runs lands at the next step's first thought", () => {
  const sent = antigravitySteerQueued(run(idle, [text, usage]).state, "steer");
  const { delivered, state } = run(sent, [tool, tool, thought, text]);
  assert.deepEqual(delivered, [[], [], ["steer"], []]);
  assert.deepEqual(state.queued, []);
});

test("a steer sent mid-reply waits out that reply and its tools", () => {
  const sent = antigravitySteerQueued(run(idle, [thought]).state, "steer");
  const { delivered } = run(sent, [text, usage, tool, text]);
  assert.deepEqual(delivered, [[], [], [], ["steer"]]);
});

test("a step that streams no text lands queued steers at its reply end", () => {
  const sent = antigravitySteerQueued(idle, "steer");
  assert.deepEqual(run(sent, [tool, usage]).delivered, [[], ["steer"]]);
});

test("steers queued at different moments land at their own boundaries", () => {
  const first = antigravitySteerQueued(run(idle, [usage]).state, "first");
  const streaming = run(first, [thought]);
  assert.deepEqual(streaming.delivered, [["first"]]);
  const second = antigravitySteerQueued(streaming.state, "second");
  assert.deepEqual(run(second, [text, usage, text]).delivered, [[], [], ["second"]]);
});
