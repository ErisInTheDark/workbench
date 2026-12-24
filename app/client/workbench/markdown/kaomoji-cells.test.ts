import assert from "node:assert/strict";
import test from "node:test";

import { kaomojiCells } from "./kaomoji-cells";
import { KAOMOJI_WIDE_RANGES } from "./kaomoji-wide";

const isWide = (char: string) => {
  const codepoint = char.codePointAt(0)!;
  return KAOMOJI_WIDE_RANGES.some(([start, end]) => codepoint >= start && codepoint <= end);
};

test("combining marks stay in their base's cell", () => {
  const cells = kaomojiCells("(˘͈ᵕ˘͈)");
  assert.deepEqual(cells.map(cell => cell.text), ["(", "˘͈", "ᵕ", "˘͈", ")"]);
  assert.deepEqual(cells.map(cell => cell.text).join(""), "(˘͈ᵕ˘͈)");
});

test("ascii is left to the code font and everything else takes the columns its glyph spans", () => {
  for (const cell of kaomojiCells("ヾ(≧▽≦)ﾉ ¯\\_(ツ)_/¯ (｡•̀ᴗ-)✧ ʕ•ᴥ•ʔ")) {
    if (cell.text.codePointAt(0)! < 0x80) assert.equal(cell.cells, null, cell.text);
    else assert.equal(cell.cells, isWide(cell.text) ? 2 : 1, cell.text);
  }
});

test("the generated table marks fullwidth kaomoji glyphs wide and halfwidth ones narrow", () => {
  assert.ok(["≧", "▽", "♡", "ツ"].every(isWide));
  assert.ok(["ﾉ", "･", "｡", "•"].every(char => !isWide(char)));
});
