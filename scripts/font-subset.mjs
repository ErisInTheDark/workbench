/*
 * Shared steps of the bundled font generators (build-kaomoji-font.mjs, build-ui-fonts.mjs).
 * - GOOGLE_FONTS: the pinned google/fonts commit every generator reads.
 * - pinnedFile: raw GitHub url of one file in a repository at a pinned commit.
 * - fetchBytes: download a url once, cached in the OS temp folder across runs.
 * - fetchText: download a url as text, uncached.
 * - coverage: the set of codepoints a font file maps.
 * - variationAxes: a font file's variation axes by tag, with min, default and max.
 * - fontMetrics: a font file's cap height and one character's advance, in em.
 * - subsetWoff2: subset a font to codepoints as woff2, pinning the given variation axes.
 * - unicodeRange: format codepoints as a compact CSS unicode-range.
 * - resetDirectory: create an output folder and empty it.
 * - writeFaceStylesheet: write generated @font-face rules under a "do not edit" header.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Blob, Face, Font, MetricsTag } from "harfbuzzjs";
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
  return (await fetchOk(url)).text();
}

export function coverage(bytes) {
  return new Set(new Face(new Blob(bytes)).collectUnicodes());
}

export function variationAxes(bytes) {
  return new Face(new Blob(bytes)).getAxisInfos();
}

/** Cap height and the advance of `char`, in em. */
export function fontMetrics(bytes, char) {
  const face = new Face(new Blob(bytes));
  const font = new Font(face);
  return {
    capHeight: font.getMetricPositionWithFallback(MetricsTag.CAP_HEIGHT) / face.upem,
    advance: font.glyphHAdvance(font.nominalGlyph(char.codePointAt(0))) / face.upem,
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
