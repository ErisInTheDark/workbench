/*
 * Exports:
 * - HOME_FOLDER_PRIORITIES/HomeFolderPriority: where a home folder sits outside its automatic active spot.
 * - HomeFolder: a folder of threads and drafts of any project, by member key; each member keeps its own section.
 * - homeFolderEditSchema/HomeFolderEditSchema/HomeFolderEdit: group, join, leave, rename, dissolve or place a home folder,
 *   by any key schema.
 * - HomeFolders: the edit rules every owner shares (the app server's storage and browsers' instant edits), the item key
 *   positions name a home folder by, the folder an item key names, whether a place is hand-ordered, browser edits in
 *   stored keys, and stored positions as item keys.
 */
import { z } from "workbench-shared/schema";
import { FolderIdSchema, type FolderId, type LogicalProjectId } from "../identity.ts";
import { canonicalThreadDisplayKey, parseProjectQualifiedThreadDisplayKey } from "./thread-display-layout.ts";

/**
 * `pinned`: hand-ordered in the pinned list. `snoozed`: parked at the end of the active list. `snoozedList`: hand-ordered
 * in the Snoozed section. Absent: in the active list at its highest member.
 */
export const HOME_FOLDER_PRIORITIES = ["pinned", "snoozed", "snoozedList"] as const;
export type HomeFolderPriority = typeof HOME_FOLDER_PRIORITIES[number];
const HAND_ORDERED: readonly HomeFolderPriority[] = ["pinned", "snoozedList"];

export interface HomeFolder<Key extends string = string> {
  folderId: FolderId;
  title: string;
  keys: Key[];
  priority?: HomeFolderPriority;
  /** A hand-ordered folder sits before this item's spot in its list, its own members included (null: last). */
  beforeKey?: string | null;
  /** The logical project its last launched draft started in; a new task in the folder starts there. */
  launchProjectId?: LogicalProjectId;
}

const title = z.string().trim().min(1).max(80);
const beforeKey = z.string().min(1).nullable().optional();
/** Home folder edits naming members by `key`; browsers send placement keys, storage holds local keys. */
export function homeFolderEditSchema<Key extends z.ZodType<string>>(key: Key) {
  return z.discriminatedUnion("kind", [
    /** `priority`/`beforeKey`: a folder made inside the Snoozed section lands at that spot. */
    z.object({
      kind: z.literal("group"), folderId: z.uuid(), targetKey: key, sourceKey: key, title,
      priority: z.literal("snoozedList").optional(), beforeKey,
    }).strict(),
    z.object({ kind: z.literal("join"), folderId: z.uuid(), sourceKey: key }).strict(),
    z.object({ kind: z.literal("leave"), sourceKey: key }).strict(),
    z.object({ kind: z.literal("dissolve"), folderId: z.uuid() }).strict(),
    /** Place a folder; `beforeKey` positions a hand-ordered one in its list (null: last). */
    z.object({
      kind: z.literal("priority"), folderId: z.uuid(), priority: z.enum(["main", ...HOME_FOLDER_PRIORITIES]), beforeKey,
    }).strict(),
    z.object({ kind: z.literal("rename"), folderId: z.uuid(), title }).strict(),
  ]);
}
export const HomeFolderEditSchema = homeFolderEditSchema(z.string().min(1));
export type HomeFolderEdit = z.infer<typeof HomeFolderEditSchema>;

const FOLDER_ITEM_PREFIX = "home-folder:";
const STORED_FOLDER_PREFIX = "folder:";

/** A home folder's key among sidebar items, as drop targets and positions name it. */
function itemKey(folderId: string) {
  return `${FOLDER_ITEM_PREFIX}${folderId}`;
}

/** The folder a home folder item key names, or null for any other key. */
function folderIdOfItemKey(value: string) {
  return value.startsWith(FOLDER_ITEM_PREFIX) ? value.slice(FOLDER_ITEM_PREFIX.length) : null;
}

