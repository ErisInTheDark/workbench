/*
 * Exports:
 * - readGitArcEditFile: one worktree file's bytes and mode; null when absent, "other" for links and folders.
 * - GitArcEditImport: merged files an import changes (null removes) and those left with conflict markers.
 * - importGitArcEditCheckout: three-way merge another checkout's changes since its base onto current files, reading the
 *   checkout untrusted (GitForeignCheckout); pure CRLF/LF text merges as LF and keeps the current file's line endings, so
 *   checkouts converting line endings differently still merge line by line.
 */
import fs from "node:fs/promises";
import path from "node:path";

import type { GitArcEditImportOperation } from "workbench-shared/workbench/git/git-arc-edit-contracts";
import { comparablePath, isPathInside } from "../../comparable-path";
import { createGitArcEditScopeFilter } from "./git-arc-edit-operations";
import GitForeignCheckout from "./GitForeignCheckout";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";
import type { GitTreeFile } from "./WorkbenchGitRepository";

export interface GitArcEditImport {
  conflictedPaths: string[];
  /** Repository-relative path -> merged file, or null to remove; only paths whose merge differs from current. */
  files: Map<string, GitTreeFile | null>;
}

export async function readGitArcEditFile(absolute: string): Promise<GitTreeFile | null | "other"> {
  try {
    const stat = await fs.lstat(absolute);
    if (!stat.isFile()) return "other";
    return {
      bytes: await fs.readFile(absolute),
      mode: process.platform !== "win32" && stat.mode & 0o111 ? "100755" : "100644",
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function sameFile(left: GitTreeFile | null, right: GitTreeFile | null) {
  return left === null || right === null ? left === right : left.mode === right.mode && left.bytes.equals(right.bytes);
}

type LineEndings = "crlf" | "lf" | "raw";

/** Checkouts may convert line endings differently; binary and mixed files stay raw. */
function lineEndingsOf(file: GitTreeFile | null): LineEndings | null {
  if (!file) return null;
  if (file.bytes.includes(0)) return "raw";
  const text = file.bytes.toString("latin1");
  if (!text.includes("\r\n")) return "lf";
  return /(?<!\r)\n/u.test(text) ? "raw" : "crlf";
}

function withLineEndings(file: GitTreeFile | null, endings: "crlf" | "lf"): GitTreeFile | null {
  if (!file) return null;
  const text = file.bytes.toString("latin1").replace(/\r?\n/gu, endings === "crlf" ? "\r\n" : "\n");
  return { bytes: Buffer.from(text, "latin1"), mode: file.mode };
}

/** Text triples merge as LF and land in the current file's line endings, or the source's for new files. */
function lineEndingPlan(base: GitTreeFile | null, ours: GitTreeFile | null, theirs: GitTreeFile | null) {
  const endings = [base, ours, theirs].map(lineEndingsOf);
  if (endings.includes("raw")) return null;
  const landed = endings[1] ?? endings[2];
  return landed === "crlf" || landed === "lf" ? landed : null;
}

/** `operation.from` is absolute; `current` reads the destination file each path holds before this import. */
export async function importGitArcEditCheckout(
  repository: WorkbenchGitRepository,
  operation: GitArcEditImportOperation,
  current: (filePath: string) => Promise<GitTreeFile | null>,
  signal?: AbortSignal,
): Promise<GitArcEditImport> {
  const inside = `Import source ${operation.from} is inside this repository, not another checkout.`;
  if (comparablePath(operation.from) === comparablePath(repository.root)) throw new Error(inside);
  const source = await GitForeignCheckout.open(operation.from);
  if (!source) {
    throw new Error(isPathInside(operation.from, repository.root) ? inside : `Import source ${operation.from} is not a Git checkout's root.`);
  }
  try {
    return await mergeCheckout(repository, source, operation, current, signal);
  } finally {
    await source.dispose();
  }
}

async function mergeCheckout(
  repository: WorkbenchGitRepository,
  source: GitForeignCheckout,
  operation: GitArcEditImportOperation,
  current: (filePath: string) => Promise<GitTreeFile | null>,
  signal?: AbortSignal,
): Promise<GitArcEditImport> {
  const base = await source.resolveCommit(operation.base);
  if (!base) throw new Error(`Import base ${JSON.stringify(operation.base)} names no commit in ${source.root}.`);
  const inScope = createGitArcEditScopeFilter(operation.roots, operation.globs);
  const paths = (await source.changedPaths(base, operation.roots, signal)).filter(inScope).sort((left, right) => left.localeCompare(right));
  if (!paths.length) return { conflictedPaths: [], files: new Map() };

  const [baseFiles, theirs, ours] = await Promise.all([
    source.readCommitFiles(base, paths, signal),
    Promise.all(paths.map(async (filePath) => {
      const file = await readGitArcEditFile(path.join(source.root, filePath));
      if (file === "other") throw new Error(`Imports cannot copy links or folders: ${filePath} in ${source.root}`);
      return [filePath, file] as const;
    })).then(entries => new Map(entries)),
    Promise.all(paths.map(async filePath => [filePath, await current(filePath)] as const)).then(entries => new Map(entries)),
  ]);
  signal?.throwIfAborted();
  const landing = new Map(paths.map(filePath => [
    filePath, lineEndingPlan(baseFiles.get(filePath) ?? null, ours.get(filePath) ?? null, theirs.get(filePath) ?? null),
  ]));
  const merging = (files: ReadonlyMap<string, GitTreeFile | null>) => new Map(paths.map(filePath => [
    filePath, landing.get(filePath) ? withLineEndings(files.get(filePath) ?? null, "lf") : files.get(filePath) ?? null,
  ]));
  const head = await repository.headOrNull();
  const [baseTree, oursTree, theirsTree] = await Promise.all([
    repository.writeTreeWithFiles(head, merging(baseFiles)),
    repository.writeTreeWithFiles(head, merging(ours)),
    repository.writeTreeWithFiles(head, merging(theirs)),
  ]);
  const merged = await repository.mergeWorktreeTrees(baseTree, oursTree, theirsTree, { renames: false });
  if (merged.unsupportedConflictTypes.length) {
    throw new Error(`Importing ${source.root} would leave conflicts that cannot be represented as editable markers `
      + `(${merged.unsupportedConflictTypes.join(", ")}) in ${merged.conflictedPaths.join(", ")}`);
  }
  const result = await repository.readTreeFiles(merged.tree, paths);
  const files = new Map(paths.flatMap((filePath): Array<[string, GitTreeFile | null]> => {
    const endings = landing.get(filePath);
    const next = endings ? withLineEndings(result.get(filePath) ?? null, endings) : result.get(filePath) ?? null;
    return sameFile(next, ours.get(filePath) ?? null) ? [] : [[filePath, next]];
  }));
  return { conflictedPaths: merged.conflictedPaths.filter(filePath => files.has(filePath)), files };
}
