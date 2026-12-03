/*
 * No production exports. Protect derived first-output timing: the latest harness boundary before output starts the
 * request, tool time never counts as waiting, and missing evidence stays unknown instead of zero.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import ModelResponseTimingTracker from "./model-response-timing";

test("the latest boundary before first output starts the request, so tool time after a completion is excluded", () => {
  const timing = new ModelResponseTimingTracker();
  timing.ready("t1", 1_000);
  timing.output("t1", "r1", 4_000);
  assert.deepEqual(timing.completed("t1", "r1", 6_000), {
    modelResponse: "r1", requestedAt: 1_000, firstOutputAt: 4_000, completedAt: 6_000,
  });
  // r1's tool ran from 6s to 20s; the next request only starts once its result is handed back.
  timing.ready("t1", 20_000);
  timing.output("t1", "r2", 23_000);
  assert.deepEqual(timing.completed("t1", "r2", 25_000), {
    modelResponse: "r2", requestedAt: 20_000, firstOutputAt: 23_000, completedAt: 25_000,
  });
});

test("a completion is itself a boundary when no tool runs before the next response", () => {
  const timing = new ModelResponseTimingTracker();
  timing.ready("t1", 0);
  timing.output("t1", "r1", 1_000);
  timing.completed("t1", "r1", 2_000);
  timing.output("t1", "r2", 5_000);
  assert.equal(timing.completed("t1", "r2", 6_000)?.requestedAt, 2_000);
});

test("repeated output for one response keeps the first, and boundaries during streaming only affect the next response", () => {
  const timing = new ModelResponseTimingTracker();
  timing.ready("t1", 0);
  timing.output("t1", "r1", 3_000);
  timing.ready("t1", 3_500);
  timing.output("t1", "r1", 4_000);
  assert.deepEqual(timing.completed("t1", "r1", 5_000), {
    modelResponse: "r1", requestedAt: 0, firstOutputAt: 3_000, completedAt: 5_000,
  });
});

test("a response with no observed boundary or output reports those as unknown, never zero", () => {
  const timing = new ModelResponseTimingTracker();
  timing.output("t1", "r1", 3_000);
  assert.deepEqual(timing.completed("t1", "r1", 4_000), {
    modelResponse: "r1", requestedAt: null, firstOutputAt: 3_000, completedAt: 4_000,
  });
  const fresh = new ModelResponseTimingTracker();
  fresh.ready("t2", 1_000);
  assert.deepEqual(fresh.completed("t2", "r9", 4_000), {
    modelResponse: "r9", requestedAt: 1_000, firstOutputAt: null, completedAt: 4_000,
  });
});

test("turns are independent and forgetting a turn drops its boundary", () => {
  const timing = new ModelResponseTimingTracker();
  timing.ready("t1", 1_000);
  timing.ready("t2", 9_000);
  timing.output("t1", "r1", 2_000);
  assert.equal(timing.completed("t1", "r1", 3_000)?.requestedAt, 1_000);
  timing.forget("t2");
  timing.output("t2", "r2", 10_000);
  assert.equal(timing.completed("t2", "r2", 11_000)?.requestedAt, null);
});
