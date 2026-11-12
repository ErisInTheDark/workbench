/*
 * Exports:
 * - ThreadTimelineTiming: work, long waits and idle time within one reporting window.
 * - timelineTime: one interval owner for turn-bounded, wait-excluded timeline measurements.
 */
import type { ThreadTimelineFacts } from "./thread-timeline.ts";

export interface ThreadTimelineTiming {
  workMs: number;
  waitMs: number;
  idleMs: number;
  unmeasuredWaits: number;
}

type Span = readonly [number, number];

function union(spans: readonly Span[]): Span[] {
  const result: Array<[number, number]> = [];
  for (const [start, end] of [...spans].filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0])) {
    const last = result.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}

function intersection(left: readonly Span[], right: readonly Span[]): Span[] {
  return union(left.flatMap(([a, b]) => right.map(([c, d]) => [Math.max(a, c), Math.min(b, d)] as const)));
}

const duration = (spans: readonly Span[]) => spans.reduce((sum, [start, end]) => sum + end - start, 0);

export function timelineTime(facts: Pick<ThreadTimelineFacts, "events" | "turns">, start: number, end: number) {
  const observed = new Map<string, [number, number]>();
  for (const event of facts.events) {
    const from = event.call?.startedAt ?? event.at;
    const to = event.call?.endedAt ?? event.endsAt ?? event.at;
    const span = observed.get(event.turnId);
    observed.set(event.turnId, [Math.min(span?.[0] ?? from, from), Math.max(span?.[1] ?? to, to)]);
  }
  const bounds: Span[] = [[start, end]];
  const active = intersection(union(facts.turns.length
    ? facts.turns.map(turn => [turn.admittedAt, turn.endedAt] as const)
    : [...observed.values()]), bounds);
  const knownWaits: Span[] = [];
  const unknownWaits: number[] = [];
  for (const event of facts.events) {
    if (event.kind === "wait") {
      if (event.endsAt === undefined) unknownWaits.push(event.at);
      else knownWaits.push([event.at, event.endsAt]);
    }
    if (event.call?.longWait) {
      const call = event.call;
      if (call.timingKnown === false) unknownWaits.push(call.startedAt);
      else knownWaits.push([call.startedAt, call.endedAt]);
    }
  }
  const waits = intersection(active, union(knownWaits));
  const work: Span[] = [];
  for (const [from, to] of active) {
    let cursor = from;
    for (const [a, b] of waits) {
      if (b <= cursor || a >= to) continue;
      if (a > cursor) work.push([cursor, a]);
      cursor = Math.max(cursor, b);
    }
    if (cursor < to) work.push([cursor, to]);
  }
  return {
    measure: (spans: readonly Span[]) => duration(intersection(work, union(spans))),
    summary(from = start, to = end): ThreadTimelineTiming {
      const window: Span[] = [[Math.max(start, from), Math.min(end, to)]];
      const activeMs = duration(intersection(active, window));
      const waitMs = duration(intersection(waits, window));
      return {
        workMs: activeMs - waitMs,
        waitMs,
        idleMs: Math.max(0, window[0]![1] - window[0]![0]) - activeMs,
        unmeasuredWaits: unknownWaits.filter(at => at >= from && at < to
          && !waits.some(([a, b]) => at >= a && at <= b)).length,
      };
    },
  };
}
