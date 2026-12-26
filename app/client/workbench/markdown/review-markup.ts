/*
 * Exports:
 * - REVIEW_ATTRIBUTES: editor DOM attributes carrying comments, suggestions, mark tags and preserved markdown source.
 * - CommentThreadKind: inline threads sit in text; block threads sit between blocks as their own lines.
 * - escapeAttribute: escape text for a double-quoted HTML attribute.
 * - isCommentThreadElement / getCommentThreadKind: whether a node is a comment thread atom, and which kind.
 * - readThreadComments / writeThreadComments: the notes a thread atom holds.
 * - commentThreadHtml: markup for a thread atom, as the markdown renderer writes it.
 * - createCommentThreadElement: a live thread atom.
 * - nextSuggestionId: a fresh id grouping the blocks of one suggestion.
 * - getSuggestionId / getSuggestionOld: read a block's suggestion membership.
 * - inheritSuggestionMembership: keep a rebuilt block in its source block's suggestion.
 * - isHeadSuggestionMember / stripHeadSuggestions: whether a block shows a change since HEAD; read such changes as plain blocks.
 */

import type { MarkdownComment } from "./comment-markdown";

export const REVIEW_ATTRIBUTES = {
  comments: "data-comments",
  commentThread: "data-comment-thread",
  /** Names the mark tag a `u` element carries. */
  markTag: "data-mark",
  source: "data-md-source",
  sourceTight: "data-md-tight",
  suggestion: "data-suggestion",
  suggestionEmpty: "data-suggestion-empty",
  suggestionOld: "data-suggestion-old",
  /** On a suggestion's members when it shows a change since HEAD rather than markup saved in the file. */
  suggestionHead: "data-suggestion-head",
} as const;

export type CommentThreadKind = "inline" | "block";

export function escapeAttribute(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function isCommentThreadElement(node: Node | null | undefined): boolean {
  return node instanceof HTMLElement && node.hasAttribute(REVIEW_ATTRIBUTES.commentThread);
}

export function getCommentThreadKind(element: HTMLElement): CommentThreadKind {
  return element.getAttribute(REVIEW_ATTRIBUTES.commentThread) === "block" ? "block" : "inline";
}

function isMarkdownComment(value: unknown): value is MarkdownComment {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (candidate.author === null || typeof candidate.author === "string")
    && typeof candidate.body === "string"
    && (candidate.raw === undefined || typeof candidate.raw === "string");
}

export function readThreadComments(element: HTMLElement): MarkdownComment[] {
  try {
    const parsed: unknown = JSON.parse(element.getAttribute(REVIEW_ATTRIBUTES.comments) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isMarkdownComment) : [];
  } catch {
    return [];
  }
}

export function writeThreadComments(element: HTMLElement, comments: readonly MarkdownComment[]) {
  element.setAttribute(REVIEW_ATTRIBUTES.comments, JSON.stringify(comments));
}

export function commentThreadHtml(kind: CommentThreadKind, comments: readonly MarkdownComment[], attributes = "") {
  const tag = kind === "block" ? "aside" : "span";
  return `<${tag} ${REVIEW_ATTRIBUTES.commentThread}="${kind}" contenteditable="false" ${REVIEW_ATTRIBUTES.comments}="${escapeAttribute(JSON.stringify(comments))}"${attributes}></${tag}>`;
}

export function createCommentThreadElement(ownerDocument: Document, kind: CommentThreadKind, comments: readonly MarkdownComment[]) {
  const element = ownerDocument.createElement(kind === "block" ? "aside" : "span");
  element.setAttribute(REVIEW_ATTRIBUTES.commentThread, kind);
  element.setAttribute("contenteditable", "false");
  writeThreadComments(element, comments);
  return element;
}

let suggestionCounter = 0;

export function nextSuggestionId() {
  suggestionCounter += 1;
  return `s${suggestionCounter.toString(36)}`;
}

export function getSuggestionId(node: Node | null | undefined) {
  return node instanceof HTMLElement ? node.getAttribute(REVIEW_ATTRIBUTES.suggestion) : null;
}

export function getSuggestionOld(element: HTMLElement) {
  return element.getAttribute(REVIEW_ATTRIBUTES.suggestionOld) ?? "";
}

/** A block rebuilt from another (retagged, wrapped, unwrapped) stays in the suggestion its source belonged to. */
export function inheritSuggestionMembership(from: Element | null, to: Element) {
  const id = from?.getAttribute(REVIEW_ATTRIBUTES.suggestion);
  if (!from || id === null || id === undefined) {
    return;
  }

  to.setAttribute(REVIEW_ATTRIBUTES.suggestion, id);
  to.setAttribute(REVIEW_ATTRIBUTES.suggestionOld, from.getAttribute(REVIEW_ATTRIBUTES.suggestionOld) ?? "");
  to.toggleAttribute(REVIEW_ATTRIBUTES.suggestionHead, from.hasAttribute(REVIEW_ATTRIBUTES.suggestionHead));
}

export function isHeadSuggestionMember(node: Node | null | undefined) {
  return node instanceof HTMLElement && node.hasAttribute(REVIEW_ATTRIBUTES.suggestionHead) && getSuggestionId(node) !== null;
}

/**
 * Read changes since HEAD as the plain document they show: members lose their suggestion tags, and the empty paragraph
 * standing for a deletion's missing new side goes. Saving and the save guard read markup through this, so HEAD changes
 * never reach the file as review markup.
 */
export function stripHeadSuggestions(root: ParentNode) {
  for (const member of Array.from(root.children)) {
    if (!isHeadSuggestionMember(member)) continue;
    if (member instanceof HTMLParagraphElement && !(member.textContent ?? "").trim() && !member.querySelector(`[${REVIEW_ATTRIBUTES.commentThread}]`)) {
      member.remove();
      continue;
    }
    for (const name of [REVIEW_ATTRIBUTES.suggestion, REVIEW_ATTRIBUTES.suggestionOld, REVIEW_ATTRIBUTES.suggestionEmpty, REVIEW_ATTRIBUTES.suggestionHead]) {
      member.removeAttribute(name);
    }
  }
}
