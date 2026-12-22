/*
 * No exports. Tests protect which shell rows a recorded wb CLI call replaces: sole wb calls in native and wb shells, paired one
 * to one in order, never scripts, pipelines or help.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { getCliCallShellItemIds } from "./thread-cli-call-shells";

function nativeShell(id: string, command: string): ThreadItem {
  return {
    type: "commandExecution", id, pluginId: null, scriptPath: null, command, cwd: "C:/project", processId: null, source: "agent",
    status: "completed", commandActions: [], aggregatedOutput: "", exitCode: 0, durationMs: 1,
  };
}

function wbShell(id: string, command: string): ThreadItem {
  return {
    type: "mcpToolCall", id, server: "wb", tool: "shell", status: "inProgress", arguments: { command },
    appContext: null, pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: null,
  };
}

function cliCall(id: string, tool: string, cliArgv: string[]): ThreadItem {
  return {
    type: "mcpToolCall", id, server: "wb", tool, status: "completed", arguments: {}, cliArgv,
    appContext: null, pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: 1,
  };
}

test("a shell row that only ran one recorded wb call is replaced, in native and wb shells alike", () => {
  const items = [
    nativeShell("native", "\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -Command \"wb git arc status --full dirty\""),
    cliCall("native-call", "git_arc_status", ["git", "arc", "status", "--full", "dirty"]),
    wbShell("wb-shell", "wb subagent create --name Teasel --message-file brief.md"),
    cliCall("wb-shell-call", "subagent_create", ["subagent", "create", "--name", "Teasel", "--message-file", "brief.md"]),
  ];

  assert.deepEqual([...getCliCallShellItemIds(items)].sort(), ["native", "wb-shell"]);
});

test("scripts, pipelines and help keep their shell rows beside any calls they made", () => {
  const items = [
    nativeShell("script", "node tools/spawn.mjs"),
    cliCall("script-call", "subagent_create", ["subagent", "create"]),
    nativeShell("pipeline", "wb git arc status | Select-Object -First 3"),
    cliCall("pipeline-call", "git_arc_status", ["git", "arc", "status"]),
    nativeShell("help", "wb git arc status --help"),
  ];

  assert.deepEqual([...getCliCallShellItemIds(items)], []);
});

test("repeated identical calls each replace their own shell row, whether the row comes before or after its call", () => {
  const before = [
    nativeShell("first", "wb git arc status"), cliCall("first-call", "git_arc_status", ["git", "arc", "status"]),
    nativeShell("second", "wb git arc status"), cliCall("second-call", "git_arc_status", ["git", "arc", "status"]),
    nativeShell("unrecorded", "wb git arc status"),
  ];
  const after = [
    cliCall("first-call", "git_arc_status", ["git", "arc", "status"]), nativeShell("first", "wb git arc status"),
    cliCall("second-call", "git_arc_status", ["git", "arc", "status"]), nativeShell("second", "wb git arc status"),
  ];

  assert.deepEqual([...getCliCallShellItemIds(before)].sort(), ["first", "second"]);
  assert.deepEqual([...getCliCallShellItemIds(after)].sort(), ["first", "second"]);
});

test("a shell row is never replaced by a call to a different command", () => {
  const items = [nativeShell("status", "wb git arc status"), cliCall("diff-call", "git_arc_diff", ["git", "arc", "diff"])];

  assert.deepEqual([...getCliCallShellItemIds(items)], []);
});
