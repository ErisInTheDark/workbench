/*
 * Exports:
 * - ThreadListRowEntry: a placed row, by key: a listed slot whose facts the row reads itself, or a folder-sidebar entry.
 * - ThreadListRowContext: list-wide state and actions every row of one list shares, home folder lookups included.
 * - default WorkbenchThreadListRow: one sidebar thread row that reads its own facts, attention and actions, so one thread's activity re-renders only its row; rows networked beyond this app's reach do not open.
 */
"use client";

import { useState, type DragEventHandler, type KeyboardEvent as ReactKeyboardEvent, type PointerEventHandler, type ReactNode } from "react";

import type {
  WorkbenchControls, WorkbenchLogicalProject, WorkbenchLogicalThreadRow, WorkbenchProjectOption, WorkbenchThreadListingSlot,
} from "workbench-shared/types";
import { DraftIdSchema, LogicalProjectIdSchema, ProjectIdSchema, type ProjectThreadDisplayKey } from "workbench-shared/workbench/identity";
import {
  createHomeThreadRoute, createLogicalExistingThreadRoute, createLogicalThreadRoute, isWorkbenchThreadTargetSelected,
  type WorkbenchRoute,
} from "workbench-shared/workbench/navigation/workbench-route";
import type { WorkbenchHomeThreadDisplayItem } from "workbench-shared/workbench/thread/home-thread-display-order";
import { getWorkbenchThreadDisplayKey, type WorkbenchThreadDisplaySection } from "workbench-shared/workbench/thread/thread-display-order";
import {
  isWorkbenchThreadPriorityAvailable, WorkbenchThreadPrioritySchema,
  type WorkbenchThreadRouteTarget as WorkbenchThreadTarget, type WorkbenchThreadTarget as ListedTarget,
} from "workbench-shared/workbench/thread/thread-state";
import { ThreadSnooze } from "workbench-shared/workbench/thread/thread-snooze";
import type { WorkbenchThreadSidebarRow as WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-sidebar-row";
import { getWorkbenchGitArcClaimCounts } from "workbench-shared/workbench/thread/thread-git-arc-counts";
import type { WorkspaceThreadHomeFolder } from "workbench-shared/workbench/workspace/workspace-observation";
import {
  canMoveWorkbenchThreadRowToSection,
  isWorkbenchThreadRowDragPayload,
  WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID,
  WORKBENCH_THREAD_ORDER_DROP_TARGET_ID,
  WORKBENCH_THREAD_PRIORITY_DROP_TARGET_ID,
  WORKBENCH_THREAD_ROW_ACTION_DROP_TARGET_ID,
  type WorkbenchThreadDragSection,
  type WorkbenchThreadRowDragPayload,
} from "../../workbench/layout/workbench-drag";
import Draggable from "./drag/Draggable";
import ThreadTitleInput from "./ThreadTitleInput";
import type { WorkbenchContextMenuDefinition } from "./WorkbenchContextMenuContext";
import { PencilIcon } from "./workbench-icons";
import { useWorkbenchDrag } from "./drag/workbench-drag-context";
import { useThread } from "./use-thread";
import { useThreads } from "./use-threads";
import { ThreadNetworkAccess } from "workbench-shared/workbench/network/network-access";
import { useNetworkReach } from "../../workbench/network/use-network-reach";
import { NetworkIcon } from "./workbench-icons";
import ThreadFileDropTarget from "./ThreadFileDropTarget";
import WorkbenchThreadComposerDropTarget from "./WorkbenchThreadComposerDropTarget";
import WorkbenchThreadDragTargets from "./WorkbenchThreadDragTargets";
import WorkbenchThreadListItem, { WorkbenchPendingThreadListItem } from "./WorkbenchThreadListItem";
import type WorkbenchThreadSidebarActionsProvider from "./WorkbenchThreadSidebarActions";
import type useReferenceLanding from "./use-reference-landing";

type ThreadActions = ReturnType<typeof WorkbenchThreadSidebarActionsProvider.useActions>;
type PlacementFolder = Extract<WorkbenchHomeThreadDisplayItem, { itemKind: "folder" }>["folder"];

type ListedEntry = Exclude<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }>;

export type ThreadListRowEntry =
  | { slot: WorkbenchThreadListingSlot; projectId: string; threadKey: ProjectThreadDisplayKey }
  | { entry: ListedEntry; projectId: string; threadKey: ProjectThreadDisplayKey };

