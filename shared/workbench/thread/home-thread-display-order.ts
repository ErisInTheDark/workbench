/*
 * Exports:
 * - WorkbenchHomeThreadDisplayOrderSchema/WorkbenchHomeThreadDisplayOrder: folder-free, project-qualified home order.
 * - WorkbenchHomeThreadEntry/WorkbenchHomeThreadDisplayItem/WorkbenchHomeThreadList: qualified rows, folder blocks, and list sections.
 * - normalizeWorkbenchHomeThreadDisplayOrder: conform persisted home layout.
 * - getWorkbenchHomeThreadKey/getWorkbenchHomeFolderKey: qualify thread and folder identities.
 * - resolveWorkbenchHomeThreadSectionKeys: flatten ordered section membership.
 * - projectWorkbenchHomeThreadList: combine project sidebars with project-owned folders and a separate archived tail.
 * - WorkbenchHomeThreadSequences/projectWorkbenchHomeThreadSections: the same sections from fully placed sequences, in linear time.
 * - partitionSnoozedThreadItems: separate working rows from sleeping folders without changing saved placement.
 * - moveWorkbenchHomeThreadDisplayItem: move a qualified thread block.
 * - replaceWorkbenchHomeThreadDisplayMember/removeWorkbenchHomeThreadDisplayMember: replace or remove home membership.
 * - removeWorkbenchThreadFromProjectFolder: remove project-owned folder membership separately.
 */

import { ThreadDisplayKeySchema, type FolderId, type ProjectThreadDisplayKey } from "../identity.ts";
import {
  getProjectQualifiedThreadDisplayKey,
  getThreadDisplayFolderKey,
  mergeThreadDisplaySequence,
  normalizeThreadDisplayLayout,
  projectThreadDisplayLayoutSection,
  reconcileThreadDisplayLayout,
  removeThreadDisplayLayoutMember,
  snapshotThreadDisplayKeys,
  type ThreadDisplayFolder,
  type ThreadDisplayLayoutEntry,
} from "./thread-display-layout.ts";
import {
  getWorkbenchThreadDisplayKey,
  getWorkbenchThreadDisplaySection,
  sortThreadSidebarEntries,
  type WorkbenchThreadDisplayOrder,
  type WorkbenchThreadDisplaySection,
} from "./thread-display-order.ts";
import {
  getThreadSidebarGroup,
  WorkbenchHomeThreadDisplayOrderSchema,
  type WorkbenchHomeThreadDisplayOrder,
} from "./thread-state.ts";
import type { WorkbenchThreadSidebarRow } from "./thread-sidebar-row.ts";

// Home ordering reads only list-rendering fields.
type WorkbenchThreadSidebarEntry = WorkbenchThreadSidebarRow;

type HomeThreadSources = {
  projects: readonly {
    projectId: string;
    entries: readonly WorkbenchThreadSidebarEntry[];
    displayOrder?: WorkbenchThreadDisplayOrder;
  }[];
};

export { WorkbenchHomeThreadDisplayOrderSchema };
export type { WorkbenchHomeThreadDisplayOrder };

/** Each section's qualified keys in placement order, every one placed. */
export type WorkbenchHomeThreadSequences = Partial<Record<WorkbenchThreadDisplaySection, readonly ProjectThreadDisplayKey[]>>;

export interface WorkbenchHomeThreadEntry {
  entry: Exclude<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }>;
  projectId: string;
  threadKey: ProjectThreadDisplayKey;
}

export type WorkbenchHomeThreadDisplayItem =
  | { entry: WorkbenchHomeThreadEntry; itemKind: "thread"; threadKeys: [ProjectThreadDisplayKey] }
  | {
    entries: WorkbenchHomeThreadEntry[];
    folder: ThreadDisplayFolder;
    itemKind: "folder";
    projectId: string;
    threadKeys: ProjectThreadDisplayKey[];
  };

