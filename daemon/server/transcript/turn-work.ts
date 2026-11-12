/*
 * Exports:
 * - TurnWork: one ended turn's user inputs and wait-excluded work time per workflow mode it passed through.
 * - analyseTurnWork: derive a turn's work from its classified timeline facts.
 */
import type { ThreadTimelineFacts } from "./thread-timeline.ts";
import { timelineTime } from "./timeline-time.ts";

export interface TurnWork {
  /** User messages and steers the turn received. */
  userInputs: number;
  /** In order; a null mode is whatever mode earlier turns left the thread in. Never empty. */
  segments: Array<{ mode: string | null; workMs: number }>;
}

const USER_INPUTS: ReadonlySet<string> = new Set(["steer", "user message"]);

export function analyseTurnWork({ events, turns }: Pick<ThreadTimelineFacts, "events" | "turns">): TurnWork {
  const turn = turns[0];
  const userInputs = events.filter(event => event.kind === "input" && USER_INPUTS.has(event.label ?? "")).length;
  if (!turn) return { userInputs, segments: [{ mode: null, workMs: 0 }] };
  const start = turn.admittedAt;
  // A turn worked until its last stored fact: an interrupt can stamp its end long after it stopped, or never.
  const lastFact = events.reduce((latest, event) => Math.max(latest, event.call?.endedAt ?? event.endsAt ?? event.at), start);
  const end = !events.length ? Math.max(start, turn.endedAt) : turn.endedAt > start ? Math.min(turn.endedAt, lastFact) : lastFact;
  const time = timelineTime({ events, turns: [{ ...turn, endedAt: end }] }, start, end);
  const boundaries: Array<{ at: number; mode: string | null }> = [{ at: start, mode: null }];
  for (const event of events) {
    if (event.kind !== "mode" || event.mode === undefined) continue;
    boundaries.push({ at: Math.min(end, Math.max(boundaries.at(-1)!.at, event.at)), mode: event.mode });
  }
  const segments = boundaries.map((boundary, index) => ({
    mode: boundary.mode,
    workMs: Math.round(time.summary(boundary.at, boundaries[index + 1]?.at ?? end).workMs),
  }));
  // The last segment stays even when empty: it names the mode the turn left the thread in.
  return { userInputs, segments: segments.filter((segment, index) => segment.workMs > 0 || index === segments.length - 1) };
}
