/*
 * Exports:
 * - WORKBENCH_THREAD_DISPLAY_SECTIONS/WorkbenchThreadDisplaySection: manually ordered sidebar sections.
 * - WorkbenchThreadDisplayOrderSchema/WorkbenchThreadDisplayOrder: strict project-level user layout.
 * - getWorkbenchThreadDisplayKey/getWorkbenchThreadDisplaySection: stable row and section identity.
 * - normalizeWorkbenchThreadDisplayOrder/compareThreadSidebarEntries/sortThreadSidebarEntries/resolveWorkbenchThreadDisplayOrder: decode legacy state and resolve layered automatic plus user order.
 * - reconcileWorkbenchThreadDisplayOrder/moveWorkbenchThreadDisplayItem: validate, prune and move layout state.
 * - projectWorkbenchThreadDisplaySection: one section's entries in layout order.
 * - isWorkbenchThreadDisplayOrderEmpty: identify layouts that do not need persistence.
 */

// Ordering reads only list-rendering fields, so full entries and lean sidebar rows order identically.
import type { WorkbenchThreadSidebarRow as WorkbenchThreadSidebarEntry } from "./thread-sidebar-row.ts";
import { getWorkbenchGitArcClaimCounts } from "./thread-git-arc-counts.ts";
import {
  getThreadDisplayDraftKey,
  getThreadDisplayThreadKey,
  isThreadDisplayLayoutEmpty,
  moveThreadDisplayLayoutItem,
  normalizeThreadDisplayLayout,
  projectThreadDisplayLayoutSection,
  reconcileThreadDisplayLayout,
  ThreadDisplayLayoutSchema,
  type ThreadDisplayLayout,
  type ThreadDisplayLayoutEntry,
} from "./thread-display-layout.ts";

export const WORKBENCH_THREAD_DISPLAY_SECTIONS = ["pinned", "snoozed", "settled"] as const;
export type WorkbenchThreadDisplaySection = typeof WORKBENCH_THREAD_DISPLAY_SECTIONS[number];

enum ThreadSettleSort {
  Unsettled,
  Settled,
  Archived,
}

enum ThreadPrioritySort {
  Pinned,
  Normal,
  Snoozed,
}

enum ThreadClaimSort {
  HoldingClaims,
  NoClaims,
}

enum ThreadLifecycleSort {
  Draft,
  NeedsAttention,
  Working,
  Complete,
}

export const WorkbenchThreadDisplayOrderSchema = ThreadDisplayLayoutSchema;
export type WorkbenchThreadDisplayOrder = ThreadDisplayLayout;

export function getWorkbenchThreadDisplayKey(entry: WorkbenchThreadSidebarEntry) {
  return entry.entryKind === "draft"
    ? getThreadDisplayDraftKey(entry.draft.draftId)
    : getThreadDisplayThreadKey(entry.threadId);
}

export function getWorkbenchThreadDisplaySection(entry: WorkbenchThreadSidebarEntry): WorkbenchThreadDisplaySection | null {
  if (entry.entryKind === "subagent") return null;
  if (entry.metadata.archived) return null;
  if (entry.entryKind !== "draft" && entry.lifecycle.settled) return "settled";
  if (entry.metadata.snoozed) return "snoozed";
  return entry.metadata.pinned ? "pinned" : null;
}

export function normalizeWorkbenchThreadDisplayOrder(candidate: unknown): WorkbenchThreadDisplayOrder {
  return normalizeThreadDisplayLayout(candidate);
}

function threadSettleSort(entry: WorkbenchThreadSidebarEntry) {
  if (entry.entryKind === "thread" && entry.metadata.archived) return ThreadSettleSort.Archived;
  return entry.entryKind !== "draft" && entry.lifecycle.settled
    ? ThreadSettleSort.Settled
    : ThreadSettleSort.Unsettled;
}

function threadPrioritySort(entry: WorkbenchThreadSidebarEntry) {
  const snoozed = entry.entryKind !== "subagent" && entry.metadata.snoozed;
  if (snoozed) return ThreadPrioritySort.Snoozed;
  const pinned = entry.entryKind === "subagent" ? entry.forwarded : entry.metadata.pinned;
  return pinned ? ThreadPrioritySort.Pinned : ThreadPrioritySort.Normal;
}

function threadClaimSort(entry: WorkbenchThreadSidebarEntry) {
  return entry.entryKind !== "draft" && getWorkbenchGitArcClaimCounts(entry.gitArc).claimed > 0
    ? ThreadClaimSort.HoldingClaims
    : ThreadClaimSort.NoClaims;
}

function threadLifecycleSort(entry: WorkbenchThreadSidebarEntry) {
  if (entry.entryKind === "draft") return entry.draft.launching ? ThreadLifecycleSort.Working : ThreadLifecycleSort.Draft;
  if (entry.lifecycle.kind === "needsAttention") return ThreadLifecycleSort.NeedsAttention;
  if (entry.lifecycle.kind === "working") return ThreadLifecycleSort.Working;
  return ThreadLifecycleSort.Complete;
}

function threadTurnStartSort(entry: WorkbenchThreadSidebarEntry) {
  if (entry.entryKind === "draft") return entry.draft.createdAt;
  if (entry.entryKind === "thread") return entry.orderAt ?? entry.activityAt;
  return entry.createdAt;
}

