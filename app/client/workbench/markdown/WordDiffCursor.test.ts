/*
 * No exports. Wards for suggestion word diffs: changed words are marked on the side that has them, runs drawn
 * separately never merge, atoms compare whole by identity, and runs past the recorded text stay unmarked.
 */
import assert from "node:assert/strict";
import test from "node:test";
import WordDiffCursor from "./WordDiffCursor";

type Run = string | { atom: string };

function walk(cursor: WordDiffCursor, runs: readonly Run[]) {
  return runs.map((run) => typeof run === "string"
    ? cursor.text(run).filter((piece) => piece.changed).map((piece) => piece.text)
    : cursor.atom(run.atom));
}

function diff(removed: readonly Run[], added: readonly Run[]) {
  const cursors = WordDiffCursor.diff((cursor) => walk(cursor, removed), (cursor) => walk(cursor, added));
  return { added: walk(cursors.added, added), removed: walk(cursors.removed, removed) };
}

test("changed words are marked on their own side, across separately drawn runs", () => {
  const result = diff(["Quote each ", "note", " since then."], ["Quote every ", "note", " since the last round."]);
  assert.deepEqual(result.removed, [["each"], [], ["then"]]);
  assert.deepEqual(result.added, [["every"], [], ["the last round"]]);
});

test("words in separate runs never merge into one changed token", () => {
  const result = diff(["end", "Start"], ["end", "Begin"]);
  assert.deepEqual(result.removed, [[], ["Start"]]);
  assert.deepEqual(result.added, [[], ["Begin"]]);
});

test("whitespace joining a changed run to the next stays unmarked", () => {
  const result = diff(["say what new ", "Q"], ["say ", "R"]);
  assert.deepEqual(result.removed, [["what new"], ["Q"]]);
});

test("atoms compare whole by identity", () => {
  const result = diff(["see ", { atom: "a.ts" }, { atom: "b.ts" }], ["see ", { atom: "a.ts" }, { atom: "c.ts" }]);
  assert.deepEqual(result.removed, [[], false, true]);
  assert.deepEqual(result.added, [[], false, true]);
});

test("runs past the recorded text stay unmarked", () => {
  const cursors = WordDiffCursor.diff((cursor) => walk(cursor, ["old"]), (cursor) => walk(cursor, ["new"]));
  walk(cursors.added, ["new"]);
  assert.deepEqual(cursors.added.text("late words"), [{ changed: false, text: "late words" }]);
  assert.equal(cursors.added.atom("late.ts"), false);
});
