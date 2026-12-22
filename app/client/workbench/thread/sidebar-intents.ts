/*
 * Exports:
 * - SidebarIntentInput/SidebarThreadAction: a user-caused sidebar change, as the mutation that causes it describes it.
 * - SidebarIntent: one resolved change: the keys and sections it positions, its row and placement predictions, and
 *   when the server listing reflects it or another change wins.
 * - resolveSidebarIntent: resolve an input against the current server listing; null when nothing it names is listed.
 */
import type { WorkbenchControls, WorkbenchLogicalThreadRow, WorkbenchThreadListing } from "workbench-shared/types";
import { FolderIdSchema, ThreadDisplayKeySchema, type FolderId } from "workbench-shared/workbench/identity";
import { getProjectQualifiedThreadDisplayKey } from "workbench-shared/workbench/thread/thread-display-layout";
import { getWorkbenchHomeFolderKey, getWorkbenchHomeThreadKey } from "workbench-shared/workbench/thread/home-thread-display-order";
import {
  getThreadSidebarGroup, isThreadTuckedForTurn, reduceWorkbenchThreadLifecycle, withWorkbenchThreadLifecycle,
} from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchThreadSidebarRow } from "workbench-shared/workbench/thread/thread-sidebar-row";
import type { z } from "workbench-shared/schema";
import type { WorkspaceHomeFolderIntent, WorkspaceHomeLayoutIntent, WorkspaceThreadActionSchema } from "workbench-shared/workbench/workspace/workspace-commands";
import type { WorkspaceThreadMember, WorkspaceThreadPlacement } from "workbench-shared/workbench/workspace/workspace-observation";
import { SidebarPlacement, type SidebarPlacementSection } from "./sidebar-placement-edits";

type Placement = WorkspaceThreadPlacement;
type Row = WorkbenchThreadSidebarRow;
type ThreadRow = Extract<Row, { entryKind: "thread" }>;
export type SidebarThreadAction = z.infer<typeof WorkspaceThreadActionSchema>["intent"];
type ThreadAction = SidebarThreadAction;
type ProjectLayoutIntent = Parameters<WorkbenchControls["updatePresentationProjectLayout"]>[1];

export type SidebarIntentInput =
  | { kind: "thread"; threadId: string; action: ThreadAction }
  | { kind: "draftPriority"; draftId: string; pinned: boolean; snoozed: boolean }
  | { kind: "draftDiscard"; draftId: string }
  | { kind: "homeLayout"; intent: WorkspaceHomeLayoutIntent }
  | { kind: "homeFolders"; intent: WorkspaceHomeFolderIntent }
  | { kind: "projectLayout"; logicalProjectId: string; intent: ProjectLayoutIntent }
  /** Members the user caused to appear, such as a new or launched draft. */
  | { kind: "reveal"; matches: (member: WorkspaceThreadMember) => boolean }
  /** The user asked for more settled rows. */
  | { kind: "revealSettled"; limit: number };

export interface SidebarIntent {
  /** Placement keys this change positions in `listing`; held lists take their server positions once it lands. */
  keys: (listing: WorkbenchThreadListing) => readonly string[];
  /** Whole sections it reveals; held lists take them from the server once it lands. */
  sections?: readonly SidebarPlacementSection[];
  row?: (key: string, row: Row) => Row;
  placement?: (placement: Placement, rows: ReadonlyMap<string, Row>) => Placement;
  /** The server listing shows the change. */
  landed: (listing: WorkbenchThreadListing) => boolean;
  /** Once accepted, the server shows something that is neither the listing it was resolved against nor its prediction. */
  diverged: (listing: WorkbenchThreadListing) => boolean;
}

interface KeyParts { section: SidebarPlacementSection | null; facts: string }

const GONE = JSON.stringify(null);

function rowKey(row: WorkbenchLogicalThreadRow) {
  return getWorkbenchHomeThreadKey(row.logicalProjectId, row.entry) as string;
}

