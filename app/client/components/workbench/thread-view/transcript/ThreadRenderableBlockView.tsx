/*
 * Exports:
 * - default ThreadRenderableBlockView: one renderable block through its renderer: activity runs (their steps through the
 *   command, file, reasoning, web-search and coordination renderers), cards with history (retried arc starts, proposals with their
 *   lead-in steps, todo changes after a listing, through the same renderers), skill-presented call cards, stitched cards,
 *   messages, compactions opening onto their handoff work, and single items. Memoised per block and timeline.
 */
"use client";

import { memo } from "react";

import { findWorkbenchThreadItemTimelineEntry, type WorkbenchThreadItemTimelineEntry } from "workbench-shared/workbench/thread/thread-item-timeline";
import { readWorkbenchToolOutput } from "workbench-shared/workbench/thread/thread-tool-output";
import { readThreadStateCall } from "workbench-shared/workbench/thread/workflow-modes";
import { useProject } from "../../use-projects";
import { useTranscript } from "../../use-transcript";
import ThreadActivityRun, { ThreadActivitySteps, type ThreadActivityRunRenderers } from "../ThreadActivityRun";
import ThreadCardHistoryContext, { type ThreadCardHistory } from "../ThreadCardHistoryContext";
import ThreadBrowseStepIcon from "../ThreadBrowseStepIcon";
import ThreadCommandDetailRows from "../ThreadCommandDetailRows";
import ThreadContextCompactionItem from "../ThreadContextCompactionItem";
import ThreadDynamicToolCallItem from "../ThreadDynamicToolCallItem";
import ThreadFileChangeItem from "../ThreadFileChangeItem";
import ThreadGenericItem from "../ThreadGenericItem";
import ThreadIncomingAgentMessageGroup from "../ThreadIncomingAgentMessageGroup";
import ThreadMessageTimestamp from "../ThreadMessageTimestamp";
import ThreadModeDivider from "../ThreadModeDivider";
import { readThreadStateName } from "../ThreadTitleCommandItem";
import { formatToolCallOutput } from "../format-thread-tool-call";
import ThreadProofOfWorkItem from "../ThreadProofOfWorkItem";
import ThreadSkillMcpCard from "../ThreadSkillMcpCard";
import ThreadSleepItem from "../ThreadSleepItem";
import ThreadToolOutputItem from "../ThreadToolOutputItem";
import ThreadWebSearchItem, { ThreadWebSearchSequence } from "../ThreadWebSearchItem";
import { getCommandItemDisplay } from "../thread-activity-chips";
import { getCurrentBrowseStep, getLiftedBrowseSteps } from "../thread-browse-steps";
import {
  getRenderableBlockItems, getRenderableBlockKey, hasSameBlockTimeline, type ContextCompactionItem, type ThreadRenderableBlock,
} from "../thread-render-blocks";
import { ThreadCardGroup } from "../ThreadCard";
import { ThreadAgentCommentarySequence, ThreadAgentMessageItem, ThreadIncomingAgentMessageRuns } from "./ThreadAgentMessageItems";
import ThreadCommandSequence, { ThreadMcpItem } from "./ThreadCommandSequence";
import ThreadReasoningSequence from "./ThreadReasoningSequence";
import ThreadSubagentCoordination, { ThreadCoordinationStatusLine } from "./ThreadSubagentCoordination";
import { readThreadSubagentCoordinationWait } from "../thread-subagent-coordination";
import ThreadUserMessageItem, { ThreadUserMessageSequence } from "./ThreadUserMessageItem";
import { getActiveItemStartedAtMs } from "./transcript-blocks";

type Timeline = readonly WorkbenchThreadItemTimelineEntry[] | undefined;

/** The name a thread_state call that offered names took, as its result reports it. */
function readNamedInCall(item: Extract<ThreadRenderableBlock, { kind: "modeSwitch" }>["items"][number] | undefined) {
  if (item?.type !== "mcpToolCall" || !readThreadStateCall(item)?.state.names) return null;
  return readThreadStateName(formatToolCallOutput({ content: item.result?.content, fallback: null }));
}
type ActivityRunBlock = Extract<ThreadRenderableBlock, { kind: "activityRun" }>;
type ItemBlock = Extract<ThreadRenderableBlock, { kind: "item" }>;
type CardHistoryBlock = Extract<ThreadRenderableBlock, { kind: "cardHistory" }>;
type ContextCompactionBlock = Extract<ThreadRenderableBlock, { kind: "contextCompaction" }>;

