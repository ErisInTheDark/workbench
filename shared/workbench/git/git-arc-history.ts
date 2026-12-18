/*
 * Exports:
 * - GitArcHistoryStrategySchema/GitArcHistoryStrategy: how a stack history session settles a conflicting file.
 * - GitArcHistoryPlanSchema/GitArcHistoryPlan: the stack a session builds: layers of new proposals, each made from
 *   listed source proposals' own changes (optionally only some paths), a path partition taken from the old top, or the
 *   proposals left unplaced; plus drops, pinned proposals and the default conflict strategy.
 * - GitArcHistoryPlanProposal: one new proposal of a plan.
 * - GitCommitHistoryPlanSchema/GitCommitHistoryPlan: the commits a commit history session builds from an unpushed range,
 *   each made like a stack plan's proposal from listed commits, a path partition or "rest"; plus drops, pins and strategy.
 * - gitCommitHistoryStackPlan: a commit plan as the stack-shaped plan the shared rebuild runs, one layer per commit.
 * - GitArcHistoryReportSchema/GitArcHistoryReport: where a session stands: progress, the paused step and its scratch
 *   files, the rebuilt layers with totals and notes, the top tree check, apply refusals, and what an apply moved.
 * - GitHistorySubject/ARC_HISTORY_SUBJECT/COMMIT_HISTORY_SUBJECT: which session kind a report's text speaks for.
 * - formatGitArcHistoryText/parseGitArcHistoryText: the agent-read text of a report, and the report read back from it.
 * - gitArcHistoryApplyRefuses: whether apply would refuse the session a report describes.
 */
import { z } from "workbench-shared/schema";
import { escapeGitArcValue, readGitArcValue } from "./git-arc-receipts";

const nonEmptyString = z.string().trim().min(1);
const count = z.number().int().nonnegative();

/**
 * `pause` stops for the agent; `defer` keeps clean hunks in place and carries overlapping ones to the last proposal
 * touching the file; `hoist` carries overlapping ones to the first; the `-whole` forms move the file's whole change.
 */
export const GitArcHistoryStrategySchema = z.enum(["pause", "defer", "defer-whole", "hoist", "hoist-whole"]);
export type GitArcHistoryStrategy = z.infer<typeof GitArcHistoryStrategySchema>;

