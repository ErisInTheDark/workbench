/*
 * No exports. Build the bundled "Workbench Kaomoji" font family: routes every target codepoint to the first pinned
 * google/fonts source covering it, subsets each source to woff2 under app/client/static/fonts/kaomoji with its OFL
 * licence, and writes app/client/kaomoji-font.css with one unicode-range face per source and weight.
 * Fails when any sample kaomoji codepoint is left unrouted.
 * Usage: pnpm build:kaomoji-font
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Blob, Face } from "harfbuzzjs";
import subsetFont from "subset-font";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = path.join(root, "app", "client", "static", "fonts", "kaomoji");
const stylesheetPath = path.join(root, "app", "client", "kaomoji-font.css");
const cacheDirectory = path.join(os.tmpdir(), "workbench-kaomoji-font-sources");
const FAMILY = "Workbench Kaomoji";
const GOOGLE_FONTS_COMMIT = "ba5b6e57f9ba58c967fbe54dafb5eaa12fcc77c9";
const NOTO_AXES = { wdth: 100 };

/**
 * Every face declares the same weight groups: Chrome matches a family by one weight descriptor group only, so a face
 * with any other descriptor would never load.
 */
const WEIGHT_GROUPS = { regular: "100 549", bold: "550 900" };
const BOTH_WEIGHTS = Object.keys(WEIGHT_GROUPS);

/**
 * Pinned OFL sources; each file serves the weight groups it lists (variable and single-weight files serve both).
 * `copyright` marks a directory shipping no OFL.txt: its licence is the standard OFL text under that notice.
 */
const SOURCES = {
  mplusRounded: { directory: "mplusrounded1c", copyright: "Copyright 2016 The Rounded M+ Project Authors.", faces: [
    { file: "MPLUSRounded1c-Regular.ttf", weights: ["regular"] },
    { file: "MPLUSRounded1c-Bold.ttf", weights: ["bold"] },
  ] },
  notoSans: { directory: "notosans", faces: [{ file: "NotoSans[wdth,wght].ttf", weights: BOTH_WEIGHTS, axes: NOTO_AXES }] },
  notoSansMath: { directory: "notosansmath", faces: [{ file: "NotoSansMath-Regular.ttf", weights: BOTH_WEIGHTS }] },
  notoSymbols2: { directory: "notosanssymbols2", faces: [{ file: "NotoSansSymbols2-Regular.ttf", weights: BOTH_WEIGHTS }] },
  notoSymbols: { directory: "notosanssymbols", faces: [{ file: "NotoSansSymbols[wght].ttf", weights: BOTH_WEIGHTS }] },
  notoSansJp: { directory: "notosansjp", faces: [{ file: "NotoSansJP[wght].ttf", weights: BOTH_WEIGHTS }] },
  notoSansKr: { directory: "notosanskr", faces: [{ file: "NotoSansKR[wght].ttf", weights: BOTH_WEIGHTS }] },
  notoCanadian: { directory: "notosanscanadianaboriginal", faces: [{ file: "NotoSansCanadianAboriginal[wght].ttf", weights: BOTH_WEIGHTS }] },
  notoThai: { directory: "notosansthai", faces: [{ file: "NotoSansThai[wdth,wght].ttf", weights: BOTH_WEIGHTS, axes: NOTO_AXES }] },
  notoArabic: { directory: "notosansarabic", faces: [{ file: "NotoSansArabic[wdth,wght].ttf", weights: BOTH_WEIGHTS, axes: NOTO_AXES }] },
  notoGujarati: { directory: "notosansgujarati", faces: [{ file: "NotoSansGujarati[wdth,wght].ttf", weights: BOTH_WEIGHTS, axes: NOTO_AXES }] },
  notoOriya: { directory: "notosansoriya", faces: [{ file: "NotoSansOriya[wdth,wght].ttf", weights: BOTH_WEIGHTS, axes: NOTO_AXES }] },
  notoKannada: { directory: "notosanskannada", faces: [{ file: "NotoSansKannada[wdth,wght].ttf", weights: BOTH_WEIGHTS, axes: NOTO_AXES }] },
  notoYi: { directory: "notosansyi", faces: [{ file: "NotoSansYi-Regular.ttf", weights: BOTH_WEIGHTS }] },
};

const block = (start, end) => ({ start, end });
const chars = (text) => [...text].map((char) => block(char.codePointAt(0), char.codePointAt(0)));

/** Target codepoints and their ordered sources; a whole route goes to its first covering source per codepoint. */
const ROUTES = [
  { sources: ["mplusRounded", "notoSans"], ranges: [block(0x20, 0x7e), block(0xa0, 0xff), block(0x370, 0x3ff)] },
  // Modifier letters and combining marks share one source so base-plus-mark clusters never split across faces.
  { sources: ["notoSans", "notoSansMath"], ranges: [
    block(0x250, 0x36f), block(0x1d00, 0x1dbf), block(0x2000, 0x206f), block(0x2070, 0x209f),
  ] },
  { sources: ["mplusRounded", "notoSymbols2", "notoSansMath", "notoSymbols", "notoSansJp", "notoSans"], ranges: [
    block(0x2190, 0x21ff), block(0x2200, 0x22ff), block(0x2300, 0x23ff), block(0x2500, 0x25ff),
    block(0x2600, 0x26ff), block(0x2700, 0x27bf), block(0x2900, 0x297f), block(0x2b00, 0x2bff), block(0x2e00, 0x2e7f),
  ] },
  { sources: ["mplusRounded", "notoSansJp"], ranges: [
    block(0x3000, 0x30ff), block(0x31f0, 0x31ff), block(0xfe30, 0xfe4f), block(0xff00, 0xffef), ...chars("灬益皿口囧"),
  ] },
  { sources: ["notoSansKr"], ranges: [block(0x3130, 0x318f)] },
  { sources: ["notoCanadian"], ranges: [block(0x1400, 0x167f)] },
  { sources: ["notoThai"], ranges: chars("๑ง๏") },
  { sources: ["notoArabic"], ranges: chars("٩۶وﻭ") },
  { sources: ["notoGujarati"], ranges: chars("૭") },
  { sources: ["notoOriya"], ranges: chars("୧") },
  { sources: ["notoKannada"], ranges: chars("ಠ") },
  { sources: ["notoYi"], ranges: chars("꒰꒱") },
];

