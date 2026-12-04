/*
 * Exports:
 * - WorkbenchThreadStateRequestSchema: validate one managed caller's thread_state call.
 * - WORKBENCH_THREAD_STATE_COMMANDS: expose the thread_state tool through MCP and CLI, refusing guards on ids no guard can check.
 */
import { z } from "workbench-shared/schema";
import { WORKBENCH_SHELL_STOP_MCP_TOOL_NAME, WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME } from "workbench-shared/workbench/commands/workbench-shell-command";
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

/** A guard on an id no call dispatches under would never run, so registering it fails instead of enforcing nothing. */
function refuseUnguardableTools(guards: ThreadState["guards"], knownToolIds: ReadonlySet<string>) {
  const guardable = new Set([...knownToolIds, WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME, WORKBENCH_SHELL_STOP_MCP_TOOL_NAME]);
  guardable.delete(THREAD_STATE_TOOL);
  const problems = [...new Set((guards ?? []).flatMap(guard => guard.tools))].flatMap(tool => {
    if (tool === THREAD_STATE_TOOL) return [`${JSON.stringify(tool)} is never guarded, so guards can always be cleared.`];
    return guardable.has(tool) ? [] : [describeUnknownWorkbenchToolId(tool, guardable)];
  });
  if (problems.length) throw new Error(`Guards can check only Workbench tools:\n- ${problems.join("\n- ")}`);
}

const threadState = defineWorkbenchAgentCommand({
  words: ["thread", "state"],
  usage: "wb thread state [--proofs-json <json-object>] [--not-applicable <id>]... [--mode <name>] "
    + "[--title <text> [--current-title <text>]] [--status completed|blocked] [--process-document <path>]... [--clear-process-documents] "
    + "[--guard <tool,tool>=<command>]... [--clear-guards]",
  description: "Read this thread's state, or change it in one call: file Gotcha Checklist proofs (what each item found, "
    + "or not-applicable ids), enter a mode, retitle, set status, and set its process documents and tool guards. "
    + "Proofs always file; a refused mode or status applies nothing else. Every result reports the full state.",
  helpGroups: ["thread"],
  inputSchema: ThreadStateSchema,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      values: ["--proofs-json", "--mode", "--title", "--current-title", "--status"],
      repeatable: ["--not-applicable", "--process-document", "--guard"],
      boolean: ["--clear-process-documents", "--clear-guards"],
    });
    const proofs = flags.optional("--proofs-json");
    const notApplicable = flags.repeated("--not-applicable");
    const processDocuments = flags.repeated("--process-document");
    const guards = flags.repeated("--guard").map(parseGuardFlag);
    return ThreadStateSchema.parse({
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