export const GitArcHistoryPlanProposalSchema = z.object({
  /** Source proposal ids merged in order; "*" takes `paths` straight from the old top; "rest" collects unplaced ones. */
  from: z.union([z.array(nonEmptyString).min(1), z.literal("*"), z.literal("rest")]),
  /** Only these path prefixes of the sources; required with "*". */
  paths: z.array(nonEmptyString).min(1).optional(),
  title: nonEmptyString,
  /** Omitted on a whole single-source proposal, it keeps the source's description; otherwise empty. */
  description: z.string().optional(),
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

export const GitCommitHistoryPlanSchema = z.object({
  /** Oldest commit the session rewrites; it and every later first-parent commit up to HEAD join the range. */
  from: nonEmptyString.optional(),
  onConflict: GitArcHistoryStrategySchema.default("pause"),
  /** Commits kept exactly as their own change: never folded with others, split, or carried into or out of. */
  pinned: z.array(nonEmptyString).default([]),
  commits: z.array(GitArcHistoryPlanProposalSchema).min(1),
  /** Commits whose own change leaves history and stays in the worktree. */
  drop: z.array(nonEmptyString).default([]),
}).strict();
export type GitCommitHistoryPlan = z.infer<typeof GitCommitHistoryPlanSchema>;

export function gitCommitHistoryStackPlan(plan: GitCommitHistoryPlan): GitArcHistoryPlan {
  return {
    onConflict: plan.onConflict, pinned: plan.pinned, drop: plan.drop,
    layers: plan.commits.map(commit => ({ title: commit.title, proposals: [commit] })),
  };
}

const sizeSchema = z.object({ proposals: count, layers: count }).strict();

const ReportProposalSchema = z.object({
  number: z.number().int().positive(),
  title: nonEmptyString,
  pinned: z.boolean(),
  files: count,
  additions: count,
  deletions: count,
  /** Carried, hoisted or absorbed files and reused resolutions, as sentences. */
  notes: z.array(nonEmptyString),
}).strict();

const ReportLayerSchema = z.object({ title: nonEmptyString, proposals: z.array(ReportProposalSchema) }).strict();

export const GitArcHistoryReportSchema = z.object({
  phase: z.enum(["paused", "held", "finished", "applied", "undone", "ended"]),
  /** The stack the session started from, and what it rebuilds (or, once applied, built). */
  source: sizeSchema.nullable(),
  rebuilt: sizeSchema.nullable(),
  steps: z.object({ done: count, total: count }).strict().nullable(),
  /** Proposals the plan did not place, which "rest" collects. */
  unplaced: z.array(nonEmptyString),
  /** The step a conflict or a rewind stopped at; `merging` is null while held. */
  paused: z.object({
    step: z.number().int().positive(),
    title: nonEmptyString,
    merging: nonEmptyString.nullable(),
    reason: nonEmptyString.nullable(),
    /** The scratch folder holding each conflicted file at its repository path. */
    scratchRoot: nonEmptyString,
    /** Conflicted repository paths. */
    files: z.array(nonEmptyString),
  }).strict().nullable(),
  layers: z.array(ReportLayerSchema),
  /** Files where the rebuilt top differs from the old one; `unexplained` ones no dropped proposal covers. */
  top: z.object({ differing: z.array(nonEmptyString), unexplained: z.array(nonEmptyString) }).strict().nullable(),
  /** Why apply would refuse besides an unexplained top tree difference, as sentences. */
  refusals: z.array(nonEmptyString),
  movedThreads: z.array(nonEmptyString),
  releasedClaims: z.array(nonEmptyString),
  /** Files a commit session's drops left changed in the worktree but no longer committed. */
  uncommitted: z.array(nonEmptyString).default([]),
  undoable: z.boolean(),
}).strict();
export type GitArcHistoryReport = z.infer<typeof GitArcHistoryReportSchema>;

export interface GitHistorySubject {
  /** Heads the text: `<name> <phase>`. */
  name: "arc history" | "commit history";
  command: "wb git arc history" | "wb git history";
  /** What the session reshapes. */
  shape: "stack" | "branch";
  /** What ends undo, completing "undo restores the old <shape> until …". */
  undoLimit: string;
}
export const ARC_HISTORY_SUBJECT: GitHistorySubject = {
  name: "arc history", command: "wb git arc history", shape: "stack", undoLimit: "you, or a moved thread, build on the new one",
};
export const COMMIT_HISTORY_SUBJECT: GitHistorySubject = {
  name: "commit history", command: "wb git history", shape: "branch", undoLimit: "anything changes a ref the apply moved",
};

const STRATEGY_HINT = "`resolve --defer|--defer-whole|--hoist|--hoist-whole <file>`";

/** Apply refuses for any listed refusal, and for a top tree difference no dropped proposal explains. */
export function gitArcHistoryApplyRefuses(report: GitArcHistoryReport) {
  return report.refusals.length > 0 || (report.top?.unexplained.length ?? 0) > 0;
}

function hints(report: GitArcHistoryReport, { command, shape, undoLimit }: GitHistorySubject) {
  switch (report.phase) {
    case "paused": return [
      `${report.paused?.reason ? `No strategy can settle it: ${report.paused.reason}. ` : ""}Edit the conflicted files under ${report.paused?.scratchRoot ?? "the scratch folder"} until no conflict markers remain (delete one to delete that file), then \`${command} resolve\`, or settle files with ${STRATEGY_HINT}.`,
    ];
    case "held": return [`Replan, set strategies or forget resolutions, then \`${command} resolve\` to continue.`];
    case "finished": return [gitArcHistoryApplyRefuses(report)
      ? "Apply refuses until those are fixed (unexplained files changed the top tree): rewind and fix the resolution or plan that caused them."
      : `Top tree check passed. Run \`${command} apply\`.`];
    case "applied": return [
      ...report.uncommitted.length ? ["Dropped changes stay in the worktree, uncommitted: adopt or restore the files listed."] : [],
      report.undoable
        ? `\`${command} undo\` restores the old ${shape} until ${undoLimit}.`
        : "Undo needs Git arc state storage, so this apply cannot be undone.",
    ];
    case "undone": return [`The ${shape} is back to its shape before the apply.`];
    case "ended": return [`The session is gone; the ${shape} is unchanged.`];
  }
}

/** Sections print one value per line, escaped or as one JSON object, so titles and paths cannot forge sections. */
export function formatGitArcHistoryText(input: GitArcHistoryReport, subject: GitHistorySubject = ARC_HISTORY_SUBJECT) {
  const report = GitArcHistoryReportSchema.parse(input);
  const lines = [`${subject.name} ${report.phase}`];
  const list = (name: string, values: readonly string[]) => {
    if (values.length) lines.push(`${name} ${values.length}`, ...values.map(escapeGitArcValue));
  };
  if (report.source) lines.push(`source ${report.source.proposals} ${report.source.layers}`);
  if (report.rebuilt) lines.push(`rebuilt ${report.rebuilt.proposals} ${report.rebuilt.layers}`);
  if (report.steps) lines.push(`steps ${report.steps.done} ${report.steps.total}`);
  list("unplaced", report.unplaced);
  if (report.paused) {
    const { files, merging, reason, scratchRoot, step, title } = report.paused;
    lines.push(`paused ${step} ${merging ?? "-"} ${escapeGitArcValue(title)}`, `scratch ${escapeGitArcValue(scratchRoot)}`);
    if (reason) lines.push(`reason ${escapeGitArcValue(reason)}`);
    list("conflicts", files);
  }
  if (report.layers.length) lines.push(`layers ${report.layers.length}`, ...report.layers.map(layer => JSON.stringify(layer)));
  if (report.top) {
    lines.push(report.top.differing.length ? `top differs ${report.top.differing.length}` : "top identical", ...report.top.differing.map(escapeGitArcValue));
    list("unexplained", report.top.unexplained);
  }
  list("refusals", report.refusals);
  list("moved", report.movedThreads);
  list("released", report.releasedClaims);
  list("uncommitted", report.uncommitted);
  if (report.undoable) lines.push("undoable");
  lines.push("end history", ...hints(report, subject));
  return `${lines.join("\n")}\n`;
}

export function parseGitArcHistoryText(output: string): GitArcHistoryReport | null {
  const lines = String(output ?? "").split(/\r?\n/u);
  const start = lines.findIndex(line => /^arc history (paused|held|finished|applied|undone|ended)$/u.test(line));
  if (start < 0) return null;
  const result: Record<string, unknown> = {
    phase: lines[start]!.slice("arc history ".length), source: null, rebuilt: null, steps: null, unplaced: [], paused: null,
    layers: [], top: null, refusals: [], movedThreads: [], releasedClaims: [], uncommitted: [], undoable: false,
  };
  let index = start + 1;
  const take = (value: string) => {
    if (!/^\d+$/u.test(value) || index + Number(value) > lines.length) throw new Error("Invalid history section count.");
    const values = lines.slice(index, index + Number(value));
    index += values.length;
    return values;
  };
  const size = (value: string) => {
    const [proposals, layers] = value.split(" ").map(Number);
    return { proposals, layers };
  };
  const lists: Record<string, string> = {
    unplaced: "unplaced", refusals: "refusals", moved: "movedThreads", released: "releasedClaims", uncommitted: "uncommitted",
  };
  try {
    while (index < lines.length) {
      const line = lines[index++]!;
      if (line === "end history") return GitArcHistoryReportSchema.parse(result);
      if (line === "undoable") {
        result.undoable = true;
        continue;
      }
      if (line === "top identical") {
        result.top = { differing: [], unexplained: [] };
        continue;
      }
      const space = line.indexOf(" ");
      const key = space < 0 ? line : line.slice(0, space);
      const value = space < 0 ? "" : line.slice(space + 1);
      const paused = result.paused as { files: string[]; reason: string | null; scratchRoot: string } | null;
      if (key === "source" || key === "rebuilt") result[key] = size(value);
      else if (key === "steps") result.steps = { done: size(value).proposals, total: size(value).layers };
      else if (lists[key]) result[lists[key]] = take(value).map(readGitArcValue);
      else if (key === "paused") {
        const [step, merging, ...title] = value.split(" ");
        result.paused = { step: Number(step), merging: merging === "-" ? null : merging, reason: null, scratchRoot: "", files: [], title: readGitArcValue(title.join(" ")) };
      } else if (key === "scratch" && paused) paused.scratchRoot = readGitArcValue(value);
      else if (key === "reason" && paused) paused.reason = readGitArcValue(value);
      else if (key === "conflicts" && paused) paused.files = take(value).map(readGitArcValue);
      else if (key === "layers") result.layers = take(value).map(row => ReportLayerSchema.parse(JSON.parse(row)));
      else if (key === "top" && value.startsWith("differs ")) result.top = { differing: take(value.slice("differs ".length)).map(readGitArcValue), unexplained: [] };
      else if (key === "unexplained" && result.top) (result.top as { unexplained: string[] }).unexplained = take(value).map(readGitArcValue);
      else return null;
    }
  } catch {
    return null;
  }
  return null;
}
