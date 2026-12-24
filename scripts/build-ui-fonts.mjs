/*
 * No exports. Build the bundled UI font families that theme.css font sets name: subsets each pinned OFL source to the
 * text ranges it covers as woff2 under app/client/static/fonts/ui with its licence, and writes app/client/ui-fonts.css.
 * Variable faces keep their weight and optical size axes; every other axis is pinned to its default. Every face gets
 * metric overrides for one shared line box, and mono faces scale to one shared column width.
 * Usage: pnpm build:ui-fonts
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  GOOGLE_FONTS, coverage, fetchBytes, fetchText, fontMetrics, pinnedFile, resetDirectory, subsetWoff2, unicodeRange, variationAxes,
  writeFaceStylesheet,
} from "./font-subset.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = path.join(root, "app", "client", "static", "fonts", "ui");
const stylesheetPath = path.join(root, "app", "client", "ui-fonts.css");
const MONASPACE = { repository: "githubnext/monaspace", commit: "f31794b6e9e65698a062262e2f826f679dcb7070" };
const KEPT_AXES = new Set(["wght", "opsz"]);
/** Every face's line box in em, cap height centred in it, so swapping fonts never clips or shifts tight one-line boxes. */
const LINE_BOX = 1.15;
/** Mono faces scale until a digit spans this many em, so every code font keeps one column width. */
const MONO_CELL = 0.6;

const googleFonts = (directory) => ({ file: (name) => `ofl/${directory}/${name}`, licence: `ofl/${directory}/OFL.txt`, pin: GOOGLE_FONTS });
const variable = (file, style = "normal") => ({ file, style });
const staticWeight = (file, weight, style = "normal") => ({ file, weight, style });

/** Families theme.css font sets use; each face's weight is its file's wght axis range unless it is a static weight. */
const FAMILIES = [
  { id: "hankengrotesk", family: "Hanken Grotesk", source: googleFonts("hankengrotesk"), faces: [
    variable("HankenGrotesk[wght].ttf"), variable("HankenGrotesk-Italic[wght].ttf", "italic"),
  ] },
  { id: "inter", family: "Inter", source: googleFonts("inter"), faces: [
    variable("Inter[opsz,wght].ttf"), variable("Inter-Italic[opsz,wght].ttf", "italic"),
  ] },
  { id: "azeretmono", family: "Azeret Mono", mono: true, source: googleFonts("azeretmono"), faces: [
    variable("AzeretMono[wght].ttf"), variable("AzeretMono-Italic[wght].ttf", "italic"),
  ] },
  { id: "mali", family: "Mali", source: googleFonts("mali"), faces: [
    staticWeight("Mali-Light.ttf", 300), staticWeight("Mali-LightItalic.ttf", 300, "italic"),
    staticWeight("Mali-Regular.ttf", 400), staticWeight("Mali-Italic.ttf", 400, "italic"),
    staticWeight("Mali-Medium.ttf", 500), staticWeight("Mali-MediumItalic.ttf", 500, "italic"),
    staticWeight("Mali-SemiBold.ttf", 600), staticWeight("Mali-SemiBoldItalic.ttf", 600, "italic"),
    staticWeight("Mali-Bold.ttf", 700), staticWeight("Mali-BoldItalic.ttf", 700, "italic"),
  ] },
  { id: "fredoka", family: "Fredoka", source: googleFonts("fredoka"), faces: [variable("Fredoka[wdth,wght].ttf")] },
  { id: "literata", family: "Literata", source: googleFonts("literata"), faces: [
    variable("Literata[opsz,wght].ttf"), variable("Literata-Italic[opsz,wght].ttf", "italic"),
  ] },
  { id: "monaspacexenon", family: "Monaspace Xenon", mono: true, source: {
    file: (name) => `fonts/Variable Fonts/Monaspace Xenon/${name}`, licence: "LICENSE", pin: MONASPACE,
  }, faces: [variable("Monaspace Xenon Var.ttf")] },
];

const block = (start, end) => ({ start, end });

/** Text ranges bundled from each font: latin with vietnamese, greek, cyrillic, punctuation and common symbols. */
const TEXT_RANGES = [
  block(0x20, 0x7e), block(0xa0, 0x24f), block(0x250, 0x36f), block(0x370, 0x3ff), block(0x400, 0x52f),
  block(0x1e00, 0x1eff), block(0x2000, 0x214f), block(0x2150, 0x23ff), block(0x2460, 0x27bf), block(0xfb00, 0xfb06),
];

await resetDirectory(outputDirectory);

const faces = [];
let totalBytes = 0;
const percent = (value) => `${(value * 100).toFixed(2)}%`;

/** Metric overrides; `size-adjust` scales the overrides too, so they are divided back out. */
function metricDescriptors(bytes, mono) {
  const { capHeight, advance } = fontMetrics(bytes, "0");
  const scale = mono ? MONO_CELL / advance : 1;
  const ascent = (LINE_BOX + capHeight * scale) / 2;
  return {
    ...mono ? { "size-adjust": percent(scale) } : {},
    "ascent-override": percent(ascent / scale),
    "descent-override": percent((LINE_BOX - ascent) / scale),
    "line-gap-override": "0%",
  };
}

for (const { id, family, mono = false, source, faces: sourceFaces } of FAMILIES) {
  for (const face of sourceFaces) {
    const bytes = await fetchBytes(pinnedFile(source.pin, source.file(face.file)));
    const covered = coverage(bytes);
    const codepoints = TEXT_RANGES.flatMap(({ start, end }) => Array.from({ length: end - start + 1 }, (_, index) => start + index))
      .filter((codepoint) => covered.has(codepoint));
    const axes = variationAxes(bytes);
    const pinned = Object.fromEntries(Object.values(axes).filter((axis) => !KEPT_AXES.has(axis.tag)).map((axis) => [axis.tag, axis.default]));
    const subset = await subsetWoff2(bytes, codepoints, Object.keys(pinned).length ? pinned : undefined);
    const weight = face.weight ?? (axes.wght ? `${axes.wght.min} ${axes.wght.max}` : 400);
    const fileName = `${id}-${face.weight ?? "variable"}${face.style === "italic" ? "-italic" : ""}.woff2`;
    await writeFile(path.join(outputDirectory, fileName), subset);
    totalBytes += subset.length;
    faces.push({
      family, style: face.style, weight, url: `/fonts/ui/${fileName}`, range: unicodeRange(codepoints),
      descriptors: metricDescriptors(bytes, mono),
    });
    console.log(`${fileName}: ${codepoints.length} codepoints, ${subset.length} bytes`);
  }
  await writeFile(path.join(outputDirectory, `OFL-${id}.txt`), await fetchText(pinnedFile(source.pin, source.licence)));
}

await writeFaceStylesheet(stylesheetPath, "Generated by scripts/build-ui-fonts.mjs (pnpm build:ui-fonts); do not edit. Bundled families theme.css font sets name.", faces);
console.log(`${faces.length} faces, ${totalBytes} bytes in ${path.relative(root, outputDirectory)}`);
