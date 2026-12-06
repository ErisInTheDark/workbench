/*
 * No production exports. Protect interval exclusion across overlap, bounded windows and missing timing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { timelineTime } from "./timeline-time.ts";
import type { ThreadTimelineEvent, ThreadTimelineTurn } from "./thread-timeline.ts";

const turn = (admittedAt: number, endedAt: number): ThreadTimelineTurn => ({
  admittedAt, endedAt, model: null, provider: "claude", session: "s1", turnId: String(admittedAt), turnIndex: admittedAt, usage: null,
});
const wait = (at: number, endsAt?: number): ThreadTimelineEvent => ({
  at, endsAt, kind: "wait", modelResponse: null, position: at, turnId: "0", turnIndex: 0,
});

test("overlapping turns and waits are unioned, and waits outside active turns are idle not removed twice", () => {
  const time = timelineTime({
    turns: [turn(0, 10), turn(5, 15), turn(30, 40)],
    events: [wait(2, 7), wait(4, 9), wait(12, 35)],
  }, 0, 40);
  assert.deepEqual(time.summary(), { workMs: 10, waitMs: 15, idleMs: 15, unmeasuredWaits: 0 });
  assert.equal(time.measure([[0, 40], [1, 39]]), 10);
  assert.equal(time.summary(0, 20).workMs + time.summary(20, 40).workMs, time.summary().workMs);
});

test("bounded reports clip work and expose unmeasured waits rather than inventing their duration", () => {
  const time = timelineTime({ turns: [turn(0, 100)], events: [wait(0, 15), wait(20)] }, 10, 30);
  assert.deepEqual(time.summary(), { workMs: 15, waitMs: 5, idleMs: 0, unmeasuredWaits: 1 });
  assert.equal(time.measure([[0, 100]]), 15);
  assert.equal(time.summary(20, 20).workMs, 0);
});

test("a measured interaction covers its duplicate unmeasured tool wait", () => {
  const event: ThreadTimelineEvent = {
    ...wait(3), kind: "call",
    call: {
      activity: "tool", command: null, endedAt: 3, ok: true, paths: [], range: null, startedAt: 3,
      stoppedByPolicy: false, tool: "request_user_input", longWait: true, timingKnown: false,
    },
  };
  assert.deepEqual(timelineTime({ turns: [turn(0, 10)], events: [event, wait(2, 8)] }, 0, 10).summary(), {
    workMs: 4, waitMs: 6, idleMs: 0, unmeasuredWaits: 0,
  });
});
