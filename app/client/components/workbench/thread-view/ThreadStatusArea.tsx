/*
 * Exports:
 * - getThreadStatusAttention: the panel a thread opens by itself: pending proposals (kept open while its turn waits on acceptance), then required todos or addressed feedback, then dirty claims.
 * - default ThreadStatusArea: compose a thread's status row from its live verb, skills, live vis (and its theatre width),
 *   Git arc work (claim intersections, proposals, claims, stash, accepted commits), network access, standing grants, event
 *   subscriptions (and whether they are paused) and goal/todos with addressed feedback.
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
  CalendarClockIcon, CheckCheckIcon, ClipboardListIcon, FlagFilledIcon, FlagIcon, GitArcIcon, GitArcProposalIcon, KeyRoundIcon, MegaphoneIcon,
  NetworkIcon, SlashIcon, WallpaperIcon,
} from "../workbench-icons";
import type { ThreadGrant } from "workbench-shared/workbench/thread/thread-grants";
import ThreadGrantsPanel from "./ThreadGrantsPanel";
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
import { claimOverlapTone as overlapTone } from "./claim-overlap-tone";

function count(value: number) {
  return <span>{value}</span>;
}

/** First match wins; each target's key changes when its work does, so new work reopens a panel the user closed. */
export function getThreadStatusAttention({
  dirtyClaimedPaths, feedbackCount, pendingProposalIds, requiredTodoCount, waitingForProposalAcceptance,
}: {
  /** Null while dirtiness is unknown or the claims are clean. */
  dirtyClaimedPaths: readonly string[] | null;
  feedbackCount: number;
  pendingProposalIds: readonly string[];
  requiredTodoCount: number;
  /** The live turn is blocked on this thread's proposals, so the panel opens before the turn ends. */
  waitingForProposalAcceptance: boolean;
}): ThreadStatusAttention | null {
  if (pendingProposalIds.length) return {
    key: `proposals:${pendingProposalIds.join("\0")}`,
    panel: "arc",
    ...(waitingForProposalAcceptance ? { whileBusy: true } : {}),
  };
  if (requiredTodoCount || feedbackCount) return { key: `todos:${requiredTodoCount}:${feedbackCount}`, panel: "todos" };
  if (dirtyClaimedPaths?.length) return { key: `claims:${dirtyClaimedPaths.join("\0")}`, panel: "arc" };
  return null;
}

export default function ThreadStatusArea({
  gitArc,
  gitCommitHistory,
  liveVerb,
  network = null,
  grants = null,
  events = null,
  skills,
  threadId,
  threadLifecycle,
  todos,
  vis,
  waitingForProposalAcceptance = false,
}: {
  /** Remote targets the user let this thread reach; absent for drafts. */
  network?: { history: readonly NetworkHistoryEntry[]; onRevoke(entry: NetworkHistoryEntry): Promise<void> } | null;
  /** Standing permissions the thread holds from the user's Always answers; absent for drafts. */
  grants?: { grants: readonly ThreadGrant[]; onRevoke(grant: ThreadGrant): Promise<void> } | null;
  /** MCP event subscriptions the thread holds; absent for drafts. */
  events?: {
    subscriptions: readonly WorkbenchThreadEventSubscription[];
    onRemove(subscription: WorkbenchThreadEventSubscription): Promise<void>;
    onPause(subscription: WorkbenchThreadEventSubscription, paused: boolean): Promise<void>;
  } | null;
  gitArc: Omit<ThreadGitArcWorkProps, "threadId"> | null;
  gitCommitHistory?: WorkbenchThreadGitCommitHistory;
  liveVerb: string | null;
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
  const attention = getThreadStatusAttention({
    dirtyClaimedPaths: claimsDirty ? claim?.claimedPaths ?? null : null,
    feedbackCount,
    pendingProposalIds: proposals.map(({ proposalId }) => proposalId),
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
  const pausedCount = subscriptions.filter(subscription => subscription.paused).length;

  const activeNetworkCount = network?.history.filter(entry => entry.revokedAt === null).length ?? 0;
  const activeNetwork = activeNetworkCount ? network : null;
  const activeGrantCount = grants?.grants.filter(grant => grant.revokedAt === null).length ?? 0;
  const activeGrants = activeGrantCount ? grants : null;
  const panels: ThreadStatusPanel[] = [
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
    ...(activeGrants ? [{
      id: "grants",
      label: `${activeGrantCount} standing ${activeGrantCount === 1 ? "grant" : "grants"}`,
      render: () => <ThreadGrantsPanel grants={activeGrants.grants} onRevoke={activeGrants.onRevoke} />,
      segments: [{ key: "grants", content: <><KeyRoundIcon size={14} />{count(activeGrantCount)}</> }],
    }] : []),
    ...(subscriptions.length ? [{
      id: "events",
      label: [
        `${subscriptions.length} event subscriptions`,
        ...pausedCount ? [`${pausedCount} paused`] : [],
        ...eventHold ? [WorkbenchThreadEventHold.label(eventHold).toLowerCase()] : [],
      ].join(", "),
      render: () => <ThreadEventSubscriptionPanel hold={eventHold} onPause={events!.onPause} onRemove={events!.onRemove} subscriptions={subscriptions} />,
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
      leading={showPlanIntersectionStatus ? {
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
