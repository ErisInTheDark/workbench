/*
 * Exports:
 * - getThreadStatusAttention: the panel a thread opens by itself: pending proposals (kept open while its turn waits on acceptance), then required todos or addressed feedback, then dirty claims.
 * - default ThreadStatusArea: compose a thread's status row from its live verb (with the agent's current step), its own step
 *   checklist (each step jumping to its last change), skills,
 *   Git arc work (claim intersections, proposals, claims, stash, accepted commits), network access, standing grants, event
 *   subscriptions (and whether they are paused) and goal/todos with addressed feedback.
 */
"use client";

import { useState, type ReactNode } from "react";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchThreadSkill } from "workbench-shared/workbench/thread/thread-skill-state";
import {
  isWorkbenchThreadStatusProviderOwned,
  type WorkbenchThreadGitCommitHistory,
  type WorkbenchThreadLifecycle,
} from "workbench-shared/workbench/thread/thread-state";
import { tooltip } from "../../ui/tooltip-attributes";
import ThreadNetworkPanel from "./ThreadNetworkPill";
import type { NetworkHistoryEntry } from "workbench-shared/workbench/network/network-access";
import type { WorkbenchThreadEventSubscription } from "workbench-shared/workbench/thread/thread-event-subscription";
import { WorkbenchThreadEventHold } from "workbench-shared/workbench/thread/thread-event-hold";
import type { WorkbenchThreadAddressedFeedback } from "workbench-shared/workbench/thread/thread-addressed-feedback";
import type { WorkbenchThreadTodo } from "workbench-shared/workbench/thread/thread-todo";
import { summariseAgentSteps, type AgentStep, type AgentStepsState } from "workbench-shared/workbench/thread/agent-steps";
import { AgentStepList } from "./ThreadAgentStepsItem";
import useThreadJump from "./jump/use-thread-jump";
import ClaimedPathsPanel from "../ClaimedPathsPanel";
import { ThreadTooltipProposals, ThreadTooltipSection } from "../WorkbenchThreadTooltipContent";
import ComposerReferencePills from "./ComposerReferencePills";
import ThreadCheckpointCommitActions from "./ThreadCheckpointCommitActions";
import { ThreadTodoRow } from "./ThreadTodoPanel";
import type { ThreadTodoControls } from "./thread-todo-controls";
import { useThread } from "../use-thread";
import ThreadEventSubscriptionPanel from "./ThreadEventSubscriptionPanel";
import {
  CalendarClockIcon, CheckCheckIcon, ClipboardListIcon, FlagFilledIcon, FlagIcon, GitArcIcon, GitArcProposalIcon, KeyRoundIcon, MegaphoneIcon,
  ListOrderedIcon, NetworkIcon, SlashIcon,
} from "../workbench-icons";
import type { ThreadGrant } from "workbench-shared/workbench/thread/thread-grants";
import ThreadGrantsPanel from "./ThreadGrantsPanel";
import { GitArcClaimIcon, GitArcUnclaimIcon } from "./GitArcIcon";
import ThreadGitArcIntersectionCard from "./ThreadGitArcIntersectionCard";
import ThreadSkillPills, { skillPillToneClassName } from "./ThreadSkillPills";
import ThreadStatusRow, {
  threadStatusSegmentClassName, type ThreadStatusAttention, type ThreadStatusPanel, type ThreadStatusSegment,
} from "./ThreadStatusRow";
import ThreadGitArcWork, { type ThreadGitArcWorkProps } from "./ThreadGitArcWork";
import { countThreadAcceptedGitCommits } from "./ThreadGitArcProposalList";
import { useThreadGitArcClaimChanges } from "./ThreadGitArcObservationContext";
import { getGitArcClaimReleaseAction } from "./ThreadGitArcPresentationContext";
import { FEEDBACK_TEXT_TONE_CLASS_NAME } from "../feedback-presentation";
import { claimOverlapTone as overlapTone } from "./claim-overlap-tone";

