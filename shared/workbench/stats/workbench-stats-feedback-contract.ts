/*
 * Exports:
 * - WORKBENCH_FEEDBACK_CHANNELS/WorkbenchFeedbackChannelSchema/WorkbenchFeedbackChannel: who the friction is about, Workbench or the project.
 * - WORKBENCH_FEEDBACK_CATEGORIES/WorkbenchFeedbackCategorySchema/WorkbenchFeedbackCategory: kind of friction.
 * - WORKBENCH_FEEDBACK_TITLE_FALLBACK: presentation title for historical reports recorded before titles existed.
 * - WorkbenchFeedbackTitleSchema: bounded single-line report title.
 * - WorkbenchFeedbackReportSchema: bounded agent report text.
 * - WORKBENCH_FEEDBACK_SORTS/WorkbenchFeedbackSort: importance-first or newest-first ordering.
 * - WorkbenchFeedbackItemSchema/WorkbenchFeedbackItem: one report with its author, computed importance, merged thread ownership, and resolution or archive time.
 * - WORKBENCH_FEEDBACK_STATES/WorkbenchFeedbackStateSchema/WorkbenchFeedbackState/workbenchFeedbackState: open, resolved, or archived (set aside unresolved).
 * - WORKBENCH_RESOLVED_FEEDBACK_RETENTION_MS: how long a resolved or archived report stays readable before retention deletes it.
 * - WorkbenchStatsFeedbackSchema/WorkbenchStatsFeedback/EMPTY_WORKBENCH_STATS_FEEDBACK/WORKBENCH_STATS_FEEDBACK_ITEM_LIMIT: the stats view's open, recently resolved and recently archived feedback with cross-daemon ownership evidence; wb reports belong to the Workbench project.
 * - WorkbenchFeedbackRecord: trusted feedback write, stored against the project it is about.
 * - WorkbenchFeedbackReadRequest/WorkbenchFeedbackReadResponse/WORKBENCH_FEEDBACK_PAGE_SIZE: paged agent read.
 */
import { z } from "workbench-shared/schema";
import { ProviderKeySchema } from "../provider/provider-key.ts";
import type { ProjectId, WorkbenchThreadId } from "../identity.ts";
import type { WorkbenchClaimStatsRangeSchema } from "./workbench-stats-claims-contract.ts";

export const WORKBENCH_FEEDBACK_CHANNELS = ["wb", "project"] as const;
export const WorkbenchFeedbackChannelSchema = z.enum(WORKBENCH_FEEDBACK_CHANNELS);
export type WorkbenchFeedbackChannel = z.infer<typeof WorkbenchFeedbackChannelSchema>;

export const WORKBENCH_FEEDBACK_CATEGORIES = ["bug", "waste", "confusion", "opportunity"] as const;
export const WorkbenchFeedbackCategorySchema = z.enum(WORKBENCH_FEEDBACK_CATEGORIES);
export type WorkbenchFeedbackCategory = z.infer<typeof WorkbenchFeedbackCategorySchema>;

export const WORKBENCH_FEEDBACK_TITLE_FALLBACK = "Feedback report";
export const WorkbenchFeedbackTitleSchema = z.string().trim().min(1).max(120)
  .refine((value) => !/[\r\n]/u.test(value), "Title must be one line");
export const WorkbenchFeedbackReportSchema = z.string().trim().min(1).max(4_000);

export const WORKBENCH_FEEDBACK_SORTS = ["importance", "newest"] as const;
export type WorkbenchFeedbackSort = typeof WORKBENCH_FEEDBACK_SORTS[number];

const count = z.number().int().nonnegative();
const unit = z.number().finite().min(0).max(1);