function rowFor(listing: WorkbenchThreadListing, key: string) {
  return listing.rows.find(row => rowKey(row) === key) ?? null;
}

function memberKey(listing: WorkbenchThreadListing, matches: (member: WorkspaceThreadMember) => boolean) {
  return Object.values(listing.members).find(matches)?.homeKey ?? null;
}

/** Where a row's group places it; snoozed working threads list under `working`. */
function placementSection(row: Row): SidebarPlacementSection | null {
  const group = getThreadSidebarGroup(row);
  if (group === "hidden") return null;
  if (group === "snoozed" && row.entryKind === "thread" && row.lifecycle.kind === "working") return "working";
  return group;
}

function rowFacts(row: Row | undefined) {
  if (!row || row.entryKind === "subagent") return null;
  return { metadata: row.metadata, ...(row.entryKind === "thread" ? { lifecycle: row.lifecycle.kind, settled: row.lifecycle.settled } : {}) };
}

function signatureOf(listing: WorkbenchThreadListing, keys: readonly string[]) {
  return JSON.stringify(keys.map(key => [key, SidebarPlacement.sectionOf(listing.placement, key), rowFacts(rowFor(listing, key)?.entry)]));
}

function partsOf(listing: WorkbenchThreadListing, key: string): KeyParts {
  return { section: SidebarPlacement.sectionOf(listing.placement, key), facts: JSON.stringify(rowFacts(rowFor(listing, key)?.entry)) };
}

/** Settled and archived rows past the requested page leave the listing entirely. */
function leavesListing(section: SidebarPlacementSection | null) {
  return section === null || section === "settled" || section === "archived";
}

/**
 * Row facts come from thread summaries and placement from the app server, so either half of an answer can arrive
 * first: each part of each key may read as before or as predicted, and only anything else means another change won.
 */
function divergence(listing: WorkbenchThreadListing, keys: readonly string[],
  predict: (key: string, before: KeyParts) => KeyParts = (_key, before) => before) {
  const expected = keys.map(key => {
    const before = partsOf(listing, key);
    return { key, before, predicted: predict(key, before) };
  });
  return (server: WorkbenchThreadListing) => expected.some(({ key, before, predicted }) => {
    const now = partsOf(server, key);
    if (now.section === null && now.facts === GONE && leavesListing(predicted.section)) return false;
    return (now.section !== before.section && now.section !== predicted.section)
      || (now.facts !== before.facts && now.facts !== predicted.facts);
  });
}

function withPriority(row: Row, metadata: { pinned: boolean; snoozed: boolean }): Row {
  if (row.entryKind === "subagent") return { ...row, pinned: metadata.pinned };
  return { ...row, metadata: { archived: false as const, ...metadata } };
}

function reduce(row: ThreadRow, event: Parameters<typeof reduceWorkbenchThreadLifecycle>[1]): Row {
  return withWorkbenchThreadLifecycle(row, reduceWorkbenchThreadLifecycle(row.lifecycle, event, "thread"));
}

/** Snoozing keeps a pin, so a wake returns to it; choosing pinned or main also wakes the thread. */
function priorityMetadata(priority: "pinned" | "main" | "snoozed", pinned: boolean) {
  return priority === "snoozed" ? { pinned, snoozed: true } : { pinned: priority === "pinned", snoozed: false };
}

