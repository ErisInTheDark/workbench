/*
 * Exports:
 * - WorkbenchThreadStateRequestSchema: validate one managed caller's thread_state call.
 * - describeUnguardableToolId: why a guard on one tool id would never match a call that runs; registration and stored-guard pruning share it.
 * - WORKBENCH_THREAD_STATE_COMMANDS: expose the thread_state tool through MCP and CLI, refusing guards on ids no guard can check.
 */
import { z } from "workbench-shared/schema";
import { WORKBENCH_SHELL_STOP_MCP_TOOL_NAME, WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME } from "workbench-shared/workbench/commands/workbench-shell-command";
import { McpServerToolId, WORKBENCH_MCP_CALL_TOOL, WORKBENCH_MCP_SERVER_NAME } from "workbench-shared/workbench/mcp/mcp-server-settings";
import { THREAD_STATE_TOOL, ThreadStateSchema, type ThreadState } from "workbench-shared/workbench/thread/workflow-modes";
import { describeUnknownWorkbenchToolId } from "../instructions/tool-reference-markup";
import { WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import { defineWorkbenchAgentCommand, managedWorkbenchAgentCommandBody, postWorkbenchAgentCommand } from "./workbench-agent-command-definition";

export const WorkbenchThreadStateRequestSchema = z.object({
  cwd: z.string().trim().min(1),
  state: ThreadStateSchema,
  threadId: z.string().trim().min(1),
}).strict();

/** `tool,tool=command`: the first `=` splits, so commands keep their own. */
function parseGuardFlag(value: string) {
  const split = value.indexOf("=");
  if (split < 1) throw new Error(`--guard takes <tool,tool>=<command>: ${value}`);
  return { tools: value.slice(0, split).split(",").map(tool => tool.trim()).filter(Boolean), command: value.slice(split + 1) };
}

/**
 * Why a guard naming `tool` would never match a call that runs, or null when it can: a guard names the tool that runs, so a
 * Workbench tool by its own id and a user-added server's tool as `server/tool`, never `mcp_call`, which only reaches them.
 */
export function describeUnguardableToolId(tool: string, knownToolIds: ReadonlySet<string>) {
  if (tool === THREAD_STATE_TOOL) return `${JSON.stringify(tool)} is never guarded, so guards can always be cleared.`;
  if (tool === WORKBENCH_MCP_CALL_TOOL) {
    return `${JSON.stringify(tool)} only reaches other tools; guard the tool it runs: a Workbench tool by its own id, or a user server's tool as server/tool.`;
  }
  const serverTool = McpServerToolId.parse(tool);
  if (serverTool?.server === WORKBENCH_MCP_SERVER_NAME) return `${JSON.stringify(tool)} is a Workbench tool; use ${JSON.stringify(serverTool.tool)}.`;
  if (serverTool) return null;
  const guardable = new Set([...knownToolIds, WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME, WORKBENCH_SHELL_STOP_MCP_TOOL_NAME]);
  return guardable.has(tool) ? null : describeUnknownWorkbenchToolId(tool, guardable);
}

/** A guard on an id no call runs as would never run, so registering it fails instead of enforcing nothing. */
function refuseUnguardableTools(guards: ThreadState["guards"], knownToolIds: ReadonlySet<string>) {
  const problems = [...new Set((guards ?? []).flatMap(guard => guard.tools))].flatMap(tool => describeUnguardableToolId(tool, knownToolIds) ?? []);
  if (problems.length) throw new Error(`Guards can check only tools that run:\n- ${problems.join("\n- ")}`);
}

const threadState = defineWorkbenchAgentCommand({
  words: ["thread", "state"],
  usage: "wb thread state [--name <candidate>]... [--current-name <name>] [--proofs-json <json-object>] [--not-applicable <id>]... [--mode <name>] "
    + "[--title <text> [--current-title <text>]] [--status completed|blocked] [--process-document <path>]... [--clear-process-documents] "
    + "[--guard <tool,tool>=<command>]... [--clear-guards]",
  description: "Read this thread's state, or change it in one call: name or rename yourself and set your task title, file Gotcha Checklist proofs "
    + "(what each item found, or not-applicable ids), enter a mode, retitle, set status, and set its process documents and tool guards. "
    + "Proofs always file; a refused name, title, mode or status applies nothing else. Every result reports the full state.",
  helpGroups: ["thread"],
  inputSchema: ThreadStateSchema,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      values: ["--proofs-json", "--mode", "--title", "--current-title", "--current-name", "--status"],
      repeatable: ["--name", "--not-applicable", "--process-document", "--guard"],
      boolean: ["--clear-process-documents", "--clear-guards"],
    });
    const names = flags.repeated("--name");
    const proofs = flags.optional("--proofs-json");
    const notApplicable = flags.repeated("--not-applicable");
    const processDocuments = flags.repeated("--process-document");
    const guards = flags.repeated("--guard").map(parseGuardFlag);
    return ThreadStateSchema.parse({
      ...(names.length ? { names } : {}),
      ...(flags.optional("--current-name") ? { currentName: flags.optional("--current-name") } : {}),
      ...(guards.length || flags.has("--clear-guards") ? { guards } : {}),
      ...(proofs === null ? {} : { proofs: JSON.parse(proofs) }),
      ...(notApplicable.length ? { notApplicable } : {}),
      ...(flags.optional("--mode") ? { mode: flags.optional("--mode") } : {}),
      ...(flags.optional("--title") ? { title: flags.optional("--title") } : {}),
      ...(flags.optional("--current-title") ? { currentTitle: flags.optional("--current-title") } : {}),
      ...(flags.optional("--status") ? { status: flags.optional("--status") } : {}),
      ...(processDocuments.length || flags.has("--clear-process-documents") ? { processDocuments } : {}),
    });
  },
  buildRequest(input, context) {
    refuseUnguardableTools(input.guards, context.knownToolIds);
    return postWorkbenchAgentCommand("/internal/thread-state", { state: input, ...managedWorkbenchAgentCommandBody(context) });
  },
});

export const WORKBENCH_THREAD_STATE_COMMANDS = [threadState] as const;
