/*
 * Exports:
 * - GitArcEditWorkerMessage/GitArcEditRunner/runGitArcEditWorker: run operations off the event loop, cancelled by the caller's signal.
 * - GitArcEditPlan: base, moved-only and target trees plus exact expected and written file states and import conflicts.
 * - normalizeGitArcEditOperations: resolve root-relative operation paths to repository-relative ones and import sources to absolute ones.
 * - readGitArcEditPatchLines/selectGitArcEditHunks: changed new-side line numbers and line-scoped hunks of one patch.
 * - default GitArcEditPlanner: snapshot candidate files, merge imports, run text operations, and build session trees and presentation rows.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { logProcess } from "workbench-shared/process/process-log";
import startBundledWorker from "../../bundled-worker";

import type {
  GitArcEditFile,
  GitArcEditImportOperation,
  GitArcEditOperation,
  GitArcEditTextOperation,
} from "workbench-shared/workbench/git/git-arc-edit-contracts";
import { comparablePath } from "../../comparable-path";
import { importGitArcEditCheckout, readGitArcEditFile } from "./git-arc-edit-import";
import {
  createGitArcEditScopeFilter,
  underGitArcEditRoots,
  type GitArcEditWorkInput,
  type GitArcEditWorkResult,
} from "./git-arc-edit-operations";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";
import type { GitTreeFile } from "./WorkbenchGitRepository";

const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u;

export type GitArcEditWorkerMessage =
  | { kind: "completed"; result: GitArcEditWorkResult }
  | { kind: "failed"; message: string };

export type GitArcEditRunner = (input: GitArcEditWorkInput, signal?: AbortSignal) => Promise<GitArcEditWorkResult>;

export interface GitArcEditPlan {
  base: string;
  /** Final paths an import left with conflict markers. */
  conflictedPaths: string[];
  /** Touched path -> file the worktree must still hold before writing; null where no file may exist. */
  expected: Map<string, GitTreeFile | null>;
  files: GitArcEditFile[];
  ignoredPaths: string[];
  moved: string;
  skippedFileCount: number;
  target: string;
  touchedPaths: string[];
  visiblePaths: string[];
  warnings: string[];
  /** Touched path -> file to write, or null to remove. */
  writes: Map<string, GitTreeFile | null>;
}

interface SnapshotFile {
  bytes: Buffer | null;
  ignored: boolean;
  mode: string;
  symlink: boolean;
  text: string | null;
}

const WORKER_URL = new URL("./git-arc-edit-worker.ts", import.meta.url);

export function runGitArcEditWorker(input: GitArcEditWorkInput, signal?: AbortSignal) {
  return new Promise<GitArcEditWorkResult>((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = startBundledWorker(WORKER_URL, { workerData: input });
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      worker.terminate().catch((error: unknown) => logProcess({ source: "GIT", subject: "arc edit worker termination", status: "failed", error }));
      finish();
    };
    const onAbort = () => settle(() => reject(signal!.reason));
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (message: GitArcEditWorkerMessage) => settle(() => (
      message.kind === "completed" ? resolve(message.result) : reject(new Error(message.message))
    )));
    worker.once("error", error => settle(() => reject(error)));
    worker.once("exit", code => settle(() => reject(new Error(`Edit worker exited early with code ${code}.`))));
  });
}

/** Import sources become absolute; every other path becomes repository-relative. */
export function normalizeGitArcEditOperations(repository: WorkbenchGitRepository, baseDirectory: string, operations: readonly GitArcEditOperation[]) {
  const relative = (value: string) => {
    const absolute = path.resolve(baseDirectory, value);
    return comparablePath(absolute) === comparablePath(repository.root) ? "." : repository.normalizePaths([absolute])[0]!;
  };
  return operations.map((operation): GitArcEditOperation => {
    if (operation.kind === "import") return { ...operation, from: path.resolve(baseDirectory, operation.from), roots: operation.roots.map(relative) };
    if (operation.kind === "replace") return { ...operation, roots: operation.roots.map(relative) };
    return {
      ...operation,
      ...(operation.from !== undefined ? { from: relative(operation.from) } : {}),
      ...(operation.to !== undefined ? { to: relative(operation.to) } : {}),
      ...(operation.roots ? { roots: operation.roots.map(relative) } : {}),
      references: operation.references.map(spec => ({
        ...spec,
        aliases: Object.fromEntries(Object.entries(spec.aliases).map(([prefix, target]) => [prefix, relative(target)])),
        roots: spec.roots.map(relative),
      })),
    };
  });
}

