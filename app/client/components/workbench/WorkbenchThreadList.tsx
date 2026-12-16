/*
 * Exports:
 * - default WorkbenchThreadList: render pinned, main, snoozed-working, snoozed, and settled sections from listing structure or folder sidebars,
 *   with New task (also opening a new task seeded with a dropped reference; unavailable while only chats are selected) and
 *   New chat create rows. Settled rows load while
 *   that section shows, placeholders holding their room until they land.
 */
"use client";

import {
  useEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode,
} from "react";
import type { PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import type {
  WorkbenchControls, WorkbenchLogicalProject, WorkbenchProjectOption, WorkbenchThreadListingSlot,
} from "workbench-shared/types";
import type { WorkbenchProjectThreadRowSidebars as WorkbenchProjectThreadSidebars } from "workbench-shared/workbench/thread/thread-sidebar-row";
import { useWorkbenchClientController } from "./workbench-client-context";
import { useThreads } from "./use-threads";
import useReferenceLanding from "./use-reference-landing";
import { ReferenceLanding } from "../../workbench/thread/reference-landings";

import {
  ProjectIdSchema, ProjectThreadDisplayKeySchema, type FolderId, type ProjectThreadDisplayKey,
} from "workbench-shared/workbench/identity";
import { createHomeThreadRoute, createLogicalThreadRoute, isWorkbenchThreadTargetSelected } from "workbench-shared/workbench/navigation/workbench-route";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { isDaemonProject } from "workbench-shared/workbench/project/workbench-project-projection";
import type {
  WorkspaceThreadPlacement, WorkspaceThreadPlacementItem,
} from "workbench-shared/workbench/workspace/workspace-observation";
import {
  getWorkbenchHomeFolderKey,
  getWorkbenchHomeThreadKey,
  projectWorkbenchHomeThreadList,
  partitionSnoozedThreadItems,
  type WorkbenchHomeThreadDisplayItem,
} from "workbench-shared/workbench/thread/home-thread-display-order";
import { getProjectQualifiedThreadDisplayKey } from "workbench-shared/workbench/thread/thread-display-layout";
import {
  getWorkbenchThreadDisplayKey,
  type WorkbenchThreadDisplayOrder,
  type WorkbenchThreadDisplaySection,
} from "workbench-shared/workbench/thread/thread-display-order";
import type { WorkbenchThreadPriority, WorkbenchThreadRouteTarget as WorkbenchThreadTarget } from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchThreadSidebarRow as WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-sidebar-row";
import {
  canMoveWorkbenchThreadRowToSection,
  isWorkbenchReferenceDragPayload,
  isWorkbenchThreadRowDragPayload,
  WORKBENCH_NEW_THREAD_DROP_TARGET_ID,
  WORKBENCH_THREAD_ORDER_DROP_TARGET_ID,
  type WorkbenchThreadDragSection,
  type WorkbenchThreadRowDragPayload,
} from "../../workbench/layout/workbench-drag";
import { useWorkbenchProjectNavigation } from "../../workbench/navigation/use-workbench-project-navigation";
import DropTarget from "./drag/DropTarget";
import DropTargetBoundary from "./drag/DropTargetBoundary";
import { useWorkbenchDrag } from "./drag/workbench-drag-context";
import Disclosure from "../ui/Disclosure";
import { useNonTextInputShiftKey } from "./use-non-text-input-shift-key";
import { workbenchOptionHoverClassName, workbenchOptionRowClassName, workbenchOptionSelectedClassName, workbenchThreadListButtonClassName, workbenchThreadListLabelClassName } from "./workbench-class-names";
import { CheckIcon, EllipsisIcon, MessageCircleIcon, SnoozedThreadIcon, SparkleIcon } from "./workbench-icons";
import { tooltip } from "../ui/tooltip-attributes";
import type { ChatProject } from "../../workbench/project/project-selection";
import { useWorkbenchSidebarPreferences } from "./workbench-sidebar-preferences-context";
import WorkbenchThreadFolder from "./WorkbenchThreadFolder";
import WorkbenchThreadListRow, { targetForRowEntry, type ThreadListRowContext, type ThreadListRowEntry } from "./WorkbenchThreadListRow";
import { threadAttentionLabels } from "./thread-attention";
import WorkbenchThreadPriorityDropZone from "./WorkbenchThreadPriorityDropZone";
import WorkbenchThreadSidebarActionsProvider from "./WorkbenchThreadSidebarActions";
import useSidebarMotion from "./sidebar/use-sidebar-motion";
import SidebarLoadingSkeleton from "./SidebarLoadingSkeleton";

const SETTLED_THREAD_PAGE_SIZE = 50;
const THREAD_ORDER_DROP_RANGE = { x: 24, y: 100_000 } as const;
type ThreadActions = ReturnType<typeof WorkbenchThreadSidebarActionsProvider.useActions>;

type ListHomeEntry = ThreadListRowEntry;
type ListDisplayItem =
  | { entry: ListHomeEntry; itemKind: "thread"; threadKeys: [ProjectThreadDisplayKey] }
  | {
    entries: ListHomeEntry[];
    folder: Extract<WorkbenchHomeThreadDisplayItem, { itemKind: "folder" }>["folder"];
    itemKind: "folder";
    projectId: string;
    threadKeys: ProjectThreadDisplayKey[];
  };
interface ThreadListShape {
  archivedEntries: ListHomeEntry[];
  mainEntries: ListHomeEntry[];
  pinnedItems: ListDisplayItem[];
  settledItems: ListDisplayItem[];
  snoozedItems: ListDisplayItem[];
  workingEntries: ListHomeEntry[];
}

/** The app server's placement for the selected projects, as slots; each row reads its own facts, pending or loaded. */
function listFromPlacement (
  placement: WorkspaceThreadPlacement,
  slots: Readonly<Record<string, WorkbenchThreadListingSlot>>,
  selectedProjectIds: readonly string[],
): ThreadListShape {
  const selected = new Set(selectedProjectIds);
  const entryFor = (key: string): ListHomeEntry[] => {
    const slot = slots[key];
    if (!slot?.logicalProjectId || !selected.has(slot.logicalProjectId)) return [];
    return [{ slot, projectId: slot.logicalProjectId, threadKey: ProjectThreadDisplayKeySchema.parse(key) }];
  };
  const items = (placed: readonly WorkspaceThreadPlacementItem[]): ListDisplayItem[] => placed.flatMap((item): ListDisplayItem[] => {
    if (item.kind === "thread") {
      return entryFor(item.key).map(entry => ({ entry, itemKind: "thread", threadKeys: [entry.threadKey] }));
    }
    if (!selected.has(item.projectId)) return [];
    const entries = item.keys.flatMap(entryFor);
    return entries.length ? [{
      entries, folder: item.folder, itemKind: "folder", projectId: item.projectId, threadKeys: entries.map(entry => entry.threadKey),
    }] : [];
  });
  return {
    archivedEntries: placement.archived.flatMap(entryFor),
    mainEntries: placement.main.flatMap(entryFor),
    pinnedItems: items(placement.pinned),
    settledItems: items(placement.settled),
    snoozedItems: items(placement.snoozed),
    workingEntries: (placement.working ?? []).flatMap(entryFor),
  };
}

/** A folder's header summarises its rows, so it reads those rows and their attention itself. */
function ListedThreadFolder ({ listEntries, ...props }: Omit<ComponentProps<typeof WorkbenchThreadFolder>, "entries" | "attentionLabelsByThreadId"> & {
  listEntries: readonly ListHomeEntry[];
}) {
  const listed = useThreads.rowsFor(listEntries.flatMap(entry => "slot" in entry ? [entry.threadKey] : []));
  const sidebars = useThreads.sidebars();
  const attentionLabelsByThreadId = useMemo(() => threadAttentionLabels(sidebars), [sidebars]);
  const entries = useMemo(() => {
    const byKey = new Map(listed.map(row => [getWorkbenchHomeThreadKey(row.logicalProjectId, row.entry) as string, row.entry]));
    return listEntries.flatMap(entry => {
      const row = "entry" in entry ? entry.entry : byKey.get(entry.threadKey);
      return row && row.entryKind !== "subagent" ? [row] : [];
    });
  }, [listEntries, listed]);
  return <WorkbenchThreadFolder {...props} attentionLabelsByThreadId={attentionLabelsByThreadId} entries={entries} />;
}

function itemThreadCount (item: ListDisplayItem) {
  return item.threadKeys.length;
}

/** Daemon projects hold chats; tasks never start there. */
function isChatProject (project: WorkbenchProjectOption | WorkbenchLogicalProject) {
  return "matchKey" in project ? isDaemonProject(project.matchKey) : project.kind === "daemon";
}

function itemKey (item: ListDisplayItem) {
  return item.itemKind === "folder"
    ? getWorkbenchHomeFolderKey(item.projectId, item.folder.folderId)
    : item.entry.threadKey;
}


export default function WorkbenchThreadList ({
  actions,
  attachedDaemonId = null,
  canCreateThread,
  chatTarget = null,
  controls,
  createTarget = null,
  createThreadLabel = "New task",
  currentTarget,
  folderSidebars,
  getThreadHref,
  logicalProjects,
  onCreateThread,
  presentation,
  projectId,
  projects,
  renderThreadTooltipDetails,
  selectedOwnerProjectId,
  selectedProjectIds,
}: {
  actions: ThreadActions;
  attachedDaemonId?: string | null;
  canCreateThread?: boolean;
  /** Where New chat launches; absent hides it. */
  chatTarget?: ChatProject | null;
  controls?: WorkbenchControls | null;
  createTarget?: {
    location: ProjectLocationReference | null;
    project: WorkbenchProjectOption | WorkbenchLogicalProject;
  } | null;
  createThreadLabel?: string;
  currentTarget: WorkbenchThreadTarget | null;
  /** Folder-sidebar lists (no app presentation) are built from these sidebars; logical lists read the listing. */
  folderSidebars?: {
    sidebars: WorkbenchProjectThreadSidebars;
    homeDisplayOrder: WorkbenchThreadDisplayOrder;
    homeDisplayOrderSupported: boolean;
    /** Single-project feed. When supplied it stands in for one project inside the combined list. */
    current?: { entries: WorkbenchThreadSidebarEntry[]; displayOrder: WorkbenchThreadDisplayOrder };
  };
  getThreadHref?: (target: WorkbenchThreadTarget, ownerProjectId?: string) => string | undefined;
  logicalProjects?: readonly WorkbenchLogicalProject[];
  onCreateThread: (ownerProjectId: string, options?: {
    folderId?: FolderId;
    location?: ProjectLocationReference;
  }) => void;
  presentation?: PresentationSnapshot | null;
  projectId?: string;
  projects: readonly (WorkbenchProjectOption | WorkbenchLogicalProject)[];
  renderThreadTooltipDetails?: (entry: WorkbenchThreadSidebarEntry) => ReactNode;
  selectedOwnerProjectId: string;
  selectedProjectIds: readonly string[];
}) {
  const rowRefs = useRef(new Map<string, HTMLAnchorElement>());
  const references = useReferenceLanding();
  const motion = useSidebarMotion();
  const [workingThreadsOpen, setWorkingThreadsOpen] = useState(false);
  const isShiftPressed = useNonTextInputShiftKey();
  const activeDragPayload = useWorkbenchDrag.activePayload();
  const client = useWorkbenchClientController();
  const projectHref = useWorkbenchProjectNavigation();
  const {
    openFolderKeys,
    preferences,
    setDisclosureOpen,
    setFolderOpen,
    setSettledThreadItemLimit,
  } = useWorkbenchSidebarPreferences();
  const homeDisplayOrderSupported = Boolean(logicalProjects && presentation && controls)
    || Boolean(folderSidebars?.homeDisplayOrderSupported);
  const showProjectEyebrow = selectedProjectIds.length > 1;
  const projectsById = useMemo(() => new Map<string, WorkbenchProjectOption | WorkbenchLogicalProject>(
    (logicalProjects ?? projects).map(project => [project.id, project] as const),
  ), [logicalProjects, projects]);
  // The list reads only its structure; each row reads its own facts, so one thread's activity re-renders one row.
  const structure = useThreads.structure();
  const listedArchivedCount = useThreads.archivedCount();
  const currentList = useMemo((): ThreadListShape => {
    // Logical lists are placed by the app server; until membership arrives there is nothing to place.
    if (logicalProjects && presentation) {
      return structure.placement
        ? listFromPlacement(structure.placement, structure.slots, selectedProjectIds)
        : { archivedEntries: [], mainEntries: [], pinnedItems: [], settledItems: [], snoozedItems: [], workingEntries: [] };
    }
    const list = projectWorkbenchHomeThreadList({
      projects: folderSidebars?.current && projectId
        ? [{ projectId, entries: folderSidebars.current.entries, displayOrder: folderSidebars.current.displayOrder }]
        : (folderSidebars?.sidebars.projects ?? []).filter(sidebar => selectedProjectIds.includes(sidebar.projectId)),
    }, folderSidebars?.homeDisplayOrder ?? {});
    return { ...list, ...partitionSnoozedThreadItems(list.snoozedItems) };
  }, [folderSidebars, logicalProjects, presentation, projectId, selectedProjectIds, structure]);
  const readRows = () => client.mounted?.threadSidebar.getListing?.().rows ?? [];
  const rowForPayload = (payload: WorkbenchThreadRowDragPayload) => readRows().find(row =>
    getWorkbenchThreadDisplayKey(row.entry) === payload.projectSourceKey
    && (row.logicalProjectId === payload.ownerProjectId
      || row.location.projectId === payload.ownerProjectId));
  const keyForPayload = (payload: WorkbenchThreadRowDragPayload) => {
    if (payload.type === "home-thread-row") return payload.sourceKey;
    if (!logicalProjects) return getProjectQualifiedThreadDisplayKey(
      payload.ownerProjectId, payload.projectSourceKey,
    );
    const row = rowForPayload(payload);
    return row ? getWorkbenchHomeThreadKey(row.logicalProjectId, row.entry) : null;
  };
  const moveHome = actions.onHomeMove;
  const list = currentList;
  const archivedPlacementKeys = new Set(list.archivedEntries.map(entry => entry.threadKey));
  const settledLimit = preferences.settledThreadItemLimit;
  const historyItems: ListDisplayItem[] = [
    ...list.settledItems,
    ...list.archivedEntries.map(entry => ({ entry, itemKind: "thread" as const, threadKeys: [entry.threadKey] as [ProjectThreadDisplayKey] })),
  ];
  let settledThreadCount = 0;
  const displayedHistoryItems = historyItems.filter((item, index) => {
    const count = itemThreadCount(item);
    if (settledThreadCount >= settledLimit && index > 0) return false;
    settledThreadCount += count;
    return true;
  });
  const displayedSettledThreadCount = displayedHistoryItems.reduce((count, item) => count + itemThreadCount(item), 0);
  // Archived rows load in pages; count every archived thread so "Load more" reaches the unloaded ones.
  const archivedThreadCount = Math.max(list.archivedEntries.length, listedArchivedCount);
  // Settled rows load only up to the open page; the placement still counts every settled thread.
  const listedSettledThreadCount = list.settledItems.reduce((count, item) => count + itemThreadCount(item), 0);
  const settledThreadTotal = Math.max(listedSettledThreadCount, structure.placement?.settledCount ?? 0);
  const historyThreadCount = settledThreadTotal + archivedThreadCount;
  // Closing keeps settled rows loaded until the section has eased shut; unloading mid-ease collapses it at once.
  const [settledEasingShut, setSettledEasingShut] = useState(false);
  const settledDemand = preferences.settledThreadsOpen || settledEasingShut ? settledLimit : 0;
  useEffect(() => { controls?.setSettledThreadLimit(settledDemand); }, [controls, settledDemand]);
  const remainingSettledThreadCount = historyThreadCount - displayedSettledThreadCount;
  // Settled rows arrive a roundtrip after the section opens; placeholders hold their room meanwhile.
  const settledRowsLoading = preferences.settledThreadsOpen
    ? Math.max(0, Math.min(settledLimit, structure.placement?.settledCount ?? 0) - listedSettledThreadCount) : 0;
  const archivedDemand = preferences.settledThreadsOpen && archivedThreadCount ? settledLimit : null;
  useEffect(() => {
    if (!controls || archivedDemand === null) return;
    controls.setArchivedThreadLimit(archivedDemand);
    return () => controls.setArchivedThreadLimit(null);
  }, [archivedDemand, controls]);
  const nextSettledThreadCount = Math.min(SETTLED_THREAD_PAGE_SIZE, remainingSettledThreadCount);
  const visibleRows = (items: ListDisplayItem[]) => items.flatMap(item => item.itemKind === "folder"
    ? openFolderKeys.has(itemKey(item)) ? item.entries : []
    : [item.entry]);
  const navigableEntries = [
    ...visibleRows(list.pinnedItems),
    ...list.mainEntries,
    ...(workingThreadsOpen ? list.workingEntries : []),
    ...(preferences.snoozedThreadsOpen ? visibleRows(list.snoozedItems) : []),
    ...(preferences.settledThreadsOpen ? visibleRows(displayedHistoryItems) : []),
  ];
  const hasSelectedEntry = navigableEntries.some((homeEntry) =>
    isWorkbenchThreadTargetSelected(targetForRowEntry(homeEntry), currentTarget));
  const focusRow = (event: ReactKeyboardEvent<HTMLAnchorElement>, threadKey: string) => {
    const index = navigableEntries.findIndex(entry => entry.threadKey === threadKey);
    let next = index;
    if (event.key === "ArrowDown") next = Math.min(navigableEntries.length - 1, index + 1);
    else if (event.key === "ArrowUp") next = Math.max(0, index - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = navigableEntries.length - 1;
    else return;
    event.preventDefault();
    const nextEntry = navigableEntries[next];
    if (nextEntry) rowRefs.current.get(nextEntry.threadKey)?.focus();
  };
  const rowContext: ThreadListRowContext = {
    actions, attachedDaemonId, controls, currentTarget, focusRow, getThreadHref, hasSelectedEntry,
    firstThreadKey: navigableEntries[0]?.threadKey ?? null, homeDisplayOrderSupported, isShiftPressed, logicalProjects,
    references,
    projectHref, projectsById, readRowForPayload: rowForPayload,
    registerRow: (threadKey, node) => { if (node) rowRefs.current.set(threadKey, node); else rowRefs.current.delete(threadKey); },
    renderThreadTooltipDetails, selectedOwnerProjectId, showProjectEyebrow,
  };

  const renderEntry = (
    listEntry: ListHomeEntry,
    reorderSection?: WorkbenchThreadDisplaySection,
    placementFolder: Extract<WorkbenchHomeThreadDisplayItem, { itemKind: "folder" }>["folder"] | null = null,
    placementSection?: WorkbenchThreadDragSection | "archived",
  ) => (
    <WorkbenchThreadListRow
      context={rowContext}
      key={listEntry.threadKey}
      listEntry={listEntry}
      placementFolder={placementFolder}
      placementSection={placementSection}
      reorderSection={reorderSection}
    />
  );

  const renderDropMarker = (
    key: string,
    beforeKey: string | null,
    section: WorkbenchThreadDisplaySection,
    destinationFolderKey: string | null,
    destinationProjectId: string | null,
  ) => homeDisplayOrderSupported ? (
    <DropTarget
      as="li"
      className="m-0 list-none"
      dropTargetId={WORKBENCH_THREAD_ORDER_DROP_TARGET_ID}
      key={`before:${destinationFolderKey ?? "root"}:${key}`}
      range={THREAD_ORDER_DROP_RANGE}
      enabled={(payload) => isWorkbenchThreadRowDragPayload(payload)
        ? canMoveWorkbenchThreadRowToSection(
          payload,
          section,
          destinationFolderKey === null ? undefined : destinationProjectId ?? undefined,
        )
        : payload.type === "home-thread-folder"
        && payload.section === section
        && destinationFolderKey === null}
      onDrop={(payload) => {
        if (isWorkbenchThreadRowDragPayload(payload)) {
          const dropKey = keyForPayload(payload);
          if (dropKey) moveHome(dropKey, section, destinationFolderKey, beforeKey);
        } else if (payload.type === "home-thread-folder") {
          moveHome(payload.sourceKey, section, destinationFolderKey, beforeKey);
        }
      }}
      preview={(payload) => isWorkbenchThreadRowDragPayload(payload) && section !== "settled"
        ? { action: section, label: `move to ${section}` }
        : null}
    >
      {({ selected }) => <div aria-hidden="true" className={`
        pointer-events-none relative z-30 h-px rounded-full transition-[background-color,transform] duration-150 ease-out
        motion-reduce:transition-none
        ${selected ? "scale-y-200 bg-accent" : "bg-transparent"}
      `} data-thread-insertion-target={section} />}
    </DropTarget>
  ) : null;

  const renderFolderTooltip = (item: Extract<ListDisplayItem, { itemKind: "folder" }>) => (
    <ul className="m-0 flex w-[min(28rem,calc(100vw-2rem))] max-w-full list-none flex-col gap-0.5 p-0">
      {item.entries.map((listEntry) => (
        <WorkbenchThreadListRow context={rowContext} key={`tooltip:${listEntry.threadKey}`} listEntry={listEntry} presentation="preview" />
      ))}
    </ul>
  );

  const renderFolderCreateThread = (item: Extract<ListDisplayItem, { itemKind: "folder" }>) => {
    const target = { folderId: item.folder.folderId, kind: "new" as const };
    const logicalProject = logicalProjects?.find(project => project.id === item.projectId);
    if (client.mounted?.presentationClient && !logicalProject) return null;
    const location = logicalProject?.locations.find(candidate => candidate.project)?.target
      ?? logicalProject?.locations[0]?.target ?? null;
    const selected = item.projectId === selectedOwnerProjectId
      && isWorkbenchThreadTargetSelected(target, currentTarget);
    return (
      <a
        href={getThreadHref ? getThreadHref(target, item.projectId) : projectHref(logicalProject
          ? createLogicalThreadRoute(null, logicalProject.id, location, target)
          : createHomeThreadRoute(item.projectId, target))}
        aria-current={selected ? "page" : undefined}
        className={`
          ${workbenchOptionRowClassName} min-h-9 w-full md:min-h-8
          ${selected ? `${workbenchOptionSelectedClassName} font-semibold text-text` : `${workbenchOptionHoverClassName} border-transparent text-fg/muted hover:text-text`}
        `}
        onClick={(event) => {
          if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          event.preventDefault();
          onCreateThread(item.projectId, { folderId: item.folder.folderId });
        }}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <span className="inline-flex min-w-0 items-center gap-2">
          <SparkleIcon className="shrink-0" size={16} />
          <span className={`${workbenchThreadListLabelClassName}${selected ? " font-semibold" : ""}`}>{createThreadLabel}</span>
        </span>
      </a>
    );
  };

  const renderFolderEntries = (item: Extract<ListDisplayItem, { itemKind: "folder" }>) => {
    const folderKey = getWorkbenchHomeFolderKey(item.projectId, item.folder.folderId);
    return (
      <DropTargetBoundary className="min-w-0 px-1">
        <ul className="m-0 flex flex-col gap-0.5 p-0">
          {item.entries.flatMap((entry) => [
            renderDropMarker(entry.threadKey, entry.threadKey, item.folder.section, folderKey, item.projectId),
            renderEntry(entry, item.folder.section, item.folder),
          ])}
          {renderDropMarker("", null, item.folder.section, folderKey, item.projectId)}
        </ul>
      </DropTargetBoundary>
    );
  };

  const renderSection = (items: ListDisplayItem[], section: WorkbenchThreadDisplaySection) => (
    <ul className={`m-0 flex flex-col gap-0.5 p-0 ${section === "settled" ? "thread-rows:content-visibility-row" : ""}`}>
      {items.flatMap((item) => {
        const key = itemKey(item);
        const beforeKey = item.threadKeys[0] ?? null;
        if (item.itemKind === "thread") {
          return [
            renderDropMarker(key, beforeKey, section, null, null),
            renderEntry(item.entry, section),
          ];
        }
        const project = projectsById.get(item.projectId) ?? null;
        if (!project && showProjectEyebrow) return [];
        return [
          renderDropMarker(key, beforeKey, section, null, null),
          <li className="m-0 list-none" key={key} {...motion.motionKey(key)}>
            <ListedThreadFolder
              autoFocusName={actions.autoFocusFolderId === item.folder.folderId}
              canPrependThread={(payload) => canMoveWorkbenchThreadRowToSection(payload, section, item.projectId)
                && !item.folder.threadKeys.includes(payload.projectSourceKey)}
              listEntries={item.entries}
              folder={item.folder}
              homeFolderKey={key}
              onAutoFocusComplete={actions.onAutoFocusFolderComplete}
              onOpenChange={(open) => setFolderOpen(item.projectId, item.folder.folderId, open)}
              onPrependThread={(payload) => {
                const sourceKey = keyForPayload(payload);
                if (sourceKey) moveHome(sourceKey, section, key, item.entries[0]?.threadKey ?? null);
              }}
              onRename={title => actions.onRenameFolder(item.folder.folderId, title, ProjectIdSchema.parse(item.projectId))}
              open={openFolderKeys.has(key)}
              project={project ?? undefined}
              tooltip={renderFolderTooltip(item)}
            >
              {section === "settled" ? null : renderFolderCreateThread(item)}
              {renderFolderEntries(item)}
            </ListedThreadFolder>
          </li>,
        ];
      })}
      {renderDropMarker("", null, section, null, null)}
    </ul>
  );

  const priorityTarget = (priority: WorkbenchThreadPriority) => (
    <WorkbenchThreadPriorityDropZone
      activePayload={activeDragPayload}
      onDrop={(payload) => {
        // Logical pinned and snoozed drops also choose a position: the home layout move changes priority first.
        const row = logicalProjects ? rowForPayload(payload) : null;
        if (row && priority !== "main") moveHome(getWorkbenchHomeThreadKey(row.logicalProjectId, row.entry), priority, null, null);
        else actions.onSetPriority(payload, priority);
      }}
      priority={priority}
    />
  );

  const ownerProject = projectsById.get(selectedOwnerProjectId);
  // Tasks never start in the chat project; with only it selected, New task waits for a project.
  const resolvedCreateProject = createTarget?.project
    ?? (ownerProject && !isChatProject(ownerProject) ? ownerProject : null);
  const canCreate = canCreateThread ?? Boolean(client.mounted && (!client.mounted.presentationClient
    || resolvedCreateProject && "matchKey" in resolvedCreateProject
    && resolvedCreateProject.locations.some(location => location.project)));
  const createLocation = createTarget?.location ?? (resolvedCreateProject && "matchKey" in resolvedCreateProject
    ? resolvedCreateProject.locations.find(location => location.project)?.target ?? null : null);
  const createProjectId = createLocation?.projectId ?? resolvedCreateProject?.id ?? "";
  const newTargetSelected = isWorkbenchThreadTargetSelected({ kind: "new" }, currentTarget);
  const blankThreadSelected = resolvedCreateProject?.id === selectedOwnerProjectId && newTargetSelected;
  const blankChatSelected = chatTarget?.project.id === selectedOwnerProjectId && newTargetSelected;
  const createThread = () => onCreateThread(createProjectId, createLocation ? { location: createLocation } : undefined);
  const createChat = chatTarget
    ? () => onCreateThread(chatTarget.location.projectId, { location: chatTarget.location }) : null;
  const createRowClassName = (selected: boolean) => `
    ${workbenchOptionRowClassName} min-h-9 w-full md:min-h-8
    ${selected ? `${workbenchOptionSelectedClassName} font-semibold text-text` : `${workbenchOptionHoverClassName} border-transparent text-fg/muted hover:text-text`}
  `;
  const followCreateLink = (create: () => void) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    create();
  };
  const chatRow = chatTarget && createChat ? (
    <a
      aria-current={blankChatSelected ? "page" : undefined}
      className={createRowClassName(blankChatSelected)}
      href={projectHref(createLogicalThreadRoute(null, chatTarget.project.id, chatTarget.location, { kind: "new" }))}
      onClick={followCreateLink(createChat)}
      onPointerDown={(event) => { event.stopPropagation(); }}
    >
      <span className="inline-flex min-w-0 items-center gap-2">
        <MessageCircleIcon className="shrink-0" size={16} />
        <span className={`${workbenchThreadListLabelClassName}${blankChatSelected ? " font-semibold" : ""}`}>New chat</span>
      </span>
    </a>
  ) : null;
  const unavailableTaskRow = chatRow ? (
    <span
      aria-disabled="true"
      className={`${createRowClassName(false)} cursor-default opacity-50 hover:text-fg/muted`}
      {...tooltip("Select a project to start a task")}
    >
      <span className="inline-flex min-w-0 items-center gap-2">
        <SparkleIcon className="shrink-0" size={16} />
        <span className={workbenchThreadListLabelClassName}>{createThreadLabel}</span>
      </span>
    </span>
  ) : null;
  return (
    <DropTargetBoundary className="space-y-1">
      <div className={chatRow ? "mt-1 grid grid-cols-2 gap-1" : "mt-1"}>
      {resolvedCreateProject && canCreate ? <div className="relative">
        {isWorkbenchReferenceDragPayload(activeDragPayload) ? (
          <DropTarget
            className="pointer-events-none absolute inset-0 z-30 rounded-[0.8rem]"
            dropTargetId={WORKBENCH_NEW_THREAD_DROP_TARGET_ID}
            enabled={isWorkbenchReferenceDragPayload}
            onDrop={(payload) => {
              if (!isWorkbenchReferenceDragPayload(payload)) return;
              references.seedNewThread(createProjectId, payload.reference);
              createThread();
            }}
            preview={(payload) => isWorkbenchReferenceDragPayload(payload)
              ? { action: "newThread", label: `new thread with ${ReferenceLanding.label(payload.reference)}` } : null}
            selectionPriority={200}
          >
            {({ selected }) => (
              <div
                aria-hidden="true"
                className={`
                  absolute inset-0 rounded-[0.8rem] ring-2 ring-inset transition
                  ${selected ? "bg-accent-soft/50 ring-accent opacity-100" : "ring-transparent opacity-0"}
                `}
              />
            )}
          </DropTarget>
        ) : null}
        <a
        href={getThreadHref ? getThreadHref({ kind: "new" }, createProjectId) : projectHref("matchKey" in resolvedCreateProject
          ? createLogicalThreadRoute(null, resolvedCreateProject.id, createLocation, { kind: "new" })
          : createHomeThreadRoute(resolvedCreateProject.id, { kind: "new" }))}
        aria-current={blankThreadSelected ? "page" : undefined}
        className={createRowClassName(blankThreadSelected)}
        onClick={followCreateLink(createThread)}
        onPointerDown={(event) => { event.stopPropagation(); }}
      >
        <span className="inline-flex min-w-0 items-center gap-2">
          <SparkleIcon className="shrink-0" size={16} />
          <span className={`${workbenchThreadListLabelClassName}${blankThreadSelected ? " font-semibold" : ""}`}>{createThreadLabel}</span>
        </span>
      </a></div> : unavailableTaskRow ?? (canCreate ? null : <div className="px-2 py-2 text-[0.78rem] text-fg/muted">
        {client.mounted?.presentationClient && logicalProjects?.length
          ? "Project folder unavailable" : "Waiting for project identities"}
      </div>)}
      {chatRow}
      </div>
      <div ref={motion.container} role="tablist" aria-label="Threads" className="relative min-w-0">
        <div ref={motion.overlay} aria-hidden="true" className="pointer-events-none absolute inset-0 z-20" />
        {list.pinnedItems.length ? renderSection(list.pinnedItems, "pinned") : priorityTarget("pinned")}
        {priorityTarget("main")}
        {list.mainEntries.length
          ? <ul className="m-0 flex flex-col gap-1 p-0">{list.mainEntries.map((entry) => renderEntry(entry, undefined, null, "main"))}</ul>
          : null}
        {list.workingEntries.length ? (
          <Disclosure
            {...motion.motionKey("section:working")}
            animated
            className="mt-2"
            keepMounted
            hideChevron
            open={workingThreadsOpen}
            onToggle={event => setWorkingThreadsOpen(event.currentTarget.open)}
            summary={<span className="inline-flex items-center gap-2"><EllipsisIcon /><span>Working threads</span></span>}
            summaryClassName="pl-2 text-[0.72rem] font-medium leading-[1.5] text-fg/muted"
          >
            <ul className="m-0 flex flex-col gap-1 p-0">
              {list.workingEntries.map(entry => renderEntry(entry, undefined, null, "snoozed"))}
            </ul>
          </Disclosure>
        ) : null}
        {list.snoozedItems.length ? (
          <Disclosure
            {...motion.motionKey("section:snoozed")}
            animated
            className="mt-2"
            keepMounted
            hideChevron={true}
            open={preferences.snoozedThreadsOpen}
            onToggle={(event) => setDisclosureOpen("snoozedThreadsOpen", event.currentTarget.open)}
            summary={<span className="inline-flex items-center gap-2"><SnoozedThreadIcon /><span>Snoozed threads</span></span>}
            summaryClassName="pl-2 text-[0.72rem] font-medium leading-[1.5] text-fg/muted"
          >
            {renderSection(list.snoozedItems, "snoozed")}
          </Disclosure>
        ) : priorityTarget("snoozed")}
        {historyThreadCount ? (
          <Disclosure
            {...motion.motionKey("section:settled")}
            animated
            className="mt-2"
            hideChevron={true}
            open={preferences.settledThreadsOpen}
            onContentHidden={() => setSettledEasingShut(false)}
            onToggle={(event) => {
              setSettledEasingShut(!event.currentTarget.open);
              setDisclosureOpen("settledThreadsOpen", event.currentTarget.open);
            }}
            summary={<span className="inline-flex items-center gap-2"><CheckIcon /><span>Settled threads</span></span>}
            summaryClassName="pl-2 text-[0.72rem] font-medium leading-[1.5] text-fg/muted"
          >
            {renderSection(displayedHistoryItems.filter(item => item.itemKind === "folder" || !archivedPlacementKeys.has(item.entry.threadKey)), "settled")}
            {settledRowsLoading ? <SidebarLoadingSkeleton ariaLabel="Loading settled threads" rows={settledRowsLoading} threadRows /> : null}
            {displayedHistoryItems.some(item => item.itemKind === "thread" && archivedPlacementKeys.has(item.entry.threadKey)) ? (
              <h3 {...motion.motionKey("section:archived")} className="mt-4 mb-1 text-[0.72rem] font-medium text-fg/muted">Archived threads</h3>
            ) : null}
            <ul className="m-0 flex flex-col gap-1 p-0 thread-rows:content-visibility-row">
              {displayedHistoryItems.flatMap(item => item.itemKind === "thread" && archivedPlacementKeys.has(item.entry.threadKey) ? [renderEntry(item.entry, undefined, null, "archived")] : [])}
            </ul>
            {remainingSettledThreadCount > 0 ? (
              <button
                {...motion.motionKey("settled:load-more")}
                type="button"
                aria-label={`Load ${nextSettledThreadCount} more historical threads`}
                className={`${workbenchThreadListButtonClassName} mt-1 justify-center text-center text-[0.72rem] font-medium text-fg/muted`}
                onClick={() => setSettledThreadItemLimit(preferences.settledThreadItemLimit + SETTLED_THREAD_PAGE_SIZE)}
              >
                Load {nextSettledThreadCount} more
              </button>
            ) : null}
          </Disclosure>
        ) : null}
      </div>
    </DropTargetBoundary>
  );
}
