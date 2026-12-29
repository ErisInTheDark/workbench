/*
 * Exports:
 * - ParsedPlaintextProjectFileLink: resolved plaintext project-file autolink range and target metadata. Keywords: markdown, file link, autolink.
 * - isAutolinkBoundary: whether the character before a position lets a bare path or url start there.
 * - collectPlaintextAbsoluteFileLinkPaths: collect absolute local file paths and file URIs for external root resolution.
 * - parsePlaintextProjectFileLink: recognize bare project file paths and local file URIs in thread markdown.
 */

import type { InlineMentionHighlightSources } from "../thread/inline-mention-highlights";
import {
  type WorkspaceFileLinkRoot,
  localFileUriHref,
  parseCodexFileLinkHref,
  resolveProjectFileLinkTarget,
} from "./markdown-links";

export interface ParsedPlaintextProjectFileLink {
  absolutePath: string | null;
  columnNumber: number | null;
  end: number;
  href: string;
  lineNumber: number | null;
  openPath: string;
  projectId: string | null;
  relativePath: string;
  start: number;
  targetType: "directory" | "file";
}

const TRAILING_PUNCTUATION_PATTERN = /[.,;!?)}\]]+$/;
const RELATIVE_FILE_PATH_PATTERN = /^(?:\.{1,2}[\\/])?[A-Za-z0-9_.@-][A-Za-z0-9_.@\-\\/]*\.[A-Za-z0-9][A-Za-z0-9_.-]*(?::\d+(?::\d+)?)?/;
const ABSOLUTE_FILE_PATH_SOURCE = String.raw`(?:file:\/\/(?:localhost)?)?(?:[A-Za-z]:[\\/]|\/)[^\s<>"${"`"}|]+`;
const ABSOLUTE_FILE_PATH_PATTERN = new RegExp(`^${ABSOLUTE_FILE_PATH_SOURCE}`, "i");

/** A matched absolute path, with a `file://` URI read as the path and location it names. */
function readAbsoluteCandidate(value: string) {
  return /^file:/i.test(value) ? localFileUriHref(value) : value;
}

function stripTrailingPunctuation(value: string) {
  return value.replace(TRAILING_PUNCTUATION_PATTERN, "");
}

function getFileCandidatePaths(inlineMentionSources: InlineMentionHighlightSources | null | undefined) {
  return inlineMentionSources?.fileCandidatePaths ?? [];
}

export function isAutolinkBoundary(value: string | undefined) {
  return !value || /\s|[([{<>"'`]/.test(value);
}

function getPlaintextFilePathCandidate(markdown: string, index: number) {
  const source = markdown.slice(index);
  const absoluteMatch = ABSOLUTE_FILE_PATH_PATTERN.exec(source);
  if (absoluteMatch) {
    const text = stripTrailingPunctuation(absoluteMatch[0]);
    const path = readAbsoluteCandidate(text);
    return path ? { path, text } : null;
  }

  const relativeMatch = RELATIVE_FILE_PATH_PATTERN.exec(source);
  if (!relativeMatch) {
    return null;
  }

  const candidate = stripTrailingPunctuation(relativeMatch[0]);
  return candidate.includes("/") || candidate.includes("\\") || candidate.startsWith("./")
    ? { path: candidate, text: candidate }
    : null;
}

export function collectPlaintextAbsoluteFileLinkPaths(markdown: string) {
  const paths: string[] = [];
  const seenPaths = new Set<string>();
  const source = String(markdown ?? "");
  const pattern = new RegExp(ABSOLUTE_FILE_PATH_SOURCE, "gi");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source))) {
    if (!isAutolinkBoundary(source[match.index - 1])) {
      continue;
    }

    const candidate = readAbsoluteCandidate(stripTrailingPunctuation(match[0]));
    const path = candidate ? parseCodexFileLinkHref(candidate)?.absolutePath : null;
    if (!path || seenPaths.has(path)) {
      continue;
    }

    seenPaths.add(path);
    paths.push(path);
  }

  return paths;
}

export function parsePlaintextProjectFileLink(
  markdown: string,
  index: number,
  {
    candidatePaths = null,
    inlineMentionSources = null,
    threadCwdPath = "",
    projectRootPath = "",
    workspaceRoots = [],
  }: {
    candidatePaths?: readonly string[] | null;
    inlineMentionSources?: InlineMentionHighlightSources | null;
    threadCwdPath?: string;
    projectRootPath?: string;
    workspaceRoots?: readonly WorkspaceFileLinkRoot[];
  } = {},
): ParsedPlaintextProjectFileLink | null {
  if (!isAutolinkBoundary(markdown[index - 1])) {
    return null;
  }

  const candidate = getPlaintextFilePathCandidate(markdown, index);
  if (!candidate) {
    return null;
  }

  const resolvedTarget = resolveProjectFileLinkTarget(candidate.path, {
    candidatePaths: candidatePaths ?? getFileCandidatePaths(inlineMentionSources),
    threadCwdPath,
    projectRootPath,
    workspaceRoots,
  });
  if (!resolvedTarget) {
    return null;
  }

  return {
    ...resolvedTarget,
    end: index + candidate.text.length,
    href: candidate.text,
    start: index,
  };
}
