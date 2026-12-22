/*
 * Exports:
 * - default ThreadSubagentActivityWindow: live tail of a child's current turn for wait previews, rendered through the same
 *   block pipeline and block view as the main transcript, inside the child's own transcript scope.
 */
"use client";

import { useContext, useId, useMemo } from "react";

import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import { isVisibleWorkbenchAgentMessageText } from "workbench-shared/workbench/thread/thread-turn-end-marker";
import type { RelatedThread } from "../../../../workbench/thread/ThreadStore";
import { useThread } from "../../use-thread";
import {
  TranscriptBodiesContext, TranscriptScopeContext, TranscriptTurnContext, useTranscript,
  type TranscriptScope, type TranscriptTurnScope,
} from "../../use-transcript";
import WorkbenchClientContext from "../../workbench-client-context";
import ContextualProjectProvider from "../../ContextualProjectProvider";
import { useProject } from "../../use-projects";
import { useThreadCodeDetails, useThreadShownRejections } from "../WorkbenchThreadDisplaySettingsContext";
import { useHiddenProofOfWorkFamilies } from "../use-proof-of-work-catalogue";
import { getRenderableBlockKey, type ThreadRenderableBlock } from "../thread-render-blocks";
import ThreadSkillExtensions, { useThreadSkillExtensionsOwner } from "../ThreadSkillExtensions";
import ThreadRenderableBlockView from "./ThreadRenderableBlockView";
import { ThreadContentLoadingSkeleton } from "./ThreadTurnLoadStates";
import type { SubagentActivityProps } from "./subagent-activity-slot";
import { buildTranscriptEntries, getMostRecentDeliveredIndex, useStableRenderableBlocks } from "./transcript-blocks";

/** Enough recent context to follow a working child; older turn content stays one tab-click away. */
const SUBAGENT_ACTIVITY_WINDOW_BLOCKS = 24;
const NO_BLOCKS: ThreadRenderableBlock[] = [];
const NO_BROWSE_RESULTS: TranscriptTurnScope["browseResultEntries"] = [];
const NO_SUBAGENTS: TranscriptScope["subagents"] = [];

function getFinalAgentMessageId (turn: Turn) {
  for (let index = turn.items.length - 1; index >= 0; index -= 1) {
    const item = turn.items[index];
    if (item.type === "agentMessage" && isVisibleWorkbenchAgentMessageText(item.text) && item.phase === "final_answer") return item.id;
  }
  return null;
}

/**
 * Holding "view" interest keeps the child's own owner refreshing it while it works; the parent's related documents are
 * only loaded once. Transcripts also render without a mounted client, where only the passed document can show.
 */
export default function ThreadSubagentActivityWindow (props: SubagentActivityProps) {
  return useContext(WorkbenchClientContext) && props.subagent
    ? <LiveThreadSubagentActivityWindow fallbackThread={props.fallbackThread} subagent={props.subagent} />
    : <ThreadSubagentActivityWindowBody thread={props.fallbackThread} />;
}

function LiveThreadSubagentActivityWindow ({ fallbackThread, subagent }: SubagentActivityProps & { subagent: NonNullable<SubagentActivityProps["subagent"]> }) {
  const project = useProject.contextual();
  const live = useThread(project?.id ?? "", {
    kind: "subagent", parentThreadId: subagent.parentThreadId, threadId: subagent.threadId,
  }, "view");
  const { turns } = useTranscript.turns(live.store);
  const thread = useMemo(() => live.head && turns.length ? { ...live.head, turns } : fallbackThread, [live.head, fallbackThread, turns]);
  return (
    <TranscriptBodiesContext.Provider value={live.store?.transcriptBodies ?? null}>
      <ThreadSubagentActivityWindowBody thread={thread} />
    </TranscriptBodiesContext.Provider>
  );
}

