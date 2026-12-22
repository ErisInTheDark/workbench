/*
 * Exports:
 * - default WorkbenchThreadFolder: own one home folder: a status-toned sidebar disclosure that sums its members' details,
 *   shows their projects, renames from its context menu, offers dissolving at two members, and owns its tooltip, drag,
 *   drop and hover-open lifecycle.
 * - WorkbenchHomeFolderFacts: where a home folder sits, its projects, menu and dissolve.
 * - Local helpers: rank folder lifecycle tone, and open a selected drag target after one owned delay.
 */
"use client";

import { useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";

import type { WorkbenchLogicalProject, WorkbenchProjectOption } from "workbench-shared/types";
import {
  isWorkbenchThreadRowDragPayload,
  WORKBENCH_THREAD_ORDER_DROP_TARGET_ID,
  type WorkbenchThreadRowDragPayload,
} from "../../workbench/layout/workbench-drag";
import { useWorkbenchDrag } from "./drag/workbench-drag-context";
import type { WorkbenchPinnedThreadSummaryEntry } from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchThreadSidebarRow as WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-sidebar-row";
import Disclosure from "../ui/Disclosure";
import { swapMotionClassName, textSwapMotionClassName } from "../../tailwind/enter-motion-classes";
import WorkbenchRelativeTime from "./WorkbenchRelativeTime";
import { workbenchThreadListLabelClassName } from "./workbench-class-names";
import {
  getNeedsAttentionThreadStatusTone,
  getWorkbenchThreadStatusClassName,
  type WorkbenchThreadStatusTone,
} from "./workbench-thread-status-colors";
import LoaderIcon from "./LoaderIcon";
import { CompletedThreadIcon, DraftThreadIcon, FolderClosedIcon, FolderOpenIcon, NeedsAttentionThreadIcon, PinIcon, ProposedCommitThreadIcon, SnoozedThreadIcon, StoppedThreadIcon, WorkingThreadIcon, XIcon, type IconProps } from "./workbench-icons";
import { tooltip as tooltipFor } from "../ui/tooltip-attributes";
import { ThreadDetails, type ThreadDetailStatus } from "workbench-shared/workbench/settings/thread-details";
import { threadRowCounts, type ThreadRowCounts } from "workbench-shared/workbench/thread/thread-status";
import type { SidebarTreeFolder } from "../../workbench/thread/sidebar-tree";
import ContextMenuCapability from "./ContextMenuCapability";
import type { WorkbenchContextMenuDefinition } from "./WorkbenchContextMenuContext";
import Draggable from "./drag/Draggable";
import { useSettings } from "./use-settings";
import { useThread } from "./use-thread";
import WorkbenchProjectIconStrip from "./WorkbenchProjectIconStrip";
import WorkbenchStatusFrame from "./WorkbenchStatusFrame";
import WorkbenchThreadDragTargets from "./WorkbenchThreadDragTargets";
import WorkbenchThreadEntryBadge from "./WorkbenchThreadEntryBadge";
import WorkbenchThreadListFullRowContent from "./WorkbenchThreadListFullRowContent";
import { describeThreadWait } from "./thread-entry-presentation";
import TickText from "../ui/TickText";
import ThreadTitleInput from "./ThreadTitleInput";

const THREAD_FOLDER_HOVER_OPEN_DELAY_MS = 1_000;

type FolderEntry = Exclude<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }> | WorkbenchPinnedThreadSummaryEntry;
type FolderStatusIcon = ComponentType<IconProps>;

function folderStatusRank(entry: FolderEntry) {
  if (entry.entryKind === "draft") return 5;
  if (describeThreadWait(entry).waiting) return 0;
  if (entry.lifecycle.kind === "needsAttention") return 1;
  if (entry.lifecycle.kind === "working") return 2;
  if (entry.lifecycle.kind === "stopped") return 3;
  return 4;
}