export interface WorkbenchHomeThreadList {
  archivedEntries: WorkbenchHomeThreadEntry[];
  displayOrder: WorkbenchHomeThreadDisplayOrder;
  mainEntries: WorkbenchHomeThreadEntry[];
  pinnedItems: WorkbenchHomeThreadDisplayItem[];
  settledItems: WorkbenchHomeThreadDisplayItem[];
  snoozedItems: WorkbenchHomeThreadDisplayItem[];
}

export function partitionSnoozedThreadItems(items: readonly WorkbenchHomeThreadDisplayItem[]) {
  const workingEntries: WorkbenchHomeThreadEntry[] = [];
  const snoozedItems: WorkbenchHomeThreadDisplayItem[] = [];
  for (const item of items) {
    const sleeping = (item.itemKind === "folder" ? item.entries : [item.entry]).filter(entry => {
      if (entry.entry.entryKind === "thread" && entry.entry.lifecycle.kind === "working") {
        workingEntries.push(entry);
        return false;
      }
      return true;
    });
    if (!sleeping.length) continue;
    snoozedItems.push(item.itemKind === "folder"
      ? { ...item, entries: sleeping, threadKeys: sleeping.map(entry => entry.threadKey) }
      : item);
  }
  return { workingEntries, snoozedItems };
}

export function normalizeWorkbenchHomeThreadDisplayOrder(candidate: unknown): WorkbenchHomeThreadDisplayOrder {
  const parsed = WorkbenchHomeThreadDisplayOrderSchema.safeParse(candidate);
  if (!parsed.success) return {};
  const { folders: _folders, ...order } = normalizeThreadDisplayLayout(parsed.data);
  return order;
}

export function getWorkbenchHomeThreadKey(projectId: string, entry: WorkbenchThreadSidebarRow) {
  return getProjectQualifiedThreadDisplayKey(projectId, getWorkbenchThreadDisplayKey(entry));
}

export function getWorkbenchHomeFolderKey(projectId: string, folderId: FolderId) {
  return getProjectQualifiedThreadDisplayKey(projectId, getThreadDisplayFolderKey(folderId));
}

function collectHomeEntries(sidebars: HomeThreadSources) {
  const naturallyOrdered = sortThreadSidebarEntries(sidebars.projects.flatMap((sidebar) => sidebar.entries));
  const entriesByIdentity = new Map(sidebars.projects.flatMap((sidebar) => sidebar.entries.map((entry) => [
    entry,
    {
      projectId: sidebar.projectId,
      threadKey: getWorkbenchHomeThreadKey(sidebar.projectId, entry),
    },
  ] as const)));
  return naturallyOrdered.flatMap((entry) => {
    const projected = entriesByIdentity.get(entry);
    if (!projected || entry.entryKind === "subagent" || getThreadSidebarGroup(entry) === "hidden") return [];
    return [{ ...projected, entry } satisfies WorkbenchHomeThreadEntry];
  });
}

function layoutEntries(entries: readonly WorkbenchHomeThreadEntry[]) {
  return entries.flatMap(({ entry, threadKey }): ThreadDisplayLayoutEntry[] => {
    const section = getWorkbenchThreadDisplaySection(entry);
    return section ? [{ key: threadKey, section }] : [];
  });
}

function folderLookup(sidebars: HomeThreadSources) {
  return new Map(sidebars.projects.flatMap((sidebar) => (sidebar.displayOrder?.folders ?? []).map((folder) => [
    getWorkbenchHomeFolderKey(sidebar.projectId, folder.folderId),
    { folder, projectId: sidebar.projectId, sidebar },
  ] as const)));
}

