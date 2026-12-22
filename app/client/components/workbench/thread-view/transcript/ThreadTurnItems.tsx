/*
 * Exports:
 * - default ThreadTurnItems: the one transcript renderer for a turn's items: provides the turn scope, folds items into
 *   blocks and activity runs, and windows them with stable content keys so history landing above never remounts rows;
 *   entries and windows name their items for jumps, and unloaded history inside the turn keeps its room between the
 *   separately windowed stretches loaded either side of it;
 *   a running turn's typewriter caret waits below its last item for the next one; an ended turn is stamped below its last
 *   delivered entry unless a compaction ended it (commentary there draws the stamp itself, beside its copy); a retried arc
 *   start slides up into its failed attempts as they merge.
 */
"use client";

import { Fragment, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { WorkbenchBrowseResultEntry } from "workbench-shared/types";
import { findWorkbenchThreadItemTimelineEntry, type WorkbenchThreadItemTimelineEntry } from "workbench-shared/workbench/thread/thread-item-timeline";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import type { WorkbenchProjectedTranscriptItem } from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import type { ThreadTextPresentationSource } from "../../../../workbench/thread/ThreadTextPresentationController";
import { NO_YIELDED_SHELLS, useThreadYieldedShells } from "../../../../workbench/thread/thread-item-shell-queue";
import { useProject } from "../../use-projects";
import { TranscriptTurnContext, useTranscript, type TranscriptTurnScope } from "../../use-transcript";
import { getThreadEntryMotionIdentity } from "../ThreadEntryMotionController";
import ThreadGenericItem from "../ThreadGenericItem";
import ThreadMeasuredContent from "../ThreadMeasuredContent";
import ThreadMessageTimestamp from "../ThreadMessageTimestamp";
import ThreadProgressiveWindow, { type ThreadProgressiveWindowChunk } from "../ThreadProgressiveWindow";
import ThreadAnimationStyleContext from "../ThreadAnimationStyleContext";
import { ThreadEntryAnimation, ThreadStreamCaretSlot } from "../ThreadRevealText";
import ThreadStableChunkIdentities, { ThreadStableKeys } from "../ThreadStableChunkIdentities";
import { useThreadCodeDetails, useThreadShownRejections } from "../WorkbenchThreadDisplaySettingsContext";
import { useHiddenProofOfWorkFamilies } from "../use-proof-of-work-catalogue";
import type { ThreadReasoningStepReference } from "../thread-reasoning-display";
import { getCardFoldAnchor, isCardBlock } from "../thread-card-folds";
import { getRenderableBlockItems } from "../thread-render-blocks";
import { THREAD_WINDOW_CHUNK_SIZE } from "../thread-progressive-window-policy";
import { ThreadEntryMotion } from "../thread-scroll-viewport-context";
import ThreadHistoryFold from "./ThreadHistoryFold";
import ThreadHistoryGapsContext from "./ThreadHistoryGapsContext";
import ThreadRenderableBlockView from "./ThreadRenderableBlockView";
import ThreadSubagentActivityWindow from "./ThreadSubagentActivityWindow";
import { SubagentActivitySlot } from "./subagent-activity-slot";
import {
  buildTranscriptEntries, getMostRecentDeliveredIndex, useStableRenderableBlocks, withInteractionTimeline, type TranscriptEntry,
} from "./transcript-blocks";

const NO_BROWSE_RESULTS: readonly WorkbenchBrowseResultEntry[] = [];

function useEntryMotionAfterMount(enabled: boolean) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return enabled && mounted;
}

