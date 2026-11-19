/*
 * Exports:
 * - WorkbenchTaskSliceRequestSchema: validate one managed caller's task slice request.
 * - WORKBENCH_TASK_SLICE_COMMANDS: `wb task slice`, shared by CLI and MCP.
 */
import { z } from "workbench-shared/schema";
import { WorkbenchAgentCommandFlags, WorkbenchCommandArgumentError, preservePowerShellTrailingPaths } from "./workbench-agent-command-arguments";
import { defineWorkbenchAgentCommand, managedWorkbenchAgentCommandBody, postWorkbenchAgentCommand } from "./workbench-agent-command-definition";

const title = z.string().trim().min(1).max(200);
const brief = z.string().trim().min(1).max(20_000);
const claims = z.array(z.string().trim().min(1)).max(200);

export const WorkbenchTaskSliceRequestSchema = z.object({
  title, brief, claims, cwd: z.string().trim().min(1), threadId: z.string().trim().min(1),
}).strict();

const slice = defineWorkbenchAgentCommand({
  words: ["task", "slice"],
  usage: "wb task slice --title <title> --brief <brief> [-- <claim-path>...]",
  description: "Hand a task to the user, defined by its edges, holding its claimed paths away from you until it resolves; prints the slice id to wait on.",
  effects: { readOnly: false },
  helpGroups: ["task"],
  inputSchema: z.object({
    title: title.describe("Short task title the user sees."),
    brief: brief.describe("Goal, inputs and outputs, interfaces, files to read and checks; never the stopped output."),
    claims: claims.default([]).describe("Claimed paths the task changes; they move to whichever subagent the user runs it on."),
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths(args, { values: ["--title", "--brief"] }), {
      values: ["--title", "--brief"], trailing: true,
    });
    const text = flags.required("--brief");
    if (!text.trim()) throw new WorkbenchCommandArgumentError("missingArgument", "--brief", "A brief is required.");
    return { title: flags.required("--title"), brief: text, claims: flags.trailing };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/task-slice", { ...input, ...managedWorkbenchAgentCommandBody(context) });
  },
});

export const WORKBENCH_TASK_SLICE_COMMANDS = [slice] as const;