/** New-side line numbers each hunk adds or removes at, ascending and unique. */
export function readGitArcEditPatchLines(patch: string) {
  const lines = new Set<number>();
  let next = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    const header = HUNK_HEADER.exec(line);
    if (header) {
      next = Number(header[1]);
      inHunk = true;
    } else if (!inHunk || line.startsWith("\\")) {
      continue;
    } else if (line.startsWith("+")) {
      lines.add(next);
      next += 1;
    } else if (line.startsWith("-")) {
      lines.add(Math.max(next, 1));
    } else {
      next += 1;
    }
  }
  return [...lines].sort((left, right) => left - right);
}

/** The patch header with only the hunks whose new-side range covers `line`; the whole patch when none does. */
export function selectGitArcEditHunks(patch: string, line: number) {
  const lines = patch.split("\n");
  const firstHunk = lines.findIndex(entry => HUNK_HEADER.test(entry));
  if (firstHunk < 0) return patch;
  const hunks: string[][] = [];
  for (const entry of lines.slice(firstHunk)) {
    if (HUNK_HEADER.test(entry)) hunks.push([entry]);
    else hunks.at(-1)!.push(entry);
  }
  const selected = hunks.filter(([header]) => {
    const match = HUNK_HEADER.exec(header!)!;
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    return line >= start && line <= Math.max(start, start + count - 1);
  });
  return selected.length ? [...lines.slice(0, firstHunk), ...selected.flat()].join("\n") : patch;
}

