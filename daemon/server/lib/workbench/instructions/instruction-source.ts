/*
 * Exports:
 * - WorkbenchInstructionSourceFile: one repository Markdown source mirrored to the Workbench Library. Keywords: instructions, source, path.
 * - WorkbenchInstructionTombstone: one empty repository marker targeting a retired Workbench Library file. Keywords: instructions, tombstone, retirement.
 * - readWorkbenchInstructionSources: discover and read the complete repository Markdown mirror once, as saved (authoring
 *   counts) or as agents receive it (files live claims hold read as accepted). Keywords: instructions, markdown, discovery.
 * - readWorkbenchInstructionTombstones: discover and validate retired instruction markers as agents receive them. Keywords: instructions, tombstone, discovery.
 * - ensureWorkbenchInstructionSourceFiles: refresh generated library files from accepted sources and their exact Git exclude list
 *   on every call (overlapping calls share one pass) while preserving user overrides. Keywords: instructions, emission, freshness.
 */

import fs from "node:fs/promises";
import path from "node:path";

import { syncGitInfoExclude } from "../../git";
import { observeReloadInstructionSource } from "../reload-source-observer";
import {
  safeResolveWorkbenchLibraryPath,
  workbenchLibraryRoot,
} from "../../workbench-library-paths";
import { readInstructionDrafts, type InstructionDraftView, type InstructionSourceView } from "./instruction-drafts";

const MARKDOWN_SUFFIX = ".md";
const OVERRIDE_SUFFIX = ".override.md";
const TOMBSTONE_SUFFIX = ".md.tombstone";
let sourceRefresh: Promise<void> | null = null;

export interface WorkbenchInstructionSourceFile {
  readonly content: string;
  readonly relativePath: string;
}

export interface WorkbenchInstructionTombstone {
  readonly markerRelativePath: string;
  readonly targetRelativePath: string;
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function getInstructionSourceRoot() {
  return path.resolve(process.cwd(), "..", "instructions");
}

function normalizeContent(value: string) {
  return `${value.replace(/\r\n?/gu, "\n").trim()}\n`;
}

/** Whether a source path is mirrored; sources never define user overrides. */
function isInstructionPath(relativePath: string) {
  if (!relativePath.endsWith(MARKDOWN_SUFFIX) && !relativePath.endsWith(TOMBSTONE_SUFFIX)) return false;
  if (relativePath.endsWith(OVERRIDE_SUFFIX)) {
    throw new Error(`Internal Workbench instruction sources cannot define user overrides: ${relativePath}`);
  }
  return true;
}

async function listInstructionPaths(rootPath: string, relativeDirectory = ""): Promise<string[]> {
  const directoryPath = path.join(rootPath, relativeDirectory);
  const entries = (await fs.readdir(directoryPath, { withFileTypes: true }))
    .sort((left, right) => compareText(left.name, right.name));
  const nested = await Promise.all(entries.map(async (entry) => {
    const relativePath = path.posix.join(relativeDirectory.replaceAll("\\", "/"), entry.name);
    if (entry.isDirectory()) return await listInstructionPaths(rootPath, relativePath);
    return entry.isFile() && isInstructionPath(relativePath) ? [relativePath] : [];
  }));
  return nested.flat();
}

/**
 * Every source file with its text; held files read as accepted, so a claimed draft is absent or unchanged until
 * acceptance and a claimed deletion still reads.
 */
async function readInstructionFiles(rootPath: string, view: InstructionSourceView) {
  const drafts: InstructionDraftView | null = view === "accepted" ? await readInstructionDrafts(rootPath) : null;
  const saved = await listInstructionPaths(rootPath);
  const savedPaths = new Set(saved);
  const unsaved = drafts ? drafts.heldUnder("").filter(held => !savedPaths.has(held) && !held.endsWith(OVERRIDE_SUFFIX) && isInstructionPath(held)).sort(compareText) : [];
  const relativePaths = [...saved, ...unsaved];
  const files = await Promise.all(relativePaths.map(async (relativePath) => {
    const sourcePath = path.join(rootPath, relativePath);
    observeReloadInstructionSource(sourcePath);
    const content = drafts?.holds(relativePath) ? await drafts.readAccepted(relativePath) : await fs.readFile(sourcePath, "utf8");
    return content === null ? [] : [{ content, relativePath }];
  }));
  return files.flat();
}

export async function readWorkbenchInstructionSources(
  rootPath = getInstructionSourceRoot(),
  view: InstructionSourceView = "worktree",
): Promise<WorkbenchInstructionSourceFile[]> {
  return (await readInstructionFiles(rootPath, view))
    .filter(({ relativePath }) => relativePath.endsWith(MARKDOWN_SUFFIX))
    .map(({ content, relativePath }) => ({ content: content.replace(/\r\n?/gu, "\n").trim(), relativePath }));
}

export async function readWorkbenchInstructionTombstones(rootPath = getInstructionSourceRoot()): Promise<WorkbenchInstructionTombstone[]> {
  const markers = (await readInstructionFiles(rootPath, "accepted"))
    .filter(({ relativePath }) => relativePath.endsWith(TOMBSTONE_SUFFIX));
  return markers.map(({ content, relativePath: markerRelativePath }) => {
    if (content.trim()) {
      throw new Error(`Instruction tombstone must be empty: ${markerRelativePath}`);
    }
    const targetRelativePath = markerRelativePath.slice(0, -".tombstone".length);
    if (targetRelativePath.endsWith(OVERRIDE_SUFFIX)) {
      throw new Error(`Instruction tombstone cannot target a user-owned file: ${targetRelativePath}`);
    }
    return { markerRelativePath, targetRelativePath };
  });
}

async function readTextFile(filePath: string) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeGeneratedFile(relativePath: string, content: string) {
  const absolutePath = safeResolveWorkbenchLibraryPath(relativePath);
  const normalizedContent = normalizeContent(content);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  const currentContent = await readTextFile(absolutePath);
  if (currentContent !== null && normalizeContent(currentContent) === normalizedContent) return;
  await fs.writeFile(absolutePath, normalizedContent, "utf8");
}

async function refreshWorkbenchInstructionSourceFiles() {
  await fs.mkdir(workbenchLibraryRoot, { recursive: true });
  const sources = await readWorkbenchInstructionSources(getInstructionSourceRoot(), "accepted");
  await Promise.all(sources.map((source) => writeGeneratedFile(source.relativePath, source.content)));
  await syncGitInfoExclude(workbenchLibraryRoot, "workbench instructions", sources.map(source => source.relativePath));
}

/** Every call mirrors accepted sources (edits apply on the next prompt build); only overlapping calls share one pass. */
export async function ensureWorkbenchInstructionSourceFiles() {
  sourceRefresh ??= refreshWorkbenchInstructionSourceFiles().finally(() => { sourceRefresh = null; });
  await sourceRefresh;
}