export const WorkbenchFeedbackItemSchema = z.object({
  id: count,
  category: WorkbenchFeedbackCategorySchema,
  channel: WorkbenchFeedbackChannelSchema,
  createdAt: z.number().finite().nonnegative(),
  /** The daemon storing the report, once merged across machines; ids are only unique per daemon. */
  daemonId: z.string().min(1).nullish(),
  harness: ProviderKeySchema.nullable(),
  /** 0 to 1; how much the author's model and effort make this report worth reading. */
  importance: unit,
  model: z.string().max(200).nullable(),
  /** True once any connected daemon has a thread addressing this report. */
  owned: z.boolean().default(false),
  /** The project the report is about; project reports may target another project than the one filing them. */
  projectId: z.string().min(1),
  reasoningEffort: z.string().max(50).nullable(),
  report: z.string().max(4_000),
  /** When the report was resolved; null while it is open or archived. */
  resolvedAt: z.number().finite().nonnegative().nullable().default(null),
  /** When the report was archived, set aside unresolved; null while it is open or resolved. */
  archivedAt: z.number().finite().nonnegative().nullable().default(null),
  /** False when the author's model is missing from the trust registry and scored at its median. */
  scored: z.boolean(),
  /** Null once the authoring thread is gone. */
  threadId: z.string().min(1).nullable(),
  /** The authoring thread's project; null once the thread is gone or from servers predating it. */
  threadProjectId: z.string().min(1).nullable().default(null),
  // Old servers send the source thread title (up to 500 chars) here; keep either reload order readable.
  title: z.string().max(500).nullable().transform((value) => value?.trim().slice(0, 120) || WORKBENCH_FEEDBACK_TITLE_FALLBACK),
}).strict();
export type WorkbenchFeedbackItem = z.infer<typeof WorkbenchFeedbackItemSchema>;

export const WORKBENCH_FEEDBACK_STATES = ["open", "resolved", "archived"] as const;
export const WorkbenchFeedbackStateSchema = z.enum(WORKBENCH_FEEDBACK_STATES);
export type WorkbenchFeedbackState = z.infer<typeof WorkbenchFeedbackStateSchema>;

export function workbenchFeedbackState(item: Pick<WorkbenchFeedbackItem, "archivedAt" | "resolvedAt">): WorkbenchFeedbackState {
  return item.resolvedAt !== null ? "resolved" : item.archivedAt !== null ? "archived" : "open";
}

export const WORKBENCH_RESOLVED_FEEDBACK_RETENTION_MS = 7 * 86_400_000;

export const WORKBENCH_STATS_FEEDBACK_ITEM_LIMIT = 200;
export const WorkbenchStatsFeedbackSchema = z.object({
  /** Open reports per category. */
  counts: z.array(z.object({ category: WorkbenchFeedbackCategorySchema, count }).strict()).max(WORKBENCH_FEEDBACK_CATEGORIES.length),
  /** Open reports, most important first; viewers filter and reorder locally. */
  items: z.array(WorkbenchFeedbackItemSchema).max(WORKBENCH_STATS_FEEDBACK_ITEM_LIMIT),
  /** Thread attachments this daemon stores; the app merges these compound identities into each item's `owned` flag. */
  ownership: z.array(z.object({ daemonId: z.string().min(1), id: count }).strict()).default([]),
  /** Reports resolved within the retention window, in scope whatever the period, latest resolution first. */
  resolved: z.array(WorkbenchFeedbackItemSchema).max(WORKBENCH_STATS_FEEDBACK_ITEM_LIMIT).default([]),
  /** Reports archived within the retention window, like `resolved`, latest archive first. */
  archived: z.array(WorkbenchFeedbackItemSchema).max(WORKBENCH_STATS_FEEDBACK_ITEM_LIMIT).default([]),
  /** Open reports in scope and period. */
  total: count,
  /** The project wb reports belong to, so viewers can name reports filed elsewhere. */
  workbenchProjectId: z.string().min(1).nullable().default(null),
}).strict();
export type WorkbenchStatsFeedback = z.infer<typeof WorkbenchStatsFeedbackSchema>;
export const EMPTY_WORKBENCH_STATS_FEEDBACK: WorkbenchStatsFeedback = {
  archived: [], counts: [], items: [], ownership: [], resolved: [], total: 0, workbenchProjectId: null,
};

export interface WorkbenchFeedbackRecord {
  category: WorkbenchFeedbackCategory;
  channel: WorkbenchFeedbackChannel;
  harness: string;
  model: string | null;
  projectId: ProjectId;
  reasoningEffort: string | null;
  report: string;
  threadId: WorkbenchThreadId;
  title: string;
}

export const WORKBENCH_FEEDBACK_PAGE_SIZE = 20;
export interface WorkbenchFeedbackReadRequest {
  category: WorkbenchFeedbackCategory | null;
  channel: WorkbenchFeedbackChannel | null;
  page: number;
  /** Null reads every project; only wb-channel reads may span projects. */
  projectIds: readonly ProjectId[] | null;
  range: z.infer<typeof WorkbenchClaimStatsRangeSchema>;
  sort: WorkbenchFeedbackSort;
}
export interface WorkbenchFeedbackReadResponse {
  page: number;
  pages: number;
  rows: WorkbenchFeedbackItem[];
}