interface BlockViewProps {
  animateEntries: boolean;
  block: ThreadRenderableBlock;
  finalAgentMessageId: string | null;
  isMostRecentBlock: boolean;
  itemTimeline?: Timeline;
  primaryUserBlock: ThreadRenderableBlock | null;
}

function timestampSeconds(timestampMs: number | null | undefined) {
  return timestampMs === undefined || timestampMs === null ? null : timestampMs / 1_000;
}

/** Each run step kind through its group's renderer; Browse calls lift into one row per step. */
function useActivityRunRenderers(animateEntries: boolean, isMostRecent: boolean, itemTimeline: Timeline): ThreadActivityRunRenderers {
  const turn = useTranscript.turn();
  const project = useProject.contextual();
  return {
    code: ({ item }) => <ThreadDynamicToolCallItem activeStartedAtMs={getActiveItemStartedAtMs(item, itemTimeline)} item={item} />,
    commands: ({ items }, _isLastSegment, mode) => items.map((item) => {
      const browseSteps = getLiftedBrowseSteps(item, getCommandItemDisplay(item, { ...project?.matcherContext, cwd: project?.cwd }), turn.browseResultEntries);
      // A status shows only the step the call is on, or its last once it is done, as one closed line.
      const shownSteps = browseSteps && mode === "status"
        ? [{ ...getCurrentBrowseStep(browseSteps) ?? browseSteps.at(-1)!, defaultOpen: false }]
        : browseSteps;
      return shownSteps
        ? <ThreadCommandDetailRows icon={row => <ThreadBrowseStepIcon row={row} />} key={item.id} rows={shownSteps} />
        : <ThreadCommandSequence itemTimeline={itemTimeline} items={[item]} key={item.id} />;
    }),
    coordination: ({ items }, _isLastSegment, mode) => (
      <ThreadSubagentCoordination itemTimeline={itemTimeline} items={items} status={mode === "status"} />
    ),
    // Open, a live wait shows each child's work (timed-out retries folded into it); the status slot holds only its line.
    coordinationSteps: ({ items }, _isLastSegment, mode) => mode === "status" && readThreadSubagentCoordinationWait(items.at(-1)!)
      ? <ThreadCoordinationStatusLine item={items.at(-1)!} />
      : <ThreadCommandSequence itemTimeline={itemTimeline} items={items} />,
    // Edits nothing has followed in a live turn are still being worked on: repeat calls on one file read as one edit.
    files: ({ items }, isLastSegment, mode) => (
      <ThreadFileChangeItem
        animateEntries={animateEntries}
        editing={isMostRecent && isLastSegment && turn.status === "inProgress"}
        itemTimeline={itemTimeline}
        items={items}
        mode={mode}
      />
    ),
    reasoning: ({ item }, isLastSegment, mode) => (
      <ThreadReasoningSequence block={{ items: [item], kind: "reasoningSequence" }} isMostRecent={isMostRecent && isLastSegment} mode={mode} />
    ),
    sleep: ({ durationMs, item }) => (
      <ThreadSleepItem
        durationMs={durationMs}
        ended={item.type === "commandExecution" && item.status !== "inProgress"}
        timeline={findWorkbenchThreadItemTimelineEntry(item.id, itemTimeline)}
        turnStatus={turn.status}
      />
    ),
    webSearch: ({ items }) => <ThreadWebSearchSequence items={items} />,
  };
}

function ThreadActivityRunBlock({ animateEntries, block, isMostRecent, itemTimeline }: {
  animateEntries: boolean;
  block: ActivityRunBlock;
  isMostRecent: boolean;
  itemTimeline: Timeline;
}) {
  const turn = useTranscript.turn();
  return (
    <ThreadActivityRun
      animateEntries={animateEntries}
      block={block}
      isMostRecent={isMostRecent}
      itemTimeline={itemTimeline}
      renderers={useActivityRunRenderers(animateEntries, isMostRecent, itemTimeline)}
      turnLive={turn.status === "inProgress"}
    />
  );
}

/** The card (a successful arc start, a proposal, a todo change), drawn as it always is, opening onto the steps before it. */
function ThreadCardHistoryBlock({ block, ...props }: Omit<BlockViewProps, "block"> & { block: CardHistoryBlock }) {
  const renderers = useActivityRunRenderers(props.animateEntries, false, props.itemTimeline);
  const history: ThreadCardHistory = {
    // The steps inside may be cards too (failed arc attempts); they must not open onto this history again.
    content: (
      <ThreadCardHistoryContext.Provider value={null}>
        <ThreadActivitySteps inset renderers={renderers} segments={block.history} />
      </ThreadCardHistoryContext.Provider>
    ),
    failedAttempts: block.failedAttempts,
  };
  return (
    <ThreadCardHistoryContext.Provider value={history}>
      <ThreadRenderableBlockViewComponent {...props} block={block.success} />
    </ThreadCardHistoryContext.Provider>
  );
}

