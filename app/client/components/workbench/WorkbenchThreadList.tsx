/*
 * Exports:
 * - default WorkbenchThreadList: render pinned, main, working, snoozed, and settled sections from listing structure or folder sidebars,
 *   home folders gathered at their highest member with their lower members in sub-sections, inline or counted,
 *   with New task (also opening a new task seeded with a dropped reference; unavailable while only chats are selected) and
 *   New chat create rows. Settled rows load while
 *   that section shows, placeholders holding their room until they land.
 */
"use client";

import {
  useEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent,
  type ReactNode,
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
  WORKBENCH_THREAD_ROW_ACTION_DROP_TARGET_ID,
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
import { CheckIcon, EllipsisIcon, FolderOutputIcon, MessageCircleIcon, SnoozedThreadIcon, SparkleIcon } from "./workbench-icons";
import { tooltip } from "../ui/tooltip-attributes";
import type { ChatProject } from "../../workbench/project/project-selection";
import { useWorkbenchSidebarPreferences } from "./workbench-sidebar-preferences-context";
import WorkbenchThreadFolder from "./WorkbenchThreadFolder";
import WorkbenchThreadListRow, { targetForRowEntry, type ThreadListRowContext, type ThreadListRowEntry } from "./WorkbenchThreadListRow";
import { threadAttentionLabels } from "./thread-attention";
import WorkbenchThreadPriorityDropZone, { ThreadDropPill } from "./WorkbenchThreadPriorityDropZone";
import WorkbenchThreadSidebarActionsProvider from "./WorkbenchThreadSidebarActions";
import useSidebarMotion from "./sidebar/use-sidebar-motion";
import SidebarLoadingSkeleton from "./SidebarLoadingSkeleton";
import TickText from "../ui/TickText";
import { SidebarPlacement } from "../../workbench/thread/sidebar-placement-edits";
import { deriveSidebarTree, type SidebarTier, type SidebarTreeFolder, type SidebarTreeItem } from "../../workbench/thread/sidebar-tree";
import { HomeFolders } from "workbench-shared/workbench/thread/home-folders";

const SETTLED_THREAD_PAGE_SIZE = 50;
const THREAD_ORDER_DROP_RANGE = { x: 24, y: 100_000 } as const;
type ThreadActions = ReturnType<typeof WorkbenchThreadSidebarActionsProvider.useActions>;

type ListHomeEntry = ThreadListRowEntry;
type ListHomeFolder = {
  entries: ListHomeEntry[];
  itemKind: "homeFolder";
  rows: ListHomeEntry[];
  snoozed: ListHomeEntry[];
  threadKeys: ProjectThreadDisplayKey[];
  tree: SidebarTreeFolder;
  working: ListHomeEntry[];
};
type ListDisplayItem =
  | { entry: ListHomeEntry; itemKind: "thread"; threadKeys: [ProjectThreadDisplayKey] }
  | {
    entries: ListHomeEntry[];
    folder: Extract<WorkbenchHomeThreadDisplayItem, { itemKind: "folder" }>["folder"];
    itemKind: "folder";
    projectId: string;
    threadKeys: ProjectThreadDisplayKey[];
  }
  | ListHomeFolder;
interface ThreadListShape {
  archivedEntries: ListHomeEntry[];
  mainItems: ListDisplayItem[];
  pinnedItems: ListDisplayItem[];
  settledItems: ListDisplayItem[];
  snoozedItems: ListDisplayItem[];
  workingItems: ListDisplayItem[];
}

const EMPTY_LIST: ThreadListShape = { archivedEntries: [], mainItems: [], pinnedItems: [], settledItems: [], snoozedItems: [], workingItems: [] };

const threadItem = (entry: ListHomeEntry): ListDisplayItem => ({ entry, itemKind: "thread", threadKeys: [entry.threadKey] });

/**
 * The app server's placement for the selected projects, as slots; each row reads its own facts, pending or loaded.
 * Home folders gather at their highest member.
 */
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
  const tree = deriveSidebarTree(placement, key => entryFor(key).length > 0);
  const items = (placed: readonly SidebarTreeItem[]): ListDisplayItem[] => placed.flatMap((item): ListDisplayItem[] => {
    if (item.kind === "thread") return entryFor(item.key).map(threadItem);
    if (item.kind === "homeFolder") {
      const rows = item.rows.flatMap(entryFor);
      const working = item.working.flatMap(entryFor);
      const snoozed = item.snoozed.flatMap(entryFor);
      const entries = [...rows, ...working, ...snoozed];
      return [{ entries, itemKind: "homeFolder", rows, snoozed, threadKeys: entries.map(entry => entry.threadKey), tree: item, working }];
    }
    if (!selected.has(item.projectId)) return [];
    const entries = item.keys.flatMap(entryFor);
    return entries.length ? [{
      entries, folder: item.folder, itemKind: "folder", projectId: item.projectId, threadKeys: entries.map(entry => entry.threadKey),
    }] : [];
  });
  return {
    archivedEntries: placement.archived.flatMap(entryFor),
    mainItems: items(tree.main),
    pinnedItems: items(tree.pinned),
    settledItems: items(placement.settled),
    snoozedItems: items(tree.snoozed),
    workingItems: items(tree.working),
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

/** A home folder's members below its own section, in a small disclosure of their own. */
function HomeFolderSubsection ({ children, kind }: {
  children: ReactNode[];
  kind: "working" | "snoozed";
}) {
  const [open, setOpen] = useState(false);
  if (!children.length) return null;
  const Icon = kind === "working" ? EllipsisIcon : SnoozedThreadIcon;
  const label = <span className="inline-flex items-center gap-2"><Icon size={14} /><span>{kind === "working" ? "Working" : "Snoozed"}</span>
    <TickText className="font-mono" text={String(children.length)} /></span>;
  const labelClassName = "pl-2 text-[0.72rem] font-medium leading-[1.5] text-fg/muted";
  return (
    <div className="mt-1">
      <Disclosure animated hideChevron keepMounted open={open}
        onToggle={event => setOpen(event.currentTarget.open)} summary={label} summaryClassName={labelClassName}>
        <ul className="m-0 flex flex-col gap-0.5 p-0">{children}</ul>
      </Disclosure>
    </div>
  );
}

// Working and snoozed sections clip while they animate, so they widen by the folder bleed and pad their rows back in.
const sectionDisclosureClassName = "-mx-1 mt-2 w-[calc(100%+0.5rem)] !max-w-none";
const sectionSummaryClassName = "pl-3 text-[0.72rem] font-medium leading-[1.5] text-fg/muted";

/** Where a drop would land between rows: a hairline in manual sections, or a rounded line with a dot where it joins a folder. */
function InsertionLine ({ dotted, section, selected }: { dotted: boolean; section: string; selected: boolean }) {
  return dotted ? (
    <div aria-hidden="true" className="pointer-events-none relative z-30 mx-2 h-px" data-thread-insertion-target={section}>
      <div className={`
        absolute inset-x-0 top-1/2 h-0.5 -translate-y-1/2 origin-left rounded-full bg-accent transition-[opacity,transform] duration-150 ease-out
        motion-reduce:transition-none ${selected ? "scale-x-100 opacity-100" : "scale-x-90 opacity-0"}
      `} />
      <div className={`absolute -left-1 top-1/2 size-2 -translate-y-1/2 rounded-full border-2 border-accent bg-bg transition-opacity duration-150 ${selected ? "opacity-100" : "opacity-0"}`} />
    </div>
  ) : <div aria-hidden="true" className={`
    pointer-events-none relative z-30 h-px rounded-full transition-[background-color,transform] duration-150 ease-out
    motion-reduce:transition-none
    ${selected ? "scale-y-200 bg-accent" : "bg-transparent"}
  `} data-thread-insertion-target={section} />;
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
    : item.itemKind === "homeFolder" ? HomeFolders.itemKey(item.tree.folder.folderId) : item.entry.threadKey;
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
      return structure.placement ? listFromPlacement(structure.placement, structure.slots, selectedProjectIds) : EMPTY_LIST;
    }
    const list = projectWorkbenchHomeThreadList({
      projects: folderSidebars?.current && projectId
        ? [{ projectId, entries: folderSidebars.current.entries, displayOrder: folderSidebars.current.displayOrder }]
        : (folderSidebars?.sidebars.projects ?? []).filter(sidebar => selectedProjectIds.includes(sidebar.projectId)),
    }, folderSidebars?.homeDisplayOrder ?? {});
    const { snoozedItems, workingEntries } = partitionSnoozedThreadItems(list.snoozedItems);
    return {
      archivedEntries: list.archivedEntries, mainItems: list.mainEntries.map(threadItem), pinnedItems: list.pinnedItems,
      settledItems: list.settledItems, snoozedItems, workingItems: workingEntries.map(threadItem),
    };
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
  const visibleRows = (items: ListDisplayItem[]) => items.flatMap(item => item.itemKind === "thread"
    ? [item.entry]
    : openFolderKeys.has(itemKey(item)) ? item.entries : []);
  const navigableEntries = [
    ...visibleRows(list.pinnedItems),
    ...visibleRows(list.mainItems),
    ...(workingThreadsOpen ? visibleRows(list.workingItems) : []),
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
    // An app server that keeps home folders lists them, even none; rows then group into them instead of section folders.
    homeFolders: structure.placement?.homeFolders && logicalProjects ? {
      folderOf: key => structure.placement ? SidebarPlacement.homeFolderOf(structure.placement, key) : null,
      isOpen: folderId => openFolderKeys.has(getWorkbenchHomeFolderKey("home", folderId)),
      keyForPayload,
    } : null,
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
    /** Where a dragged thread lands; a pinned home folder is no thread position, so threads land at its own spot. */
    threadBeforeKey: string | null = beforeKey,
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
          if (dropKey) moveHome(dropKey, section, destinationFolderKey, threadBeforeKey);
        } else if (payload.type === "home-thread-folder") {
          const homeFolderId = HomeFolders.folderIdOfItemKey(payload.sourceKey);
          if (homeFolderId) actions.onHomeFolder({ kind: "priority", folderId: homeFolderId, priority: "pinned", beforeKey });
          else moveHome(payload.sourceKey, section, destinationFolderKey, beforeKey);
        }
      }}
      preview={(payload) => isWorkbenchThreadRowDragPayload(payload) && section !== "settled"
        ? { action: section, label: `move to ${section}` }
        : null}
    >
      {({ selected }) => <InsertionLine dotted={false} section={section} selected={selected} />}
    </DropTarget>
  ) : null;

  // An open home folder takes a dragged thread between its rows; its order stays the main list's, so any line joins.
  const renderJoinLine = (folder: SidebarTreeFolder["folder"], key: string, sourceKey: string | null) => sourceKey ? (
    <DropTarget
      as="li"
      className="m-0 list-none"
      dropTargetId={WORKBENCH_THREAD_ROW_ACTION_DROP_TARGET_ID}
      key={`join:${folder.folderId}:${key}`}
      range={THREAD_ORDER_DROP_RANGE}
      enabled={isWorkbenchThreadRowDragPayload}
      onDrop={() => actions.onHomeFolder({ kind: "join", folderId: folder.folderId, sourceKey })}
      preview={() => ({ action: "folder", label: `add to ${folder.title}` })}
      selectionPriority={110}
    >
      {({ selected }) => <InsertionLine dotted section="main" selected={selected} />}
    </DropTarget>
  ) : null;

  const renderFolderTooltip = (item: Extract<ListDisplayItem, { itemKind: "folder" | "homeFolder" }>) => (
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

  const tierSection = (tier: SidebarTier): WorkbenchThreadDragSection => tier === "working" ? "snoozed" : tier;
  const renderHomeFolder = (item: ListHomeFolder) => {
    const key = itemKey(item);
    const { folder, anchor } = item.tree;
    const projects = [...new Set(item.entries.map(entry => entry.projectId))].flatMap(id => {
      const project = projectsById.get(id);
      return project ? [project] : [];
    });
    const members = new Set<string>(item.tree.folder.keys);
    const draggedKey = isWorkbenchThreadRowDragPayload(activeDragPayload) ? keyForPayload(activeDragPayload) : null;
    const draggedMember = draggedKey && members.has(draggedKey) ? draggedKey : null;
    const open = openFolderKeys.has(getWorkbenchHomeFolderKey("home", folder.folderId));
    // Open, it takes a newcomer on the lines between its rows instead of on its header or rows.
    const joining = open && draggedKey && !draggedMember ? draggedKey : null;
    const rows = (entries: readonly ListHomeEntry[], tier: SidebarTier) => entries.map(entry => renderEntry(entry, undefined, null, tierSection(tier)));
    const mainRows = joining
      ? [...item.rows.flatMap(entry => [renderJoinLine(folder, entry.threadKey, joining), renderEntry(entry, undefined, null, tierSection(anchor))]),
        renderJoinLine(folder, "end", joining)]
      : rows(item.rows, anchor);
    return (
      <li className="m-0 list-none" key={key} {...motion.motionKey(key)}>
        <ListedThreadFolder
          autoFocusName={actions.autoFocusFolderId === folder.folderId}
          canPrependThread={(payload) => {
            const sourceKey = keyForPayload(payload);
            return Boolean(!open && sourceKey && !members.has(sourceKey));
          }}
          folder={{ folderId: folder.folderId, section: "pinned", threadKeys: [], title: folder.title }}
          homeFolderKey={anchor === "pinned" ? key : undefined}
          home={{
            anchor, projects,
            contextMenu: rename => actions.getHomeFolderContextMenu(folder, rename),
            onDissolve: folder.keys.length === 2 ? () => actions.onHomeFolder({ kind: "dissolve", folderId: folder.folderId }) : null,
          }}
          listEntries={item.entries}
          onAutoFocusComplete={actions.onAutoFocusFolderComplete}
          onOpenChange={(open) => setFolderOpen("home", folder.folderId, open)}
          onPrependThread={(payload) => {
            const sourceKey = keyForPayload(payload);
            if (sourceKey) actions.onHomeFolder({ kind: "join", folderId: folder.folderId, sourceKey });
          }}
          onRename={title => actions.onRenameHomeFolder(folder.folderId, title)}
          open={open}
          project={projects.length === 1 && showProjectEyebrow ? projects[0] : undefined}
          tooltip={renderFolderTooltip(item)}
          leaveTarget={draggedMember ? (
            <DropTarget
              className="relative mx-1 mt-1"
              dropTargetId={WORKBENCH_THREAD_ROW_ACTION_DROP_TARGET_ID}
              enabled={isWorkbenchThreadRowDragPayload}
              onDrop={() => actions.onHomeFolder({ kind: "leave", sourceKey: draggedMember })}
              preview={() => ({ action: "folder", label: `take out of ${folder.title}` })}
              selectionPriority={120}
            >
              {({ selected }) => <ThreadDropPill Icon={FolderOutputIcon} label={`Take out of ${folder.title}`} selected={selected} />}
            </DropTarget>
          ) : null}
        >
          <DropTargetBoundary className="min-w-0 px-1 pb-1">
            <ul className="m-0 flex flex-col gap-0.5 p-0">{mainRows}</ul>
            <HomeFolderSubsection kind="working">{rows(item.working, "working")}</HomeFolderSubsection>
            <HomeFolderSubsection kind="snoozed">{rows(item.snoozed, "snoozed")}</HomeFolderSubsection>
          </DropTargetBoundary>
        </ListedThreadFolder>
      </li>
    );
  };
  const renderItems = (items: ListDisplayItem[], placementSection: WorkbenchThreadDragSection) => items.map(item => item.itemKind === "homeFolder"
    ? renderHomeFolder(item)
    : item.itemKind === "thread" ? renderEntry(item.entry, undefined, null, placementSection) : null);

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
        if (item.itemKind === "homeFolder") return section === "pinned"
          ? [renderDropMarker(key, key, section, null, null, item.tree.folder.pinnedBeforeKey ?? null), renderHomeFolder(item)]
          : [renderHomeFolder(item)];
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
        {list.mainItems.length
          ? <ul className="m-0 flex flex-col gap-1 p-0">{renderItems(list.mainItems, "main")}</ul>
          : null}
        {list.workingItems.length ? (
          <Disclosure
            {...motion.motionKey("section:working")}
            animated
            className={sectionDisclosureClassName}
            keepMounted
            hideChevron
            open={workingThreadsOpen}
            onToggle={event => setWorkingThreadsOpen(event.currentTarget.open)}
            summary={<span className="inline-flex items-center gap-2"><EllipsisIcon /><span>Working threads</span></span>}
            summaryClassName={sectionSummaryClassName}
          >
            <ul className="m-0 flex flex-col gap-1 px-1 py-0">{renderItems(list.workingItems, "snoozed")}</ul>
          </Disclosure>
        ) : null}
        {list.snoozedItems.length ? priorityTarget("snoozed") : null}
        {list.snoozedItems.length ? (
          <Disclosure
            {...motion.motionKey("section:snoozed")}
            animated
            className={sectionDisclosureClassName}
            keepMounted
            hideChevron={true}
            open={preferences.snoozedThreadsOpen}
            onToggle={(event) => setDisclosureOpen("snoozedThreadsOpen", event.currentTarget.open)}
            summary={<span className="inline-flex items-center gap-2"><SnoozedThreadIcon /><span>Snoozed threads</span></span>}
            summaryClassName={sectionSummaryClassName}
          >
            <div className="px-1">{renderSection(list.snoozedItems, "snoozed")}</div>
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
            {renderSection(displayedHistoryItems.filter(item => item.itemKind !== "thread" || !archivedPlacementKeys.has(item.entry.threadKey)), "settled")}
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
