/*
 * Exports:
 * - WORKBENCH_*_DROP_TARGET_ID: shared accepted-target identifiers for thread ordering, priority, row actions, thread reference drops,
 *   new-thread seeding, composer text insertion, files dropped in from outside the app, and views opening in a view's dock.
 * - WORKBENCH_REFERENCE_DROP_TARGET_IDS: every target a dragged reference may land on.
 * - WorkbenchThreadDragAction/WorkbenchThreadDragPreview: icon-led action context for the cursor ghost.
 * - WorkbenchDraggedReference: a composer reference that can leave its thread: feedback with its daemon, update issues, and todos.
 * - WorkbenchThreadDragSection/WorkbenchThreadRowDragPayload/WorkbenchReferenceDragPayload/WorkbenchFilesDragPayload/WorkbenchDragPayload:
 *   drag payloads for threads, folders, references, bare thread identities, vis story and question titles, any destination (view), picked file lines, and OS files.
 * - isWorkbenchThreadRowDragPayload/isWorkbenchReferenceDragPayload/isWorkbenchFilesDragPayload/canMoveWorkbenchThreadRowToSection:
 *   classify drags and offer only placements the dragged row may take.
 * - workbenchViewDragLabel: a dragged destination's fallback ghost label.
 * - workbenchDragThreadId: the existing thread a payload names, if any.
 * - workbenchDragText: the text a payload inserts where it is dropped into text.
 */

import type { PresentationDraftReference } from "workbench-shared/state/workbench-presentation-state";
import type { WorkbenchRoute } from "workbench-shared/workbench/navigation/workbench-route";
import type { ComposerReference } from "workbench-shared/workbench/thread/composer-reference";
import type { WorkbenchThreadDisplaySection } from "workbench-shared/workbench/thread/thread-display-order";
import type { ThreadDisplayKey } from "workbench-shared/workbench/identity";
import type { WorkbenchThreadPriority, WorkbenchThreadTarget } from "workbench-shared/workbench/thread/thread-state";
import { visReferenceText, type VisReference } from "workbench-shared/workbench/vis/vis-contract";
import { FileLineRanges } from "../file/file-line-ranges";

export const WORKBENCH_THREAD_ORDER_DROP_TARGET_ID = "workbench/thread-order";
export const WORKBENCH_THREAD_PRIORITY_DROP_TARGET_ID = "workbench/thread-priority";
export const WORKBENCH_THREAD_ROW_ACTION_DROP_TARGET_ID = "workbench/thread-row-action";
export const WORKBENCH_THREAD_REFERENCE_DROP_TARGET_ID = "workbench/thread-reference";
export const WORKBENCH_NEW_THREAD_DROP_TARGET_ID = "workbench/new-thread";
export const WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID = "workbench/composer-text";
export const WORKBENCH_FILE_DROP_TARGET_ID = "workbench/files";
export const WORKBENCH_DOCK_DROP_TARGET_ID = "workbench/dock";
export const WORKBENCH_REFERENCE_DROP_TARGET_IDS = [WORKBENCH_THREAD_REFERENCE_DROP_TARGET_ID, WORKBENCH_NEW_THREAD_DROP_TARGET_ID] as const;
export type WorkbenchThreadDragAction =
  | "attach" | "feedback" | "folder" | "issue" | "main" | "mention" | "newThread" | "pinned" | "snoozed" | "todo" | "wait";
export interface WorkbenchThreadDragPreview {
  action: WorkbenchThreadDragAction;
  label: string;
}
export type WorkbenchThreadDragSection = WorkbenchThreadDisplaySection | "main";
export type WorkbenchDraggedReference = PresentationDraftReference | Extract<ComposerReference, { kind: "todo" }>;

interface ThreadRowDragFacts {
  /** May start or stop a dependent snooze. */
  readonly canWait: boolean;
  readonly ownerProjectId: string;
  /** Priorities the row may move into; targets for any other are not offered. */
  readonly priorities: readonly WorkbenchThreadPriority[];
  readonly projectSourceKey: ThreadDisplayKey;
  readonly section: WorkbenchThreadDragSection;
  readonly sourceKey: string;
  readonly target: WorkbenchThreadTarget;
  readonly waitingOnThreadIds?: readonly string[];
}

