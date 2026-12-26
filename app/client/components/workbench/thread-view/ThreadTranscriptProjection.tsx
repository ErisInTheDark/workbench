/*
 * Exports:
 * - default ThreadTranscriptProjection: render canonical SQLite transcript turns through the one turn renderer (dividers only
 *   between turns that do not carry on, end stamps on each turn's last segment), keeping room for unloaded history where it can be loaded, providing the
 *   transcript scope (with the subagent identities the loaded calls recorded), the thread's working directory, and skill
 *   matchers that remember across the loaded calls.
 */
"use client";

import { Fragment, useMemo, useRef, type ReactNode, type Ref } from "react";

import type {
  WorkbenchBrowseResultEntry,
  WorkbenchSubagentSummary,
} from "workbench-shared/types";
import type {
  TranscriptHistoryGap, WorkbenchTranscriptProjection,
} from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import type { WorkspaceTranscriptDemandTarget } from "workbench-shared/workbench/workspace/workspace-commands";
import type { RelatedThread } from "../../../workbench/thread/ThreadStore";
import type { ThreadTextPresentationSource } from "../../../workbench/thread/ThreadTextPresentationController";
import SkillMcpMemoryMatchers from "../../../workbench/skills/SkillMcpMemoryMatchers";
import { collectWorkbenchSubagentIdentities } from "../../../workbench/thread/thread-subagents";
import { collectAnswerAttachments } from "../../../workbench/thread/questionnaire-answer-attachments";
import { readSkillMcpItemCall } from "../../../workbench/thread/command-matchers/skill-mcp";
import ContextualProjectProvider from "../ContextualProjectProvider";
import { useProject } from "../use-projects";
import { TranscriptScopeContext, type TranscriptScope } from "../use-transcript";
import { useStableBrowseResultEntriesByTurn } from "./stable-browse-result-entries";
import type { ThreadReasoningStepReference } from "./thread-reasoning-display";
import ThreadMeasuredContent from "./ThreadMeasuredContent";
import { continuesPreviousTurn } from "./thread-turn-continuation";
import ThreadHistoryFold from "./transcript/ThreadHistoryFold";
import ThreadHistoryGapsContext, { type ThreadHistoryGaps } from "./transcript/ThreadHistoryGapsContext";
import ThreadTurnItems from "./transcript/ThreadTurnItems";

const EMPTY_BROWSE_RESULT_ENTRIES: readonly WorkbenchBrowseResultEntry[] = [];
const NO_GAPS: readonly TranscriptHistoryGap[] = [];

/**
 * The scope's facts are rebuilt from every transcript update; nearly every item reads the scope, so a rebuilt but equal
 * fact keeps its last instance instead of re-rendering the whole transcript.
 */
function useEqualKept<Value>(value: Value, toComparable: (value: Value) => unknown = kept => kept): Value {
  const kept = useRef(value);
  if (kept.current !== value && !areDeeplyEqual(toComparable(kept.current), toComparable(value))) kept.current = value;
  return kept.current;
}

function mergeAdjacentTurnSegments(
  segments: WorkbenchTranscriptProjection["display"]["segments"],
) {
  return segments.reduce<Array<{
    id: string;
    isFirstForTurn: boolean;
    items: WorkbenchTranscriptProjection["display"]["segments"][number]["items"];
    turnId: string;
  }>>((result, segment) => {
    const previous = result.at(-1);
    if (previous?.turnId === segment.turnId) {
      result[result.length - 1] = {
        ...previous,
        items: [...previous.items, ...segment.items],
      };
    } else {
      // Keyed by turn, not by its first segment: history landing inside a turn must not remount the whole turn.
      const repeats = result.filter(entry => entry.turnId === segment.turnId).length;
      result.push({
        id: repeats ? `${segment.turnId}#${repeats + 1}` : segment.turnId,
        isFirstForTurn: segment.isFirstForTurn,
        items: segment.items,
        turnId: segment.turnId,
      });
    }
    return result;
  }, []);
}