function collapseProjectFolders(
  orderedEntries: readonly WorkbenchHomeThreadEntry[],
  sidebars: HomeThreadSources,
): WorkbenchHomeThreadDisplayItem[] {
  const folders = folderLookup(sidebars);
  const folderByMember = new Map<string, ReturnType<typeof folders.get>>();
  for (const value of folders.values()) {
    for (const localThreadKey of value!.folder.threadKeys) {
      folderByMember.set(getProjectQualifiedThreadDisplayKey(value!.projectId, ThreadDisplayKeySchema.parse(localThreadKey)), value);
    }
  }
  const entriesByKey = new Map(orderedEntries.map((entry) => [entry.threadKey, entry]));
  const emittedFolders = new Set<string>();
  return orderedEntries.flatMap((entry): WorkbenchHomeThreadDisplayItem[] => {
    const owner = folderByMember.get(entry.threadKey);
    if (!owner) return [{ entry, itemKind: "thread", threadKeys: [entry.threadKey] }];
    const folderKey = getWorkbenchHomeFolderKey(owner.projectId, owner.folder.folderId);
    if (emittedFolders.has(folderKey)) return [];
    emittedFolders.add(folderKey);
    const entries = owner.folder.threadKeys.flatMap((localThreadKey) => {
      const member = entriesByKey.get(getProjectQualifiedThreadDisplayKey(owner.projectId, ThreadDisplayKeySchema.parse(localThreadKey)));
      return member ? [member] : [];
    });
    return entries.length ? [{
      entries,
      folder: owner.folder,
      itemKind: "folder",
      projectId: owner.projectId,
      threadKeys: entries.map(({ threadKey }) => threadKey),
    }] : [];
  });
}

/** One section's entries, naturally ordered, as the home order arranges them. */
type HomeSectionOrder = (
  projected: readonly WorkbenchHomeThreadEntry[],
  section: WorkbenchThreadDisplaySection,
) => WorkbenchHomeThreadEntry[];

function projectHomeSections(
  sidebars: HomeThreadSources,
  entries: readonly WorkbenchHomeThreadEntry[],
  order: HomeSectionOrder,
): Omit<WorkbenchHomeThreadList, "displayOrder"> {
  const section = (name: WorkbenchThreadDisplaySection) => collapseProjectFolders(
    order(entries.filter(({ entry }) => getWorkbenchThreadDisplaySection(entry) === name), name),
    sidebars,
  );
  return {
    archivedEntries: entries.filter(({ entry }) => getThreadSidebarGroup(entry) === "archived"),
    mainEntries: entries.filter(({ entry }) => getThreadSidebarGroup(entry) === "main"),
    pinnedItems: section("pinned"),
    settledItems: section("settled"),
    snoozedItems: section("snoozed"),
  };
}

export function projectWorkbenchHomeThreadList(
  sidebars: HomeThreadSources,
  candidate: unknown,
): WorkbenchHomeThreadList {
  const entries = collectHomeEntries(sidebars);
  const { folders: _folders, ...displayOrder } = reconcileThreadDisplayLayout(
    layoutEntries(entries),
    normalizeWorkbenchHomeThreadDisplayOrder(candidate),
    { preserveMissing: true },
  );
  return {
    displayOrder,
    ...projectHomeSections(sidebars, entries, (projected, section) => projectThreadDisplayLayoutSection(
      projected,
      layoutEntries(projected),
      displayOrder,
      section,
      { preserveMissing: true },
    ).flatMap((item) => item.itemKind === "thread" ? [item.entry] : item.entries)),
  };
}

/**
 * The same sections from an order whose every member is placed, as the app's own layout is, without building the
 * quadratic layout snapshot only moves need.
 */
export function projectWorkbenchHomeThreadSections(
  sidebars: HomeThreadSources,
  sequences: WorkbenchHomeThreadSequences,
): Omit<WorkbenchHomeThreadList, "displayOrder"> {
  return projectHomeSections(sidebars, collectHomeEntries(sidebars), (projected, section) => {
    const byKey = new Map(projected.map((entry) => [entry.threadKey, entry]));
    return mergeThreadDisplaySequence(projected.map(({ threadKey }) => threadKey), sequences[section] ?? [])
      .map((key) => byKey.get(key)!);
  });
}

