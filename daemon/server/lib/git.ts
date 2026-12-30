/*
 * Exports:
 * - getGitChanges: summarise tracked and untracked project changes for the explorer without writing the index, re-diffing
 *   only files that changed since the last read.
 * - getHeadFileContent: read a tracked file from HEAD when available.
 * - listGitVisibleFiles: list tracked and non-ignored untracked paths, optionally narrowed by Git pathspecs.
 * - listGitTrackedFiles: list every path Git tracks in its index under a folder; empty outside a repository.
 * - isGitTrackedFile: report whether Git tracks a project-relative path in its index.
 * - resolveGitDirectory: resolve ordinary and file-backed Git metadata directories.
 * - isLinkedGitWorktree: distinguish shared worktree metadata from independent Git directories.
 * - readRegisteredGitWorktrees: list concrete worktrees registered by one repository, from Git's metadata files.
 * - readGitProjectMetadata: read origin, portable `workbench.identity` and worktree classification without network access or a subprocess.
 * - readPopulatedGitSubmodules: populated submodules below a checkout, recursing through commits-mode ones.
 * - readNestedGitWorktrees: linked worktrees a checkout or its commits-mode submodules register, those checkouts excluded.
 * - isNestedGitRootOf: whether a path is one of those worktrees or populated submodules, strictly inside the checkout.
 * - initGitRepository: create an empty Git repository in an existing folder.
 * - syncGitInfoExclude: replace one owner's block of exact root-anchored paths in the repository's `info/exclude`, keeping other lines.
 */
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { ChangeSummary } from "workbench-shared/types";
import { comparablePath, isPathInside } from "./comparable-path";
import { readGitConfigValue, readGitSubmodules, type GitSubmodule } from "./git-config-text";
import createKeyedExclusive from "./keyed-exclusive";
import { gitProcesses } from "./workbench/git/GitProcessHost";

const ignoredNames = new Set([".git", ".codex", ".vscode", ".workbench", "node_modules", ".next"]);
const notGitRepositoryMessage = "fatal: not a git repository";

function normalizeDiffPath(rawPath: string) {
  let normalized = rawPath.trim();

  const braceRename = normalized.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
  if (braceRename) {
    normalized = `${braceRename[1]}${braceRename[3]}${braceRename[4]}`;
  } else if (normalized.includes(" => ")) {
    normalized = normalized.split(" => ").at(-1)!;
  }

  return normalized.replace(/\\/g, "/");
}

function mergeChange(
  map: Map<string, ChangeSummary>,
  filePath: string,
  additions: number,
  deletions: number,
) {
  const existing = map.get(filePath) ?? { additions: 0, deletions: 0 };
  existing.additions += additions;
  existing.deletions += deletions;
  map.set(filePath, existing);
}

/** Explorer polls recount every untracked file, so one large artefact would be re-read in full on each poll. */
const MAX_COUNTED_UNTRACKED_BYTES = 8 * 1024 * 1024;
/** Git's binary heuristic: a NUL byte within the first 8000 bytes. */
const BINARY_SNIFF_BYTES = 8_000;
const LINE_FEED = 0x0a;

/** Untracked files counted at once; each count opens a file, so a worktree of thousands never floods the file pool. */
const UNTRACKED_COUNT_CONCURRENCY = 16;
/** Counts by absolute path, kept while size and mtime match, so polls of an unchanged worktree only stat each file. */
const untrackedCounts = new Map<string, { size: number; mtimeMs: number; lines: number }>();
const UNTRACKED_COUNT_LIMIT = 50_000;
/** Tracked counts by absolute path, kept while HEAD and the file's size and mtime match; null means Git listed no counts. */
const trackedCounts = new Map<string, { key: string; counts: ChangeSummary | null }>();
const TRACKED_COUNT_LIMIT = 50_000;
/** An edit this recent can share its mtime with a later one, so its counts are never cached (Git's racy-entry rule). */
const RACY_EDIT_MS = 2_000;
/** Past this many files to re-diff, one whole-worktree diff beats pathspec batches. */
const MAX_PATHSPEC_DIFF_FILES = 500;
/** Keeps each diff's argument list well under Windows' command-line limit. */
const PATHSPEC_ARGUMENT_BUDGET = 24_000;

