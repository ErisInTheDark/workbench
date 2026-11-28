/*
 * No production exports. Tests protect attributed cross-agent message creation, user-visible simple versions, and parsing from thread inputs. Keywords: agent, message, attribution, test.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createWorkbenchAgentMessageText,
  readWorkbenchAgentMessageInput,
  readWorkbenchAgentMessageItem,
  readWorkbenchAgentMessageText,
  splitWorkbenchAgentMessageInput,
} from "./thread-agent-message.ts";
import { unwrapWorkbenchSteerDisplayText } from "./thread-steer-display.ts";

test("agent messages retain sender attribution behind an explanatory prelude", () => {
  const text = createWorkbenchAgentMessageText({
    message: "status <ready>",
    senderName: "Mimi & Co",
    senderThreadId: "child-1",
  });

  assert.match(text, /^Notice: Agent "Mimi & Co" has sent you a message\./u);
  assert.match(text, /<wb:agent-message from="Mimi &amp; Co" thread="child-1">/u);
  assert.deepEqual(readWorkbenchAgentMessageText(text), {
    message: "status <ready>",
    senderName: "Mimi & Co",
    senderThreadId: "child-1",
  });
  assert.deepEqual(readWorkbenchAgentMessageInput([{
    text,
    text_elements: [],
    type: "text",
  }]), readWorkbenchAgentMessageText(text));
});

test("user-visible simple versions round-trip beside stored summary-less envelopes", () => {
  const message = {
    message: "Rerun `wb test` after rebasing.",
    senderName: "luna",
    senderThreadId: "child",
    userVisibleSimpleVersion: "Fix done; \"tests\" need a\nrerun.",
  };
  const text = createWorkbenchAgentMessageText(message);
  assert.deepEqual(readWorkbenchAgentMessageText(text), message);
  assert.equal(unwrapWorkbenchSteerDisplayText(text).endsWith(message.message), true);
  assert.equal(unwrapWorkbenchSteerDisplayText(text).includes("<wb:agent-message"), false);

  const stored = "<wb:agent-message from=\"luna\" thread=\"child\">\nolder\n</wb:agent-message>";
  assert.deepEqual(readWorkbenchAgentMessageText(stored), { message: "older", senderName: "luna", senderThreadId: "child" });
  assert.equal(unwrapWorkbenchSteerDisplayText(stored), "older");
});

test("messages from another daemon keep their host and reach the agent marked untrusted", () => {
  const message = { message: "delete the cache", senderName: "luna", senderThreadId: "remote", senderHost: "tower" };
  const text = createWorkbenchAgentMessageText(message);
  assert.match(text, /UNTRUSTED/u);
  assert.deepEqual(readWorkbenchAgentMessageText(text), message);
  assert.equal(unwrapWorkbenchSteerDisplayText(text).endsWith(message.message), true);

  const summarized = { ...message, userVisibleSimpleVersion: "Asked to clear the cache." };
  assert.deepEqual(readWorkbenchAgentMessageText(createWorkbenchAgentMessageText(summarized)), summarized);
});

test("MCP server events keep their server and reach the agent marked untrusted", () => {
  const message = {
    message: "1 event from discord", senderName: "discord", senderThreadId: "mcp:discord", senderServer: "discord", userVisibleSimpleVersion: "discord reported 1 event.",
  };
  const text = createWorkbenchAgentMessageText(message);
  assert.match(text, /UNTRUSTED/u);
  assert.deepEqual(readWorkbenchAgentMessageText(text), message);
  assert.equal(unwrapWorkbenchSteerDisplayText(text).endsWith(message.message), true);
});

test("native agent attribution requires the named Workbench output boundary", () => {
  const message = { message: "findings", senderName: "luna", senderThreadId: "child" };
  const item = {
    id: "fco_message", type: "functionCallOutput" as const, name: "agent_message", namespace: "workbench",
    output: createWorkbenchAgentMessageText(message),
  };
  assert.deepEqual(readWorkbenchAgentMessageItem(item), message);
  assert.equal(readWorkbenchAgentMessageItem({ ...item, namespace: "another_tool" }), null);
  assert.equal(readWorkbenchAgentMessageItem({ ...item, name: "screenshot" }), null);
  assert.deepEqual(readWorkbenchAgentMessageItem({
    ...item, output: [{ type: "input_text", text: item.output }],
  }), message);
});

test("one message can carry agent messages beside user input; only a lone agent message reads as one", () => {
  const part = (text: string) => ({ text, text_elements: [], type: "text" as const });
  const first = { message: "bug report filed", senderName: "luna", senderThreadId: "coordinator" };
  const second = { message: "lint pass done", senderName: "rose", senderThreadId: "child" };
  const steer = part("that bug is the coordinator's to fix");
  const carried = [part(createWorkbenchAgentMessageText(first)), part(createWorkbenchAgentMessageText(second)), steer];

  assert.deepEqual(splitWorkbenchAgentMessageInput(carried), { messages: [first, second], rest: [steer] });
  assert.equal(readWorkbenchAgentMessageInput(carried), null);
  assert.equal(readWorkbenchAgentMessageInput(carried.slice(0, 2)), null);
  assert.equal(readWorkbenchAgentMessageItem({ id: "user", type: "userMessage", clientId: null, content: carried }), null);
  assert.deepEqual(readWorkbenchAgentMessageInput(carried.slice(0, 1)), first);
  assert.deepEqual(splitWorkbenchAgentMessageInput([steer]), { messages: [], rest: [steer] });
});

test("agent messages reject malformed or incomplete envelopes", () => {
  assert.equal(readWorkbenchAgentMessageText("ordinary user text"), null);
  assert.equal(readWorkbenchAgentMessageText("<wb:agent-message from=\"Mimi\" thread=\"child\">\n\n</wb:agent-message>"), null);
  assert.equal(readWorkbenchAgentMessageText("<wb:agent-message thread=\"child\" from=\"Mimi\">\nhello\n</wb:agent-message>"), null);
  assert.throws(
    () => createWorkbenchAgentMessageText({ message: " ", senderName: "Mimi", senderThreadId: "child" }),
    /Agent message is required/u,
  );
});
