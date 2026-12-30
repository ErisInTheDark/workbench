/*
 * Exports:
 * - ThreadListEntry: a sidebar thread entry or pinned summary entry.
 * - isPinnedDraftSummaryEntry: identify pinned draft summaries, which carry no full draft.
 * - isLaunchingDraftEntry: identify draft rows standing in for their launching thread.
 * - describeThreadEntry: derive a thread entry's group, status (labelled by shared thread-status), icon, tone (listening keeps the
 *   lifecycle's, claim waits are pink, background questionnaires tint), claim and background questionnaire counts, and activity time.
 */
import type { ComponentType } from "react";
import {
  getThreadSidebarGroup,
  type WorkbenchPinnedThreadSummaryEntry,
} from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchThreadSidebarRow as WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-sidebar-row";
import { getWorkbenchGitArcClaimCounts, getWorkbenchGitArcPlanScopeCount } from "workbench-shared/workbench/thread/thread-git-arc-counts";
import type { ThreadSummaryFacts } from "workbench-shared/workbench/thread/thread-summary";
import { describeThreadStatus, THREAD_STATUS_LABELS, type ThreadStatusKind } from "workbench-shared/workbench/thread/thread-status";
import { formatRateLimitResetTime } from "../../workbench/rate-limit-display";
import {
  getNeedsAttentionThreadStatusTone,
  getWorkbenchThreadStatusClassName,
  type WorkbenchThreadStatusTone,
} from "./workbench-thread-status-colors";
import {
  CompletedThreadIcon,
  DraftThreadIcon,
  NeedsAttentionThreadIcon,
  ProposedCommitThreadIcon,
  StoppedThreadIcon,
  WorkingThreadIcon,
  type IconProps,
} from "./workbench-icons";

export type ThreadListEntry = WorkbenchThreadSidebarEntry | WorkbenchPinnedThreadSummaryEntry;
const MUTED_WAIT_KINDS: ReadonlySet<ThreadStatusKind> = new Set(["compacting", "waiting", "resumes", "returns", "reconnecting"]);
type PinnedDraftSummaryEntry = Extract<WorkbenchPinnedThreadSummaryEntry, { entryKind: "draft" }>;

export function isPinnedDraftSummaryEntry(entry: ThreadListEntry): entry is PinnedDraftSummaryEntry {
  return entry.entryKind === "draft" && "draftId" in entry;
}

/** A draft row whose send is in flight; it stands in for its thread, so it takes no draft actions. */
export function isLaunchingDraftEntry(entry: ThreadListEntry) {
  return entry.entryKind === "draft" && !isPinnedDraftSummaryEntry(entry) && entry.draft.launching === true;
}

/** `hasTooltipDetails` says whether the caller adds attention details, which name the tooltip status "Needs attention". */
export function describeThreadEntry(entry: ThreadListEntry, { attentionLabel = "", facts, hasTooltipDetails = false }: {
  attentionLabel?: string;
  /** The thread's live summary facts, when the display leases them. */
  facts?: ThreadSummaryFacts;
  hasTooltipDetails?: boolean;
} = {}) {
  const group = isPinnedDraftSummaryEntry(entry) ? "pinned" : getThreadSidebarGroup(entry);
  const lifecycle = entry.entryKind === "draft" ? null : entry.lifecycle;
  const gitArc = entry.entryKind === "draft" ? null : entry.gitArc ?? null;
  const hasActiveGitArc = gitArc?.phase === "active";
  const { claimed: claimCount, stashed: stashCount } = getWorkbenchGitArcClaimCounts(gitArc);
  const stashed = !claimCount && stashCount > 0;
  const hasProposedCommit = Boolean(gitArc?.proposals.some(({ status }) => status === "proposed"));
  const described = entry.entryKind === "draft" ? null : describeThreadStatus(entry, facts, attentionLabel);
  const waiting = described?.waiting ?? false;
  const showProposedCommit = described?.showProposedCommit ?? false;
  // A launching draft stands in for its working thread, so it already reads as one.
  const launching = isLaunchingDraftEntry(entry);
  const status = launching ? "Working"
    : !described ? "Draft"
      : described.kind === "resumes" || described.kind === "returns"
        ? `${THREAD_STATUS_LABELS[described.kind]} ${formatRateLimitResetTime(described.resumeAt!)}`
        : described.attention || THREAD_STATUS_LABELS[described.kind];
  const hasAttentionDetails = entry.entryKind !== "draft" && Boolean(
    attentionLabel.trim() || hasProposedCommit
    || ("gitArcPlan" in entry && getWorkbenchGitArcPlanScopeCount(entry.gitArcPlan))
    || ("pendingQuestionnaire" in entry && entry.pendingQuestionnaire)
    || ("canCompleteQuestionnaire" in entry && entry.canCompleteQuestionnaire)
    || (lifecycle?.kind === "needsAttention" && lifecycle.reason === "pendingInput")
  );
  const tooltipStatus = lifecycle?.kind === "needsAttention" && hasTooltipDetails && hasAttentionDetails ? "Needs attention" : status;
  const Icon: ComponentType<IconProps> = launching ? WorkingThreadIcon : entry.entryKind === "draft" ? DraftThreadIcon : showProposedCommit ? ProposedCommitThreadIcon : waiting ? WorkingThreadIcon : lifecycle?.kind === "needsAttention" ? NeedsAttentionThreadIcon : lifecycle?.kind === "working" ? WorkingThreadIcon : lifecycle?.kind === "stopped" ? StoppedThreadIcon : CompletedThreadIcon;
  const questionnaireCount = entry.entryKind === "draft" ? 0 : facts?.backgroundQuestionnaireCount ?? 0;
  const lifecycleTone: WorkbenchThreadStatusTone = launching || lifecycle?.kind === "working"
    ? "working"
    : lifecycle?.kind === "needsAttention"
      ? getNeedsAttentionThreadStatusTone(entry.entryKind === "subagent" ? hasActiveGitArc : !entry.metadata.snoozed)
      : lifecycle?.kind === "stopped"
        ? "stopped"
        : "completed";
  // Listening for events keeps the lifecycle's colour.
  const shownTone: WorkbenchThreadStatusTone = described?.kind === "waitingForClaims" ? "claims"
    : described && MUTED_WAIT_KINDS.has(described.kind) ? "waiting"
      : lifecycleTone;
  // Background questionnaires only tint the row: its status, placement and a blocking question's urgency stay.
  const statusTone = questionnaireCount && ["claims", "waiting", "working", "completed"].includes(shownTone) ? "asking" : shownTone;
  return {
    activityAt: entry.activityAt,
    claimCount,
    group,
    Icon,
    lifecycle,
    questionnaireCount,
    showProposedCommit,
    stashCount,
    stashed,
    status,
    statusClassName: entry.entryKind === "draft" && !launching ? "text-fg/muted" : getWorkbenchThreadStatusClassName(statusTone),
    statusTone,
    tooltipStatus,
    waiting,
  };
}
