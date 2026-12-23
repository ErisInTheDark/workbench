/* Exports: none. Tests protect when a touch hold fires, what cancels it, and that its release click is swallowed. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { TOUCH_SLOP_PX, transitionLongPress, type LongPressEvent, type LongPressState } from "./long-press-state";

const idle: LongPressState = { kind: "idle" };
const down: LongPressEvent = { kind: "down", pointerId: 1, x: 100, y: 200, primary: true };

function run(events: readonly LongPressEvent[]) {
  let state = idle;
  const fired: Array<{ x: number; y: number }> = [];
  let swallowClick = false;
  for (const event of events) {
    const next = transitionLongPress(state, event);
    state = next.state;
    if (next.fired) fired.push(next.fired);
    swallowClick = next.swallowClick;
  }
  return { state, fired, swallowClick };
}

test("a tap lifts before the hold elapses, so it neither fires nor swallows its click", () => {
  const tap = run([down, { kind: "up", pointerId: 1 }, { kind: "elapsed" }]);
  assert.deepEqual(tap.fired, []);
  assert.equal(tap.swallowClick, false);
  assert.equal(tap.state.kind, "idle");
});

test("a still hold fires once where it was pressed and swallows the click its release makes", () => {
  const hold = run([down, { kind: "move", pointerId: 1, x: 100 + TOUCH_SLOP_PX - 1, y: 200 }, { kind: "elapsed" }, { kind: "elapsed" }]);
  assert.deepEqual(hold.fired, [{ x: 100, y: 200 }]);
  assert.equal(transitionLongPress(hold.state, { kind: "up", pointerId: 1 }).swallowClick, true);
});

test("scrolling, a second finger or a cancelled pointer never fires", () => {
  const cancels: LongPressEvent[][] = [
    [down, { kind: "move", pointerId: 1, x: 100, y: 200 + TOUCH_SLOP_PX + 1 }, { kind: "elapsed" }],
    [down, { ...down, pointerId: 2 }, { kind: "elapsed" }],
    [down, { kind: "cancel" }, { kind: "elapsed" }],
    [{ ...down, primary: false }, { kind: "elapsed" }],
  ];
  for (const events of cancels) assert.deepEqual(run(events).fired, [], JSON.stringify(events));
});

test("another pointer's movement and release leave the held press alone", () => {
  const held = run([down, { kind: "move", pointerId: 7, x: 0, y: 0 }, { kind: "up", pointerId: 7 }, { kind: "elapsed" }]);
  assert.deepEqual(held.fired, [{ x: 100, y: 200 }]);
});
