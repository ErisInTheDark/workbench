/*
 * Exports:
 * - WorkbenchClaimStatsExecutionRequestSchema: validate cwd-owned claim analysis.
 * - WorkbenchFeedbackStatsExecutionRequestSchema: validate cwd-owned feedback reads; only wb-channel reads from the Workbench root may span projects.
 * - WorkbenchToolStatsExecutionRequestSchema: validate cwd-owned tool value reads; --all-projects from the Workbench root spans every project.
 * - WorkbenchRunStatsExecutionRequestSchema: validate cwd-owned run comparison reads; --all-projects from the Workbench root spans every project.
 * - WORKBENCH_STATS_COMMANDS: deferred claim ranking, file-thread reads, agent feedback reads, tool value ranking, and run comparison.
 */
import { z } from "workbench-shared/schema";
import { WorkbenchClaimStatsRangeSchema } from "workbench-shared/workbench/stats/workbench-stats-claims-contract";
import { WorkbenchStatsRangeSchema } from "workbench-shared/workbench/stats/workbench-stats-contract";
import {
  WORKBENCH_FEEDBACK_SORTS,
  WorkbenchFeedbackCategorySchema,
  WorkbenchFeedbackChannelSchema,
} from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import { WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import { defineWorkbenchAgentCommand, postWorkbenchAgentCommand } from "./workbench-agent-command-definition";

const page = z.number().int().min(1).max(1_000_000).default(1);
const range = WorkbenchClaimStatsRangeSchema.default("7d");
const cwd = z.string().trim().min(1);
const allProjects = z.boolean().default(false)
  .describe("Read every project; only threads at the Workbench repository root or on this machine's daemon project.");

const claimsInputSchema = z.object({
  file: z.string().trim().min(1).max(2_000).nullable().default(null),
  range,
  page,
}).strict();
export const WorkbenchClaimStatsExecutionRequestSchema = claimsInputSchema.extend({ cwd }).strict();

const feedbackFields = z.object({
  allProjects,
  category: WorkbenchFeedbackCategorySchema.nullable().default(null),
  channel: WorkbenchFeedbackChannelSchema.nullable().default(null),
  page,
  range,
  sort: z.enum(WORKBENCH_FEEDBACK_SORTS).default("importance"),
  /** `<host>` reads that daemon's wb feedback across its projects; `<host>:<folder>` reads that folder's project feedback. */
  host: z.string().trim().min(1).max(4096).nullable().default(null),
}).strict();
const wbOnlyAcrossProjects = <T extends { allProjects: boolean; channel: string | null }>(value: T) => !value.allProjects || value.channel === "wb";
const ALL_PROJECTS_MESSAGE = "--all-projects requires --channel wb; project feedback stays with its project.";
const feedbackInputSchema = feedbackFields.refine(wbOnlyAcrossProjects, ALL_PROJECTS_MESSAGE);
export const WorkbenchFeedbackStatsExecutionRequestSchema = feedbackFields
  .extend({ cwd, callerThreadId: z.string().trim().min(1).nullable().default(null) }).strict()
  .refine(wbOnlyAcrossProjects, ALL_PROJECTS_MESSAGE);

const toolsInputSchema = z.object({
  allProjects,
  descending: z.boolean().default(false),
  range: WorkbenchStatsRangeSchema.default("7d"),
  sort: z.enum(["value", "calls", "cost", "tool"]).default("value"),
}).strict();
export const WorkbenchToolStatsExecutionRequestSchema = toolsInputSchema.extend({ cwd }).strict();

const runsInputSchema = z.object({
  allProjects,
  range: WorkbenchStatsRangeSchema.default("30d"),
}).strict();
export const WorkbenchRunStatsExecutionRequestSchema = runsInputSchema.extend({ cwd }).strict();

const RUNS_USAGE = "wb stats runs [--range <7d|14d|30d|90d|365d>]";
const TOOLS_USAGE ="wb stats tools [--range <7d|14d|30d|90d|365d>] [--sort <value|calls|cost|tool>] [--descending]";
const FEEDBACK_USAGE = "wb stats feedback [--channel <wb|project>] [--category <bug|waste|confusion|opportunity>] [--sort <importance|newest>] [--range <7d|14d|30d|90d|365d|all>] [--page <n>] [--host <host>[:<folder>]]";

export const WORKBENCH_STATS_COMMANDS = [defineWorkbenchAgentCommand({
  words: ["stats", "claims"],
  usage: "wb stats claims [--file <root:path>] [--range <7d|14d|30d|90d|365d|all>] [--page <n>]",
  description: "Rank files by distinct claiming threads, or list one file's claiming thread titles and ids.",
  effects: { readOnly: true, idempotent: true },
  mcpDeferred: true,
  helpGroups: ["stats"],
  inputSchema: claimsInputSchema,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--file", "--range", "--page"] });
    return claimsInputSchema.parse({
      file: flags.optional("--file"),
      range: flags.optional("--range") ?? "7d",
      page: flags.optionalNonNegativeInteger("--page") ?? 1,
    });
  },
  buildRequest(input, { cwd }) {
    return postWorkbenchAgentCommand("/internal/stats/claims", { cwd, ...input });
  },
}), defineWorkbenchAgentCommand({
  words: ["stats", "feedback"],
  usage: FEEDBACK_USAGE,
  machineScopeUsage: `${FEEDBACK_USAGE} [--channel wb --all-projects]`,
  machineScopeInput: ["allProjects"],
  description: "List agent feedback for this project, most important first, with each author's model and effort.",
  effects: { readOnly: true, idempotent: true },
  mcpDeferred: true,
  helpGroups: ["stats"],
  inputSchema: feedbackInputSchema,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      boolean: ["--all-projects"], values: ["--channel", "--category", "--sort", "--range", "--page", "--host"],
    });
    if (flags.has("--all-projects") && flags.optional("--channel") !== "wb") throw new Error(ALL_PROJECTS_MESSAGE);
    return feedbackInputSchema.parse({
      allProjects: flags.has("--all-projects"),
      category: flags.optional("--category"),
      channel: flags.optional("--channel"),
      page: flags.optionalNonNegativeInteger("--page") ?? 1,
      range: flags.optional("--range") ?? "7d",
      sort: flags.optional("--sort") ?? "importance",
      host: flags.optional("--host"),
    });
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/internal/stats/feedback", { cwd, callerThreadId, ...input });
  },
}), defineWorkbenchAgentCommand({
  words: ["stats", "tools"],
  usage: TOOLS_USAGE,
  // Cross-project reads are Workbench maintenance, so only the Workbench root and this machine's own daemon threads may make them.
  machineScopeUsage: `${TOOLS_USAGE} [--all-projects]`,
  machineScopeInput: ["allProjects"],
  description: "Rank wb tools by calls per 100 always-on prompt tokens (spec plus docs), lowest value first, with tool waste per thread.",
  effects: { readOnly: true, idempotent: true },
  mcpDeferred: true,
  helpGroups: ["stats"],
  inputSchema: toolsInputSchema,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: ["--all-projects", "--descending"], values: ["--range", "--sort"] });
    return toolsInputSchema.parse({
      allProjects: flags.has("--all-projects"),
      descending: flags.has("--descending"),
      range: flags.optional("--range") ?? "7d",
      sort: flags.optional("--sort") ?? "value",
    });
  },
  buildRequest(input, { cwd }) {
    return postWorkbenchAgentCommand("/internal/stats/tools", { cwd, ...input });
  },
}), defineWorkbenchAgentCommand({
  words: ["stats", "runs"],
  usage: RUNS_USAGE,
  machineScopeUsage: `${RUNS_USAGE} [--all-projects]`,
  machineScopeInput: ["allProjects"],
  description: "Compare models, and each model's efforts, on finished workflow loops through Inspect to Review, each loop its own run (subagents included): typical work time (waits excluded), cost, steers and phase split, weighted toward runs that edited more files, from saved figures.",
  effects: { readOnly: true, idempotent: true },
  mcpDeferred: true,
  helpGroups: ["stats"],
  inputSchema: runsInputSchema,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: ["--all-projects"], values: ["--range"] });
    return runsInputSchema.parse({ allProjects: flags.has("--all-projects"), range: flags.optional("--range") ?? "30d" });
  },
  buildRequest(input, { cwd }) {
    return postWorkbenchAgentCommand("/internal/stats/runs", { cwd, ...input });
  },
})] as const;
