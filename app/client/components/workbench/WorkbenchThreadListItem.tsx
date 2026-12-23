/*
 * Exports:
 * - default WorkbenchThreadListItem: render a thread row or disclosure body with shared status (optionally led by a label), the details its
 *   status shows per the thread details setting, optional action slot, navigation and context menu.
 * - WorkbenchPendingThreadListItem: render a placed row's title and activity with a loading status until its summary lands, with an identity-only context menu.
 * Status derivation is shared through thread-entry-presentation.
 */
"use client";

import type { ComponentType, CSSProperties, DragEventHandler, KeyboardEvent as ReactKeyboardEvent, MouseEvent, PointerEvent, ReactNode, Ref } from "react";

import type { WorkbenchLogicalProject, WorkbenchProjectOption } from "workbench-shared/types";
import type { ProjectId } from "workbench-shared/workbench/identity";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import type { WorkbenchThreadRouteTarget, WorkbenchThreadTarget } from "workbench-shared/workbench/thread/thread-state";
import { ThreadDetails } from "workbench-shared/workbench/settings/thread-details";
import ContextMenuCapability from "./ContextMenuCapability";
import ThreadTooltipContent from "./WorkbenchThreadTooltipContent";
import WorkbenchProjectLabel from "./WorkbenchProjectLabel";
import WorkbenchStatusFrame from "./WorkbenchStatusFrame";
import { describeThreadEntry, isLaunchingDraftEntry, isPinnedDraftSummaryEntry, type ThreadListEntry } from "./thread-entry-presentation";
import { workbenchThreadListLabelClassName } from "./workbench-class-names";
import {
  ArchiveIcon,
  DiscardDraftIcon,
  MoreVerticalIcon,
  PinIcon,
  RestoreThreadIcon,
  SettleThreadIcon,
  SnoozedThreadIcon,
  UnsnoozeThreadIcon,
  type IconProps,
} from "./workbench-icons";
import { useWorkbenchComposerDraftPresence } from "./WorkbenchComposerDraftPresenceProvider";
import WorkbenchThreadEntryBadge, { THREAD_ROW_INDICATORS } from "./WorkbenchThreadEntryBadge";
import { threadRowCountLabel, threadRowCounts, type ThreadRowCounts } from "workbench-shared/workbench/thread/thread-status";
import { useSettings } from "./use-settings";
import { useThread } from "./use-thread";
import WorkbenchDraftTitleIcons from "./WorkbenchDraftTitleIcons";
import { useWorkbenchSubagentClaims } from "./use-workbench-subagent-claims";
import { useWorkbenchContextMenu, type WorkbenchContextMenuDefinition } from "./WorkbenchContextMenuContext";
import { tooltip } from "../ui/tooltip-attributes";
import WorkbenchRelativeTime from "./WorkbenchRelativeTime";
import { formatLongTimestamp } from "./thread-view/thread-view-formatters";
import WorkbenchThreadListFullRowContent from "./WorkbenchThreadListFullRowContent";
import LoaderIcon from "./LoaderIcon";
import { getThreadRowActions, type ThreadRowAction } from "./thread-row-actions";
import { SIDEBAR_MOTION_KEY_ATTRIBUTE } from "./sidebar/SidebarMotionController";
import { swapMotionClassName, textSwapMotionClassName } from "../../tailwind/enter-motion-classes";
import ThreadAgentName, { ThreadAgentNamedTitle, useLeadingAgentName } from "./thread-view/ThreadAgentName";
/**
 * A placed row whose thread summary has not landed: its title and activity show at once, a spinner holds the status
 * slot, and badges, actions and tooltip details wait for the summary. Its identity-only menu works meanwhile, so a
 * row whose summary never lands can still be identified.
 */
