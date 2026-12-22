/*
 * Exports:
 * - SidebarPlacementSection: a placement list a key can live in.
 * - SidebarPlacementPosition: where an item lands: section, optional folder, and the key it lands before.
 * - SidebarPlacement: pure edits over the app server's combined placement (locate, remove, insert, move, natural-order
 *   insert, working tuck, folder create/rename, home folder edits and lookup) and `adopt`, which moves keys to their position
 *   in another placement.
 */
import type { FolderId } from "workbench-shared/workbench/identity";
import { HomeFolders } from "workbench-shared/workbench/thread/home-folders";
import type { WorkspaceHomeFolderIntent } from "workbench-shared/workbench/workspace/workspace-commands";
import type {
  WorkspaceThreadHomeFolder, WorkspaceThreadPlacement, WorkspaceThreadPlacementItem,
} from "workbench-shared/workbench/workspace/workspace-observation";
import { getWorkbenchHomeFolderKey } from "workbench-shared/workbench/thread/home-thread-display-order";
import { CanonicalThreadDisplayKeySchema, parseProjectQualifiedThreadDisplayKey } from "workbench-shared/workbench/thread/thread-display-layout";
import { compareThreadSidebarEntries } from "workbench-shared/workbench/thread/thread-display-order";
import type { WorkbenchThreadSidebarRow } from "workbench-shared/workbench/thread/thread-sidebar-row";

type Placement = WorkspaceThreadPlacement;
type Item = WorkspaceThreadPlacementItem;
type FolderItem = Extract<Item, { kind: "folder" }>;

const KEY_SECTIONS = ["main", "working", "archived"] as const;
const ITEM_SECTIONS = ["pinned", "snoozed", "settled"] as const;
type KeySection = typeof KEY_SECTIONS[number];
type ItemSection = typeof ITEM_SECTIONS[number];
export type SidebarPlacementSection = KeySection | ItemSection;

export interface SidebarPlacementPosition {
  section: SidebarPlacementSection;
  folderId?: FolderId | null;
  /** A thread or folder key in the destination container; null appends. */
  beforeKey?: string | null;
}

const isKeySection = (section: SidebarPlacementSection): section is KeySection =>
  (KEY_SECTIONS as readonly string[]).includes(section);

function folderKey(item: FolderItem) {
  return getWorkbenchHomeFolderKey(item.projectId, item.folder.folderId) as string;
}

function itemKeys(item: Item): readonly string[] {
  return item.kind === "thread" ? [item.key] : item.keys;
}

function itemKey(item: Item) {
  return item.kind === "thread" ? item.key : folderKey(item);
}

function localKey(key: string) {
  return parseProjectQualifiedThreadDisplayKey(key)?.threadKey ?? key;
}

function withFolderKeys(item: FolderItem, keys: string[]): FolderItem | null {
  if (!keys.length) return null;
  return { ...item, keys, folder: { ...item.folder, threadKeys: keys.map(localKey) as FolderItem["folder"]["threadKeys"] } };
}

function sectionItems(placement: Placement, section: ItemSection) {
  return placement[section];
}

function keySectionKeys(placement: Placement, section: KeySection) {
  return section === "working" ? placement.working ?? [] : placement[section];
}

function withKeySection(placement: Placement, section: KeySection, keys: string[]): Placement {
  return { ...placement, [section]: keys };
}

/** Where a thread key sits: its section, its folder, and its index in that container. */
function locate(placement: Placement, key: string) {
  for (const section of KEY_SECTIONS) {
    const index = keySectionKeys(placement, section).indexOf(key);
    if (index >= 0) return { section, folderId: null, index } as const;
  }
  for (const section of ITEM_SECTIONS) {
    const items = sectionItems(placement, section);
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      if (item.kind === "thread" && item.key === key) return { section, folderId: null, index } as const;
      if (item.kind === "folder") {
        const inner = item.keys.indexOf(key);
        if (inner >= 0) return { section, folderId: item.folder.folderId, index: inner } as const;
      }
    }
  }
  return null;
}

