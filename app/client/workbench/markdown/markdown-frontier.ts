/*
 * Exports:
 * - findHeldInlineFrontierStart: where trailing streamed inline text must stay hidden because its meaning is not locked in yet.
 * - isHeldFrontierLine: whether a streamed final line shows nothing yet or could still become a block marker, so its block must not render.
 */

import { THREAD_INLINE_HTML_TAG_NAMES } from "./inline-html-tags";
import { isAutolinkBoundary } from "./markdown-file-autolinks";
import { readThreadComponentMarkup } from "workbench-shared/workbench/thread/thread-component-markup";

const FRONTIER_TAG_NAMES = [
  ...THREAD_INLINE_HTML_TAG_NAMES,
  "color",
  "colour",
  "details",
  "icon",
  "notice",
  "plan",
  "set-state",
  "summary",
];
const PARTIAL_TAG = /^<\/?([a-z-]*)(\s[^<>\n]*)?$/i;
const PARTIAL_COMMENT = /^<!-{0,2}$/;
const PARTIAL_LINK = /^\[[^\]\n]*(?:\](?:\([^)\n]*)?)?$/;
const PARTIAL_IMAGE = /^!(?:\[[^\]\n]*(?:\](?:\([^)\n]*)?)?)?$/;
const PARTIAL_MENTION = /^#(?:\[[^\]\n]*)?$/;
/** Block prefixes that render before any content: quote, heading, list markers. */
const BLOCK_LINE_PREFIX = /^\s*(?:(?:>\s?)|(?:#{1,6}(?:\s+|$))|(?:(?:[-*+]|\d+[.)])(?:\s+|$)))*/;
const PARTIAL_FENCE_OPENER = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?`{3,}[^`]*$/;
/** A lone first word that could still become a block marker: an ordered list number, a rule, fence or table edge. */
const PARTIAL_BLOCK_MARKER = /^(?:\d+|[-*+_=~`#>|]+)$/;
/** A known block tag on its own line waits for its newline before it opens. */
const WHOLE_BLOCK_TAG = /^<\/?([a-z-]+)(?:\s[^<>\n]*)?>$/i;
const URL_PREFIXES = ["https://", "http://", "www."];

/**
 * Bare text that is, or could still grow into, a url or path the renderer links. Only a whole word's first letters
 * (`h`, `.`) count as a start; mid-word, after punctuation, only an already-recognisable path or url does.
 */
function couldBecomeAutolink(rest: string, wordStart: boolean) {
  const lower = rest.toLowerCase();
  return /[\\/]/.test(rest) || /^[a-z]:/.test(lower) || URL_PREFIXES.some(prefix => lower.startsWith(prefix))
    || (wordStart && (/^\.{1,2}$/.test(rest) || URL_PREFIXES.some(prefix => prefix.startsWith(lower))));
}

const CLOSED_LINK_OR_CODE = /\]\([^)\n]*\)|`[^`\n]+`/g;

/** Where the trailing word could still grow into an autolink: closed links and code spans are locked in, and autolinks start only at a boundary. */
function autolinkFrontierStart(text: string, wordStart: number) {
  let start = wordStart;
  for (const match of text.slice(wordStart).matchAll(CLOSED_LINK_OR_CODE)) start = wordStart + match.index + match[0].length;
  for (let index = start; index < text.length; index += 1) {
    const atWordStart = index === wordStart;
    if ((atWordStart || isAutolinkBoundary(text[index - 1])) && couldBecomeAutolink(text.slice(index), atWordStart)) return index;
  }
  return null;
}

function couldBecomeTag(rest: string) {
  if (PARTIAL_COMMENT.test(rest)) return true;
  if (/^<[A-Z][A-Za-z0-9_]*(?:\s[\s\S]*)?$/u.test(rest) && !readThreadComponentMarkup(rest)) return true;
  const match = PARTIAL_TAG.exec(rest);
  if (!match) return false;
  const name = match[1].toLowerCase();
  return match[2] === undefined
    ? FRONTIER_TAG_NAMES.some(tag => tag.startsWith(name))
    : FRONTIER_TAG_NAMES.includes(name);
}

function firstMatchingStart(text: string, marker: string, from: number, matches: (rest: string) => boolean) {
  for (let index = text.indexOf(marker, from); index !== -1; index = text.indexOf(marker, index + 1)) {
    if (matches(text.slice(index))) return index;
  }
  return null;
}

/**
 * Streamed text ends mid-token; a partial tag, link, mention, url or path could still turn into something else.
 * Hiding only those until they are locked in means nothing flips from raw text into a chip, icon or link, while plain
 * words (emphasis and inline code close at the frontier) show as they grow.
 */
export function findHeldInlineFrontierStart(text: string) {
  const lineStart = text.lastIndexOf("\n") + 1;
  const wordStart = Math.max(lineStart, ...[" ", "\t"].map(space => text.lastIndexOf(space) + 1));
  let componentEndsHere = false;
  for (let index = text.indexOf("<", lineStart); index !== -1; index = text.indexOf("<", index + 1)) {
    const component = readThreadComponentMarkup(text, index);
    if (component?.end === text.length && wordStart >= index) {
      componentEndsHere = true;
      break;
    }
  }
  const candidates = [
    componentEndsHere ? null : autolinkFrontierStart(text, wordStart),
    firstMatchingStart(text, "<", lineStart, couldBecomeTag),
    firstMatchingStart(text, "[", lineStart, rest => PARTIAL_LINK.test(rest)),
    firstMatchingStart(text, "!", lineStart, rest => PARTIAL_IMAGE.test(rest)),
    firstMatchingStart(text, "#", lineStart, rest => PARTIAL_MENTION.test(rest)),
  ].filter((candidate): candidate is number => candidate !== null);
  return candidates.length ? Math.min(...candidates) : null;
}

export function isHeldFrontierLine(line: string) {
  if (PARTIAL_FENCE_OPENER.test(line)) return true;
  const content = line.slice(BLOCK_LINE_PREFIX.exec(line)![0].length);
  if (!content || PARTIAL_BLOCK_MARKER.test(content)) return true;
  const tag = WHOLE_BLOCK_TAG.exec(content)?.[1]?.toLowerCase();
  return (tag !== undefined && FRONTIER_TAG_NAMES.includes(tag)) || findHeldInlineFrontierStart(content) === 0;
}
