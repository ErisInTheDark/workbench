/*
 * Exports:
 * - ThreadReplaySpeed: how many replayed milliseconds pass per real one while text streams; `max` jumps instead.
 * - ThreadReplayClock: the replay's position and controls, as the page shows them.
 * - default ThreadReplaySource: own one stored thread's replay clock and every transcript subscription to it: load the
 *   turns around the moment, deliver each subscription's window as the moment moves, grow streaming text at the
 *   chosen speed, pass every other change after a fixed gap, and fold the replayed status.
 */
import type {
  WorkbenchTranscriptItemEnvelope,
  WorkbenchTranscriptSnapshot,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import type { TranscriptStreamUpdate } from "workbench-shared/workbench/transcript/thread-transcript-stream";
import { composeWorkbenchTranscriptWindow } from "workbench-shared/workbench/transcript/workbench-transcript-envelope";
import { ReplayStatusFold, type ReplayThreadFacts } from "./thread-replay-status";
import type ThreadReplayHistory from "./ThreadReplayHistory";
import ThreadReplayWindow, { type ReplayCut } from "./ThreadReplayWindow";
import {
  replayTurnCut, replayTurnStart, replayTurnTexts, shiftReplayEnvelope, shiftReplayTurn, type TranscriptReplayText,
} from "./transcript-replay";

export type ThreadReplaySpeed = 1 | 4 | 16 | "max";

export interface ThreadReplayClock {
  at: number;
  end: number;
  playing: boolean;
  speed: ThreadReplaySpeed;
  /** Real milliseconds each change takes while no text streams: tool calls, waits and the time between turns. */
  gapMs: number;
  start: number;
  /** Each turn's start, for jumping to it. */
  turnStarts: readonly number[];
  /** Why the replay could not load what it needed, once it failed. */
  error: string;
}

/** Real milliseconds between steps while text streams: about a provider's text delta cadence. */
const STEP_MS = 50;
/** Text that streams as deltas at the replay's speed; command output belongs to its call and lands with it. */
const STREAMED: ReadonlySet<TranscriptReplayText["field"]> = new Set(["agentMessageText", "reasoningSummary"]);
/** Turns read ahead of the one playing. */
const PREFETCH_TURNS = 3;

interface Subscription {
  /** The rows of credit it opened with; a seek redelivers that much again, as a reopened view would ask. */
  rowCredit: number;
  window: ThreadReplayWindow;
  /** Live text each subscription was sent, by item field, so later steps append only what grew. */
  sent: Map<string, number>;
}

/** The last position whose value is at most `at`, or -1. */
function lastAtOrBefore(values: readonly number[], at: number) {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (values[middle] <= at) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

export default class ThreadReplaySource {
  readonly #history: ThreadReplayHistory;
  readonly #publish: (subscriptionId: string, update: TranscriptStreamUpdate) => void;
  readonly #subscriptions = new Map<string, Subscription>();
  readonly #listeners = new Set<() => void>();
  readonly #status = new ReplayStatusFold();
  readonly #stopHistory: () => void;
  #clock: ThreadReplayClock;
  #cut: ReplayCut | null = null;
  /** Ended turns' items with times moved by `#shift`, so they keep one envelope between moments. */
  #settled = new Map<string, readonly WorkbenchTranscriptItemEnvelope[]>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  /**
   * How far stored times move so the replayed moment reads as now; set at each start, never per step, or every
   * delivered item would change each moment.
   */
  #shift = 0;
  /** Where the replay last started; status folds from here. */
  #origin: number;
  /** Bumped by each seek; loads finishing for an older one are dropped. */
  #generation = 0;
  /** The turns the current moment needs are loaded. */
  #ready = false;

  constructor(history: ThreadReplayHistory, publish: (subscriptionId: string, update: TranscriptStreamUpdate) => void) {
    this.#history = history;
    this.#publish = publish;
    const turnStarts = history.turns.map(replayTurnStart);
    const start = turnStarts[0] ?? 0;
    this.#clock = { at: start, end: start, playing: false, speed: 4, gapMs: 100, start, turnStarts, error: "" };
    this.#clock.end = this.#end();
    this.#origin = start;
    this.#shift = Date.now() - start;
    this.#stopHistory = history.subscribe(() => {
      this.#cut = null;
      this.#set({ end: this.#end() });
    });
    this.#arrive(start);
  }

  get clock() { return this.#clock; }
  get ended() { return this.#clock.at >= this.#clock.end; }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  getClock = () => this.#clock;

  /** The transcript as it stood at the current moment; recut only when the moment crosses a stored change or turns load. */
  cut(): ReplayCut {
    if (this.#cut) return this.#cut;
    const at = this.#clock.at;
    const current = this.#turnAt(at);
    const turns: WorkbenchTranscriptSnapshot["turns"] = [];
    const runs: (readonly WorkbenchTranscriptItemEnvelope[])[] = [];
    const heldSteers: WorkbenchTranscriptSnapshot["rows"]["threadHeldSteers"] = [];
    const heldSteerParts: WorkbenchTranscriptSnapshot["rows"]["threadHeldSteerParts"] = [];
    let loadedRun = true;
    let complete = true;
    for (let index = current; index >= 0; index--) {
      const stored = this.#history.turns[index];
      const turn = this.#history.at(index);
      // Only the unbroken run of loaded turns ending at the newest shows items, so no history goes missing in between.
      loadedRun &&= turn !== undefined;
      const cut = loadedRun && turn ? replayTurnCut(turn, at) : null;
      if (!loadedRun) complete = false;
      if (cut && turn) {
        runs.push(cut.open ? cut.envelopes.map(envelope => shiftReplayEnvelope(envelope, this.#shift)) : this.#settledOf(stored.id, cut.envelopes));
        heldSteers.push(...turn.heldSteers);
        heldSteerParts.push(...turn.heldSteerParts);
      }
      turns.push(shiftReplayTurn(cut?.turn ?? (stored.ended_at !== null && stored.ended_at > at
        ? { ...stored, state: "inProgress", ended_at: null, duration_ms: null } : stored), this.#shift));
    }
    const catalog = this.#history.catalog;
    this.#cut = {
      catalog: {
        ...catalog, turns: turns.reverse(), loadedTurnIds: [], hasPreviousTurns: false,
        rows: { ...catalog.rows, threadHeldSteers: heldSteers, threadHeldSteerParts: heldSteerParts },
      },
      envelopes: runs.reverse().flat(),
      complete,
    };
    return this.#cut;
  }

  /** The replayed transcript as one read answer: `turnLimit` newest started turns, or the named ones. */
  read(request: { turnIds?: readonly string[]; turnLimit?: number }): WorkbenchTranscriptSnapshot {
    const cut = this.cut();
    const turnIds = new Set(request.turnIds ?? cut.catalog.turns.slice(-Math.max(1, request.turnLimit ?? 1)).map(turn => turn.id));
    const envelopes = cut.envelopes.filter(envelope => envelope.snapshot.loadedTurnIds.some(id => turnIds.has(id)));
    return composeWorkbenchTranscriptWindow(cut.catalog, envelopes, { hasPreviousItems: false });
  }

  /** The thread's facts at the current moment, from its real `final` ones. */
  status(final: ReplayThreadFacts): ReplayThreadFacts {
    const { at } = this.#clock;
    const turns = this.#history.turns.flatMap((turn, index) => {
      const loaded = this.#history.at(index);
      return loaded && replayTurnStart(turn) >= this.#origin && replayTurnStart(turn) <= at
        ? [{ calls: loaded.calls, ended: turn.ended_at !== null && turn.ended_at <= at }] : [];
    });
    return this.#status.facts({ at, ended: this.ended, final, turns, working: this.#open(at) });
  }

  open(subscriptionId: string, rowCredit: number) {
    const subscription = { rowCredit, window: new ThreadReplayWindow(), sent: new Map<string, number>() };
    this.#subscriptions.set(subscriptionId, subscription);
    if (this.#ready) this.#deliver(subscriptionId, subscription);
    else void this.#run(this.#history.ensureHistory(this.#turnAt(this.#clock.at), rowCredit), () => {
      if (this.#ready && this.#subscriptions.get(subscriptionId) === subscription) this.#deliver(subscriptionId, subscription);
    });
  }

  close(subscriptionId: string) {
    this.#subscriptions.delete(subscriptionId);
  }

  owns(subscriptionId: string) {
    return this.#subscriptions.has(subscriptionId);
  }

  /** Loads older turns before answering, as the app reads history from storage. */
  async demand(subscriptionId: string, rowCredit: number) {
    const subscription = this.#subscriptions.get(subscriptionId);
    if (!subscription) return [];
    const oldest = subscription.window.oldestTurnIndex;
    if (oldest !== null && oldest > 0) {
      await this.#history.ensureHistory(this.#history.turns.findIndex(turn => turn.turn_index === oldest) - 1, rowCredit);
    }
    if (this.#subscriptions.get(subscriptionId) !== subscription) return [];
    const { update, loadedTurnIds } = subscription.window.older(this.cut(), rowCredit);
    if (update) this.#publish(subscriptionId, update);
    return loadedTurnIds;
  }

  bodies(subscriptionId: string, itemIds: readonly string[]) {
    return this.#subscriptions.get(subscriptionId)?.window.bodies(this.cut(), itemIds) ?? null;
  }

  play() {
    if (this.ended) this.seek(this.#clock.start);
    this.#set({ playing: true });
    this.#schedule();
  }

  pause() {
    this.#set({ playing: false });
    this.#cancel();
  }

  setSpeed(speed: ThreadReplaySpeed) {
    this.#set({ speed });
  }

  setGap(ms: number) {
    this.#set({ gapMs: Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : this.#clock.gapMs });
  }

  /** Jump to a moment; every subscription starts over from it once its turns load, as a reopened view would. */
  seek(at: number) {
    this.#arrive(Math.min(Math.max(at, this.#clock.start), this.#clock.end));
    this.#notify();
  }

  dispose() {
    this.#cancel();
    this.#stopHistory();
    this.#subscriptions.clear();
    this.#listeners.clear();
  }

  #arrive(at: number) {
    const generation = ++this.#generation;
    this.#clock = { ...this.#clock, at };
    this.#shift = Date.now() - at;
    this.#origin = at;
    this.#status.reset();
    this.#settled.clear();
    this.#cut = null;
    this.#ready = false;
    const credit = Math.max(0, ...[...this.#subscriptions.values()].map(subscription => subscription.rowCredit));
    void this.#run(this.#history.ensureHistory(this.#turnAt(at), credit), () => {
      if (generation !== this.#generation) return;
      this.#ready = true;
      this.#cut = null;
      for (const [id, subscription] of this.#subscriptions) this.#deliver(id, subscription);
      this.#notify();
    });
  }

  #deliver(subscriptionId: string, subscription: Subscription) {
    subscription.sent.clear();
    this.#publish(subscriptionId, subscription.window.reset(this.cut(), subscription.rowCredit));
    this.#sendTexts(subscriptionId, subscription, this.#texts(this.#clock.at));
  }

  /** Runs `then` once `loading` lands; a failed load stops the replay and says why. */
  async #run(loading: Promise<void>, then: () => void) {
    try {
      await loading;
      then();
    } catch (failure) {
      this.#cancel();
      this.#set({ playing: false, error: failure instanceof Error ? failure.message.slice(0, 500) : "The thread's turns could not be read." });
    }
  }

  #settledOf(turnId: string, envelopes: readonly WorkbenchTranscriptItemEnvelope[]) {
    let shifted = this.#settled.get(turnId);
    if (!shifted) {
      shifted = envelopes.map(envelope => shiftReplayEnvelope(envelope, this.#shift));
      this.#settled.set(turnId, shifted);
    }
    return shifted;
  }

  /** The position of the newest turn started by `at`, or 0 before the first. */
  #turnAt(at: number) {
    return Math.max(0, lastAtOrBefore(this.#clock.turnStarts, at));
  }

  /** A turn is running at `at`. */
  #open(at: number) {
    const turn = this.#history.turns[lastAtOrBefore(this.#clock.turnStarts, at)];
    return turn !== undefined && (turn.ended_at === null || turn.ended_at > at);
  }

  #texts(at: number): TranscriptReplayText[] {
    const turn = this.#history.at(this.#turnAt(at));
    return turn ? replayTurnTexts(turn, at) : [];
  }

  /** The first stored change after `at`: within the turn playing, or the next turn's start. */
  #next(at: number) {
    const index = this.#turnAt(at);
    const moments = this.#history.at(index)?.moments ?? [];
    const within = moments[lastAtOrBefore(moments, at) + 1];
    const following = this.#clock.turnStarts[index + 1];
    return Math.min(within ?? Infinity, following !== undefined && following > at ? following : Infinity, this.#clock.end);
  }

  /** The replay's last moment: the last turn's end, or its last loaded change while it still runs. */
  #end() {
    const index = this.#history.turns.length - 1;
    const last = this.#history.turns[index];
    if (!last) return this.#clock.start;
    return Math.max(replayTurnStart(last), last.ended_at ?? -Infinity, this.#history.at(index)?.moments.at(-1) ?? -Infinity);
  }

  #set(patch: Partial<ThreadReplayClock>) {
    this.#clock = { ...this.#clock, ...patch };
    this.#notify();
  }

  #notify() {
    for (const listener of [...this.#listeners]) listener();
  }

  #cancel() {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #schedule(delay = STEP_MS) {
    this.#cancel();
    if (!this.#clock.playing) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#schedule(this.#step());
    }, delay);
  }

  /** Moves the clock one step; returns the real milliseconds until the next. */
  #step() {
    if (!this.#ready) return STEP_MS;
    const { at, end, speed } = this.#clock;
    const index = this.#turnAt(at);
    const upcoming = Array.from({ length: PREFETCH_TURNS }, (_, offset) => index + 1 + offset);
    void this.#run(this.#history.ensure(upcoming), () => undefined);
    const next = this.#next(at);
    const streaming = speed !== "max" && this.#texts(at).some(text => STREAMED.has(text.field));
    let advanced = streaming ? Math.min(next, at + STEP_MS * speed) : next;
    // A turn still loading holds the clock at its start rather than playing past it.
    const following = this.#clock.turnStarts[index + 1];
    if (following !== undefined && following > at && !this.#history.at(index + 1)) advanced = Math.min(advanced, following - 1);
    if (advanced <= at) return STEP_MS;
    this.#clock = { ...this.#clock, at: advanced, playing: advanced < end };
    const crossed = advanced >= next;
    if (crossed) this.#cut = null;
    const texts = this.#texts(advanced);
    for (const [id, subscription] of this.#subscriptions) {
      if (crossed) {
        const update = subscription.window.advance(this.cut());
        if (update) this.#publish(id, update);
      }
      this.#sendTexts(id, subscription, texts);
    }
    if (crossed || !this.#clock.playing) this.#notify();
    return streaming ? STEP_MS : this.#clock.gapMs;
  }

  /** Grows each live text to its share of the stored text, as the provider's deltas would have. */
  #sendTexts(subscriptionId: string, subscription: Subscription, texts: readonly TranscriptReplayText[]) {
    const threadId = this.#history.catalog.thread.id;
    const live = new Set<string>();
    for (const text of texts) {
      const key = `${text.itemId}\0${text.field}\0${text.index ?? ""}`;
      live.add(key);
      const sent = subscription.sent.get(key) ?? 0;
      const length = Math.floor(text.text.length * Math.min(1, text.progress));
      if (length <= sent) continue;
      subscription.sent.set(key, length);
      this.#publish(subscriptionId, {
        kind: "text", threadId, turnId: text.turnId, itemId: text.itemId, field: text.field, index: text.index,
        text: text.text.slice(sent, length), append: sent > 0,
      });
    }
    for (const key of subscription.sent.keys()) if (!live.has(key)) subscription.sent.delete(key);
  }
}
