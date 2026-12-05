/*
 * No production exports. Tests CLI and MCP thread_state calls dispatch the same request.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WORKBENCH_THREAD_STATE_COMMANDS } from "./thread-state-command-definition";

test("CLI and MCP calls dispatch the same thread state change", async () => {
  const command = WORKBENCH_THREAD_STATE_COMMANDS[0];
  const context = { callerHarness: "codex", callerThreadId: "thread", cwd: ".", knownToolIds: new Set<string>(), workbenchOrigin: null, workbenchRoot: false };
  const input = {
    proofs: { "review.coverage": "checked" }, notApplicable: ["review.extra"],
    mode: "Review", status: "completed" as const, processDocuments: [],
  };
  assert.deepEqual(
    await command.buildRequestFromCli([
      "--proofs-json", JSON.stringify(input.proofs), "--not-applicable", "review.extra",
      "--mode", "Review", "--status", "completed", "--clear-process-documents",
    ], context),
    await command.buildRequestFromJson(input, context),
  );
  await assert.rejects(command.buildRequestFromCli(["--status", "done"], context));
});

test("guards may name only tools a guard can check", async () => {
  const command = WORKBENCH_THREAD_STATE_COMMANDS[0];
  const context = {
    callerHarness: "claude", callerThreadId: "thread", cwd: ".", knownToolIds: new Set(["shell", "subagent_wait", "thread_state", "mcp_call", "rg"]),
    workbenchOrigin: null, workbenchRoot: false,
  };
  const guard = (...tools: string[]) => ({ guards: [{ tools, command: "gate" }] });
  await command.buildRequestFromJson(guard("shell", "shell_wait", "shell_stop", "subagent_wait"), context);
  await command.buildRequestFromJson({ guards: [] }, context);
  await assert.rejects(command.buildRequestFromJson(guard("shell", "mcp__wb__shell"), context), /"mcp__wb__shell".*use "shell"/u);
  await assert.rejects(command.buildRequestFromCli(["--guard", "Bash=gate"], context), /"Bash"/u);
  await assert.rejects(command.buildRequestFromJson(guard("thread_state"), context), /"thread_state"/u);
});

test("guards name the tool a call runs: user-server tools as server/tool, never the mcp_call that reaches them", async () => {
  const command = WORKBENCH_THREAD_STATE_COMMANDS[0];
  const context = {
    callerHarness: "claude", callerThreadId: "thread", cwd: ".", knownToolIds: new Set(["mcp_call", "rg"]), workbenchOrigin: null, workbenchRoot: false,
  };
  const guard = (...tools: string[]) => ({ guards: [{ tools, command: "gate" }] });
  await command.buildRequestFromJson(guard("github/create_issue", "rg"), context);
  await assert.rejects(command.buildRequestFromJson(guard("mcp_call"), context), /"mcp_call" only reaches other tools; guard the tool it runs/u);
  await assert.rejects(command.buildRequestFromJson(guard("wb/rg"), context), /use "rg"/u);
  await assert.rejects(command.buildRequestFromJson(guard("Bad Server/x"), context), /"Bad Server\/x"/u);
});
