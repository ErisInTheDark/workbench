/*
 * Exports:
 * - TranscriptEntry: one rendered turn entry: a renderable block, or a generic item that renders alone.
 * - buildTranscriptEntries: the one pipeline from turn items to entries: shell rows that only ran a recorded wb CLI call dropped for
 *   that call's row, unwanted rejected tool calls dropped, an ended turn's running calls ended, live yielded
 *   shells naming waits whose shell row is out of view, renderable
 *   blocks folded into activity runs, then the steps leading into cards folded into them and same-family cards stitched; a Workbench
 *   compaction takes the turn's later items, built the same way, as its handoff work, except messages: delivered ones above it, held ones below.
 * - withInteractionTimeline: a turn's item timeline with relational questionnaire and approval resolution times.
 * - useStableRenderableBlocks: keep unchanged blocks' identities across renders so memoised block views skip them.
 * - getMostRecentDeliveredIndex: the newest entry actually in the turn, skipping trailing undelivered steers and held messages.
 * - getActiveItemStartedAtMs: when a running item started, from its timeline entry.
 */
import { useEffect, useMemo, useRef } from "react";

import type { WorkbenchBrowseResultEntry } from "workbench-shared/types";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import {
  findWorkbenchThreadItemTimelineEntry, upsertWorkbenchThreadItemTimelineEntry, type WorkbenchThreadItemTimelineEntry,
} from "workbench-shared/workbench/thread/thread-item-timeline";
import { WORKBENCH_QUESTIONNAIRE_TOOL_NAME } from "workbench-shared/workbench/thread/thread-questionnaire-history";
import { endTurnItem } from "workbench-shared/workbench/thread/thread-turn-settlement";
import type {
  WorkbenchProjectedGenericItem,
  WorkbenchProjectedInteractionItem,
  WorkbenchProjectedTranscriptItem,
} from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import { getThreadItemsRenderChunkSignature } from "../../../../workbench/thread/thread-item-signature";
import type ContextualProject from "../../../../workbench/project/ContextualProject";
import { getRejectedToolCallKind, type RejectedToolCallKind } from "../../../../workbench/thread/thread-rejected-tool-calls";
import type { ThreadYieldedShells } from "../../../../workbench/thread/thread-item-shell-queue";
import { buildActivityRuns } from "../thread-activity-runs";
import { getCliCallShellItemIds } from "../thread-cli-call-shells";
import { getBrowseScreenshotUrls } from "../thread-browse-steps";
import { foldCardBlocks } from "../thread-card-folds";
import type { ThreadReasoningStepReference } from "../thread-reasoning-display";
import {
  buildRenderableBlocks, foldsCompactionWork, getRenderableBlockItems, getRenderableBlockKey, getUserMessageDeliveryState,
  reuseRenderableBlocks, type ThreadRenderableBlock,
} from "../thread-render-blocks";

export type TranscriptEntry =
  | { block: ThreadRenderableBlock; kind: "block" }
  | { item: WorkbenchProjectedGenericItem; kind: "generic" };

function isProjectedInteractionItem(item: WorkbenchProjectedTranscriptItem): item is WorkbenchProjectedInteractionItem {
  return item.type === "questionnaire" || item.type === "approval";
}

/**
 * Relational questionnaires and approvals render through the questionnaire tool's history row, which reads the delegate, the
 * request key (naming the answer's delivering message), where a background one was asked and how it was set aside beside the request.
 */
function adaptProjectedInteractionItem(item: WorkbenchProjectedInteractionItem): Extract<ThreadItem, { type: "dynamicToolCall" }> {
  return {
    arguments: {
      ...item.request, requestKey: item.requestKey, ...item.delegate ? { delegate: item.delegate } : {},
      ...item.askedAfterItemId ? { askedAfterItemId: item.askedAfterItemId } : {},
      ...item.setAside ? { setAside: item.setAside } : {},
    } as unknown as Extract<ThreadItem, { type: "dynamicToolCall" }>["arguments"],
    contentItems: [{ text: JSON.stringify(item.response, null, 2), type: "inputText" }],
    durationMs: null,
    id: item.id,
    namespace: null,
    // A set-aside questionnaire settled as surely as an answered one.
    status: item.state === "failed" ? "failed" : "completed",
    success: item.state !== "failed",
    tool: WORKBENCH_QUESTIONNAIRE_TOOL_NAME,
    type: "dynamicToolCall",
  };
}

/** Interaction items have no item timing of their own; their resolution time stands in as completion. */
export function withInteractionTimeline(
  items: readonly WorkbenchProjectedTranscriptItem[],
  itemTimeline: readonly WorkbenchThreadItemTimelineEntry[] | undefined,
) {
  return items.filter(isProjectedInteractionItem).reduce<readonly WorkbenchThreadItemTimelineEntry[]>((timeline, item) => (
    upsertWorkbenchThreadItemTimelineEntry(timeline, {
      completedAt: item.resolvedAt, firstSeenAt: null, itemId: item.id, lastSeenAt: null, startedAt: null,
    })
  ), itemTimeline ?? []);
}

