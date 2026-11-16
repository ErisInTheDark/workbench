/*
 * Exports:
 * - GitArcHistoryStrategySchema/GitArcHistoryStrategy: how a stack history session settles a conflicting file.
 * - GitArcHistoryPlanSchema/GitArcHistoryPlan: the stack a session builds: layers of new proposals, each made from
 *   listed source proposals' own changes (optionally only some paths), a path partition taken from the old top, or the
 *   proposals left unplaced; plus drops, pinned proposals and the default conflict strategy.
 * - GitArcHistoryPlanProposal: one new proposal of a plan.
 */
import { z } from "zod";

const nonEmptyString = z.string().trim().min(1);

/**
 * `pause` stops for the agent; `defer` keeps clean hunks in place and carries overlapping ones to the last proposal
 * touching the file; `defer-whole` carries the file's whole remaining change there; `hoist` moves the file's whole
 * change to the first proposal touching it.
 */
export const GitArcHistoryStrategySchema = z.enum(["pause", "defer", "defer-whole", "hoist"]);
export type GitArcHistoryStrategy = z.infer<typeof GitArcHistoryStrategySchema>;

export const GitArcHistoryPlanProposalSchema = z.object({
  /** Source proposal ids merged in order; "*" takes `paths` straight from the old top; "rest" collects unplaced ones. */
  from: z.union([z.array(nonEmptyString).min(1), z.literal("*"), z.literal("rest")]),
  /** Only these path prefixes of the sources; required with "*". */
  paths: z.array(nonEmptyString).min(1).optional(),
  title: nonEmptyString,
  description: z.string().default(""),
}).strict().superRefine((proposal, context) => {
  if (proposal.from === "*" && !proposal.paths) context.addIssue({ code: "custom", message: "A \"*\" proposal names the paths it takes." });
  if (proposal.from === "rest" && proposal.paths) context.addIssue({ code: "custom", message: "A \"rest\" proposal takes whole proposals; drop its paths." });
});
export type GitArcHistoryPlanProposal = z.infer<typeof GitArcHistoryPlanProposalSchema>;

export const GitArcHistoryPlanSchema = z.object({
  /** Lowest own proposal the session rewrites from; its whole layer and everything above join the range. */
  from: nonEmptyString.optional(),
  onConflict: GitArcHistoryStrategySchema.default("pause"),
  /** Proposals kept exactly as their own change: never folded with others, split, or carried into or out of. */
  pinned: z.array(nonEmptyString).default([]),
  layers: z.array(z.object({
    title: nonEmptyString,
    proposals: z.array(GitArcHistoryPlanProposalSchema).min(1),
  }).strict()).min(1),
  drop: z.array(nonEmptyString).default([]),
}).strict();
export type GitArcHistoryPlan = z.infer<typeof GitArcHistoryPlanSchema>;
