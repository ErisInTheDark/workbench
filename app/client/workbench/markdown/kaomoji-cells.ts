/*
 * Exports:
 * - KaomojiCell: one grapheme cluster of a kaomoji and the code columns it spans, or null for ascii left to the code font.
 * - kaomojiCells: split a kaomoji into cells so each glyph can sit in a box exactly one or two code columns wide.
 */
import { KAOMOJI_WIDE_RANGES } from "./kaomoji-wide";

export type KaomojiCell = { text: string; cells: 1 | 2 | null };

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function isWide(codepoint: number) {
  let low = 0;
  let high = KAOMOJI_WIDE_RANGES.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [start, end] = KAOMOJI_WIDE_RANGES[middle]!;
    if (codepoint < start) high = middle - 1;
    else if (codepoint > end) low = middle + 1;
    else return true;
  }
  return false;
}

/** A cluster's base character decides its width, so combining marks ride along in their base's box. */
export function kaomojiCells(text: string): KaomojiCell[] {
  return [...graphemes.segment(text)].map(({ segment }) => {
    const base = segment.codePointAt(0)!;
    return { text: segment, cells: base < 0x80 ? null : isWide(base) ? 2 : 1 };
  });
}