/** Positional, so the earlier head read leaves nothing to rewind. */
async function readWhole(handle: FileHandle, size: number) {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return bytes.subarray(0, offset);
}

function countLines(bytes: Buffer) {
  let lines = 0;
  for (let index = bytes.indexOf(LINE_FEED); index !== -1; index = bytes.indexOf(LINE_FEED, index + 1)) lines += 1;
  return bytes.at(-1) === LINE_FEED ? lines : lines + 1;
}

/** Lines Git's numstat would report for a new file; oversized and binary files count none, like binary numstat rows. */
async function countUntrackedAdditions(filePath: string) {
  const handle = await fs.open(filePath, "r");
  try {
    const { size, mtimeMs } = await handle.stat();
    const known = untrackedCounts.get(filePath);
    if (known && known.size === size && known.mtimeMs === mtimeMs) return known.lines;
    let lines = 0;
    if (size && size <= MAX_COUNTED_UNTRACKED_BYTES) {
      // Binaries are recognised from their head alone, so images and archives are never read in full.
      const head = Buffer.alloc(Math.min(size, BINARY_SNIFF_BYTES));
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      if (!head.subarray(0, bytesRead).includes(0)) lines = countLines(size <= head.length ? head.subarray(0, bytesRead) : await readWhole(handle, size));
    }
    untrackedCounts.delete(filePath);
    untrackedCounts.set(filePath, { size, mtimeMs, lines });
    if (untrackedCounts.size > UNTRACKED_COUNT_LIMIT) untrackedCounts.delete(untrackedCounts.keys().next().value!);
    return lines;
  } finally {
    await handle.close();
  }
}

async function runGit(rootDir: string, args: string[], signal?: AbortSignal) {
  const { stdout, stderr } = await gitProcesses.run({
    args,
    cwd: rootDir,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: 4 * 1024 * 1024,
    ...(signal ? { signal } : {}),
  });
  return { stdout: stdout.toString("utf8"), stderr };
}

export async function initGitRepository(rootDir: string) {
  await runGit(rootDir, ["init"]);
}

function exactExcludePattern(relativePath: string) {
  if (/[\r\n]/u.test(relativePath)) throw new Error(`Git exclude paths cannot contain line breaks: ${JSON.stringify(relativePath)}`);
  const escaped = relativePath.replace(/\\/gu, "/").replace(/^\/+/u, "").replace(/[\\*?[\]!#]/gu, "\\$&");
  return `/${escaped.replace(/ +$/u, spaces => "\\ ".repeat(spaces.length))}`;
}

/** Each sync rewrites the whole file, so concurrent owners of one file would otherwise drop each other's blocks. */
const infoExcludeWrites = createKeyedExclusive();

/** Repositories without their own Git directory are left alone; the file is rewritten only when its content changes. */
export async function syncGitInfoExclude(rootDir: string, owner: string, relativePaths: readonly string[]) {
  const gitDirectory = await resolveGitDirectory(rootDir);
  if (!gitDirectory) return;
  const excludePath = path.resolve(await commonGitDirectory(gitDirectory), "info", "exclude");
  const key = process.platform === "win32" ? excludePath.toLowerCase() : excludePath;
  await infoExcludeWrites(key, async () => await replaceInfoExcludeBlock(excludePath, owner, relativePaths));
}

async function replaceInfoExcludeBlock(excludePath: string, owner: string, relativePaths: readonly string[]) {
  const current = await readOptionalFile(excludePath) ?? "";
  const begin = `# >>> ${owner} (managed by Workbench)`;
  const end = `# <<< ${owner}`;
  const kept: string[] = [];
  const lines = current.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index] !== begin) {
      kept.push(lines[index]!);
      continue;
    }
    const close = lines.indexOf(end, index + 1);
    // An unterminated marker drops only itself, so no user line is ever discarded.
    if (close !== -1) index = close;
  }
  while (kept.length && !kept.at(-1)!.trim()) kept.pop();
  const block = relativePaths.length
    ? [begin, ...[...new Set(relativePaths.map(exactExcludePattern))].sort(), end]
    : [];
  const next = [...kept, ...kept.length && block.length ? [""] : [], ...block].join("\n");
  const content = next ? `${next}\n` : "";
  if (content === current) return;
  await fs.mkdir(path.dirname(excludePath), { recursive: true });
  await fs.writeFile(excludePath, content, "utf8");
}