export interface ThreadListRowContext {
  actions: ThreadActions;
  /** Folder-sidebar rows on this daemon resolve their listed row through it. */
  attachedDaemonId: string | null;
  controls: WorkbenchControls | null | undefined;
  currentTarget: WorkbenchThreadTarget | null;
  focusRow: (event: ReactKeyboardEvent<HTMLAnchorElement>, threadKey: string) => void;
  getThreadHref?: (target: WorkbenchThreadTarget, ownerProjectId?: string) => string | undefined;
  hasSelectedEntry: boolean;
  firstThreadKey: string | null;
  homeDisplayOrderSupported: boolean;
  isShiftPressed: boolean;
  logicalProjects?: readonly WorkbenchLogicalProject[];
  /** Lands dragged references and dropped files on rows; absent where rows take no drops. */
  references?: Pick<ReturnType<typeof useReferenceLanding>, "canLandOn" | "onFiles" | "onThread">;
  projectHref: (route: WorkbenchRoute) => string | undefined;
  projectsById: ReadonlyMap<string, WorkbenchProjectOption | WorkbenchLogicalProject>;
  readRowForPayload: (payload: WorkbenchThreadRowDragPayload) => WorkbenchLogicalThreadRow | undefined;
  registerRow: (threadKey: string, node: HTMLAnchorElement | null) => void;
  renderThreadTooltipDetails?: (entry: WorkbenchThreadSidebarEntry) => ReactNode;
  selectedOwnerProjectId: string;
  showProjectEyebrow: boolean;
  /** Set while rows group into home folders: dropping one row on another folds them together. */
  homeFolders?: {
    folderOf: (key: string) => WorkspaceThreadHomeFolder | null;
    /** An open folder takes drops on the lines between its rows, so its rows offer no folder drop. */
    isOpen: (folderId: WorkspaceThreadHomeFolder["folderId"]) => boolean;
    keyForPayload: (payload: WorkbenchThreadRowDragPayload) => string | null;
  } | null;
}

function targetForEntry(entry: ListedEntry): ListedTarget {
  return entry.entryKind === "draft"
    ? { draftId: entry.draft.draftId, kind: "draft" }
    : { kind: "provider", threadId: entry.threadId };
}

export function targetForRowEntry(entry: ThreadListRowEntry): ListedTarget {
  if ("entry" in entry) return targetForEntry(entry.entry);
  const { ref } = entry.slot;
  return ref.kind === "draft"
    ? { draftId: DraftIdSchema.parse(ref.draftId), kind: "draft" }
    : { kind: "provider", threadId: ref.threadId };
}

/**
 * A listed slot reads its own member and row. A folder-sidebar entry already carries its row; on the attached daemon it
 * may also be a listed row, which says whether it is only observed.
 */
function useRowFacts(listEntry: ThreadListRowEntry, logical: boolean, attachedDaemonId: string | null) {
  const listed = useThreads.row("slot" in listEntry || logical ? listEntry.threadKey : "");
  const physical = useThreads.physicalRow("entry" in listEntry && !logical && attachedDaemonId
    ? `${attachedDaemonId}:${listEntry.threadKey}` : "");
  if ("entry" in listEntry) {
    return { entry: listEntry.entry as ListedEntry | null, qualified: logical ? listed.row : physical, member: null };
  }
  const loaded = listed.row;
  const entry = loaded && loaded.entry.entryKind !== "subagent" ? loaded.entry : null;
  return { entry, qualified: entry ? loaded : null, member: listed.member };
}