/** "1 proposal", "3 proposals". */
function counted(value: number, noun: string) {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

function count(value: number) {
  return <span>{value}</span>;
}

/** A panel shown edge to edge as its own tooltip. */
const FLUSH_SURFACE = "!px-0 !py-0 !backdrop-blur-none !bg-[var(--app-bg-solid)]";

/** Each todo in full: live rows as a todo card opens onto, or without controls its whole text as a removal card shows it. */
function TodosList({ controls, todos }: { controls: ThreadTodoControls | null; todos: readonly WorkbenchThreadTodo[] }) {
  const [error, setError] = useState("");
  if (controls) {
    return <>
      <ul aria-label="Todos" className="-mx-1 m-0 list-none p-0">
        {todos.map(todo => <ThreadTodoRow controls={controls} key={todo.id} onError={setError} todo={todo} />)}
      </ul>
      {error ? <p className="m-0 px-2 text-[length:calc(0.74rem*var(--transcript-scale))] text-danger" role="alert">{error}</p> : null}
    </>;
  }
  return <div className="flex min-w-0 flex-col gap-1.5">
    {todos.map(todo => <p className="m-0 whitespace-pre-wrap break-words text-[length:calc(0.86rem*var(--transcript-scale))] text-text" key={todo.id}>
      <span className="font-semibold tabular-nums">#{todo.id}</span>{todo.required ? <span className="text-fg/muted"> required</span> : null} {todo.text}
    </p>)}
  </div>;
}

/** The goal, then the todos, then addressed feedback as messages show it. */
function TodosHover({ controls, feedback, goal, todos }: {
  controls: ThreadTodoControls | null;
  feedback: readonly WorkbenchThreadAddressedFeedback[]; goal: string | null; todos: readonly WorkbenchThreadTodo[];
}) {
  return (
    <div className="flex max-h-full min-w-0 max-w-[min(28rem,calc(100vw-2rem))] flex-col gap-2">
      {goal ? (
        <div className="flex min-w-0 items-start gap-1.5 text-[length:calc(0.86rem*var(--transcript-scale))] text-text">
          <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center text-fg/muted"><FlagFilledIcon size={16} /></span>
          <span className="line-clamp-4 min-w-0 whitespace-pre-wrap pt-0.5">{goal}</span>
        </div>
      ) : null}
      {todos.length ? <ThreadTooltipSection aria-label="Todos" className={goal ? "" : "!border-t-0 !pt-0"}>
        <TodosList controls={controls} todos={todos} />
      </ThreadTooltipSection> : null}
      {feedback.length ? <ThreadTooltipSection aria-label="Addressed feedback" className={goal || todos.length ? "" : "!border-t-0 !pt-0"}>
        <ComposerReferencePills references={feedback} />
      </ThreadTooltipSection> : null}
    </div>
  );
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
  focus = null,
  skills,
  steps = null,
  threadId,
  threadLifecycle,
  todos,
  waitingForProposalAcceptance = false,
}: {
  /**
   * The live turn's own step checklist as the agent last updated it (Antigravity's `update_steps`), with the transcript item
   * that last changed each step so the checklist can jump there; absent when it keeps none.
   */
  steps?: AgentStepsState | null;
  /** The live turn's latest one-line focus the agent reported (Antigravity's `update_focus`); absent when it reports none. */
  focus?: string | null;
  /** Remote targets the user let this thread reach; absent for drafts. */
  network?: { history: readonly NetworkHistoryEntry[]; onRevoke: (entry: NetworkHistoryEntry) => Promise<void> } | null;
  /** Standing permissions the thread holds from the user's Always answers; absent for drafts. */
  grants?: { grants: readonly ThreadGrant[]; onRevoke: (grant: ThreadGrant) => Promise<void> } | null;
  /** MCP event subscriptions the thread holds; absent for drafts. */
  events?: {
    subscriptions: readonly WorkbenchThreadEventSubscription[];
    onRemove: (subscription: WorkbenchThreadEventSubscription) => Promise<void>;
    onPause: (subscription: WorkbenchThreadEventSubscription, paused: boolean) => Promise<void>;
  } | null;
  gitArc: Omit<ThreadGitArcWorkProps, "threadId"> | null;
  gitCommitHistory?: WorkbenchThreadGitCommitHistory;
  liveVerb: string | null;
  /** Absent where a thread has no skills to manage, such as draft views. */
  skills: { onDeactivate: (path: string) => Promise<void>; skills: readonly WorkbenchThreadSkill[] } | null;
  threadId: string;
  threadLifecycle: WorkbenchThreadLifecycle | null;
  /**
   * Absent where a thread has no goal or todos to manage; the panel also lists the feedback the thread addresses. Todos
   * and feedback are their titles, for the pill's hover.
   */
  todos: {
    goal: string | null; todos: readonly WorkbenchThreadTodo[]; feedback: readonly WorkbenchThreadAddressedFeedback[]; renderPanel(): ReactNode;
    /** Edits the todos in place from the pill's hover; absent shows them read-only. */
    controls?: ThreadTodoControls;
  } | null;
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
  const feedbackCount = todos?.feedback.length ?? 0;
  const todoCount = todos?.todos.length ?? 0;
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

  const arcSegments: ThreadStatusSegment[] = [
    ...(overlapCount || plannedOverlapCount ? [{
      key: "overlap",
      ...(overlapCount ? { className: `${threadStatusSegmentClassName} ${overlapTone.text}` } : {}),
      icon: <GitArcUnclaimIcon size={14} />,
      value: count(overlapCount || plannedOverlapCount),
      label: overlapCount ? counted(overlapCount, "overlapping active thread") : counted(plannedOverlapCount, "overlapping planned thread"),
    }] : []),
    ...(proposals.length ? [{ key: "proposals", icon: <GitArcProposalIcon size={14} />, value: count(proposals.length), label: counted(proposals.length, "proposal") }] : []),
    ...(claimed ? [{ key: "claims", icon: <GitArcClaimIcon size={14} />, value: count(claimed), label: counted(claimed, "claimed file") }] : []),
    ...(stashed ? [{ key: "stash", icon: <GitArcIcon action="stash" size={14} />, value: count(stashed), label: counted(stashed, "stashed file") }] : []),
  ];
  if (!arcSegments.length && accepted) {
    arcSegments.push({ key: "accepted", icon: <CheckCheckIcon size={14} />, value: count(accepted), label: counted(accepted, "accepted commit") });
  }
  const showIntersections = intersections.hasScope && Boolean(overlapCount || plannedOverlapCount);
  const [hoverCommitActions] = useState(() => new ThreadCheckpointCommitActions());
  // The sidebar's thread hover card already sums up a thread's arc: an active overlap notice, pending proposals, claimed paths.
  const arcHover = gitArc && (overlapCount || proposals.length || claimed) ? <div className="
    flex max-h-full min-w-0 max-w-[min(28rem,calc(100vw-2rem))] flex-col gap-2
    *:first:border-t-0 *:first:pt-0
  ">
    {overlapCount && ownerProjectId ? (
      <ThreadTooltipSection bleed>
        <ThreadGitArcIntersectionCard chrome="notice" intersections={intersections} logicalProjectId={logicalProjectId}
          mode="plan" ownerProjectId={ownerProjectId} presentation="compact" />
      </ThreadTooltipSection>
    ) : null}
    {proposals.length ? (
      <ThreadTooltipProposals acceptance={claim?.acceptance ?? null} commitActions={hoverCommitActions} cwd={gitArc.cwd}
        proposals={proposals} stackLayers={claim?.stackLayers ?? []} threadId={threadId} />
    ) : null}
    {claimed ? (
      <ThreadTooltipSection aria-label="Claimed files">
        <ClaimedPathsPanel paths={claim?.claimedPaths ?? []} projectId={ownerProjectId ?? undefined} />
      </ThreadTooltipSection>
    ) : null}
  </div> : null;

  const subscriptions = events?.subscriptions ?? [];
  const eventHold = WorkbenchThreadEventHold.of(threadLifecycle);
  const listeningSummary = WorkbenchThreadEventHold.summary(subscriptions, eventHold);
  const pausedCount = subscriptions.filter(subscription => subscription.paused).length;
  /** The listening notice and the subscriptions pill both hover with the panel itself, edge to edge. */
  const eventsHover = {
    content: <div className="text-transcript"><ThreadEventSubscriptionPanel hold={eventHold} subscriptions={subscriptions} /></div>,
    surfaceClassName: FLUSH_SURFACE,
  };

  const jump = useThreadJump();
  const stepSummary = steps?.steps.length ? summariseAgentSteps(steps.steps) : null;
  const pickStep = (step: AgentStep) => {
    const itemId = steps?.changedAt[step.title];
    return itemId ? () => jump({ itemId, toward: "up" }) : null;
  };
  const stepsList = steps && stepSummary ? <div className="min-w-0 max-w-[min(28rem,calc(100vw-2rem))] text-text">
    <AgentStepList live={liveVerb !== null} onPick={pickStep} steps={steps.steps} />
  </div> : null;
  // The agent's own focus line is fresher than its checklist, so it names what the agent is on when both exist.
  const currentStep = liveVerb ? focus ?? stepSummary?.current?.title : null;
  const shownVerb = currentStep ? `${liveVerb} · ${currentStep}` : liveVerb;

  const activeNetworkCount = network?.history.filter(entry => entry.revokedAt === null).length ?? 0;
  const activeNetwork = activeNetworkCount ? network : null;
  const activeGrantCount = grants?.grants.filter(grant => grant.revokedAt === null).length ?? 0;
  const activeGrants = activeGrantCount ? grants : null;
  const panels: ThreadStatusPanel[] = [
    ...(stepsList && stepSummary ? [{
      id: "steps",
      title: "Steps",
      render: () => <div className="px-3 py-2">{stepsList}</div>,
      segments: [{
        key: "steps", className: threadStatusSegmentClassName, icon: <ListOrderedIcon size={14} />,
        value: <span className="tabular-nums">{`${stepSummary.done}/${stepSummary.total}`}</span>,
        label: `${stepSummary.done} of ${stepSummary.total} steps done`,
      }],
      hover: { content: stepsList },
    }] : []),
    ...(skills?.skills.length ? [{
      id: "skills",
      title: "Skills",
      narrowOnly: true,
      pressedClassName: skillPillToneClassName,
      render: () => <ThreadSkillPills layout="panel" onDeactivate={skills.onDeactivate} skills={skills.skills} />,
      segments: [{ key: "skills", icon: <SlashIcon size={14} />, value: count(skills.skills.length), label: counted(skills.skills.length, "active skill") }],
      // The wide row's overflow pill already shows hidden skills this way.
      hover: { content: <ThreadSkillPills layout="list" onDeactivate={skills.onDeactivate} skills={skills.skills} /> },
    }] : []),
    {
      id: "arc",
      title: "Git arc",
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
      ...(arcHover ? { hover: { content: arcHover } } : {}),
    },
    ...(activeNetwork ? [{
      id: "network",
      title: "Network access",
      render: () => <ThreadNetworkPanel history={activeNetwork.history} onRevoke={activeNetwork.onRevoke} />,
      segments: [{ key: "network", icon: <NetworkIcon size={14} />, value: count(activeNetworkCount), label: counted(activeNetworkCount, "remote target") }],
    }] : []),
    ...(activeGrants ? [{
      id: "grants",
      title: "Standing grants",
      render: () => <ThreadGrantsPanel grants={activeGrants.grants} onRevoke={activeGrants.onRevoke} />,
      segments: [{ key: "grants", icon: <KeyRoundIcon size={14} />, value: count(activeGrantCount), label: counted(activeGrantCount, "standing grant") }],
    }] : []),
    ...(subscriptions.length ? [{
      id: "events",
      title: "Event subscriptions",
      render: () => <ThreadEventSubscriptionPanel hold={eventHold} onPause={events!.onPause} onRemove={events!.onRemove} subscriptions={subscriptions} />,
      segments: [{
        key: "events",
        icon: <CalendarClockIcon size={14} />,
        value: count(subscriptions.length),
        label: [
          counted(subscriptions.length, "event subscription"),
          ...pausedCount ? [`${pausedCount} paused`] : [],
          ...eventHold ? [WorkbenchThreadEventHold.label(eventHold).toLowerCase()] : [],
        ].join(", "),
      }],
      hover: eventsHover,
    }] : []),
    ...(todos ? [{
      id: "todos",
      title: "Goal, todos and feedback",
      render: () => (
        <div className="[&>*+*]:(border-t border-fg-alpha/16)">{todos.renderPanel()}</div>
      ),
      segments: [
        {
          key: "goal", className: "", icon: todos.goal ? <FlagFilledIcon size={14} /> : <FlagIcon size={14} />,
          label: todos.goal ? "Goal set" : "No goal",
        },
        {
          key: "todos",
          className: todoCount || feedbackCount ? threadStatusSegmentClassName : "",
          icon: <ClipboardListIcon size={14} />,
          value: todoCount ? count(todoCount) : null,
          label: todoCount ? counted(todoCount, "todo") : "No todos",
        },
        ...(feedbackCount ? [{
          key: "feedback",
          className: highlightFeedback
            ? `${threadStatusSegmentClassName} ${FEEDBACK_TEXT_TONE_CLASS_NAME}`
            : threadStatusSegmentClassName,
          icon: <MegaphoneIcon size={14} />,
          value: count(feedbackCount),
          label: `${feedbackCount} addressed feedback`,
        }] : []),
      ],
      ...(todos.goal || todoCount || feedbackCount ? { hover: { content: <TodosHover controls={todos.controls ?? null} goal={todos.goal} feedback={todos.feedback} todos={todos.todos} /> } } : {}),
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
            eventsHover.content, { interactive: true, placement: "top", surfaceClassName: eventsHover.surfaceClassName },
          )}>
            <CalendarClockIcon className="shrink-0" size={16} />
            <span className="truncate">{listeningSummary}</span>
          </span>
        ),
        panel: "events",
      } : null}
      liveVerb={shownVerb}
      panels={panels}
    />
  );
}
