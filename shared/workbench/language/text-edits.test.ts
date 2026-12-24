/*
 * No production exports. Protects position math across line endings and simultaneous edit application.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { applyTextEdits, offsetAt, positionAt, rangeText, wordRangeAt } from "./text-edits";

const range = (startLine: number, startCharacter: number, endLine: number, endCharacter: number) => ({
  start: { line: startLine, character: startCharacter }, end: { line: endLine, character: endCharacter },
});

test("positions count lines across \\n, \\r\\n and \\r, and clamp past a line's end before its line break", () => {
  const text = "ab\r\ncd\ref\ngh";
  assert.equal(offsetAt(text, { line: 1, character: 1 }), 5);
  assert.equal(offsetAt(text, { line: 0, character: 99 }), 2);
  assert.equal(offsetAt(text, { line: 9, character: 0 }), text.length);
  assert.deepEqual(positionAt(text, 8), { line: 2, character: 1 });
  assert.deepEqual(positionAt(text, 3), { line: 0, character: 2 });
  assert.equal(rangeText(text, range(0, 1, 2, 1)), "b\r\ncd\re");
});

test("edits apply against the original text whatever their order, and overlapping edits are refused", () => {
  const text = "one two\nthree";
  assert.equal(applyTextEdits(text, [
    { range: range(1, 0, 1, 5), text: "3" },
    { range: range(0, 0, 0, 3), text: "1" },
    { range: range(0, 3, 0, 3), text: "!" },
  ]), "1! two\n3");
  assert.throws(() => applyTextEdits(text, [{ range: range(0, 0, 0, 5), text: "" }, { range: range(0, 4, 0, 6), text: "" }]));
});

test("the word around a position spans identifier characters only", () => {
  const text = "let $fooBar = 1;";
  assert.deepEqual(wordRangeAt(text, { line: 0, character: 7 }), range(0, 4, 0, 11));
  assert.deepEqual(wordRangeAt(text, { line: 0, character: 12 }), range(0, 12, 0, 12));
});
