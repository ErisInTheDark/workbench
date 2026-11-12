/*
 * No production exports. Node tests protect how one turn's work splits across modes, what counts as work, and which inputs count as the user's.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { ThreadTimelineEvent, ThreadTimelineTurn } from "./thread-timeline.ts";
import { analyseTurnWork } from "./turn-work.ts";

const turn = (admittedAt: number, endedAt: number): ThreadTimelineTurn => ({
  admittedAt, endedAt, model: null, provider: "codex", turnId: "turn", turnIndex: 0, usage: null,
});
const event = (fact: Pick<ThreadTimelineEvent, "at" | "kind"> & Partial<ThreadTimelineEvent>): ThreadTimelineEvent => ({
  modelResponse: null, position: 0, turnId: "turn", turnIndex: 0, ...fact,
});

test("a turn's work splits at each mode switch and leaves waits out", () => {
  const work = analyseTurnWork({
    turns: [turn(0, 100_000)],
    events: [
      event({ at: 10_000, kind: "wait", endsAt: 30_000 }),
      event({ at: 40_000, kind: "mode", mode: "Brief" }),
      event({ at: 90_000, kind: "mode", mode: "Implement" }),
      event({ at: 100_000, kind: "output" }),
    ],
  });
  assert.deepEqual(work.segments, [
    { mode: null, workMs: 20_000 }, { mode: "Brief", workMs: 50_000 }, { mode: "Implement", workMs: 10_000 },
  ]);
});

test("a turn that never switches mode is one carried segment, and a switch at its start leaves no carried one", () => {
  assert.deepEqual(analyseTurnWork({ turns: [turn(0, 5_000)], events: [] }).segments, [{ mode: null, workMs: 5_000 }]);
  assert.deepEqual(
    analyseTurnWork({
      turns: [turn(0, 5_000)], events: [event({ at: 0, kind: "mode", mode: "Inspect" }), event({ at: 5_000, kind: "output" })],
    }).segments,
    [{ mode: "Inspect", workMs: 5_000 }],
  );
});

test("the mode a turn ends in is kept even when no work followed the switch", () => {
  const work = analyseTurnWork({ turns: [turn(0, 5_000)], events: [event({ at: 5_000, kind: "mode", mode: "Review" })] });
  assert.deepEqual(work.segments, [{ mode: null, workMs: 5_000 }, { mode: "Review", workMs: 0 }]);
});

test("a turn without a recorded end worked until its last stored fact", () => {
  const work = analyseTurnWork({ turns: [turn(1_000, 1_000)], events: [event({ at: 2_000, kind: "output", endsAt: 9_000 })] });
  assert.deepEqual(work.segments, [{ mode: null, workMs: 8_000 }]);
});

test("an end stamped long after the last stored fact adds no work", () => {
  const work = analyseTurnWork({ turns: [turn(0, 86_400_000)], events: [event({ at: 1_000, kind: "output", endsAt: 5_000 })] });
  assert.deepEqual(work.segments, [{ mode: null, workMs: 5_000 }]);
});

test("user messages and steers count as user inputs; answers and parent messages do not", () => {
  const work = analyseTurnWork({
    turns: [turn(0, 1_000)],
    events: ["user message", "steer", "questionnaire answer", "parent message"].map((label) => event({ at: 0, kind: "input", label })),
  });
  assert.equal(work.userInputs, 2);
});
