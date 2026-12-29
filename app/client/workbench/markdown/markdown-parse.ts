/*
 * Exports:
 * - ParsedListItem: list item node used by the markdown block parser. Keywords: markdown, list, parser.
 * - ParsedTableAlignment: column alignment parsed from markdown table delimiters. Keywords: markdown, table, alignment.
 * - ParsedTableCell: table cell node with inline markdown text. Keywords: markdown, table, cell.
 * - ParsedBlock: block node union used by markdown parsing and rendering. Keywords: markdown, block, parser.
 * - ParsedInlineNode: inline node union shared by HTML and React markdown render targets. Keywords: markdown, inline, parser, AST.
 * - MarkdownParseProfile: parser behavior profile for editor-stable markdown vs display-only thread markdown. Keywords: markdown, profile, thread, editor.
 * - MarkdownParseOptions: optional project-root, mention, and autolink context for richer thread parsing. Keywords: markdown, file link, skills, mentions, autolink.
 * - parseBlocks: parse markdown into block nodes for rendering and diffing; thread GitHub alert quotes become notices and partial thread text hides unfinished frontier lines. Keywords: markdown, parser, blocks, streaming.
 * - SourcedBlock/parseSourcedBlocks: top-level editor blocks with the source lines each was read from.
 * - ThreadMarkdownSection/parseThreadMarkdownSections: split thread markdown source into prose, plan, and mode-change sections.
 * - isThreadMarkdownSectionBreak: identify the parsed blocks that end a thread prose section.
 * - parseInlineMarkdown: parse inline markdown into renderer-neutral nodes, including thread icon and colour markup, thread local image previews, thread file URI links and label-only foreign-scheme links; partial thread text closes open formatting at its end. Keywords: markdown, inline, parser, streaming.
 * - parseThreadStateChangeMode: detect display-only thread mode change tags. Keywords: thread, mode, state, parser.
 * - normalizeThreadBlockTagBoundaries: isolate known thread block tags before line-oriented parsing. Keywords: thread, HTML, block, parser.
 * - getThreadStateChangeTagText: normalize display-only thread mode change tags. Keywords: thread, mode, state, parser.
 * - formatThreadStateChangeMode: format thread mode identifiers for display. Keywords: thread, mode, label.
 * - stripInlineCodeSpans: remove inline code spans for thread ordered-step detection. Keywords: thread, code, step.
 */

import {
    buildInlineMentionHighlights,
    type InlineMentionHighlightSources,
} from "../thread/inline-mention-highlights";
import { attachmentReferences } from "workbench-shared/workbench/thread/attachment-references";
import { VIS_REFERENCE_PREFIX } from "workbench-shared/workbench/vis/vis-contract";
import { readThreadComponentMarkup } from "workbench-shared/workbench/thread/thread-component-markup";
import { createCodeFenceTracker, isCodeFenceCloseLine, parseCodeFenceOpenLine, parseListLine, type ParsedCodeFenceOpenLine } from "workbench-shared/workbench/thread/markdown-code-fences";
import {
    isBlockCommentLine,
    readCommentRun,
    type MarkdownComment,
} from "./comment-markdown";
import { readInlineHtmlTag } from "./inline-html-tags";
import { findHeldInlineFrontierStart, isHeldFrontierLine } from "./markdown-frontier";
import { isIntrawordUnderscore } from "./markdown-escape";
import { EXECUTABLE_HREF_SCHEME } from "./markdown-link-destination";
import { readSuggestionBlock } from "./markdown-suggestion";
import {
    parsePlaintextProjectFileLink,
} from "./markdown-file-autolinks";
import {
    localFileUriHref,
    normalizeMarkdownHref,
    resolveLocalImagePath,
    resolveProjectFileLinkTarget,
    type WorkspaceFileLinkRoot,
} from "./markdown-links";
import {
    isThreadColorBlockCloser,
    readThreadColorBlockOpener,
    readThreadColorTag,
    readThreadIconMarker,
    type ThreadEmphasisColor,
    type ThreadIconType,
    type ThreadTextColor,
} from "./thread-emphasis-markup";

export interface ParsedListItem {
  contentIndent: number;
  marker: string;
  ordinal: string | null;
  text: string;
  children: ParsedBlock[];
}

export type ParsedTableAlignment = "left" | "center" | "right" | null;

export interface ParsedTableCell {
  text: string;
}

export type ParsedBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "component"; name: string; text: string }
  | { type: "blockquote"; text: string }
  | { type: "plan"; text: string }
  | { type: "notice"; color: string; source: string; text: string; title: string }
  | { type: "color"; color: ThreadTextColor | null; text: string }
  | { type: "details"; open: boolean; source: string; summary: string; text: string }
  | { type: "ul"; items: ParsedListItem[] }
  | { type: "ol"; items: ParsedListItem[] }
  | { type: "list-break"; count: number }
  | { type: "break"; count: number }
  | { type: "hr" }
  | { type: "code"; language: string; text: string }
  | { type: "table"; alignments: ParsedTableAlignment[]; header: ParsedTableCell[]; rows: ParsedTableCell[][] }
  | { type: "comment"; text: string }
  | { type: "suggestion"; old: string; new: string }
  | { type: "paragraph"; text: string };

/** A top-level editor block with the exact lines it was read from; `tight` blocks followed the previous one without a blank line. */
export interface SourcedBlock {
  block: ParsedBlock;
  source: string | null;
  tight: boolean;
}

export type MarkdownParseProfile = "editor" | "thread";

export type ParsedInlineNode =
  | { type: "text"; text: string }
  | { type: "strong"; children: ParsedInlineNode[] }
  | { type: "em"; children: ParsedInlineNode[] }
  | { type: "delete"; children: ParsedInlineNode[] }
  | { type: "insert"; children: ParsedInlineNode[] }
  | { type: "code"; text: string }
  | { type: "break" }
  | { type: "link"; children: ParsedInlineNode[]; external: boolean; href: string }
  | { type: "image"; alt: string; path: string }
  | { type: "inlineComment"; children: ParsedInlineNode[] }
  | { type: "commentThread"; comments: MarkdownComment[] }
  | { type: "mark"; children: ParsedInlineNode[] }
  | { type: "underline"; children: ParsedInlineNode[] }
  | { type: "subscript"; children: ParsedInlineNode[] }
  | { type: "superscript"; children: ParsedInlineNode[] }
  | { type: "markTag"; children: ParsedInlineNode[]; name: string }
  | { type: "threadIcon"; children: ParsedInlineNode[] | null; color: ThreadEmphasisColor | null; iconType: ThreadIconType }
  | { type: "threadColor"; children: ParsedInlineNode[]; color: ThreadTextColor | null }
  | { type: "knownSkillMention"; text: string; title: string }
  | { type: "attachmentMention"; text: string; number: number | null }
  | {
    type: "projectFileLink";
    absolutePath: string | null;
    columnNumber: number | null;
    exists: boolean;
    href: string;
    label?: string | null;
    lineNumber: number | null;
    openPath: string;
    projectId: string | null;
    relativePath: string;
    targetType: "directory" | "file";
  };

export interface MarkdownParseOptions {
  inlineMentionSources?: InlineMentionHighlightSources | null;
  /** Thread text still streaming and ending at the frontier: unfinished tokens hide and missing closers close at the end. */
  partial?: boolean;
  threadCwdPath?: string;
  profile?: MarkdownParseProfile;
  projectFilePaths?: readonly string[];
  projectId?: string | null;
  projectRootPath?: string;
  suppressPlaintextAutolinks?: boolean;
  workspaceRoots?: readonly WorkspaceFileLinkRoot[];
}