/** The row the daemon or placement service publishes for a thread action, through the same lifecycle reducer. */
function threadActionRow(row: Row, action: ThreadAction): Row | null {
  if (row.entryKind !== "thread") return null;
  const terminal = row.lifecycle.kind === "completed" || row.lifecycle.kind === "stopped";
  switch (action.kind) {
    case "settle": return reduce(row, { kind: "settle", entryKind: "thread" });
    case "restore": {
      if (!terminal) return null;
      const restored = reduce(row, { kind: "restore" });
      return row.metadata.archived && restored.entryKind === "thread"
        ? { ...restored, metadata: { archived: false as const, pinned: false, snoozed: false } } : restored;
    }
    case "archive":
      if (!terminal) return null;
      return { ...row, metadata: action.archived
        ? { archived: true as const, pinned: false as const, snoozed: false as const }
        : { archived: false as const, pinned: false, snoozed: false } };
    case "status":
      return reduce(row, { kind: action.status === "needsAttention" ? "userNeedsAttention"
        : action.status === "stopped" ? "userStopped" : "userCompleted" });
    case "stop": {
      // Stopping finished work would erase its outcome; only live or interrupted work becomes stopped.
      if (!row.pendingQuestionnaire && (row.lifecycle.settled || terminal)) return null;
      const { pendingQuestionnaire: _dismissed, ...rest } = row;
      return { ...rest, lifecycle: reduceWorkbenchThreadLifecycle(null, { kind: "userStopped" }) };
    }
    case "pin": return row.metadata.archived ? null : withPriority(row, { pinned: action.pinned, snoozed: row.metadata.snoozed });
    case "snooze": return row.metadata.archived ? null : withPriority(row, { pinned: row.metadata.pinned, snoozed: action.snoozed });
    case "priority": return row.metadata.archived ? null : withPriority(row, priorityMetadata(action.priority, row.metadata.pinned));
    case "snoozeUntil": return null;
  }
}

/** A row change: the predicted row, the section its group lands in, and landing once the server agrees on both. */
function rowChange(listing: WorkbenchThreadListing, key: string, next: Row): SidebarIntent {
  const section = placementSection(next);
  const tucked = isThreadTuckedForTurn(next);
  const expected = JSON.stringify(rowFacts(next));
  return {
    keys: () => [key],
    row: (candidate, row) => candidate === key ? next : row,
    placement: (placement, rows) => {
      const untucked = SidebarPlacement.tuck(placement, key, false, rows);
      if (!section) return SidebarPlacement.remove(untucked, key);
      // Main and working are ordered by the rows themselves; the other sections keep saved layouts.
      const reorders = section === "main" || section === "working";
      const placed = SidebarPlacement.sectionOf(untucked, key) === section && !reorders ? untucked
        : SidebarPlacement.insertNatural(untucked, key, section, rows);
      return tucked ? SidebarPlacement.tuck(placed, key, true, new Map(rows).set(key, next)) : placed;
    },
    landed: server => {
      const row = rowFor(server, key)?.entry;
      if (row && JSON.stringify(rowFacts(row)) !== expected) return false;
      const placed = SidebarPlacement.sectionOf(server.placement, key);
      if (placed === "main" && (server.placement?.working ?? []).includes(key) !== tucked) return false;
      return placed === section || (placed === null && leavesListing(section));
    },
    diverged: divergence(listing, [key], () => ({ section, facts: expected })),
  };
}

/** A change the client cannot predict; it lands as soon as the server lists its keys differently. */
function unpredicted(listing: WorkbenchThreadListing, keys: readonly string[]): SidebarIntent {
  const before = signatureOf(listing, keys);
  const changed = (server: WorkbenchThreadListing) => signatureOf(server, keys) !== before;
  return { keys: () => keys, landed: changed, diverged: changed };
}