function compareThreadIdentity(left: WorkbenchThreadSidebarEntry, right: WorkbenchThreadSidebarEntry) {
  return getWorkbenchThreadDisplayKey(left).localeCompare(getWorkbenchThreadDisplayKey(right));
}

export function compareThreadSidebarEntries(left: WorkbenchThreadSidebarEntry, right: WorkbenchThreadSidebarEntry) {
  return (
    threadSettleSort(left) - threadSettleSort(right)
    || threadPrioritySort(left) - threadPrioritySort(right)
    || threadClaimSort(left) - threadClaimSort(right)
    || threadLifecycleSort(left) - threadLifecycleSort(right)
    || threadTurnStartSort(right) - threadTurnStartSort(left)
    || compareThreadIdentity(left, right)
  );
}

export function sortThreadSidebarEntries<Entry extends WorkbenchThreadSidebarEntry>(entries: readonly Entry[]): Entry[] {
  return [...entries].sort(compareThreadSidebarEntries);
}

function projectLayoutEntries(entries: readonly WorkbenchThreadSidebarEntry[]) {
  const projected = entries.flatMap((entry): Array<{ entry: WorkbenchThreadSidebarEntry; layout: ThreadDisplayLayoutEntry }> => {
    const section = getWorkbenchThreadDisplaySection(entry);
    return section ? [{ entry, layout: { key: getWorkbenchThreadDisplayKey(entry), section } }] : [];
  });
  return {
    entries: projected.map(({ entry }) => entry),
    layoutEntries: projected.map(({ layout }) => layout),
  };
}

export function reconcileWorkbenchThreadDisplayOrder(
  naturallyOrderedEntries: readonly WorkbenchThreadSidebarEntry[],
  candidate: unknown,
): WorkbenchThreadDisplayOrder {
  return reconcileThreadDisplayLayout(projectLayoutEntries(naturallyOrderedEntries).layoutEntries, normalizeThreadDisplayLayout(candidate));
}

function resolveUserSortIndexes(
  naturallyOrderedEntries: readonly WorkbenchThreadSidebarEntry[],
  order: WorkbenchThreadDisplayOrder,
) {
  const projected = projectLayoutEntries(naturallyOrderedEntries);
  return new Map(WORKBENCH_THREAD_DISPLAY_SECTIONS.flatMap((section) => {
    if (!Object.keys(order[section] ?? {}).length) return [];
    const keys = projectThreadDisplayLayoutSection(projected.entries, projected.layoutEntries, order, section)
      .map(getWorkbenchThreadDisplayKey);
    return [[section, new Map(keys.map((key, index) => [key, index]))] as const];
  }));
}

function compareThreadUserSort(
  left: WorkbenchThreadSidebarEntry,
  right: WorkbenchThreadSidebarEntry,
  indexesBySection: ReturnType<typeof resolveUserSortIndexes>,
) {
  const leftSection = getWorkbenchThreadDisplaySection(left);
  if (!leftSection || leftSection !== getWorkbenchThreadDisplaySection(right)) return 0;
  const indexes = indexesBySection.get(leftSection);
  if (!indexes) return 0;
  return indexes.get(getWorkbenchThreadDisplayKey(left))! - indexes.get(getWorkbenchThreadDisplayKey(right))!;
}

export function resolveWorkbenchThreadDisplayOrder<Entry extends WorkbenchThreadSidebarEntry>(
  entries: readonly Entry[],
  candidate: unknown,
) {
  const naturallyOrderedEntries = sortThreadSidebarEntries(entries);
  const displayOrder = reconcileWorkbenchThreadDisplayOrder(naturallyOrderedEntries, candidate);
  const userSortIndexes = resolveUserSortIndexes(naturallyOrderedEntries, displayOrder);
  const orderedEntries = [...naturallyOrderedEntries].sort((left, right) => (
    threadSettleSort(left) - threadSettleSort(right)
    || compareThreadUserSort(left, right, userSortIndexes)
    || threadPrioritySort(left) - threadPrioritySort(right)
    || threadClaimSort(left) - threadClaimSort(right)
    || threadLifecycleSort(left) - threadLifecycleSort(right)
    || threadTurnStartSort(right) - threadTurnStartSort(left)
    || compareThreadIdentity(left, right)
  ));
  return { displayOrder, entries: orderedEntries };
}

export function projectWorkbenchThreadDisplaySection<Entry extends WorkbenchThreadSidebarEntry>(
  entries: readonly Entry[],
  candidate: unknown,
  section: WorkbenchThreadDisplaySection,
): Entry[] {
  const naturallyOrderedEntries = sortThreadSidebarEntries(entries);
  const projected = projectLayoutEntries(naturallyOrderedEntries);
  return projectThreadDisplayLayoutSection(
    projected.entries,
    projected.layoutEntries,
    normalizeThreadDisplayLayout(candidate),
    section,
  ) as Entry[];
}

export function moveWorkbenchThreadDisplayItem(
  naturallyOrderedEntries: readonly WorkbenchThreadSidebarEntry[],
  candidate: unknown,
  section: WorkbenchThreadDisplaySection,
  sourceKey: string,
  beforeKey: string | null,
): WorkbenchThreadDisplayOrder | null {
  return moveThreadDisplayLayoutItem(
    projectLayoutEntries(naturallyOrderedEntries).layoutEntries,
    candidate,
    section,
    sourceKey,
    beforeKey,
  );
}

export function isWorkbenchThreadDisplayOrderEmpty(candidate: unknown) {
  return isThreadDisplayLayoutEmpty(candidate);
}
