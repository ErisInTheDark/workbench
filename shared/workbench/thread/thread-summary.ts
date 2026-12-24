/*
 * Exports:
 * - ThreadSummaryFactsSchema/ThreadSummaryFacts: live per-thread facts every thread display can show; unknown keys strip, so new facts never need a version.
 * - ThreadSummarySchema/ThreadSummary: one thread's canonical summary: its lean row plus its live facts.
 * - LocatedThreadSummarySchema/LocatedThreadSummary: a daemon's summary of a thread it holds, with its owner project.
 * - LocatedThreadSummariesSchema: located summaries keyed by thread id; null marks a thread the daemon does not hold.
 * - createThreadSummary: build a summary from a full entry or lean row and its facts, dropping empty facts.
 */
import { z } from "workbench-shared/schema";
import { DaemonIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema } from "../identity";
import type { WorkbenchThreadSidebarEntry } from "./thread-state";
import {
  projectSidebarRow,
  WorkbenchThreadSidebarThreadRowSchema,
  type WorkbenchThreadSidebarRow,
  type WorkbenchThreadSidebarThreadRow,
} from "./thread-sidebar-row";

export const ThreadSummaryFactsSchema = z.object({
  /** Feedback reports this thread addresses; until each is resolved or detached they keep it from settling. */
  addressedFeedbackCount: z.number().int().nonnegative().optional(),
  /** Background questionnaires waiting on the user that the agent is not waiting on. */
  backgroundQuestionnaireCount: z.number().int().nonnegative().optional(),
  /** Context compaction is running now. */
  compacting: z.boolean().optional(),
  /** This parent's unsettled forwarded children in its own folder, which the sidebar lists under its top-level ancestor. */
  forwardedSubagents: z.array(WorkbenchThreadIdSchema).optional(),
  /** Agent messages waiting for the user's next turn instead of compacting their thread. */
  heldAgentMessageCount: z.number().int().nonnegative().optional(),
  /** Other daemons whose content this thread may hold; apps that cannot reach all of them show only this summary. */
  networkDaemonIds: z.array(DaemonIdSchema).optional(),
  /** Task slices still waiting on the user; they keep the thread from settling. */
  pendingTaskSliceCount: z.number().int().nonnegative().optional(),
  /** Required follow-up todos the thread still holds; they keep it from settling. */
  requiredTodoCount: z.number().int().nonnegative().optional(),
  /** This subagent runs its parent's pending task slice for the user, so its parent cannot reach it until the slice resolves. */
  runsTaskSlice: z.boolean().optional(),
  /** This parent's unsettled children in other folders or on other daemons; each child's own summary says whether it is forwarded. */
  subagentsElsewhere: z.array(WorkbenchThreadIdSchema).optional(),
});
export type ThreadSummaryFacts = z.infer<typeof ThreadSummaryFactsSchema>;

export const ThreadSummarySchema = z.object({
  facts: ThreadSummaryFactsSchema,
  row: WorkbenchThreadSidebarThreadRowSchema,
}).strict();
export type ThreadSummary = z.infer<typeof ThreadSummarySchema>;

/** A daemon's summary of a thread it holds, with the project holding it, so callers can locate it without an owner lookup. */
export const LocatedThreadSummarySchema = z.object({
  projectId: ProjectIdSchema,
  summary: ThreadSummarySchema,
}).strict();
export type LocatedThreadSummary = z.infer<typeof LocatedThreadSummarySchema>;

export const LocatedThreadSummariesSchema = z.record(z.string().min(1), LocatedThreadSummarySchema.nullable());

type ThreadSource = Exclude<WorkbenchThreadSidebarEntry | WorkbenchThreadSidebarRow, { entryKind: "draft" }>;

/** False and zero facts are the default reading, so they are omitted and summaries stay identical when nothing is live. */
export function createThreadSummary(entry: ThreadSource, facts: ThreadSummaryFacts): ThreadSummary {
  return {
    facts: {
      ...(facts.addressedFeedbackCount ? { addressedFeedbackCount: facts.addressedFeedbackCount } : {}),
      ...(facts.backgroundQuestionnaireCount ? { backgroundQuestionnaireCount: facts.backgroundQuestionnaireCount } : {}),
      ...(facts.compacting ? { compacting: true } : {}),
      ...(facts.forwardedSubagents?.length ? { forwardedSubagents: [...facts.forwardedSubagents] } : {}),
      ...(facts.heldAgentMessageCount ? { heldAgentMessageCount: facts.heldAgentMessageCount } : {}),
      ...(facts.networkDaemonIds?.length ? { networkDaemonIds: [...facts.networkDaemonIds] } : {}),
      ...(facts.pendingTaskSliceCount ? { pendingTaskSliceCount: facts.pendingTaskSliceCount } : {}),
      ...(facts.requiredTodoCount ? { requiredTodoCount: facts.requiredTodoCount } : {}),
      ...(facts.runsTaskSlice ? { runsTaskSlice: true } : {}),
      ...(facts.subagentsElsewhere?.length ? { subagentsElsewhere: [...facts.subagentsElsewhere] } : {}),
    },
    row: projectSidebarRow(entry) as WorkbenchThreadSidebarThreadRow,
  };
}