export function buildTranscriptEntries(turnItems: readonly WorkbenchProjectedTranscriptItem[], options: {
  browseResultEntries: readonly WorkbenchBrowseResultEntry[];
  codeDetails: boolean;
  hiddenProofOfWorkFamilies: ReadonlySet<string>;
  hiddenReasoningStep: ThreadReasoningStepReference | null;
  /** The shown thread's parent, whose messages stay out of activity runs. */
  parentThreadId?: string | null;
  project: ContextualProject | null;
  /** Rejected tool calls of other kinds never reach blocks, so cards and attempt counts skip them too. */
  shownRejections: ReadonlySet<RejectedToolCallKind>;
  /** An ended turn runs nothing: a call whose finish never arrived still shows as over. */
  turnLive: boolean;
  /** Commands of running yielded shells, for waits whose shell row is out of view. */
  yieldedShells?: ThreadYieldedShells;
}): TranscriptEntry[] {
  const {
    browseResultEntries, codeDetails, hiddenProofOfWorkFamilies, hiddenReasoningStep, parentThreadId, project, shownRejections, turnLive, yieldedShells,
  } = options;
  const cliCallShells = getCliCallShellItemIds(turnItems.filter((item): item is ThreadItem => !isProjectedInteractionItem(item)));
  const items = cliCallShells.size ? turnItems.filter(item => !cliCallShells.has(item.id)) : turnItems;
  const matchers = project?.matcherContext;
  const browseScreenshotUrls = getBrowseScreenshotUrls(items.flatMap(item => item.type === "commandExecution" ? [item] : []), browseResultEntries);
  const entries: TranscriptEntry[] = [];
  let pending: ThreadItem[] = [];
  const flush = () => {
    if (!pending.length) return;
    entries.push(...foldCardBlocks(buildActivityRuns(
      buildRenderableBlocks(pending, { proofOfWorkFamilies: hiddenProofOfWorkFamilies, reasoningStep: hiddenReasoningStep }, project?.cwd, yieldedShells, matchers),
      {
        browseScreenshotUrls, codeDetails, knownSkills: matchers?.knownSkills, parentThreadId, projectRootPath: matchers?.projectRootPath,
        skillMcpMatchers: matchers?.skillMcpMatchers, workspaceRoots: matchers?.workspaceRoots,
      },
    )).map(block => ({ block, kind: "block" as const })));
    pending = [];
  };
  for (const [index, item] of items.entries()) {
    if (item.type === "generic") {
      flush();
      entries.push({ item, kind: "generic" });
    } else if (item.type === "contextCompaction" && foldsCompactionWork(item)) {
      flush();
      // Messages are never handoff work: delivered ones show above it, those held for the fresh session below.
      const rest = items.slice(index + 1);
      const messages: typeof rest = rest.filter(next => next.type === "userMessage");
      const held = messages.filter(next => next.type === "userMessage" && getUserMessageDeliveryState(next) !== null);
      const work = buildTranscriptEntries(rest.filter(next => !messages.includes(next)), options)
        .map((entry): ThreadRenderableBlock => entry.kind === "block" ? entry.block : { kind: "item", item: entry.item });
      entries.push(...buildTranscriptEntries(messages.filter(next => !held.includes(next)), options));
      // Workbench owns compaction status, so an ended turn never ends it.
      entries.push({
        block: { item, items: [item, ...work.flatMap(getRenderableBlockItems)], kind: "contextCompaction", work },
        kind: "block",
      });
      entries.push(...buildTranscriptEntries(held, options));
      return entries;
    } else {
      const threadItem = isProjectedInteractionItem(item) ? adaptProjectedInteractionItem(item) : item;
      const rejection = getRejectedToolCallKind(threadItem);
      if (rejection && !shownRejections.has(rejection)) continue;
      pending.push(turnLive ? threadItem : endTurnItem(threadItem));
    }
  }
  flush();
  return entries;
}

interface StableRenderableBlockEntry {
  block: ThreadRenderableBlock;
  blockKey: string;
  signature: string;
}

function getRenderableBlockSignature(block: ThreadRenderableBlock) {
  return [block.kind, getThreadItemsRenderChunkSignature(getRenderableBlockItems(block))].join("\n");
}

/** `identity` reuses blocks whose items are the same objects; `signature` reuses blocks whose rendered content matches. */
export function useStableRenderableBlocks(blocks: ThreadRenderableBlock[], mode: "signature" | "identity" = "signature") {
  const previousEntriesRef = useRef<StableRenderableBlockEntry[]>([]);
  const stableEntries = useMemo(() => {
    if (mode === "identity") {
      return reuseRenderableBlocks(previousEntriesRef.current.map(entry => entry.block), blocks)
        .map(block => ({ block, blockKey: getRenderableBlockKey(block), signature: "" }));
    }
    const previousEntriesByBlockKey = new Map(previousEntriesRef.current.map(entry => [entry.blockKey, entry]));
    return blocks.map((block): StableRenderableBlockEntry => {
      const blockKey = getRenderableBlockKey(block);
      const signature = getRenderableBlockSignature(block);
      const previousEntry = previousEntriesByBlockKey.get(blockKey);
      return { blockKey, block: previousEntry?.signature === signature ? previousEntry.block : block, signature };
    });
  }, [blocks, mode]);

  useEffect(() => {
    previousEntriesRef.current = stableEntries;
  }, [stableEntries]);

  return useMemo(() => stableEntries.map(entry => entry.block), [stableEntries]);
}

/** Undelivered steers and held messages are not in the turn yet, so the newest delivered entry stays the most recent. */
export function getMostRecentDeliveredIndex(entries: readonly TranscriptEntry[]) {
  return entries.findLastIndex(entry => entry.kind === "generic"
    || !getRenderableBlockItems(entry.block).every(item => item.type === "userMessage" && getUserMessageDeliveryState(item)));
}

export function getActiveItemStartedAtMs(
  item: { id: string; status?: string },
  itemTimeline: readonly WorkbenchThreadItemTimelineEntry[] | null | undefined,
) {
  if (item.status !== "inProgress") return null;
  const timeline = findWorkbenchThreadItemTimelineEntry(item.id, itemTimeline);
  return timeline?.startedAt ?? timeline?.firstSeenAt ?? null;
}
