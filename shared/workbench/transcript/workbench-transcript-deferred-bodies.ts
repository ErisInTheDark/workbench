/*
 * Exports:
 * - TRANSCRIPT_DEFERRED_OUTPUT_CHARS: settled tool output larger than this ships without its output rows.
 * - TRANSCRIPT_REASONING_PREVIEW_CHARS: how much of each settled reasoning section ships before it is opened.
 * - deferWorkbenchTranscriptBodies: slim a snapshot's settled bodies (large tool output left out, long reasoning cut to
 *   previews) and mark those items for hydration; returns the same snapshot when nothing slims.
 */
import type { WorkbenchTranscriptSnapshot } from "../database/transcript/workbench-transcript-contract.ts";

type Rows = WorkbenchTranscriptSnapshot["rows"];

/** Collapsed cards may parse small output; anything larger is a body the user opens. */
export const TRANSCRIPT_DEFERRED_OUTPUT_CHARS = 8_192;
/** Enough for a collapsed row's title line; open-weight models write reasoning orders of magnitude longer. */
export const TRANSCRIPT_REASONING_PREVIEW_CHARS = 240;
/** Marks a cut preview; also keeps a step with a cut title openable, since its row opens only onto a body. */
const PREVIEW_ELLIPSIS = "\n…";

function outputChars(rows: Rows) {
  const chars = new Map<number, number>();
  for (const row of [...rows.threadCallableDynamicContent, ...rows.threadCallableMcpResultContent]) {
    chars.set(row.item_id, (chars.get(row.item_id) ?? 0) + JSON.stringify(row).length);
  }
  return chars;
}

function deferredToolItemIds(rows: Rows) {
  const chars = outputChars(rows);
  return new Set(rows.threadOperationCallableToolSources.flatMap(source =>
    source.state === "completed" && source.error_text === null && source.success !== 0
      && (chars.get(source.item_id) ?? 0) > TRANSCRIPT_DEFERRED_OUTPUT_CHARS ? [source.item_id] : []));
}

/** Streaming reasoning, and reasoning in a turn still running, stay whole: the live status line reads their newest text. */
function previewReasoningItemIds(snapshot: WorkbenchTranscriptSnapshot) {
  const { rows } = snapshot;
  const turnStates = new Map(snapshot.turns.map(turn => [turn.id, turn.state]));
  const itemTurns = new Map(rows.threadItems.map(item => [item.id, item.turn_id]));
  const long = new Set(rows.threadReasoningSections
    .filter(section => section.text.length > TRANSCRIPT_REASONING_PREVIEW_CHARS)
    .map(section => section.item_id));
  return new Set(rows.threadItemReasoning.flatMap(reasoning => {
    const turnState = turnStates.get(itemTurns.get(reasoning.item_id) ?? "");
    return long.has(reasoning.item_id) && reasoning.state !== "streaming"
      && turnState !== "admitted" && turnState !== "inProgress" ? [reasoning.item_id] : [];
  }));
}

export function deferWorkbenchTranscriptBodies(snapshot: WorkbenchTranscriptSnapshot): WorkbenchTranscriptSnapshot {
  const { rows } = snapshot;
  const tools = deferredToolItemIds(rows);
  const reasoning = previewReasoningItemIds(snapshot);
  if (!tools.size && !reasoning.size) return snapshot;
  const deferred = new Set([...(snapshot.deferredItemBodies ?? []).map(body => body.itemId), ...tools, ...reasoning]);
  return {
    ...snapshot,
    deferredItemBodies: [...deferred].map(itemId => ({ itemId })),
    rows: {
      ...rows,
      threadCallableDynamicContent: rows.threadCallableDynamicContent.filter(row => !tools.has(row.item_id)),
      threadCallableMcpResultContent: rows.threadCallableMcpResultContent.filter(row => !tools.has(row.item_id)),
      threadReasoningSections: rows.threadReasoningSections.map(section =>
        reasoning.has(section.item_id) && section.text.length > TRANSCRIPT_REASONING_PREVIEW_CHARS
          ? { ...section, text: section.text.slice(0, TRANSCRIPT_REASONING_PREVIEW_CHARS).trimEnd() + PREVIEW_ELLIPSIS }
          : section),
    },
  };
}
