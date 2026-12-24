/* Exports: none. Tests protect when a drag resting on a spring-loaded target opens it, and that it opens once per visit. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { IDLE_SPRING_LOAD, transitionSpringLoad, type SpringLoadEvent, type SpringLoadState } from "./spring-load-state";

function run(events: readonly SpringLoadEvent<string>[]) {
  let state: SpringLoadState<string> = IDLE_SPRING_LOAD;
  const opened: string[] = [];
  const timers: Array<"start" | "stop"> = [];
  for (const event of events) {
    const next = transitionSpringLoad(state, event);
    state = next.state;
    if (next.open) opened.push(next.open);
    if (next.timer) timers.push(next.timer);
  }
  return { opened, state, timers };
}

const over = (target: string | null): SpringLoadEvent<string> => ({ kind: "over", target });
const elapsed: SpringLoadEvent<string> = { kind: "elapsed" };

test("resting on a target opens it once its dwell elapses; moving within it keeps the same dwell", () => {
  const rested = run([over("row"), over("row"), over("row"), elapsed]);
  assert.deepEqual(rested.opened, ["row"]);
  assert.deepEqual(rested.timers, ["start"]);
});

test("passing over a target, or leaving it, never opens it", () => {
  assert.deepEqual(run([over("row"), over(null), elapsed]).opened, []);
  assert.deepEqual(run([over("row"), { kind: "end" }, elapsed]).opened, []);
  assert.deepEqual(run([over(null), elapsed]).opened, []);
});

test("moving to another target restarts the dwell for it", () => {
  const moved = run([over("a"), over("b"), elapsed]);
  assert.deepEqual(moved.opened, ["b"]);
  assert.deepEqual(moved.timers, ["start", "start"]);
});

test("an opened target stays shut while the drag rests on it, and opens again after the drag leaves and returns", () => {
  const stayed = run([over("tab"), elapsed, over("tab"), elapsed, over("tab")]);
  assert.deepEqual(stayed.opened, ["tab"]);
  const returned = run([over("tab"), elapsed, over(null), over("tab"), elapsed]);
  assert.deepEqual(returned.opened, ["tab", "tab"]);
});