function orderedSectionKeys<Key extends string>(
  entries: readonly ThreadDisplayLayoutEntry<Key>[],
  candidate: unknown,
  section: WorkbenchThreadDisplaySection,
) {
  return projectThreadDisplayLayoutSection(
    entries,
    entries,
    normalizeThreadDisplayLayout(candidate),
    section,
    { preserveMissing: true },
  ).flatMap((item) => item.itemKind === "thread" ? [item.entry.key] : item.entries.map(({ key }) => key));
}

export function resolveWorkbenchHomeThreadSectionKeys<Key extends string>(
  entries: readonly ThreadDisplayLayoutEntry<Key>[],
  candidate: unknown,
  section: WorkbenchThreadDisplaySection,
) {
  return orderedSectionKeys(entries, candidate, section);
}

export function moveWorkbenchHomeThreadDisplayItem(
  entries: readonly ThreadDisplayLayoutEntry[],
  candidate: unknown,
  section: WorkbenchThreadDisplaySection,
  sourceKeys: readonly string[],
  beforeKey: string | null,
): WorkbenchHomeThreadDisplayOrder | null {
  const uniqueSourceKeys = [...new Set(sourceKeys)];
  if (!uniqueSourceKeys.length || (beforeKey && uniqueSourceKeys.includes(beforeKey))) return null;
  const entrySections = new Map(entries.map((entry) => [entry.key, entry.section]));
  if (uniqueSourceKeys.some((key) => entrySections.get(key) !== section)) return null;
  if (beforeKey && entrySections.get(beforeKey) !== section) return null;
  const current = orderedSectionKeys(entries, candidate, section);
  const sourceSet = new Set(uniqueSourceKeys);
  if (uniqueSourceKeys.some((key) => !current.includes(key))) return null;
  const remaining = current.filter((key) => !sourceSet.has(key));
  const insertionIndex = beforeKey === null ? remaining.length : remaining.indexOf(beforeKey);
  if (insertionIndex < 0) return null;
  remaining.splice(insertionIndex, 0, ...uniqueSourceKeys);
  const normalized = normalizeWorkbenchHomeThreadDisplayOrder(candidate);
  const positionedKeys = new Set([
    ...Object.keys(normalized[section] ?? {}),
    ...uniqueSourceKeys,
  ]);
  return normalizeWorkbenchHomeThreadDisplayOrder({
    ...normalized,
    [section]: snapshotThreadDisplayKeys(remaining, positionedKeys),
  });
}

export function replaceWorkbenchHomeThreadDisplayMember(
  candidate: unknown,
  sourceKey: string,
  replacementKey: string,
): WorkbenchHomeThreadDisplayOrder {
  if (sourceKey === replacementKey) return normalizeWorkbenchHomeThreadDisplayOrder(candidate);
  const order = normalizeWorkbenchHomeThreadDisplayOrder(candidate);
  const replace = (key: string) => key === sourceKey ? replacementKey : key;
  return normalizeWorkbenchHomeThreadDisplayOrder(Object.fromEntries(Object.entries(order).map(([section, positions]) => [
    section,
    Object.fromEntries(Object.entries(positions ?? {}).map(([key, position]) => [
      replace(key),
      {
        above: position.above.map(replace),
        below: position.below.map(replace),
      },
    ])),
  ])));
}

export function removeWorkbenchHomeThreadDisplayMember(candidate: unknown, sourceKey: string) {
  return normalizeWorkbenchHomeThreadDisplayOrder(removeThreadDisplayLayoutMember(candidate, sourceKey));
}

export function removeWorkbenchThreadFromProjectFolder(
  candidate: unknown,
  sourceKey: string,
): WorkbenchThreadDisplayOrder {
  const order = normalizeThreadDisplayLayout(candidate);
  const folders = (order.folders ?? []).flatMap((folder) => {
    const threadKeys = folder.threadKeys.filter((key) => key !== sourceKey);
    return threadKeys.length ? [{ ...folder, threadKeys }] : [];
  });
  return { ...order, ...(folders.length ? { folders } : { folders: undefined }) };
}
