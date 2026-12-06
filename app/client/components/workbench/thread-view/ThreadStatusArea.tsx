/*
 * Exports:
 * - getThreadStatusAttention: the panel a thread opens by itself: background questionnaires beside its turn, then pending proposals (kept open while its turn waits on acceptance), then required todos or addressed feedback, then dirty claims, then kept questionnaires.
 * - default ThreadStatusArea: compose a thread's status row from its live verb, waiting questionnaires, skills, live vis (and its theatre width),
 *   Git arc work (claim intersections, proposals, claims, stash, accepted commits), event subscriptions (and whether they are paused)
 *   and goal/todos with addressed feedback.
 */
"use client";

import { useState, type ReactNode } from "react";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { VisLiveSession } from "workbench-shared/workbench/vis/vis-contract";
import type { WorkbenchThreadSkill } from "workbench-shared/workbench/thread/thread-skill-state";
import {
  isWorkbenchThreadStatusProviderOwned,
  type WorkbenchHarnessId,
  type WorkbenchThreadGitCommitHistory,
  type WorkbenchThreadLifecycle,
} from "workbench-shared/workbench/thread/thread-state";
import type { WorkspaceFileLinkRoot } from "../../../workbench/markdown/markdown-links";
import LoaderIcon from "../LoaderIcon";
import { tooltip } from "../../ui/tooltip-attributes";
import WorkbenchRelativeTime from "../WorkbenchRelativeTime";
import ThreadNetworkPanel from "./ThreadNetworkPill";
import type { NetworkHistoryEntry } from "workbench-shared/workbench/network/network-access";
import type { WorkbenchThreadEventSubscription } from "workbench-shared/workbench/thread/thread-event-subscription";
import { WorkbenchThreadEventHold } from "workbench-shared/workbench/thread/thread-event-hold";
import { useThread } from "../use-thread";
import ThreadEventSubscriptionPanel from "./ThreadEventSubscriptionPanel";
import {
  CalendarClockIcon, CheckCheckIcon, ClipboardListIcon, FlagFilledIcon, FlagIcon, GitArcIcon, GitArcProposalIcon, MegaphoneIcon,
  MessageCircleQuestionMarkIcon, NetworkIcon, SlashIcon, WallpaperIcon,
} from "../workbench-icons";
import { GitArcClaimIcon, GitArcUnclaimIcon } from "./GitArcIcon";
import ThreadGitArcIntersectionCard from "./ThreadGitArcIntersectionCard";
import ThreadSkillPills, { skillPillToneClassName } from "./ThreadSkillPills";
import ThreadStatusRow, { threadStatusSegmentClassName, type ThreadStatusAttention, type ThreadStatusPanel } from "./ThreadStatusRow";
import ThreadVisSessionCard, { getVisSessionsUpdatedAt } from "./ThreadVisSessionCard";
import ThreadGitArcWork, { type ThreadGitArcWorkProps } from "./ThreadGitArcWork";
import { countThreadAcceptedGitCommits } from "./ThreadGitArcProposalList";
import { useThreadGitArcClaimChanges } from "./ThreadGitArcObservationContext";
import { getGitArcClaimReleaseAction } from "./ThreadGitArcPresentationContext";
import { FEEDBACK_TEXT_TONE_CLASS_NAME } from "../feedback-presentation";
import type { InlineMentionHighlightSources } from "../../../workbench/thread/inline-mention-highlights";
import { claimOverlapTone as overlapTone } from "./claim-overlap-tone";
import ThreadQuestionnairePanel, { type ThreadWaitingQuestionnaire } from "./ThreadQuestionnairePanel";

const questionToneClassName = "text-amber-600 dark:text-amber-300";

function count(value: number) {
  return <span>{value}</span>;
}

