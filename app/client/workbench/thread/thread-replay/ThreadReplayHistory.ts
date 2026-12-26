/*
 * Exports:
 * - ReplayHistoryTurn: one loaded turn: its replay items and moments, Workbench calls, held steers and row count.
 * - default ThreadReplayHistory: own which of a stored thread's turns a replay holds: read them in batches through the
 *   normal transcript read by turn id, share reads already in flight, and split each turn once.
 */
import type {
  WorkbenchTranscriptSnapshot,
  WorkbenchTranscriptSnapshotRows,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import { countTranscriptRows } from "workbench-shared/workbench/transcript/transcript-row-credit";
import { readReplayCalls, type ReplayCall } from "./thread-replay-status";
import { replayTurnsOf, type ReplayTurn } from "./transcript-replay";

type Rows = WorkbenchTranscriptSnapshotRows;
type Turn = WorkbenchTranscriptSnapshot["turns"][number];

export interface ReplayHistoryTurn extends ReplayTurn {
  calls: readonly ReplayCall[];
  heldSteers: Rows["threadHeldSteers"];
  heldSteerParts: Rows["threadHeldSteerParts"];
  /** Visible transcript rows, as row credit counts them. */
  rows: number;
}

/** Turns per read. */
const BATCH = 8;

export default class ThreadReplayHistory {
  /** The thread as its first read described it; `turns` holds every turn, oldest first. */
  readonly catalog: WorkbenchTranscriptSnapshot;
  readonly #read: (turnIds: string[]) => Promise<WorkbenchTranscriptSnapshot | null>;
  readonly #indexes: ReadonlyMap<string, number>;
  readonly #loaded = new Map<number, ReplayHistoryTurn>();
  readonly #reading = new Map<number, Promise<void>>();
  readonly #listeners = new Set<() => void>();

  /** `catalog` is any read of the thread: its `turns` is the whole turn list, and the turns it loaded are kept. */
  constructor(catalog: WorkbenchTranscriptSnapshot, read: (turnIds: string[]) => Promise<WorkbenchTranscriptSnapshot | null>) {
    const turns = [...catalog.turns].sort((left, right) => left.turn_index - right.turn_index);
    this.catalog = { ...catalog, turns };
    this.#read = read;
    this.#indexes = new Map(turns.map((turn, index) => [turn.id, index]));
    this.#add(catalog);
  }

  get turns(): readonly Turn[] { return this.catalog.turns; }

  /** The loaded turn at that position of `turns`. */
  at(index: number) { return this.#loaded.get(index); }

  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Loads those positions of `turns`; rejects when a read fails. */
  ensure(indexes: readonly number[]): Promise<void> {
    const missing = [...new Set(indexes)].filter(index => index >= 0 && index < this.turns.length
      && !this.#loaded.has(index) && !this.#reading.has(index)).sort((left, right) => left - right);
    for (let start = 0; start < missing.length; start += BATCH) {
      const batch = missing.slice(start, start + BATCH);
      const turnIds = batch.map(index => this.turns[index]!.id);
      const reading = this.#read(turnIds).then(snapshot => {
        if (!snapshot) throw new Error("The thread's turns could not be read.");
        this.#add(snapshot);
      }).finally(() => { for (const index of batch) this.#reading.delete(index); });
      for (const index of batch) this.#reading.set(index, reading);
    }
    return Promise.all(indexes.flatMap(index => this.#reading.get(index) ?? [])).then(() => undefined);
  }

  /** Loads the turn at `index` and older ones until they hold `rowCredit` rows or the thread's start. */
  async ensureHistory(index: number, rowCredit: number) {
    if (index < 0) return;
    await this.ensure([index]);
    let rows = this.#loaded.get(index)?.rows ?? 0;
    for (let from = index; rows < rowCredit && from > 0; from -= BATCH) {
      const batch = Array.from({ length: Math.min(BATCH, from) }, (_, offset) => from - 1 - offset);
      await this.ensure(batch);
      for (const older of batch) rows += this.#loaded.get(older)?.rows ?? 0;
    }
  }

  #add(snapshot: WorkbenchTranscriptSnapshot) {
    // Each read answers with the whole turn list; the first one's records keep every replay time consistent.
    const read = { ...snapshot, turns: this.catalog.turns };
    const calls = Map.groupBy(readReplayCalls(read), call => call.turnId);
    let added = false;
    for (const turn of replayTurnsOf(read)) {
      const index = this.#indexes.get(turn.turn.id);
      if (index === undefined || this.#loaded.has(index)) continue;
      const heldSteers = snapshot.rows.threadHeldSteers.filter(steer => steer.turn_id === turn.turn.id);
      const steerIds = new Set(heldSteers.map(steer => steer.id));
      this.#loaded.set(index, {
        ...turn,
        calls: calls.get(turn.turn.id) ?? [],
        heldSteers,
        heldSteerParts: snapshot.rows.threadHeldSteerParts.filter(part => steerIds.has(part.steer_id)),
        rows: countTranscriptRows(turn.items.map(item => item.type)),
      });
      added = true;
    }
    if (added) for (const listener of [...this.#listeners]) listener();
  }
}
