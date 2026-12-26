/*
 * Exports:
 * - ReplayCut: a replayed transcript at one moment: the thread's started turns, and the visible items of the loaded run
 *   of turns ending at the newest.
 * - default ThreadReplayWindow: deliver one replay subscription's transcript as the app delivers a live one: the newest
 *   rows of credit first, older history on demand, then only what each later moment changed, with settled bodies left
 *   for the browser to ask for.
 */
import type {
  WorkbenchTranscriptItemCursor,
  WorkbenchTranscriptItemEnvelope,
  WorkbenchTranscriptSnapshot,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import {
  createTranscriptLayout,
  createTranscriptLayoutPatch,
  type TranscriptLayout,
  type TranscriptStructureUpdate,
} from "workbench-shared/workbench/transcript/thread-transcript-stream";
import { selectNewestTranscriptRows } from "workbench-shared/workbench/transcript/transcript-row-credit";
import { deferWorkbenchTranscriptBodies } from "workbench-shared/workbench/transcript/workbench-transcript-deferred-bodies";
import {
  compareWorkbenchTranscriptItemCursors,
  composeWorkbenchTranscriptWindow,
} from "workbench-shared/workbench/transcript/workbench-transcript-envelope";
import { projectWorkbenchTranscript } from "workbench-shared/workbench/transcript/workbench-transcript-projection";

type Envelope = WorkbenchTranscriptItemEnvelope;

export interface ReplayCut {
  /** The thread and its started turns as they stood, without items. */
  catalog: WorkbenchTranscriptSnapshot;
  /** Visible items in transcript order. */
  envelopes: readonly Envelope[];
  /** The loaded run reaches the thread's first turn, so nothing older remains to load. */
  complete: boolean;
}

const itemType = (envelope: Envelope) => envelope.snapshot.rows.threadItems[0]?.type ?? "unknown";

/** The position of the first envelope at or after `cursor`. */
function firstFrom(envelopes: readonly Envelope[], cursor: WorkbenchTranscriptItemCursor) {
  let low = 0;
  let high = envelopes.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (compareWorkbenchTranscriptItemCursors(envelopes[middle].cursor, cursor) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

export default class ThreadReplayWindow {
  /** The oldest delivered item; null before the first delivery. */
  #oldest: WorkbenchTranscriptItemCursor | null = null;
  /** Each delivered item as last sent, to send only what a moment changed. */
  #published = new Map<string, Envelope>();
  #turns = "";
  #hasPrevious = false;
  #layout: TranscriptLayout | null = null;

  /** The first delivery: the newest `rowCredit` rows of the cut. */
  reset(cut: ReplayCut, rowCredit: number): TranscriptStructureUpdate {
    const start = selectNewestTranscriptRows(cut.envelopes.map(itemType), rowCredit);
    this.#oldest = cut.envelopes[start]?.cursor ?? null;
    this.#published.clear();
    this.#turns = "";
    this.#layout = null;
    return this.#publish(cut, true)!;
  }

  /** The turn index older history is read before. */
  get oldestTurnIndex() { return this.#oldest?.turnIndex ?? null; }

  /** History older than everything delivered, `rowCredit` rows of it. */
  older(cut: ReplayCut, rowCredit: number) {
    const before = this.#oldest ? cut.envelopes.slice(0, firstFrom(cut.envelopes, this.#oldest)) : [];
    const loaded = new Set(this.#loadedTurns(cut).map(turn => turn.id));
    if (before.length) this.#oldest = before[selectNewestTranscriptRows(before.map(itemType), rowCredit)]?.cursor ?? this.#oldest;
    const update = this.#publish(cut, false);
    return { update, loadedTurnIds: this.#loadedTurns(cut).map(turn => turn.id).filter(id => !loaded.has(id)) };
  }

  /** What changed since the last delivery, or null when nothing did. */
  advance(cut: ReplayCut) {
    return this.#publish(cut, false);
  }

  /** Delivered items' bodies, whole. */
  bodies(cut: ReplayCut, itemIds: readonly string[]): WorkbenchTranscriptSnapshot {
    const envelopes = itemIds.flatMap(id => this.#published.get(id) ?? []);
    return { ...composeWorkbenchTranscriptWindow(cut.catalog, envelopes, { hasPreviousItems: false }),
      loadedTurnIds: [...new Set(envelopes.flatMap(envelope => envelope.snapshot.loadedTurnIds))] };
  }

  /** Turns from the oldest delivered item's on, so a turn that has only begun still shows. */
  #loadedTurns(cut: ReplayCut) {
    const newest = cut.catalog.turns.at(-1)?.turn_index ?? 0;
    const from = this.#oldest?.turnIndex ?? newest;
    return cut.catalog.turns.filter(turn => turn.turn_index >= from);
  }

  #publish(cut: ReplayCut, reset: boolean): TranscriptStructureUpdate | null {
    const start = this.#oldest ? firstFrom(cut.envelopes, this.#oldest) : cut.envelopes.length;
    const range = cut.envelopes.slice(start);
    const hasPrevious = start > 0 || !cut.complete;
    const loaded = this.#loadedTurns(cut);
    const firstLoaded = loaded[0]?.turn_index ?? Infinity;
    // The browser pages older history from the turn just before what it holds.
    const anchor = cut.catalog.turns.filter(turn => turn.turn_index < firstLoaded).at(-1);
    const turns = anchor ? [anchor, ...loaded] : loaded;
    const turnsText = JSON.stringify(turns);
    // Settled items keep their envelope between moments, so only live and newly settled ones are compared in full.
    const changed = range.filter(envelope => {
      const sent = this.#published.get(envelope.itemId);
      return sent !== envelope && (!sent || JSON.stringify(sent.snapshot.rows) !== JSON.stringify(envelope.snapshot.rows));
    });
    const rangeIds = new Set(range.map(envelope => envelope.itemId));
    const removedItemIds = [...this.#published.keys()].filter(id => !rangeIds.has(id));
    if (!reset && !changed.length && !removedItemIds.length && turnsText === this.#turns && hasPrevious === this.#hasPrevious) return null;

    const window = (members: readonly Envelope[]) => ({
      ...composeWorkbenchTranscriptWindow({ ...cut.catalog, turns }, members, { hasPreviousItems: hasPrevious }),
      loadedTurnIds: loaded.map(turn => turn.id),
    });
    const projection = projectWorkbenchTranscript(window(range));
    if (!projection.success) throw new Error("The replayed transcript could not be projected.");
    const layout = createTranscriptLayout(projection.data);
    const patch = createTranscriptLayoutPatch(reset ? null : this.#layout, layout);
    this.#layout = layout;
    this.#turns = turnsText;
    this.#hasPrevious = hasPrevious;
    for (const id of removedItemIds) this.#published.delete(id);
    for (const envelope of range) this.#published.set(envelope.itemId, envelope);
    return { kind: "structure", reset, snapshot: deferWorkbenchTranscriptBodies(window(changed)), removedItemIds, layout: patch, hasPreviousTurns: hasPrevious };
  }
}
