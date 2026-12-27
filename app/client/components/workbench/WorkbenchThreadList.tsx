/*
 * Exports:
 * - default WorkbenchThreadList: render pinned, main, working, snoozed, and settled sections from listing structure or folder sidebars,
 *   home folders gathered at their highest member (or hand-ordered among pins and in Snoozed) with their lower members in
 *   sub-sections and a New task row of their own (a member dropped anywhere outside its folder leaves it), working threads
 *   asking a background questionnaire kept at their active spot, with New task (also opening a new task seeded with a dropped reference; unavailable while only chats are selected) and
 *   New chat create rows; section headers stick to the scroller's edges with rows fading out under them, and Working's sums
 *   its threads' details. Working and Snoozed always show their rows; Settled rows load while that section is open,
 *   placeholders holding their room until they land.
 */
"use client";

import {
  useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent,
  type ReactNode,
} from "react";
import type { PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import type {
  WorkbenchControls, WorkbenchLogicalProject, WorkbenchProjectOption, WorkbenchThreadListingSlot,
} from "workbench-shared/types";
import type { WorkbenchProjectThreadRowSidebars as WorkbenchProjectThreadSidebars } from "workbench-shared/workbench/thread/thread-sidebar-row";
import WorkbenchClientContext, { useWorkbenchClientController } from "./workbench-client-context";
import { useThreads } from "./use-threads";
import useReferenceLanding from "./use-reference-landing";
import { ReferenceLanding } from "../../workbench/thread/reference-landings";

import {
  ProjectThreadDisplayKeySchema, type FolderId, type ProjectThreadDisplayKey,
} from "workbench-shared/workbench/identity";
import { createHomeThreadRoute, createLogicalThreadRoute, isWorkbenchThreadTargetSelected } from "workbench-shared/workbench/navigation/workbench-route";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { isDaemonProject } from "workbench-shared/workbench/project/daemon-owned-project";
import { isLaunchLocation } from "workbench-shared/workbench/project/workbench-project-projection";
import type {
  WorkspaceThreadPlacement,
} from "workbench-shared/workbench/workspace/workspace-observation";
import {
  getWorkbenchHomeFolderKey,
  getWorkbenchHomeThreadKey,
  projectWorkbenchHomeThreadList,
  partitionSnoozedThreadItems,
} from "workbench-shared/workbench/thread/home-thread-display-order";
import { getProjectQualifiedThreadDisplayKey } from "workbench-shared/workbench/thread/thread-display-layout";
import {
  getWorkbenchThreadDisplayKey,
  getWorkbenchThreadDisplaySection,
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
  type WorkbenchDragPayload,
  type WorkbenchThreadDragSection,
  type WorkbenchThreadRowDragPayload,
} from "../../workbench/layout/workbench-drag";
import { isPlainLinkClick } from "../../workbench/navigation/browser-navigation";
import { useWorkbenchProjectNavigation } from "../../workbench/navigation/use-workbench-project-navigation";
import RouteLink from "../ui/RouteLink";
import DropTarget from "./drag/DropTarget";
import DropTargetBoundary from "./drag/DropTargetBoundary";
import { useWorkbenchDrag } from "./drag/workbench-drag-context";
import { useNonTextInputShiftKey } from "./use-non-text-input-shift-key";
import { workbenchOptionHoverClassName, workbenchOptionRowClassName, workbenchOptionSelectedClassName, workbenchThreadListButtonClassName, workbenchThreadListLabelClassName } from "./workbench-class-names";
import { MessageCircleIcon, SparkleIcon } from "./workbench-icons";
import WorkbenchThreadListSection, {
  StuckSectionHeaders, useRestingSectionsMinHeight, type SectionStackPlace,
} from "./WorkbenchThreadListSection";
import { tooltip } from "../ui/tooltip-attributes";
import type { ChatProject } from "../../workbench/project/project-selection";
import { useWorkbenchSidebarPreferences } from "./workbench-sidebar-preferences-context";
import WorkbenchThreadDetailsSum from "./WorkbenchThreadDetailsSum";
import WorkbenchThreadFolder from "./WorkbenchThreadFolder";
import WorkbenchThreadListRow, { targetForRowEntry, type ThreadListRowContext, type ThreadListRowEntry } from "./WorkbenchThreadListRow";
import { threadAttentionLabels } from "./thread-attention";
import WorkbenchThreadPriorityDropZone from "./WorkbenchThreadPriorityDropZone";
import WorkbenchThreadSidebarActionsProvider from "./WorkbenchThreadSidebarActions";
import useSidebarMotion from "./sidebar/use-sidebar-motion";
import SidebarLoadingSkeleton from "./SidebarLoadingSkeleton";
import { SidebarPlacement } from "../../workbench/thread/sidebar-placement-edits";
import { deriveSidebarTree, folderTaskProjectIds, type SidebarTier, type SidebarTreeFolder, type SidebarTreeItem } from "../../workbench/thread/sidebar-tree";
import { HomeFolders } from "workbench-shared/workbench/thread/home-folders";

const SETTLED_THREAD_PAGE_SIZE = 50;
/** A section preview stays a glance; the rest is one click away. */
const SECTION_PREVIEW_ROW_LIMIT = 8;
const THREAD_ORDER_DROP_RANGE = { x: 24, y: 100_000 } as const;
/**
 * A folder member over the main list leaves its folder there, ahead of the far-reaching section lines but behind rows
 * and the priority pills; over its own folder it stays put.
 */
const MAIN_LIST_DROP_PRIORITY = 5;
const FOLDER_KEEP_DROP_PRIORITY = 6;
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

interface PlacedThread { key: string; threadId: string }

/** Thread ids of placement keys, in order; keys whose slot names no thread are skipped. */
function placementThreadIds (keys: readonly string[], slots: Readonly<Record<string, WorkbenchThreadListingSlot>>) {
  return keys.flatMap((key): PlacedThread[] => {
    const ref = slots[key]?.ref;
    return ref?.kind === "thread" ? [{ key, threadId: ref.threadId }] : [];
  });
}

/**
 * Keys of `threads` whose summary holds an open background questionnaire. Their tucked rows already lease these
 * summaries; the list re-renders only when the asking set changes, not on the threads' other activity.
 */
function useAskingKeys (threads: readonly PlacedThread[]) {
  const store = useContext(WorkbenchClientContext)?.mounted?.threadSummaries ?? null;
  const subscribe = useCallback((listener: () => void) => {
    const stops = store ? threads.map(thread => store.subscribe(thread.threadId, listener)) : [];
    return () => { for (const stop of stops) stop(); };
  }, [store, threads]);
  const read = useCallback(() => threads.flatMap(thread => (
    store?.get(thread.threadId)?.summary.facts.backgroundQuestionnaireCount ? [thread.key] : []
  )).join("\n"), [store, threads]);
  const joined = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => new Set(joined ? joined.split("\n") : []), [joined]);
}

