/*
 * Exports:
 * - default WorkbenchDeliveredTranscriptWindow: own one browser subscription's delivered transcript items, turns, layout and
 *   the ranges of history they cover, with the unread stretches between them drawn as sized gaps; rebase daemon reads and
 *   live changes into incremental browser structure updates, and serve daemon-deferred bodies of delivered items when the
 *   browser opens them.
 */
import {
  emptyTranscriptSnapshotRows,
  type WorkbenchTranscriptItemCursor,
  type WorkbenchTranscriptItemEnvelope,
  type WorkbenchTranscriptItemSpan,
  type WorkbenchTranscriptPrefetchResult,
  type WorkbenchTranscriptSnapshot,
  type WorkbenchTranscriptTurnExtent,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import { countTranscriptRows } from "workbench-shared/workbench/transcript/transcript-row-credit";
import {
  addTranscriptRangeRead, fitTranscriptRanges, listTranscriptUnreadStretches, placeInTranscriptStretch,
  type TranscriptDeliveredRange, type TranscriptRangeRead, type TranscriptUnreadStretch,
} from "./transcript-delivered-ranges";
import {
  compareWorkbenchTranscriptItemCursors,
  composeWorkbenchTranscriptWindow,
  splitWorkbenchTranscriptSnapshot,
} from "workbench-shared/workbench/transcript/workbench-transcript-envelope";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import { planCanonicalTranscriptDisplay } from "workbench-shared/workbench/transcript/thread-transcript-display-planner";
import {
  projectWorkbenchTranscript,
  type WorkbenchProjectedTranscriptItem,
  type WorkbenchTranscriptProjection,
} from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import {
  applyTranscriptStructure,
  createTranscriptLayoutPatch,
  type TranscriptLayout,
  type TranscriptStructureUpdate,
} from "workbench-shared/workbench/transcript/thread-transcript-stream";

type Turn = WorkbenchTranscriptSnapshot["turns"][number];

function signature({ snapshot }: WorkbenchTranscriptItemEnvelope) {
  return JSON.stringify([snapshot.rows, snapshot.approvalOutcomes ?? [], snapshot.expiredItemPayloads ?? []]);
}

/**
 * The browser reads turn rows only for loaded turns, the one just before them (the older-turn anchor and paging boundary)
 * and the newest turn (the thread's cwd); every other turn stays in the reservoir until a page loads it.
 */
function browserTurns(turns: readonly Turn[], loaded: ReadonlySet<string>) {
  const ordered = [...turns].sort((left, right) => left.turn_index - right.turn_index);
  const kept = new Set(loaded);
  const first = ordered.findIndex(turn => loaded.has(turn.id));
  if (first > 0) kept.add(ordered[first - 1]!.id);
  const newest = ordered.at(-1);
  if (newest) kept.add(newest.id);
  return turns.filter(turn => kept.has(turn.id));
}

/** The browser reads source aliases only to mark items whose every alias is provisional; an item without any reads as stable. */
function withoutStableAliases(snapshot: WorkbenchTranscriptSnapshot): WorkbenchTranscriptSnapshot {
  const aliases = snapshot.rows.itemSourceAliases;
  if (!aliases.length) return snapshot;
  const stable = new Set(aliases.flatMap(alias => alias.source_kind === "provisional" ? [] : [alias.item_identity_id]));
  const marked = new Set<string>();
  const itemSourceAliases = aliases.filter(alias => {
    if (stable.has(alias.item_identity_id) || marked.has(alias.item_identity_id)) return false;
    marked.add(alias.item_identity_id);
    return true;
  });
  return itemSourceAliases.length === aliases.length ? snapshot : { ...snapshot, rows: { ...snapshot.rows, itemSourceAliases } };
}
/**
 * Named by its older end alone: history loading into a stretch leaves its older part the same gap, so the browser
 * keeps that gap's element, and the reader's place in it, while the gap shrinks.
 */
function gapIdOf(stretch: TranscriptUnreadStretch) {
  return `after:${stretch.after?.itemId ?? ""}`;
}

interface DeliveredRoot {
  cursor: WorkbenchTranscriptItemCursor;
  turnId: string;
  /** Stored item type, for row credit. */
  type: string;
}

/** Bounds of the daemon read a delivery came from; the oldest range's older side when absent. */
type DeliveryBounds = Pick<TranscriptRangeRead, "after" | "before">;

/** Rows an unread item is assumed to draw until this window has delivered enough to measure its own share. */
const DEFAULT_ROWS_PER_ITEM = 0.3;

export default class WorkbenchDeliveredTranscriptWindow {
  #thread: WorkbenchTranscriptSnapshot["thread"] | null = null;
  #projection: WorkbenchTranscriptProjection | null = null;
  #layout: TranscriptLayout | null = null;
  readonly #roots = new Map<string, DeliveredRoot>();
  /** Last delivered rows per item, so daemon baselines that replay unchanged items publish nothing. */
  readonly #signatures = new Map<string, string>();
  readonly #turns = new Map<string, Turn>();
  readonly #loadedTurns = new Set<string>();
  /** Delivered runs, oldest first, each with nothing unread inside; the newest one holds the live end. */
  #ranges: TranscriptDeliveredRange[] = [];
  /** No history remains before the oldest range. */
  #reachedStart = false;
  /** Every turn's size, once the daemon gave it; unread stretches draw as gaps only when sized. */
  #extents: readonly WorkbenchTranscriptTurnExtent[] | null = null;
  /** Fixed at the first sized gap, so gaps keep their height while more history loads. */
  #rowsPerItem: number | null = null;
  /** No history existed when delivery began, so the daemon's first live baseline is the whole window. */
  #awaitingLiveBaseline = false;

  get published() {
    return this.#projection !== null;
  }

  /** Live changes can be rebased: a baseline was delivered, or an empty thread waits for its first live one. */
  get acceptsLive() {
    return this.#projection !== null || this.#awaitingLiveBaseline;
  }

  get loadedTurnIds(): readonly string[] {
    return this.#layout?.turns ?? [];
  }

  delivers(itemId: string) {
    return this.#roots.has(itemId);
  }

  loadsTurn(turnId: string) {
    return this.#loadedTurns.has(turnId);
  }

  clear() {
    this.#thread = null;
    this.#projection = null;
    this.#layout = null;
    this.#roots.clear();
    this.#signatures.clear();
    this.#turns.clear();
    this.#loadedTurns.clear();
    this.#ranges = [];
    this.#reachedStart = false;
    this.#extents = null;
    this.#rowsPerItem = null;
    this.#awaitingLiveBaseline = false;
  }

  /** The thread has no transcript yet; its first live baseline becomes the browser baseline. */
  awaitLiveBaseline() {
    this.clear();
    this.#reachedStart = true;
    this.#awaitingLiveBaseline = true;
  }

  /** The oldest delivered item: history older than it continues the oldest range. */
  get oldestCursor(): WorkbenchTranscriptItemCursor | null {
    return this.#ranges[0]?.first ?? null;
  }

  /** Whether unread stretches can be sized, and so drawn and read as gaps. */
  get sized() {
    return this.#extents !== null;
  }

  /** Every turn's size from the daemon; unread stretches start drawing as gaps. */
  size(extents: readonly WorkbenchTranscriptTurnExtent[]): TranscriptStructureUpdate | null {
    this.#extents = extents;
    return this.#projection ? this.#republish() : null;
  }

  /** The daemon read that loads history at a place in one gap; null when the gap no longer exists. */
  gapRead(gapId: string, place: number): WorkbenchTranscriptItemSpan | null {
    const stretch = this.#stretches().find(candidate => gapIdOf(candidate) === gapId);
    if (!stretch) return null;
    const bounds = { ...(stretch.after ? { after: stretch.after } : {}), before: stretch.before };
    // An edge continues the range beside it, so the read proves where that range now ends.
    if (place >= 1) return bounds;
    if (place <= 0 && stretch.after) return { ...bounds, walk: "newer" };
    return { ...bounds, around: placeInTranscriptStretch(stretch, this.#extents ?? [], place) };
  }

  /**
   * Items from one daemon read. Without bounds they continue the oldest range towards the thread's start. The first
   * delivery becomes the browser baseline.
   */
  deliver(result: WorkbenchTranscriptPrefetchResult, bounds?: DeliveryBounds): TranscriptStructureUpdate | null {
    const read: TranscriptRangeRead = {
      ...(bounds ?? (this.#ranges[0] ? { before: this.#ranges[0].first } : {})),
      first: result.envelopes[0]?.cursor, last: result.envelopes.at(-1)?.cursor,
      hasMore: result.hasMore, hasNewer: result.hasNewer ?? false,
    };
    if (!result.catalog) {
      if (!this.#projection) {
        this.awaitLiveBaseline();
        return null;
      }
      if (result.envelopes.length) throw new Error("Transcript item delivery is missing its catalogue.");
      return this.#learn(read) ? this.#republish() : null;
    }
    this.#awaitingLiveBaseline = false;
    const fresh = result.envelopes.filter(envelope => !this.#roots.has(envelope.itemId));
    if (!this.#projection || !this.#thread) {
      this.#thread = result.catalog.thread;
      this.#signatures.clear();
      this.#remember(fresh);
      this.#reachedStart = !result.hasMore;
      const loaded = new Set(fresh.flatMap(envelope => envelope.snapshot.loadedTurnIds));
      return this.#apply(composeWorkbenchTranscriptWindow({ ...result.catalog, turns: browserTurns(result.catalog.turns, loaded) }, fresh, {
        hasPreviousItems: result.hasMore,
      }), [], true);
    }
    this.#remember(fresh);
    const learned = this.#learn(read);
    if (!fresh.length) return learned ? this.#republish() : null;
    // Reservoir catalogues can predate live state: live turns, thread and held steers stay authoritative.
    // A page carries its own turns and its new older-turn anchor; the browser already holds the rest it reads.
    const pageTurnIds = new Set(fresh.flatMap(envelope => envelope.snapshot.loadedTurnIds));
    const catalog: WorkbenchTranscriptSnapshot = {
      ...result.catalog,
      rows: emptyTranscriptSnapshotRows(),
      thread: this.#thread,
      turns: browserTurns(result.catalog.turns, pageTurnIds)
        .filter(turn => pageTurnIds.has(turn.id) || !this.#turns.has(turn.id))
        .map(turn => this.#turns.get(turn.id) ?? turn),
    };
    return this.#apply(composeWorkbenchTranscriptWindow(catalog, fresh, {
      hasPreviousItems: result.hasMore,
    }), [], false);
  }

  /** Daemon live structure. Baselines merge too: provider omission is not deletion. */
  receive(snapshot: WorkbenchTranscriptSnapshot, removedItemIds: readonly string[]): TranscriptStructureUpdate | null {
    if (!this.#projection) {
      if (!this.#awaitingLiveBaseline) return null;
      this.#awaitingLiveBaseline = false;
      this.#thread = snapshot.thread;
      this.#signatures.clear();
      this.#remember(splitWorkbenchTranscriptSnapshot(snapshot).envelopes);
      return this.#apply(snapshot, [], true);
    }
    const reachedStart = this.#reachedStart;
    const first = this.#ranges[0]?.first;
    if (first && snapshot.rows.threadItems.some(item => {
      const turn = snapshot.turns.find(turn => turn.id === item.turn_id) ?? this.#turns.get(item.turn_id);
      return turn && compareWorkbenchTranscriptItemCursors({
        itemId: item.public_id, itemPosition: item.item_position, turnIndex: turn.turn_index,
      }, first) < 0;
    })) this.#reachedStart = false;
    const bounded = this.#bound(snapshot);
    const removed = removedItemIds.filter(id => this.#roots.has(id));
    const unchangedItems = snapshot.rows.threadItems.length > 0 && bounded.rows.threadItems.length === 0
      && areDeeplyEqual(snapshot.thread, this.#thread)
      && snapshot.turns.every(turn => areDeeplyEqual(turn, this.#turns.get(turn.id) ?? turn));
    if (!removed.length && reachedStart === this.#reachedStart && (unchangedItems || this.#unchanged(bounded))) return null;
    this.#thread = snapshot.thread;
    return this.#apply(bounded, removed, false);
  }

  #remember(envelopes: readonly WorkbenchTranscriptItemEnvelope[]) {
    for (const envelope of envelopes) this.#signatures.set(envelope.itemId, signature(envelope));
  }

  /** Complete rows for delivered items, read from their daemon; ids this window never delivered fail. */
  async bodies(
    itemIds: readonly string[],
    read: (itemIds: readonly string[]) => Promise<WorkbenchTranscriptSnapshot>,
  ): Promise<WorkbenchTranscriptSnapshot> {
    if (!this.#thread) throw new Error("Transcript delivery has not started.");
    const undelivered = itemIds.find(itemId => !this.#roots.has(itemId));
    if (undelivered !== undefined) throw new Error(`Transcript item ${undelivered.slice(0, 80)} was not delivered.`);
    return withoutStableAliases(await read(itemIds));
  }

  /** Same rule as the daemon live view: item-free changes matter when they carry turn, approval or thread facts. */
  #unchanged(snapshot: WorkbenchTranscriptSnapshot) {
    return snapshot.rows.threadItems.length === 0
      && snapshot.turns.length === 0
      && !snapshot.approvalOutcomes?.length
      && areDeeplyEqual(snapshot.thread, this.#thread);
  }

  /** A read's run and proofs join the ranges; true when the ranges or the thread's known start changed. */
  #learn(read: TranscriptRangeRead) {
    const ranges = addTranscriptRangeRead(this.#ranges, read);
    const reachedStart = this.#reachedStart || (!read.after && !read.hasMore);
    const changed = reachedStart !== this.#reachedStart || !areDeeplyEqual(ranges, this.#ranges);
    this.#ranges = ranges;
    this.#reachedStart = reachedStart;
    return changed;
  }

  /** Publishes layout and boundary changes that carry no rows. */
  #republish() {
    return this.#apply({
      hasPreviousTurns: !this.#reachedStart, loadedTurnIds: [], rows: emptyTranscriptSnapshotRows(), thread: this.#thread!, turns: [],
    }, [], false);
  }

  #stretches() {
    return this.#extents ? listTranscriptUnreadStretches(this.#ranges, this.#extents, this.#reachedStart) : [];
  }

  /** Keeps changed items inside a delivered range or past the live end; baselines replaying delivered rows publish nothing. */
  #bound(snapshot: WorkbenchTranscriptSnapshot) {
    if (!snapshot.rows.threadItems.length) return snapshot;
    const newest = this.#ranges.at(-1)?.last;
    const unread = (cursor: WorkbenchTranscriptItemCursor) => newest !== undefined
      && compareWorkbenchTranscriptItemCursors(cursor, newest) <= 0
      && !this.#ranges.some(range => compareWorkbenchTranscriptItemCursors(cursor, range.first) >= 0
        && compareWorkbenchTranscriptItemCursors(cursor, range.last) <= 0);
    const partition = splitWorkbenchTranscriptSnapshot(snapshot);
    const changed = partition.envelopes.filter(envelope => {
      if (!this.#roots.has(envelope.itemId) && unread(envelope.cursor)) return false;
      const next = signature(envelope);
      if (this.#signatures.get(envelope.itemId) === next) return false;
      this.#signatures.set(envelope.itemId, next);
      return true;
    });
    if (changed.length === partition.envelopes.length) return snapshot;
    return {
      ...composeWorkbenchTranscriptWindow(partition.catalog, changed, { hasPreviousItems: snapshot.hasPreviousTurns }),
      // Touched turns stay touched even when their changed items fall outside the window.
      loadedTurnIds: snapshot.loadedTurnIds,
    };
  }

  #apply(source: WorkbenchTranscriptSnapshot, removed: readonly string[], reset: boolean): TranscriptStructureUpdate {
    const snapshot = withoutStableAliases(source);
    const incoming = projectWorkbenchTranscript(snapshot);
    if (!incoming.success) {
      const issue = incoming.issues[0];
      throw new Error(`Delivered transcript rows could not be projected: ${issue?.code ?? "unknown"} in ${issue?.table ?? "unknown"}.`);
    }
    if (reset) {
      this.#roots.clear();
      this.#loadedTurns.clear();
    }
    for (const turn of snapshot.turns) this.#turns.set(turn.id, turn);
    for (const id of removed) {
      this.#roots.delete(id);
      this.#signatures.delete(id);
    }
    const newestLoaded = Math.max(-1, ...[...this.#loadedTurns].map(id => this.#turns.get(id)?.turn_index ?? -1));
    for (const root of snapshot.rows.threadItems) {
      const turn = this.#turns.get(root.turn_id);
      if (!turn) throw new Error(`Delivered transcript item ${root.public_id} references missing turn ${root.turn_id}.`);
      this.#roots.set(root.public_id, {
        cursor: { itemId: root.public_id, itemPosition: root.item_position, turnIndex: turn.turn_index },
        turnId: root.turn_id,
        type: root.type,
      });
      this.#loadedTurns.add(root.turn_id);
    }
    // A new live turn may arrive before its first item.
    for (const turnId of snapshot.loadedTurnIds) {
      if ((this.#turns.get(turnId)?.turn_index ?? -1) > newestLoaded) this.#loadedTurns.add(turnId);
    }
    const roots = [...this.#roots.entries()]
      .sort(([, left], [, right]) => compareWorkbenchTranscriptItemCursors(left.cursor, right.cursor));
    this.#ranges = fitTranscriptRanges(reset ? [] : this.#ranges, roots.map(([, root]) => root.cursor));
    const stretches = this.#stretches();
    if (stretches.length) {
      this.#rowsPerItem ??= roots.length ? countTranscriptRows(roots.map(([, root]) => root.type)) / roots.length : DEFAULT_ROWS_PER_ITEM;
    }
    const rowsPerItem = this.#rowsPerItem ?? DEFAULT_ROWS_PER_ITEM;
    const payloads = new Map<string, WorkbenchProjectedTranscriptItem>();
    for (const turn of reset ? [] : this.#projection?.turns ?? []) for (const item of turn.items) payloads.set(item.id, item);
    for (const turn of incoming.data.turns) for (const item of turn.items) payloads.set(item.id, item);
    const turns = [...this.#turns.values()].sort((left, right) => left.turn_index - right.turn_index);
    const loadedTurns = turns.filter(turn => this.#loadedTurns.has(turn.id));
    const display = planCanonicalTranscriptDisplay({
      turns: loadedTurns.map(turn => ({ turnId: turn.id, turnIndex: turn.turn_index })),
      items: roots.map(([itemId, root], itemIndex) => {
        const payload = payloads.get(itemId);
        if (!payload) throw new Error(`Delivered transcript item ${itemId} has no projected payload.`);
        return { itemId, turnId: root.turnId, itemIndex, payload };
      }),
    });
    let offset = 0;
    const layout: TranscriptLayout = {
      turns: loadedTurns.map(turn => turn.id),
      history: turns.map(turn => turn.id),
      items: display.orderedItems.map(({ itemId, itemIndex, turnId }) => ({ itemId, itemIndex, turnId })),
      segments: display.segments.map(({ items, ...segment }) => {
        const result = { ...segment, offset, count: items.length };
        offset += items.length;
        return result;
      }),
      // An unread stretch always keeps some room: resting in it is what proves whether anything is there.
      ...(stretches.length ? { gaps: stretches.map(stretch => ({
        id: gapIdOf(stretch), beforeItemId: stretch.before.itemId, rows: Math.max(1, Math.round(stretch.items * rowsPerItem)),
      })) } : {}),
    };
    const update: TranscriptStructureUpdate = {
      kind: "structure",
      reset,
      snapshot,
      removedItemIds: [...removed],
      layout: createTranscriptLayoutPatch(reset ? null : this.#layout, layout),
      hasPreviousTurns: !this.#reachedStart,
    };
    this.#projection = applyTranscriptStructure(reset ? null : this.#projection, update, layout);
    this.#layout = layout;
    return update;
  }
}
