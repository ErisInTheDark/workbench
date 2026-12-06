/*
 * Exports:
 * - default ThreadViewStatus: the shown thread's status row (live verb, waiting questionnaires not pinned into the composer, git arc work, vis, skills, network access, todos and feedback, with
 *   its Git arc panel opened while the live turn waits for proposal acceptance) and its error card.
 */
"use client";

import { useContext, useMemo } from "react";

import type { WorkbenchSkillSummary } from "workbench-shared/types";
import { ThreadReferenceSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchThreadRouteTarget } from "workbench-shared/workbench/thread/thread-state";
import type { WorkspaceFileLinkRoot } from "../../../workbench/markdown/markdown-links";
import useWorkspaceObservation from "../../../workbench/app/use-workspace-observation";
import type { InlineMentionHighlightSources } from "../../../workbench/thread/inline-mention-highlights";
import { useProject } from "../use-projects";
import { useThread } from "../use-thread";
import { useTranscript } from "../use-transcript";
import WorkbenchWorkspaceContext, { useWorkbenchDaemonClient } from "../WorkbenchWorkspaceContext";
import type ThreadCheckpointCommitActions from "./ThreadCheckpointCommitActions";
import ThreadAddressedFeedback from "./ThreadAddressedFeedback";
import ThreadErrorCard from "./ThreadErrorCard";
import ThreadStatusArea from "./ThreadStatusArea";
import ThreadTodoPanel from "./ThreadTodoPanel";
import { getThreadGitArcWork } from "./thread-git-arc-presentation";
import { getLiveThreadVerb, isLiveThreadWaitingForProposalAcceptance } from "./thread-live-activity";
import type { ThreadTodoControls } from "./thread-todo-controls";
import type { ThreadReferenceSelection } from "./use-thread-reference-selection";
import { readActiveTranscript } from "./ThreadViewTranscript";
import { useThreadWaitingQuestionnaires } from "./ThreadWaitingQuestionnairesContext";