export type WorkbenchDragPayload =
  | ThreadRowDragFacts & { readonly type: "thread-row" }
  | ThreadRowDragFacts & { readonly type: "home-thread-row" }
  /** A hand-ordered home folder, moving within its section by its item key. */
  | {
    readonly ownerProjectId: string;
    readonly section: WorkbenchThreadDisplaySection;
    readonly sourceKey: string;
    readonly type: "home-thread-folder";
  }
  | {
    readonly reference: WorkbenchDraggedReference;
    /** The thread or draft the reference was dragged out of; it is not offered as a destination. */
    readonly sourceThreadId?: string;
    readonly type: "reference";
  }
  | {
    readonly threadId: string;
    readonly type: "thread";
  }
  | {
    /** A story or question title dragged out of a vis frame. */
    readonly reference: VisReference;
    readonly type: "vis-reference";
  }
  | {
    /** Any destination dragged from a link, row or tab (a file, commit, git view, settings…), opened as a tab where it lands, such as a dock. */
    readonly route: WorkbenchRoute;
    readonly type: "view";
  }
  | {
    /** Lines picked in a diff, dropped into text as file links. */
    readonly lines: FileLineRanges;
    readonly type: "file-lines";
  }
  | {
    /** Files dragged in from outside the app. The browser hides them until drop, so hover payloads carry an empty list. */
    readonly count: number;
    readonly files: readonly File[];
    readonly type: "files";
  };

export type WorkbenchThreadRowDragPayload = Extract<WorkbenchDragPayload, { readonly type: "home-thread-row" | "thread-row" }>;
export type WorkbenchReferenceDragPayload = Extract<WorkbenchDragPayload, { readonly type: "reference" }>;
export type WorkbenchFilesDragPayload = Extract<WorkbenchDragPayload, { readonly type: "files" }>;

/** A dragged destination's ghost label when its source has no name of its own to give. */
const VIEW_DRAG_LABELS: Partial<Record<WorkbenchRoute["view"], string>> = {
  git: "Changes", settings: "Settings", stats: "Statistics", thread: "Thread",
};

export function workbenchViewDragLabel(route: WorkbenchRoute) {
  if (route.view === "file") return route.filePath.slice(route.filePath.lastIndexOf("/") + 1) || route.filePath;
  return VIEW_DRAG_LABELS[route.view] ?? route.view;
}

export function isWorkbenchFilesDragPayload(payload: WorkbenchDragPayload | null): payload is WorkbenchFilesDragPayload {
  return payload?.type === "files";
}

export function isWorkbenchThreadRowDragPayload(payload: WorkbenchDragPayload | null): payload is WorkbenchThreadRowDragPayload {
  return payload?.type === "thread-row" || payload?.type === "home-thread-row";
}

export function isWorkbenchReferenceDragPayload(payload: WorkbenchDragPayload | null): payload is WorkbenchReferenceDragPayload {
  return payload?.type === "reference";
}

export function workbenchDragThreadId(payload: WorkbenchDragPayload | null): string | null {
  if (payload?.type === "thread") return payload.threadId;
  return isWorkbenchThreadRowDragPayload(payload) && payload.target.kind === "provider" ? payload.target.threadId : null;
}

/** What dropping the payload into text inserts: a thread's id, a vis reference or picked file lines; null for payloads text cannot take. */
export function workbenchDragText(payload: WorkbenchDragPayload | null): string | null {
  if (payload?.type === "vis-reference") return visReferenceText(payload.reference);
  if (payload?.type === "file-lines") return FileLineRanges.text(payload.lines);
  return workbenchDragThreadId(payload);
}

export function canMoveWorkbenchThreadRowToSection(
  payload: WorkbenchDragPayload | null,
  section: WorkbenchThreadDisplaySection,
  ownerProjectId?: string,
): payload is WorkbenchThreadRowDragPayload {
  if (!isWorkbenchThreadRowDragPayload(payload)) return false;
  if (ownerProjectId && payload.ownerProjectId !== ownerProjectId) return false;
  if (section === payload.section) return true;
  return section !== "settled" && payload.priorities.includes(section);
}
