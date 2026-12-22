/*
 * Exports:
 * - HomeFolder: a folder of threads and drafts of any project, by member key; each member keeps its own section.
 * - homeFolderEditSchema/HomeFolderEditSchema/HomeFolderEdit: group, join, leave, rename, dissolve, pin or snooze a home folder,
 *   by any key schema.
 * - HomeFolders: the edit rules every owner shares (the app server's storage and browsers' instant edits), the item key
 *   pinned positions name a home folder by, the folder an item key names, browser edits in stored keys, and stored pinned
 *   positions as item keys.
 */
import { z } from "workbench-shared/schema";
import { FolderIdSchema, type FolderId } from "../identity.ts";
import { getThreadDisplayFolderKey, parseProjectQualifiedThreadDisplayKey } from "./thread-display-layout.ts";

export interface HomeFolder<Key extends string = string> {
  folderId: FolderId;
  title: string;
  keys: Key[];
  /** Pinned: sits in the pinned list before `pinnedBeforeKey`'s item (null: last). Snoozed: closes the active list. */
  priority?: "pinned" | "snoozed";
  pinnedBeforeKey?: string | null;
}

const title = z.string().trim().min(1).max(80);
/** Home folder edits naming members by `key`; browsers send placement keys, storage holds local keys. */
export function homeFolderEditSchema<Key extends z.ZodType<string>>(key: Key) {
  return z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("group"), folderId: z.uuid(), targetKey: key, sourceKey: key, title }).strict(),
    z.object({ kind: z.literal("join"), folderId: z.uuid(), sourceKey: key }).strict(),
    z.object({ kind: z.literal("leave"), sourceKey: key }).strict(),
    z.object({ kind: z.literal("dissolve"), folderId: z.uuid() }).strict(),
    /** Pin (before `beforeKey`'s pinned item, null: last), snooze, or return a folder to the active list. */
    z.object({
      kind: z.literal("priority"), folderId: z.uuid(), priority: z.enum(["pinned", "main", "snoozed"]),
      beforeKey: z.string().min(1).nullable().optional(),
    }).strict(),
    z.object({ kind: z.literal("rename"), folderId: z.uuid(), title }).strict(),
  ]);
}
export const HomeFolderEditSchema = homeFolderEditSchema(z.string().min(1));
export type HomeFolderEdit = z.infer<typeof HomeFolderEditSchema>;

const FOLDER_ITEM_PREFIX = "home-folder:";
const LOCAL_FOLDER_PREFIX = getThreadDisplayFolderKey(FolderIdSchema.parse("x")).slice(0, -1);

/** A home folder's key among sidebar items, as drop targets and pinned positions name it. */
function itemKey(folderId: string) {
  return `${FOLDER_ITEM_PREFIX}${folderId}`;
}

/** The folder a home folder item key names, or null for any other key. */
function folderIdOfItemKey(value: string) {
  return value.startsWith(FOLDER_ITEM_PREFIX) ? value.slice(FOLDER_ITEM_PREFIX.length) : null;
}

/** A pinned position as stored: a home folder by its local folder key, any other item by `localKey`. */
function storedPinnedKey(key: string, localKey: (key: string) => string | null) {
  const folderId = folderIdOfItemKey(key);
  return folderId ? getThreadDisplayFolderKey(FolderIdSchema.parse(folderId)) : localKey(key);
}

/** A stored pinned position as an item key: a home folder by its item key, any other item by `itemKeyOf`. */
function pinnedItemKey(stored: string, itemKeyOf: (key: string) => string | null) {
  return stored.startsWith(LOCAL_FOLDER_PREFIX) ? itemKey(stored.slice(LOCAL_FOLDER_PREFIX.length)) : itemKeyOf(stored);
}

/** An edit browsers name by project-qualified placement keys, in the local keys storage holds. */
function storedEdit(change: HomeFolderEdit): HomeFolderEdit {
  const local = (key: string) => {
    const parsed = parseProjectQualifiedThreadDisplayKey(key);
    if (!parsed) throw new Error("The home folder edit names no thread or draft.");
    return parsed.threadKey;
  };
  switch (change.kind) {
    case "group": return { ...change, targetKey: local(change.targetKey), sourceKey: local(change.sourceKey) };
    case "join":
    case "leave": return { ...change, sourceKey: local(change.sourceKey) };
    case "priority": return change.beforeKey ? { ...change, beforeKey: storedPinnedKey(change.beforeKey, local) } : change;
    case "dissolve":
    case "rename": return change;
  }
}

/** Applies one edit; a folder left with fewer than two members dissolves, and a member sits in one folder at most. */
function edit<Key extends string>(folders: readonly HomeFolder<Key>[], change: HomeFolderEdit, toKey: (value: string) => Key): HomeFolder<Key>[] {
  const without = (...removed: string[]) => folders.map(folder => ({ ...folder, keys: folder.keys.filter(candidate => !removed.includes(candidate)) }));
  const next = (() => {
    switch (change.kind) {
      case "group": return [...without(change.sourceKey, change.targetKey), {
        folderId: FolderIdSchema.parse(change.folderId), title: change.title.trim(),
        keys: [toKey(change.targetKey), toKey(change.sourceKey)],
      }];
      case "join": return folders.some(folder => folder.folderId === change.folderId)
        ? without(change.sourceKey).map(folder => folder.folderId === change.folderId
          ? { ...folder, keys: [...folder.keys, toKey(change.sourceKey)] } : folder)
        : [...folders];
      case "leave": return without(change.sourceKey);
      case "dissolve": return folders.filter(folder => folder.folderId !== change.folderId);
      case "rename": return folders.map(folder => folder.folderId === change.folderId ? { ...folder, title: change.title.trim() } : folder);
      case "priority": return folders.map(folder => {
        if (folder.folderId !== change.folderId) return folder;
        const { priority: _priority, pinnedBeforeKey: _before, ...rest } = folder;
        return change.priority === "main" ? rest
          : change.priority === "snoozed" ? { ...rest, priority: "snoozed" as const }
            : { ...rest, priority: "pinned" as const, pinnedBeforeKey: change.beforeKey ?? null };
      });
    }
  })();
  return next.filter(folder => folder.keys.length >= 2);
}

export const HomeFolders = { edit, folderIdOfItemKey, itemKey, pinnedItemKey, storedEdit };
