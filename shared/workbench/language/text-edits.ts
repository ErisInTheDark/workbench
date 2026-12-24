/*
 * Exports:
 * - offsetAt/positionAt: between a text position (zero-based line, UTF-16 character) and a string offset, clamped to the text.
 * - rangeText: the text a range covers.
 * - wordRangeAt: the identifier around a position, or an empty range at it.
 * - applyTextEdits: a text with non-overlapping edits applied, all positions read against the original text.
 */
import type { TextEdit, TextPosition, TextRange } from "./project-language";

function lineStarts(text: string) {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charCodeAt(index);
    if (char === 13 && text.charCodeAt(index + 1) === 10) continue;
    if (char === 10 || char === 13) starts.push(index + 1);
  }
  return starts;
}

function lineEnd(text: string, starts: readonly number[], line: number) {
  let end = line + 1 < starts.length ? starts[line + 1]! : text.length;
  if (end > starts[line]! && text.charCodeAt(end - 1) === 10) end -= 1;
  if (end > starts[line]! && text.charCodeAt(end - 1) === 13) end -= 1;
  return end;
}

function offsetIn(text: string, starts: readonly number[], position: TextPosition) {
  if (position.line >= starts.length) return text.length;
  const start = starts[position.line]!;
  return Math.min(start + position.character, lineEnd(text, starts, position.line));
}

export function offsetAt(text: string, position: TextPosition) {
  return offsetIn(text, lineStarts(text), position);
}

export function positionAt(text: string, offset: number): TextPosition {
  const starts = lineStarts(text);
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  while (line + 1 < starts.length && starts[line + 1]! <= clamped) line += 1;
  return { line, character: Math.min(clamped, lineEnd(text, starts, line)) - starts[line]! };
}

export function rangeText(text: string, range: TextRange) {
  const starts = lineStarts(text);
  return text.slice(offsetIn(text, starts, range.start), offsetIn(text, starts, range.end));
}

const WORD = /[\p{L}\p{N}_$]/u;

export function wordRangeAt(text: string, position: TextPosition): TextRange {
  const offset = offsetAt(text, position);
  let start = offset, end = offset;
  while (start > 0 && WORD.test(text[start - 1]!)) start -= 1;
  while (end < text.length && WORD.test(text[end]!)) end += 1;
  return { start: positionAt(text, start), end: positionAt(text, end) };
}

export function applyTextEdits(text: string, edits: readonly TextEdit[]) {
  const starts = lineStarts(text);
  const located = edits.map((edit, order) => ({
    start: offsetIn(text, starts, edit.range.start), end: offsetIn(text, starts, edit.range.end), text: edit.text, order,
  })).sort((a, b) => a.start - b.start || a.order - b.order);
  let result = "", cursor = 0;
  for (const edit of located) {
    if (edit.start < cursor) throw new Error("Text edits overlap.");
    result += text.slice(cursor, edit.start) + edit.text;
    cursor = Math.max(cursor, edit.end);
  }
  return result + text.slice(cursor);
}
