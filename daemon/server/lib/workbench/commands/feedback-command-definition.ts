/*
 * Exports:
 * - WorkbenchFeedbackSubmitRequestSchema: validate one managed caller's feedback submission.
 * - WorkbenchFeedbackMarkRequestSchema: validate one caller's request to set reports open, resolved or archived.
 * - WORKBENCH_FEEDBACK_COMMANDS: `wb feedback` and the `feedback` MCP tool for reporting avoidable friction, and `wb feedback mark`
 *   for settling reports.
 */
import { z } from "workbench-shared/schema";
import {
  WORKBENCH_STATS_FEEDBACK_ITEM_LIMIT,
  WorkbenchFeedbackCategorySchema,
  WorkbenchFeedbackChannelSchema,
  WorkbenchFeedbackReportSchema,
  WorkbenchFeedbackStateSchema,
  WorkbenchFeedbackTitleSchema,
} from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import { WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import { defineWorkbenchAgentCommand, managedWorkbenchAgentCommandBody, postWorkbenchAgentCommand } from "./workbench-agent-command-definition";

const inputSchema = z.object({
  channel: WorkbenchFeedbackChannelSchema
    .describe("wb: Workbench tools or Workbench instructions. project: project tooling, scripts, or project instructions."),
  category: WorkbenchFeedbackCategorySchema
    .describe("bug: broken behaviour. waste: avoidable tokens, steps, or output. confusion: unclear or conflicting guidance. opportunity: concrete improvement."),
  report: WorkbenchFeedbackReportSchema
    .describe("What you did, why, and what you suggest. Plain and specific."),
  title: WorkbenchFeedbackTitleSchema
    .describe("Short single-line title for the issue."),
  path: z.string().trim().min(1).optional()
    .describe("Project channel only: a file or folder inside the project the feedback is about; relative to cwd. Defaults to the cwd's project."),
}).strict();

export const WorkbenchFeedbackSubmitRequestSchema = inputSchema.extend({
  cwd: z.string().trim().min(1),
  threadId: z.string().trim().min(1),
}).strict();

const feedback = defineWorkbenchAgentCommand({
  words: ["feedback"],
  usage: "wb feedback --channel <wb|project> --category <bug|waste|confusion|opportunity> --title <short-title> [--path <project-path>] -- <report>",
  description: "Report avoidable friction once per issue: something broken, wasteful, confusing, or improvable in Workbench or project tooling or instructions.",
  effects: { readOnly: false },
  helpGroups: [],
  mcpCodeModeEligible: true,
  inputSchema,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { trailing: true, values: ["--channel", "--category", "--title", "--path"] });
    return inputSchema.parse({
      channel: flags.required("--channel"),
      category: flags.required("--category"),
      path: flags.optional("--path") ?? undefined,
      report: flags.trailing.join(" "),
      title: flags.required("--title"),
    });
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/feedback", { ...managedWorkbenchAgentCommandBody(context), ...input });
  },
});

const markInputSchema = z.object({
  as: WorkbenchFeedbackStateSchema
    .describe("resolved: handled. archived: set aside unresolved; expires like resolved reports. open: reopen."),
  ids: z.array(z.number().int().positive()).min(1).max(WORKBENCH_STATS_FEEDBACK_ITEM_LIMIT)
    .describe("Report ids as stats_feedback lists them (#id); this machine's reports only."),
}).strict();

export const WorkbenchFeedbackMarkRequestSchema = markInputSchema.extend({ cwd: z.string().trim().min(1) }).strict();

const mark = defineWorkbenchAgentCommand({
  words: ["feedback", "mark"],
  usage: "wb feedback mark --as <resolved|archived|open> -- <id>...",
  description: "Mark agent feedback reports resolved, archived or open again.",
  effects: { readOnly: false, idempotent: true },
  mcpDeferred: true,
  helpGroups: ["stats"],
  inputSchema: markInputSchema,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { trailing: true, values: ["--as"] });
    return markInputSchema.parse({ as: flags.required("--as"), ids: flags.trailing.map(Number) });
  },
  buildRequest(input, { cwd }) {
    return postWorkbenchAgentCommand("/internal/feedback/mark", { cwd, ...input });
  },
});

export const WORKBENCH_FEEDBACK_COMMANDS = [feedback, mark] as const;
