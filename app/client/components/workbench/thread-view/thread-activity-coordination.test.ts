/*
 * No production exports. Regression wards protect who an activity card says it coordinated with, and each agent's
 * lifecycle path within the card.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { createWorkbenchAgentMessageText } from "workbench-shared/workbench/thread/thread-agent-message";

import { getCoordinationHistories, getCoordinationLifecyclePath } from "./thread-activity-coordination";

function mcp(id: string, tool: string, args: Extract<ThreadItem, { type: "mcpToolCall" }>["arguments"]): Extract<ThreadItem, { type: "mcpToolCall" }> {
  return { id, type: "mcpToolCall", server: "wb", tool, arguments: args, status: "completed", result: null,
    error: null, durationMs: 1, appContext: null, pluginId: null, readOnlyHint: null };
}
function reply(id: string, senderName: string, senderThreadId: string): ThreadItem {
  return {
    clientId: null, id, type: "userMessage",
    content: [{ text: createWorkbenchAgentMessageText({ message: id, senderName, senderThreadId }), text_elements: [], type: "text" }],
  };
}
const create = (name: string) => mcp(`create-${name}`, "subagent_create", { message: "go", name, profileId: "p", title: "t", userVisibleSimpleVersion: "u" });

/** Each agent's key and lifecycle path, first-seen order. */
function paths(items: ThreadItem[], subagentIdentities: Parameters<typeof getCoordinationHistories>[1]["subagentIdentities"] = []) {
  return getCoordinationHistories(items, { subagentIdentities, subagents: [] })
    .map(history => [history.key, getCoordinationLifecyclePath(history.verbs)]);
}

test("each agent's path says what this card did to it: created, ended, both, or only coordinated", () => {
  assert.deepEqual(paths([
    create("Mira"), create("Juno"),
    mcp("tell", "message_agent", { message: "hi", name: "Fern" }),
    mcp("stop", "subagent_stop", { names: ["Juno"] }),
    mcp("settle-old", "subagent_settle", { names: ["Iris"] }),
  ]), [
    ["name:Mira", ["created"]],
    ["name:Juno", ["created", "then", "stopped"]],
    ["name:Fern", []],
    ["name:Iris", ["settled"]],
  ]);
});

test("a settle supersedes an earlier stop, and a settling stop is a settle", () => {
  assert.deepEqual(paths([mcp("stop", "subagent_stop", { names: ["Juno"] }), mcp("settle", "subagent_settle", { names: ["Juno"] })]), [
    ["name:Juno", ["settled"]],
  ]);
  assert.deepEqual(paths([mcp("stop-settle", "subagent_stop", { names: ["Juno"], settle: true })]), [["name:Juno", ["settled"]]]);
});

test("waits and replies count as coordinating, and a name and its thread id are one agent", () => {
  const mira = { directSubagentIndex: 0, name: "Mira", parentThreadId: "parent", threadId: "mira-thread" };
  assert.deepEqual(paths([
    create("Mira"), mcp("wait", "subagent_wait", { names: ["Mira", "Juno"] }), reply("answer", "Mira", "mira-thread"),
  ], [mira]), [
    ["mira-thread", ["created"]],
    ["name:Juno", []],
  ]);
});

test("completed claim transfers coordinate with every child they involve; failed ones with nobody", () => {
  const fern = { directSubagentIndex: 1, name: "Fern", parentThreadId: "parent", threadId: "fern-thread" };
  assert.deepEqual(paths([
    mcp("give", "git_arc_release", { paths: ["a.ts"], toSubagent: "Mira" }),
    { ...mcp("give-failed", "git_arc_release", { paths: ["a.ts"], toSubagent: "Iris" }), status: "failed" },
    mcp("hand-over", "git_arc_adopt", { name: "Juno", paths: ["b.ts"], releaseToSubagent: "Lovage" }),
    {
      ...mcp("take-id", "git_arc_adopt", { threadId: "fern-thread" }),
      result: { _meta: null, content: [], structuredContent: { subagentIdentities: [fern] } },
    },
    mcp("take-stranger", "git_arc_adopt", { threadId: "stranger-thread" }),
  ], [fern]), [
    ["name:Mira", []],
    ["name:Juno", []],
    ["name:Lovage", []],
    ["fern-thread", []],
  ]);
});

test("messages to the parent and to other threads by id name those threads", () => {
  assert.deepEqual(paths([
    mcp("up", "message_agent", { message: "done", parent: true }),
    mcp("sibling", "message_agent", { message: "heads up", threadId: "sibling-thread" }),
  ]), [
    ["parent", []],
    ["sibling-thread", []],
  ]);
});