/**
 * The app server's placement for the selected projects, as slots; each row reads its own facts, pending or loaded.
 * Home folders gather at their highest member, whole: a folder with one selected project's thread shows every member.
 * `asking` keys keep their active spot instead of tucking into Working.
 */
function listFromPlacement (
  placement: WorkspaceThreadPlacement,
  slots: Readonly<Record<string, WorkbenchThreadListingSlot>>,
  selectedProjectIds: readonly string[],
  asking: ReadonlySet<string>,
): ThreadListShape {
  const selected = new Set(selectedProjectIds);
  const memberFor = (key: string): ListHomeEntry[] => {
    const slot = slots[key];
    return slot?.logicalProjectId ? [{ slot, projectId: slot.logicalProjectId, threadKey: ProjectThreadDisplayKeySchema.parse(key) }] : [];
  };
  const entryFor = (key: string) => memberFor(key).filter(entry => selected.has(entry.projectId));
  const tree = deriveSidebarTree(placement, key => entryFor(key).length > 0, key => asking.has(key));
  const items = (placed: readonly SidebarTreeItem[]): ListDisplayItem[] => placed.flatMap((item): ListDisplayItem[] => {
    if (item.kind === "thread") return entryFor(item.key).map(threadItem);
    const rows = item.rows.flatMap(memberFor);
    const working = item.working.flatMap(memberFor);
    const snoozed = item.snoozed.flatMap(memberFor);
    const entries = [...rows, ...working, ...snoozed];
    return [{ entries, itemKind: "homeFolder", rows, snoozed, threadKeys: entries.map(entry => entry.threadKey), tree: item, working }];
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

/** Listed entries' sidebar rows, read from the listing where only their keys are placed; subagents left out. */
function useListedRows (listEntries: readonly ListHomeEntry[]) {
  const listed = useThreads.rowsFor(listEntries.flatMap(entry => "slot" in entry ? [entry.threadKey] : []));
  return useMemo(() => {
    const byKey = new Map(listed.map(row => [getWorkbenchHomeThreadKey(row.logicalProjectId, row.entry), row.entry]));
    return listEntries.flatMap(entry => {
      const row = "entry" in entry ? entry.entry : byKey.get(entry.threadKey);
      return row && row.entryKind !== "subagent" ? [row] : [];
    });
  }, [listEntries, listed]);
}

/** A folder's header summarises its rows, so it reads those rows and their attention itself. */
function ListedThreadFolder ({ listEntries, ...props }: Omit<ComponentProps<typeof WorkbenchThreadFolder>, "entries" | "attentionLabelsByThreadId"> & {
  listEntries: readonly ListHomeEntry[];
}) {
  const entries = useListedRows(listEntries);
  const sidebars = useThreads.sidebars();
  const attentionLabelsByThreadId = useMemo(() => threadAttentionLabels(sidebars), [sidebars]);
  return <WorkbenchThreadFolder {...props} attentionLabelsByThreadId={attentionLabelsByThreadId} entries={entries} />;
}

/** The Working section's details summed over its threads, as a folder sums its members'. */
function WorkingDetailsSum ({ listEntries }: { listEntries: readonly ListHomeEntry[] }) {
  return <WorkbenchThreadDetailsSum entries={useListedRows(listEntries)} status="working" />;
}

/**
 * A home folder's own rows, then its members below its own section in sections of their own, whose headers stack just
 * inside the list's own sections' while the folder spans an edge.
 */
function HomeFolderContent ({ folderId, rows, snoozed, working }: {
  folderId: string;
  rows: ReactNode;
  snoozed: ReactNode[];
  working: ReactNode[];
}) {
  const kinds = [...working.length ? ["working" as const] : [], ...snoozed.length ? ["snoozed" as const] : []];
  const section = (kind: "working" | "snoozed", children: ReactNode[]) => {
    const index = kinds.indexOf(kind);
    if (index < 0) return null;
    return (
      <WorkbenchThreadListSection count={children.length} kind={kind} place={{ after: kinds.length - 1 - index, folderId, index }}>
        <ul className="m-0 flex flex-col gap-0.5 p-0">{children}</ul>
      </WorkbenchThreadListSection>
    );
  };
  return <>
    {rows}
    {section("working", working)}
    {section("snoozed", snoozed)}
  </>;
}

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

function itemEntries (item: ListDisplayItem): ListHomeEntry[] {
  return item.itemKind === "thread" ? [item.entry] : item.entries;
}

/** Daemon projects hold chats; tasks never start there. */
function isChatProject (project: WorkbenchProjectOption | WorkbenchLogicalProject) {
  return "matchKey" in project ? isDaemonProject(project.matchKey) : project.kind === "daemon";
}

function itemKey (item: ListDisplayItem) {
  return item.itemKind === "homeFolder" ? HomeFolders.itemKey(item.tree.folder.folderId) : item.entry.threadKey;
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
    current?: { entries: WorkbenchThreadSidebarEntry[] };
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
  const listRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLDivElement | null>(null);
  const mainMinHeight = useRestingSectionsMinHeight(mainRef, listRef);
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
  const workingThreads = useMemo(
    () => placementThreadIds(structure.placement?.working ?? [], structure.slots), [structure.placement, structure.slots],
  );
  const askingKeys = useAskingKeys(workingThreads);
  const currentList = useMemo((): ThreadListShape => {
    // Logical lists are placed by the app server; until membership arrives there is nothing to place.
    if (logicalProjects && presentation) {
      return structure.placement
        ? listFromPlacement(structure.placement, structure.slots, selectedProjectIds, askingKeys) : EMPTY_LIST;
    }
    const list = projectWorkbenchHomeThreadList({
      projects: folderSidebars?.current && projectId
        ? [{ projectId, entries: folderSidebars.current.entries }]
        : (folderSidebars?.sidebars.projects ?? []).filter(sidebar => selectedProjectIds.includes(sidebar.projectId)),
    }, folderSidebars?.homeDisplayOrder ?? {});
    const { snoozedItems, workingEntries } = partitionSnoozedThreadItems(list.snoozedItems);
    return {
      archivedEntries: list.archivedEntries, mainItems: list.mainEntries.map(threadItem), pinnedItems: list.pinnedItems,
      settledItems: list.settledItems, snoozedItems, workingItems: workingEntries.map(threadItem),
    };
  }, [askingKeys, folderSidebars, logicalProjects, presentation, projectId, selectedProjectIds, structure]);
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
  /** The home folder a dragged row sits in, with its key. */
  const draggedFolderMember = (payload: WorkbenchDragPayload | null) => {
    if (!isWorkbenchThreadRowDragPayload(payload) || !structure.placement) return null;
    const key = keyForPayload(payload);
    const folder = key ? SidebarPlacement.homeFolderOf(structure.placement, key) : null;
    return key && folder ? { key, folder } : null;
  };
  /** Back to the main list: out of its home folder, and out of Pinned or Snoozed. */
  const moveToMain = (payload: WorkbenchThreadRowDragPayload) => {
    const member = draggedFolderMember(payload);
    if (member) actions.onHomeFolder({ kind: "leave", sourceKey: member.key });
    const row = logicalProjects ? rowForPayload(payload) : null;
    const section = row ? getWorkbenchThreadDisplaySection(row.entry) : payload.section;
    if ((section === "pinned" || section === "snoozed") && payload.priorities.includes("main")) actions.onSetPriority(payload, "main");
  };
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
    ...visibleRows(list.workingItems),
    ...visibleRows(list.snoozedItems),
    ...(preferences.settledThreadsOpen ? visibleRows(displayedHistoryItems) : []),
  ];
  const hasSelectedEntry = navigableEntries.some((homeEntry) =>
    isWorkbenchThreadTargetSelected(targetForRowEntry(homeEntry), currentTarget));
  const focusRow = (event: ReactKeyboardEvent<HTMLAnchorElement>, threadKey: string) => {
    const index = navigableEntries.findIndex(entry => entry.threadKey === threadKey);
    let next: number;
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
    placementSection?: WorkbenchThreadDragSection | "archived",
    eyebrow = false,
  ) => (
    <WorkbenchThreadListRow
      context={rowContext}
      eyebrow={eyebrow}
      key={listEntry.threadKey}
      listEntry={listEntry}
      placementSection={placementSection}
      reorderSection={reorderSection}
    />
  );

  const renderDropMarker = (
    key: string,
    beforeKey: string | null,
    section: WorkbenchThreadDisplaySection,
    /** Where a dragged thread lands; a hand-ordered home folder is no thread position, so threads land at its own spot. */
    threadBeforeKey: string | null = beforeKey,
  ) => homeDisplayOrderSupported ? (
    <DropTarget
      as="li"
      className="m-0 list-none"
      dropTargetId={WORKBENCH_THREAD_ORDER_DROP_TARGET_ID}
      key={`before:${key}`}
      range={THREAD_ORDER_DROP_RANGE}
      enabled={(payload) => isWorkbenchThreadRowDragPayload(payload)
        ? canMoveWorkbenchThreadRowToSection(payload, section)
        : payload.type === "home-thread-folder" && payload.section === section}
      onDrop={(payload) => {
        if (isWorkbenchThreadRowDragPayload(payload)) {
          const dropKey = keyForPayload(payload);
          if (dropKey) moveHome(dropKey, section, threadBeforeKey);
          return;
        }
        const homeFolderId = payload.type === "home-thread-folder" ? HomeFolders.folderIdOfItemKey(payload.sourceKey) : null;
        if (homeFolderId) actions.onHomeFolder({
          kind: "priority", folderId: homeFolderId, priority: section === "pinned" ? "pinned" : "snoozedList", beforeKey,
        });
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

  const renderPreviewRows = (entries: readonly ListHomeEntry[], limit = entries.length) => (
    <ul className="m-0 flex w-[min(28rem,calc(100vw-2rem))] max-w-full list-none flex-col gap-0.5 p-0">
      {entries.slice(0, limit).map((listEntry) => (
        <WorkbenchThreadListRow context={rowContext} key={`tooltip:${listEntry.threadKey}`} listEntry={listEntry} presentation="preview" />
      ))}
      {entries.length > limit ? (
        <li className="px-2 pt-1 text-[0.72rem] text-fg/muted">and {entries.length - limit} more</li>
      ) : null}
    </ul>
  );
  const renderFolderTooltip = (item: ListHomeFolder) => renderPreviewRows(item.entries);

  /**
   * A new task started from a folder joins it, in the project its last launched task started in, else its first
   * thread's; a chat project never starts tasks.
   */
  const renderFolderCreateThread = (item: ListHomeFolder) => {
    const { folder } = item.tree;
    const [projectId] = folderTaskProjectIds(folder, item.entries.map(entry => entry.projectId), id => {
      const project = logicalProjects?.find(candidate => candidate.id === id);
      return Boolean(project && !isChatProject(project) && project.locations.some(isLaunchLocation));
    });
    const logicalProject = projectId ? logicalProjects?.find(project => project.id === projectId) : undefined;
    if (!logicalProject?.locations.some(isLaunchLocation)) return null;
    const target = { folderId: folder.folderId, kind: "new" as const };
    const selected = isWorkbenchThreadTargetSelected(target, currentTarget);
    return (
      <RouteLink
        href={getThreadHref ? getThreadHref(target, logicalProject.id) : projectHref(createLogicalThreadRoute(null, logicalProject.id, null, target))}
        aria-current={selected ? "page" : undefined}
        className={createRowClassName(selected)}
        onClick={followCreateLink(() => onCreateThread(logicalProject.id, { folderId: folder.folderId }))}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <span className="inline-flex min-w-0 items-center gap-2">
          <SparkleIcon className="shrink-0" size={16} />
          <span className={`${workbenchThreadListLabelClassName}${selected ? " font-semibold" : ""}`}>{createThreadLabel}</span>
        </span>
      </RouteLink>
    );
  };

  const tierSection = (tier: SidebarTier | SidebarTreeFolder["anchor"]): WorkbenchThreadDragSection =>
    tier === "working" || tier === "snoozedList" ? "snoozed" : tier;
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
    // A member from a project outside the selection names its project, as rows do when several projects show.
    const member = (entry: ListHomeEntry, tier: SidebarTier | SidebarTreeFolder["anchor"]) =>
      renderEntry(entry, undefined, tierSection(tier), !selectedProjectIds.includes(entry.projectId));
    const rows = (entries: readonly ListHomeEntry[], tier: SidebarTier) => entries.map(entry => member(entry, tier));
    const mainRows = joining
      ? [...item.rows.flatMap(entry => [renderJoinLine(folder, entry.threadKey, joining), member(entry, anchor)]),
        renderJoinLine(folder, "end", joining)]
      : item.rows.map(entry => member(entry, anchor));
    return (
      <li className="m-0 list-none" data-home-folder="" key={key} {...motion.motionKey(key)}>
        {/* A member dropped back on its own folder stays, rather than landing in the list around it. */}
        <DropTarget
          dropTargetId={WORKBENCH_THREAD_ROW_ACTION_DROP_TARGET_ID}
          enabled={payload => draggedFolderMember(payload)?.folder.folderId === folder.folderId}
          onDrop={() => {}}
          selectionPriority={FOLDER_KEEP_DROP_PRIORITY}
        >
          <ListedThreadFolder
            autoFocusName={actions.autoFocusFolderId === folder.folderId}
            canPrependThread={(payload) => {
              const sourceKey = keyForPayload(payload);
              return Boolean(!open && sourceKey && !members.has(sourceKey));
            }}
            folder={folder}
            folderKey={key}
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
            showProjects={showProjectEyebrow}
            tooltip={renderFolderTooltip(item)}
          >
            <DropTargetBoundary className="min-w-0 px-1 pb-1">
              <HomeFolderContent
                folderId={folder.folderId}
                rows={<>{renderFolderCreateThread(item)}<ul className="m-0 flex flex-col gap-0.5 p-0">{mainRows}</ul></>}
                snoozed={rows(item.snoozed, "snoozed")}
                working={rows(item.working, "working")}
              />
            </DropTargetBoundary>
          </ListedThreadFolder>
        </DropTarget>
      </li>
    );
  };
  const renderItems = (items: ListDisplayItem[], placementSection: WorkbenchThreadDragSection) => items.map(item => item.itemKind === "homeFolder"
    ? renderHomeFolder(item)
    : renderEntry(item.entry, undefined, placementSection));

  const renderSection = (items: ListDisplayItem[], section: WorkbenchThreadDisplaySection) => (
    <ul className={`m-0 flex flex-col gap-0.5 p-0 ${section === "settled" ? "thread-rows:content-visibility-row" : ""}`}>
      {items.flatMap((item, index) => {
        const key = itemKey(item);
        if (item.itemKind === "thread") return [renderDropMarker(key, key, section), renderEntry(item.entry, section)];
        // A hand-ordered folder sits before the next loose thread, so a thread dropped above it lands before that thread.
        const nextThread = items.slice(index + 1).find(next => next.itemKind === "thread");
        return [renderDropMarker(key, key, section, nextThread ? itemKey(nextThread) : null), renderHomeFolder(item)];
      })}
      {renderDropMarker("", null, section)}
    </ul>
  );

  const priorityTarget = (priority: WorkbenchThreadPriority) => (
    <WorkbenchThreadPriorityDropZone
      activePayload={activeDragPayload}
      onDrop={(payload) => {
        if (priority === "main") {
          moveToMain(payload);
          return;
        }
        // Logical pinned and snoozed drops also choose a position: the home layout move changes priority first.
        const row = logicalProjects ? rowForPayload(payload) : null;
        if (row) moveHome(getWorkbenchHomeThreadKey(row.logicalProjectId, row.entry), priority, null);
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
    && resolvedCreateProject.locations.some(isLaunchLocation)));
  // Without a preferred target the route loader picks the project's folder.
  const createLocation = createTarget?.location ?? null;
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
    if (!isPlainLinkClick(event)) return;
    event.preventDefault();
    create();
  };
  const chatRow = chatTarget && createChat ? (
    <RouteLink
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
    </RouteLink>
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
  const workingThreadCount = list.workingItems.reduce((count, item) => count + itemThreadCount(item), 0);
  const snoozedThreadCount = list.snoozedItems.reduce((count, item) => count + itemThreadCount(item), 0);
  const sectionKinds = [
    ...(list.workingItems.length ? ["working" as const] : []),
    ...(list.snoozedItems.length ? ["snoozed" as const] : []),
    ...(historyThreadCount ? ["settled" as const] : []),
  ];
  const placeOf = (kind: (typeof sectionKinds)[number]): SectionStackPlace => {
    const index = sectionKinds.indexOf(kind);
    return { after: sectionKinds.length - 1 - index, folderId: null, index };
  };
  const settledRows = <>
    {renderSection(displayedHistoryItems.filter(item => item.itemKind !== "thread" || !archivedPlacementKeys.has(item.entry.threadKey)), "settled")}
    {settledRowsLoading ? <SidebarLoadingSkeleton ariaLabel="Loading settled threads" rows={settledRowsLoading} threadRows /> : null}
    {displayedHistoryItems.some(item => item.itemKind === "thread" && archivedPlacementKeys.has(item.entry.threadKey)) ? (
      <h3 {...motion.motionKey("section:archived")} className="mt-4 mb-1 text-[0.72rem] font-medium text-fg/muted">Archived threads</h3>
    ) : null}
    <ul className="m-0 flex flex-col gap-1 p-0 thread-rows:content-visibility-row">
      {displayedHistoryItems.flatMap(item => item.itemKind === "thread" && archivedPlacementKeys.has(item.entry.threadKey) ? [renderEntry(item.entry, undefined, "archived")] : [])}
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
  </>;
  const workingSection = list.workingItems.length ? (
    <WorkbenchThreadListSection
      attributes={motion.motionKey("section:working")}
      count={workingThreadCount}
      kind="working"
      metadata={<WorkingDetailsSum listEntries={list.workingItems.flatMap(itemEntries)} />}
      preview={() => renderPreviewRows(list.workingItems.flatMap(itemEntries), SECTION_PREVIEW_ROW_LIMIT)}
      place={placeOf("working")}
    >
      <ul className="m-0 flex flex-col gap-1 p-0">{renderItems(list.workingItems, "snoozed")}</ul>
    </WorkbenchThreadListSection>
  ) : null;
  const snoozedSection = <>
    {list.snoozedItems.length ? priorityTarget("snoozed") : null}
    {list.snoozedItems.length ? (
      <WorkbenchThreadListSection
        attributes={motion.motionKey("section:snoozed")}
        count={snoozedThreadCount}
        kind="snoozed"
        preview={() => renderPreviewRows(list.snoozedItems.flatMap(itemEntries), SECTION_PREVIEW_ROW_LIMIT)}
        place={placeOf("snoozed")}
      >
        {renderSection(list.snoozedItems, "snoozed")}
      </WorkbenchThreadListSection>
    ) : priorityTarget("snoozed")}
  </>;
  const settledSection = historyThreadCount ? (
    <WorkbenchThreadListSection
      attributes={motion.motionKey("section:settled")}
      count={historyThreadCount}
      kind="settled"
      onContentHidden={() => setSettledEasingShut(false)}
      onOpenChange={open => {
        setSettledEasingShut(!open);
        setDisclosureOpen("settledThreadsOpen", open);
      }}
      open={preferences.settledThreadsOpen}
      place={placeOf("settled")}
    >
      {settledRows}
    </WorkbenchThreadListSection>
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
        <RouteLink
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
      </RouteLink></div> : unavailableTaskRow ?? (canCreate ? null : <div className="px-2 py-2 text-[0.78rem] text-fg/muted">
        {client.mounted?.presentationClient && logicalProjects?.length
          ? "Project folder unavailable" : "Waiting for project identities"}
      </div>)}
      {chatRow}
      </div>
      <div
        ref={node => { listRef.current = node; motion.container(node); }}
        role="tablist"
        aria-label="Threads"
        className="relative flex min-w-0 flex-col"
      >
        <StuckSectionHeaders list={listRef}>
          <div ref={motion.overlay} aria-hidden="true" className="pointer-events-none absolute inset-0 z-20" />
          {list.pinnedItems.length ? renderSection(list.pinnedItems, "pinned") : priorityTarget("pinned")}
          {/* A short list still starts with its sections resting in the bottom stack, their rows below the fold. */}
          <div className="flex grow flex-col" ref={mainRef} style={{ minHeight: mainMinHeight }}>
          <DropTarget
            className="flex grow flex-col"
            dropTargetId={WORKBENCH_THREAD_ROW_ACTION_DROP_TARGET_ID}
            enabled={payload => Boolean(draggedFolderMember(payload))}
            onDrop={payload => { if (isWorkbenchThreadRowDragPayload(payload)) moveToMain(payload); }}
            preview={payload => {
              const member = draggedFolderMember(payload);
              return member ? { action: "folder", label: `take out of ${member.folder.title}` } : null;
            }}
            selectionPriority={MAIN_LIST_DROP_PRIORITY}
          >
            {priorityTarget("main")}
            {list.mainItems.length
              ? <ul className="m-0 flex flex-col gap-1 p-0">{renderItems(list.mainItems, "main")}</ul>
              : null}
          </DropTarget>
          </div>
          {workingSection}
          {snoozedSection}
          {settledSection}
        </StuckSectionHeaders>
      </div>
    </DropTargetBoundary>
  );
}
