/*
 * No production exports. Tests protect turn-work recording: yielding batches, one walk for concurrent callers, resuming
 * before the oldest running turn, and disposal that starts no further batch.
 */
import assert from "node:assert/strict";
import test from "node:test";

import WorkbenchTurnWorkRecorder from "./WorkbenchTurnWorkRecorder.ts";

test("turn work walks in yielding steps, one walk for concurrent callers, and the next walk resumes before the oldest running turn", async () => {
  const cursors: number[] = [];
  let yields = 0;
  let repairs = 0;
  const recorder = new WorkbenchTurnWorkRecorder({
    database: {
      repairStatsAttributions: async () => { repairs += 1; return {}; },
      recordTurnWork: async (after) => {
        cursors.push(after);
        if (after === 0) return { cursor: 10, recorded: 8, done: false, firstLive: 7 };
        return { cursor: Math.max(after, 20), recorded: 1, done: true, firstLive: after < 15 ? 15 : null };
      },
    },
    yieldToEventLoop: async () => { yields += 1; },
  });
  await Promise.all([recorder.record(), recorder.record()]);
  assert.deepEqual(cursors, [0, 10]);
  assert.equal(yields, 1);
  await recorder.record();
  await recorder.dispose();
  assert.deepEqual(cursors, [0, 10, 6]);
  assert.equal(repairs, 2, "attribution refreshes once per walk, before turns are read");
});

test("disposal lets the batch in flight finish but starts no further batch", async () => {
  const cursors: number[] = [];
  const { promise: entered, resolve: enter } = Promise.withResolvers<void>();
  const { promise: release, resolve: finish } = Promise.withResolvers<void>();
  const recorder = new WorkbenchTurnWorkRecorder({
    database: {
      repairStatsAttributions: async () => ({}),
      recordTurnWork: async (after) => {
        cursors.push(after);
        enter();
        await release;
        return { cursor: after + 8, recorded: 8, done: false, firstLive: null };
      },
    },
    yieldToEventLoop: async () => undefined,
  });
  const walk = recorder.record();
  await entered;
  const disposal = recorder.dispose();
  finish();
  await Promise.all([walk, disposal]);
  assert.deepEqual(cursors, [0]);
  assert.equal(recorder.hasPendingWork(), false);
});