/** First match wins; each target's key changes when its work does, so new work reopens a panel the user closed. */
export function getThreadStatusAttention({
  backgroundQuestionnaireKeys = [], dirtyClaimedPaths, feedbackCount, keptQuestionnaireKeys = [],
  pendingProposalIds, requiredTodoCount, waitingForProposalAcceptance,
}: {
  /** Questionnaires the working agent does not wait on yet; they open beside its turn unless the turn is blocked on proposals. */
  backgroundQuestionnaireKeys?: readonly string[];
  /** Cancelled questionnaires kept for the user's draft; nothing waits on them, so they open last. */
  keptQuestionnaireKeys?: readonly string[];
  /** Null while dirtiness is unknown or the claims are clean. */
  dirtyClaimedPaths: readonly string[] | null;
  feedbackCount: number;
  pendingProposalIds: readonly string[];
  requiredTodoCount: number;
  /** The live turn is blocked on this thread's proposals, so the panel opens before the turn ends. */
  waitingForProposalAcceptance: boolean;
}): ThreadStatusAttention | null {
  const questions = (keys: readonly string[]) => ({ key: `questions:${keys.join("\0")}`, panel: "questions" });
  // Background questionnaires only exist while a turn runs, so they sit among what opens beside one.
  if (backgroundQuestionnaireKeys.length && !(pendingProposalIds.length && waitingForProposalAcceptance)) {
    return { ...questions(backgroundQuestionnaireKeys), whileBusy: true };
  }
  if (pendingProposalIds.length) return {
    key: `proposals:${pendingProposalIds.join("\0")}`,
    panel: "arc",
    ...(waitingForProposalAcceptance ? { whileBusy: true } : {}),
  };
  if (requiredTodoCount || feedbackCount) return { key: `todos:${requiredTodoCount}:${feedbackCount}`, panel: "todos" };
  if (dirtyClaimedPaths?.length) return { key: `claims:${dirtyClaimedPaths.join("\0")}`, panel: "arc" };
  if (keptQuestionnaireKeys.length) return questions(keptQuestionnaireKeys);
  return null;
}

