/*
 * Exports:
 * - SidebarPlacementSection: a placement list a key can live in.
 * - SidebarPlacementPosition: where a thread lands: section and the key it lands before.
 * - SidebarPlacement: pure edits over the app server's combined placement (locate, remove, insert, move, natural-order
 *   insert, working tuck, home folder edits and lookup) and `adopt`, which moves keys to their position in another
 *   placement.
 */
import { HomeFolders } from "workbench-shared/workbench/thread/home-folders";
import type { WorkspaceHomeFolderIntent } from "workbench-shared/workbench/workspace/workspace-commands";
import type {
  WorkspaceThreadHomeFolder, WorkspaceThreadPlacement, WorkspaceThreadPlacementItem,
} from "workbench-shared/workbench/workspace/workspace-observation";
import { CanonicalThreadDisplayKeySchema } from "workbench-shared/workbench/thread/thread-display-layout";
import { compareThreadSidebarEntries } from "workbench-shared/workbench/thread/thread-display-order";
import type { WorkbenchThreadSidebarRow } from "workbench-shared/workbench/thread/thread-sidebar-row";

type Placement = WorkspaceThreadPlacement;
type Item = WorkspaceThreadPlacementItem;

const KEY_SECTIONS = ["main", "working", "archived"] as const;
const ITEM_SECTIONS = ["pinned", "snoozed", "settled"] as const;
type KeySection = typeof KEY_SECTIONS[number];
type ItemSection = typeof ITEM_SECTIONS[number];
export type SidebarPlacementSection = KeySection | ItemSection;

export interface SidebarPlacementPosition {
  section: SidebarPlacementSection;
  /** A thread key in the destination section; null appends. */
  beforeKey?: string | null;
}

const isKeySection = (section: SidebarPlacementSection): section is KeySection =>
  (KEY_SECTIONS as readonly string[]).includes(section);

function sectionKeys(placement: Placement, section: SidebarPlacementSection): readonly string[] {
  if (section === "working") return placement.working ?? [];
  return isKeySection(section) ? placement[section] : placement[section].map(item => item.key);
}

function withSectionKeys(placement: Placement, section: SidebarPlacementSection, keys: readonly string[]): Placement {
  return { ...placement, [section]: isKeySection(section) ? [...keys] : keys.map((key): Item => ({ kind: "thread", key })) };
}

/** Where a thread key sits: its section and its index there. */
function locate(placement: Placement, key: string) {
  for (const section of [...KEY_SECTIONS, ...ITEM_SECTIONS]) {
    const index = sectionKeys(placement, section).indexOf(key);
    if (index >= 0) return { section, index } as const;
  }
  return null;
}

function remove(placement: Placement, key: string): Placement {
  const location = locate(placement, key);
  if (!location) return placement;
  const next = withSectionKeys(placement, location.section, sectionKeys(placement, location.section).filter(candidate => candidate !== key));
  return location.section === "settled" && placement.settledCount ? { ...next, settledCount: placement.settledCount - 1 } : next;
}

function insertAt<Value>(values: readonly Value[], value: Value, index: number) {
  return [...values.slice(0, index), value, ...values.slice(index)];
}

function insertKey(placement: Placement, key: string, { section, beforeKey = null }: SidebarPlacementPosition): Placement {
  const keys = sectionKeys(placement, section);
  if (keys.includes(key)) return placement;
  const index = beforeKey ? keys.indexOf(beforeKey) : -1;
  const next = withSectionKeys(placement, section, index < 0 ? [...keys, key] : insertAt(keys, key, index));
  return section === "settled" && placement.settledCount !== undefined ? { ...next, settledCount: placement.settledCount + 1 } : next;
}

function insert(placement: Placement, key: string, position: SidebarPlacementPosition): Placement {
  return insertKey(remove(placement, key), key, position);
}

function move(placement: Placement, key: string, position: SidebarPlacementPosition): Placement {
  if (position.beforeKey === key || !locate(placement, key)) return placement;
  return insert(placement, key, position);
}

/**
 * Inserts a key at the position the server's natural order gives it among the section's threads whose rows are known.
 * A close guess: saved layouts can place it elsewhere once the server answers.
 */
function insertNatural(
  placement: Placement, key: string, section: SidebarPlacementSection,
  rows: ReadonlyMap<string, WorkbenchThreadSidebarRow>,
): Placement {
  const row = rows.get(key);
  const without = remove(placement, key);
  if (!row) return insertKey(without, key, { section });
  const beforeKey = sectionKeys(without, section).find(candidate => {
    const other = rows.get(candidate);
    return other ? compareThreadSidebarEntries(row, other) < 0 : false;
  }) ?? null;
  return insertKey(without, key, { section, beforeKey });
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
    const following = sectionKeys(source, location.section).slice(location.index + 1);
    const beforeKey = following.find(candidate => locate(next, candidate)?.section === location.section) ?? null;
    next = insertKey(next, key, { section: location.section, beforeKey });
  }
  return {
    ...next, ...(source.settledCount !== undefined ? { settledCount: source.settledCount } : {}),
    ...(source.homeFolders ? { homeFolders: source.homeFolders } : {}),
  };
}

/** Every thread key the placement lists. */
function keys(placement: Placement) {
  return [...KEY_SECTIONS, ...ITEM_SECTIONS].flatMap(section => sectionKeys(placement, section));
}

function sectionOf(placement: Placement | undefined, key: string): SidebarPlacementSection | null {
  return placement ? locate(placement, key)?.section ?? null : null;
}

/** Whether the key after `key` in its section is `beforeKey`; a null `beforeKey` asks whether `key` is last. */
function precedes(placement: Placement | undefined, key: string, beforeKey: string | null) {
  const location = placement ? locate(placement, key) : null;
  if (!placement || !location) return false;
  const next = sectionKeys(placement, location.section)[location.index + 1] ?? null;
  return next === beforeKey;
}

export const SidebarPlacement = {
  adopt, editHomeFolders, homeFolderOf, insert, insertNatural, keys, locate, move, precedes, remove, sectionOf, tuck,
};