function locateFolder(placement: Placement, folderId: FolderId) {
  for (const section of ITEM_SECTIONS) {
    const index = sectionItems(placement, section).findIndex(item => item.kind === "folder" && item.folder.folderId === folderId);
    if (index >= 0) return { section, index };
  }
  return null;
}

function remove(placement: Placement, key: string): Placement {
  const location = locate(placement, key);
  if (!location) return placement;
  if (isKeySection(location.section)) {
    return withKeySection(placement, location.section, keySectionKeys(placement, location.section).filter(candidate => candidate !== key));
  }
  const section = location.section;
  const items = sectionItems(placement, section).flatMap((item): Item[] => {
    if (item.kind === "thread") return item.key === key ? [] : [item];
    if (!item.keys.includes(key)) return [item];
    const kept = withFolderKeys(item, item.keys.filter(candidate => candidate !== key));
    return kept ? [kept] : [];
  });
  return { ...placement, [section]: items, ...(section === "settled" && placement.settledCount
    ? { settledCount: placement.settledCount - 1 } : {}) };
}

/** Removes a whole top-level item (a thread or a folder block) by its key. */
function removeItem(placement: Placement, key: string): { placement: Placement; item: Item | null } {
  for (const section of ITEM_SECTIONS) {
    const items = sectionItems(placement, section);
    const index = items.findIndex(item => itemKey(item) === key);
    if (index >= 0) return { placement: { ...placement, [section]: items.filter((_item, at) => at !== index) }, item: items[index]! };
  }
  if (!locate(placement, key)) return { placement, item: null };
  return { placement: remove(placement, key), item: { kind: "thread", key } };
}

function insertAt<Value>(values: readonly Value[], value: Value, index: number) {
  return [...values.slice(0, index), value, ...values.slice(index)];
}

function insertItem(placement: Placement, item: Item, position: SidebarPlacementPosition): Placement {
  const { section, beforeKey = null, folderId = null } = position;
  if (isKeySection(section)) {
    const keys = keySectionKeys(placement, section);
    const additions = itemKeys(item).filter(key => !keys.includes(key));
    const index = beforeKey ? keys.indexOf(beforeKey) : -1;
    return withKeySection(placement, section, index < 0 ? [...keys, ...additions]
      : [...keys.slice(0, index), ...additions, ...keys.slice(index)]);
  }
  const items = sectionItems(placement, section);
  const counted = section === "settled" && placement.settledCount !== undefined
    ? { settledCount: placement.settledCount + itemKeys(item).length } : {};
  if (folderId && item.kind === "thread") {
    const folderIndex = items.findIndex(candidate => candidate.kind === "folder" && candidate.folder.folderId === folderId);
    const folder = items[folderIndex];
    if (folder?.kind === "folder") {
      const at = beforeKey ? folder.keys.indexOf(beforeKey) : -1;
      const keys = at < 0 ? [...folder.keys, item.key] : insertAt(folder.keys, item.key, at);
      const next = withFolderKeys(folder, keys)!;
      return { ...placement, [section]: items.map((candidate, index) => index === folderIndex ? next : candidate), ...counted };
    }
  }
  const at = beforeKey ? items.findIndex(candidate => itemKey(candidate) === beforeKey || itemKeys(candidate).includes(beforeKey)) : -1;
  const placed = item.kind === "folder" ? { ...item, folder: { ...item.folder, section } } : item;
  return { ...placement, [section]: at < 0 ? [...items, placed] : insertAt(items, placed, at), ...counted };
}

function insert(placement: Placement, key: string, position: SidebarPlacementPosition): Placement {
  return insertItem(remove(placement, key), { kind: "thread", key }, position);
}