export default function ThreadViewStatus ({
  checkpointCommitActions,
  highlightSources,
  isMessageBoardOpen,
  projectId,
  projectRootPath,
  referenceSelection,
  skills,
  spellCheck,
  target,
  threadId,
  todoControls,
  workspaceRoots,
}: {
  /** Owned by the view, so pending commit state outlives the composer remount on a tab switch. */
  checkpointCommitActions: ThreadCheckpointCommitActions;
  /** The composer's mention sources and spell check, shared by the status row's questionnaire answers. */
  highlightSources: InlineMentionHighlightSources;
  isMessageBoardOpen: boolean;
  projectId: string;
  projectRootPath: string;
  referenceSelection: ThreadReferenceSelection;
  skills: WorkbenchSkillSummary[];
  spellCheck: boolean;
  /** The shown thread: the root, or the selected subagent. */
  target: WorkbenchThreadRouteTarget;
  /** The shown thread's id, known before its head loads. */
  threadId: string;
  todoControls: ThreadTodoControls;
  workspaceRoots: readonly WorkspaceFileLinkRoot[];
}) {
  const daemon = useWorkbenchDaemonClient();
  const workspace = useContext(WorkbenchWorkspaceContext);
  const active = useThread(projectId, target, "view");
  const activeThread = active.head;
  const waitingQuestionnaires = useThreadWaitingQuestionnaires();
  const turns = useTranscript.turns(active.store);
  const { pending: pendingUserInputRequest } = useThread.questionnaire(active.store);
  const visQuery = useMemo(() => ({ kind: "threadVis" as const, threadId: ThreadReferenceSchema.parse(threadId) }), [threadId]);
  const vis = useWorkspaceObservation(workspace, visQuery).value?.data ?? null;
  const visActions = useMemo(() => ({
    onEnd: (sessionId: string) => { void daemon?.threads.vis.end({ threadId, sessionId }).catch((error: unknown) => console.error("Ending the vis session failed.", error)); },
    // The card reports a change that was not saved, so a failure reaches the user there.
    onControl: async (sessionId: string, controlId: string, value: string) => {
      if (!daemon) throw new Error("Workbench is not connected.");
      await daemon.threads.vis.control({ threadId, sessionId, controlId, value });
    },
  }), [threadId, daemon]);

  const usesSqlTranscript = Boolean(activeThread && !activeThread.isDraft);
  const isDraftThreadView = Boolean(activeThread?.isDraft);
  const { source: transcriptSource, projection } = readActiveTranscript(activeThread, turns.transcript);
  const loadedTurns = activeThread?.isDraft || projection ? turns.turns : null;
  const activityTurn = loadedTurns?.at(-1) ?? null;
  // The thread's lifecycle decides liveness; a provider's turn status never does.
  const liveTurn = activityTurn && activityTurn.id === turns.liveTurnId ? activityTurn : null;
  const skillMcpMatchers = useProject.contextual()?.matcherContext.skillMcpMatchers ?? null;
  const commandContext = useMemo(() => ({
    cwd: activeThread?.cwd || projectRootPath || ".",
    knownSkills: skills, projectRootPath, skillMcpMatchers, workspaceRoots,
  }), [activeThread?.cwd, projectRootPath, skillMcpMatchers, skills, workspaceRoots]);
  const liveVerb = useMemo(() => getLiveThreadVerb({
    context: commandContext, pendingUserInputRequest, turn: liveTurn,
  }), [commandContext, pendingUserInputRequest, liveTurn]);
  const waitingForProposalAcceptance = useMemo(() => isLiveThreadWaitingForProposalAcceptance({
    context: commandContext, turn: liveTurn,
  }), [commandContext, liveTurn]);

  const entry = active.entry;
  const gitCommitHistory = entry?.gitCommitHistory;
  const gitArcWork = getThreadGitArcWork({ gitArc: entry?.gitArc ?? null, proposalObservations: active.gitArcProposals });
  const sourceFailed = transcriptSource?.status === "failed" || transcriptSource?.status === "absent"
    || transcriptSource?.status === "unavailable";
  // Thread chrome under the transcript waits for it, so opening goes skeleton -> whole view in one step.
  const transcriptCanRender = !usesSqlTranscript || projection !== null || sourceFailed;
  if (!activeThread || !transcriptCanRender) return null;
  const headTodos = active.head?.todos;
  const headFeedback = active.head?.addressedFeedback;
  return <>
    {!isMessageBoardOpen && (liveVerb || !isDraftThreadView) ? (
      <ThreadStatusArea
        // Observed heads learn the working directory with the transcript; the arc panel's Git requests need it.
        gitArc={!isDraftThreadView && activeThread.cwd && (gitArcWork || gitCommitHistory?.count) ? {
          claim: gitArcWork,
          commitActions: checkpointCommitActions,
          cwd: activeThread.cwd,
          running: liveTurn !== null,
        } : null}
        gitCommitHistory={gitCommitHistory}
        key={activeThread.id}
        liveVerb={liveVerb}
        questionnaires={entry && !isDraftThreadView ? {
          highlightSources, items: waitingQuestionnaires.panel, onPin: waitingQuestionnaires.pin, spellCheck,
        } : null}
        skills={entry && !isDraftThreadView ? { onDeactivate: active.actions.deactivateSkill, skills: active.head?.skills ?? [] } : null}
        threadId={activeThread.id}
        threadLifecycle={entry?.lifecycle ?? null}
        waitingForProposalAcceptance={waitingForProposalAcceptance}
        network={entry && !isDraftThreadView && active.head?.networkHistory?.length ? {
          history: active.head.networkHistory,
          onRevoke: async target => {
            if (!workspace) throw new Error("Workbench is not connected.");
            await workspace.revokeNetworkTarget({ threadId, entryId: target.id, target: target.target });
          },
        } : null}
        events={entry && !isDraftThreadView && active.head?.eventSubscriptions?.length ? {
          subscriptions: active.head.eventSubscriptions,
          onRemove: async subscription => {
            if (!daemon) throw new Error("Workbench is not connected.");
            await daemon.mcpServers.update({ action: "removeSubscription", subscription: subscription.id });
          },
        } : null}
        vis={!isDraftThreadView && vis?.sessions.length ? { sessions: vis.sessions, ...visActions } : null}
        todos={entry && !isDraftThreadView ? {
          goalSet: Boolean(active.head?.goal),
          count: headTodos?.length ?? 0,
          feedbackCount: headFeedback?.length ?? 0,
          renderPanel: () => (
            <>
              <ThreadTodoPanel
                controls={todoControls}
                goal={active.head?.goal ?? null}
                onAddTodo={active.actions.addTodo}
                onClearGoal={active.actions.clearGoal}
                onSetGoal={active.actions.setGoal}
              />
              <ThreadAddressedFeedback
                feedback={headFeedback ?? []}
                onDetach={active.actions.detachAddressedFeedback}
                selection={referenceSelection}
              />
            </>
          ),
        } : null}
      />
    ) : null}
    {!isDraftThreadView ? <ThreadErrorCard lifecycle={entry?.lifecycle}
      onCancelAutoResume={() => { void daemon?.threads.stop({ threadId, intent: "stop" }); }} /> : null}
  </>;
}