/** The child's paths resolve against its own working directory, and its calls and components draw through its own active skills. */
function ThreadSubagentActivityWindowBody ({ thread }: { thread: RelatedThread | undefined }) {
  const skillExtensions = useThreadSkillExtensionsOwner(thread ?? null);
  const styleScope = useId();
  return (
    <ContextualProjectProvider cwd={thread?.cwd} skillMcpMatchers={skillExtensions.state.matchers}>
      <ThreadSkillExtensions extensions={skillExtensions} scope={styleScope}>
        <div className="contents" data-thread-component-style={styleScope}>
          <ThreadSubagentActivityTail thread={thread} />
        </div>
      </ThreadSkillExtensions>
    </ContextualProjectProvider>
  );
}

function ThreadSubagentActivityTail ({ thread }: { thread: RelatedThread | undefined }) {
  const parent = useTranscript();
  const project = useProject.contextual();
  const currentTurn = thread?.turns?.at(-1) ?? null;
  // The window shows a child inside its parent's transcript, so the transcript around it is the parent's.
  const scope = useMemo<TranscriptScope>(() => ({
    agentName: thread?.agentNickname ?? null,
    parentThreadId: parent.threadId,
    relatedThreadsById: parent.relatedThreadsById,
    subagentIdentities: [],
    subagents: NO_SUBAGENTS,
    threadId: thread?.id ?? "",
  }), [parent.relatedThreadsById, parent.threadId, thread?.id, thread?.agentNickname]);
  const turnScope = useMemo<TranscriptTurnScope | null>(() => currentTurn ? {
    browseResultEntries: NO_BROWSE_RESULTS,
    completedAt: currentTurn.completedAt,
    id: currentTurn.id,
    presentationSource: null,
    startedAt: currentTurn.startedAt,
    status: currentTurn.status,
  } : null, [currentTurn]);
  const turnItems = currentTurn?.items;
  const turnLive = currentTurn?.status === "inProgress";
  const codeDetails = useThreadCodeDetails();
  const hiddenProofOfWorkFamilies = useHiddenProofOfWorkFamilies();
  const shownRejections = useThreadShownRejections();
  const recentBlocks = useMemo(() => turnItems
    ? buildTranscriptEntries(turnItems, {
      browseResultEntries: NO_BROWSE_RESULTS, codeDetails, hiddenProofOfWorkFamilies, hiddenReasoningStep: null,
      parentThreadId: scope.parentThreadId, project, shownRejections, turnLive,
    })
      .flatMap(entry => entry.kind === "block" ? [entry.block] : [])
      .slice(-SUBAGENT_ACTIVITY_WINDOW_BLOCKS)
    : NO_BLOCKS, [codeDetails, hiddenProofOfWorkFamilies, project, scope.parentThreadId, shownRejections, turnItems, turnLive]);
  const blocks = useStableRenderableBlocks(recentBlocks);
  if (!thread || !currentTurn || !turnScope) {
    return <ThreadContentLoadingSkeleton />;
  }
  if (!blocks.length) {
    return <p className="m-0 text-[0.92em] leading-[1.6] text-fg/muted">No subagent activity was captured yet.</p>;
  }

  const finalAgentMessageId = getFinalAgentMessageId(currentTurn);
  const mostRecentIndex = getMostRecentDeliveredIndex(blocks.map(block => ({ block, kind: "block" as const })));
  return (
    <TranscriptScopeContext.Provider value={scope}>
      <TranscriptTurnContext.Provider value={turnScope}>
        <div className="flex flex-col gap-1">
          {blocks.map((block, index) => (
            <ThreadRenderableBlockView
              animateEntries={false}
              block={block}
              finalAgentMessageId={finalAgentMessageId}
              isMostRecentBlock={index === mostRecentIndex}
              key={getRenderableBlockKey(block)}
              primaryUserBlock={null}
            />
          ))}
        </div>
      </TranscriptTurnContext.Provider>
    </TranscriptScopeContext.Provider>
  );
}