export function WorkbenchPendingThreadListItem({ activityAt, compact = false, contextMenu = null, href, motionKey, project, title }: {
  activityAt: number;
  /** Lay out like the compact row it becomes, so the row keeps its height when its summary lands. */
  compact?: boolean;
  contextMenu?: WorkbenchContextMenuDefinition | null;
  href?: string;
  motionKey?: string;
  project?: WorkbenchProjectOption | WorkbenchLogicalProject;
  title: string;
}) {
  const time = <WorkbenchRelativeTime className="font-mono" format="short" tick timestampMs={activityAt} tooltip={false} />;
  return (
    <li className="group/thread-row relative isolate m-0 min-h-11 list-none md:min-h-0" aria-busy="true"
      {...(motionKey ? { [SIDEBAR_MOTION_KEY_ATTRIBUTE]: motionKey } : {})}>
      <ContextMenuCapability menu={contextMenu}>
        <a
          data-workbench-sidebar-thread-link="true"
          href={href}
          tabIndex={-1}
          aria-label={`${project ? `${"matchKey" in project ? project.label : project.id}, ` : ""}${title}, loading`}
          className="absolute inset-0 z-10 cursor-pointer rounded-[0.8rem] border border-transparent outline-none"
        />
      </ContextMenuCapability>
      {compact ? (
        // A loaded compact row is as tall as its action button's cell, which this row lacks.
        <div className="pointer-events-none relative z-10 grid min-h-11 min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center py-1 pr-2 pl-2">
          <LoaderIcon className="mr-1.5 text-fg/muted" size={16} />
          <span className={`${workbenchThreadListLabelClassName} min-w-0 truncate text-fg/muted`}>{title}</span>
          <span className="ml-2 text-[0.72rem] text-fg/muted">{time}</span>
        </div>
      ) : (
        <WorkbenchThreadListFullRowContent
          eyebrow={project ? <WorkbenchProjectLabel project={project} variant="thread" /> : undefined}
          statusIcon={<LoaderIcon className="text-fg/muted" size={16} />}
          statusLabel={<span className="truncate">Loading</span>}
          timestamp={time}
          title={<span className={`${workbenchThreadListLabelClassName} text-fg/muted`}>{title}</span>}
        />
      )}
    </li>
  );
}

type ThreadAction = ThreadRowAction;
type ThreadStatusIcon = ComponentType<IconProps>;
const THREAD_ACTIONS: Record<ThreadAction, { Icon: ThreadStatusIcon; label: string }> = {
  archive: { Icon: ArchiveIcon, label: "Archive" },
  complete: { Icon: SettleThreadIcon, label: "Completed" },
  discard: { Icon: DiscardDraftIcon, label: "Discard draft" },
  restore: { Icon: RestoreThreadIcon, label: "Restore" },
  settle: { Icon: SettleThreadIcon, label: "Settle" },
  snooze: { Icon: SnoozedThreadIcon, label: "Snooze" },
  wake: { Icon: UnsnoozeThreadIcon, label: "Wake" },
};

/** The thread observation that lists a row's claimed paths; subagents observe through their parent. */
const EMPTY_ROW_COUNTS: ThreadRowCounts = { questionnaires: 0, heldAgentMessages: 0, todos: 0, feedback: 0, proposals: 0, claims: 0, stash: 0 };

function claimsTargetFor(entry: ThreadListEntry): WorkbenchThreadRouteTarget | null {
  if (entry.entryKind === "draft") return null;
  return entry.entryKind === "subagent"
    ? { kind: "subagent", parentThreadId: entry.parentThreadId, threadId: entry.threadId }
    : { kind: "provider", threadId: entry.threadId };
}

function targetForEntry(entry: ThreadListEntry): WorkbenchThreadTarget {
  return entry.entryKind === "draft"
    ? { draftId: isPinnedDraftSummaryEntry(entry) ? entry.draftId : entry.draft.draftId, kind: "draft" }
    : { kind: "provider", threadId: entry.threadId };
}

