/*
 * Exports:
 * - default WorkbenchThreadFolder: own one editable, status-toned sidebar folder disclosure with tooltip, drag, drop, and hover-open lifecycle;
 *   a home folder also sums its members' details, shows their projects, opens its context menu and offers dissolving at two members.
 * - WorkbenchHomeFolderFacts: what a home folder adds: its section, projects, menu and dissolve.
 * - Local helpers: bound rename errors, rank folder lifecycle tone, and open a selected drag target after one owned delay.
 */
"use client";

import { useCallback, useEffect, useRef, useState, type ComponentType, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";

import type { WorkbenchLogicalProject, WorkbenchProjectOption } from "workbench-shared/types";
import {
  isWorkbenchThreadRowDragPayload,
  WORKBENCH_THREAD_ORDER_DROP_TARGET_ID,
  type WorkbenchThreadRowDragPayload,
} from "../../workbench/layout/workbench-drag";
import { useWorkbenchDrag } from "./drag/workbench-drag-context";
import {
  getWorkbenchThreadFolderKey,
  type WorkbenchThreadFolder,
} from "workbench-shared/workbench/thread/thread-display-order";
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
import type { SidebarTier } from "../../workbench/thread/sidebar-tree";
import ContextMenuCapability from "./ContextMenuCapability";
import type { WorkbenchContextMenuDefinition } from "./WorkbenchContextMenuContext";
import Draggable from "./drag/Draggable";
import { useSettings } from "./use-settings";
import { useThread } from "./use-thread";
import WorkbenchProjectIconStrip from "./WorkbenchProjectIconStrip";
import WorkbenchProjectLabel from "./WorkbenchProjectLabel";
import WorkbenchStatusFrame from "./WorkbenchStatusFrame";
import WorkbenchThreadDragTargets from "./WorkbenchThreadDragTargets";
import WorkbenchThreadEntryBadge from "./WorkbenchThreadEntryBadge";
import WorkbenchThreadListFullRowContent from "./WorkbenchThreadListFullRowContent";
import { describeThreadWait } from "./thread-entry-presentation";
import TickText from "../ui/TickText";
import ThreadTitleInput from "./ThreadTitleInput";

const THREAD_FOLDER_HOVER_OPEN_DELAY_MS = 1_000;

function boundedFolderError(error: unknown) {
  return (error instanceof Error ? error.message : "Unable to update the folder name.").slice(0, 160);
}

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

/** A home folder: members of any project and section, gathered where its highest member sits. */
export interface WorkbenchHomeFolderFacts {
  anchor: SidebarTier;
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
  home,
  homeFolderKey,
  leaveTarget,
  onAutoFocusComplete,
  onOpenChange,
  onPrependThread,
  onRename,
  open,
  project,
  tooltip,
}: {
  autoFocusName?: boolean;
  attentionLabelsByThreadId?: Record<string, string | undefined>;
  canPrependThread?: (payload: WorkbenchThreadRowDragPayload) => boolean;
  children: ReactNode;
  entries: FolderEntry[];
  folder: WorkbenchThreadFolder;
  home?: WorkbenchHomeFolderFacts;
  homeFolderKey?: string;
  /** Shown under it while one of its members is dragged: the landing that takes the member out. */
  leaveTarget?: ReactNode;
  onAutoFocusComplete?: () => void;
  onOpenChange: (open: boolean) => void;
  onPrependThread?: (payload: WorkbenchThreadRowDragPayload) => void;
  onRename: (title: string) => Promise<string>;
  open: boolean;
  project?: FolderProject;
  tooltip: ReactNode;
}) {
  const settings = useSettings();
  const pickedHeader = settings.get("sidebarFolderHeader");
  // Each sheet further down is fainter, as if further back.
  const sheetFade = { back: 0.4, near: 0.7 };
  const [renaming, setRenaming] = useState(false);
  // A sheet reads as tucked under the layer above by an edge along the top of its visible strip; it always darkens.
  const sheetTint = "bg-[color-mix(in_srgb,var(--text)_4%,transparent)]";
  const sheetShade = "absolute inset-x-0 bottom-0 h-1 shadow-[inset_0_1px_0_rgb(0_0_0/0.22)]";
  const heading = Boolean(home) && pickedHeader === "heading";
  // Closed home folders show their threads as sheets peeking out underneath.
  const stacked = Boolean(home);
  // Home folders rename from their menu; project section folders have no menu yet, so their name stays a field.
  const renameByMenu = Boolean(home);
  const detailsHidden = settings.get("threadDetailsHidden");
  const activeDragPayload = useWorkbenchDrag.activePayload();
  const isDragActive = Boolean(activeDragPayload);
  const inputRef = useRef<HTMLInputElement>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  const acceptedTitleRef = useRef(folder.title);
  const savingRef = useRef(false);
  const skipBlurCommitRef = useRef(false);
  const [draftTitle, setDraftTitle] = useState(folder.title);
  const [error, setError] = useState("");
  const [isDropTargetSelected, setIsDropTargetSelected] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const status = getFolderStatus(entries, attentionLabelsByThreadId);
  const latestActivityAt = entries.length ? Math.max(...entries.map((entry) => entry.activityAt)) : null;
  onOpenChangeRef.current = onOpenChange;
  const openFromHover = useCallback(() => onOpenChangeRef.current(true), []);

  useEffect(() => {
    acceptedTitleRef.current = folder.title;
    if (!savingRef.current && document.activeElement !== inputRef.current) setDraftTitle(folder.title);
  }, [folder.title]);

  useEffect(() => {
    if (!autoFocusName) return;
    if (renameByMenu) setRenaming(true);
    else {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
    onAutoFocusComplete?.();
  }, [autoFocusName, onAutoFocusComplete, renameByMenu]);

  async function commit() {
    if (savingRef.current) return;
    const nextTitle = draftTitle.trim();
    if (!nextTitle) {
      setDraftTitle(acceptedTitleRef.current);
      setError("A folder name cannot be empty.");
      return;
    }
    if (nextTitle === acceptedTitleRef.current) {
      setDraftTitle(acceptedTitleRef.current);
      setError("");
      return;
    }
    savingRef.current = true;
    setIsSaving(true);
    setError("");
    try {
      const acceptedTitle = await onRename(nextTitle);
      acceptedTitleRef.current = acceptedTitle;
      setDraftTitle(acceptedTitle);
    } catch (renameError) {
      setDraftTitle(acceptedTitleRef.current);
      setError(boundedFolderError(renameError));
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  }

  function handleTitleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      skipBlurCommitRef.current = true;
      setDraftTitle(acceptedTitleRef.current);
      setError("");
      event.currentTarget.blur();
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
    }
  }

  const folderKey = getWorkbenchThreadFolderKey(folder.folderId);
  const foreignHomeThreadDrag = Boolean(
    project && !home
    && activeDragPayload?.type === "home-thread-row"
    && activeDragPayload.ownerProjectId !== project.id,
  );
  const canPrependActiveThread = Boolean(
    isWorkbenchThreadRowDragPayload(activeDragPayload)
    && canPrependThread?.(activeDragPayload),
  );
  const StatusIcon = status.Icon;
  const priority = home ? home.anchor : folder.section;
  const PriorityIcon = priority === "pinned" ? PinIcon : priority === "snoozed" ? SnoozedThreadIcon : null;
  const priorityMarker = PriorityIcon ? <span data-role="thread-priority-icon" data-thread-priority={priority} className="inline-flex size-4 shrink-0 items-center justify-center"><PriorityIcon size={14} /></span> : null;
  const topEntry = [...entries].sort((left, right) => folderStatusRank(left) - folderStatusRank(right))[0];
  const detailStatus = topEntry && topEntry.entryKind !== "draft" ? ThreadDetails.statusOf(topEntry.lifecycle.kind) : null;
  const timeHidden = home ? ThreadDetails.hiddenFor(detailsHidden, "folders", detailStatus).has("time") : false;
  const several = (home?.projects.length ?? 0) > 1;
  const errorLabel = error ? <span className="max-w-32 shrink-0 truncate text-[0.68rem] text-danger" role="alert">{error}</span> : null;
  // A home folder names its projects as an icon strip whatever their count, once the list names projects at all.
  const homeProjects = home && (several || project) ? home.projects : [];
  const projectEyebrow = !home && project ? <WorkbenchProjectLabel project={project} variant="thread" /> : undefined;
  const stripNode = homeProjects.length ? <WorkbenchProjectIconStrip limit={4} projects={homeProjects} variant="thread" /> : null;
  // The × grows in at the end on hover, pushing the strip left, so it never holds empty space while hidden.
  const dissolveButton = home?.onDissolve ? (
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
  const titleActions = stripNode || dissolveButton || errorLabel ? (
    <span className="ml-2 inline-flex items-center gap-1.5">
      {errorLabel}
      {stripNode}
      {dissolveButton}
    </span>
  ) : null;
  const metadata = (
    <span className="inline-flex items-center gap-1.5">
      {home ? <FolderBadge entries={entries} status={detailStatus} /> : null}
      {priorityMarker}
    </span>
  );
  const titleSize = "flex-1";
  const menuTitle = renaming ? (
    <span className={`pointer-events-auto flex min-w-0 ${titleSize}`}>
      <ThreadTitleInput className={`${workbenchThreadListLabelClassName} w-full text-text`} label="Folder name"
        onDone={() => setRenaming(false)} onSave={onRename} title={folder.title} />
    </span>
  ) : <span className={`${workbenchThreadListLabelClassName} min-w-0 flex-1 truncate text-text`}>{folder.title}</span>;
  const titleInput = renameByMenu ? menuTitle : (
    <input
      ref={inputRef}
      aria-busy={isSaving || undefined}
      aria-invalid={Boolean(error) || undefined}
      aria-label="Folder name"
      autoComplete="off"
      className={`${workbenchThreadListLabelClassName} pointer-events-auto min-w-0 ${titleSize} border-0 bg-transparent p-0 text-text [appearance:textfield] outline-none`}
      readOnly={isSaving}
      spellCheck={false}
      value={draftTitle}
      onBlur={() => {
        if (skipBlurCommitRef.current) {
          skipBlurCommitRef.current = false;
          return;
        }
        void commit();
      }}
      onChange={(event) => {
        setDraftTitle(event.currentTarget.value);
        if (error) setError("");
      }}
      onKeyDown={handleTitleKeyDown}
      onKeyUp={(event) => event.stopPropagation()}
    />
  );
  // Open, a home folder's status line folds away under its title; the title row stays put, so nothing on it remounts.
  const fullSummary = (
    <WorkbenchThreadListFullRowContent
      action={home ? (
        <span className="ml-2 inline-flex items-center gap-1.5 empty:hidden">
          {errorLabel}{open ? priorityMarker : null}{stripNode}{dissolveButton}
        </span>
      ) : errorLabel}
      statusCollapsed={Boolean(home) && open}
      eyebrow={projectEyebrow}
      statusIcon={<span className={`inline-flex ${swapMotionClassName}`} key={`icon:${status.label}`}>
        <StatusIcon className={`transition-colors ${status.statusClassName}`} size={14} />
      </span>}
      statusLabel={<span className={`truncate transition-colors ${status.statusClassName} ${textSwapMotionClassName}`} key={`label:${status.label}`}>{status.label}</span>}
      metadata={home ? metadata : priorityMarker}
      timestamp={latestActivityAt === null || timeHidden ? <span /> : <WorkbenchRelativeTime className="font-mono" format="short" tick timestampMs={latestActivityAt} tooltip={false} />}
      title={(
        <span className="flex min-w-0 items-center gap-1.5">
          {open
            ? <FolderOpenIcon className={`shrink-0 ${swapMotionClassName}`} key="open" size={14} />
            : <FolderClosedIcon className={`shrink-0 ${swapMotionClassName}`} key="closed" size={14} />}
          {titleInput}
        </span>
      )}
    />
  );
  const focusRename = renameByMenu ? () => setRenaming(true) : () => { inputRef.current?.focus(); inputRef.current?.select(); };
  // A heading folder is one quiet line whether open or closed: a label over its threads, not a thread itself.
  const folderIcon = open ? <FolderOpenIcon className={`shrink-0 ${swapMotionClassName}`} key="open" size={14} />
    : <FolderClosedIcon className={`shrink-0 ${swapMotionClassName}`} key="closed" size={14} />;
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
    <ContextMenuCapability menu={home ? () => home.contextMenu(focusRename) : null}>
      {/* A home folder bleeds a little past the list so its rows line up with rows outside it; its header pads back in. */}
      <div className={home ? "min-w-0 px-1" : "min-w-0"} {...tooltipFor(isDragActive ? null : tooltip, { interactive: true, placement: "right" })}>
        {heading ? headingSummary : home || !open ? fullSummary : (
          <div className="grid min-h-11 min-w-0 grid-cols-[auto minmax(0, 1fr) auto] items-center py-1 pr-2 pl-2 md:min-h-0">
            <FolderOpenIcon className="mr-1.5 shrink-0" size={14} />
            {titleInput}
            <span className="inline-flex items-center gap-1">{priorityMarker}{home ? titleActions : errorLabel}</span>
          </div>
        )}
      </div>
    </ContextMenuCapability>
  );

  return (
    <Draggable
      // Home folders move only among pins; elsewhere their place follows their threads.
      disabled={Boolean(home) && home?.anchor !== "pinned"}
      dropTargetIds={[WORKBENCH_THREAD_ORDER_DROP_TARGET_ID]}
      label={folder.title}
      payload={home && homeFolderKey
        ? { ownerProjectId: home.projects[0]?.id ?? "", section: "pinned", sourceKey: homeFolderKey, type: "home-thread-folder" }
        : homeFolderKey && project
        ? { ownerProjectId: project.id, section: folder.section, sourceKey: homeFolderKey, type: "home-thread-folder" }
        : { section: folder.section, sourceKey: folderKey, type: "thread-folder" }}
    >
      {({ draggable, onDragStart, onPointerDown }) => (
        <div
          className={`
            group/thread-folder relative transition-[margin] duration-surface ease-surface motion-reduce:transition-none
            ${home ? "-mx-1" : ""} ${home && open ? "my-1" : "my-0"} ${foreignHomeThreadDrag ? "pointer-events-none" : ""}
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
            targetProjectId={project?.id}
            targetTitle={folder.title}
          />
          <div className={`relative ${stacked && !open ? "mb-2" : ""}`}>
          {stacked && !open ? <>
            {/* Each sheet is a whole card clipped to the strip below the folder, so its corners match the folder's. */}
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
          </> : null}
          <Disclosure
            animated
            chevronClassName="hidden"
            className={`
              relative z-10 rounded-[0.8rem] transition-[background-color,opacity] duration-surface ease-surface motion-reduce:transition-none
              ${home ? sheetTint : "open:bg-[color-mix(in srgb, var(--text) 4%, transparent)]"}
              ${priority === "snoozed" ? "opacity-50 hover:opacity-100 open:opacity-100" : ""}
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
