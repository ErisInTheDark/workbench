/*
 * Exports:
 * - SidebarTier: the sections a home folder's members can sit in, top to bottom.
 * - SidebarTreeFolder/SidebarTreeItem/SidebarTree: placement as the sidebar draws it, home folders gathered in.
 * - deriveSidebarTree: gather each home folder into the active list at its highest member (a pinned one into the pinned list
 *   at its own spot, a snoozed one at the list's end); its own rows follow the active order, with its working and snoozed
 *   members in its own small sections.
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
  /** A home folder is a small active list of its own: in the active list, pinned at its top, or snoozed at its end. */
  anchor: "pinned" | "main" | "snoozed";
  /** Members drawn as the folder's own rows, in the active order (pinned members included). */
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

const looseKeys =(items: readonly WorkspaceThreadPlacementItem[]) => items.flatMap(item => item.kind === "thread" ? [item.key] : []);

/**
 * `listed` keeps only keys the sidebar shows (its selected projects); unlisted members never hold a folder's place.
 * `main` is the active order; a key also in `working` is tucked there, so it draws in a Working section, not main.
 */
export function deriveSidebarTree(placement: WorkspaceThreadPlacement, listed: (key: string) => boolean): SidebarTree {
  const tucked = new Set<string>(placement.working ?? []);
  const pinned = looseKeys(placement.pinned).filter(listed);
  const active = [...pinned, ...placement.main.filter(listed)];
  const snoozed = new Set<string>(looseKeys(placement.snoozed).filter(listed));
  const workingOnly = (placement.working ?? []).filter(key => listed(key) && !active.includes(key));
  const folders = (placement.homeFolders ?? []).flatMap((folder): SidebarTreeFolder[] => {
    const has = (key: string) => folder.keys.includes(key);
    const rows = active.filter(key => has(key) && !tucked.has(key));
    const working = [...active.filter(key => has(key) && tucked.has(key)), ...workingOnly.filter(has)];
    const sleeping = [...snoozed].filter(has);
    const anchor = folder.priority ?? "main";
    return rows.length + working.length + sleeping.length ? [{ kind: "homeFolder", folder, anchor, rows, working, snoozed: sleeping }] : [];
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
  const outside = (items: readonly WorkspaceThreadPlacementItem[]) => items.filter(item => item.kind === "folder" || !holder.has(item.key));
  const pinnedItems: SidebarTreeItem[] = outside(placement.pinned);
  // A folder pinned before another pinned folder waits for that one to land; any left waiting go last.
  let waiting = folders.filter(candidate => candidate.anchor === "pinned");
  const indexOf = (before: string) => pinnedItems.findIndex(item => item.kind === "homeFolder"
    ? HomeFolders.itemKey(item.folder.folderId) === before
    : item.kind === "thread" ? item.key === before : item.keys.includes(before));
  while (waiting.length) {
    const ready = waiting.filter(folder => {
      const before = folder.folder.pinnedBeforeKey;
      const target = before ? HomeFolders.folderIdOfItemKey(before) : null;
      return !target || !waiting.some(other => other.folder.folderId === target);
    });
    const placing = ready.length ? ready : waiting;
    for (const folder of placing) {
      const before = folder.folder.pinnedBeforeKey;
      const at = before ? indexOf(before) : -1;
      pinnedItems.splice(at < 0 ? pinnedItems.length : at, 0, folder);
    }
    waiting = waiting.filter(folder => !placing.includes(folder));
  }
  return {
    pinned: pinnedItems,
    main,
    working: (placement.working ?? []).filter(key => !holder.has(key)).map((key): WorkspaceThreadPlacementItem => ({ kind: "thread", key })),
    snoozed: outside(placement.snoozed),
  };
}