/** Moves a thread key or a folder block (by folder key) to a position. */
function move(placement: Placement, key: string, position: SidebarPlacementPosition): Placement {
  if (position.beforeKey === key) return placement;
  const taken = removeItem(placement, key);
  return taken.item ? insertItem(taken.placement, taken.item, position) : placement;
}

/**
 * Inserts a key at the position the server's natural order gives it among the section's loose threads whose rows are
 * known; folders keep their places. A close guess: saved layouts can place it elsewhere once the server answers.
 */
function insertNatural(
  placement: Placement, key: string, section: SidebarPlacementSection,
  rows: ReadonlyMap<string, WorkbenchThreadSidebarRow>,
): Placement {
  const row = rows.get(key);
  const without = remove(placement, key);
  if (!row) return insertItem(without, { kind: "thread", key }, { section });
  const candidates = isKeySection(section) ? keySectionKeys(without, section)
    : sectionItems(without, section).flatMap(item => item.kind === "thread" ? [item.key] : []);
  const beforeKey = candidates.find(candidate => {
    const other = rows.get(candidate);
    return other ? compareThreadSidebarEntries(row, other) < 0 : false;
  }) ?? null;
  return insertItem(without, { kind: "thread", key }, { section, beforeKey });
}

/**
 * Tucks a key into `working` at its natural spot, or untucks it, leaving its other place alone: a thread tucked for its
 * turn keeps its `main` spot.
 */
function tuck(placement: Placement, key: string, tucked: boolean, rows: ReadonlyMap<string, WorkbenchThreadSidebarRow>): Placement {
  const working = (placement.working ?? []).filter(candidate => candidate !== key);
  const row = rows.get(key);
  if (!tucked) return { ...placement, working };
  const at = row ? working.findIndex(candidate => {
    const other = rows.get(candidate);
    return other ? compareThreadSidebarEntries(row, other) < 0 : false;
  }) : -1;
  return { ...placement, working: at < 0 ? [...working, key] : insertAt(working, key, at) };
}

function createFolder(placement: Placement, input: {
  folderId: FolderId; projectId: string; targetKey: string; title: string;
}): Placement {
  const location = locate(placement, input.targetKey);
  if (!location || location.folderId || isKeySection(location.section)) return placement;
  const section = location.section;
  const folder: FolderItem = {
    kind: "folder", projectId: input.projectId, keys: [input.targetKey],
    folder: {
      folderId: input.folderId, section, title: input.title,
      threadKeys: [localKey(input.targetKey)] as FolderItem["folder"]["threadKeys"],
    },
  };
  return {
    ...placement,
    [section]: sectionItems(placement, section).map(item => item.kind === "thread" && item.key === input.targetKey ? folder : item),
  };
}

function renameFolder(placement: Placement, folderId: FolderId | string, title: string): Placement {
  const trimmed = title.trim();
  if (!trimmed) return placement;
  const rename = (items: readonly Item[]) => items.map(item => item.kind === "folder" && item.folder.folderId === folderId
    ? { ...item, folder: { ...item.folder, title: trimmed } } : item);
  return { ...placement, pinned: rename(placement.pinned), snoozed: rename(placement.snoozed), settled: rename(placement.settled) };
}

/** A home folder edit by the rules the app server stores it with, predicted over placement keys. */
function editHomeFolders(placement: Placement, intent: WorkspaceHomeFolderIntent): Placement {
  return { ...placement, homeFolders: HomeFolders.edit(placement.homeFolders ?? [], intent, key => CanonicalThreadDisplayKeySchema.parse(key)) };
}

/** The home folder holding a thread key, if any. */
function homeFolderOf(placement: Placement | undefined, key: string): WorkspaceThreadHomeFolder | null {
  return placement?.homeFolders?.find(folder => folder.keys.includes(key as WorkspaceThreadHomeFolder["keys"][number])) ?? null;
}

/**
 * Moves each key to where `source` places it, landing before the first of its following `source` neighbours that
 * `target` also holds, so the rest of `target` stays as it was. Keys `source` lacks leave `target`.
 */