function compactionTiming(item: ContextCompactionItem, itemTimeline: Timeline, turnStatus: string) {
  const timelineEntry = findWorkbenchThreadItemTimelineEntry(item.id, itemTimeline);
  return {
    completedAt: timelineEntry?.completedAt,
    // Workbench owns compaction status; only status-less items from older daemons fall back to turn activity.
    isActive: item.status
      ? item.status === "inProgress"
      : turnStatus === "inProgress" && (!timelineEntry || timelineEntry.completedAt === null),
    startedAt: timelineEntry?.startedAt ?? timelineEntry?.firstSeenAt,
  };
}

/** The compaction line, opening onto the agent's handoff work drawn through the same block renderers. */
function ThreadContextCompactionBlock({ block, ...props }: Omit<BlockViewProps, "block" | "isMostRecentBlock" | "primaryUserBlock"> & {
  block: ContextCompactionBlock;
}) {
  const turn = useTranscript.turn();
  return (
    <ThreadContextCompactionItem
      {...compactionTiming(block.item, props.itemTimeline, turn.status)}
      item={block.item}
      work={block.work.length ? block.work.map((child, index) => (
        <ThreadRenderableBlockViewComponent
          {...props}
          block={child}
          isMostRecentBlock={index === block.work.length - 1}
          key={getRenderableBlockKey(child)}
          primaryUserBlock={null}
        />
      )) : null}
    />
  );
}

function ThreadItemBlock({ block, finalAgentMessageId, isMostRecent, itemTimeline, primaryUserBlock }: {
  block: ItemBlock;
  finalAgentMessageId: string | null;
  isMostRecent: boolean;
  itemTimeline: Timeline;
  primaryUserBlock: ThreadRenderableBlock | null;
}) {
  const transcript = useTranscript();
  const turn = useTranscript.turn();
  const item = block.item;
  switch (item.type) {
    case "functionCallOutput": {
      if (item.resultExpiredAt) return <p className="py-2 text-[0.92em] text-fg/muted">Result expired.</p>;
      const output = readWorkbenchToolOutput(item);
      if (!output) return <ThreadGenericItem item={item} threadId={transcript.threadId} />;
      const timestamp = findWorkbenchThreadItemTimelineEntry(output.id, itemTimeline)?.firstSeenAt ?? output.workbenchInjectionAcceptedAt;
      return (
        <ThreadToolOutputItem
          item={output}
          subagents={transcript.subagents}
          timestamp={timestamp === undefined || timestamp === null
            ? undefined
            : <ThreadMessageTimestamp className="mt-1" timestampSeconds={timestamp / 1_000} />}
        />
      );
    }
    case "userMessage": {
      const timeline = findWorkbenchThreadItemTimelineEntry(item.id, itemTimeline);
      const isPrimary = item.id === (primaryUserBlock?.kind === "item" ? primaryUserBlock.item.id : null);
      return (
        <ThreadUserMessageItem
          item={item}
          startedAt={timestampSeconds(timeline?.firstSeenAt ?? timeline?.startedAt) ?? (isPrimary ? turn.startedAt : null)}
        />
      );
    }
    case "agentMessage":
      return (
        <ThreadAgentMessageItem
          completedAt={turn.completedAt}
          isFinal={item.id === finalAgentMessageId}
          isMostRecent={isMostRecent}
          item={item}
        />
      );
    case "plan":
      return null;
    case "contextCompaction":
      return <ThreadContextCompactionItem {...compactionTiming(item, itemTimeline, turn.status)} item={item} />;
    case "mcpToolCall":
      return <ThreadMcpItem item={item} itemTimeline={itemTimeline} />;
    case "dynamicToolCall":
      return (
        <ThreadDynamicToolCallItem
          activeStartedAtMs={getActiveItemStartedAtMs(item, itemTimeline)}
          answeredAt={findWorkbenchThreadItemTimelineEntry(item.id, itemTimeline)?.completedAt ?? null}
          item={item}
        />
      );
    case "webSearch":
      return <ThreadWebSearchItem item={item} />;
    case "collabAgentToolCall":
      return null;
    default:
      return (
        <ThreadGenericItem
          item={item}
          threadId={transcript.threadId}
          timeline={findWorkbenchThreadItemTimelineEntry(item.id, itemTimeline)}
          turnStatus={turn.status}
        />
      );
  }
}