function getFolderStatus(entries: readonly FolderEntry[], attentionLabelsByThreadId: Record<string, string | undefined>) {
  const entry = [...entries].sort((left, right) => folderStatusRank(left) - folderStatusRank(right))[0];
  if (!entry) return { dashed: false, Icon: LoaderIcon as FolderStatusIcon, label: "Loading", statusClassName: "text-fg/muted", strokeOpacity: 1 };
  if (entry.entryKind === "draft") return { dashed: true, Icon: DraftThreadIcon as FolderStatusIcon, label: "Draft", statusClassName: "text-fg/muted", strokeOpacity: 0.24 };
  const wait = describeThreadWait(entry);
  const waiting = wait.waiting;
  const proposed = !waiting && entry.lifecycle.kind === "completed" && Boolean(entry.gitArc?.proposals.some(({ status }) => status === "proposed"));
  const tone: WorkbenchThreadStatusTone = waiting
    ? "waiting"
    : entry.lifecycle.kind === "needsAttention"
    ? getNeedsAttentionThreadStatusTone(!entry.metadata.snoozed)
    : entry.lifecycle.kind;
  const Icon = waiting ? WorkingThreadIcon : proposed ? ProposedCommitThreadIcon : entry.lifecycle.kind === "needsAttention" ? NeedsAttentionThreadIcon : entry.lifecycle.kind === "working" ? WorkingThreadIcon : entry.lifecycle.kind === "stopped" ? StoppedThreadIcon : CompletedThreadIcon;
  return {
    dashed: !waiting && (entry.lifecycle.kind === "needsAttention" || entry.lifecycle.kind === "stopped"),
    Icon: Icon as FolderStatusIcon,
    label: waiting ? wait.label : proposed ? "Proposed commit" : entry.lifecycle.kind === "needsAttention" ? attentionLabelsByThreadId[entry.threadId]?.trim() || "Needs attention" : entry.lifecycle.kind === "working" ? "Working" : entry.lifecycle.kind === "stopped" ? "Stopped" : "Done",
    statusClassName: getWorkbenchThreadStatusClassName(tone),
    strokeOpacity: 1,
  };
}

function FolderHoverOpenTarget({ onOpen, open, selected }: { onOpen: () => void; open: boolean; selected: boolean }) {
  useEffect(() => {
    if (open || !selected) return;
    const timeoutId = window.setTimeout(onOpen, THREAD_FOLDER_HOVER_OPEN_DELAY_MS);
    return () => window.clearTimeout(timeoutId);
  }, [onOpen, open, selected]);
  return null;
}

type FolderProject = WorkbenchProjectOption | WorkbenchLogicalProject;

/** A home folder: members of any project and section, gathered where it sits. */
export interface WorkbenchHomeFolderFacts {
  anchor: SidebarTreeFolder["anchor"];
  /** Its members' projects, each once; shown only when the list shows projects or there are several. */
  projects: readonly FolderProject[];
  contextMenu: (rename: () => void) => WorkbenchContextMenuDefinition;
  /** Offered while it holds exactly two members. */
  onDissolve: (() => void) | null;
}

/** Every member's row details summed, minus those the details setting hides under the folder's own status. */
function FolderBadge({ entries, status }: { entries: readonly FolderEntry[]; status: ThreadDetailStatus | null }) {
  const threads = entries.flatMap(entry => entry.entryKind === "thread" ? [entry] : []);
  const summaries = useThread.summaries(threads.map(entry => entry.threadId));
  const hidden = ThreadDetails.hiddenFor(useSettings().get("threadDetailsHidden"), "folders", status);
  const sum = threads.reduce<ThreadRowCounts>((total, entry, index) => {
    const counts = threadRowCounts(entry, summaries[index]?.summary.facts);
    return {
      questionnaires: total.questionnaires + counts.questionnaires, heldAgentMessages: total.heldAgentMessages + counts.heldAgentMessages,
      todos: total.todos + counts.todos, feedback: total.feedback + counts.feedback, proposals: total.proposals + counts.proposals,
      claims: total.claims + counts.claims, stash: total.stash + counts.stash,
    };
  }, { questionnaires: 0, heldAgentMessages: 0, todos: 0, feedback: 0, proposals: 0, claims: 0, stash: 0 });
  const drafts = entries.filter(entry => entry.entryKind === "draft").length;
  return (
    <WorkbenchThreadEntryBadge
      claimedCount={sum.claims} feedbackCount={sum.feedback} hasComposerDraft={drafts > 0} heldAgentMessageCount={sum.heldAgentMessages}
      hidden={hidden} proposalCount={sum.proposals} questionnaireCount={sum.questionnaires} requiredTodoCount={sum.todos} stashedCount={sum.stash}
    />
  );
}