function layoutMove(listing: WorkbenchThreadListing, input: {
  sourceKey: string; section: SidebarPlacementSection; folderId: FolderId | null; beforeKey: string | null;
}): SidebarIntent {
  const movedFolder = folders(listing.placement).find(item =>
    getWorkbenchHomeFolderKey(item.projectId, item.folder.folderId) === input.sourceKey);
  if (movedFolder) {
    return {
      keys: () => movedFolder.keys,
      placement: placement => SidebarPlacement.move(placement, input.sourceKey, input),
      landed: server => SidebarPlacement.precedes(server.placement, input.sourceKey, input.beforeKey),
      diverged: divergence(listing, movedFolder.keys),
    };
  }
  const source = rowFor(listing, input.sourceKey)?.entry ?? null;
  const current = SidebarPlacement.sectionOf(listing.placement, input.sourceKey);
  // A move into another priority section changes the thread's priority first.
  const priority = source && current !== input.section && (input.section === "pinned" || input.section === "snoozed")
    ? withPriority(source, { pinned: input.section === "pinned", snoozed: input.section === "snoozed" }) : null;
  return {
    keys: () => [input.sourceKey],
    ...(priority ? { row: (key: string, row: Row) => key === input.sourceKey ? priority : row } : {}),
    placement: placement => SidebarPlacement.move(placement, input.sourceKey, input),
    landed: server => {
      const location = server.placement ? SidebarPlacement.locate(server.placement, input.sourceKey) : null;
      if (!location || location.section !== input.section || (location.folderId ?? null) !== input.folderId) return false;
      return !input.beforeKey || SidebarPlacement.precedes(server.placement, input.sourceKey, input.beforeKey);
    },
    diverged: divergence(listing, [input.sourceKey], (_key, before) => ({
      section: input.section, facts: priority ? JSON.stringify(rowFacts(priority)) : before.facts,
    })),
  };
}

function layoutDrop(listing: WorkbenchThreadListing, input: {
  sourceKey: string; targetKey: string; section: SidebarPlacementSection; projectId: string;
  destinationFolderId: FolderId | null; folderId: FolderId | null;
}): SidebarIntent {
  const folderId = input.destinationFolderId ?? input.folderId;
  if (!folderId) return unpredicted(listing, [input.sourceKey, input.targetKey]);
  return {
    keys: () => [input.sourceKey, input.targetKey],
    placement: placement => {
      const grouped = input.destinationFolderId ? placement : SidebarPlacement.createFolder(placement, {
        folderId, projectId: input.projectId, targetKey: input.targetKey, title: "New folder",
      });
      return SidebarPlacement.move(grouped, input.sourceKey, { section: input.section, folderId, beforeKey: null });
    },
    landed: server => {
      if (!server.placement) return false;
      const source = SidebarPlacement.locate(server.placement, input.sourceKey);
      const target = SidebarPlacement.locate(server.placement, input.targetKey);
      return source?.folderId === folderId && target?.folderId === folderId;
    },
    diverged: divergence(listing, [input.sourceKey, input.targetKey], (key, before) =>
      key === input.sourceKey ? { ...before, section: input.section } : before),
  };
}

function folders(placement: Placement | undefined) {
  return placement ? [...placement.pinned, ...placement.snoozed, ...placement.settled]
    .flatMap(item => item.kind === "folder" ? [item] : []) : [];
}

function layoutRename(listing: WorkbenchThreadListing, folderId: string, title: string): SidebarIntent {
  const titleOf = (server: WorkbenchThreadListing) => folders(server.placement).find(item => item.folder.folderId === folderId)?.folder.title ?? "";
  const before = titleOf(listing);
  return {
    keys: () => [],
    placement: placement => SidebarPlacement.renameFolder(placement, folderId, title),
    landed: server => titleOf(server) === title.trim(),
    diverged: server => titleOf(server) !== before,
  };
}

function homeFolderId(listing: WorkbenchThreadListing, folderKey: string | null): FolderId | null {
  if (!folderKey) return null;
  return folders(listing.placement).find(item => getWorkbenchHomeFolderKey(item.projectId, item.folder.folderId) === folderKey)
    ?.folder.folderId ?? null;
}

function qualify(logicalProjectId: string, key: string) {
  return getProjectQualifiedThreadDisplayKey(logicalProjectId, ThreadDisplayKeySchema.parse(key)) as string;
}

function folderIdOf(value: string | null | undefined) {
  return value ? FolderIdSchema.parse(value) : null;
}