function ThreadRenderableBlockViewComponent ({
  animateEntries,
  block,
  finalAgentMessageId,
  isMostRecentBlock,
  itemTimeline,
  primaryUserBlock,
}: BlockViewProps) {
  const transcript = useTranscript();
  const turn = useTranscript.turn();
  switch (block.kind) {
    case "proofOfWork":
      return <ThreadProofOfWorkItem items={[...block.earlier, ...block.items]} />;
    case "modeSwitch":
      return (
        <ThreadModeDivider
          mode={block.mode}
          name={readNamedInCall(block.items[0])}
          proofs={[...block.earlier, ...block.items]}
          processDocuments={readThreadStateCall(block.items[0])?.state.processDocuments ?? null}
          title={readThreadStateCall(block.items[0])?.state.title ?? null}
        />
      );
    case "activityRun":
      return <ThreadActivityRunBlock animateEntries={animateEntries} block={block} isMostRecent={isMostRecentBlock} itemTimeline={itemTimeline} />;
    case "cardHistory":
      return (
        <ThreadCardHistoryBlock
          animateEntries={animateEntries}
          block={block}
          finalAgentMessageId={finalAgentMessageId}
          isMostRecentBlock={isMostRecentBlock}
          itemTimeline={itemTimeline}
          primaryUserBlock={primaryUserBlock}
        />
      );
    case "cardSequence":
      return (
        <ThreadCardGroup>
          {block.blocks.map((child, index) => (
            <ThreadRenderableBlockViewComponent
              animateEntries={animateEntries}
              block={child}
              finalAgentMessageId={finalAgentMessageId}
              isMostRecentBlock={isMostRecentBlock && index === block.blocks.length - 1}
              itemTimeline={itemTimeline}
              key={getRenderableBlockItems(child)[0]?.id ?? index}
              primaryUserBlock={primaryUserBlock}
            />
          ))}
        </ThreadCardGroup>
      );
    case "skillMcpCard":
      return <ThreadSkillMcpCard item={block.items[0]} itemTimeline={itemTimeline} open={block.open} />;
    case "agentMessageSequence":
      return (
        <ThreadIncomingAgentMessageGroup items={block.items} state={block.state} subagents={transcript.subagents}>
          <ThreadIncomingAgentMessageRuns itemTimeline={itemTimeline} items={block.items} />
        </ThreadIncomingAgentMessageGroup>
      );
    case "agentCommentarySequence":
      return (
        <ThreadAgentCommentarySequence
          animateEntries={animateEntries}
          completedAt={turn.completedAt}
          isMostRecent={isMostRecentBlock}
          items={block.items}
        />
      );
    case "userMessageSequence": {
      const timeline = findWorkbenchThreadItemTimelineEntry(block.items.at(-1)!.id, itemTimeline);
      return <ThreadUserMessageSequence items={block.items} startedAt={timestampSeconds(timeline?.firstSeenAt ?? timeline?.startedAt)} />;
    }
    case "commandSequence":
      return <ThreadCommandSequence itemTimeline={itemTimeline} items={block.items} />;
    case "fileChangeSequence":
      return (
        <ThreadFileChangeItem animateEntries={animateEntries} itemTimeline={itemTimeline} items={block.items} />
      );
    case "reasoningSequence":
      return <ThreadReasoningSequence block={block} isMostRecent={isMostRecentBlock} />;
    case "webSearchSequence":
      return <ThreadWebSearchSequence items={block.items} />;
    case "contextCompaction":
      return (
        <ThreadContextCompactionBlock
          animateEntries={animateEntries}
          block={block}
          finalAgentMessageId={finalAgentMessageId}
          itemTimeline={itemTimeline}
        />
      );
    case "item":
      return (
        <ThreadItemBlock
          block={block}
          finalAgentMessageId={finalAgentMessageId}
          isMostRecent={isMostRecentBlock}
          itemTimeline={itemTimeline}
          primaryUserBlock={primaryUserBlock}
        />
      );
  }
}

/** Scope and turn changes reach blocks through context; props compare only what is per block. */
export default memo(ThreadRenderableBlockViewComponent, (left, right) => (
  left.block === right.block
  && left.finalAgentMessageId === right.finalAgentMessageId
  && hasSameBlockTimeline(left.block, left.itemTimeline, right.itemTimeline)
  && left.isMostRecentBlock === right.isMostRecentBlock
  && left.primaryUserBlock === right.primaryUserBlock
));
