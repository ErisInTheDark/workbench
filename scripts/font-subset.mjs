/*
 * Shared steps of the bundled font generators (build-kaomoji-font.mjs, build-ui-fonts.mjs).
 * - GOOGLE_FONTS: the pinned google/fonts commit every generator reads.
 * - MONO_CELL: the code column width in em every mono face and code kaomoji box keeps.
 * - pinnedFile: raw GitHub url of one file in a repository at a pinned commit.
 * - fetchBytes: download a url once, cached in the OS temp folder across runs.
 * - fetchText: fetchBytes decoded as utf-8 text.
 * - coverage: the set of codepoints a font file maps.
 * - variationAxes: a font file's variation axes by tag, with min, default and max.
 * - glyphAdvances: a font file's glyph advance per codepoint, in em.
 * - lineBoxDescriptors: the @font-face metric overrides giving a face the line box every bundled face shares.
 * - subsetWoff2: subset a font to codepoints as woff2, pinning the given variation axes.
 * - unicodeRange: format codepoints as a compact CSS unicode-range.
 * - resetDirectory: create an output folder and empty it.
 * - writeFaceStylesheet: write generated @font-face rules under a "do not edit" header.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Blob, Face, Font } from "harfbuzzjs";
import subsetFont from "subset-font";

export const GOOGLE_FONTS = { repository: "google/fonts", commit: "ba5b6e57f9ba58c967fbe54dafb5eaa12fcc77c9" };

const cacheDirectory = path.join(os.tmpdir(), "workbench-font-sources");

export function pinnedFile({ repository, commit }, filePath) {
  return `https://raw.githubusercontent.com/${repository}/${commit}/${filePath.split("/").map(encodeURIComponent).join("/")}`;
}

async function fetchOk(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Fetching ${url} failed: ${response.status}`);
  return response;
}

export async function fetchBytes(url) {
  const cached = path.join(cacheDirectory, ...decodeURIComponent(new URL(url).pathname).split("/").filter(Boolean));
  try {
    return await readFile(cached);
  } catch {
    const bytes = Buffer.from(await (await fetchOk(url)).arrayBuffer());
    await mkdir(path.dirname(cached), { recursive: true });
    await writeFile(cached, bytes);
    return bytes;
  }
}

export async function fetchText(url) {
  return (await fetchBytes(url)).toString("utf8");
}

export function coverage(bytes) {
  return new Set(new Face(new Blob(bytes)).collectUnicodes());
}

export function variationAxes(bytes) {
  return new Face(new Blob(bytes)).getAxisInfos();
}

/** Each codepoint's glyph advance in em; codepoints the font lacks are left out. */
export function glyphAdvances(bytes, codepoints) {
  const face = new Face(new Blob(bytes));
  const font = new Font(face);
  const advances = new Map();
  for (const codepoint of codepoints) {
    const glyph = font.nominalGlyph(codepoint);
    if (glyph) advances.set(codepoint, font.glyphHAdvance(glyph) / face.upem);
  }
  return advances;
}

/**
 * Every bundled face shares one line box in em. Chrome paints each run at its font's ascent rounded to whole pixels,
 * so faces mixed on one line at one font size only stay on a shared baseline when their ascents match exactly.
 */
/** Code column width in em: mono faces scale to it, and kaomoji glyphs in code box to one or two of it. */
export const MONO_CELL = 0.564;

const LINE_ASCENT = 0.92;
const LINE_DESCENT = 0.23;

const percent = (value) => `${(value * 100).toFixed(2)}%`;

/** Metric descriptors for a face drawn at `scale`; `size-adjust` scales the overrides too, so they are divided back out. */
export function lineBoxDescriptors(scale = 1) {
  return {
    ...scale === 1 ? {} : { "size-adjust": percent(scale) },
    "ascent-override": percent(LINE_ASCENT / scale),
    "descent-override": percent(LINE_DESCENT / scale),
    "line-gap-override": "0%",
  };
}

export function subsetWoff2(bytes, codepoints, axes) {
  return subsetFont(bytes, String.fromCodePoint(...codepoints), { targetFormat: "woff2", ...axes ? { variationAxes: axes } : {} });
}

export function unicodeRange(codepoints) {
  const sorted = [...codepoints].sort((a, b) => a - b);
  const ranges = [];
  for (const codepoint of sorted) {
    const last = ranges.at(-1);
    if (last && last.end === codepoint - 1) last.end = codepoint;
    else ranges.push({ start: codepoint, end: codepoint });
  }
  const hex = (value) => value.toString(16).toUpperCase().padStart(4, "0");
  return ranges.map(({ start, end }) => start === end ? `U+${hex(start)}` : `U+${hex(start)}-${hex(end)}`).join(", ");
}

export async function resetDirectory(directory) {
  await mkdir(directory, { recursive: true });
  for (const entry of await readdir(directory)) await rm(path.join(directory, entry));
}

/** `faces`: { family, style?, weight, url, range, descriptors? }; style defaults to normal, descriptors add metric overrides. */
export async function writeFaceStylesheet(stylesheetPath, header, faces) {
  const rules = faces.map((face) => [
    "@font-face {",
    `  font-family: "${face.family}";`,
    `  font-style: ${face.style ?? "normal"};`,
    `  font-weight: ${face.weight};`,
    "  font-display: swap;",
    `  src: url("${face.url}") format("woff2");`,
    `  unicode-range: ${face.range};`,
    ...Object.entries(face.descriptors ?? {}).map(([name, value]) => `  ${name}: ${value};`),
    "}",
  ].join("\n"));
  await writeFile(stylesheetPath, [`/* ${header} */`, ...rules, ""].join("\n\n").replace(/\n\n$/, "\n"));
}