/** A URI in another app's scheme (`customization://x`); thread links to it keep only their label. */
const FOREIGN_SCHEME_HREF_PATTERN = /^[a-z][a-z0-9+.-]*:\S*$/i;
const THREAD_STATE_CHANGE_TAG_PATTERN = /^<set-state\s+mode=(["'])((?:(?!\1).)*)\1\s*\/>$/;
const THREAD_STATE_CHANGE_BOUNDARY_PATTERN = /<set-state\s+mode=(["'])((?:(?!\1).)*)\1\s*\/>/g;
const THREAD_NOTICE_OPEN_ATTRIBUTES_PATTERN = /(?:(?: color="([a-z][a-z0-9-]*)" title="([^\r\n]*)")|(?: title="([^\r\n]*)")? color="([a-z][a-z0-9-]*)")/;
const THREAD_NOTICE_OPEN_TAG_BOUNDARY_PATTERN = new RegExp(`<notice${THREAD_NOTICE_OPEN_ATTRIBUTES_PATTERN.source}>`);
const THREAD_NOTICE_CLOSE_TAG_BOUNDARY_PATTERN = /<\/notice>/;
const THREAD_DETAILS_TAG_BOUNDARY_PATTERN = /<\/?details(?: open)?>/;
const THREAD_BLOCK_TAG_BOUNDARY_PATTERN = new RegExp(
  [
    THREAD_STATE_CHANGE_BOUNDARY_PATTERN.source,
    "<\\/?[Pp][Ll][Aa][Nn]>",
    THREAD_NOTICE_OPEN_TAG_BOUNDARY_PATTERN.source,
    THREAD_NOTICE_CLOSE_TAG_BOUNDARY_PATTERN.source,
    THREAD_DETAILS_TAG_BOUNDARY_PATTERN.source,
  ].join("|"),
  "g",
);

const HARD_BREAK_SUFFIX = / {2,}$/;
const HARD_BREAK_BLANK_LINE = /^ {2,}$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;

function isEditorProfile(options: MarkdownParseOptions) {
  return (options.profile ?? "editor") === "editor";
}

/** Editor markdown keeps the newline after a line ending in two spaces, so the next line stays in the same block. */
function endsWithHardBreak(line: string) {
  return HARD_BREAK_SUFFIX.test(line);
}

function joinHardBreakLines(lines: readonly string[]) {
  return lines.map((line) => line.replace(HARD_BREAK_SUFFIX, "")).join("\n");
}

function findClosingToken(source: string, token: string, fromIndex: number) {
  for (let index = fromIndex; index < source.length; index += 1) {
    if (source[index - 1] === "\\") {
      continue;
    }

    if (source.startsWith(token, index)) {
      return index;
    }
  }

  return -1;
}

function getBacktickRunLength(source: string, fromIndex: number) {
  let index = fromIndex;
  while (source[index] === "`") {
    index += 1;
  }

  return index - fromIndex;
}

function findClosingCodeSpanFence(source: string, fenceLength: number, fromIndex: number) {
  for (let index = fromIndex; index < source.length; index += 1) {
    if (source[index] !== "`") {
      continue;
    }

    if (source[index - 1] === "\\") {
      continue;
    }

    const runLength = getBacktickRunLength(source, index);
    if (runLength === fenceLength) {
      return index;
    }

    index += runLength - 1;
  }

  return -1;
}

function trimCodeSpanPadding(content: string) {
  if (content.length >= 2 && content.startsWith(" ") && content.endsWith(" ")) {
    return content.slice(1, -1);
  }

  return content;
}

export function stripInlineCodeSpans(markdown: string) {
  let text = "";
  let index = 0;

  while (index < markdown.length) {
    if (markdown[index] === "`") {
      const fenceLength = getBacktickRunLength(markdown, index);
      const closeIndex = findClosingCodeSpanFence(markdown, fenceLength, index + fenceLength);
      if (closeIndex !== -1) {
        index = closeIndex + fenceLength;
        continue;
      }
    }

    text += markdown[index];
    index += 1;
  }

  return text;
}

export function parseThreadStateChangeMode(markdown: string, options: MarkdownParseOptions) {
  if ((options.profile ?? "editor") !== "thread") {
    return null;
  }

  const match = markdown.trim().match(THREAD_STATE_CHANGE_TAG_PATTERN);
  return match?.[2].toLowerCase() ?? null;
}

export function getThreadStateChangeTagText(markdown: string) {
  const match = markdown.trim().match(THREAD_STATE_CHANGE_TAG_PATTERN);
  return match ? match[0] : null;
}

function isolateThreadBlockTagsInPlainText(line: string, startIndex: number, endIndex: number, partial: boolean) {
  const text = line.slice(startIndex, endIndex).replace(THREAD_BLOCK_TAG_BOUNDARY_PATTERN, (match, ...args: unknown[]) => {
    const offset = typeof args[args.length - 2] === "number" ? args[args.length - 2] as number : 0;
    const matchStart = startIndex + offset;
    const matchEnd = matchStart + match.length;
    const prefix = matchStart === 0 || line[matchStart - 1] === "\n" ? "" : "\n";
    const suffix = matchEnd >= line.length || line[matchEnd] === "\n" ? "" : "\n";

    return `${prefix}${match}${suffix}`;
  });
  let result = "";
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("<", index);
    if (start < 0) return result + text.slice(index);
    const component = readThreadComponentMarkup(text, start);
    if (!component) {
      if (partial && /^<[A-Z][A-Za-z0-9_]*(?:\s|$)/u.test(text.slice(start))) {
        result += text.slice(index, start);
        if (result && !result.endsWith("\n")) result += "\n";
        return result + text.slice(start);
      }
      result += text.slice(index, start + 1);
      index = start + 1;
      continue;
    }
    result += text.slice(index, start);
    if (result && !result.endsWith("\n")) result += "\n";
    result += component.source;
    if (component.end < text.length && text[component.end] !== "\n") result += "\n";
    index = component.end;
  }
  return result;
}

function normalizeThreadBlockTagLineBoundaries(line: string, partial: boolean) {
  let normalizedLine = "";
  let plainTextStartIndex = 0;
  let index = 0;

  while (index < line.length) {
    if (line[index] !== "`") {
      index += 1;
      continue;
    }

    const fenceLength = getBacktickRunLength(line, index);
    const closeIndex = findClosingCodeSpanFence(line, fenceLength, index + fenceLength);
    if (closeIndex === -1) {
      index += fenceLength;
      continue;
    }

    normalizedLine += isolateThreadBlockTagsInPlainText(line, plainTextStartIndex, index, partial);
    normalizedLine += line.slice(index, closeIndex + fenceLength);
    index = closeIndex + fenceLength;
    plainTextStartIndex = index;
  }

  normalizedLine += isolateThreadBlockTagsInPlainText(line, plainTextStartIndex, line.length, partial);
  return normalizedLine;
}

export function normalizeThreadBlockTagBoundaries(markdown: string, options: MarkdownParseOptions = {}) {
  if ((options.profile ?? "editor") !== "thread") {
    return markdown;
  }

  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const isFencedLine = createCodeFenceTracker();
  const normalized: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (isFencedLine(line)) {
      normalized.push(line);
      continue;
    }
    const leading = line.length - line.trimStart().length;
    const component = /^<[A-Z]/u.test(line.slice(leading))
      ? readThreadComponentMarkup(lines.slice(index).join("\n"), leading) : null;
    if (component && component.source.includes("\n")) {
      normalized.push(component.source);
      const consumed = component.source.split("\n").length;
      for (let offset = 1; offset < consumed; offset += 1) isFencedLine(lines[index + offset]);
      const remainder = lines[index + consumed - 1].slice(
        component.source.length - component.source.lastIndexOf("\n") - 1,
      );
      if (remainder) normalized.push(normalizeThreadBlockTagLineBoundaries(remainder, Boolean(options.partial)));
      index += consumed - 1;
      continue;
    }
    normalized.push(normalizeThreadBlockTagLineBoundaries(line, Boolean(options.partial)));
  }
  return normalized.join("\n");
}

export function formatThreadStateChangeMode(mode: string) {
  return mode
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

/** The editor keeps every href verbatim except ones that run code, so relative links round-trip. */
function sanitizeMarkdownHref(value: string, options: MarkdownParseOptions) {
  const trimmed = normalizeMarkdownHref(value);
  if (!trimmed) {
    return null;
  }

  if (isEditorProfile(options)) {
    // dxlint-ignore es-no-control-regex -- strip controls before scheme check
    return EXECUTABLE_HREF_SCHEME.test(trimmed.replace(/[\u0000-\u001f]/g, "")) ? null : trimmed;
  }

  if (
    /^(https?:|mailto:|app:|plugin:|codex:|ws:|wss:)/i.test(trimmed)
    || /^(\/|#|\.{1,2}\/)/.test(trimmed)
    || /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return trimmed;
  }

  return null;
}

function isExternalMarkdownHref(value: string) {
  return /^(https?:|mailto:|ws:|wss:)/i.test(value);
}

function parseThreadPlaintextUrl(markdown: string, index: number) {
  const match = /^(https?:\/\/[^\s<>()]+|www\.[^\s<>()]+)/i.exec(markdown.slice(index));
  if (!match) {
    return null;
  }

  const previous = markdown[index - 1];
  if (previous && /[A-Za-z0-9@._~:/?#[\]@!$&'()*+,;=%-]/.test(previous)) {
    return null;
  }

  const rawUrl = match[0];
  let text = rawUrl;
  while (/[.,!?;:\]}]+$/.test(text)) {
    text = text.slice(0, -1);
  }

  if (!text || !/[A-Za-z0-9/#]$/.test(text)) {
    return null;
  }

  const href = text.startsWith("www.") || text.startsWith("WWW.")
    ? `https://${text}`
    : text;

  return {
    end: index + text.length,
    href,
    text,
  };
}

function isWordCharacter(value: string | undefined) {
  return !!value && /[A-Za-z0-9_]/.test(value);
}

function isWhitespace(value: string | undefined) {
  return !value || /\s/.test(value);
}

function isPunctuation(value: string | undefined) {
  return !!value && /[\p{P}\p{S}]/u.test(value);
}

function isGlobLikeAsterisk(source: string, index: number) {
  const previous = source[index - 1];
  const next = source[index + 1];

  return next === "."
    || next === "/"
    || previous === "/"
    || previous === "."
    || (previous === "*" && next === "/")
    || (previous === "/" && next === "*");
}

function canOpenThreadSingleEmphasis(source: string, index: number, marker: string) {
  const previous = source[index - 1];
  const next = source[index + 1];
  if (isWhitespace(next) || (isPunctuation(next) && !isWhitespace(previous) && !isPunctuation(previous))) {
    return false;
  }

  if (marker === "_" && isWordCharacter(previous) && isWordCharacter(next)) {
    return false;
  }

  if (marker === "*" && isGlobLikeAsterisk(source, index)) {
    return false;
  }

  return true;
}

function canCloseThreadSingleEmphasis(source: string, index: number, marker: string) {
  const previous = source[index - 1];
  const next = source[index + 1];
  if (isWhitespace(previous) || (isPunctuation(previous) && !isWhitespace(next) && !isPunctuation(next))) {
    return false;
  }

  if (marker === "_" && isWordCharacter(previous) && isWordCharacter(next)) {
    return false;
  }

  return true;
}

function findClosingSingleEmphasisToken(source: string, token: string, fromIndex: number, options: MarkdownParseOptions) {
  const profile = options.profile ?? "editor";
  if (profile !== "thread") {
    return findClosingToken(source, token, fromIndex);
  }

  for (let index = fromIndex; index < source.length; index += 1) {
    if (source[index - 1] === "\\") {
      continue;
    }

    if (source.startsWith(token, index) && !isIntrawordUnderscore(source, index) && canCloseThreadSingleEmphasis(source, index, token)) {
      return index;
    }
  }

  return -1;
}

function findClosingThreadStrongUnderscore(source: string, fromIndex: number) {
  for (let index = fromIndex; index < source.length - 1; index += 1) {
    if (source[index - 1] !== "\\" && source.startsWith("__", index) && !isIntrawordUnderscore(source, index)) {
      return index;
    }
  }

  return -1;
}

function getInlineMentionHighlights(markdown: string, options: MarkdownParseOptions) {
  const sources = options.inlineMentionSources;
  if (!sources || (options.profile ?? "editor") !== "thread") {
    return [];
  }

  return buildInlineMentionHighlights(markdown, sources);
}

function getProjectFileLinkCandidatePaths(options: MarkdownParseOptions) {
  if (options.projectFilePaths) {
    return options.projectFilePaths;
  }

  return options.inlineMentionSources?.fileCandidatePaths ?? [];
}

function pushTextNode(nodes: ParsedInlineNode[], text: string) {
  if (!text) {
    return;
  }

  const previous = nodes[nodes.length - 1];
  if (previous?.type === "text") {
    previous.text += text;
    return;
  }

  nodes.push({ type: "text", text });
}

function createProjectFileLinkNode(url: string, relativePath: string, {
  absolutePath = null,
  columnNumber = null,
  exists = true,
  label = null,
  lineNumber = null,
  openPath = relativePath,
  projectId = null,
  targetType = "file",
}: {
  absolutePath?: string | null;
  columnNumber?: number | null;
  exists?: boolean;
  label?: string | null;
  lineNumber?: number | null;
  openPath?: string;
  projectId?: string | null;
  targetType?: "directory" | "file";
} = {}): Extract<ParsedInlineNode, { type: "projectFileLink" }> {
  return {
    absolutePath,
    columnNumber,
    exists,
    href: url,
    label,
    lineNumber,
    openPath,
    projectId,
    relativePath,
    targetType,
    type: "projectFileLink",
  };
}

function getInlineLineEndIndex(markdown: string, startIndex: number) {
  const lineFeedIndex = markdown.indexOf("\n", startIndex);
  const carriageReturnIndex = markdown.indexOf("\r", startIndex);
  if (lineFeedIndex === -1) {
    return carriageReturnIndex === -1 ? markdown.length : carriageReturnIndex;
  }
  if (carriageReturnIndex === -1) {
    return lineFeedIndex;
  }
  return Math.min(lineFeedIndex, carriageReturnIndex);
}

function parseExplicitProjectFileMention(markdown: string, index: number, options: MarkdownParseOptions) {
  if ((options.profile ?? "editor") !== "thread" || !markdown.startsWith("#[", index)) {
    return null;
  }

  const closeIndex = markdown.indexOf("]", index + 2);
  const lineEndIndex = getInlineLineEndIndex(markdown, index + 2);
  if (closeIndex === -1 || closeIndex > lineEndIndex) {
    return null;
  }

  const rawValue = markdown.slice(index + 2, closeIndex).trim();
  if (!rawValue || rawValue.startsWith(VIS_REFERENCE_PREFIX)) {
    return null;
  }

  const resolvedFileLink = resolveProjectFileLinkTarget(rawValue, {
    allowThreadCwdPathWithoutCandidate: true,
    candidatePaths: getProjectFileLinkCandidatePaths(options),
    threadCwdPath: options.threadCwdPath,
    projectRootPath: options.projectRootPath,
    workspaceRoots: options.workspaceRoots,
  });
  if (!resolvedFileLink) {
    return null;
  }

  return {
    end: closeIndex + 1,
    node: createProjectFileLinkNode(`#${rawValue}`, resolvedFileLink.relativePath, {
      columnNumber: resolvedFileLink.columnNumber,
      exists: resolvedFileLink.exists,
      lineNumber: resolvedFileLink.lineNumber,
      absolutePath: resolvedFileLink.absolutePath,
      openPath: resolvedFileLink.openPath,
      projectId: resolvedFileLink.projectId,
      targetType: resolvedFileLink.targetType,
    }),
  };
}

function parseThreadLocalImage(markdown: string, index: number, options: MarkdownParseOptions) {
  if (isEditorProfile(options) || !markdown.startsWith("![", index)) return null;
  const labelEnd = findClosingToken(markdown, "]", index + 2);
  if (labelEnd === -1 || markdown[labelEnd + 1] !== "(") return null;
  const urlEnd = findClosingToken(markdown, ")", labelEnd + 2);
  if (urlEnd === -1) return null;
  const path = resolveLocalImagePath(markdown.slice(labelEnd + 2, urlEnd), options);
  if (!path) return null;
  return {
    end: urlEnd + 1,
    node: { alt: markdown.slice(index + 2, labelEnd), path, type: "image" } satisfies ParsedInlineNode,
  };
}

function parseThreadIconMarker(markdown: string, index: number, options: MarkdownParseOptions) {
  if ((options.profile ?? "editor") !== "thread" || markdown[index] !== "<") {
    return null;
  }

  const marker = readThreadIconMarker(markdown, index);
  if (!marker) return null;

  return {
    end: marker.end,
    node: {
      children: marker.label?.trim() ? parseInlineMarkdown(marker.label, options) : null,
      color: marker.color,
      iconType: marker.iconType,
      type: "threadIcon" as const,
    },
  };
}

function parseInlineHtmlTag(markdown: string, index: number, options: MarkdownParseOptions, settledOptions: MarkdownParseOptions) {
  const tag = readInlineHtmlTag(markdown, index, options.profile ?? "editor", Boolean(options.partial));
  if (!tag) return null;

  const node: ParsedInlineNode = tag.format === "break"
    ? { type: "break" }
    : tag.format === "code"
      ? { text: tag.content, type: "code" }
      : { children: parseInlineMarkdown(tag.content, tag.closed ? settledOptions : options), type: tag.format };
  return { end: tag.end, node };
}

const MARK_TAG_OPENER = "<u data-mark=\"";
const ATTRIBUTE_ENTITIES: Record<string, string> = { amp: "&", gt: ">", lt: "<", quot: "\"" };

/** `<u data-mark="name">words</u>`: words carrying one mark tag; partial text closes it at its end. */
function readMarkTag(markdown: string, index: number, partial: boolean) {
  if (!markdown.startsWith(MARK_TAG_OPENER, index)) return null;
  const nameStart = index + MARK_TAG_OPENER.length;
  const nameEnd = markdown.indexOf("\">", nameStart);
  if (nameEnd === -1) return null;
  const closeIndex = markdown.indexOf("</u>", nameEnd + 2);
  if (closeIndex === -1 && !partial) return null;
  const name = markdown.slice(nameStart, nameEnd).replace(/&(amp|gt|lt|quot);/g, (_, entity: string) => ATTRIBUTE_ENTITIES[entity]);
  if (!name.trim() || name.includes("\n")) return null;
  return closeIndex === -1
    ? { closed: false, content: markdown.slice(nameEnd + 2), end: markdown.length, name }
    : { closed: true, content: markdown.slice(nameEnd + 2, closeIndex), end: closeIndex + "</u>".length, name };
}

export function parseInlineMarkdown(markdown: string, options: MarkdownParseOptions = {}) {
  const nodes: ParsedInlineNode[] = [];
  let index = 0;
  const inlineMentionHighlights = getInlineMentionHighlights(markdown, options);
  const attachments = new Map(attachmentReferences(markdown).map(reference => [reference.start, reference]));
  let inlineMentionIndex = 0;
  // Partial text ends at the stream frontier: unfinished tokens stay hidden and missing closers close there.
  const partial = Boolean(options.partial) && (options.profile ?? "editor") === "thread";
  const heldStart = partial ? findHeldInlineFrontierStart(markdown) : null;
  const settledOptions = partial ? { ...options, partial: false } : options;
  const closeAtFrontier = (closeIndex: number) => closeIndex === -1 && partial ? markdown.length : closeIndex;
  const contentOptions = (closeIndex: number) => closeIndex === markdown.length ? options : settledOptions;

  while (index < markdown.length) {
    if (heldStart !== null && index >= heldStart) break;

    if (markdown[index] === "\\") {
      pushTextNode(nodes, markdown.slice(index + 1, index + 2));
      index += 2;
      continue;
    }

    if (isIntrawordUnderscore(markdown, index)) {
      pushTextNode(nodes, "_");
      index += 1;
      continue;
    }

    const threadIconMarker = parseThreadIconMarker(markdown, index, settledOptions);
    if (threadIconMarker) {
      nodes.push(threadIconMarker.node);
      index = threadIconMarker.end;
      continue;
    }
    if ((options.profile ?? "editor") === "thread" && markdown.startsWith("</icon>", index)) {
      pushTextNode(nodes, "</icon>");
      index += "</icon>".length;
      continue;
    }

    const colorTag = (options.profile ?? "editor") === "thread" ? readThreadColorTag(markdown, index, partial) : null;
    if (colorTag) {
      nodes.push({ children: parseInlineMarkdown(colorTag.content, colorTag.closed ? settledOptions : options), color: colorTag.color, type: "threadColor" });
      index = colorTag.end;
      continue;
    }

    if (isEditorProfile(options) && markdown.startsWith("&nbsp;", index)) {
      pushTextNode(nodes, " ");
      index += "&nbsp;".length;
      continue;
    }

    const htmlTag = parseInlineHtmlTag(markdown, index, options, settledOptions);
    if (htmlTag) {
      nodes.push(htmlTag.node);
      index = htmlTag.end;
      continue;
    }

    const markTag = readMarkTag(markdown, index, partial);
    if (markTag) {
      nodes.push({ children: parseInlineMarkdown(markTag.content, markTag.closed ? settledOptions : options), name: markTag.name, type: "markTag" });
      index = markTag.end;
      continue;
    }

    if (isEditorProfile(options) && markdown.startsWith("<!--", index)) {
      const run = readCommentRun(markdown, index);
      if (run) {
        nodes.push({ comments: run.comments, type: "commentThread" });
        index = run.end;
        continue;
      }
    }

    if (markdown.startsWith("<!--", index)) {
      const closeIndex = closeAtFrontier(markdown.indexOf("-->", index + 4));
      if (closeIndex !== -1) {
        const commentBody = markdown.slice(index + 4, closeIndex).trim();
        nodes.push({
          children: parseInlineMarkdown(commentBody, contentOptions(closeIndex)),
          type: "inlineComment",
        });
        index = Math.min(markdown.length, closeIndex + 3);
        continue;
      }
    }

    if (markdown.startsWith("***", index) || markdown.startsWith("___", index)) {
      const marker = markdown.slice(index, index + 3);
      const closeIndex = closeAtFrontier(findClosingToken(markdown, marker, index + 3));
      if (closeIndex !== -1) {
        nodes.push({
          children: [{ children: parseInlineMarkdown(markdown.slice(index + 3, closeIndex), contentOptions(closeIndex)), type: "em" }],
          type: "strong",
        });
        index = Math.min(markdown.length, closeIndex + 3);
        continue;
      }
    }

    if (markdown.startsWith("**", index) || markdown.startsWith("__", index)) {
      const marker = markdown.slice(index, index + 2);
      const closeIndex = closeAtFrontier(marker === "__" && (options.profile ?? "editor") === "thread"
        ? findClosingThreadStrongUnderscore(markdown, index + 2)
        : findClosingToken(markdown, marker, index + 2));
      if (closeIndex !== -1) {
        nodes.push({
          children: parseInlineMarkdown(markdown.slice(index + 2, closeIndex), contentOptions(closeIndex)),
          type: "strong",
        });
        index = Math.min(markdown.length, closeIndex + 2);
        continue;
      }
    }

    if (markdown.startsWith("~~", index)) {
      const closeIndex = closeAtFrontier(findClosingToken(markdown, "~~", index + 2));
      if (closeIndex !== -1) {
        nodes.push({
          children: parseInlineMarkdown(markdown.slice(index + 2, closeIndex), contentOptions(closeIndex)),
          type: "delete",
        });
        index = Math.min(markdown.length, closeIndex + 2);
        continue;
      }
    }

    if (markdown[index] === "*" || markdown[index] === "_") {
      const marker = markdown[index];
      if ((options.profile ?? "editor") === "thread" && !canOpenThreadSingleEmphasis(markdown, index, marker)) {
        pushTextNode(nodes, markdown[index]);
        index += 1;
        continue;
      }

      const closeIndex = closeAtFrontier(findClosingSingleEmphasisToken(markdown, marker, index + 1, options));
      if (closeIndex !== -1) {
        nodes.push({
          children: parseInlineMarkdown(markdown.slice(index + 1, closeIndex), contentOptions(closeIndex)),
          type: "em",
        });
        index = Math.min(markdown.length, closeIndex + 1);
        continue;
      }
    }

    if (markdown[index] === "`") {
      const fenceLength = getBacktickRunLength(markdown, index);
      const closeIndex = closeAtFrontier(findClosingCodeSpanFence(markdown, fenceLength, index + fenceLength));
      if (closeIndex !== -1) {
        const content = markdown.slice(index + fenceLength, closeIndex);
        nodes.push({ text: trimCodeSpanPadding(content), type: "code" });
        index = Math.min(markdown.length, closeIndex + fenceLength);
        continue;
      }
    }

    const attachment = attachments.get(index);
    if (attachment) {
      nodes.push({ type: "attachmentMention", text: attachment.text, number: attachment.number });
      index = attachment.end;
      continue;
    }
    const explicitFileMention = parseExplicitProjectFileMention(markdown, index, options);
    if (explicitFileMention) {
      nodes.push(explicitFileMention.node);
      index = explicitFileMention.end;
      continue;
    }

    while (
      inlineMentionIndex < inlineMentionHighlights.length
      && inlineMentionHighlights[inlineMentionIndex].end <= index
    ) {
      inlineMentionIndex += 1;
    }
    const inlineMention = inlineMentionHighlights[inlineMentionIndex]?.start === index
      ? inlineMentionHighlights[inlineMentionIndex]
      : null;
    if (inlineMention) {
      if (inlineMention.kind === "skill") {
        nodes.push({
          text: inlineMention.text,
          title: inlineMention.title,
          type: "knownSkillMention",
        });
      } else {
        nodes.push(createProjectFileLinkNode(`#${inlineMention.path}`, inlineMention.path, {
          columnNumber: inlineMention.columnNumber ?? null,
          lineNumber: inlineMention.lineNumber ?? null,
        }));
      }
      index = inlineMention.end;
      continue;
    }

    const localImage = parseThreadLocalImage(markdown, index, options);
    if (localImage) {
      nodes.push(localImage.node);
      index = localImage.end;
      continue;
    }

    if (markdown[index] === "[") {
      const labelEnd = findClosingToken(markdown, "]", index + 1);
      if (labelEnd !== -1 && markdown[labelEnd + 1] === "(") {
        const urlEnd = findClosingToken(markdown, ")", labelEnd + 2);
        if (urlEnd !== -1) {
          const label = markdown.slice(index + 1, labelEnd);
          const rawUrl = normalizeMarkdownHref(markdown.slice(labelEnd + 2, urlEnd));
          // Editor saves must round-trip, so only thread text reads file URIs as file links.
          const fileHref = isEditorProfile(options) ? rawUrl : localFileUriHref(rawUrl) ?? rawUrl;
          const resolvedFileLink = resolveProjectFileLinkTarget(fileHref, {
            candidatePaths: getProjectFileLinkCandidatePaths(options),
            threadCwdPath: options.threadCwdPath,
            projectRootPath: options.projectRootPath,
            workspaceRoots: options.workspaceRoots,
          });
          if (resolvedFileLink) {
            nodes.push(createProjectFileLinkNode(rawUrl, resolvedFileLink.relativePath, {
              columnNumber: resolvedFileLink.columnNumber,
              exists: resolvedFileLink.exists,
              label,
              lineNumber: resolvedFileLink.lineNumber,
              absolutePath: resolvedFileLink.absolutePath,
              openPath: resolvedFileLink.openPath,
              projectId: resolvedFileLink.projectId,
              targetType: resolvedFileLink.targetType,
            }));
            index = urlEnd + 1;
            continue;
          }

          const url = sanitizeMarkdownHref(rawUrl, options);
          if (url) {
            nodes.push({
              children: parseInlineMarkdown(label, { ...settledOptions, suppressPlaintextAutolinks: true }),
              external: isExternalMarkdownHref(url),
              href: url,
              type: "link",
            });
            index = urlEnd + 1;
            continue;
          }

          if (!isEditorProfile(options) && FOREIGN_SCHEME_HREF_PATTERN.test(rawUrl)) {
            for (const node of parseInlineMarkdown(label, { ...settledOptions, suppressPlaintextAutolinks: true })) {
              if (node.type === "text") pushTextNode(nodes, node.text);
              else nodes.push(node);
            }
            index = urlEnd + 1;
            continue;
          }
        }
      }
    }

    if ((options.profile ?? "editor") === "thread" && !options.suppressPlaintextAutolinks) {
      const plaintextFileLink = parsePlaintextProjectFileLink(markdown, index, {
        candidatePaths: getProjectFileLinkCandidatePaths(options),
        inlineMentionSources: options.inlineMentionSources,
        threadCwdPath: options.threadCwdPath,
        projectRootPath: options.projectRootPath,
        workspaceRoots: options.workspaceRoots,
      });
      if (plaintextFileLink) {
        nodes.push(createProjectFileLinkNode(plaintextFileLink.href, plaintextFileLink.relativePath, {
          columnNumber: plaintextFileLink.columnNumber,
          exists: true,
          lineNumber: plaintextFileLink.lineNumber,
          absolutePath: plaintextFileLink.absolutePath,
          openPath: plaintextFileLink.openPath,
          projectId: plaintextFileLink.projectId,
          targetType: plaintextFileLink.targetType,
        }));
        index = plaintextFileLink.end;
        continue;
      }

      const plaintextUrl = parseThreadPlaintextUrl(markdown, index);
      if (plaintextUrl) {
        nodes.push({
          children: [{ text: plaintextUrl.text, type: "text" }],
          external: true,
          href: plaintextUrl.href,
          type: "link",
        });
        index = plaintextUrl.end;
        continue;
      }
    }

    if (markdown[index] === "\n") {
      nodes.push({ type: "break" });
      index += 1;
      continue;
    }

    pushTextNode(nodes, markdown[index]);
    index += 1;
  }

  return nodes;
}

function getIndentWidth(line: string) {
  let indent = 0;
  for (const character of line) {
    if (character === " ") {
      indent += 1;
      continue;
    }

    if (character === "\t") {
      indent += 2;
      continue;
    }

    break;
  }

  return indent;
}

function stripIndent(line: string, indent: number) {
  let remainingIndent = indent;
  let index = 0;

  while (index < line.length && remainingIndent > 0) {
    const character = line[index];
    if (character === " ") {
      remainingIndent -= 1;
      index += 1;
      continue;
    }

    if (character === "\t") {
      remainingIndent -= 2;
      index += 1;
      continue;
    }

    break;
  }

  return line.slice(index);
}

const TABLE_ROW_LINE = /^\s*\|/;
const FENCE_CLOSER_PREFIX_LINE = /^\s*`+\s*$/;

/**
 * Streamed lines that would render as something else once finished stay hidden: an unfinished final line,
 * a table still waiting for its delimiter row, and a disclosure still waiting for its summary.
 */
function trimHeldFrontierLines(lines: string[], options: MarkdownParseOptions) {
  const trimmed = [...lines];
  const fences = createCodeFenceTracker();
  for (const line of trimmed.slice(0, -1)) fences(line);
  const frontierLine = trimmed.at(-1) ?? "";
  const frontierUnterminated = frontierLine.trim() !== "";
  if (frontierUnterminated && (fences.isOpen() ? FENCE_CLOSER_PREFIX_LINE.test(frontierLine) : isHeldFrontierLine(frontierLine))) {
    trimmed.pop();
  }
  if (fences.isOpen()) return trimmed;

  let tableStart = trimmed.length;
  while (tableStart > 0 && TABLE_ROW_LINE.test(trimmed[tableStart - 1])) tableStart -= 1;
  const delimiterIndex = tableStart + 1;
  const delimiterSettled = delimiterIndex < trimmed.length
    && !(frontierUnterminated && delimiterIndex === lines.length - 1)
    && parseTableDelimiterRow(trimmed[delimiterIndex], options);
  if (tableStart < trimmed.length && !delimiterSettled) trimmed.length = tableStart;

  let lastContent = trimmed.length - 1;
  while (lastContent >= 0 && !trimmed[lastContent].trim()) lastContent -= 1;
  if (lastContent >= 0 && THREAD_DETAILS_OPEN_LINE_PATTERN.test(trimmed[lastContent].trim())) trimmed.length = lastContent;
  return trimmed;
}

function isMarkdownCodeFenceLanguage(language: string) {
  const languageToken = language.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return languageToken === "md" || languageToken === "markdown";
}

function shouldTreatCodeFenceCloseCandidateAsContent(
  lines: string[],
  index: number,
  opener: ParsedCodeFenceOpenLine,
) {
  if (!isMarkdownCodeFenceLanguage(opener.language)) {
    return false;
  }

  const nextNonBlankIndex = findNextNonBlankLine(lines, index + 1);
  return nextNonBlankIndex !== -1 && isCodeFenceCloseLine(lines[nextNonBlankIndex], opener);
}

function collectCodeFenceLines(
  lines: string[],
  startIndex: number,
  opener: ParsedCodeFenceOpenLine,
) {
  const codeLines: string[] = [];
  let index = startIndex;

  while (index < lines.length) {
    if (isCodeFenceCloseLine(lines[index], opener)) {
      if (shouldTreatCodeFenceCloseCandidateAsContent(lines, index, opener)) {
        codeLines.push(lines[index]);
        index += 1;
        continue;
      }

      return {
        codeLines,
        nextIndex: index + 1,
      };
    }

    codeLines.push(lines[index]);
    index += 1;
  }

  return {
    codeLines,
    nextIndex: index,
  };
}

function isSiblingListLine(line: string, indent: number, type: "ul" | "ol") {
  const parsedLine = parseListLine(line);
  return parsedLine?.indent === indent && parsedLine.type === type;
}

function isOutdentedListLine(line: string, indent: number) {
  const parsedLine = parseListLine(line);
  return !!parsedLine && parsedLine.indent <= indent;
}

function findNextNonBlankLine(lines: string[], startIndex: number) {
  for (let index = startIndex; index < lines.length; index += 1) {
    if (lines[index].trim()) {
      return index;
    }
  }

  return -1;
}

function parseListItemChildren(
  lines: string[],
  startIndex: number,
  itemIndent: number,
  contentIndent: number,
  options: MarkdownParseOptions,
  leadingFenceLine: string | null,
) {
  const childLines = leadingFenceLine === null ? [] : [leadingFenceLine];
  let index = startIndex;
  let codeFenceOpener = leadingFenceLine === null ? null : parseCodeFenceOpenLine(leadingFenceLine);

  while (index < lines.length) {
    const line = lines[index];

    if (codeFenceOpener) {
      const strippedLine = stripIndent(line, contentIndent);
      childLines.push(strippedLine);
      if (isCodeFenceCloseLine(strippedLine, codeFenceOpener)) {
        codeFenceOpener = null;
      }
      index += 1;
      continue;
    }

    if (!line.trim()) {
      const nextNonBlankIndex = findNextNonBlankLine(lines, index + 1);
      if (nextNonBlankIndex === -1) {
        break;
      }

      const nextLine = lines[nextNonBlankIndex];
      if (isOutdentedListLine(nextLine, itemIndent) || getIndentWidth(nextLine) <= itemIndent) {
        break;
      }

      // Keep padding beyond the content indent: an editor hard-break line is whitespace that must survive nesting.
      childLines.push(stripIndent(line, contentIndent));
      index += 1;
      continue;
    }

    if (isOutdentedListLine(line, itemIndent) || getIndentWidth(line) <= itemIndent) {
      break;
    }

    const strippedLine = stripIndent(line, contentIndent);
    childLines.push(strippedLine);
    codeFenceOpener = parseCodeFenceOpenLine(strippedLine);
    index += 1;
  }

  return {
    blocks: childLines.length
      ? parseBlocksFromLines(childLines, index === lines.length ? options : { ...options, partial: false })
      : [],
    nextIndex: index,
  };
}

function parseSpecificListBlock(
  lines: string[],
  startIndex: number,
  indent: number,
  type: "ul" | "ol",
  options: MarkdownParseOptions,
) {
  const items: ParsedListItem[] = [];
  let index = startIndex;

  while (index < lines.length) {
    const line = parseListLine(lines[index]);
    if (!line || line.indent !== indent || line.type !== type) {
      break;
    }

    const textLines = [line.text];
    const leadingFenceLine = parseCodeFenceOpenLine(line.text) ? line.text : null;
    index += 1;
    // Hard-break continuation lines sit at the item's content indent (or are blank padding) and extend its text.
    while (
      leadingFenceLine === null
      && isEditorProfile(options)
      && endsWithHardBreak(textLines.at(-1)!)
      && index < lines.length
      && (HARD_BREAK_BLANK_LINE.test(lines[index]) || (lines[index].trim() && getIndentWidth(lines[index]) >= line.contentIndent))
    ) {
      textLines.push(stripIndent(lines[index], line.contentIndent));
      index += 1;
    }

    const item: ParsedListItem = {
      contentIndent: line.contentIndent,
      marker: line.marker,
      ordinal: type === "ol" ? line.marker.slice(0, -1) : null,
      text: leadingFenceLine !== null ? "" : isEditorProfile(options) ? joinHardBreakLines(textLines) : line.text,
      children: [],
    };

    const children = parseListItemChildren(lines, index, indent, line.contentIndent, options, leadingFenceLine);
    item.children = children.blocks;
    index = children.nextIndex;

    items.push(item);

    if (!isSiblingListLine(lines[index] ?? "", indent, type)) {
      break;
    }
  }

  return {
    block: { type, items } satisfies Extract<ParsedBlock, { type: "ul" | "ol" }>,
    nextIndex: index,
  };
}

function parseListBlock(lines: string[], startIndex: number, options: MarkdownParseOptions) {
  const firstLine = parseListLine(lines[startIndex]);
  if (!firstLine) {
    return null;
  }

  return parseSpecificListBlock(lines, startIndex, firstLine.indent, firstLine.type, options);
}

function getLastNonBreakBlock(blocks: ParsedBlock[]) {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    if (blocks[index].type !== "break" && blocks[index].type !== "list-break") {
      return blocks[index];
    }
  }

  return null;
}

function maybePushCommentBreak(blocks: ParsedBlock[], blankLineCount: number, nextBlockType: ParsedBlock["type"]) {
  if (!blankLineCount) {
    return;
  }

  const previousBlock = getLastNonBreakBlock(blocks);
  if (nextBlockType === "comment" || previousBlock?.type === "comment") {
    blocks.push({ type: "break", count: blankLineCount });
  }
}

function maybePushStandardBreak(
  blocks: ParsedBlock[],
  blankLineCount: number,
  nextBlockType: ParsedBlock["type"],
) {
  if (blankLineCount <= 1) {
    return;
  }

  const previousBlock = getLastNonBreakBlock(blocks);
  if (!previousBlock || previousBlock.type === "comment" || nextBlockType === "comment") {
    return;
  }

  const previousIsList = previousBlock.type === "ul" || previousBlock.type === "ol";
  const nextIsList = nextBlockType === "ul" || nextBlockType === "ol";
  if (previousIsList && nextIsList) {
    return;
  }

  blocks.push({ type: "break", count: blankLineCount - 1 });
}

function isThreadPlanOpenLine(line: string, options: MarkdownParseOptions) {
  return (options.profile ?? "editor") === "thread"
    && /^<plan>\s*$/i.test(line.trim());
}

function isThreadPlanCloseLine(line: string) {
  return /^<\/plan>\s*$/i.test(line.trim());
}

function collectThreadPlanLines(lines: string[], startIndex: number) {
  const planLines: string[] = [];
  const isFencedLine = createCodeFenceTracker();
  let index = startIndex;

  while (index < lines.length) {
    const line = lines[index];

    if (!isFencedLine(line) && isThreadPlanCloseLine(line)) {
      return { nextIndex: index + 1, planLines };
    }

    planLines.push(line);
    index += 1;
  }

  return { nextIndex: index, planLines };
}

function isThreadStrayPlanCloseLine(line: string, options: MarkdownParseOptions) {
  return (options.profile ?? "editor") === "thread"
    && isThreadPlanCloseLine(line);
}

const THREAD_NOTICE_OPEN_LINE_PATTERN = new RegExp(`^<notice${THREAD_NOTICE_OPEN_ATTRIBUTES_PATTERN.source}>\\s*$`, "u");
const THREAD_NOTICE_CLOSE_LINE_PATTERN = /^<\/notice>\s*$/u;

function isThreadNoticeOpenLine(line: string, options: MarkdownParseOptions) {
  if ((options.profile ?? "editor") !== "thread") {
    return false;
  }

  return THREAD_NOTICE_OPEN_LINE_PATTERN.test(line.trim());
}

function parseThreadNoticeBlock(lines: string[], startIndex: number, options: MarkdownParseOptions) {
  if ((options.profile ?? "editor") !== "thread") {
    return null;
  }

  const openingLine = lines[startIndex];
  const openingMatch = THREAD_NOTICE_OPEN_LINE_PATTERN.exec(openingLine.trim());
  if (!openingMatch) {
    return null;
  }

  const noticeLines: string[] = [];
  const isFencedLine = createCodeFenceTracker();
  let index = startIndex + 1;
  const noticeEndingAt = (end: number) => ({
    block: {
      color: openingMatch[1] ?? openingMatch[4],
      source: lines.slice(startIndex, end).join("\n"),
      text: noticeLines.join("\n").trim(),
      title: (openingMatch[2] ?? openingMatch[3])?.trim() || "notice",
      type: "notice" as const,
    },
    nextIndex: end,
  });

  while (index < lines.length) {
    const line = lines[index];

    if (!isFencedLine(line) && THREAD_NOTICE_CLOSE_LINE_PATTERN.test(line.trim())) {
      return noticeEndingAt(index + 1);
    }

    noticeLines.push(line);
    index += 1;
  }

  return options.partial ? noticeEndingAt(lines.length) : null;
}

const THREAD_ALERTS = {
  caution: { color: "purple", title: "Caution" },
  important: { color: "yellow", title: "Important" },
  note: { color: "blue", title: "Note" },
  tip: { color: "green", title: "Tip" },
  warning: { color: "red", title: "Warning" },
} as const satisfies Record<string, { color: ThreadEmphasisColor; title: string }>;
const THREAD_ALERT_MARKER_PATTERN = /^\[!([a-z]+)\]\s*$/i;

/** A GitHub alert quote (`> [!NOTE]` alone on its first line) as the notice it means. */
function readThreadAlert(quoteLines: string[], sourceLines: string[]): Extract<ParsedBlock, { type: "notice" }> | null {
  const kind = THREAD_ALERT_MARKER_PATTERN.exec(quoteLines[0] ?? "")?.[1]?.toLowerCase();
  const alert = kind && Object.hasOwn(THREAD_ALERTS, kind) ? THREAD_ALERTS[kind as keyof typeof THREAD_ALERTS] : null;
  return alert && {
    color: alert.color,
    source: sourceLines.join("\n"),
    text: quoteLines.slice(1).join("\n").trim(),
    title: alert.title,
    type: "notice",
  };
}

/** Only an own-line closer ends the block; without one, settled text keeps reading the tags inline. */
function parseThreadColorBlock(lines: string[], startIndex: number, options: MarkdownParseOptions) {
  if ((options.profile ?? "editor") !== "thread") return null;
  const opener = readThreadColorBlockOpener(lines[startIndex]);
  if (!opener) return null;

  const colorEndingAt = (bodyEnd: number, end: number) => ({
    block: { color: opener.color, text: lines.slice(startIndex + 1, bodyEnd).join("\n").trim(), type: "color" as const },
    nextIndex: end,
  });

  let depth = 1;
  const isFencedLine = createCodeFenceTracker();
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (isFencedLine(line)) continue;
    if (readThreadColorBlockOpener(line)) depth += 1;
    else if (isThreadColorBlockCloser(line) && --depth === 0) return colorEndingAt(index, index + 1);
  }

  return options.partial ? colorEndingAt(lines.length, lines.length) : null;
}

function isThreadStrayColorCloseLine(line: string, options: MarkdownParseOptions) {
  return (options.profile ?? "editor") === "thread" && isThreadColorBlockCloser(line);
}

const THREAD_DETAILS_OPEN_LINE_PATTERN = /^<details( open)?>$/;
const THREAD_DETAILS_CLOSE_LINE_PATTERN = /^<\/details>$/;
const THREAD_DETAILS_SUMMARY_LINE_PATTERN = /^<summary>(.*?)<\/summary>$/;
const THREAD_DETAILS_PARTIAL_SUMMARY_LINE_PATTERN = /^<summary>(.*?)(?:<\/summary>)?$/;

function parseThreadDetailsBlock(lines: string[], startIndex: number, options: MarkdownParseOptions) {
  if ((options.profile ?? "editor") !== "thread") return null;

  const openingMatch = THREAD_DETAILS_OPEN_LINE_PATTERN.exec(lines[startIndex].trim());
  if (!openingMatch) return null;

  let summaryIndex = startIndex + 1;
  while (summaryIndex < lines.length && !lines[summaryIndex].trim()) summaryIndex += 1;
  const summaryPattern = options.partial && summaryIndex === lines.length - 1
    ? THREAD_DETAILS_PARTIAL_SUMMARY_LINE_PATTERN
    : THREAD_DETAILS_SUMMARY_LINE_PATTERN;
  const summaryMatch = summaryPattern.exec(lines[summaryIndex]?.trim() ?? "");
  if (!summaryMatch || !summaryMatch[1].trim()) return null;
  const detailsEndingAt = (bodyEnd: number, end: number) => ({
    block: {
      open: Boolean(openingMatch[1]),
      source: lines.slice(startIndex, end).join("\n"),
      summary: summaryMatch[1].trim(),
      text: lines.slice(summaryIndex + 1, bodyEnd).join("\n").trim(),
      type: "details" as const,
    },
    nextIndex: end,
  });

  let depth = 1;
  const isFencedLine = createCodeFenceTracker();
  for (let index = summaryIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (isFencedLine(line)) continue;
    if (THREAD_DETAILS_OPEN_LINE_PATTERN.test(line.trim())) {
      depth += 1;
      continue;
    }
    if (!THREAD_DETAILS_CLOSE_LINE_PATTERN.test(line.trim())) continue;
    depth -= 1;
    if (depth !== 0) continue;
    return detailsEndingAt(index, index + 1);
  }

  return options.partial ? detailsEndingAt(lines.length, lines.length) : null;
}

function isThreadStateChangeLine(line: string, options: MarkdownParseOptions) {
  return parseThreadStateChangeMode(line, options) !== null;
}

/** Thread tables need two columns; editor tables written with outer pipes (as the editor writes them) may have one. */
function minimumTableColumns(line: string, options: MarkdownParseOptions) {
  return isEditorProfile(options) && line.trim().startsWith("|") ? 1 : 2;
}

function splitTableRow(line: string) {
  let source = line.trim();
  if (source.startsWith("|")) {
    source = source.slice(1);
  }

  if (source.endsWith("|")) {
    source = source.slice(0, -1);
  }

  const cells: string[] = [];
  let cell = "";
  let index = 0;

  while (index < source.length) {
    if (source[index] === "\\") {
      if (source[index + 1] === "|") {
        cell += "|";
        index += 2;
        continue;
      }

      cell += source[index];
      index += 1;
      continue;
    }

    if (source[index] === "`") {
      const fenceLength = getBacktickRunLength(source, index);
      const closeIndex = findClosingCodeSpanFence(source, fenceLength, index + fenceLength);
      if (closeIndex !== -1) {
        cell += source.slice(index, closeIndex + fenceLength);
        index = closeIndex + fenceLength;
        continue;
      }
    }

    if (source[index] === "|") {
      cells.push(cell.trim());
      cell = "";
      index += 1;
      continue;
    }

    cell += source[index];
    index += 1;
  }

  cells.push(cell.trim());
  return cells;
}

function parseTableDelimiterCell(cell: string): ParsedTableAlignment | false {
  const trimmedCell = cell.trim();
  if (!/^:?-{3,}:?$/.test(trimmedCell)) {
    return false;
  }

  const leftAligned = trimmedCell.startsWith(":");
  const rightAligned = trimmedCell.endsWith(":");
  if (leftAligned && rightAligned) {
    return "center";
  }

  if (rightAligned) {
    return "right";
  }

  if (leftAligned) {
    return "left";
  }

  return null;
}

function parseTableDelimiterRow(line: string, options: MarkdownParseOptions) {
  const cells = splitTableRow(line);
  if (cells.length < minimumTableColumns(line, options)) {
    return null;
  }

  const alignments = cells.map(parseTableDelimiterCell);
  return alignments.every((alignment) => alignment !== false)
    ? alignments as ParsedTableAlignment[]
    : null;
}

function looksLikeTableContentRow(line: string, options: MarkdownParseOptions) {
  return splitTableRow(line).length >= minimumTableColumns(line, options);
}

function normalizeTableCells(cells: string[], columnCount: number): ParsedTableCell[] {
  return Array.from({ length: columnCount }, (_, index) => ({
    text: cells[index] ?? "",
  }));
}

function parseTableBlock(lines: string[], startIndex: number, options: MarkdownParseOptions) {
  if (startIndex + 1 >= lines.length) {
    return null;
  }

  const headerCells = splitTableRow(lines[startIndex]);
  const alignments = parseTableDelimiterRow(lines[startIndex + 1], options);
  if (!alignments || headerCells.length < minimumTableColumns(lines[startIndex], options)) {
    return null;
  }

  const columnCount = alignments.length;
  let index = startIndex + 2;
  const rows: ParsedTableCell[][] = [];

  while (index < lines.length && lines[index].trim() && looksLikeTableContentRow(lines[index], options)) {
    rows.push(normalizeTableCells(splitTableRow(lines[index]), columnCount));
    index += 1;
  }

  return {
    block: {
      alignments,
      header: normalizeTableCells(headerCells, columnCount),
      rows,
      type: "table",
    } satisfies Extract<ParsedBlock, { type: "table" }>,
    nextIndex: index,
  };
}

/** Line span of a top-level thread section break, collected while parsing. */
interface ThreadMarkdownSectionBreakSpan {
  end: number;
  kind: "plan" | "stateChange";
  start: number;
}

type BlockSources = Map<ParsedBlock, { source: string; tight: boolean }>;

function isBreakBlock(block: ParsedBlock) {
  return block.type === "break" || block.type === "list-break";
}

function parseBlocksFromLines(
  lines: string[],
  options: MarkdownParseOptions = {},
  sectionBreaks?: ThreadMarkdownSectionBreakSpan[],
  sources?: BlockSources,
): ParsedBlock[] {
  const blocks: ParsedBlock[] = [];
  let blankLineCount = 0;
  let pending: { count: number; start: number; tight: boolean } | null = null;
  let index = 0;

  // Blocks pushed by one iteration own its lines; they are attributed when the next line is reached.
  const attributePendingSource = () => {
    if (!sources || !pending) return;
    const source = lines.slice(pending.start, index).join("\n").replace(/(?:\n[ \t]*)+$/u, "");
    for (let blockIndex = pending.count; blockIndex < blocks.length; blockIndex += 1) {
      if (!isBreakBlock(blocks[blockIndex])) sources.set(blocks[blockIndex], { source, tight: pending.tight });
    }
    pending = null;
  };

  for (; index < lines.length;) {
    attributePendingSource();
    const line = lines[index];

    if (!line.trim()) {
      blankLineCount += 1;
      index += 1;
      continue;
    }

    pending = { count: blocks.length, start: index, tight: blankLineCount === 0 && blocks.some((block) => !isBreakBlock(block)) };

    const suggestion = readSuggestionBlock(lines, index, Boolean(options.partial));
    if (suggestion) {
      maybePushCommentBreak(blocks, blankLineCount, "suggestion");
      maybePushStandardBreak(blocks, blankLineCount, "suggestion");
      blankLineCount = 0;
      blocks.push({ type: "suggestion", ...suggestion.suggestion });
      index = suggestion.nextIndex;
      continue;
    }

    if (isThreadStateChangeLine(line, options)) {
      maybePushCommentBreak(blocks, blankLineCount, "paragraph");
      maybePushStandardBreak(blocks, blankLineCount, "paragraph");
      blankLineCount = 0;
      blocks.push({ type: "paragraph", text: line });
      sectionBreaks?.push({ end: index + 1, kind: "stateChange", start: index });
      index += 1;
      continue;
    }

    if (isThreadPlanOpenLine(line, options)) {
      maybePushCommentBreak(blocks, blankLineCount, "plan");
      maybePushStandardBreak(blocks, blankLineCount, "plan");
      blankLineCount = 0;
      const plan = collectThreadPlanLines(lines, index + 1);
      sectionBreaks?.push({ end: plan.nextIndex, kind: "plan", start: index });
      index = plan.nextIndex;

      blocks.push({ type: "plan", text: plan.planLines.join("\n").trim() });
      continue;
    }

    if (isThreadStrayPlanCloseLine(line, options)) {
      index += 1;
      continue;
    }

    const noticeBlock = parseThreadNoticeBlock(lines, index, options);
    if (noticeBlock) {
      maybePushCommentBreak(blocks, blankLineCount, "notice");
      maybePushStandardBreak(blocks, blankLineCount, "notice");
      blankLineCount = 0;
      blocks.push(noticeBlock.block);
      index = noticeBlock.nextIndex;
      continue;
    }

    const detailsBlock = parseThreadDetailsBlock(lines, index, options);
    if (detailsBlock) {
      maybePushCommentBreak(blocks, blankLineCount, "details");
      maybePushStandardBreak(blocks, blankLineCount, "details");
      blankLineCount = 0;
      blocks.push(detailsBlock.block);
      index = detailsBlock.nextIndex;
      continue;
    }

    const colorBlock = parseThreadColorBlock(lines, index, options);
    if (colorBlock) {
      maybePushCommentBreak(blocks, blankLineCount, "color");
      maybePushStandardBreak(blocks, blankLineCount, "color");
      blankLineCount = 0;
      blocks.push(colorBlock.block);
      index = colorBlock.nextIndex;
      continue;
    }

    if (isThreadStrayColorCloseLine(line, options)) {
      index += 1;
      continue;
    }

    if (isBlockCommentLine(line)) {
      maybePushCommentBreak(blocks, blankLineCount, "comment");
      blankLineCount = 0;
      blocks.push({ type: "comment", text: line });
      index += 1;
      continue;
    }

    const fence = parseCodeFenceOpenLine(line);
    if (fence) {
      maybePushCommentBreak(blocks, blankLineCount, "code");
      maybePushStandardBreak(blocks, blankLineCount, "code");
      blankLineCount = 0;
      const fencedCode = collectCodeFenceLines(lines, index + 1, fence);

      blocks.push({ type: "code", language: fence.language, text: fencedCode.codeLines.join("\n") });
      index = fencedCode.nextIndex;
      continue;
    }

    if (!isEditorProfile(options) && /^<\s*[A-Z]/u.test(line.trimStart())) {
      const source = lines.slice(index).join("\n");
      const leading = source.length - source.trimStart().length;
      const component = readThreadComponentMarkup(source, leading);
      if (component) {
        maybePushCommentBreak(blocks, blankLineCount, "component");
        maybePushStandardBreak(blocks, blankLineCount, "component");
        blankLineCount = 0;
        // Boundary normalization already moved any text after the invocation onto its own line.
        index += source.slice(0, component.end).split("\n").length;
        blocks.push({ type: "component", name: component.name, text: component.source });
        continue;
      }
      if (options.partial) break;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      maybePushCommentBreak(blocks, blankLineCount, "heading");
      maybePushStandardBreak(blocks, blankLineCount, "heading");
      blankLineCount = 0;
      const headingLines = [headingMatch[2]];
      index += 1;
      while (isEditorProfile(options) && endsWithHardBreak(headingLines.at(-1)!) && index < lines.length) {
        headingLines.push(lines[index]);
        index += 1;
      }
      blocks.push({
        type: "heading",
        level: headingMatch[1].length,
        text: isEditorProfile(options) ? joinHardBreakLines(headingLines) : headingMatch[2],
      });
      continue;
    }

    if (/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      maybePushCommentBreak(blocks, blankLineCount, "hr");
      maybePushStandardBreak(blocks, blankLineCount, "hr");
      blankLineCount = 0;
      blocks.push({ type: "hr" });
      index += 1;
      continue;
    }

    if (/^>\s?/.test(line)) {
      maybePushCommentBreak(blocks, blankLineCount, "blockquote");
      maybePushStandardBreak(blocks, blankLineCount, "blockquote");
      blankLineCount = 0;
      const quoteLines = [];
      const quoteStart = index;

      while (index < lines.length && /^>\s?/.test(lines[index])) {
        quoteLines.push(lines[index].replace(/^>\s?/, ""));
        index += 1;
      }

      blocks.push(
        (isEditorProfile(options) ? null : readThreadAlert(quoteLines, lines.slice(quoteStart, index)))
          ?? { type: "blockquote", text: quoteLines.join("\n") },
      );
      continue;
    }

    const tableBlock = parseTableBlock(lines, index, options);
    if (tableBlock) {
      maybePushCommentBreak(blocks, blankLineCount, "table");
      maybePushStandardBreak(blocks, blankLineCount, "table");
      blankLineCount = 0;
      blocks.push(tableBlock.block);
      index = tableBlock.nextIndex;
      continue;
    }

    const listBlock = parseListBlock(lines, index, options);
    if (listBlock) {
      const previousBlock = getLastNonBreakBlock(blocks);
      const previousIsList = previousBlock?.type === "ul" || previousBlock?.type === "ol";
      if (blankLineCount > 0 && previousIsList) {
        blocks.push({ type: "list-break", count: blankLineCount });
      } else {
        maybePushCommentBreak(blocks, blankLineCount, listBlock.block.type);
        maybePushStandardBreak(blocks, blankLineCount, listBlock.block.type);
      }
      blankLineCount = 0;
      blocks.push(listBlock.block);
      index = listBlock.nextIndex;
      continue;
    }

    const paragraphLines = [];
    maybePushCommentBreak(blocks, blankLineCount, "paragraph");
    maybePushStandardBreak(blocks, blankLineCount, "paragraph");
    blankLineCount = 0;
    while (
      index < lines.length
      && !(isEditorProfile(options) && paragraphLines.length > 0 && SETEXT_UNDERLINE.test(lines[index]))
      && (lines[index].trim() || (isEditorProfile(options) && paragraphLines.length > 0 && HARD_BREAK_BLANK_LINE.test(lines[index])))
      && !isBlockCommentLine(lines[index])
      && !readSuggestionBlock(lines, index, Boolean(options.partial))
      && !isThreadStateChangeLine(lines[index], options)
      && !isThreadPlanOpenLine(lines[index], options)
      && !isThreadPlanCloseLine(lines[index])
      && !isThreadNoticeOpenLine(lines[index], options)
      && !((options.profile ?? "editor") === "thread" && THREAD_DETAILS_OPEN_LINE_PATTERN.test(lines[index].trim()))
      && !parseThreadColorBlock(lines, index, options)
      && !parseCodeFenceOpenLine(lines[index])
      && !(!isEditorProfile(options) && /^<\s*[A-Z]/u.test(lines[index].trimStart()))
      && !/^(#{1,6})\s+/.test(lines[index])
      && !/^>\s?/.test(lines[index])
      && !parseTableBlock(lines, index, options)
      && !parseListLine(lines[index])
      && !/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(lines[index])
    ) {
      paragraphLines.push(lines[index]);
      index += 1;
    }
    if (!paragraphLines.length) {
      blocks.push({ type: "paragraph", text: lines[index] });
      index += 1;
      continue;
    }
    // Text underlined with `===` or `---` is a level 1 or 2 heading, not a paragraph followed by a rule.
    const underline = isEditorProfile(options) ? lines[index]?.match(SETEXT_UNDERLINE) : null;
    if (underline) {
      index += 1;
      blocks.push({ type: "heading", level: underline[1].startsWith("=") ? 1 : 2, text: joinHardBreakLines(paragraphLines) });
      continue;
    }
    blocks.push({ type: "paragraph", text: isEditorProfile(options) ? joinHardBreakLines(paragraphLines) : paragraphLines.join("\n") });
  }
  attributePendingSource();

  if (blankLineCount > 0 && getLastNonBreakBlock(blocks)?.type === "comment") {
    blocks.push({ type: "break", count: blankLineCount });
  }

  return blocks;
}

function splitMarkdownLines(markdown: string, options: MarkdownParseOptions) {
  const lines = normalizeThreadBlockTagBoundaries(markdown, options).replace(/\r\n/g, "\n").split("\n");
  // The file's final newline terminates the last line; it is not a blank line after a trailing block comment.
  if (isEditorProfile(options) && lines.length > 1 && lines.at(-1) === "") {
    lines.pop();
  }

  return lines;
}

export function parseBlocks(markdown: string, options: MarkdownParseOptions = {}): ParsedBlock[] {
  const lines = splitMarkdownLines(markdown, options);
  const partial = options.partial && (options.profile ?? "editor") === "thread";
  return parseBlocksFromLines(partial ? trimHeldFrontierLines(lines, options) : lines, options);
}

/** Editor blocks with their source lines, so unedited blocks can be written back exactly as they were read. */
export function parseSourcedBlocks(markdown: string, options: MarkdownParseOptions = {}): SourcedBlock[] {
  const sources: BlockSources = new Map();
  const blocks = parseBlocksFromLines(splitMarkdownLines(markdown, options), options, undefined, sources);
  return blocks.map((block) => {
    const entry = sources.get(block);
    return { block, source: entry?.source ?? null, tight: entry?.tight ?? false };
  });
}

export type ThreadMarkdownSection = { kind: "plan" | "prose" | "stateChange"; markdown: string };

/** Top-level plan blocks and mode-change dividers split thread markdown into separately presented sections. */
export function isThreadMarkdownSectionBreak(block: ParsedBlock, options: MarkdownParseOptions) {
  return block.type === "plan"
    || (block.type === "paragraph" && parseThreadStateChangeMode(block.text, options) !== null);
}

export function parseThreadMarkdownSections(markdown: string): ThreadMarkdownSection[] {
  const options = { profile: "thread" } satisfies MarkdownParseOptions;
  const lines = splitMarkdownLines(markdown, options);
  const sectionBreaks: ThreadMarkdownSectionBreakSpan[] = [];
  parseBlocksFromLines(lines, options, sectionBreaks);
  const sections: ThreadMarkdownSection[] = [];
  const pushProse = (start: number, end: number) => {
    const prose = lines.slice(start, end).join("\n").trim();
    if (prose) sections.push({ kind: "prose", markdown: prose });
  };
  let cursor = 0;
  for (const sectionBreak of sectionBreaks) {
    pushProse(cursor, sectionBreak.start);
    sections.push({ kind: sectionBreak.kind, markdown: lines.slice(sectionBreak.start, sectionBreak.end).join("\n") });
    cursor = sectionBreak.end;
  }
  pushProse(cursor, lines.length);
  return sections;
}

