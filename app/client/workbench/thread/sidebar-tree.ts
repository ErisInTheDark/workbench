/*
 * Exports:
 * - SidebarTier: the sections a home folder's members can sit in, top to bottom.
 * - SidebarTreeFolder/SidebarTreeItem/SidebarTree: placement as the sidebar draws it, home folders gathered in.
 * - deriveSidebarTree: gather each home folder into the active list at its highest member (a snoozed one at the list's
 *   end), or into the pinned list or Snoozed section at its own hand-ordered spot; its own rows follow the active order,
 *   with its working and snoozed members in its own small sections. Working threads asking the user something keep their
 *   active spot.
 * - folderTaskProjectIds: where a new task started from a folder may start, best first.
 */
import { HomeFolders } from "workbench-shared/workbench/thread/home-folders";
import type {
  WorkspaceThreadHomeFolder, WorkspaceThreadPlacement, WorkspaceThreadPlacementItem,
} from "workbench-shared/workbench/workspace/workspace-observation";

type PlacementKey = WorkspaceThreadPlacement["main"][number];

export const SIDEBAR_TIERS = ["pinned", "main", "working", "snoozed"] as const;
export type SidebarTier = typeof SIDEBAR_TIERS[number];

export interface SidebarTreeFolder {
  kind: "homeFolder";
  folder: WorkspaceThreadHomeFolder;
  /**
   * In the active list (`main`), parked at its end (`snoozed`), or at a hand-ordered spot in the pinned list or the
   * Snoozed section (`snoozedList`).
   */
  anchor: "pinned" | "main" | "snoozed" | "snoozedList";
  /** Members drawn as the folder's own rows: active ones in the active order, and in the Snoozed section snoozed ones first. */
  rows: PlacementKey[];
  /** Members tucked into Working or snoozed, drawn in the folder's own small sections. */
  working: PlacementKey[];
  snoozed: PlacementKey[];
}

export type SidebarTreeItem = WorkspaceThreadPlacementItem | SidebarTreeFolder;

export interface SidebarTree {
  pinned: SidebarTreeItem[];
  main: SidebarTreeItem[];
  working: SidebarTreeItem[];
  snoozed: SidebarTreeItem[];
}

const sectionKeys = (items: readonly WorkspaceThreadPlacementItem[]) => items.map(item => item.key);

/**
 * Places hand-ordered folders among a section's loose items. A folder sits before its `beforeKey`: another folder, a loose
 * item, or a thread now inside a folder, whose spot in `raw` (the section before gathering) then names the place. A
 * folder before another waiting folder waits for that one to land; positions nothing names go last.
 */
function placeHandOrdered(
  loose: readonly WorkspaceThreadPlacementItem[], raw: readonly PlacementKey[], folders: readonly SidebarTreeFolder[],
  holder: ReadonlyMap<string, SidebarTreeFolder>,
): SidebarTreeItem[] {
  const items: SidebarTreeItem[] = [...loose];
  const indexOfItem = (target: SidebarTreeItem | undefined) => target ? items.indexOf(target) : -1;
  const indexOf = (self: SidebarTreeFolder, before: string) => {
    const folderId = HomeFolders.folderIdOfItemKey(before);
    if (folderId) return items.findIndex(item => item.kind === "homeFolder" && item.folder.folderId === folderId);
    const at = raw.indexOf(before);
    if (at < 0) return indexOfItem(holder.get(before));
    for (const key of raw.slice(at)) {
      const folder = holder.get(key);
      if (!folder) return items.findIndex(item => item.kind === "thread" && item.key === key);
      if (folder !== self && items.includes(folder)) return items.indexOf(folder);
    }
    return -1;
  };
  const waitsOn = (folder: SidebarTreeFolder, others: readonly SidebarTreeFolder[]) => {
    const before = folder.folder.beforeKey;
    if (!before) return false;
    const target = HomeFolders.folderIdOfItemKey(before);
    return others.some(other => other !== folder && (target ? other.folder.folderId === target : holder.get(before) === other));
  };
  let waiting = [...folders];
  while (waiting.length) {
    const ready = waiting.filter(folder => !waitsOn(folder, waiting));
    const placing = ready.length ? ready : waiting;
    for (const folder of placing) {
      const before = folder.folder.beforeKey;
      const at = before ? indexOf(folder, before) : -1;
      items.splice(at < 0 ? items.length : at, 0, folder);
    }
    waiting = waiting.filter(folder => !placing.includes(folder));
  }
  return items;
}