export default function ThreadStatusArea({
  gitArc,
  gitCommitHistory,
  liveVerb,
  network = null,
  events = null,
  questionnaires = null,
  skills,
  threadId,
  threadLifecycle,
  todos,
  vis,
  waitingForProposalAcceptance = false,
}: {
  /** Remote targets the user let this thread reach; absent for drafts. */
  network?: { history: readonly NetworkHistoryEntry[]; onRevoke(entry: NetworkHistoryEntry): Promise<void> } | null;
  /** MCP event subscriptions the thread holds; absent for drafts. */
  events?: {
    subscriptions: readonly WorkbenchThreadEventSubscription[];
    onRemove(subscription: WorkbenchThreadEventSubscription): Promise<void>;
  } | null;
  gitArc: Omit<ThreadGitArcWorkProps, "threadId"> | null;
  gitCommitHistory?: WorkbenchThreadGitCommitHistory;
  liveVerb: string | null;
  /** Questionnaires waiting on the user, answered from the row's questions panel; absent where none can wait. */
  questionnaires?: {
    highlightSources?: InlineMentionHighlightSources;
    items: readonly ThreadWaitingQuestionnaire[];
    /** Jumping to where a question was asked pins it into the composer, which follows the reader. */
    onPin?(key: string): void;
    spellCheck: boolean;
  } | null;
  /** Absent where a thread has no skills to manage, such as draft views. */
  skills: { onDeactivate: (path: string) => Promise<void>; skills: readonly WorkbenchThreadSkill[] } | null;
  threadId: string;
  threadLifecycle: WorkbenchThreadLifecycle | null;
  /** Absent where a thread has no goal or todos to manage; the panel also lists the feedback the thread addresses. */
  todos: { count: number; feedbackCount: number; goalSet: boolean; renderPanel(): ReactNode } | null;
  vis: { onControl: (sessionId: string, controlId: string, value: string) => Promise<void>; onEnd: (sessionId: string) => void; sessions: readonly VisLiveSession[] } | null;
  /** The live turn is blocked on this thread's proposal acceptance, so the arc panel opens for it. */
  waitingForProposalAcceptance?: boolean;
}) {
  const { intersections, logicalProjectId, ownerProjectId } = useThread.claimIntersections(threadId, "plan");
  const overlapCount = intersections.hasScope ? intersections.activeEntries.length : 0;
  const plannedOverlapCount = intersections.hasScope ? intersections.plannedEntries.length : 0;
  const showPlanIntersectionStatus = !liveVerb && intersections.hasScope;
  const claim = gitArc?.claim ?? null;
  const proposals = claim?.proposals.filter(({ status }) => status === "proposed") ?? [];
  const accepted = countThreadAcceptedGitCommits(claim?.proposals ?? [], gitCommitHistory);
  const claimed = claim?.claimedPaths.length ?? 0;
  const stashed = claim?.stashedPaths?.length ?? 0;
  const feedbackCount = todos?.feedbackCount ?? 0;
  // Once the work is done, unhandled feedback is what holds settlement.
  const highlightFeedback = threadLifecycle?.kind === "completed" || threadLifecycle?.kind === "stopped";

  // A turn still running or waiting on the user's answer is busy; an unknown lifecycle is too, so loading never flashes a panel open.
  const busy = !threadLifecycle || isWorkbenchThreadStatusProviderOwned(threadLifecycle);
  const facts = useThread.summary(WorkbenchThreadIdSchema.safeParse(threadId).data ?? null)?.summary.facts;
  const requiredTodoCount = facts?.requiredTodoCount ?? 0;
  // Dirtiness costs a Git comparison, so it is only asked for when it could decide the target.
  const comparesClaims = !busy && !proposals.length && !requiredTodoCount && !feedbackCount
    && (claim?.phase ?? "active") === "active" && claimed > 0;
  const claimChanges = useThreadGitArcClaimChanges(comparesClaims)?.state;
  const claimsDirty = claimChanges?.status === "loaded"
    && getGitArcClaimReleaseAction(claimChanges.changeCount, claimChanges.hasUncommittedChanges) === "restore";
  const waitingQuestionnaires = questionnaires?.items ?? [];
  // An overlap blocks work; a question does not until the agent waits on it, so the overlap takes the row's text first.
  const showQuestionsStatus = !liveVerb && waitingQuestionnaires.length > 0 && !(showPlanIntersectionStatus && overlapCount);
  const questionnaireKeys = (wanted: ThreadWaitingQuestionnaire["state"]) => waitingQuestionnaires
    .filter(({ state }) => state === wanted).map(({ key }) => key);
  const attention = getThreadStatusAttention({
    dirtyClaimedPaths: claimsDirty ? claim?.claimedPaths ?? null : null,
    feedbackCount,
    pendingProposalIds: proposals.map(({ proposalId }) => proposalId),
    backgroundQuestionnaireKeys: questionnaireKeys("background"),
    keptQuestionnaireKeys: questionnaireKeys("kept"),
    requiredTodoCount,
    waitingForProposalAcceptance,
  });

  const arcSegments: ThreadStatusPanel["segments"][number][] = [
    ...(overlapCount || plannedOverlapCount ? [{
      key: "overlap",
      ...(overlapCount ? { className: `${threadStatusSegmentClassName} ${overlapTone.text}` } : {}),
      content: <><GitArcUnclaimIcon size={14} />{count(overlapCount || plannedOverlapCount)}</>,
    }] : []),
    ...(proposals.length ? [{ key: "proposals", content: <><GitArcProposalIcon size={14} />{count(proposals.length)}</> }] : []),
    ...(claimed ? [{ key: "claims", content: <><GitArcClaimIcon size={14} />{count(claimed)}</> }] : []),
    ...(stashed ? [{ key: "stash", content: <><GitArcIcon action="stash" size={14} />{count(stashed)}</> }] : []),
  ];
  if (!arcSegments.length && accepted) {
    arcSegments.push({ key: "accepted", content: <><CheckCheckIcon size={14} />{count(accepted)}</> });
  }
  const showIntersections = intersections.hasScope && Boolean(overlapCount || plannedOverlapCount);
  const arcLabel = [
    overlapCount ? `${overlapCount} overlapping active threads` : plannedOverlapCount ? `${plannedOverlapCount} overlapping planned threads` : null,
    proposals.length ? `${proposals.length} proposals` : null,
    claimed ? `${claimed} claimed files` : null,
    stashed ? `${stashed} stashed files` : null,
    accepted && !proposals.length ? `${accepted} accepted commits` : null,
  ].filter(Boolean).join(", ") || "Git arc work";

  const [visTheatre, setVisTheatre] = useState(false);
  const visUpdatedAt = vis ? getVisSessionsUpdatedAt(vis.sessions) : 0;
  const visRendering = vis?.sessions.some(({ rendering }) => rendering) ?? false;

  const subscriptions = events?.subscriptions ?? [];
  const eventHold = WorkbenchThreadEventHold.of(threadLifecycle);
  const listeningSummary = WorkbenchThreadEventHold.summary(subscriptions, eventHold);

  const activeNetworkCount = network?.history.filter(entry => entry.revokedAt === null).length ?? 0;
  const activeNetwork = activeNetworkCount ? network : null;
  const questionsPanel: ThreadStatusPanel[] = questionnaires && waitingQuestionnaires.length ? [{
    id: "questions",
    label: `${waitingQuestionnaires.length} ${waitingQuestionnaires.length === 1 ? "question" : "questions"} waiting for you`,
    pressedClassName: "!border-amber-500/45 !bg-amber-500/10",
    render: () => (
      <ThreadQuestionnairePanel
        highlightSources={questionnaires.highlightSources}
        items={waitingQuestionnaires}
        onPin={questionnaires.onPin}
        spellCheck={questionnaires.spellCheck}
      />
    ),
    segments: [{
      key: "questions",
      className: `${threadStatusSegmentClassName} ${questionToneClassName}`,
      content: <><MessageCircleQuestionMarkIcon size={14} />{count(waitingQuestionnaires.length)}</>,
    }],
  }] : [];
  const panels: ThreadStatusPanel[] = [
    ...questionsPanel,
    ...(skills?.skills.length ? [{
      id: "skills",
      label: `${skills.skills.length} active skills`,
      narrowOnly: true,
      pressedClassName: skillPillToneClassName,
      render: () => <ThreadSkillPills layout="panel" onDeactivate={skills.onDeactivate} skills={skills.skills} />,
      segments: [{ key: "skills", content: <><SlashIcon size={14} />{count(skills.skills.length)}</> }],
    }] : []),
    ...(vis?.sessions.length ? [{
      id: "vis",
      label: "Live vis",
      wide: visTheatre,
      render: () => <ThreadVisSessionCard {...vis} onTheatreChange={setVisTheatre} theatre={visTheatre} threadId={threadId} />,
      segments: [{
        key: "vis",
        content: <>
          {visRendering ? <LoaderIcon size={14} /> : <WallpaperIcon size={14} />}
          {visUpdatedAt ? <WorkbenchRelativeTime format="short" timestampMs={visUpdatedAt} tooltip={false} /> : null}
        </>,
      }],
    }] : []),
    {
      id: "arc",
      label: arcLabel,
      render: () => (
        <div className="[&>*+*]:(border-t border-fg-alpha/16)">
          {showIntersections ? (
            <ThreadGitArcIntersectionCard
              chrome="flush"
              intersections={intersections}
              logicalProjectId={logicalProjectId}
              ownerProjectId={ownerProjectId}
            />
          ) : null}
          {gitArc ? <ThreadGitArcWork {...gitArc} history={gitCommitHistory} threadId={threadId} /> : null}
        </div>
      ),
      segments: arcSegments,
    },
    ...(activeNetwork ? [{
      id: "network",
      label: `Network access to ${activeNetworkCount} remote targets`,
      render: () => <ThreadNetworkPanel history={activeNetwork.history} onRevoke={activeNetwork.onRevoke} />,
      segments: [{ key: "network", content: <><NetworkIcon size={14} />{count(activeNetworkCount)}</> }],
    }] : []),
    ...(subscriptions.length ? [{
      id: "events",
      label: `${subscriptions.length} event subscriptions${eventHold ? `, ${WorkbenchThreadEventHold.label(eventHold).toLowerCase()}` : ""}`,
      render: () => <ThreadEventSubscriptionPanel hold={eventHold} onRemove={events!.onRemove} subscriptions={subscriptions} />,
      segments: [{ key: "events", content: <><CalendarClockIcon size={14} />{count(subscriptions.length)}</> }],
    }] : []),
    ...(todos ? [{
      id: "todos",
      label: "Goal, todos and addressed feedback",
      render: () => (
        <div className="[&>*+*]:(border-t border-fg-alpha/16)">{todos.renderPanel()}</div>
      ),
      segments: [
        { key: "goal", className: "", content: todos.goalSet ? <FlagFilledIcon size={14} /> : <FlagIcon size={14} /> },
        {
          key: "todos",
          className: todos.count || feedbackCount ? threadStatusSegmentClassName : "",
          content: <><ClipboardListIcon size={14} />{todos.count ? count(todos.count) : null}</>,
        },
        ...(feedbackCount ? [{
          key: "feedback",
          className: highlightFeedback
            ? `${threadStatusSegmentClassName} ${FEEDBACK_TEXT_TONE_CLASS_NAME}`
            : threadStatusSegmentClassName,
          content: <><MegaphoneIcon size={14} />{count(feedbackCount)}</>,
        }] : []),
      ],
    }] : []),
  ];

  return (
    <ThreadStatusRow
      attention={attention}
      busy={busy}
      inline={skills?.skills.length ? <ThreadSkillPills onDeactivate={skills.onDeactivate} skills={skills.skills} /> : null}
      leading={showQuestionsStatus ? {
        content: (
          <span className={`flex min-w-0 items-center gap-2 ${questionToneClassName}`} data-thread-questions-status="true">
            <MessageCircleQuestionMarkIcon className="shrink-0" size={16} />
            <span className="truncate">
              {waitingQuestionnaires.length === 1 ? "1 question is waiting for you" : `${waitingQuestionnaires.length} questions are waiting for you`}
            </span>
          </span>
        ),
        panel: "questions",
      } : showPlanIntersectionStatus ? {
        content: (
          <span
            className={`flex min-w-0 items-center gap-2 ${overlapCount ? overlapTone.text : ""}`}
            data-thread-plan-intersection-status={overlapCount ? "active" : "clear"}
            {...tooltip((
              <ThreadGitArcIntersectionCard
                chrome="flush"
                intersections={intersections}
                logicalProjectId={logicalProjectId}
                ownerProjectId={ownerProjectId}
              />
            ), {
              interactive: true,
              placement: "top",
              surfaceClassName: `
                !px-0 !py-0 !backdrop-blur-none
                ${overlapCount ? overlapTone.tooltipSurface : "!bg-[var(--app-bg-solid)]"}
              `,
            })}
          >
            <GitArcUnclaimIcon className="shrink-0" size={16} />
            <span className="truncate">
              {overlapCount
                ? `Planned changes overlap ${overlapCount} active ${overlapCount === 1 ? "thread" : "threads"}`
                : "No planned claims intersect active threads"}            </span>
          </span>
        ),
        panel: "arc",
      } : !liveVerb && listeningSummary ? {
        content: (
          <span className="flex min-w-0 items-center gap-2" data-thread-listening-status="true" {...tooltip(
            <ThreadEventSubscriptionPanel hold={eventHold} subscriptions={subscriptions} />,
            { interactive: true, placement: "top", surfaceClassName: "!px-0 !py-0 !backdrop-blur-none !bg-[var(--app-bg-solid)]" },
          )}>
            <CalendarClockIcon className="shrink-0" size={16} />
            <span className="truncate">{listeningSummary}</span>
          </span>
        ),
        panel: "events",
      } : null}
      liveVerb={liveVerb}
      panels={panels}
    />
  );
}
