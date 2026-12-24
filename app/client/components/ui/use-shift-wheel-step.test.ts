/* No production exports. Protect that shift+scroll steps a picker once per notch, accumulates trackpad travel, and wraps or stops at the ends. */
import assert from "node:assert/strict";
import test from "node:test";
import { shiftWheelTravel, steppedValue } from "./use-shift-wheel-step";

test("one mouse notch steps once either way", () => {
  assert.deepEqual(shiftWheelTravel(0, 100), { travel: 0, step: 1 });
  assert.deepEqual(shiftWheelTravel(0, -100), { travel: 0, step: -1 });
});

test("small trackpad travel accumulates until it passes a notch", () => {
  let state = shiftWheelTravel(0, 15);
  assert.equal(state.step, 0);
  state = shiftWheelTravel(state.travel, 15);
  assert.equal(state.step, 0);
  state = shiftWheelTravel(state.travel, 15);
  assert.equal(state.step, 1);
});

test("flipping direction drops travel the other way", () => {
  const forward = shiftWheelTravel(0, 30);
  assert.deepEqual(shiftWheelTravel(forward.travel, -40), { travel: 0, step: -1 });
});

test("stepping wraps around both ends when asked", () => {
  assert.equal(steppedValue(["a", "b", "c"], "c", 1, true), "a");
  assert.equal(steppedValue(["a", "b", "c"], "a", -1, true), "c");
});

test("stepping stops at the ends otherwise", () => {
  assert.equal(steppedValue(["a", "b", "c"], "c", 1, false), null);
  assert.equal(steppedValue(["a", "b", "c"], "b", 1, false), "c");
});

test("stepping does nothing without a current pick among the values", () => {
  assert.equal(steppedValue(["a", "b", "c"], "z", 1, true), null);
});
