/*
 * Exports:
 * - TranscriptReplayText: one live item's streaming text field and the whole text it ends with.
 * - ReplayItem: one stored item: its envelope, when it started and stopped changing, and its streaming texts.
 * - ReplayTurn: one stored turn's items in transcript order, with every moment the turn changes at.
 * - replayTurnStart: when a turn began.
 * - replayItemEnd: when an item stopped changing, never after its turn ended.
 * - replayTurnsOf: split a transcript read into its loaded turns, once.
 * - replayTurnCut: one turn as it stood at a moment: nothing before it started, unfinished items live with their text
 *   emptied and results held back, its stored items as-is once it ended.
 * - replayTurnTexts: the streaming text of one turn's items live at a moment.
 * - shiftReplayTurn, shiftReplayEnvelope: move stored times, so a replayed moment reads as now.
 */
import type {
  WorkbenchTranscriptItemEnvelope,
  WorkbenchTranscriptSnapshot,
  WorkbenchTranscriptSnapshotRows,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import type { TranscriptTextField } from "workbench-shared/workbench/transcript/thread-transcript-stream";
import { splitWorkbenchTranscriptSnapshot } from "workbench-shared/workbench/transcript/workbench-transcript-envelope";

type Rows = WorkbenchTranscriptSnapshotRows;
type Turn = WorkbenchTranscriptSnapshot["turns"][number];
type Item = Rows["threadItems"][number];
type Envelope = WorkbenchTranscriptItemEnvelope;

export interface TranscriptReplayText {
  turnId: string;
  itemId: string;
  field: TranscriptTextField;
  index: number | null;
  text: string;
  /** How far through its stored lifetime the item is at that moment, 0 to 1. */
  progress: number;
}

export interface ReplayItem {
  envelope: Envelope;
  start: number;
  end: number;
  type: Item["type"];
  texts: readonly { field: TranscriptTextField; index: number | null; text: string }[];
}

export interface ReplayTurn {
  turn: Turn;
  items: readonly ReplayItem[];
  /** Every moment the turn changes at, oldest first. */
  moments: readonly number[];
}

export const replayTurnStart = (turn: Turn) => turn.started_at ?? turn.created_at;

/**
 * Later writes (an expiry tombstone, a backfill) are not what the user watched, so an item stops changing by its turn's
 * end at the latest.
 */
export function replayItemEnd(item: Pick<Item, "updated_at">, turn: Turn) {
  return turn.ended_at === null ? item.updated_at : Math.min(item.updated_at, turn.ended_at);
}

/** Rows that read as unfinished while their item runs; tables left out stay as stored. */
const LIVE_ROWS: { [Name in keyof Rows]?: (rows: Rows[Name]) => Rows[Name] } = {
  threadItemAssistantMessages: rows => rows.map(row => ({ ...row, state: "streaming", text: "" })),
  threadItemReasoning: rows => rows.map(row => ({ ...row, state: "streaming" })),
  threadReasoningSections: () => [],
  threadOperationProcessSources: rows => rows.map(row => ({
    ...row, state: "inProgress", output_text: "", exit_code: null, duration_ms: null, error_text: null,
  })),
  threadOperationToolSources: rows => rows.map(row => ({ ...row, state: "inProgress", duration_ms: null })),
  threadOperationCallableToolSources: rows => rows.map(row => ({ ...row, state: "inProgress", error_text: null })),
  threadCallableMcpResults: () => [],
  threadCallableMcpResultContent: () => [],
  threadOperationCollaborationToolSources: rows => rows.map(row => ({ ...row, state: "inProgress" })),
  threadItemFileChanges: rows => rows.map(row => ({ ...row, state: "inProgress", error_text: null, workbench_failure_kind: null })),
  threadItemWebSearches: rows => rows.map(row => ({ ...row, state: "inProgress" })),
  threadWebSearchResults: () => [],
  threadItemContextCompactions: rows => rows.map(row => ({ ...row, state: "inProgress" })),
  threadBrowseEntries: () => [],
  threadItemTimelines: rows => rows.map(row => ({ ...row, completed_at: null })),
};

function liveEnvelope(envelope: Envelope): Envelope {
  const rows = { ...envelope.snapshot.rows };
  for (const name of Object.keys(LIVE_ROWS) as (keyof Rows)[]) {
    const live = LIVE_ROWS[name] as ((value: Rows[typeof name]) => Rows[typeof name]) | undefined;
    if (live) (rows as Record<keyof Rows, unknown>)[name] = live(rows[name]);
  }
  return { ...envelope, snapshot: { ...envelope.snapshot, rows, approvalOutcomes: [], expiredItemPayloads: [] } };
}

function itemTexts({ snapshot: { rows } }: Envelope): ReplayItem["texts"] {
  return [
    ...rows.threadItemAssistantMessages.flatMap(row => row.text ? [{ field: "agentMessageText" as const, index: null, text: row.text }] : []),
    ...rows.threadReasoningSections.flatMap(row => row.text ? [{ field: "reasoningSummary" as const, index: row.section_index, text: row.text }] : []),
    ...rows.threadOperationProcessSources.flatMap(row => row.output_text ? [{ field: "commandExecutionOutput" as const, index: null, text: row.output_text }] : []),
  ];
}

export function replayTurnsOf(snapshot: WorkbenchTranscriptSnapshot): ReplayTurn[] {
  const turns = new Map(snapshot.turns.map(turn => [turn.id, turn]));
  const items = new Map(snapshot.loadedTurnIds.map(id => [id, [] as ReplayItem[]]));
  for (const envelope of splitWorkbenchTranscriptSnapshot(snapshot).envelopes) {
    const item = envelope.snapshot.rows.threadItems[0];
    const turn = item && turns.get(item.turn_id);
    const members = item && items.get(item.turn_id);
    if (!item || !turn || !members) continue;
    members.push({ envelope, start: item.created_at, end: replayItemEnd(item, turn), type: item.type, texts: itemTexts(envelope) });
  }
  return [...items].flatMap(([id, members]) => {
    const turn = turns.get(id);
    if (!turn) return [];
    const moments = new Set([replayTurnStart(turn), ...turn.ended_at === null ? [] : [turn.ended_at]]);
    for (const member of members) moments.add(member.start).add(member.end);
    return [{ turn, items: members, moments: [...moments].sort((left, right) => left - right) }];
  });
}

/** Questionnaire answers land when the user answered; until then the call that asked stands alone, as it did live. */
const APPEARS_AT_END: ReadonlySet<Item["type"]> = new Set(["questionnaire"]);

/** Null before the turn started; `open` while it had not ended at that moment. */
export function replayTurnCut({ turn, items }: ReplayTurn, at: number): { turn: Turn; envelopes: Envelope[]; open: boolean } | null {
  if (replayTurnStart(turn) > at) return null;
  if (turn.ended_at !== null && turn.ended_at <= at) return { turn, envelopes: items.map(item => item.envelope), open: false };
  return {
    turn: turn.ended_at === null ? turn : { ...turn, state: "inProgress", ended_at: null, duration_ms: null },
    envelopes: items.flatMap(item => {
      if (item.start > at) return [];
      if (item.end <= at) return [item.envelope];
      return APPEARS_AT_END.has(item.type) ? [] : [liveEnvelope(item.envelope)];
    }),
    open: true,
  };
}

export function replayTurnTexts({ turn, items }: ReplayTurn, at: number): TranscriptReplayText[] {
  if (replayTurnStart(turn) > at) return [];
  return items.flatMap(item => item.start > at || item.end <= at ? [] : item.texts.map(text => ({
    ...text, turnId: turn.id, itemId: item.envelope.itemId, progress: (at - item.start) / Math.max(1, item.end - item.start),
  })));
}

const moved = (value: number | null, shift: number) => value === null ? null : value + shift;

export function shiftReplayTurn(turn: Turn, shift: number): Turn {
  if (!shift) return turn;
  return { ...turn, created_at: turn.created_at + shift, started_at: moved(turn.started_at, shift), ended_at: moved(turn.ended_at, shift) };
}

export function shiftReplayEnvelope(envelope: Envelope, shift: number): Envelope {
  if (!shift) return envelope;
  const rows = envelope.snapshot.rows;
  return { ...envelope, snapshot: { ...envelope.snapshot, rows: {
    ...rows,
    threadItems: rows.threadItems.map(item => ({ ...item, created_at: item.created_at + shift, updated_at: item.updated_at + shift })),
    threadItemTimelines: rows.threadItemTimelines.map(row => ({
      ...row, first_seen_at: moved(row.first_seen_at, shift), last_seen_at: moved(row.last_seen_at, shift),
      started_at: moved(row.started_at, shift), completed_at: moved(row.completed_at, shift),
    })),
  } } };
}