/** Snapshot text when the bytes are small, non-binary UTF-8; otherwise null. */
function decodeText(bytes: Buffer) {
  if (bytes.length > MAX_TEXT_BYTES || bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return null;
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? text : null;
}

function readScopes(operations: readonly GitArcEditTextOperation[]) {
  const moveScopes = operations.flatMap(operation => operation.kind !== "move" ? []
    : operation.from !== undefined ? [operation.from] : operation.roots!);
  const readers = operations.flatMap(operation => (operation.kind === "replace" ? [operation] : operation.references)
    .map(({ globs, roots }) => createGitArcEditScopeFilter(roots, globs)));
  const ignoredScopes = operations.flatMap(operation => operation.kind === "replace"
    ? operation.includeIgnored ? operation.roots : []
    : [
      ...operation.from !== undefined ? [operation.from] : operation.includeIgnored ? operation.roots! : [],
      ...operation.references.flatMap(spec => spec.includeIgnored ? spec.roots : []),
    ]);
  return {
    ignoredScopes: [...new Set(ignoredScopes)],
    isMoveCandidate: (filePath: string) => underGitArcEditRoots(filePath, moveScopes),
    isTextCandidate: (filePath: string) => readers.some(inScope => inScope(filePath)),
  };
}

export default class GitArcEditPlanner {
  constructor(private readonly run: GitArcEditRunner = runGitArcEditWorker) {}

  /** Imports merge onto real worktree files first; moves and replacements then run over the merged text. */
  async plan(repository: WorkbenchGitRepository, operations: GitArcEditOperation[], signal?: AbortSignal): Promise<GitArcEditPlan> {
    const imports = operations.filter((operation): operation is GitArcEditImportOperation => operation.kind === "import");
    const edits = operations.filter((operation): operation is GitArcEditTextOperation => operation.kind !== "import");
    const scopes = readScopes(edits);
    const [visible, ignored] = await Promise.all([
      repository.listWorktreePaths(["."], process.env, signal),
      scopes.ignoredScopes.length ? repository.listIgnoredWorktreePaths(scopes.ignoredScopes, { signal }) : Promise.resolve([]),
    ]);
    const ignoredSet = new Set(ignored);
    let skippedFileCount = 0;
    const snapshot = new Map<string, SnapshotFile>();
    await Promise.all([...new Set([...visible, ...ignored])].map(async (filePath) => {
      const absolute = repository.resolvePath(filePath);
      let stat;
      try {
        stat = await fs.lstat(absolute);
      } catch (error) {
        // Tracked files deleted from the worktree are listed but no longer exist.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      const file: SnapshotFile = {
        bytes: null,
        ignored: ignoredSet.has(filePath),
        mode: process.platform !== "win32" && stat.mode & 0o111 ? "100755" : "100644",
        symlink: stat.isSymbolicLink(),
        text: null,
      };
      snapshot.set(filePath, file);
      const moveCandidate = scopes.isMoveCandidate(filePath);
      const textCandidate = scopes.isTextCandidate(filePath) || moveCandidate;
      if (file.symlink || !stat.isFile() || !textCandidate) return;
      if (stat.size > MAX_TEXT_BYTES && !moveCandidate) {
        skippedFileCount += 1;
        return;
      }
      file.bytes = await fs.readFile(absolute);
      file.text = decodeText(file.bytes);
      if (file.text === null) skippedFileCount += 1;
    }));
    signal?.throwIfAborted();

    const listedPaths = new Set(snapshot.keys());
    /** The file a path holds in the worktree now; imports read files the snapshot only listed, or never listed. */
    const realAt = async (filePath: string): Promise<GitTreeFile | null> => {
      const listed = snapshot.get(filePath);
      if (listed?.symlink) throw new Error(`Edit sessions cannot change symbolic links: ${filePath}`);
      if (listed?.bytes) return { bytes: listed.bytes, mode: listed.mode };
      const file = await readGitArcEditFile(repository.resolvePath(filePath));
      if (file === "other") throw new Error(`Edit sessions cannot replace a folder or link with a file: ${filePath}`);
      if (!file) return null;
      snapshot.set(filePath, { ...listed ?? { ignored: false, symlink: false, text: null }, bytes: file.bytes, mode: file.mode });
      return file;
    };
    const imported = new Map<string, GitTreeFile | null>();
    const conflicted = new Set<string>();
    for (const operation of imports) {
      const merged = await importGitArcEditCheckout(repository, operation, async filePath => (
        imported.has(filePath) ? imported.get(filePath)! : await realAt(filePath)
      ), signal);
      for (const [filePath, file] of merged.files) imported.set(filePath, file);
      for (const filePath of merged.conflictedPaths) conflicted.add(filePath);
    }
    const unlistedImports = [...imported.keys()].filter(filePath => !listedPaths.has(filePath));
    const ignoredImports = new Set(unlistedImports.length ? await repository.listIgnoredPaths(unlistedImports) : []);
    for (const filePath of ignoredImports) {
      const file = snapshot.get(filePath);
      if (file) file.ignored = true;
    }

    const result = await this.run({
      caseInsensitive: process.platform === "win32" || process.platform === "darwin",
      files: [...new Set([...snapshot.keys(), ...imported.keys()])].flatMap((filePath) => {
        const file = snapshot.get(filePath);
        if (!imported.has(filePath)) return [{ ignored: file!.ignored, path: filePath, text: file!.text }];
        const merged = imported.get(filePath);
        return merged ? [{ ignored: file?.ignored ?? ignoredImports.has(filePath), path: filePath, text: decodeText(merged.bytes) }] : [];
      }),
      operations: edits,
    }, signal);

    const originOf = new Map(result.changes.map(change => [change.path, change.origin]));
    const origins = new Set(result.changes.map(change => change.origin));
    const byPath = (left: string, right: string) => left.localeCompare(right);
    const touchedPaths = [...new Set([...origins, ...originOf.keys(), ...imported.keys()])].sort(byPath);
    const fileAt = (origin: string): GitTreeFile | null => {
      const file = snapshot.get(origin);
      if (!file) return null;
      if (file.symlink) throw new Error(`Edit sessions cannot move symbolic links: ${origin}`);
      if (!file.bytes) throw new Error(`Edit session lost the contents of ${origin}.`);
      return { bytes: file.bytes, mode: file.mode };
    };
    /** What the worker started from: the import's merge where one ran, else the worktree file. */
    const startAt = (origin: string) => imported.has(origin) ? imported.get(origin)! : fileAt(origin);
    const newPaths = [...originOf.keys()].filter(filePath => !snapshot.has(filePath) && !imported.has(filePath));
    const ignoredDestinations = new Set([...ignoredImports, ...newPaths.length ? await repository.listIgnoredPaths(newPaths) : []]);
    const ignoredPaths = touchedPaths.filter(filePath => snapshot.get(filePath)?.ignored || ignoredDestinations.has(filePath));
    const ignoredTouched = new Set(ignoredPaths);

    const baseFiles = new Map<string, GitTreeFile | null>();
    const movedFiles = new Map<string, GitTreeFile | null>();
    const writes = new Map<string, GitTreeFile | null>();
    const changesByPath = new Map(result.changes.map(change => [change.path, change]));
    for (const filePath of touchedPaths) {
      baseFiles.set(filePath, origins.has(filePath) || imported.has(filePath) ? fileAt(filePath) : null);
      const change = changesByPath.get(filePath);
      if (change) {
        const source = startAt(change.origin);
        if (!source) throw new Error(`Edit session lost the contents of ${change.origin}.`);
        movedFiles.set(filePath, fileAt(change.origin));
        writes.set(filePath, change.text === undefined ? source : { bytes: Buffer.from(change.text, "utf8"), mode: source.mode });
      } else if (imported.has(filePath) && !origins.has(filePath)) {
        movedFiles.set(filePath, fileAt(filePath));
        writes.set(filePath, imported.get(filePath)!);
      } else {
        movedFiles.set(filePath, null);
        writes.set(filePath, null);
      }
    }
    const head = await repository.headOrNull();
    const [base, moved, target] = await Promise.all([
      repository.writeTreeWithFiles(head, baseFiles),
      repository.writeTreeWithFiles(head, movedFiles),
      repository.writeTreeWithFiles(head, writes),
    ]);
    const finalPaths = [...new Set([...originOf.keys(), ...[...imported.keys()].filter(filePath => !origins.has(filePath))])].sort(byPath);
    const patches = new Map((finalPaths.length ? await repository.buildFileChanges(moved, target, finalPaths, signal) : [])
      .map(change => [change.path, change]));
    const files = finalPaths.map((filePath): GitArcEditFile => {
      const origin = originOf.get(filePath) ?? filePath;
      const patch = patches.get(filePath);
      const shown = writes.get(filePath) ?? movedFiles.get(filePath) ?? null;
      return {
        additions: patch?.additions ?? 0,
        binary: shown !== null && decodeText(shown.bytes) === null,
        deletions: patch?.deletions ?? 0,
        ignored: ignoredTouched.has(filePath) || ignoredTouched.has(origin),
        lines: patch ? readGitArcEditPatchLines(patch.diff) : [],
        ...(origin !== filePath ? { movedFrom: origin } : {}),
        path: filePath,
      };
    });
    return {
      base,
      conflictedPaths: finalPaths.filter(filePath => conflicted.has(originOf.get(filePath) ?? filePath)),
      expected: baseFiles,
      files,
      ignoredPaths,
      moved,
      skippedFileCount,
      target,
      touchedPaths,
      visiblePaths: touchedPaths.filter(filePath => !ignoredTouched.has(filePath)),
      warnings: result.warnings,
      writes,
    };
  }
}
