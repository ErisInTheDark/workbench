/* Exports: none. Tests protect when a touch hold fires, what cancels it, when it becomes a drag, and that its release click is swallowed. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { TOUCH_SLOP_PX, transitionLongPress, type LongPressDrag, type LongPressEvent, type LongPressState } from "./long-press-state";

const idle: LongPressState = { kind: "idle" };
const down: LongPressEvent = { kind: "down", pointerId: 1, x: 100, y: 200, primary: true };
const elapsed: LongPressEvent = { kind: "elapsed", draggable: false };
const elapsedDraggable: LongPressEvent = { kind: "elapsed", draggable: true };
const up: LongPressEvent = { kind: "up", pointerId: 1, x: 100, y: 200 };
const moveTo = (x: number, y = 200): LongPressEvent => ({ kind: "move", pointerId: 1, x, y });

function run(events: readonly LongPressEvent[]) {
  let state = idle;
  const fired: Array<{ x: number; y: number }> = [];
  const drags: LongPressDrag[] = [];
  let swallowClick = false;
  for (const event of events) {
    const next = transitionLongPress(state, event);
    state = next.state;
    if (next.fired) fired.push(next.fired);
    if (next.drag) drags.push(next.drag);
    swallowClick = next.swallowClick;
  }
  return { state, fired, drags, swallowClick };
}

test("a tap lifts before the hold elapses, so it neither fires nor swallows its click", () => {
  const tap = run([down, up, elapsed]);
  assert.deepEqual(tap.fired, []);
  assert.equal(tap.swallowClick, false);
  assert.equal(tap.state.kind, "idle");
});

test("a still hold fires once where it was pressed and swallows the click its release makes", () => {
  const hold = run([down, moveTo(100 + TOUCH_SLOP_PX - 1), elapsed, elapsed]);
  assert.deepEqual(hold.fired, [{ x: 100, y: 200 }]);
  assert.equal(transitionLongPress(hold.state, up).swallowClick, true);
});

test("scrolling, a second finger or a cancelled pointer never fires", () => {
  const cancels: LongPressEvent[][] = [
    [down, moveTo(100, 200 + TOUCH_SLOP_PX + 1), elapsed],
    [down, { ...down, pointerId: 2 }, elapsed],
    [down, { kind: "cancel" }, elapsed],
    [{ ...down, primary: false }, elapsed],
  ];
  for (const events of cancels) assert.deepEqual(run(events).fired, [], JSON.stringify(events));
});

test("another pointer's movement and release leave the held press alone", () => {
  const held = run([down, { kind: "move", pointerId: 7, x: 0, y: 0 }, { kind: "up", pointerId: 7, x: 0, y: 0 }, elapsed]);
  assert.deepEqual(held.fired, [{ x: 100, y: 200 }]);
});

test("a press moving before its hold fires is a scroll, never a drag", () => {
  const scroll = run([down, moveTo(140), moveTo(180), elapsedDraggable, up]);
  assert.deepEqual(scroll.drags, []);
  assert.deepEqual(scroll.fired, []);
});

test("a fired draggable press that moves past the slop drags once, follows the finger and drops where it lifts", () => {
  const drag = run([down, elapsedDraggable, moveTo(100 + TOUCH_SLOP_PX - 1), moveTo(140), moveTo(180, 260), { kind: "up", pointerId: 1, x: 190, y: 270 }]);
  assert.deepEqual(drag.drags, [
    { kind: "start", x: 140, y: 200 },
    { kind: "move", x: 180, y: 260 },
    { kind: "drop", x: 190, y: 270 },
  ]);
  assert.equal(drag.swallowClick, true);
  assert.equal(drag.state.kind, "idle");
});

test("a fired press that cannot drag keeps its menu through any wander", () => {
  const wander = run([down, elapsed, moveTo(300, 500)]);
  assert.deepEqual(wander.drags, []);
  assert.equal(wander.state.kind, "fired");
});

test("a cancelled pointer or a second finger cancels a running drag", () => {
  for (const ending of [{ kind: "cancel" } as const, { ...down, pointerId: 2 }]) {
    const ended = run([down, elapsedDraggable, moveTo(160), ending]);
    assert.deepEqual(ended.drags.at(-1), { kind: "cancel" }, JSON.stringify(ending));
    assert.equal(ended.state.kind, "idle");
  }
});
