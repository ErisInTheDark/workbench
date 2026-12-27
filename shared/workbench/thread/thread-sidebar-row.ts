/*
 * Exports:
 * - WorkbenchSidebarGitArcSchema/WorkbenchSidebarGitArc: re-exported lean Git work for sidebar rows.
 * - WorkbenchSidebarGitArcPlanSchema/WorkbenchSidebarGitArcPlan: an inactive plan's checkpoint and scope size (paths from older daemons).
 * - WorkbenchSidebarSubagentClaimsSchema/WorkbenchSidebarSubagentClaims: a parent's direct subagents holding active claims.
 * - WorkbenchThreadSidebarRowVersionSchema: the row version older browsers still request; rows no longer differ by it.
 * - WorkbenchThreadSidebarRowSchema/WorkbenchThreadSidebarRow: lean list-rendering row; per-thread detail rides the thread observation.
 * - WorkbenchThreadSidebarThreadRowSchema/WorkbenchThreadSidebarThreadRow: the lean row of a provider thread or subagent.
 * - WorkbenchThreadSidebarRowSnapshotSchema/WorkbenchThreadSidebarRowSnapshot: one project's unarchived rows plus its archived count.
 * - WorkbenchProjectThreadRowSidebars: client store collection of row snapshots.
 * - projectSidebarRow: strip a full entry (or re-project a row) to its lean row.
 * - forwardedAskingAncestors: threads below which a forwarded subagent needs the user, at any depth, here or elsewhere.
 * - projectSidebarRowSnapshot: lean rows for one project's sidebar: no archived threads and no subagents, whose active
 *   claims fold onto their parents and whose forwarded attention, at any depth here or elsewhere, folds onto the top row.
 * - sidebarRowKey: stable row identity shared by every delta hop.
 * - coarseActivity: ten-second activity timestamps for observations.
 */
import { z } from "workbench-shared/schema";
import {
  fromLegacySidebarEntry, projectWorkbenchSidebarGitArc, settleWorkbenchQuestionnaireWait, WorkbenchSidebarGitArcSchema, WorkbenchThreadSidebarEntryVariants,
  type WorkbenchThreadSidebarEntry, WorkbenchThreadSidebarSnapshotSchema, type WorkbenchThreadSidebarSnapshot,
} from "./thread-state";
import { getWorkbenchGitArcClaimCounts, getWorkbenchGitArcPlanScopeCount } from "./thread-git-arc-counts";
import { getThreadDisplayDraftKey, getThreadDisplayThreadKey } from "./thread-display-layout";
import { areDeeplyEqual } from "../deep-equality";
import { WorkbenchThreadIdSchema } from "../identity";

export { WorkbenchSidebarGitArcSchema, type WorkbenchSidebarGitArc } from "./thread-state";
const commit = z.string().regex(/^[a-f0-9]{40,64}$/u);
const count = z.number().int().nonnegative().optional();
/** Older daemons send paths instead of counts; rows accept both and read them through the thread-git-arc-counts accessors. */
const paths = z.array(z.string().min(1)).optional();
export const WorkbenchSidebarGitArcPlanSchema = z.object({ checkpointCommit: commit, scopeCount: count, scopePaths: paths }).strict();
export type WorkbenchSidebarGitArcPlan = z.infer<typeof WorkbenchSidebarGitArcPlanSchema>;
/** Subagents live in their parent's thread tabs, never as sidebar rows, so the parent row carries what its badge needs. */
export const WorkbenchSidebarSubagentClaimsSchema = z.array(z.object({
  threadId: WorkbenchThreadIdSchema, parentThreadId: WorkbenchThreadIdSchema, name: z.string(), title: z.string(),
  directSubagentIndex: z.number().int().nonnegative(), claimCount: count, claimedPaths: paths,
}).strict());
export type WorkbenchSidebarSubagentClaims = z.infer<typeof WorkbenchSidebarSubagentClaimsSchema>;

const heavy = { previousTitles: true, gitArc: true, gitArcPlan: true, gitCommitHistory: true, profile: true } as const;
const lean = {
  gitArc: WorkbenchSidebarGitArcSchema.nullable().optional(),
  gitArcPlan: WorkbenchSidebarGitArcPlanSchema.nullable().optional(),
  /** Older daemons still send it; current rows leave live facts to thread summaries. */
  compacting: z.boolean().optional(),
};
/** Older browsers still ask for row version 2; rows no longer differ by version. */
export const WorkbenchThreadSidebarRowVersionSchema = z.literal(2);
const ThreadRowSchema = WorkbenchThreadSidebarEntryVariants.thread.omit(heavy)
  .extend({
    ...lean, subagentClaims: WorkbenchSidebarSubagentClaimsSchema.optional(),
    /** A forwarded subagent below this row, at any depth, needs attention, so the row stays in the active list while it works. */
    forwardedAttention: z.literal(true).optional(),
  }).strict()
  .transform(settleWorkbenchQuestionnaireWait);