export function resolveSidebarIntent(input: SidebarIntentInput, listing: WorkbenchThreadListing): SidebarIntent | null {
  switch (input.kind) {
    case "thread": {
      const key = memberKey(listing, member => member.ref.kind === "thread" && member.ref.threadId === input.threadId);
      if (!key) return null;
      const row = rowFor(listing, key)?.entry;
      const next = row ? threadActionRow(row, input.action) : null;
      return next ? rowChange(listing, key, next) : unpredicted(listing, [key]);
    }
    case "draftPriority": {
      const key = memberKey(listing, member => member.ref.kind === "draft" && member.ref.draftId === input.draftId);
      const row = key ? rowFor(listing, key)?.entry : null;
      return key && row ? rowChange(listing, key, withPriority(row, input)) : null;
    }
    case "draftDiscard": {
      const key = memberKey(listing, member => member.ref.kind === "draft" && member.ref.draftId === input.draftId);
      if (!key) return null;
      return {
        keys: () => [key],
        placement: placement => SidebarPlacement.remove(placement, key),
        landed: server => !Object.values(server.members).some(member => member.homeKey === key),
        diverged: divergence(listing, [key], () => ({ section: null, facts: GONE })),
      };
    }
    case "homeLayout":
      return layoutMove(listing, {
        sourceKey: input.intent.sourceKey, section: input.intent.section,
        folderId: homeFolderId(listing, input.intent.destinationFolderKey), beforeKey: input.intent.beforeKey,
      });
    case "homeFolders": {
      const membership = (server: WorkbenchThreadListing) => JSON.stringify(server.placement?.homeFolders ?? []);
      const before = membership(listing);
      const keys = "sourceKey" in input.intent ? [input.intent.sourceKey, ...input.intent.kind === "group" ? [input.intent.targetKey] : []] : [];
      const predicted = listing.placement ? membership({ ...listing, placement: SidebarPlacement.editHomeFolders(listing.placement, input.intent) }) : before;
      return {
        keys: () => keys,
        placement: placement => SidebarPlacement.editHomeFolders(placement, input.intent),
        landed: server => membership(server) === predicted,
        diverged: server => membership(server) !== before && membership(server) !== predicted,
      };
    }
    case "projectLayout": {
      const { intent, logicalProjectId } = input;
      if (intent.kind === "rename") return layoutRename(listing, intent.folderId, intent.title);
      if (intent.kind === "move") {
        return layoutMove(listing, {
          sourceKey: qualify(logicalProjectId, intent.sourceKey), section: intent.section,
          folderId: folderIdOf(intent.destinationFolderId),
          beforeKey: intent.beforeKey ? qualify(logicalProjectId, intent.beforeKey) : null,
        });
      }
      return layoutDrop(listing, {
        sourceKey: qualify(logicalProjectId, intent.sourceKey), targetKey: qualify(logicalProjectId, intent.targetKey),
        section: intent.section, projectId: logicalProjectId,
        destinationFolderId: folderIdOf(intent.destinationFolderId), folderId: folderIdOf(intent.folderId),
      });
    }
    case "reveal": {
      const matched = (server: WorkbenchThreadListing) => Object.values(server.members)
        .flatMap(member => member.homeKey && input.matches(member) ? [member.homeKey] : []);
      const before = matched(listing).join("\n");
      return { keys: matched, landed: server => matched(server).length > 0, diverged: server => matched(server).join("\n") !== before };
    }
    case "revealSettled": {
      const shown = (server: WorkbenchThreadListing) => (server.placement?.settled ?? [])
        .reduce((count, item) => count + (item.kind === "thread" ? 1 : item.keys.length), 0);
      const before = shown(listing);
      return {
        keys: () => [],
        sections: ["settled", "archived"],
        landed: server => shown(server) >= Math.min(input.limit, server.placement?.settledCount ?? 0),
        diverged: server => shown(server) !== before,
      };
    }
  }
}
