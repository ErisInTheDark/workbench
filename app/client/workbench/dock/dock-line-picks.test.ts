/*
 * Tests a thread's line picks: lines being picked become one chip per file, keeping moves them to the kept chips.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { DockLinePicks } from "./dock-line-picks";

test("lines being picked show as one range chip per file, and unpicking drops them", () => {
  let picks = DockLinePicks.setLines(DockLinePicks.empty, "a.ts", [3, 1, 2], true);
  picks = DockLinePicks.setLines(picks, "b.ts", [7], true);
  picks = DockLinePicks.setLines(picks, "a.ts", [9], true);
  assert.deepEqual(DockLinePicks.pendingRanges(picks), [
    { path: "a.ts", ranges: [[1, 3], [9, 9]] },
    { path: "b.ts", ranges: [[7, 7]] },
  ]);
  picks = DockLinePicks.setLines(picks, "b.ts", [7], false);
  assert.deepEqual(DockLinePicks.pendingRanges(picks).map(lines => lines.path), ["a.ts"], "a file with nothing picked has no chip");
});

test("keeping a chip saves it once and clears its file's picks so more can be picked; removing drops it", () => {
  let picks = DockLinePicks.setLines(DockLinePicks.empty, "a.ts", [4, 5], true);
  const chip = { path: "a.ts", ranges: [[4, 5]] as const };
  assert.deepEqual(DockLinePicks.pendingRanges(picks), [chip]);
  picks = DockLinePicks.keep(picks, chip);
  picks = DockLinePicks.keep(picks, chip);
  assert.deepEqual(picks.saved, [chip]);
  assert.deepEqual(DockLinePicks.pendingRanges(picks), []);
  picks = DockLinePicks.remove(picks, chip);
  assert.deepEqual(picks.saved, []);
});

test("clearing a file's picks leaves other files and kept chips alone", () => {
  let picks = DockLinePicks.keep(DockLinePicks.empty, { path: "a.ts", ranges: [[1, 1]] });
  picks = DockLinePicks.setLines(picks, "a.ts", [2], true);
  picks = DockLinePicks.setLines(picks, "b.ts", [3], true);
  picks = DockLinePicks.clear(picks, "a.ts");
  assert.deepEqual(DockLinePicks.pendingRanges(picks).map(lines => lines.path), ["b.ts"]);
  assert.equal(picks.saved.length, 1);
});