const SubagentRowSchema = WorkbenchThreadSidebarEntryVariants.subagent.omit(heavy).extend(lean).strict()
  .transform(settleWorkbenchQuestionnaireWait);
export const WorkbenchThreadSidebarRowSchema = z.preprocess(fromLegacySidebarEntry, z.discriminatedUnion("entryKind", [
  WorkbenchThreadSidebarEntryVariants.draft, ThreadRowSchema, SubagentRowSchema,
]));
export type WorkbenchThreadSidebarRow = z.infer<typeof WorkbenchThreadSidebarRowSchema>;
/** A provider thread's or subagent's lean row; drafts have no thread of their own. */
export const WorkbenchThreadSidebarThreadRowSchema = z.preprocess(fromLegacySidebarEntry, z.discriminatedUnion("entryKind", [ThreadRowSchema, SubagentRowSchema]));
export type WorkbenchThreadSidebarThreadRow = z.infer<typeof WorkbenchThreadSidebarThreadRowSchema>;

export const WorkbenchThreadSidebarRowSnapshotSchema = WorkbenchThreadSidebarSnapshotSchema.extend({
  entries: z.array(WorkbenchThreadSidebarRowSchema),
  archivedCount: z.number().int().nonnegative().optional(),
}).strict();
export type WorkbenchThreadSidebarRowSnapshot = z.infer<typeof WorkbenchThreadSidebarRowSnapshotSchema>;
export type WorkbenchProjectThreadRowSidebars = { projects: WorkbenchThreadSidebarRowSnapshot[] };

type RowSource = WorkbenchThreadSidebarEntry | WorkbenchThreadSidebarRow;

export function sidebarRowKey(row: RowSource) {
  return row.entryKind === "draft"
    ? getThreadDisplayDraftKey(row.draft.draftId)
    : getThreadDisplayThreadKey(row.threadId);
}

// Null and absent mean the same for these; storage reads yield null while in-memory rewrites omit them,
// so rows canonicalise to absent or the same row would flip between the two on every refresh.
const nullableOptional = ["pendingQuestionnaire", "gitArc", "gitArcPlan"] as const;
/** Observations carry activity to whole seconds, so a burst of agent items inside one second is one tick. */
/**
 * Labels read "just now" until 45s and then whole minutes, so per-second activity only cost one push per active
 * thread per second across every observation; ten seconds keeps labels exact at a tenth of the traffic.
 */
const ACTIVITY_GRANULARITY_MS = 10_000;
export const coarseActivity = (ms: number) => ms - ms % ACTIVITY_GRANULARITY_MS;

const isLean = (entry: Exclude<RowSource, { entryKind: "draft" }>) => entry.activityAt % 1_000 === 0
  && !("previousTitles" in entry) && !("gitCommitHistory" in entry) && !("profile" in entry) && !(entry.gitArc && "intentName" in entry.gitArc)
  && !(entry.gitArcPlan && "intentName" in entry.gitArcPlan)
  && nullableOptional.every(field => !(field in entry) || entry[field] !== null)
  && !("compacting" in entry);

/**
 * Entries are replaced, never mutated, so each one's lean row is built once; every publish re-projects whole sidebars,
 * and a row that keeps its identity lets keyed observation diffs skip it without a deep compare.
 */
const leanRows = new WeakMap<object, WorkbenchThreadSidebarRow>();

/** Idempotent and identity-preserving: an already-lean row is returned as-is, so keyed diffs short-circuit. */
export function projectSidebarRow(entry: RowSource): WorkbenchThreadSidebarRow {
  if (entry.entryKind === "draft") return entry;
  if (isLean(entry)) return entry;
  let row = leanRows.get(entry);
  if (!row) leanRows.set(entry, row = leanRow(entry));
  return row;
}

function leanRow(entry: Exclude<RowSource, { entryKind: "draft" }>): WorkbenchThreadSidebarRow {
  const {
    previousTitles: _titles, gitArc, gitArcPlan, gitCommitHistory: _commits, profile: _profile,
    pendingQuestionnaire, compacting: _compacting, ...rest
  } = entry as Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }> & { compacting?: boolean };
  // dxlint-ignore es-no-unnecessary-type-assertion -- tsc needs it, dxlint #779
  return {
    ...rest,
    activityAt: coarseActivity(rest.activityAt),
    ...(pendingQuestionnaire ? { pendingQuestionnaire } : {}),
    ...(gitArc ? { gitArc: projectWorkbenchSidebarGitArc(gitArc) } : {}),
    ...(gitArcPlan ? { gitArcPlan: { checkpointCommit: gitArcPlan.checkpointCommit, scopeCount: getWorkbenchGitArcPlanScopeCount(gitArcPlan) } } : {}),
  } as WorkbenchThreadSidebarRow;
}