export default function ThreadTranscriptProjection({
  agentName = null,
  canLoadPreviousTurn,
  hiddenReasoningStep,
  historySentinelRef,
  loadHistoryAt,
  olderHistory = null,
  presentationSource,
  projection,
  liveTurnId,
  parentThreadId = null,
  relatedThreadsById,
  subagents,
}: {
  /** The shown thread's agent name, which agent-scoped prompts name. */
  agentName?: string | null;
  canLoadPreviousTurn: boolean;
  hiddenReasoningStep?: ThreadReasoningStepReference | null;
  historySentinelRef: Ref<HTMLDivElement>;
  /**
   * Loads history where the reader rests inside an unloaded stretch. Only with it do the projection's gaps keep their
   * scroll room; without it the loaded parts simply follow one another.
   */
  loadHistoryAt?: (target: WorkspaceTranscriptDemandTarget) => Promise<string | null>;
  /** The state of an older-history page, drawn where that history joins the loaded transcript. */
  olderHistory?: ReactNode;
  presentationSource: ThreadTextPresentationSource;
  projection: WorkbenchTranscriptProjection;
  /** The turn the thread is working on, or null; providers' own turn statuses never mark a turn live. */
  liveTurnId: string | null;
  /** The thread's parent when it is a subagent. */
  parentThreadId?: string | null;
  relatedThreadsById: Record<string, RelatedThread | undefined>;
  subagents: readonly WorkbenchSubagentSummary[];
}) {
  // A turn renders live only while the thread works on it; an orphaned provider status renders settled.
  const displayStatus = (turn: WorkbenchTranscriptProjection["turns"][number]) => turn.id === liveTurnId ? "inProgress" as const
    : turn.status === "inProgress" ? "completed" as const : turn.status;
  const turnsById = useMemo(
    () => new Map(projection.turns.map((turn) => [turn.id, turn])),
    [projection.turns],
  );
  const browseResultEntriesByTurnId = useStableBrowseResultEntriesByTurn(projection.browseResultEntries);
  const renderSegments = useMemo(
    () => mergeAdjacentTurnSegments(projection.display.segments),
    [projection.display.segments],
  );
  const lastSegmentIndexByTurn = useMemo(
    () => new Map(renderSegments.map((segment, index) => [segment.turnId, index])),
    [renderSegments],
  );
  const baseMatchers = useProject.contextual()?.matcherContext.skillMcpMatchers ?? null;
  const previousMatchers = useRef<SkillMcpMemoryMatchers | null>(null);
  // Each refold lends the last one its answers, so only calls whose remembered facts changed match again.
  const skillMcpMatchers = useMemo(() => {
    if (!baseMatchers) return null;
    const calls = projection.display.segments.flatMap(segment => segment.items.flatMap(item => {
      const call = item.type === "mcpToolCall" ? readSkillMcpItemCall(item) : null;
      return call ? [{ identity: item, call }] : [];
    }));
    return previousMatchers.current = new SkillMcpMemoryMatchers(baseMatchers, calls, previousMatchers.current);
  }, [baseMatchers, projection.display.segments]);
  const threadId = projection.thread.id;
  const subagentIdentities = useEqualKept(useMemo(
    () => collectWorkbenchSubagentIdentities(projection.display.segments.flatMap(segment => segment.items)),
    [projection.display.segments],
  ));
  const answerAttachments = useEqualKept(useMemo(
    () => collectAnswerAttachments(projection.display.segments.flatMap(segment => segment.items)),
    [projection.display.segments],
  ), attachments => [...attachments]);
  const scope = useMemo<TranscriptScope>(
    () => ({ agentName, answerAttachments, parentThreadId, relatedThreadsById, subagentIdentities, subagents, threadId }),
    [agentName, answerAttachments, parentThreadId, relatedThreadsById, subagentIdentities, subagents, threadId],
  );
  const gaps = loadHistoryAt ? projection.display.gaps ?? NO_GAPS : NO_GAPS;
  const firstItemId = renderSegments[0]?.items[0]?.id;
  // A stretch ending where a segment starts is drawn before that segment, outside its measured box: far off screen the
  // box keeps the height it last measured, and would give new history no room. The one before the first item sits
  // above the older-history trigger. Turns draw the others between their entries. Several stretches can end at one
  // item once everything loaded between them is hidden.
  const { betweenSegments, historyGaps } = useMemo(() => {
    const segmentStarts = new Set(renderSegments.flatMap(segment => segment.items[0] ? [segment.items[0].id] : []));
    const between = new Map<string, TranscriptHistoryGap[]>();
    const before = new Map<string, TranscriptHistoryGap[]>();
    for (const gap of gaps) {
      if (gap.beforeItemId === firstItemId) continue;
      const owner = segmentStarts.has(gap.beforeItemId) ? between : before;
      owner.set(gap.beforeItemId, [...owner.get(gap.beforeItemId) ?? [], gap]);
    }
    const historyGaps: ThreadHistoryGaps | null = loadHistoryAt
      ? { before, load: async (gapId, place) => { await loadHistoryAt({ gapId, place }); } } : null;
    return { betweenSegments: between, historyGaps };
  }, [firstItemId, gaps, loadHistoryAt, renderSegments]);

  return (
    <ContextualProjectProvider cwd={projection.thread.projectRoot} skillMcpMatchers={skillMcpMatchers ?? undefined}>
    <TranscriptScopeContext.Provider value={scope}>
    <ThreadHistoryGapsContext.Provider value={historyGaps}>
      {gaps.filter(gap => gap.beforeItemId === firstItemId).map(gap => (
        <ThreadHistoryFold
          key={gap.id}
          newerEdgePaged={canLoadPreviousTurn}
          rows={gap.rows}
          onLoad={async (place) => { await loadHistoryAt?.({ gapId: gap.id, place }); }}
        />
      ))}
      {olderHistory}
      {canLoadPreviousTurn ? (
        <div ref={historySentinelRef} className="h-px" aria-hidden="true" />
      ) : null}
      {!renderSegments.length ? (
        <p className="m-0 border-t border-[color-mix(in_srgb,var(--text)_10%,transparent)] py-4 text-[0.92em] leading-[1.6] text-fg/muted">
          No turns were returned for this thread yet.
        </p>
      ) : null}
      {renderSegments.map((segment, index) => {
        const turn = turnsById.get(segment.turnId);
        if (!turn) return null;
        const browseResultEntries = browseResultEntriesByTurnId.get(segment.turnId) ?? EMPTY_BROWSE_RESULT_ENTRIES;
        const hideTopBorder = segment.isFirstForTurn && continuesPreviousTurn(segment, renderSegments[index - 1] ?? null);
        const endsTurn = lastSegmentIndexByTurn.get(segment.turnId) === index;
        return (
          <Fragment key={segment.id}>
            {betweenSegments.get(segment.items[0]?.id ?? "")?.map(gap => (
              <ThreadHistoryFold key={gap.id} rows={gap.rows} onLoad={async (place) => { await loadHistoryAt?.({ gapId: gap.id, place }); }} />
            ))}
            {segment.isFirstForTurn ? (
              <div
                aria-hidden="true"
                className="h-0 w-full"
                data-thread-history-turn-id={segment.turnId}
              />
            ) : null}
            {/* Names every item of the segment, so one whose turn draws no entry at all can still be jumped to. */}
            <ThreadMeasuredContent jumpItemIds={segment.items.map(item => item.id).join(" ")} visibilityRange="nearby">
              <section className={segment.isFirstForTurn
                ? `${hideTopBorder ? "" : "border-t border-[color-mix(in_srgb,var(--text)_10%,transparent)]"} py-3`
                : "pb-3"}
              >
                <ThreadTurnItems
                  browseResultEntries={browseResultEntries}
                  hiddenReasoningStep={hiddenReasoningStep}
                  initialUserItemId={turn.items.find((item) => item.type === "userMessage")?.id ?? null}
                  items={segment.items}
                  itemTimeline={turn.itemTimeline}
                  presentationSource={turn.id === liveTurnId ? presentationSource : null}
                  turnCompletedAt={endsTurn ? turn.completedAt : null}
                  turnId={turn.id}
                  turnStartedAt={turn.startedAt}
                  turnStatus={displayStatus(turn)}
                />
              </section>
            </ThreadMeasuredContent>
          </Fragment>
        );
      })}
    </ThreadHistoryGapsContext.Provider>
    </TranscriptScopeContext.Provider>
    </ContextualProjectProvider>
  );
}
