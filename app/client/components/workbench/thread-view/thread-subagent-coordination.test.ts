/*
 * No exports. Tests protect how coordination calls read (a settling stop is a settle) and how what was said groups into runs.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { createWorkbenchAgentMessageText } from "workbench-shared/workbench/thread/thread-agent-message";

import {
  groupThreadSubagentCoordinationMessages,
  readThreadSubagentCoordinationTargetAction,
} from "./thread-subagent-coordination";

function mcp(
  id: string,
  tool: string,
  argumentsValue: Extract<ThreadItem, { type: "mcpToolCall" }>["arguments"],
): Extract<ThreadItem, { type: "mcpToolCall" }> {
  return {
    appContext: null, arguments: argumentsValue, durationMs: 1, error: null, id, pluginId: null, readOnlyHint: null, result: null,
    server: "wbex", status: "completed", tool, type: "mcpToolCall",
  };
}

function cli(id: string, command: string): Extract<ThreadItem, { type: "commandExecution" }> {
  return {
    aggregatedOutput: "", command, commandActions: [], cwd: "C:/repo", durationMs: 1, exitCode: 0, id, pluginId: null,
    processId: null, scriptPath: null, source: "agent", status: "completed", type: "commandExecution",
  };
}

function reply(id: string, senderThreadId: string): Extract<ThreadItem, { type: "userMessage" }> {
  return {
    clientId: null,
    content: [{ text: createWorkbenchAgentMessageText({ message: id, senderName: senderThreadId, senderThreadId }), text_elements: [], type: "text" }],
    id,
    type: "userMessage",
  };
}

const byTarget = (target: { kind: string; value: string | null }) => `${target.kind}:${target.value ?? ""}`;

test("a stop that also settles reads as a settle, through MCP and the CLI", () => {
  assert.equal(readThreadSubagentCoordinationTargetAction(mcp("stop", "subagent_stop", { names: ["mira"] }))?.action, "stop");
  assert.equal(readThreadSubagentCoordinationTargetAction(mcp("stop-settle", "subagent_stop", { names: ["mira"], settle: true }))?.action, "settle");
  assert.equal(readThreadSubagentCoordinationTargetAction(cli("cli-stop", "wb subagent stop --name mira"))?.action, "stop");
  assert.equal(readThreadSubagentCoordinationTargetAction(cli("cli-stop-settle", "wb subagent stop --name mira --settle"))?.action, "settle");
  assert.equal(readThreadSubagentCoordinationTargetAction(mcp("settle", "subagent_settle", { names: ["mira"] }))?.action, "settle");
});

test("consecutive messages to one recipient share a run, as do consecutive replies; a create stands alone", () => {
  const runs = groupThreadSubagentCoordinationMessages([
    mcp("to-luna", "message_agent", { message: "prepare", name: "luna" }),
    mcp("to-luna-2", "message_agent", { message: "also", name: "luna" }),
    mcp("to-mira", "message_agent", { message: "start", name: "mira" }),
    reply("from-luna", "luna-thread"),
    reply("from-mira", "mira-thread"),
    mcp("create", "subagent_create", { message: "inspect", name: "iris", profileId: "p", title: "Inspect", userVisibleSimpleVersion: "Inspecting." }),
    mcp("to-luna-3", "message_agent", { message: "continue", name: "luna" }),
  ], byTarget);
  assert.deepEqual(runs.map(run => [run.kind, run.items.map(item => item.id)]), [
    ["outgoing", ["to-luna", "to-luna-2"]],
    ["outgoing", ["to-mira"]],
    ["incoming", ["from-luna", "from-mira"]],
    ["create", ["create"]],
    ["outgoing", ["to-luna-3"]],
  ]);
});