function adopt(target: Placement, source: Placement, keys: readonly string[]): Placement {
  let next = target;
  for (const key of keys) {
    next = remove(next, key);
    const location = locate(source, key);
    if (!location) continue;
    if (isKeySection(location.section)) {
      const following = keySectionKeys(source, location.section).slice(location.index + 1);
      const beforeKey = following.find(candidate => locate(next, candidate)?.section === location.section) ?? null;
      next = insertItem(next, { kind: "thread", key }, { section: location.section, beforeKey });
      continue;
    }
    const section = location.section;
    const items = sectionItems(source, section);
    if (location.folderId) {
      const folder = items.find((item): item is FolderItem => item.kind === "folder" && item.folder.folderId === location.folderId)!;
      if (locateFolder(next, location.folderId)) {
        const beforeKey = folder.keys.slice(location.index + 1).find(candidate => locate(next, candidate)?.folderId === location.folderId) ?? null;
        next = insertItem(next, { kind: "thread", key }, { section, folderId: location.folderId, beforeKey });
        continue;
      }
      const at = items.indexOf(folder);
      const beforeKey = items.slice(at + 1).map(itemKey).find(candidate => topLevel(next, section).includes(candidate)) ?? null;
      next = insertItem(next, withFolderKeys(folder, [key])!, { section, beforeKey });
      continue;
    }
    const beforeKey = items.slice(location.index + 1).map(itemKey).find(candidate => topLevel(next, section).includes(candidate)) ?? null;
    next = insertItem(next, { kind: "thread", key }, { section, beforeKey });
  }
  return {
    ...next, ...(source.settledCount !== undefined ? { settledCount: source.settledCount } : {}),
    ...(source.homeFolders ? { homeFolders: source.homeFolders } : {}),
  };
}

function topLevel(placement: Placement, section: ItemSection) {
  return sectionItems(placement, section).map(itemKey);
}
/** Every thread key the placement lists. */
function keys(placement: Placement) {
  return [
    ...KEY_SECTIONS.flatMap(section => keySectionKeys(placement, section)),
    ...ITEM_SECTIONS.flatMap(section => sectionItems(placement, section).flatMap(itemKeys)),
  ];
}

function sectionOf(placement: Placement | undefined, key: string): SidebarPlacementSection | null {
  return placement ? locate(placement, key)?.section ?? null : null;
}

/**
 * Whether the item after `key` (a thread key, or a folder block's key) in its container is `beforeKey`, or a folder
 * holding it; a null `beforeKey` asks whether `key` is last.
 */
function precedes(placement: Placement | undefined, key: string, beforeKey: string | null) {
  if (!placement) return false;
  const nextItem = (): Item | null | undefined => {
    for (const section of ITEM_SECTIONS) {
      const items = sectionItems(placement, section);
      const at = items.findIndex(item => itemKey(item) === key);
      if (at >= 0) return items[at + 1] ?? null;
    }
    const location = locate(placement, key);
    if (!location) return undefined;
    if (isKeySection(location.section)) {
      const next = keySectionKeys(placement, location.section)[location.index + 1];
      return next ? { kind: "thread", key: next } : null;
    }
    const items = sectionItems(placement, location.section);
    if (location.folderId) {
      const folder = items.find((item): item is FolderItem => item.kind === "folder" && item.folder.folderId === location.folderId);
      const next = folder?.keys[location.index + 1];
      return next ? { kind: "thread", key: next } : null;
    }
    return items[location.index + 1] ?? null;
  };
  const next = nextItem();
  if (next === undefined) return false;
  if (!beforeKey) return next === null;
  return Boolean(next && (itemKey(next) === beforeKey || itemKeys(next).includes(beforeKey)));
}

export const SidebarPlacement = {
  adopt, createFolder, editHomeFolders, homeFolderOf, insert, insertNatural, keys, locate, move, precedes, remove, renameFolder, sectionOf,
  tuck,
};
