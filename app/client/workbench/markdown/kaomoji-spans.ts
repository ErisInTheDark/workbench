/*
 * Exports:
 * - KaomojiPart: a run of plain text or one whole kaomoji (face with its arms and sparkles, or a standalone decoration).
 * - splitKaomoji: split text around kaomoji containing non-ascii face characters; prose brackets, arrows, bullets and other scripts stay text.
 *   Code passes `decorations: false` so only bracket faces count.
 */

export type KaomojiPart = { kind: "text" | "kaomoji"; text: string };

/** Letters kaomoji borrow as eyes, mouths, cheeks and arms; any other letter inside brackets marks prose. */
const FACE_LETTERS = new Set([..."ʚɞʕʔᴗᴥᵕᵔᵒᗜᗝωΣ๑ง๏ಠ٩۶وﻭ૭୧ㅂㅁﾉﾟ･｡ツノヮゞヾっづヘロ灬益皿ÒÓòó₃"]);
/** Non-ascii punctuation that belongs to prose, never to a face. */
const PROSE_PUNCTUATION = new Set([..."“”‘’„«»‹›—–…·‐‑‒、。「」『』〈〉《》【】〔〕‰′″§¶†‡¡¿"]);
/** Decorations that count as kaomoji on their own: hearts, stars, sparkles, flowers, notes. Box drawing is checked by range. */
const DECORATIONS = new Set([..."♡♥❤❣★☆✩✪✫✬✭✮✯✰⋆✦✧✿❀❁✾♪♫♬˚₊‧"]);
const ASCII_ARMS = new Set([..."\\/_*':"]);
const FACE_GROUP = /[(（ʕ꒰]([^()（）ʕʔ꒰꒱\n]{1,24}?)[)）ʔ꒱]/gu;
const FACE_SYMBOL = /[\p{S}\p{M}\p{Lm}\p{P}]/u;
const MAX_INNER_LENGTH = 24;

function isFaceChar(char: string) {
  if (FACE_LETTERS.has(char)) return true;
  if (char.codePointAt(0)! < 0x80 || PROSE_PUNCTUATION.has(char)) return false;
  return FACE_SYMBOL.test(char);
}

function isDecoration(char: string) {
  const codePoint = char.codePointAt(0)!;
  return DECORATIONS.has(char) || (codePoint >= 0x2500 && codePoint <= 0x257f);
}

function isArm(char: string) {
  return isFaceChar(char) || ASCII_ARMS.has(char);
}

function isAscii(char: string) {
  return char.codePointAt(0)! < 0x80;
}

/** A face holds a face character and no prose: no digits, no ascii words, no letters faces never borrow. */
function isFaceInner(inner: string) {
  const chars = [...inner];
  if (chars.length > MAX_INNER_LENGTH) return false;
  let hasFace = false;
  let asciiLetters = 0;
  let asciiLetterRun = 0;
  for (const char of chars) {
    if (/[0-9]/.test(char)) return false;
    if (/[A-Za-z]/.test(char)) {
      asciiLetters += 1;
      asciiLetterRun += 1;
      if (asciiLetterRun >= 2) return false;
      continue;
    }
    asciiLetterRun = 0;
    if (isFaceChar(char)) hasFace = true;
    else if (/[\p{L}\p{N}]/u.test(char)) return false;
  }
  return hasFace && !(asciiLetters > 0 && /\s/.test(inner));
}

/** Grows a face over touching arm characters, dropping ascii arms left dangling at either end. */
function faceBounds(chars: readonly string[], start: number, end: number, floor: number) {
  let left = start;
  while (left > floor && isArm(chars[left - 1]!)) left -= 1;
  while (left < start && isAscii(chars[left]!)) left += 1;
  let right = end;
  while (right < chars.length && isArm(chars[right]!)) right += 1;
  while (right > end && isAscii(chars[right - 1]!)) right -= 1;
  return { left, right };
}

function faceSpans(chars: readonly string[]) {
  const text = chars.join("");
  const unitToChar = new Map<number, number>();
  let unit = 0;
  chars.forEach((char, index) => { unitToChar.set(unit, index); unit += char.length; });
  unitToChar.set(unit, chars.length);
  const spans: Array<{ left: number; right: number }> = [];
  for (const match of text.matchAll(FACE_GROUP)) {
    if (!isFaceInner(match[1]!)) continue;
    const start = unitToChar.get(match.index)!;
    const end = unitToChar.get(match.index + match[0].length)!;
    const floor = spans.at(-1)?.right ?? 0;
    if (start < floor) continue;
    spans.push(faceBounds(chars, start, end, floor));
  }
  return spans;
}

/** Runs of face characters holding a decoration, found in the text between faces. */
function decorationSpans(chars: readonly string[], from: number, to: number) {
  const spans: Array<{ left: number; right: number }> = [];
  let index = from;
  while (index < to) {
    if (!isFaceChar(chars[index]!) && !isDecoration(chars[index]!)) { index += 1; continue; }
    const left = index;
    let decorated = false;
    while (index < to && (isFaceChar(chars[index]!) || isDecoration(chars[index]!))) {
      decorated ||= isDecoration(chars[index]!);
      index += 1;
    }
    if (decorated) spans.push({ left, right: index });
  }
  return spans;
}

/** `decorations: false` finds faces only, for code, where box drawing and lone symbols are content rather than kaomoji. */
export function splitKaomoji(text: string, { decorations = true }: { decorations?: boolean } = {}): KaomojiPart[] {
  const chars = [...text];
  const faces = faceSpans(chars);
  const spans: Array<{ left: number; right: number }> = [];
  let cursor = 0;
  for (const face of [...faces, { left: chars.length, right: chars.length }]) {
    if (decorations) spans.push(...decorationSpans(chars, cursor, face.left));
    if (face.left < face.right) spans.push(face);
    cursor = face.right;
  }
  const parts: KaomojiPart[] = [];
  let last = 0;
  for (const span of spans) {
    if (span.left > last) parts.push({ kind: "text", text: chars.slice(last, span.left).join("") });
    parts.push({ kind: "kaomoji", text: chars.slice(span.left, span.right).join("") });
    last = span.right;
  }
  if (last < chars.length) parts.push({ kind: "text", text: chars.slice(last).join("") });
  return parts;
}