/**
 * A position as stored: a home folder as `folder:<id>`, any other item by `localKey`. Folder keys split off first: the
 * legacy key reader would take `home-folder:<id>` for a provider-keyed thread.
 */
function storedBeforeKey(key: string, localKey: (key: string) => string) {
  const folderId = folderIdOfItemKey(key);
  return folderId ? `${STORED_FOLDER_PREFIX}${FolderIdSchema.parse(folderId)}` : localKey(key);
}

/** A stored position as an item key: a home folder by its item key, any other item by `itemKeyOf`. */
function beforeItemKey(stored: string, itemKeyOf: (key: string) => string | null) {
  return stored.startsWith(STORED_FOLDER_PREFIX)
    ? itemKey(stored.slice(STORED_FOLDER_PREFIX.length))
    : itemKeyOf(canonicalThreadDisplayKey(stored));
}

/** An edit browsers name by project-qualified placement keys, in the local keys storage holds. */
function storedEdit(change: HomeFolderEdit): HomeFolderEdit {
  const local = (key: string) => {
    const parsed = parseProjectQualifiedThreadDisplayKey(key);
    if (!parsed) throw new Error("The home folder edit names no thread or draft.");
    return canonicalThreadDisplayKey(parsed.threadKey);
  };
  const position = (key: string | null | undefined) => key ? { beforeKey: storedBeforeKey(key, local) } : {};
  switch (change.kind) {
    case "group": return {
      ...change, targetKey: local(change.targetKey), sourceKey: local(change.sourceKey), ...position(change.beforeKey),
    };
    case "join":
    case "leave": return { ...change, sourceKey: local(change.sourceKey) };
    case "priority": return { ...change, ...position(change.beforeKey) };
    case "dissolve":
    case "rename": return change;
  }
}

/** Whether a place is hand-ordered, so a folder there keeps a position. */
function isHandOrdered(priority: HomeFolderPriority | undefined) {
  return Boolean(priority && HAND_ORDERED.includes(priority));
}

function placed<Key extends string>(folder: HomeFolder<Key>, priority: HomeFolderPriority | "main", before: string | null | undefined): HomeFolder<Key> {
  const { priority: _priority, beforeKey: _before, ...rest } = folder;
  if (priority === "main") return rest;
  return isHandOrdered(priority) ? { ...rest, priority, beforeKey: before ?? null } : { ...rest, priority };
}

/** Applies one edit; a folder left with fewer than two members dissolves, and a member sits in one folder at most. */
function edit<Key extends string>(folders: readonly HomeFolder<Key>[], change: HomeFolderEdit, toKey: (value: string) => Key): HomeFolder<Key>[] {
  const without = (...removed: string[]) => folders.map(folder => ({ ...folder, keys: folder.keys.filter(candidate => !removed.includes(candidate)) }));
  const next = (() => {
    switch (change.kind) {
      case "group": {
        const made: HomeFolder<Key> = {
          folderId: FolderIdSchema.parse(change.folderId), title: change.title.trim(),
          keys: [toKey(change.targetKey), toKey(change.sourceKey)],
        };
        return [...without(change.sourceKey, change.targetKey), change.priority ? placed(made, change.priority, change.beforeKey) : made];
      }
      case "join": return folders.some(folder => folder.folderId === change.folderId)
        ? without(change.sourceKey).map(folder => folder.folderId === change.folderId
          ? { ...folder, keys: [...folder.keys, toKey(change.sourceKey)] } : folder)
        : [...folders];
      case "leave": return without(change.sourceKey);
      case "dissolve": return folders.filter(folder => folder.folderId !== change.folderId);
      case "rename": return folders.map(folder => folder.folderId === change.folderId ? { ...folder, title: change.title.trim() } : folder);
      case "priority": return folders.map(folder => folder.folderId === change.folderId
        ? placed(folder, change.priority, change.beforeKey) : folder);
    }
  })();
  return next.filter(folder => folder.keys.length >= 2);
}

export const HomeFolders = { beforeItemKey, edit, folderIdOfItemKey, isHandOrdered, itemKey, storedEdit };