const SAMPLE = `♡♥ʚɞヾ(≧▽≦)ﾉ｡˃ᵕ˂๑╹◡✿◠‿＾ᴗ˶ˆᗜ˵٩ˊˋوﻭ◕ヮ':･ﾟ✧•̀ง•́ω୧⌄૭灬˘︶≖☆⤙¬Ò﹏Óㅂᗝ￣ゞ¯⊙ˍ☉・？╥;°ㅁΣロ︿₃っ╭╮̩͈
ツ┐ヘ┌╯□︵┻━ಠ益ノʕᴥʔづ۶^ᵒ⸜⸝◜◝₊˖꒰꒱`;

async function sourceFont(directory, file) {
  const cached = path.join(cacheDirectory, directory, file);
  try {
    return await readFile(cached);
  } catch {
    const url = `https://raw.githubusercontent.com/google/fonts/${GOOGLE_FONTS_COMMIT}/ofl/${directory}/${encodeURIComponent(file)}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Fetching ${url} failed: ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    await mkdir(path.dirname(cached), { recursive: true });
    await writeFile(cached, bytes);
    return bytes;
  }
}

function coverage(bytes) {
  return new Set(new Face(new Blob(bytes)).collectUnicodes());
}

function unicodeRange(codepoints) {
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

const coverageBySource = new Map();
for (const [id, source] of Object.entries(SOURCES)) {
  coverageBySource.set(id, coverage(await sourceFont(source.directory, source.faces[0].file)));
}

const routed = new Map(Object.keys(SOURCES).map((id) => [id, new Set()]));
const claimed = new Set();
for (const route of ROUTES) {
  for (const { start, end } of route.ranges) {
    for (let codepoint = start; codepoint <= end; codepoint += 1) {
      if (claimed.has(codepoint)) continue;
      const source = route.sources.find((id) => coverageBySource.get(id).has(codepoint));
      if (!source) continue;
      routed.get(source).add(codepoint);
      claimed.add(codepoint);
    }
  }
}

const unrouted = [...new Set([...SAMPLE.replace(/\s/g, "")].map((char) => char.codePointAt(0)))]
  .filter((codepoint) => !claimed.has(codepoint));
if (unrouted.length) {
  throw new Error(`Sample kaomoji codepoints have no source: ${unrouted.map((codepoint) => `${String.fromCodePoint(codepoint)} U+${codepoint.toString(16)}`).join(", ")}`);
}

await mkdir(outputDirectory, { recursive: true });
for (const entry of await readdir(outputDirectory)) await rm(path.join(outputDirectory, entry));

const faces = [];
let totalBytes = 0;
for (const [id, source] of Object.entries(SOURCES)) {
  const codepoints = routed.get(id);
  if (!codepoints.size) continue;
  const text = String.fromCodePoint(...codepoints);
  for (const face of source.faces) {
    const subset = await subsetFont(await sourceFont(source.directory, face.file), text, {
      targetFormat: "woff2", ...face.axes ? { variationAxes: face.axes } : {},
    });
    const fileName = source.faces.length > 1 ? `${id}-${face.weights.join("-")}.woff2` : `${id}.woff2`;
    await writeFile(path.join(outputDirectory, fileName), subset);
    totalBytes += subset.length;
    for (const group of face.weights) faces.push({ fileName, weight: WEIGHT_GROUPS[group], range: unicodeRange(codepoints) });
    console.log(`${fileName}: ${codepoints.size} codepoints, ${subset.length} bytes`);
  }
  await writeFile(path.join(outputDirectory, `OFL-${id}.txt`), await licenceText(source));
}

async function licenceText(source) {
  const directory = source.copyright ? SOURCES.notoSans.directory : source.directory;
  const url = `https://raw.githubusercontent.com/google/fonts/${GOOGLE_FONTS_COMMIT}/ofl/${directory}/OFL.txt`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Fetching ${url} failed: ${response.status}`);
  const text = await response.text();
  return source.copyright ? text.replace(/^[^\n]*/, source.copyright) : text;
}

const rules = faces.map((face) => [
  "@font-face {",
  `  font-family: "${FAMILY}";`,
  "  font-style: normal;",
  `  font-weight: ${face.weight};`,
  "  font-display: swap;",
  `  src: url("/fonts/kaomoji/${face.fileName}") format("woff2");`,
  `  unicode-range: ${face.range};`,
  "}",
].join("\n"));
await writeFile(stylesheetPath, [
  `/* Generated by scripts/build-kaomoji-font.mjs (pnpm build:kaomoji-font); do not edit. "${FAMILY}" faces for detected kaomoji. */`,
  ...rules,
  "",
].join("\n\n").replace(/\n\n$/, "\n"));
console.log(`${faces.length} faces, ${totalBytes} bytes in ${path.relative(root, outputDirectory)}`);