export default function WorkbenchThreadListItem({
  action: actionOverride,
  anchorRef,
  attentionLabel = "",
  className = "",
  compact: compactOverride,
  contextMenu = null,
  badgeAfterTitle = false,
  containerStyle,
  detailsSurface = "rows",
  dimmedOverride,
  draggable,
  dragTargets,
  entry,
  href,
  id,
  isDragActive = false,
  isShiftPressed = false,
  motionKey,
  onAction,
  onActivate,
  onDragStart,
  onKeyDown,
  onPointerDown,
  project,
  projectSource,
  presentation = "row",
  projectId,
  role,
  selected = false,
  secondaryRow,
  showActions = false,
  showFrame = true,
  showPinPriorityIcon = false,
  showTooltip = true,
  statusLeading,
  tabIndex,
  title: titleOverride,
  titleEditor,
  tooltipDetails,
  trailing,
}: {
  /** Compact layout: its metadata follows the title, as on a subagent tab, instead of sitting by the time. */
  badgeAfterTitle?: boolean;
  /** Inline style for the row's own container, beside `className`, such as a group's border drawn as an inset shadow. */
  containerStyle?: CSSProperties;
  /** Which thread details setting hides its metadata: a row's, or a subagent tab's for rows standing in for one. */
  detailsSurface?: "rows" | "subagentTabs";
  /** Shown in place of the title text, such as a subagent's name; the row's label still names its title. */
  title?: ReactNode;
  action?: { Icon: ThreadStatusIcon; label: string; href: string };
  anchorRef?: Ref<HTMLAnchorElement>;
  attentionLabel?: string;
  className?: string;
  compact?: boolean;
  contextMenu?: WorkbenchContextMenuDefinition | null;
  dimmedOverride?: boolean;
  draggable?: boolean;
  dragTargets?: ReactNode;
  entry: ThreadListEntry;
  href: string | undefined;
  id?: string;
  isDragActive?: boolean;
  isShiftPressed?: boolean;
  /** The key its list animates it by. */
  motionKey?: string;
  onAction?: (action: ThreadAction) => void;
  onActivate?: (target: WorkbenchThreadTarget) => void;
  onDragStart?: DragEventHandler<HTMLAnchorElement>;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLAnchorElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLAnchorElement>) => void;
  project?: WorkbenchProjectOption | WorkbenchLogicalProject;
  projectSource?: ProjectLocationReference;
  presentation?: "row" | "disclosure-summary";
  projectId: ProjectId;
  role?: "tab" | "option";
  selected?: boolean;
  secondaryRow?: ReactNode;
  /** Replaces the activity timestamp, such as a figure the surrounding list is ranked by. */
  trailing?: ReactNode;
  showActions?: boolean;
  /** Draw the status-coloured hover/selected outline; hosts that draw their own status border turn it off. */
  showFrame?: boolean;
  showPinPriorityIcon?: boolean;
  showTooltip?: boolean;
  /** Shown before the status (full layout) or the title (compact), such as a coloured subagent name. */
  statusLeading?: ReactNode;  tabIndex?: number;
  /** Shown in place of the title while it is being renamed. */
  titleEditor?: ReactNode;
  tooltipDetails?: ReactNode;
}) {
  const { openContextMenu } = useWorkbenchContextMenu();
  const composerDraft = useWorkbenchComposerDraftPresence(
    projectId,
    entry.entryKind === "draft" ? null : entry.threadId,
  );
  const target = targetForEntry(entry);
  const facts = useThread.summary(entry.entryKind === "draft" ? null : entry.threadId)?.summary.facts;
  const {
    activityAt, claimCount, group, Icon, lifecycle, showProposedCommit,
    stashCount, stashed, status, statusClassName, statusTone, tooltipStatus, waiting,
  } = describeThreadEntry(entry, { attentionLabel, facts, hasTooltipDetails: Boolean(tooltipDetails) });
  const hiddenDetails = ThreadDetails.hiddenFor(useSettings().get("threadDetailsHidden"), detailsSurface, ThreadDetails.statusOf(lifecycle?.kind ?? null));
  // Row text is pointer-transparent under the link overlay; the row tooltip's own time carries the full form.
  const rowTime = hiddenDetails.has("time") ? null
    : <WorkbenchRelativeTime className="font-mono" format="short" tick timestampMs={activityAt} tooltip={false} />;
  const subagentClaims = useWorkbenchSubagentClaims(entry.entryKind === "thread" ? entry.threadId : null);
  const counts = entry.entryKind === "draft" ? null
    : threadRowCounts(entry, facts, subagentClaims.reduce((total, child) => total + child.claimCount, 0));
  const { hasComposerDraft } = composerDraft;
  const hasDraftImages = entry.entryKind === "draft"
    && (isPinnedDraftSummaryEntry(entry) ? entry.hasImages : entry.draft.attachments.some(item => (item.kind ?? "image") === "image"));
  const draftFileCount = entry.entryKind !== "draft" ? composerDraft.fileCount
    : isPinnedDraftSummaryEntry(entry) ? entry.fileCount
      : entry.draft.attachments.filter(item => (item.kind ?? "image") !== "image").length;
  const draftReferenceKinds = entry.entryKind !== "draft" ? []
    : isPinnedDraftSummaryEntry(entry) ? entry.referenceKinds : entry.draft.referenceKinds;
  const ownName = entry.entryKind === "thread" && "name" in entry ? entry.name : undefined;
  const leadingName = useLeadingAgentName(ownName);
  const titleContent = titleEditor ? <span className="pointer-events-auto relative z-30 flex min-w-0">{titleEditor}</span>
    : titleOverride !== undefined ? <span className="inline-flex min-w-0 items-center gap-1">{titleOverride}</span> : <span className="inline-flex min-w-0 items-center gap-1">
    <WorkbenchDraftTitleIcons hasImages={hasDraftImages} referenceKinds={draftReferenceKinds} />
    <span className={`truncate ${textSwapMotionClassName}`} key={entry.title}>
      {leadingName ? <ThreadAgentNamedTitle name={leadingName} title={entry.title} /> : entry.title}
    </span>
  </span>;
  const archived = entry.entryKind === "thread" && group === "archived";
  // A settled thread keeps its stored pin only for restoring, so it never shows as pinned.
  const pinned = group === "settled" || archived ? false
    : isPinnedDraftSummaryEntry(entry) ? true : entry.entryKind === "subagent" ? false : entry.metadata.pinned;
  const { baseAction, shiftAction } = getThreadRowActions(entry, group, facts);
  const action = isShiftPressed && shiftAction ? shiftAction : baseAction;
  const priority = group === "snoozed" ? "snoozed" : showPinPriorityIcon && pinned ? "pinned" : null;
  const PriorityIcon = priority === "snoozed" ? SnoozedThreadIcon : priority === "pinned" ? PinIcon : null;
  const actionDisplay = action ? THREAD_ACTIONS[action] : null;
  const logicalLabel = project && "matchKey" in project ? WorkbenchProjectLabel.describeLogical(project, projectSource) : null;
  const projectLabelParts = logicalLabel ? [logicalLabel.name, logicalLabel.text]
    : project && !("matchKey" in project) ? [project.name || project.id, WorkbenchProjectLabel.getDisplayPath(project)] : [];
  const projectName = projectLabelParts.flatMap(part => part ? [`${part}, `] : []).join("");
  const badgeCounts: ThreadRowCounts & { draft: number; draftFiles: number } = {
    ...counts ?? EMPTY_ROW_COUNTS, draft: hasComposerDraft ? 1 : 0, draftFiles: draftFileCount,
  };
  const gitWorkLabels = THREAD_ROW_INDICATORS.flatMap(({ id }) => badgeCounts[id] ? [threadRowCountLabel(id, badgeCounts[id])] : []);
  const badge = <WorkbenchThreadEntryBadge
    claimedCount={badgeCounts.claims} draftFileCount={draftFileCount} feedbackCount={badgeCounts.feedback} hasComposerDraft={hasComposerDraft}
    heldAgentMessageCount={badgeCounts.heldAgentMessages} hidden={hiddenDetails} proposalCount={badgeCounts.proposals}
    questionnaireCount={badgeCounts.questionnaires} stashedCount={badgeCounts.stash} requiredTodoCount={badgeCounts.todos}
  />;
  const rowName = `${projectName}${leadingName ? `${leadingName} ` : ""}${entry.title}${hasDraftImages ? ", includes image" : ""}, ${status}${gitWorkLabels.length ? `, ${gitWorkLabels.join(", ")}` : ""}${group === "snoozed" ? ", snoozed" : ""}${pinned ? ", pinned" : ""}, ${formatLongTimestamp(activityAt)}`;
  const dimmed = !selected && (dimmedOverride ?? (group === "snoozed" || group === "settled" || archived));
  const restingDraft = entry.entryKind === "draft" && !isLaunchingDraftEntry(entry);
  const hasDashedBorder = restingDraft || (!waiting && (lifecycle?.kind === "needsAttention" || lifecycle?.kind === "stopped"));
  const strokeOpacity = restingDraft ? 0.24 : 1;
  const compact = compactOverride ?? (group === "settled" || archived);
  const actionReplacesPriority = Boolean(actionOverride) || (showActions && Boolean(action));
  const visibleAction = actionOverride ?? (showActions ? actionDisplay : null);
  const actionClassName = `
      pointer-events-auto z-20 row-start-1 -mt-1 -mb-1 ml-0 mr-0 hidden cursor-pointer items-center rounded-lg text-fg/muted
      opacity-0 focus-visible:(flex text-text opacity-100) starting:opacity-0
      transition-[opacity,color] duration-150 ease-out motion-reduce:transition-none
      ${isDragActive ? "" : `
        hover:text-text group-hover/thread-row:(flex opacity-100) group-has-[:focus-visible]/thread-row:(flex opacity-100)
      `}
      ${compact ? "col-start-3 self-center" : "col-start-2 self-start"}
      ${!actionOverride && action === "discard" ? "p-1" : "gap-1 px-1.5 py-1 text-[0.72rem] font-medium"}
    `;
  const actionContent = visibleAction ? <>
    <visibleAction.Icon className="size-4" />
    {!actionOverride && action === "discard" ? null : <span>{visibleAction.label}</span>}
  </> : null;
  const actionButton = actionOverride ? (
    <a href={actionOverride.href} aria-label={actionOverride.label} {...tooltip(actionOverride.label)}
      className={actionClassName} onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}>{actionContent}</a>
  ) : showActions && actionDisplay ? (
    <button type="button" aria-label={actionDisplay.label} {...tooltip(actionDisplay.label)} className={actionClassName} onClick={(event) => {
      event.stopPropagation();
      const selectedAction = event.shiftKey && shiftAction ? shiftAction : baseAction;
      if (selectedAction) onAction?.(selectedAction);
    }} onPointerDown={(event) => event.stopPropagation()}>
      {actionContent}
    </button>
  ) : null;
  const contextMenuButton = contextMenu ? (
    <button
      type="button"
      aria-label={`More actions for ${entry.title}`}
      className={`
        pointer-events-auto absolute right-0 top-1/2 z-30 hidden size-11 -translate-y-1/2 items-center justify-center rounded-lg
        text-fg/muted transition coarse-touch:inline-flex hover:(bg-accent-soft text-accent)
        focus-visible:(bg-accent-soft text-accent outline-none)
      `}
      onClick={(event) => {
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        openContextMenu({ menu: contextMenu, x: rect.right, y: rect.bottom });
      }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <MoreVerticalIcon size={20} />
    </button>
  ) : null;
  const Container = presentation === "disclosure-summary" ? "div" : "li";
  return (
    <Container
      className={`
        group/thread-row relative isolate m-0 min-h-11 list-none md:min-h-0
        transition-opacity duration-surface ease-surface motion-reduce:transition-none
        ${dimmed ? `opacity-50 ${isDragActive ? "" : "hover:(opacity-100 duration-surface-exit) has-[:focus-visible]:(opacity-100 duration-surface-exit)"}` : ""}
        ${className}
      `}
      data-thread-status-tone={restingDraft ? "draft" : statusTone}
      style={containerStyle}
      role={role === "option" ? "presentation" : undefined}
      {...(motionKey ? { [SIDEBAR_MOTION_KEY_ATTRIBUTE]: motionKey } : {})}
    >
      {showFrame ? <WorkbenchStatusFrame
        className={`z-0 transition-opacity duration-surface ease-surface motion-reduce:transition-none ${statusClassName} ${selected ? "opacity-100 duration-surface-exit" : `opacity-0${isDragActive ? "" : " group-hover/thread-row:(opacity-100 duration-surface-exit) group-has-[:focus-visible]/thread-row:(opacity-100 duration-surface-exit)"}`}`}
        dashed={hasDashedBorder} fill="color-mix(in srgb, var(--text) 4%, transparent)" strokeOpacity={strokeOpacity}
      /> : null}
      {presentation === "row" ? <ContextMenuCapability menu={contextMenu}>
          <a
            data-workbench-sidebar-thread-link="true"
            {...tooltip(isDragActive || !(showTooltip || trailing === undefined) ? null : showTooltip
              ? <ThreadTooltipContent activityAt={activityAt} agentName={entry.entryKind === "subagent" ? <ThreadAgentName subagent={entry} thread={null} /> : undefined} claimCount={claimCount} ownName={ownName} claimsTarget={claimsTargetFor(entry)} extraDetails={tooltipDetails} Icon={Icon} projectId={projectId} snoozed={group === "snoozed"} status={tooltipStatus} statusClassName={statusClassName} stashed={stashed} subagentClaims={subagentClaims} title={entry.title} identity={entry.entryKind === "draft" ? undefined : { threadId: entry.threadId }} />
              // Without the rich tooltip, the row still offers the full time its pointer-transparent timestamp cannot.
              : `Last activity: ${formatLongTimestamp(activityAt)}`, { interactive: showTooltip, placement: showTooltip ? "right" : "top", ref: anchorRef })}
            draggable={draggable}
            href={href}
            id={id}
            role={role}
            tabIndex={tabIndex}
            aria-selected={role ? selected : undefined}
            aria-label={rowName}
            className="absolute inset-0 z-10 cursor-pointer rounded-[0.8rem] border border-transparent outline-none focus-visible:ring-2 focus-visible:ring-accent-soft"
            onClick={onActivate ? (event: MouseEvent<HTMLAnchorElement>) => {
              if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
              event.preventDefault();
              onActivate(target);
            } : undefined}
            onKeyDown={(event) => {
              // Rows are tabs and options, so Space activates them like Enter does; a click follows the row's href.
              if ((onActivate || href) && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
                if (onActivate) onActivate(target);
                else event.currentTarget.click();
                return;
              }
              onKeyDown?.(event);
            }}
            onDragStart={onDragStart}
            onPointerDown={onPointerDown}
          />
      </ContextMenuCapability> : null}
      {dragTargets}
      {contextMenuButton}
      {compact ? (
        <div
          className={`
            pointer-events-none relative z-10 grid min-h-11 min-w-0
            grid-cols-[auto minmax(0, 1fr) auto] items-center py-1 pr-2 pl-2 md:min-h-0
            ${contextMenu ? "coarse-touch:pr-12" : ""}
          `}
        >
          <span className={`mr-1.5 inline-flex ${swapMotionClassName}`} key={`icon:${status}`}><Icon className={`transition-colors ${statusClassName}`} size={16} /></span>
          <span className={`${workbenchThreadListLabelClassName} min-w-0 ${statusLeading || badgeAfterTitle ? "flex items-center" : "truncate"}${selected ? " font-semibold text-text" : ""}`}>
            {statusLeading ? <span className="mr-1.5 shrink-0">{statusLeading}</span> : null}{titleContent}
            {badgeAfterTitle ? <span className="ml-1.5 inline-flex shrink-0 items-center text-[0.72rem] font-normal text-fg/muted">{badge}</span> : null}
          </span>
          <span className={`
            col-start-3 row-start-1 ml-2 inline-flex items-center gap-1.5 text-[0.72rem] text-fg/muted
            [transition:opacity_150ms_ease-out,visibility_150ms_allow-discrete] motion-reduce:[transition:none]
            ${actionReplacesPriority && !isDragActive ? `
              group-hover/thread-row:invisible group-hover/thread-row:opacity-0
              group-has-[:focus-visible]/thread-row:invisible group-has-[:focus-visible]/thread-row:opacity-0
            ` : ""}
          `}>
            {badgeAfterTitle ? null : badge}
            {PriorityIcon ? <span data-role="thread-priority-icon" data-thread-priority={priority} className={`inline-flex size-4 shrink-0 items-center justify-center ${swapMotionClassName}`} key={priority}><PriorityIcon size={16} /></span> : null}
            {trailing ?? rowTime}
          </span>
          {actionButton}
          {secondaryRow ? <div className="col-span-3 row-start-2 min-w-0 pb-1 text-[0.9em]">{secondaryRow}</div> : null}
        </div>
      ) : (<>
        <WorkbenchThreadListFullRowContent
          action={(
            <>
              {PriorityIcon ? (
                <span
                  data-role="thread-priority-icon"
                  data-thread-priority={priority}
                  key={priority}
                  className={`
                    col-start-2 row-start-1 inline-flex size-4 shrink-0 items-center justify-center self-center
                    ${swapMotionClassName}
                    ${actionReplacesPriority && !isDragActive ? `
                      group-hover/thread-row:invisible group-hover/thread-row:opacity-0
                      group-has-[:focus-visible]/thread-row:invisible group-has-[:focus-visible]/thread-row:opacity-0
                    ` : ""}
                  `}
                >
                  <PriorityIcon size={16} />
                </span>
              ) : null}
              {actionButton}
            </>
          )}
          contextMenu={Boolean(contextMenu)}
          eyebrow={project ? (
            <span className="flex min-w-0 items-center gap-2">
              {project ? <WorkbenchProjectLabel project={project} source={projectSource} variant="thread" /> : null}
            </span>
          ) : undefined}
          metadata={(
            <span className="grid items-center">
              {badge}
            </span>
          )}
          statusIcon={<span className={`inline-flex ${swapMotionClassName}`} key={`icon:${status}`}><Icon className={`transition-colors ${statusClassName}`} size={16} /></span>}
          statusLabel={<span className={`truncate transition-colors ${statusClassName} ${textSwapMotionClassName}`} key={`label:${status}`}>{status}</span>}
          statusLeading={statusLeading}
          timestamp={trailing ?? rowTime}
          title={<span className={`${workbenchThreadListLabelClassName}${selected ? " font-semibold text-text" : ""}`}>{titleContent}</span>}
        />
        {secondaryRow ? <div className="pointer-events-none relative z-10 min-w-0 px-2 pb-1.5 text-[0.72rem] text-fg/muted">{secondaryRow}</div> : null}
      </>)}
    </Container>
  );
}