export async function resolveGitDirectory(rootDir: string): Promise<string | null> {
  const markerPath = path.join(rootDir, ".git");
  let marker;
  try {
    marker = await fs.lstat(markerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let gitDirectory: string;
  if (marker.isDirectory()) gitDirectory = markerPath;
  else {
    if (!marker.isFile()) return null;
    const contents = await fs.readFile(markerPath, "utf8");
    const match = /^gitdir:\s*(.+)\s*$/imu.exec(contents);
    if (!match) throw new Error("Git directory marker is invalid.");
    gitDirectory = path.resolve(rootDir, match[1].trim());
  }
  try {
    // Git init creates HEAD before the first commit; the referenced branch need not exist.
    return (await fs.stat(path.join(gitDirectory, "HEAD"))).isFile() ? gitDirectory : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function hasSharedGitDirectory(gitDirectory: string) {
  let commonDirectory: string;
  try {
    commonDirectory = (await fs.readFile(path.join(gitDirectory, "commondir"), "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!commonDirectory) throw new Error("Git common directory marker is empty.");
  const [own, common] = await Promise.all([
    fs.realpath(gitDirectory),
    fs.realpath(path.resolve(gitDirectory, commonDirectory)),
  ]);
  return process.platform === "win32" ? own.toLowerCase() !== common.toLowerCase() : own !== common;
}

async function commonGitDirectory(gitDirectory: string) {
  let relative: string;
  try {
    relative = (await fs.readFile(path.join(gitDirectory, "commondir"), "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return await fs.realpath(gitDirectory);
    throw error;
  }
  if (!relative) throw new Error("Git common directory marker is empty.");
  return await fs.realpath(path.resolve(gitDirectory, relative));
}

async function readOptionalFile(filePath: string) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * Reads registered worktrees from Git's own metadata files, the same set `git worktree list` prints, without a
 * subprocess. Layouts it cannot read directly (bare or separated main Git directories) fall back to Git itself.
 */
export async function readRegisteredGitWorktrees(rootDir: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  const gitDirectory = await resolveGitDirectory(rootDir);
  const shared = gitDirectory ? await commonGitDirectory(gitDirectory) : null;
  const config = shared ? await readOptionalFile(path.join(shared, "config")) : null;
  // Absorbed submodules keep their main worktree in `core.worktree`, relative to their Git directory.
  const configuredMain = config === null ? null : readGitConfigValue(config, "core", null, "worktree");
  const main = !shared || config === null || readGitConfigValue(config, "core", null, "bare") === "true" ? null
    : configuredMain !== null ? path.resolve(shared, configuredMain)
      : path.basename(shared).toLowerCase() === ".git" ? path.dirname(shared) : null;
  if (!shared || !main) {
    const { stdout } = await runGit(rootDir, ["worktree", "list", "--porcelain", "-z"], signal);
    return stdout.split("\0")
      .filter(item => item.startsWith("worktree "))
      .map(item => path.resolve(item.slice("worktree ".length)));
  }
  const worktrees = [main];
  let names: string[];
  try {
    names = await fs.readdir(path.join(shared, "worktrees"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return worktrees;
    throw error;
  }
  for (const name of names.sort()) {
    const marker = (await readOptionalFile(path.join(shared, "worktrees", name, "gitdir")))?.trim();
    if (marker) worktrees.push(path.dirname(path.resolve(shared, "worktrees", name, marker)));
  }
  return worktrees;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * Populated submodules below a checkout (those with a Git directory), each with the checkout whose `.gitmodules`
 * registers it. Recurses into commits-mode submodules; a patch-mode submodule's own submodules are upstream's business.
 */
export async function readPopulatedGitSubmodules(checkout: string) {
  const found: Array<{ absolute: string; registeredBy: string; submodule: GitSubmodule }> = [];
  const pending = [path.resolve(checkout)];
  for (let registeredBy = pending.shift(); registeredBy !== undefined; registeredBy = pending.shift()) {
    for (const submodule of await readGitSubmodules(registeredBy)) {
      const absolute = path.resolve(registeredBy, submodule.path);
      if (!await resolveGitDirectory(absolute)) continue;
      found.push({ absolute, registeredBy, submodule });
      if (!submodule.patch) pending.push(absolute);
    }
  }
  return found;
}

/**
 * Worktrees a checkout registers, plus those its populated commits-mode submodules register, without those checkouts
 * themselves; patch-mode submodules' worktrees are upstream's business.
 */
export async function readNestedGitWorktrees(checkout: string) {
  const root = path.resolve(checkout);
  const submodules = (await readPopulatedGitSubmodules(root)).filter(({ submodule }) => !submodule.patch).map(({ absolute }) => absolute);
  const checkouts = new Set([root, ...submodules].map(checkout => comparablePath(checkout)));
  const registered = await resolveGitDirectory(root) ? await readRegisteredGitWorktrees(root) : [];
  for (const submodule of submodules) registered.push(...await readRegisteredGitWorktrees(submodule));
  return registered.filter(candidate => !checkouts.has(comparablePath(candidate)));
}

/** Whether `candidate` is a populated submodule or linked worktree strictly inside `checkout` and registered by it or one of its commits-mode submodules. */
export async function isNestedGitRootOf(checkout: string, candidate: string) {
  const nested = comparablePath(candidate);
  if (nested === comparablePath(checkout) || !isPathInside(candidate, checkout)) return false;
  if ((await readPopulatedGitSubmodules(checkout)).some(({ absolute }) => comparablePath(absolute) === nested)) return true;
  return (await readNestedGitWorktrees(checkout)).some(registered => comparablePath(registered) === nested);
}

export async function isLinkedGitWorktree(rootDir: string) {
  const gitDirectory = await resolveGitDirectory(rootDir);
  return gitDirectory !== null && await hasSharedGitDirectory(gitDirectory);
}

export async function readGitProjectMetadata(rootDir: string, signal?: AbortSignal): Promise<{
  origin: string | null;
  /** `workbench.identity`: a portable project identity every Workbench copy of the repository shares. */
  identity: string | null;
  linkedWorktree: boolean;
  commonGitDirectory: string;
} | null> {
  signal?.throwIfAborted();
  const gitDirectory = await resolveGitDirectory(rootDir);
  if (gitDirectory === null) return null;
  const sharedDirectory = await commonGitDirectory(gitDirectory);
  const linkedWorktree = await hasSharedGitDirectory(gitDirectory);
  const config = await readOptionalFile(path.join(sharedDirectory, "config"));
  signal?.throwIfAborted();
  const identityValue = config === null ? null : readGitConfigValue(config, "workbench", null, "identity")?.trim().toLowerCase() ?? null;
  if (identityValue !== null && !UUID.test(identityValue)) throw new Error("Git workbench.identity is not a UUID.");
  const identity = identityValue;
  let origin = config === null ? null : readGitConfigValue(config, "remote", "origin", "url")?.trim() ?? null;
  if (origin === null) return { origin: null, identity, linkedWorktree, commonGitDirectory: sharedDirectory };
  if (!origin) throw new Error("Git origin is empty.");
  if (!origin.includes("://") && origin.includes("::")) {
    throw new Error("Git origin uses an unsupported remote helper.");
  }
  const localOrigin = path.isAbsolute(origin) || (!origin.includes("://") && !/^[^/:\s]+:[^:]/u.test(origin));
  if (localOrigin) {
    let location = path.resolve(rootDir, origin);
    try {
      location = await fs.realpath(location);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    origin = pathToFileURL(location).href;
  }
  return { origin, identity, linkedWorktree, commonGitDirectory: sharedDirectory };
}

async function hasHeadCommit(rootDir: string) {
  try {
    await runGit(rootDir, ["rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

function isVisibleGitPath(filePath: string) {
  return filePath && !filePath.split("/").some((segment) => ignoredNames.has(segment));
}

async function readHeadCommit(rootDir: string) {
  try {
    return (await runGit(rootDir, ["rev-parse", "--verify", "-q", "HEAD"])).stdout.trim() || null;
  } catch {
    return null;
  }
}

/** What a tracked file's counts depend on; null when it cannot be told, so the counts are never cached. */
async function trackedSignature(absolutePath: string, head: string | null) {
  try {
    const { size, mtimeMs } = await fs.lstat(absolutePath);
    return { key: `${head}:${size}:${mtimeMs}`, mtimeMs };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    return code === "ENOENT" || code === "ENOTDIR" ? { key: `${head}:missing`, mtimeMs: 0 } : null;
  }
}

/**
 * Porcelain `git diff` refreshes stat info by taking the real index lock whenever it meets stat-dirty files, and
 * GIT_OPTIONAL_LOCKS does not stop it. So counts come from a non-refreshing diff, which also lists stat-only files.
 * Renames stay off to match the `status` that lists changed paths.
 */
async function diffCounts(rootDir: string, head: string | null, paths: readonly string[]) {
  // Unquoted paths so non-ASCII names match the NUL-separated status set.
  const args = ["-c", "diff.autoRefreshIndex=false", "-c", "core.quotePath=false", "diff", "--numstat", "--no-renames", ...head ? [head] : [], "--"];
  const batches: string[][] = [];
  if (paths.length > MAX_PATHSPEC_DIFF_FILES) batches.push([]);
  else {
    let current: string[] = [];
    let size = 0;
    for (const pathspec of paths.map(filePath => `:(literal)${filePath}`)) {
      if (current.length && size + pathspec.length + 1 > PATHSPEC_ARGUMENT_BUDGET) {
        batches.push(current);
        current = [];
        size = 0;
      }
      current.push(pathspec);
      size += pathspec.length + 1;
    }
    if (current.length) batches.push(current);
  }
  const counts = new Map<string, ChangeSummary>();
  for (const output of await Promise.all(batches.map(async batch => (await runGit(rootDir, [...args, ...batch])).stdout))) {
    for (const line of output.split(/\r?\n/)) {
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      counts.set(normalizeDiffPath(parts.slice(2).join("\t")), {
        additions: Number.parseInt(parts[0]!, 10) || 0, deletions: Number.parseInt(parts[1]!, 10) || 0,
      });
    }
  }
  return counts;
}

/**
 * Lock-free `status` supplies the real changed and untracked sets each poll; tracked counts are re-diffed only for
 * files whose HEAD, size or mtime moved since the last poll, so a large dirty worktree is not re-diffed every time.
 */
export async function getGitChanges(rootDir: string): Promise<Record<string, ChangeSummary>> {
  const changes = new Map<string, ChangeSummary>();
  const changedPaths: string[] = [];
  const untrackedPaths: string[] = [];
  let head: string | null;
  try {
    const [status, headCommit] = await Promise.all([
      runGit(rootDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=dirty"]),
      readHeadCommit(rootDir),
    ]);
    head = headCommit;
    for (const entry of status.stdout.split("\0")) {
      if (entry.length < 4) continue;
      const filePath = entry.slice(3);
      if (entry.startsWith("?? ")) untrackedPaths.push(filePath);
      else changedPaths.push(filePath);
    }
  } catch {
    return {};
  }

  const visibleTracked = changedPaths.filter(isVisibleGitPath).sort((left, right) => left.localeCompare(right));
  const readAt = Date.now();
  const signatures = await Promise.all(visibleTracked.map(async filePath => await trackedSignature(path.resolve(rootDir, filePath), head)));
  const misses = visibleTracked.filter((filePath, index) => {
    const signature = signatures[index];
    return !signature || trackedCounts.get(path.resolve(rootDir, filePath))?.key !== signature.key;
  });
  let fresh: Map<string, ChangeSummary>;
  try {
    fresh = misses.length ? await diffCounts(rootDir, head, misses) : new Map();
  } catch {
    return {};
  }
  visibleTracked.forEach((filePath, index) => {
    const absolutePath = path.resolve(rootDir, filePath);
    const signature = signatures[index];
    const cached = trackedCounts.get(absolutePath);
    const counts = signature && cached?.key === signature.key ? cached.counts : fresh.get(filePath) ?? null;
    if (signature && cached?.key !== signature.key && signature.mtimeMs < readAt - RACY_EDIT_MS) {
      trackedCounts.delete(absolutePath);
      trackedCounts.set(absolutePath, { key: signature.key, counts });
      if (trackedCounts.size > TRACKED_COUNT_LIMIT) trackedCounts.delete(trackedCounts.keys().next().value!);
    }
    if (counts) mergeChange(changes, filePath, counts.additions, counts.deletions);
  });

  const visibleUntracked = untrackedPaths.filter(isVisibleGitPath);
  const counts = new Array<number>(visibleUntracked.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(UNTRACKED_COUNT_CONCURRENCY, visibleUntracked.length) }, async () => {
    while (next < visibleUntracked.length) {
      const index = next++;
      counts[index] = await countUntrackedAdditions(path.resolve(rootDir, visibleUntracked[index])).catch(() => 1);
    }
  }));
  // Merged in status order, so the summary's key order does not depend on which count finished first.
  visibleUntracked.forEach((filePath, index) => mergeChange(changes, filePath, counts[index], 0));

  return Object.fromEntries(changes);
}

/** A file's HEAD bytes, or null without a HEAD version or past `maxBytes`. */
export async function getHeadFileBytes(rootDir: string, filePath: string, maxBytes: number): Promise<Buffer | null> {
  if (!(await hasHeadCommit(rootDir))) return null;
  try {
    const { stdout } = await gitProcesses.run({
      args: ["show", `HEAD:${filePath.replace(/\\/g, "/")}`],
      cwd: rootDir,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      maxBuffer: maxBytes,
    });
    return stdout;
  } catch {
    return null;
  }
}

export async function getHeadFileContent(rootDir: string, filePath: string): Promise<string | null> {
  if (!(await hasHeadCommit(rootDir))) {
    return null;
  }

  try {
    const { stdout } = await runGit(rootDir, ["show", `HEAD:${filePath.replace(/\\/g, "/")}`]);
    return stdout;
  } catch {
    return null;
  }
}

export async function listGitVisibleFiles(rootDir: string, pathspecs: readonly string[] = [], signal?: AbortSignal) {
  let stdout: string;
  try {
    ({ stdout } = await runGit(rootDir, [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ...pathspecs,
    ], signal));
  } catch (error) {
    if (error instanceof Error && error.message.includes(notGitRepositoryMessage)) {
      return [];
    }
    throw error;
  }

  return Array.from(new Set(
    stdout
      .split("\0")
      .map((filePath) => filePath.replace(/\\/gu, "/"))
      .filter(Boolean),
  ));
}

/** Index paths relative to `rootDir`. Like `isGitTrackedFile`, any Git failure counts as tracking nothing. */
export async function listGitTrackedFiles(rootDir: string): Promise<Set<string>> {
  try {
    const { stdout } = await runGit(rootDir, ["ls-files", "-z", "--cached"]);
    return new Set(stdout.split("\0").filter(Boolean).map((filePath) => filePath.replace(/\\/gu, "/")));
  } catch {
    return new Set();
  }
}

export async function isGitTrackedFile(rootDir: string, filePath: string) {
  try {
    await runGit(rootDir, ["ls-files", "--error-unmatch", "--", filePath.replace(/\\/g, "/")]);
    return true;
  } catch {
    return false;
  }
}
