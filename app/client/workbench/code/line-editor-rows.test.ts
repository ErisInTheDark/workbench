/*
 * Tests line picking's rows: every line a pick, unchanged runs their own chunks, removed lines unpickable.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { lineEditorRows, lineScopeRows } from "./line-editor-rows";

test("in a diff, every line picks its own number, removed lines pick nothing, and unchanged runs are chunks apart from the change", () => {
  const rows = lineScopeRows(lineEditorRows("a.ts", "a\nb\nc\n", "a\nB\nc\n", "unified", true));
  assert.deepEqual(rows.map(row => row.ids), [["1"], [], ["2"], ["3"], ["4"]]);
  const [before, removed, added, after] = rows.map(row => row.chunk);
  assert.equal(removed, added, "the change stays one chunk");
  assert.notEqual(before, added);
  assert.notEqual(after, added);
  assert.notEqual(before, after, "unchanged lines either side of a change are separate runs");
  assert.deepEqual(rows.map(row => row.group), [0, -1, 1, 2, 3], "range gestures cross unchanged and changed lines alike");
});

test("a file with no changes picks every line, all one chunk", () => {
  const rows = lineScopeRows(lineEditorRows("a.ts", "x\ny", "x\ny", "unified", true));
  assert.deepEqual(rows.map(row => row.ids), [["1"], ["2"]]);
  const [first, second] = rows.map(row => row.chunk);
  assert.equal(first, second);
  assert.notEqual(first, null);
});

test("in the markers layout, each run of one kind of line is its own chunk", () => {
  const rows = lineScopeRows(lineEditorRows("a.ts", "a\nb\nc\nd", "a\nB\nC\nd", "markers", true));
  assert.deepEqual(rows.map(row => row.ids), [["1"], ["2"], ["3"], ["4"]]);
  const [kept, changed, alsoChanged, keptAfter] = rows.map(row => row.chunk);
  assert.equal(changed, alsoChanged, "the two changed lines are one run");
  assert.notEqual(kept, changed);
  assert.notEqual(keptAfter, alsoChanged);
});
