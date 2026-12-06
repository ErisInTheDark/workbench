/*
 * No production exports. Node tests protect how one turn's work and edited files split across modes, what counts as work
 * or an edit, and which inputs count as the user's.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { ThreadTimelineCall, ThreadTimelineEvent, ThreadTimelineTurn } from "./thread-timeline.ts";
import { analyseTurnWork } from "./turn-work.ts";

const turn = (admittedAt: number, endedAt: number): ThreadTimelineTurn => ({
  admittedAt, endedAt, model: null, provider: "codex", session: "s1", turnId: "turn", turnIndex: 0, usage: null,
});
const event = (fact: Pick<ThreadTimelineEvent, "at" | "kind"> & Partial<ThreadTimelineEvent>): ThreadTimelineEvent => ({
  modelResponse: null, position: 0, turnId: "turn", turnIndex: 0, ...fact,
});
const call = (at: number, activity: ThreadTimelineCall["activity"], paths: string[]) => event({
  at, kind: "call",
  call: { activity, command: null, endedAt: at + 1_000, ok: activity === "edit", paths, range: null, startedAt: at, stoppedByPolicy: false, tool: "Edit" },
});
const segment = (mode: string | null, workMs: number, editedPaths: string[] = []) => ({ mode, workMs, editedPaths });
const analyse = (facts: Parameters<typeof analyseTurnWork>[0]) => analyseTurnWork(facts, "C:/repo");

test("a turn's work splits at each mode switch and leaves waits out", () => {
  const work = analyse({
    turns: [turn(0, 100_000)],
    events: [
      event({ at: 10_000, kind: "wait", endsAt: 30_000 }),
      event({ at: 40_000, kind: "mode", mode: "Brief" }),
      event({ at: 90_000, kind: "mode", mode: "Implement" }),
      event({ at: 100_000, kind: "output" }),
    ],
  });
  assert.deepEqual(work.segments, [segment(null, 20_000), segment("Brief", 50_000), segment("Implement", 10_000)]);
});

test("a turn that never switches mode is one carried segment, and a switch at its start leaves no carried one", () => {
  assert.deepEqual(analyse({ turns: [turn(0, 5_000)], events: [] }).segments, [segment(null, 5_000)]);
  assert.deepEqual(
    analyse({
      turns: [turn(0, 5_000)], events: [event({ at: 0, kind: "mode", mode: "Inspect" }), event({ at: 5_000, kind: "output" })],
    }).segments,
    [segment("Inspect", 5_000)],
  );
});

test("the mode a turn ends in is kept even when no work followed the switch", () => {
  const work = analyse({ turns: [turn(0, 5_000)], events: [event({ at: 5_000, kind: "mode", mode: "Review" })] });
  assert.deepEqual(work.segments, [segment(null, 5_000), segment("Review", 0)]);
});

test("a turn without a recorded end worked until its last stored fact", () => {
  const work = analyse({ turns: [turn(1_000, 1_000)], events: [event({ at: 2_000, kind: "output", endsAt: 9_000 })] });
  assert.deepEqual(work.segments, [segment(null, 8_000)]);
});

test("an end stamped long after the last stored fact adds no work", () => {
  const work = analyse({ turns: [turn(0, 86_400_000)], events: [event({ at: 1_000, kind: "output", endsAt: 5_000 })] });
  assert.deepEqual(work.segments, [segment(null, 5_000)]);
});

test("each applied edit's files join the mode it was made under, once each, however the tool spelled the path", () => {
  const work = analyse({
    turns: [turn(0, 30_000)],
    events: [
      call(1_000, "edit", ["C:\\repo\\notes.md"]),
      event({ at: 10_000, kind: "mode", mode: "Implement" }),
      call(11_000, "edit", ["C:/repo/src/a.ts", "C:/repo/src/b.ts"]),
      call(12_000, "edit", ["C:\\repo\\src\\a.ts", "src/b.ts"]),
      call(13_000, "tool", ["C:/repo/src/refused.ts"]),
      call(14_000, "read", ["C:/repo/src/read.ts"]),
      event({ at: 30_000, kind: "output" }),
    ],
  });
  assert.deepEqual(work.segments.map(({ mode, editedPaths }) => [mode, editedPaths]), [
    [null, ["C:/repo/notes.md"]], ["Implement", ["C:/repo/src/a.ts", "C:/repo/src/b.ts"]],
  ]);
});

test("a segment without measurable work keeps the files edited in it", () => {
  const work = analyse({
    turns: [turn(0, 5_000)],
    events: [event({ at: 0, kind: "mode", mode: "Inspect" }), call(0, "edit", ["a.ts"]), event({ at: 0, kind: "mode", mode: "Brief" }), event({ at: 5_000, kind: "output" })],
  });
  assert.deepEqual(work.segments.map(({ mode, editedPaths }) => [mode, editedPaths]), [["Inspect", ["C:/repo/a.ts"]], ["Brief", []]]);
});

test("user messages and steers count as user inputs; answers and parent messages do not", () => {
  const work = analyse({
    turns: [turn(0, 1_000)],
    events: ["user message", "steer", "questionnaire answer", "parent message"].map((label) => event({ at: 0, kind: "input", label })),
  });
  assert.equal(work.userInputs, 2);
});