export default function WorkbenchThreadListRow({
  context, listEntry, placementFolder = null, placementSection, presentation = "row", reorderSection,
}: {
  context: ThreadListRowContext;
  listEntry: ThreadListRowEntry;
  placementFolder?: PlacementFolder | null;
  placementSection?: WorkbenchThreadDragSection | "archived";
  /** A folder's hover preview lists its rows without actions or drag. */
  presentation?: "row" | "preview";
  reorderSection?: WorkbenchThreadDisplaySection;
}) {
  const { entry, qualified, member } = useRowFacts(listEntry, Boolean(context.logicalProjects), context.attachedDaemonId);
  const attentionLabel = useThread.attention(entry && entry.entryKind !== "draft" ? entry.threadId : null);
  const networkDaemonIds = useThread.summary(entry && entry.entryKind !== "draft" ? entry.threadId : null)?.summary.facts.networkDaemonIds;
  const { reach, hostname } = useNetworkReach();
  // A thread networked with daemons this app cannot reach still opens, into its summary-only view; the app refuses its detail.
  const missingDaemons = ThreadNetworkAccess.missing(networkDaemonIds, reach);
  const activeDragPayload = useWorkbenchDrag.activePayload();
  const [renaming, setRenaming] = useState(false);
  const { threadKey, projectId: entryProjectId } = listEntry;
  const ctx = context;
  const project = ctx.projectsById.get(entryProjectId) ?? null;
  if (!project && (ctx.showProjectEyebrow || presentation === "preview")) return null;
  const target = targetForRowEntry(listEntry);

  if (!entry) {
    if (!member) return null;
    const logicalProject = ctx.logicalProjects?.find(item => item.id === member.logicalProjectId);
    const sourceProjectId = member.location.projectId;
    return (
      <WorkbenchPendingThreadListItem
        activityAt={member.activityAt}
        contextMenu={presentation === "row" && member.ref.kind === "thread"
          ? ctx.actions.getPendingThreadContextMenu(member.ref.threadId, member.title) : null}
        href={ctx.getThreadHref ? ctx.getThreadHref(target, sourceProjectId) : ctx.projectHref(target.kind === "provider"
          ? createLogicalExistingThreadRoute(null, target)
          : createLogicalThreadRoute(null, LogicalProjectIdSchema.parse(entryProjectId), member.location, target))}
        compact={placementSection === "archived" || reorderSection === "settled"}
        motionKey={presentation === "row" ? threadKey : undefined}
        project={ctx.showProjectEyebrow ? logicalProject ?? project ?? undefined : undefined}
        title={member.title}
      />
    );
  }

  const logicalProject = qualified && ctx.logicalProjects?.find(item => item.id === qualified.logicalProjectId);
  const sourceProjectId = qualified?.location.projectId ?? ProjectIdSchema.parse(entryProjectId);
  const href = ctx.getThreadHref ? ctx.getThreadHref(target, sourceProjectId) : ctx.projectHref(qualified
    ? target.kind === "provider"
      ? createLogicalExistingThreadRoute(null, target)
      : createLogicalThreadRoute(null, qualified.logicalProjectId, qualified.location, target)
    : createHomeThreadRoute(entryProjectId, target));
  const restrictedDetails = missingDaemons.length ? (
    <p className="m-0 flex items-center gap-1.5 text-sm text-fg/muted">
      <NetworkIcon size={14} />Networked with {missingDaemons.map(hostname).join(", ")}; open it from an app that reaches them.
    </p>
  ) : null;
  const eyebrow = ctx.showProjectEyebrow ? logicalProject ?? project ?? undefined : undefined;

  if (presentation === "preview") {
    return (
      <WorkbenchThreadListItem
        compact={false}
        dimmedOverride={false}
        entry={entry}
        href={href}
        project={eyebrow}
        projectId={sourceProjectId}
        projectSource={qualified?.location}
        showPinPriorityIcon
        showTooltip={false}
        tabIndex={-1}
      />
    );
  }

  const projectSourceKey = getWorkbenchThreadDisplayKey(entry);
  const frozenSection = placementSection ?? reorderSection ?? (entry.metadata.pinned ? "pinned" : "main");
  const dragSection: WorkbenchThreadDragSection = frozenSection === "archived" ? "main" : frozenSection;
  const archived = frozenSection === "archived";
  const targetIdentity = entry.entryKind === "thread" ? { threadId: entry.threadId } : null;
  const targetReady = entry.entryKind === "thread"
    && entry.lifecycle.kind === "completed"
    && !getWorkbenchGitArcClaimCounts(entry.gitArc).claimed;
  const folderDropEnabled = Boolean(reorderSection
    && canMoveWorkbenchThreadRowToSection(activeDragPayload, reorderSection, entryProjectId));
  const readOnly = Boolean(qualified?.observedOnly);
  const home = ctx.homeFolders;
  const homeFolder = home?.folderOf(threadKey) ?? null;
  const draggedKey = home && isWorkbenchThreadRowDragPayload(activeDragPayload) ? home.keyForPayload(activeDragPayload) : null;
  const settled = entry.entryKind === "thread" && entry.lifecycle.settled;
  const homeDrop = home && !settled && draggedKey && draggedKey !== threadKey
    && !homeFolder?.keys.some(key => key === draggedKey) && !(homeFolder && home.isOpen(homeFolder.folderId))
    ? (payload: WorkbenchThreadRowDragPayload) => {
      const sourceKey = home.keyForPayload(payload);
      if (!sourceKey) return;
      ctx.actions.onHomeFolder(homeFolder
        ? { kind: "join", folderId: homeFolder.folderId, sourceKey }
        : { kind: "group", targetKey: threadKey, sourceKey });
    } : undefined;
  const rowActionDragTargets = archived || readOnly ? null : (
    <WorkbenchThreadDragTargets
      activePayload={activeDragPayload}
      folderAction={(home ? homeFolder : placementFolder) ? `Add to ${(home ? homeFolder : placementFolder)?.title}` : "Make a folder"}
      folderLabel={home
        ? homeFolder ? `add to ${homeFolder.title}` : `make a folder with ${entry.title}`
        : placementFolder ? `add to ${placementFolder.title}` : "create folder"}
      targetKey={threadKey}
      onFolderDrop={home ? homeDrop : folderDropEnabled && reorderSection
        ? (payload) => {
          if (ctx.logicalProjects && qualified) {
            const source = ctx.readRowForPayload(payload);
            if (source?.logicalProjectId !== qualified.logicalProjectId) {
              ctx.actions.reportError("A folder cannot combine different project identities.");
              return;
            }
            ctx.actions.onProjectFolderDrop(payload, ProjectIdSchema.parse(qualified.logicalProjectId), projectSourceKey,
              reorderSection, placementFolder?.folderId ?? null);
          } else if (!ctx.logicalProjects) {
            ctx.actions.onProjectFolderDrop(
              payload, sourceProjectId, projectSourceKey, reorderSection, placementFolder?.folderId ?? null,
            );
          }
        }
        : undefined}
      onSnoozeUntilDrop={targetIdentity
        ? (payload) => {
          if (ctx.logicalProjects && (!ctx.readRowForPayload(payload) || !qualified)) {
            ctx.actions.reportError("Dependent snooze needs two existing threads.");
            return;
          }
          ctx.actions.onSnoozeUntil(payload, sourceProjectId, targetIdentity);
        }
        : undefined}
      targetIdentity={targetIdentity}
      targetProjectId={ProjectIdSchema.parse(entryProjectId)}
      targetReady={targetReady}
      targetTitle={entry.title}
    />
  );
  const landing = ctx.references;
  const referenceDropTarget = readOnly || !landing || (target.kind !== "draft" && target.kind !== "provider") ? null : (
    <WorkbenchThreadComposerDropTarget
      activePayload={activeDragPayload}
      canLand={landing.canLandOn}
      onDrop={(reference) => {
        void landing.onThread(ProjectIdSchema.parse(entryProjectId), target, reference).catch(error => {
          const message = error instanceof Error ? error.message.slice(0, 500) : "Unable to drop onto the thread.";
          ctx.actions.reportError(message);
          console.error("Unable to drop onto the thread", message);
        });
      }}
      target={target}
      title={entry.title}
    />
  );
  // A settled thread deletes its files, so only drafts and unsettled threads take them.
  const fileTarget = target.kind === "draft"
    || (target.kind === "provider" && entry.entryKind === "thread" && !entry.lifecycle.settled) ? target : null;
  const fileDropTarget = readOnly || !landing || archived || !fileTarget ? null : (
      <ThreadFileDropTarget
        onDrop={files => {
          void landing.onFiles(ProjectIdSchema.parse(entryProjectId), fileTarget, files).catch(error => {
            ctx.actions.reportError(error instanceof Error ? error.message.slice(0, 500) : "Unable to attach those files.");
          });
        }}
      />
    );
  // While the ghost names only the action, the row being dragged stays marked so you can see what is moving.
  const sourceMark = isWorkbenchThreadRowDragPayload(activeDragPayload) && activeDragPayload.sourceKey === threadKey ? (
    <div aria-hidden="true" className={`
      pointer-events-none absolute inset-0 z-30 rounded-[0.8rem] border border-dashed border-accent/70 bg-accent-soft/40
      starting:opacity-0 transition-opacity duration-surface-exit ease-surface motion-reduce:transition-none
    `} data-thread-drag-source />
  ) : null;
  const dragTargets = rowActionDragTargets || referenceDropTarget || fileDropTarget || sourceMark
    ? <>{sourceMark}{rowActionDragTargets}{referenceDropTarget}{fileDropTarget}</>
    : null;
  const selected = isWorkbenchThreadTargetSelected(target, ctx.currentTarget);
  const controls = ctx.controls;
  const saveTitle = !readOnly && controls && entry.entryKind === "thread"
    ? async (title: string) => await controls.setThreadTitle({ threadId: entry.threadId, title }) : null;
  const baseMenu = readOnly ? null : qualified
    ? ctx.actions.getThreadContextMenuFor(entry, "project")
    : ctx.logicalProjects ? null : ctx.actions.getThreadContextMenu(entry, sourceProjectId, "project");
  // Rename sits just under Copy ID: used less often, so it never takes the top spot.
  const copyIdAt = baseMenu ? baseMenu.items.findIndex(item => item.id === "copy-id") : -1;
  const renameAt = baseMenu ? (copyIdAt < 0 ? baseMenu.items.length : copyIdAt + 1) : 0;
  const contextMenu: WorkbenchContextMenuDefinition | null = baseMenu && saveTitle ? {
    ...baseMenu,
    items: [
      ...baseMenu.items.slice(0, renameAt),
      { id: "rename", icon: <PencilIcon size={16} />, label: "Rename", onSelect: () => setRenaming(true) },
      ...baseMenu.items.slice(renameAt),
    ],
  } : baseMenu;
  const renderRow = ({ draggable, onDragStart, onPointerDown }: {
    draggable: false;
    onDragStart: DragEventHandler<HTMLElement>;
    onPointerDown: PointerEventHandler<HTMLElement>;
  }) => (
    <WorkbenchThreadListItem
      anchorRef={(node: HTMLAnchorElement | null) => ctx.registerRow(threadKey, node)}
      attentionLabel={attentionLabel}
      compact={false}
      contextMenu={contextMenu}
      draggable={draggable && !readOnly && !renaming}
      titleEditor={renaming && saveTitle
        ? <ThreadTitleInput className="w-full" onDone={() => setRenaming(false)} onSave={saveTitle} title={entry.title} />
        : undefined}
      dragTargets={dragTargets}
      entry={entry}
      href={href}
      isDragActive={Boolean(activeDragPayload)}
      isShiftPressed={ctx.isShiftPressed}
      motionKey={threadKey}
      onKeyDown={(event) => ctx.focusRow(event, threadKey)}
      onAction={(action) => readOnly ? undefined : qualified
        ? ctx.actions.onActionFor(entry, action)
        : ctx.actions.onAction(entry, action, sourceProjectId)}
      onDragStart={readOnly ? undefined : onDragStart}
      onPointerDown={readOnly ? undefined : onPointerDown}
      project={eyebrow}
      projectId={sourceProjectId}
      projectSource={qualified?.location}
      role="tab"
      selected={entryProjectId === ctx.selectedOwnerProjectId && selected}
      showActions={!readOnly}
      showPinPriorityIcon
      tabIndex={selected || (!ctx.hasSelectedEntry && ctx.firstThreadKey === threadKey) ? 0 : -1}
      tooltipDetails={restrictedDetails ?? ctx.renderThreadTooltipDetails?.(entry)}
    />
  );
  return (
    <Draggable
      disabled={archived || readOnly}
      dropTargetIds={[
        ...(ctx.homeDisplayOrderSupported ? [WORKBENCH_THREAD_ORDER_DROP_TARGET_ID] : []),
        WORKBENCH_THREAD_PRIORITY_DROP_TARGET_ID,
        WORKBENCH_THREAD_ROW_ACTION_DROP_TARGET_ID,
        WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID,
      ]}
      label={entry.title}
      payload={{
        canWait: ThreadSnooze.canWait(entry),
        ownerProjectId: ProjectIdSchema.parse(entryProjectId),
        priorities: WorkbenchThreadPrioritySchema.options.filter(priority => isWorkbenchThreadPriorityAvailable(entry, priority)),
        projectSourceKey,
        section: dragSection,
        sourceKey: threadKey,
        target,
        type: "home-thread-row",
        waitingOnThreadIds: entry.entryKind === "thread"
          ? entry.waitingOnThreads?.map(wait => wait.threadId) ?? [] : [],
      }}
    >
      {renderRow}
    </Draggable>
  );
}