/**
 * The projects a new task in a folder may start in, best first: the one its last launched task started in, then its
 * members' projects in folder order. `canStart` drops projects tasks never start in.
 */
export function folderTaskProjectIds(
  folder: WorkspaceThreadHomeFolder, memberProjectIds: readonly string[], canStart: (projectId: string) => boolean,
): string[] {
  return [...new Set([...folder.launchProjectId ? [folder.launchProjectId] : [], ...memberProjectIds])].filter(canStart);
}

/**
 * `listed` names keys the sidebar shows (its selected projects): a folder shows when any member is listed, and then shows
 * every member it has. `main` is the active order; a key also in `working` is tucked there, so it draws in a Working
 * section, not main, unless `asking` says a background questionnaire waits on the user: then it keeps its active spot.
 */
export function deriveSidebarTree(
  placement: WorkspaceThreadPlacement, listed: (key: string) => boolean, asking: (key: string) => boolean,
): SidebarTree {
  const activeOrder = new Set<string>(placement.main);
  const tucked = new Set<string>((placement.working ?? []).filter(key => !(activeOrder.has(key) && asking(key))));
  const active = [...sectionKeys(placement.pinned), ...placement.main];
  const snoozedKeys = sectionKeys(placement.snoozed);
  const workingOnly = (placement.working ?? []).filter(key => !active.includes(key));
  const folders = (placement.homeFolders ?? []).flatMap((folder): SidebarTreeFolder[] => {
    const has = (key: string) => folder.keys.includes(key);
    if (!folder.keys.some(key => listed(key) && (active.includes(key) || tucked.has(key) || snoozedKeys.includes(key)))) return [];
    const awake = active.filter(key => has(key) && !tucked.has(key));
    const working = [...active.filter(key => has(key) && tucked.has(key)), ...workingOnly.filter(has)];
    const sleeping = snoozedKeys.filter(has);
    const anchor = folder.priority ?? "main";
    // In the Snoozed section its snoozed members are its rows; a member that wakes stays in it.
    return [anchor === "snoozedList"
      ? { kind: "homeFolder", folder, anchor, rows: [...sleeping, ...awake], working, snoozed: [] }
      : { kind: "homeFolder", folder, anchor, rows: awake, working, snoozed: sleeping }];
  });
  const holder = new Map<string, SidebarTreeFolder>();
  for (const folder of folders) for (const key of [...folder.rows, ...folder.working, ...folder.snoozed]) holder.set(key, folder);
  // A folder sits at its highest member in the active order; one with no active member, or snoozed, closes the list.
  const placed = new Set<SidebarTreeFolder>(folders.filter(folder => folder.anchor !== "main"));
  const main: SidebarTreeItem[] = [];
  for (const key of placement.main) {
    const folder = holder.get(key);
    if (folder) {
      if (!placed.has(folder)) { placed.add(folder); main.push(folder); }
    } else if (!tucked.has(key)) main.push({ kind: "thread", key });
  }
  for (const folder of folders) if (!placed.has(folder)) main.push(folder);
  for (const folder of folders) if (folder.anchor === "snoozed") main.push(folder);
  const outside = (items: readonly WorkspaceThreadPlacementItem[]) => items.filter(item => !holder.has(item.key));
  const anchored = (anchor: SidebarTreeFolder["anchor"]) => folders.filter(folder => folder.anchor === anchor);
  return {
    pinned: placeHandOrdered(outside(placement.pinned), sectionKeys(placement.pinned), anchored("pinned"), holder),
    main,
    working: (placement.working ?? []).filter(key => tucked.has(key) && !holder.has(key))
      .map((key): WorkspaceThreadPlacementItem => ({ kind: "thread", key })),
    snoozed: placeHandOrdered(outside(placement.snoozed), snoozedKeys, anchored("snoozedList"), holder),
  };
}
