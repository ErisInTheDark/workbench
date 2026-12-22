/*
 * Exports:
 * - default WorkbenchThreadSidebarActionsProvider: own thread-sidebar mutations (home folder edits included), menus (built from owners at
 *   call time, a home folder's too), folder focus and action errors, and expose the colocated context hook.
 */
"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

import type { WorkbenchHarness, WorkbenchLogicalThreadRow } from "workbench-shared/types";
import type { WorkbenchThreadRowDragPayload } from "../../workbench/layout/workbench-drag";
import { copyIdMenuItem } from "./copy-id-menu-item";
import { getWorkbenchThreadDisplayKey, type WorkbenchThreadDisplayOrder, type WorkbenchThreadDisplaySection } from "workbench-shared/workbench/thread/thread-display-order";
import { getProjectQualifiedThreadDisplayKey, getThreadDisplayDraftKey, parseProjectQualifiedThreadDisplayKey } from "workbench-shared/workbench/thread/thread-display-layout";
import { FolderIdSchema, LogicalProjectIdSchema, ProjectIdSchema, type DraftId, type ProjectId, type ThreadDisplayKey, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import {
  getThreadSidebarGroup,
  isWorkbenchThreadSettlementAvailable,
  isWorkbenchThreadStatusProviderOwned,
  isWorkbenchThreadSnoozeAvailable,
  isWorkbenchSidebarThreadCompletionAvailable,
  type WorkbenchPinnedThreadSummaryEntry,
  type WorkbenchThreadPriority,
  type WorkbenchThreadTarget,
} from "workbench-shared/workbench/thread/thread-state";
import type {
  WorkbenchThreadSidebarRow as WorkbenchThreadSidebarEntry,
} from "workbench-shared/workbench/thread/thread-sidebar-row";
import { getNeedsAttentionThreadStatusTone } from "./workbench-thread-status-colors";
import { getThreadStopIntent, type ThreadRowAction } from "./thread-row-actions";
import { isLaunchingDraftEntry, isPinnedDraftSummaryEntry, type ThreadListEntry } from "./thread-entry-presentation";
import {
  DiscardDraftIcon,
  FolderInputIcon,
  FolderXIcon,
  OpenThreadIcon,
  PencilIcon,
  PinIcon,
  RestoreThreadIcon,
  SnoozedThreadIcon,
} from "./workbench-icons";
import { lifecycleControl, THREAD_CONCLUDE_CONTROLS, THREAD_LIFECYCLE_GROUP_LABELS, THREAD_STATUS_CONTROLS } from "./thread-lifecycle-controls";
import WorkbenchComposerDraftPresenceProvider from "./WorkbenchComposerDraftPresenceProvider";
import type { WorkbenchContextMenuDefinition } from "./WorkbenchContextMenuContext";
import { useWorkbenchClientController } from "./workbench-client-context";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";

function targetForEntry(entry: ThreadListEntry): Extract<WorkbenchThreadTarget, { kind: "draft" | "provider" }> {
  return entry.entryKind === "draft"
    ? { draftId: isPinnedDraftSummaryEntry(entry) ? entry.draftId : entry.draft.draftId, kind: "draft" }
    : { kind: "provider", threadId: entry.threadId };
}

/** A listed thread whose row has not loaded only knows its identity, so its menu offers what needs nothing more. */
function getPendingThreadContextMenu(threadId: string, title: string): WorkbenchContextMenuDefinition {
  return { id: `thread:${threadId}`, items: [copyIdMenuItem(threadId)], label: `Thread actions for ${title}`, placementScope: "thread-list" };
}

function boundedFolderMutationError(error: unknown) {
  return (error instanceof Error ? error.message : "The thread folder mutation failed.").slice(0, 500);
}

const THREAD_ACTION_FAILURES = {
  archive: "The thread could not be archived.",
  pin: "The thread's pin could not be saved.",
  restore: "The thread could not be restored.",
  settle: "The thread could not be settled.",
  snooze: "The thread's snooze could not be saved.",
  status: "The thread's status could not be saved.",
} as const;

interface WorkbenchThreadSidebarActionsValue {
  autoFocusFolderId: string | null;
  /** The last failed action; sidebar load errors live with the sidebar. */
  error: string;
  getThreadContextMenu: (entry: ThreadListEntry, ownerProjectId: ProjectId, folderScope?: "pinned" | "project") => WorkbenchContextMenuDefinition;
  getThreadContextMenuFor: (entry: ThreadListEntry,
    folderScope?: "pinned" | "project") => WorkbenchContextMenuDefinition | null;
  getPendingThreadContextMenu: (threadId: string, title: string) => WorkbenchContextMenuDefinition;
  onAction: (entry: ThreadListEntry, action: ThreadRowAction, ownerProjectId: ProjectId) => void;
  onActionFor: (entry: ThreadListEntry, action: ThreadRowAction) => void;
  /** Show a sidebar failure the caller detected itself. */
  reportError: (message: string) => void;
  onAutoFocusFolderComplete: () => void;
  onMove: (sourceKey: ThreadDisplayKey, section: WorkbenchThreadDisplaySection, destinationFolderId: string | null, beforeKey: string | null, ownerProjectId?: ProjectId) => void;
  onProjectFolderDrop: (payload: WorkbenchThreadRowDragPayload, targetProjectId: ProjectId, targetKey: ThreadDisplayKey, section: WorkbenchThreadDisplaySection, destinationFolderId: string | null) => void;
  onSetPriority: (payload: WorkbenchThreadRowDragPayload, priority: WorkbenchThreadPriority) => void;
  onSnoozeUntil: (payload: WorkbenchThreadRowDragPayload, targetProjectId: ProjectId, targetIdentity: { threadId: WorkbenchThreadId }) => void;
  onHomeMove: (sourceKey: string, section: WorkbenchThreadDisplaySection, destinationFolderKey: string | null, beforeKey: string | null) => void;
  onRenameFolder: (folderId: string, title: string, ownerProjectId?: ProjectId) => Promise<string>;
  /** Group two home rows into a new folder (its name focused), or add, remove, dissolve, pin or snooze one. */
  onHomeFolder: (intent: HomeFolderEdit) => void;
  onRenameHomeFolder: (folderId: string, title: string) => Promise<string>;
  getHomeFolderContextMenu: (folder: { folderId: string; priority?: "pinned" | "snoozed"; title: string }, rename: () => void) => WorkbenchContextMenuDefinition;
}

type HomeFolderEdit =
  | { kind: "group"; targetKey: string; sourceKey: string; title?: string }
  | { kind: "join"; folderId: string; sourceKey: string }
  | { kind: "leave"; sourceKey: string }
  | { kind: "dissolve"; folderId: string }
  | { kind: "priority"; folderId: string; priority: "pinned" | "main" | "snoozed"; beforeKey?: string | null };

const WorkbenchThreadSidebarActionsContext = createContext<WorkbenchThreadSidebarActionsValue | null>(null);

function useWorkbenchThreadSidebarActions() {
  const value = useContext(WorkbenchThreadSidebarActionsContext);
  if (!value) throw new Error("Workbench thread sidebar actions require WorkbenchThreadSidebarActionsProvider.");
  return value;
}

function WorkbenchThreadSidebarActionsProvider({
  children,
  onOpenThread,
  onThreadSettled,
  onPresentationDraftDeleted,
  onOpenQualifiedThread,
  projectId,
}: {
  children: ReactNode;
  onOpenThread: (target: WorkbenchThreadTarget, ownerProjectId?: string) => void;
  onThreadSettled: (target: WorkbenchThreadTarget, ownerProjectId?: string) => void;
  onPresentationDraftDeleted?: (draftId: DraftId, logicalProjectId: string) => void;
  onOpenQualifiedThread?: (row: WorkbenchLogicalThreadRow) => void;
  projectId: ProjectId | "";
}) {
  const client = useWorkbenchClientController();
  const controls = client.controls;
  // Rows, folders, sidebars and runtime threads matter only when an action runs or a menu is built, so they are read
  // from their owners then; subscribing would re-render every list consumer on every thread's activity.
  const sidebarStore = client.mounted?.threadSidebar ?? null;
  const runtime = client.mounted?.threadRuntime ?? null;
  const readRows = useCallback(() => sidebarStore?.getListing?.().rows ?? [], [sidebarStore]);
  const qualifiedForEntry = useCallback((entry: ThreadListEntry) => {
    const id = entry.entryKind === "draft"
      ? isPinnedDraftSummaryEntry(entry) ? entry.draftId : entry.draft.draftId
      : entry.threadId;
    const matches = readRows().filter(row => row.entry.entryKind === "draft"
      ? entry.entryKind === "draft" && row.entry.draft.draftId === id
      : entry.entryKind !== "draft" && row.entry.threadId === id);
    if (matches.length > 1) {
      console.error("Thread UUID has conflicting visible rows.");
      return null;
    }
    return matches[0] ?? null;
  }, [readRows]);
  const [autoFocusFolderId, setAutoFocusFolderId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");

  const projectFacts = client.mounted?.projectFacts ?? null;
  const layoutProject = useCallback((id: string) => {
    const projects = projectFacts?.getProjects() ?? [];
    const exact = projects.find(project => project.id === id);
    if (exact) return exact.id;
    const matches = projects.filter(project => project.locations.some(location => location.target.projectId === id));
    if (matches.length !== 1) throw new Error("The folder's app project identity is not available.");
    return matches[0]!.id;
  }, [projectFacts]);
  const layoutKey = useCallback((key: string) => {
    if (key.startsWith("folder:")) return key;
    const qualified = parseProjectQualifiedThreadDisplayKey(key);
    if (!qualified) throw new Error("The layout item has no project identity.");
    return getProjectQualifiedThreadDisplayKey(layoutProject(qualified.projectId), qualified.threadKey);
  }, [layoutProject]);

  /**
   * Every sidebar mutation runs here: the sidebar already shows it, so a refusal or failure is the only thing left to
   * tell the user. `failure` names what could not happen.
   */
  const runDragMutation = useCallback((operation: () => Promise<void | boolean>, failure: string, folderId?: string) => {
    if (!controls) return;
    void Promise.resolve().then(operation).then((accepted) => {
      if (accepted === false) throw new Error(failure);
      setActionError("");
    }).catch((error: unknown) => {
      if (folderId) setAutoFocusFolderId((current) => current === folderId ? null : current);
      const message = error instanceof Error && error.message !== failure ? `${failure} ${boundedFolderMutationError(error)}` : failure;
      setActionError(message.slice(0, 500));
      console.error(failure, message);
    });
  }, [controls]);

  const mutateEntry = useCallback((entry: ThreadListEntry, ownerProjectId: ProjectId, method: "archive/set" | "pin/set" | "restore" | "settle" | "snooze/set" | "status/set", value?: boolean | "completed" | "needsAttention" | "stopped") => {
    if (!controls || !ownerProjectId) return;
    if (entry.entryKind === "draft") {
      const draftId = isPinnedDraftSummaryEntry(entry) ? entry.draftId : entry.draft.draftId;
      if (method !== "pin/set" && method !== "snooze/set") return;
      runDragMutation(() => controls.setPresentationDraftPriority(draftId, {
        pinned: method === "pin/set" ? Boolean(value) : entry.metadata.pinned,
        snoozed: method === "snooze/set" ? Boolean(value) : entry.metadata.snoozed,
      }), "The draft's priority could not be saved.");
      return;
    }
    const { threadId } = entry;
    const intent = method === "pin/set"
        ? { kind: "pin" as const, pinned: Boolean(value) }
        : method === "snooze/set"
          ? { kind: "snooze" as const, snoozed: Boolean(value) }
          : method === "archive/set"
            ? { kind: "archive" as const, archived: Boolean(value) }
            : method === "status/set"
              ? { kind: "status" as const, status: value === "needsAttention" ? "needsAttention" as const
                : value === "stopped" ? "stopped" as const : "completed" as const }
              : { kind: method === "restore" ? "restore" as const : "settle" as const };
    // The sidebar shows the settle at once, so the open thread leaves at once too.
    if (method === "settle") onThreadSettled({ kind: "provider", threadId }, ownerProjectId);
    runDragMutation(() => controls.threadAction(threadId, intent), THREAD_ACTION_FAILURES[intent.kind]);
  }, [controls, onThreadSettled, runDragMutation]);

  const getThreadContextMenu = useCallback((entry: ThreadListEntry, ownerProjectId: ProjectId,
    folderScope?: "pinned" | "project", source?: ProjectLocationReference,
    logicalProjectId?: string): WorkbenchContextMenuDefinition => {
    const thread = !source && entry.entryKind === "thread" && ownerProjectId === projectId
      ? runtime?.getSnapshot().threads.find(candidate => candidate.id === entry.threadId) ?? null : null;
    const threadFolders = sidebarStore?.getListing?.().folders;
    const target = targetForEntry(entry);
    const draftId = target.kind === "draft" ? target.draftId : null;
    // Its send is in flight: the app no longer lets the draft change, and its thread takes over once accepted.
    const launching = isLaunchingDraftEntry(entry);
    const identifier = target.kind === "draft" ? target.draftId : target.threadId;
    const qualifiedRow = source && logicalProjectId ? readRows().find(row =>
      row.logicalProjectId === logicalProjectId
      && row.location.daemonId === source.daemonId && row.location.projectId === source.projectId
      && (target.kind === "draft" ? row.entry.entryKind === "draft"
        && row.entry.draft.draftId === target.draftId
        : row.entry.entryKind !== "draft" && row.entry.threadId === target.threadId)) : null;
    const pinned = isPinnedDraftSummaryEntry(entry) ? true : entry.entryKind === "subagent" ? entry.pinned : entry.metadata.pinned;
    const group = isPinnedDraftSummaryEntry(entry) ? "pinned" : getThreadSidebarGroup(entry);
    const terminal = entry.entryKind !== "draft" && (entry.lifecycle.kind === "completed" || entry.lifecycle.kind === "stopped");
    const items: WorkbenchContextMenuDefinition["items"] = [{
      icon: <OpenThreadIcon size={16} />,
      id: "open",
      label: "Open",
      onSelect: () => {
        if (source) {
          if (qualifiedRow) onOpenQualifiedThread?.(qualifiedRow);
        } else onOpenThread(target, ownerProjectId);
      },
    }];

    if (terminal && group !== "archived" && entry.lifecycle.settled) {
      items.push({
        icon: <RestoreThreadIcon size={16} />,
        id: "restore",
        label: "Restore",
        onSelect: () => mutateEntry(entry, ownerProjectId, "restore"),
      });
    }

    items.push(copyIdMenuItem(identifier));

    const localDisplayKey = isPinnedDraftSummaryEntry(entry) ? getThreadDisplayDraftKey(entry.draftId) : getWorkbenchThreadDisplayKey(entry);
    const useProjectFolder = folderScope === "project"
      || (folderScope !== "pinned" && (!projectId || group !== "pinned"));
    const ownerSidebar = sidebarStore?.getProjectSnapshot(ownerProjectId) ?? null;
    // The app server projects saved folders from every listed row, including rows whose summary is still loading.
    const appOrder = source && qualifiedRow && threadFolders
      ? { folders: threadFolders.projects[LogicalProjectIdSchema.parse(qualifiedRow.logicalProjectId)] ?? [] }
      : null;
    const folderIn = (order: WorkbenchThreadDisplayOrder | null | undefined) =>
      order?.folders?.find(item => item.threadKeys.includes(localDisplayKey)) ?? null;
    const folder = appOrder ? folderIn(appOrder) : folderIn(ownerSidebar?.displayOrder);
    // App-listed pinned threads share home folders, which rows make by dropping onto each other.
    const sectionFolder = group === "snoozed" || group === "settled" || (group === "pinned" && !source && useProjectFolder);
    if (entry.entryKind !== "subagent" && sectionFolder && !folder) {
      items.push({
        icon: <FolderInputIcon size={16} />,
        id: "add-to-folder",
        label: "Add to folder",
        onSelect: () => {
          if (!controls) return;
          if (source && !qualifiedRow) return;
          const folderId = FolderIdSchema.parse(crypto.randomUUID());
          setAutoFocusFolderId(folderId);
          runDragMutation(() => controls.updatePresentationProjectLayout(qualifiedRow?.logicalProjectId ?? layoutProject(ownerProjectId), {
            kind: "drop", section: group === "snoozed" ? "snoozed" : group === "settled" ? "settled" : "pinned",
            sourceKey: localDisplayKey, targetKey: localDisplayKey, destinationFolderId: null, folderId,
          }), "The thread folder could not be created.", folderId);
        },
      });
    }

    const snoozed = group === "snoozed";
    // Settled threads keep a stored pin only for restoring; they offer no pin control.
    const pinControl = group === "settled" || group === "archived" ? [] : [{
      checked: pinned,
      disabled: launching,
      icon: <PinIcon size={16} />,
      id: "pin",
      label: pinned ? "Unpin thread" : "Pin thread",
      onSelect: () => mutateEntry(entry, ownerProjectId, "pin/set", !pinned),
    }];
    items.push({ id: "priority-separator", kind: "separator" }, {
      closeOnSelect: false,
      controls: [...pinControl, {
        checked: snoozed,
        disabled: group === "archived" || launching || (!snoozed && !isWorkbenchThreadSnoozeAvailable(entry)),
        icon: <SnoozedThreadIcon size={16} />,
        id: "snooze",
        label: snoozed ? "Wake" : "Snooze thread",
        onSelect: () => mutateEntry(entry, ownerProjectId, "snooze/set", !snoozed),
      }],
      id: "priority",
      kind: "control-group",
      label: "Priority",
      presentation: "independent",
    });

    if (entry.entryKind === "thread") {
      const providerOwned = isWorkbenchThreadStatusProviderOwned(entry.lifecycle);
      const canComplete = isWorkbenchSidebarThreadCompletionAvailable(entry);
      const selectStatus = (status: "completed" | "needsAttention" | "stopped") => {
        if (providerOwned && !(status === "completed" && canComplete)) {
          if (status === "stopped" && controls) {
            const stopEntry = "pendingQuestionnaire" in entry ? entry
              : qualifiedRow?.entry.entryKind === "thread" ? qualifiedRow.entry : null;
            runDragMutation(
              () => {
                if (!stopEntry) throw new Error("The thread's current sidebar state is unavailable.");
                return controls.threadAction(entry.threadId, getThreadStopIntent(stopEntry));
              },
              "The thread could not be stopped.",
            );
          }
          return;
        }
        if (entry.lifecycle.kind !== status) mutateEntry(entry, ownerProjectId, "status/set", status);
      };
      items.push({ id: "status-separator", kind: "separator" }, {
        closeOnSelect: false,
        controls: [{
          checked: entry.lifecycle.kind === "needsAttention",
          disabled: group === "archived" || entry.lifecycle.kind === "working",
          ...lifecycleControl(THREAD_STATUS_CONTROLS, "needs-attention"),
          onSelect: () => selectStatus("needsAttention"),
          tone: getNeedsAttentionThreadStatusTone(!entry.metadata.snoozed),
        }, {
          checked: entry.lifecycle.kind === "completed",
          disabled: group === "archived" || (providerOwned && !canComplete),
          ...lifecycleControl(THREAD_STATUS_CONTROLS, "completed"),
          onSelect: () => selectStatus("completed"),
          tone: "completed",
        }, {
          checked: entry.lifecycle.kind === "stopped",
          disabled: group === "archived" || (providerOwned && !thread && !source),
          ...lifecycleControl(THREAD_STATUS_CONTROLS, "stopped"),
          onSelect: () => selectStatus("stopped"),
          tone: "stopped",
        }],
        id: "status",
        kind: "control-group",
        label: THREAD_LIFECYCLE_GROUP_LABELS.status,
        presentation: "connected",
      });
    }

    // The row that opened this menu leases its summary, so its settlement holds are known here.
    const facts = entry.entryKind === "draft" ? undefined
      : client.mounted?.threadSummaries?.get(entry.threadId)?.summary.facts;
    if (group === "archived" || (entry.entryKind !== "draft" && isWorkbenchThreadSettlementAvailable(entry, facts))) {
      items.push({ id: "conclude-separator", kind: "separator" }, {
        controls: group === "archived" ? [{
          checked: false,
          ...lifecycleControl(THREAD_CONCLUDE_CONTROLS, "restore"),
          onSelect: () => mutateEntry(entry, ownerProjectId, "restore"),
        }] : [
          {
            checked: false,
            ...lifecycleControl(THREAD_CONCLUDE_CONTROLS, "settle"),
            onSelect: () => mutateEntry(entry, ownerProjectId, "settle"),
          },
          {
            checked: false,
            ...lifecycleControl(THREAD_CONCLUDE_CONTROLS, "archive"),
            onSelect: () => mutateEntry(entry, ownerProjectId, "archive/set", true),
          },
        ],
        id: "conclude",
        kind: "control-group",
        label: THREAD_LIFECYCLE_GROUP_LABELS.conclude,
        presentation: "actions",
      });
    }
    if (draftId && !launching) {
      items.push({ id: "discard-separator", kind: "separator" }, {
        disabled: !controls,
        icon: <DiscardDraftIcon size={16} />,
        id: "discard",
        label: "Discard draft",
        onSelect: () => {
          if (!controls) return;
          if (source && logicalProjectId) onPresentationDraftDeleted?.(draftId, logicalProjectId);
          runDragMutation(() => source ? controls.deletePresentationDraft(draftId)
            : controls.deleteThreadDraft(draftId, ownerProjectId), "The draft could not be discarded.");
        },
        tone: "danger",
      });
    }
    return { id: `thread:${identifier}`, items, label: `Thread actions for ${entry.title}`, placementScope: "thread-list" };
  }, [controls, mutateEntry, onOpenQualifiedThread, onOpenThread, onPresentationDraftDeleted, projectId, readRows,
    runtime, sidebarStore, layoutKey, layoutProject, runDragMutation]);

  const rowAction = useCallback((entry: ThreadListEntry, action: Exclude<ThreadRowAction, "discard">, ownerProjectId: ProjectId) => {
    if (action === "archive") mutateEntry(entry, ownerProjectId, "archive/set", true);
    else if (action === "complete") mutateEntry(entry, ownerProjectId, "status/set", "completed");
    else if (action === "restore" || action === "settle") mutateEntry(entry, ownerProjectId, action);
    else mutateEntry(entry, ownerProjectId, "snooze/set", action === "snooze");
  }, [mutateEntry]);

  const value = useMemo<WorkbenchThreadSidebarActionsValue>(() => ({
    autoFocusFolderId,
    error: actionError,
    getThreadContextMenu,
    getPendingThreadContextMenu,
    getThreadContextMenuFor: (entry, folderScope) => {
      const row = qualifiedForEntry(entry);
      return row ? getThreadContextMenu(entry, row.location.projectId, folderScope,
        row.location, row.logicalProjectId) : null;
    },
    onAction: (entry, action, ownerProjectId) => {
      if (entry.entryKind === "draft") {
        if (action === "discard" && !isPinnedDraftSummaryEntry(entry) && controls) {
          const { draftId } = entry.draft;
          runDragMutation(() => controls.deleteThreadDraft(draftId), "The draft could not be discarded.");
        }
        return;
      }
      if (action !== "discard") rowAction(entry, action, ownerProjectId);
    },
    onActionFor: (entry, action) => {
      const row = qualifiedForEntry(entry);
      if (!row || !controls) return;
      if (entry.entryKind === "draft") {
        const draftId = isPinnedDraftSummaryEntry(entry) ? entry.draftId : entry.draft.draftId;
        if (action === "discard") {
          onPresentationDraftDeleted?.(draftId, row.logicalProjectId);
          runDragMutation(() => controls.deletePresentationDraft(draftId), "The draft could not be discarded.");
        }
        if (action === "snooze" || action === "wake") mutateEntry(entry, row.location.projectId, "snooze/set", action === "snooze");
        return;
      }
      if (action !== "discard") rowAction(entry, action, row.location.projectId);
    },
    reportError: (message: string) => setActionError(message.slice(0, 500)),
    onAutoFocusFolderComplete: () => setAutoFocusFolderId(null),
    onMove: (sourceKey, section, destinationFolderId, beforeKey, ownerProjectId = projectId || undefined) => {
      if (!ownerProjectId || !controls) return;
      runDragMutation(() => controls.updatePresentationProjectLayout(layoutProject(ownerProjectId), {
        kind: "move", beforeKey, destinationFolderId, section, sourceKey,
      }), "Unable to move the thread.");
    },
    onProjectFolderDrop: (payload, targetProjectId, targetKey, section, destinationFolderId) => {
      if (payload.ownerProjectId !== targetProjectId || !controls) return;
      const folderId = destinationFolderId ? undefined : crypto.randomUUID();
      if (folderId) setAutoFocusFolderId(folderId);
      runDragMutation(() => controls.updatePresentationProjectLayout(layoutProject(targetProjectId), {
        kind: "drop", destinationFolderId, folderId, section, sourceKey: payload.projectSourceKey, targetKey,
      }), "Unable to group the dragged thread.", folderId);
    },
    onSetPriority: (payload, priority) => {
      if (!controls) return;
      const { target } = payload;
      runDragMutation(async () => {
        if (target.kind === "draft") return controls.setPresentationDraftPriority(target.draftId, {
          pinned: priority === "pinned", snoozed: priority === "snoozed",
        });
        if (target.kind !== "provider" && target.kind !== "subagent") throw new Error("This item cannot change sidebar priority.");
        return controls.threadAction(target.threadId, { kind: "priority", priority });
      }, "Unable to change the dragged thread priority.");
    },
    onSnoozeUntil: (payload, targetProjectId, targetIdentity) => {
      const source = payload.target;
      if (source.kind !== "provider" || !controls) return;
      runDragMutation(() => controls.threadAction(source.threadId, {
        kind: "snoozeUntil", targetThreadId: targetIdentity.threadId,
      }), "Unable to change the dragged thread's wait target.");
    },
    onHomeMove: (sourceKey, section, destinationFolderKey, beforeKey) => {
      if (!controls) return;
      runDragMutation(() => controls.updatePresentationHomeLayout({
        beforeKey: beforeKey ? layoutKey(beforeKey) : null,
        destinationFolderKey: destinationFolderKey ? layoutKey(destinationFolderKey) : null,
        section, sourceKey: layoutKey(sourceKey),
      }), "Unable to move the home item.");
    },
    onRenameFolder: async (folderId, title, ownerProjectId = projectId || undefined) => {
      if (!ownerProjectId || !controls) throw new Error("A project must be selected before renaming a folder.");
      await controls.updatePresentationProjectLayout(layoutProject(ownerProjectId), { kind: "rename", folderId, title });
      return title.trim();
    },
    onHomeFolder: (edit) => {
      if (!controls) return;
      if (edit.kind === "group") {
        const folderId = crypto.randomUUID();
        setAutoFocusFolderId(folderId);
        runDragMutation(() => controls.updatePresentationHomeFolders({
          kind: "group", folderId, targetKey: layoutKey(edit.targetKey), sourceKey: layoutKey(edit.sourceKey), title: edit.title ?? "New folder",
        }), "The folder could not be made.", folderId);
        return;
      }
      runDragMutation(() => controls.updatePresentationHomeFolders(edit.kind === "dissolve" || edit.kind === "priority" ? edit
        : { ...edit, sourceKey: layoutKey(edit.sourceKey) }), "The folder could not be changed.");
    },
    onRenameHomeFolder: async (folderId, title) => {
      if (!controls) throw new Error("The app connection is unavailable.");
      await controls.updatePresentationHomeFolders({ kind: "rename", folderId, title });
      return title.trim();
    },
    getHomeFolderContextMenu: (folder, rename) => ({
      id: `home-folder:${folder.folderId}`, label: `Folder actions for ${folder.title}`, placementScope: "thread-list",
      items: [
        { id: "rename", icon: <PencilIcon size={16} />, label: "Rename", onSelect: rename },
        {
          id: "pin", icon: <PinIcon size={16} />, label: folder.priority === "pinned" ? "Unpin folder" : "Pin folder",
          onSelect: () => {
            if (!controls) return;
            runDragMutation(() => controls.updatePresentationHomeFolders({
              kind: "priority", folderId: folder.folderId, priority: folder.priority === "pinned" ? "main" : "pinned",
            }), "The folder could not be pinned.");
          },
        },
        {
          id: "snooze", icon: <SnoozedThreadIcon size={16} />, label: folder.priority === "snoozed" ? "Wake" : "Snooze folder",
          onSelect: () => {
            if (!controls) return;
            runDragMutation(() => controls.updatePresentationHomeFolders({
              kind: "priority", folderId: folder.folderId, priority: folder.priority === "snoozed" ? "main" : "snoozed",
            }), "The folder could not be snoozed.");
          },
        },
        { id: "dissolve-separator", kind: "separator" },
        {
          id: "dissolve", icon: <FolderXIcon size={16} />, label: "Dissolve folder",
          onSelect: () => {
            if (!controls) return;
            runDragMutation(() => controls.updatePresentationHomeFolders({ kind: "dissolve", folderId: folder.folderId }),
              "The folder could not be dissolved.");
          },
        },
      ],
    }),
  }), [actionError, autoFocusFolderId, controls, getThreadContextMenu, mutateEntry, onPresentationDraftDeleted, projectId,
    qualifiedForEntry, rowAction, runDragMutation, layoutKey, layoutProject]);

  return (
    <WorkbenchComposerDraftPresenceProvider>
      <WorkbenchThreadSidebarActionsContext.Provider value={value}>
        {children}
      </WorkbenchThreadSidebarActionsContext.Provider>
    </WorkbenchComposerDraftPresenceProvider>
  );
}

export default Object.assign(WorkbenchThreadSidebarActionsProvider, {
  useActions: useWorkbenchThreadSidebarActions,
});