/** What a parent row carries for its subagents, which never list as rows of their own. */
interface SubagentFold {
  subagentClaims?: WorkbenchSidebarSubagentClaims;
  forwardedAttention?: true;
}

/**
 * Threads below which a forwarded, unsettled subagent needs the user, at any depth: ancestors of such subagents among
 * `entries`, plus each of `askingElsewhere` (threads whose forwarded descendant in another folder or on another daemon asks)
 * and its ancestors.
 */
export function forwardedAskingAncestors(entries: readonly RowSource[], askingElsewhere: ReadonlySet<string>) {
  const subagents = new Map<string, Extract<RowSource, { entryKind: "subagent" }>>();
  for (const entry of entries) if (entry.entryKind === "subagent") subagents.set(entry.threadId, entry);
  const asking = new Set<string>();
  const markFrom = (threadId: string | undefined) => {
    for (let id = threadId; id !== undefined && !asking.has(id); id = subagents.get(id)?.parentThreadId) asking.add(id);
  };
  for (const id of askingElsewhere) markFrom(id);
  for (const entry of subagents.values()) {
    if (entry.forwarded && !entry.lifecycle.settled && entry.lifecycle.kind === "needsAttention") markFrom(entry.parentThreadId);
  }
  return asking;
}

/**
 * Direct subagents' active claims per parent, plus rows a forwarded descendant needing the user keeps active; null when
 * there is nothing to fold (an already-folded snapshot re-projects as it is).
 */
function subagentFoldsByParent(entries: readonly RowSource[], askingElsewhere: ReadonlySet<string>) {
  if (!askingElsewhere.size && !entries.some(entry => entry.entryKind === "subagent")) return null;
  const folds = new Map<string, SubagentFold>();
  for (const threadId of forwardedAskingAncestors(entries, askingElsewhere)) folds.set(threadId, { forwardedAttention: true });
  for (const entry of entries) {
    if (entry.entryKind !== "subagent" || entry.gitArc?.phase !== "active") continue;
    const fold = folds.get(entry.parentThreadId) ?? {};
    (fold.subagentClaims ??= []).push({
      threadId: entry.threadId, parentThreadId: entry.parentThreadId, name: entry.name, title: entry.title,
      directSubagentIndex: entry.directSubagentIndex, claimCount: getWorkbenchGitArcClaimCounts(entry.gitArc).claimed,
    });
    folds.set(entry.parentThreadId, fold);
  }
  return folds;
}

/** The last fold applied to each lean row, so an unchanged fold keeps returning the same folded row. */
const foldedRows = new WeakMap<object, { fold: SubagentFold; row: WorkbenchThreadSidebarRow }>();

function withSubagentFold(row: WorkbenchThreadSidebarRow, fold: SubagentFold = {}) {
  if (row.entryKind !== "thread") return row;
  const { subagentClaims, forwardedAttention, ...rest } = row;
  if (areDeeplyEqual({ subagentClaims, forwardedAttention }, {
    subagentClaims: fold.subagentClaims, forwardedAttention: fold.forwardedAttention,
  })) return row;
  const held = foldedRows.get(row);
  if (held && areDeeplyEqual(held.fold, fold)) return held.row;
  const folded = { ...rest, ...fold };
  foldedRows.set(row, { fold, row: folded });
  return folded;
}

const NONE_ASKING: ReadonlySet<string> = new Set();

/** `askingElsewhere`: parents whose forwarded child in another folder or on another daemon needs the user. */
export function projectSidebarRowSnapshot(
  snapshot: WorkbenchThreadSidebarSnapshot | WorkbenchThreadSidebarRowSnapshot,
  askingElsewhere: ReadonlySet<string> = NONE_ASKING,
): WorkbenchThreadSidebarRowSnapshot {
  const archived = new Set(snapshot.entries.flatMap(entry => entry.entryKind === "thread" && entry.metadata.archived ? [entry.threadId] : []));
  const folds = subagentFoldsByParent(snapshot.entries, askingElsewhere);
  let unchanged = true;
  const entries = snapshot.entries.flatMap(entry => {
    if (entry.entryKind === "subagent" || (entry.entryKind === "thread" && entry.metadata.archived)) {
      unchanged = false;
      return [];
    }
    const lean = projectSidebarRow(entry);
    const row = folds && lean.entryKind === "thread" ? withSubagentFold(lean, folds.get(lean.threadId)) : lean;
    if (row !== entry) unchanged = false;
    return [row];
  });
  const previous = "archivedCount" in snapshot ? snapshot.archivedCount ?? 0 : 0;
  if (unchanged && "archivedCount" in snapshot) return snapshot as WorkbenchThreadSidebarRowSnapshot;
  return { ...snapshot, entries, archivedCount: previous + archived.size };
}
