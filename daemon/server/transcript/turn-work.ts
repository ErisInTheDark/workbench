/*
 * Exports:
 * - TurnWork: one ended turn's user inputs, and wait-excluded work time and edited files per workflow mode it passed through.
 * - analyseTurnWork: derive a turn's work from its classified timeline facts and its thread's root.
 */
import path from "node:path";
import type { ThreadTimelineFacts } from "./thread-timeline.ts";
import { timelineTime } from "./timeline-time.ts";

export interface TurnWork {
  /** User messages and steers the turn received. */
  userInputs: number;
  /** In order; a null mode is whatever mode earlier turns left the thread in. Never empty. */
  segments: Array<{ mode: string | null; workMs: number; editedPaths: string[] }>;
}

const USER_INPUTS: ReadonlySet<string> = new Set(["steer", "user message"]);

/** Tools name files absolute or relative to the thread's root, so each file gets one spelling. */
const editedPath = (root: string, file: string) => path.resolve(root, file).replaceAll("\\", "/");

export function analyseTurnWork({ events, turns }: Pick<ThreadTimelineFacts, "events" | "turns">, root: string): TurnWork {
  const turn = turns[0];
  const userInputs = events.filter(event => event.kind === "input" && USER_INPUTS.has(event.label ?? "")).length;
  if (!turn) return { userInputs, segments: [{ mode: null, workMs: 0, editedPaths: [] }] };
  const start = turn.admittedAt;
  // A turn worked until its last stored fact: an interrupt can stamp its end long after it stopped, or never.
  const lastFact = events.reduce((latest, event) => Math.max(latest, event.call?.endedAt ?? event.endsAt ?? event.at), start);
  const end = !events.length ? Math.max(start, turn.endedAt) : turn.endedAt > start ? Math.min(turn.endedAt, lastFact) : lastFact;
  const time = timelineTime({ events, turns: [{ ...turn, endedAt: end }] }, start, end);
  // Edits join the mode they were made under, in item order, since a switch and an edit can share a timestamp.
  const boundaries: Array<{ at: number; mode: string | null; edited: Set<string> }> = [{ at: start, mode: null, edited: new Set() }];
  for (const event of events) {
    if (event.call?.activity === "edit") for (const file of event.call.paths) boundaries.at(-1)!.edited.add(editedPath(root, file));
    if (event.kind !== "mode" || event.mode === undefined) continue;
    boundaries.push({ at: Math.min(end, Math.max(boundaries.at(-1)!.at, event.at)), mode: event.mode, edited: new Set() });
  }
  const segments = boundaries.map((boundary, index) => ({
    mode: boundary.mode,
    workMs: Math.round(time.summary(boundary.at, boundaries[index + 1]?.at ?? end).workMs),
    edited: boundary.edited,
  }));
  // The last segment stays even when empty: it names the mode the turn left the thread in.
  return {
    userInputs,
    segments: segments
      .filter((segment, index) => segment.workMs > 0 || segment.edited.size > 0 || index === segments.length - 1)
      .map(({ edited, mode, workMs }) => ({ mode, workMs, editedPaths: [...edited] })),
  };
}