export default memo(function ThreadTurnItems({
  browseResultEntries = NO_BROWSE_RESULTS,
  hiddenReasoningStep = null,
  initialUserItemId = null,
  items,
  itemTimeline,
  presentationSource = null,
  turnCompletedAt,
  turnId,
  turnStartedAt,
  turnStatus,
}: {
  browseResultEntries?: readonly WorkbenchBrowseResultEntry[];
  hiddenReasoningStep?: ThreadReasoningStepReference | null;
  /** The turn's opening message, which falls back to the turn's start time; later segments of the turn never borrow it. */
  initialUserItemId?: string | null;
  items: readonly WorkbenchProjectedTranscriptItem[];
  itemTimeline?: readonly WorkbenchThreadItemTimelineEntry[];
  presentationSource?: ThreadTextPresentationSource | null;
  /** When the turn ended, stamped below these items; null while it runs or when a later segment of the turn ends it. */
  turnCompletedAt: number | null;
  turnId: string;
  turnStartedAt: number | null;
  turnStatus: Turn["status"];
}) {
  const transcript = useTranscript();
  const caret = useContext(ThreadAnimationStyleContext).caret;
  const presentationKind = presentationSource?.kind;
  const presentationKey = presentationSource?.sourceKey;
  const turn = useMemo<TranscriptTurnScope>(() => ({
    browseResultEntries,
    id: turnId,
    presentationSource: presentationKind && presentationKey !== undefined ? { kind: presentationKind, sourceKey: presentationKey } : null,
    startedAt: turnStartedAt,
    status: turnStatus,
  }), [browseResultEntries, presentationKey, presentationKind, turnId, turnStartedAt, turnStatus]);
  const animateEntries = useEntryMotionAfterMount(turnStatus === "inProgress");
  const renderItemTimeline = useMemo(() => withInteractionTimeline(items, itemTimeline), [items, itemTimeline]);
  const codeDetails = useThreadCodeDetails();
  const project = useProject.contextual();
  const threadYieldedShells = useThreadYieldedShells();
  // Yielded shells stop with their turn, so only a running turn's waits can need them.
  const yieldedShells = turnStatus === "inProgress" ? threadYieldedShells : NO_YIELDED_SHELLS;
  const hiddenProofOfWorkFamilies = useHiddenProofOfWorkFamilies();
  const shownRejections = useThreadShownRejections();
  const { parentThreadId } = transcript;
  const entries = useMemo(
    () => buildTranscriptEntries(items, {
      browseResultEntries, codeDetails, hiddenProofOfWorkFamilies, hiddenReasoningStep, parentThreadId, project, shownRejections,
      turnLive: turnStatus === "inProgress", yieldedShells,
    }),
    [browseResultEntries, codeDetails, hiddenProofOfWorkFamilies, hiddenReasoningStep, items, parentThreadId, project, shownRejections, turnStatus, yieldedShells],
  );
  const stableBlocks = useStableRenderableBlocks(entries.flatMap(entry => entry.kind === "block" ? [entry.block] : []), "identity");
  let stableBlockIndex = 0;
  const stableEntries: TranscriptEntry[] = entries.map(entry => entry.kind === "block"
    ? { ...entry, block: stableBlocks[stableBlockIndex++]! } : entry);
  // Content keys, never positions or first items: a block keeps its key as older items join it above and live items
  // below, so the block under the reader's anchor never remounts as history lands.
  const entryKeysRef = useRef<ThreadStableKeys | null>(null);
  entryKeysRef.current ??= new ThreadStableKeys();
  const entryItemIds = stableEntries.map(entry => entry.kind === "generic"
    ? [entry.item.id] : getRenderableBlockItems(entry.block).map(item => item.id));
  const entryKeys = entryKeysRef.current.resolve(stableEntries.map((entry, index) => entry.kind === "generic"
    ? [`generic:${entry.item.id}`] : entryItemIds[index]!));
  // Every item has a place among the entries, even one that draws nothing of its own (an answered questionnaire shown
  // by its answer, a hidden step): the next entry down, or the last one. Jumps land there, and unloaded history keeps
  // its room before the entry of the item it ends at, as a keyed sibling that comes and goes without remounting an entry.
  const historyGaps = useContext(ThreadHistoryGapsContext);
  const foldsBeforeEntry = new Map<number, ReactNode[]>();
  const entryOfItem = new Map(entryItemIds.flatMap((ids, index) => ids.map(id => [id, index] as const)));
  const entryJumpIds = entryItemIds.map(ids => [...ids]);
  const nameAt = (itemId: string, index: number) => {
    if (!entryOfItem.has(itemId)) entryJumpIds[index]?.push(itemId);
  };
  const keepRoomBefore = (itemId: string, index: number) => {
    const gaps = historyGaps?.before.get(itemId);
    if (!gaps) return;
    foldsBeforeEntry.set(index, [...foldsBeforeEntry.get(index) ?? [], ...gaps.map(gap => (
      <ThreadHistoryFold key={`fold:${gap.id}`} rows={gap.rows} onLoad={at => historyGaps?.load(gap.id, at)} />
    ))]);
  };
  let undrawn: string[] = [];
  let entryIndex = 0;
  for (const item of items) {
    const drawnBy = entryOfItem.get(item.id);
    if (drawnBy === undefined) {
      undrawn.push(item.id);
      continue;
    }
    entryIndex = Math.max(entryIndex, drawnBy);
    for (const itemId of [...undrawn, item.id]) {
      nameAt(itemId, entryIndex);
      keepRoomBefore(itemId, entryIndex);
    }
    undrawn = [];
  }
  // Nothing is drawn after these: the last entry names them, and their history keeps its room below everything.
  for (const itemId of undrawn) {
    nameAt(itemId, stableEntries.length - 1);
    keepRoomBefore(itemId, stableEntries.length);
  }
  const chunkIdentitiesRef = useRef<ThreadStableChunkIdentities | null>(null);
  chunkIdentitiesRef.current ??= new ThreadStableChunkIdentities();
  const chunkIdentities = chunkIdentitiesRef.current;

  const primaryUserBlock = stableEntries.flatMap((entry) => (
    entry.kind === "block" && entry.block.kind === "item" && entry.block.item.id === initialUserItemId ? [entry.block] : []
  )).at(0) ?? null;
  const mostRecentIndex = getMostRecentDeliveredIndex(stableEntries);
  // The stamp sits under the last thing delivered, above steers still waiting. A compaction ends its turn only so the fresh
  // session can carry on, so that turn has not ended for the reader.
  const lastEntry = stableEntries[mostRecentIndex];
  const turnEndIndex = turnStatus !== "inProgress" && turnCompletedAt !== null
    && !(lastEntry?.kind === "block" && lastEntry.block.kind === "contextCompaction") ? mostRecentIndex : -1;
  const renderEntry = (entry: TranscriptEntry, index: number) => {
    const firstItem = entry.kind === "block" ? getRenderableBlockItems(entry.block)[0] : null;
    const identity = entry.kind === "generic"
      ? `item:${entry.item.id}`
      : firstItem ? getThreadEntryMotionIdentity(firstItem) : `empty:${turnId}:${index}`;
    // A card may later fold or stitch into a bigger card, which then slides up from where that card sat.
    const trackAs = animateEntries && entry.kind === "block" && firstItem && isCardBlock(entry.block) ? identity : null;
    const absorbed = entry.kind === "block" ? getCardFoldAnchor(entry.block) : null;
    const slideFrom = absorbed ? getThreadEntryMotionIdentity(absorbed) : null;
    const endsTurn = index === turnEndIndex;
    // Commentary draws the stamp itself, so its copy shares the stamp's row.
    const blockStampsEnd = endsTurn && entry.kind === "block" && entry.block.kind === "agentCommentarySequence";
    return (
      <ThreadEntryMotion
        enabled={animateEntries && !(entry.kind === "block" && entry.block.kind === "fileChangeSequence")}
        identity={identity}
        key={entryKeys[index]}
      >
        {(animate) => (
          <ThreadEntryAnimation jumpItemIds={entryJumpIds[index]!.join(" ")} play={animate} slideFrom={slideFrom} trackAs={trackAs}>
            {entry.kind === "generic" ? (
              <ThreadGenericItem
                item={entry.item}
                threadId={transcript.threadId}
                timeline={findWorkbenchThreadItemTimelineEntry(entry.item.id, renderItemTimeline)}
                turnStatus={turnStatus}
              />
            ) : (
              <ThreadRenderableBlockView
                animateEntries={animateEntries}
                block={entry.block}
                isMostRecentBlock={index === mostRecentIndex}
                itemTimeline={renderItemTimeline}
                primaryUserBlock={primaryUserBlock}
                turnEndAt={blockStampsEnd ? turnCompletedAt : null}
              />
            )}
            {endsTurn && !blockStampsEnd ? <ThreadMessageTimestamp className="mt-1" timestampSeconds={turnCompletedAt} /> : null}
          </ThreadEntryAnimation>
        )}
      </ThreadEntryMotion>
    );
  };
  // Messages and reasoning carry their own caret while they stream; after anything else, it waits where the next item lands.
  const lastItemType = items.at(-1)?.type;
  const nextItemSlot = caret && turnStatus === "inProgress" && Boolean(presentationSource)
    && lastItemType !== "agentMessage" && lastItemType !== "reasoning";
  // Unloaded history never sits inside a window: windows unmount and hide what is far off screen, and its room would
  // go with them. Each loaded stretch of the turn is windowed on its own, with the history between them in the open.
  const cuts = [...foldsBeforeEntry.keys()].filter(index => index > 0 && index < stableEntries.length).sort((left, right) => left - right);
  const stretches = [0, ...cuts].map((start, index) => ({ start, end: cuts[index] ?? stableEntries.length }));
  const groupIdentities = chunkIdentities.groups(stretches.map(stretch => entryKeys.slice(stretch.start, stretch.end)));
  const windows = stretches.map((stretch, stretchIndex) => {
    const groupIdentity = groupIdentities[stretchIndex]!;
    const chunks: ThreadProgressiveWindowChunk[] = chunkIdentities
      .chunks(groupIdentity, entryKeys.slice(stretch.start, stretch.end), THREAD_WINDOW_CHUNK_SIZE)
      .map((chunk) => {
        const key = `window:${chunk.identity}`;
        const start = stretch.start + chunk.start;
        const end = stretch.start + chunk.end;
        return {
          key,
          content: (
            <ThreadMeasuredContent
              key={key}
              jumpItemIds={entryJumpIds.slice(start, end).flat().join(" ")}
              visibilityRange="approaching"
              windowed
            >
              {/* Flex stops entry margins collapsing, so gaps inside a chunk match gaps across its flow-root border. */}
              <div className="flex flex-col">
                {stableEntries.slice(start, end).map((entry, index) => renderEntry(entry, start + index))}
              </div>
            </ThreadMeasuredContent>
          ),
        };
      });
    return (
      <Fragment key={`stretch:${groupIdentity}`}>
        {foldsBeforeEntry.get(stretch.start)}
        <ThreadProgressiveWindow
          chunks={chunks}
          identity={`${turnId}:${groupIdentity}`}
          key={`progressive:${turnId}:${groupIdentity}`}
        />
      </Fragment>
    );
  });
  return (
    <TranscriptTurnContext.Provider value={turn}>
      <SubagentActivitySlot.Provider value={ThreadSubagentActivityWindow}>
        {windows}
        {stableEntries.length ? foldsBeforeEntry.get(stableEntries.length) : null}
        {nextItemSlot ? <div className="py-2"><ThreadStreamCaretSlot /></div> : null}
      </SubagentActivitySlot.Provider>
    </TranscriptTurnContext.Provider>
  );
});