export default function WorkbenchThreadFolder({
  autoFocusName = false,
  attentionLabelsByThreadId = {},
  canPrependThread,
  children,
  entries,
  folder,
  folderKey,
  home,
  leaveTarget,
  onAutoFocusComplete,
  onOpenChange,
  onPrependThread,
  onRename,
  open,
  showProjects,
  tooltip,
}: {
  autoFocusName?: boolean;
  attentionLabelsByThreadId?: Record<string, string | undefined>;
  canPrependThread?: (payload: WorkbenchThreadRowDragPayload) => boolean;
  children: ReactNode;
  entries: FolderEntry[];
  folder: { folderId: string; title: string };
  /** Its key among sidebar items, which drags and positions name it by. */
  folderKey: string;
  home: WorkbenchHomeFolderFacts;
  /** Shown under it while one of its members is dragged: the landing that takes the member out. */
  leaveTarget?: ReactNode;
  onAutoFocusComplete?: () => void;
  onOpenChange: (open: boolean) => void;
  onPrependThread?: (payload: WorkbenchThreadRowDragPayload) => void;
  onRename: (title: string) => Promise<string>;
  open: boolean;
  /** The list names projects, so even one project shows. */
  showProjects: boolean;
  tooltip: ReactNode;
}) {
  const settings = useSettings();
  const heading = settings.get("sidebarFolderHeader") === "heading";
  // Each sheet further down is fainter, as if further back.
  const sheetFade = { back: 0.4, near: 0.7 };
  const [renaming, setRenaming] = useState(false);
  // A sheet reads as tucked under the layer above by an edge along the top of its visible strip; it always darkens.
  const sheetTint = "bg-[color-mix(in_srgb,var(--text)_4%,transparent)]";
  const sheetShade = "absolute inset-x-0 bottom-0 h-1 shadow-[inset_0_1px_0_rgb(0_0_0/0.22)]";
  const detailsHidden = settings.get("threadDetailsHidden");
  const activeDragPayload = useWorkbenchDrag.activePayload();
  const isDragActive = Boolean(activeDragPayload);
  const onOpenChangeRef = useRef(onOpenChange);
  const [isDropTargetSelected, setIsDropTargetSelected] = useState(false);
  const status = getFolderStatus(entries, attentionLabelsByThreadId);
  const latestActivityAt = entries.length ? Math.max(...entries.map((entry) => entry.activityAt)) : null;
  onOpenChangeRef.current = onOpenChange;
  const openFromHover = useCallback(() => onOpenChangeRef.current(true), []);

  useEffect(() => {
    if (!autoFocusName) return;
    setRenaming(true);
    onAutoFocusComplete?.();
  }, [autoFocusName, onAutoFocusComplete]);

  const canPrependActiveThread = Boolean(
    isWorkbenchThreadRowDragPayload(activeDragPayload)
    && canPrependThread?.(activeDragPayload),
  );
  const StatusIcon = status.Icon;
  const { anchor } = home;
  const sleeping = anchor === "snoozed" || anchor === "snoozedList";
  const PriorityIcon = anchor === "pinned" ? PinIcon : sleeping ? SnoozedThreadIcon : null;
  const priorityMarker = PriorityIcon ? <span data-role="thread-priority-icon" data-thread-priority={sleeping ? "snoozed" : anchor} className="inline-flex size-4 shrink-0 items-center justify-center"><PriorityIcon size={14} /></span> : null;
  const topEntry = [...entries].sort((left, right) => folderStatusRank(left) - folderStatusRank(right))[0];
  const detailStatus = topEntry && topEntry.entryKind !== "draft" ? ThreadDetails.statusOf(topEntry.lifecycle.kind) : null;
  const timeHidden = ThreadDetails.hiddenFor(detailsHidden, "folders", detailStatus).has("time");
  // A home folder names its projects as an icon strip whatever their count, once the list names projects at all.
  const homeProjects = home.projects.length > 1 || showProjects ? home.projects : [];
  const stripNode = homeProjects.length ? <WorkbenchProjectIconStrip limit={4} projects={homeProjects} variant="thread" /> : null;
  // The × grows in at the end on hover, pushing the strip left, so it never holds empty space while hidden.
  const dissolveButton = home.onDissolve ? (
    <span className={`
      -ml-1.5 inline-grid grid-cols-[0fr] transition-[grid-template-columns] duration-surface-exit ease-surface
      motion-reduce:transition-none group-hover/thread-folder:grid-cols-[1fr] group-focus-within/thread-folder:grid-cols-[1fr]
    `}>
      <span className="flex min-w-0 justify-start overflow-x-clip">
        <span className="inline-flex shrink-0 pl-1.5">
          <button
            aria-label={`Dissolve ${folder.title}`}
            className={`
              pointer-events-auto -my-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-fg/muted
              transition-[color,background-color] duration-surface-exit ease-surface hover:(bg-fg/8 text-text)
              motion-reduce:transition-none focus-visible:(outline-none ring-2 ring-accent-soft)
            `}
            onClick={(event) => { event.preventDefault(); event.stopPropagation(); home.onDissolve?.(); }}
            onPointerDown={(event) => event.stopPropagation()}
            type="button"
            {...tooltipFor("Dissolve folder")}
          >
            <XIcon size={14} />
          </button>
        </span>
      </span>
    </span>
  ) : null;
  const titleActions = stripNode || dissolveButton ? (
    <span className="ml-2 inline-flex items-center gap-1.5">
      {stripNode}
      {dissolveButton}
    </span>
  ) : null;
  const metadata = (
    <span className="inline-flex items-center gap-1.5">
      <FolderBadge entries={entries} status={detailStatus} />
      {priorityMarker}
    </span>
  );
  const titleInput = renaming ? (
    <span className="pointer-events-auto flex min-w-0 flex-1">
      <ThreadTitleInput className={`${workbenchThreadListLabelClassName} w-full text-text`} label="Folder name"
        onDone={() => setRenaming(false)} onSave={onRename} title={folder.title} />
    </span>
  ) : <span className={`${workbenchThreadListLabelClassName} min-w-0 flex-1 truncate text-text`}>{folder.title}</span>;
  const folderIcon = open ? <FolderOpenIcon className={`shrink-0 ${swapMotionClassName}`} key="open" size={14} />
    : <FolderClosedIcon className={`shrink-0 ${swapMotionClassName}`} key="closed" size={14} />;
  // Open, its status line folds away under its title; the title row stays put, so nothing on it remounts.
  const fullSummary = (
    <WorkbenchThreadListFullRowContent
      action={(
        <span className="ml-2 inline-flex items-center gap-1.5 empty:hidden">
          {open ? priorityMarker : null}{stripNode}{dissolveButton}
        </span>
      )}
      statusCollapsed={open}
      statusIcon={<span className={`inline-flex ${swapMotionClassName}`} key={`icon:${status.label}`}>
        <StatusIcon className={`transition-colors ${status.statusClassName}`} size={14} />
      </span>}
      statusLabel={<span className={`truncate transition-colors ${status.statusClassName} ${textSwapMotionClassName}`} key={`label:${status.label}`}>{status.label}</span>}
      metadata={metadata}
      timestamp={latestActivityAt === null || timeHidden ? <span /> : <WorkbenchRelativeTime className="font-mono" format="short" tick timestampMs={latestActivityAt} tooltip={false} />}
      title={<span className="flex min-w-0 items-center gap-1.5">{folderIcon}{titleInput}</span>}
    />
  );
  // A heading folder is one quiet line whether open or closed: a label over its threads, not a thread itself.
  const headingFacts = (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-[0.72rem]">
      {open ? null : <span className={`inline-flex ${swapMotionClassName}`} key={`icon:${status.label}`} {...tooltipFor(status.label)}>
        <StatusIcon className={`transition-colors ${status.statusClassName}`} size={14} />
      </span>}
      <TickText className="font-mono text-fg/muted" text={String(entries.length)} />
    </span>
  );
  const headingSummary = (
    <div className="grid min-h-9 min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-1.5 py-1 pr-2 pl-2 md:min-h-0">
      {folderIcon}{titleInput}
      <span className="inline-flex items-center gap-1.5">{headingFacts}{priorityMarker}{titleActions}</span>
    </div>
  );
  const summary = (
    <ContextMenuCapability menu={() => home.contextMenu(() => setRenaming(true))}>
      {/* A home folder bleeds a little past the list so its rows line up with rows outside it; its header pads back in. */}
      <div className="min-w-0 px-1" {...tooltipFor(isDragActive ? null : tooltip, { interactive: true, placement: "right" })}>
        {heading ? headingSummary : fullSummary}
      </div>
    </ContextMenuCapability>
  );
  const handOrdered = anchor === "pinned" || anchor === "snoozedList";

  return (
    <Draggable
      // Pinned and Snoozed-section folders move within their list; elsewhere their place follows their threads.
      disabled={!handOrdered}
      dropTargetIds={[WORKBENCH_THREAD_ORDER_DROP_TARGET_ID]}
      label={folder.title}
      payload={{
        ownerProjectId: home.projects[0]?.id ?? "", section: anchor === "pinned" ? "pinned" : "snoozed",
        sourceKey: folderKey, type: "home-thread-folder",
      }}
    >
      {({ draggable, onDragStart, onPointerDown }) => (
        <div
          className={`
            group/thread-folder relative -mx-1 transition-[margin] duration-surface ease-surface motion-reduce:transition-none
            ${open ? "my-1" : "my-0"}
          `}
          draggable={draggable} onDragStart={onDragStart} onPointerDown={onPointerDown}
        >
          <FolderHoverOpenTarget onOpen={openFromHover} open={open} selected={isDropTargetSelected} />
          <WorkbenchStatusFrame
            className={`z-20 opacity-0 transition-opacity duration-surface ease-surface motion-reduce:transition-none group-hover/thread-folder:(opacity-100 duration-surface-exit) ${status.statusClassName}`}
            dashed={status.dashed} strokeOpacity={status.strokeOpacity}
          />
          <WorkbenchThreadDragTargets
            activePayload={activeDragPayload}
            folderAction={`Add to ${folder.title}`}
            folderLabel={`add to ${folder.title}`}
            folderTargetClassName={open
              ? "pointer-events-none absolute inset-x-0 top-0 z-30 h-11 md:h-8"
              : "pointer-events-none absolute inset-0 z-30"}
            hoverScope="folder"
            onFolderDrop={canPrependActiveThread && onPrependThread ? onPrependThread : undefined}
            onFolderSelectedChange={setIsDropTargetSelected}
            singleLine={heading}
            targetIdentity={null}
            targetTitle={folder.title}
          />
          <div className={`relative ${open ? "" : "mb-2"}`}>
          {open ? null : <>
            {/* Closed, its threads peek out underneath as sheets, each a whole card clipped to the strip below the folder. */}
            <div aria-hidden="true" className="pointer-events-none absolute inset-x-3.5 top-[calc(100%+4px)] h-1 overflow-hidden" style={{ opacity: sheetFade.back }}>
              <div className={`absolute inset-x-0 bottom-0 h-8 overflow-hidden rounded-[0.8rem] ${sheetTint}`}>
                <div className={sheetShade} />
              </div>
            </div>
            <div aria-hidden="true" className="pointer-events-none absolute inset-x-1.5 top-full h-1 overflow-hidden" style={{ opacity: sheetFade.near }}>
              <div className={`absolute inset-x-0 bottom-0 h-8 overflow-hidden rounded-[0.8rem] ${sheetTint}`}>
                <div className={sheetShade} />
              </div>
            </div>
          </>}
          <Disclosure
            animated
            chevronClassName="hidden"
            className={`
              relative z-10 rounded-[0.8rem] transition-[background-color,opacity] duration-surface ease-surface motion-reduce:transition-none
              ${sheetTint} ${sleeping ? "opacity-50 hover:opacity-100 open:opacity-100" : ""}
            `}
            open={open}
            onToggle={(event) => onOpenChange(event.currentTarget.open)}
            summary={summary}
            summaryClassName={`${heading ? "min-h-9" : "min-h-11"} text-fg/muted md:min-h-0`}
          >
            {children}
          </Disclosure>
          </div>
          {leaveTarget}
        </div>
      )}
    </Draggable>
  );
}
