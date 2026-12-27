/*
 * Exports:
 * - default WorkbenchGitRepository: own Git processes, object decoding, paths, snapshots and atomic publication for one repository.
 * - GitCommitPathChange/GitHeadMovement/GitRefUpdate/GitResolvedBlob/GitResolvedCommit/GitResolvedCommitRef/GitTreeFile/GitWorktreeMergeResult/GitWorktreeSnapshot: typed history, object, file, merge, snapshot and publication facts.
 * - GitCommitIdentity/GitCommitBatch/GitBlobBatch: parsed metadata and per-object batch results.
 * - GIT_STATE_GENERATION_REF: per-worktree mutation generation ref.
 * - GIT_SYMLINK_MODE: a tree entry's mode for a symlink.
 * Notable members: normalizeCommitActor lets Git canonicalise actor dates; listFirstParentRange expands `base..tip`;
 * firstParentRange walks only from HEAD back to the amend target; object and ref reads (currentHead, readCommitMessage,
 * symbolicHead, readBlobAtRef's torn-or-absent check) run in-process through the operation's object store, and only
 * resolveRevision hands user-typed revisions to Git's parser;
 * object writes, tree-to-tree path changes, writeTreeWithPathSources and writeTreeWithEntries run in-process (GitObjectWriter/GitTreeObjects);
 * openTreeMerges answers a chain of merges through one `merge-tree --stdin` process (GitMergeTreeSession);
 * readCheckoutBytes reads selected tree entries through Git's checkout filters in one process (filtered-blob-batch),
 * and checkoutInto writes them into a directory through a temporary index, both under the tree's own attributes;
 * listWorktreeChangedPaths reuses the real index's stat cache so clean files are not re-hashed, and re-hashes stat-dirty
 * ones so content-identical stat dirt (worktree-content-changes) never counts;
 * readCommitRef finds a commit's ref through GitCommitRefLocator, which every ref writer here keeps current;
 * allAncestors checks containment in one walk; classifyHeadMovement's ancestry check and listTreePaths' listing of a
 * full object id are remembered across operations, and commit parses are shared per cached object; worktree snapshots,
 * scoped ones too (reset to the base outside their scopes),
 * seed temporary indexes from the previous snapshot's index (worktree-snapshot-index, reconciled to the base) or else
 * the real index, so only changed files, untracked ones
 * included, are re-hashed, retry staging while another writer rewrites a file mid-read (worktree-indexing-retry),
 * and scoped worktree reads pass literal pathspecs; listRefsContaining finds refs holding a commit in one walk;
 * buildFileChanges/buildChangeTotals/buildFileChangeSummaries list changed files in-process, then diff them in pathspec batches
 * that fit the command line, with at most four Git processes in flight (totals for every change take one unscoped diff). listIgnoredWorktreePaths walks wholly-ignored
 * folders itself so oversized ignored scopes fail fast. Git children never take optional index locks;
 * real-index writers (resetMixedPaths, writeIndexTree, restorePaths, restoreWorktree, refreshStaleIndexStat, checkoutTreeTransition)
 * and WorkbenchThreadGit's commit run through writeRealIndex, which clears provably orphaned locks and waits out live ones (GitIndexLock); checkoutTreeTransition moves index and worktree between two commits' trees like a checkout,
 * after refreshStaleIndexStat re-records stale stat for listStatOnlyDirtyPaths (content-identical, e.g. line-ending-only rewrites).
 * Machine worktrees run Git against their internal Git dir; their whole-worktree reads cover tracked files only,
 * oversized scope sets batch pathspecs instead of walking the machine, and scopes inside nested repositories are walked
 * and staged by Workbench (machine-git-boundaries) because Git stops at their `.git`. Machine links and junctions are
 * listed as leaf entries but never walked by Git, diffed or staged (WorktreeLinks), since Git for Windows treats
 * junctions as directories. Publication installs mirrored source threads' grown claims on their peers first (git-arc-mirror-gate);
 * replaceWorktreePaths makes scoped worktree paths match a tree exactly.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import { logProcess } from "workbench-shared/process/process-log";
import { yieldEventLoopSlice } from "../../event-loop-slice";
import operationUsage from "../../operation-usage";
import WorkbenchTemporaryDirectory from "../WorkbenchTemporaryDirectory";
import GitCommitRefLocator from "./GitCommitRefLocator";
import GitIndexLock from "./GitIndexLock";
import { isFullGitObjectId } from "./GitImmutableObjects";
import GitObjectReadSession from "./GitObjectReadSession";
import GitObjectWriter from "./GitObjectWriter";
import { gitProcesses, GitProcessError } from "./GitProcessHost";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
import type GitArcStateTree from "./arc-state/GitArcStateTree";
import { GIT_ARC_STATE_REF } from "./arc-state/git-arc-state-paths";
import {
  isVirtualArcNamespace, listVirtualArcRefs, parseVirtualArcRef, readVirtualArcRef, stageVirtualArcRefs,
} from "./arc-state/git-arc-state-refs";
import { gitArcStateEnabled } from "./arc-state/git-arc-state-switch";
import gitArcMirrorGate from "./git-arc-mirror-gate";
import gitIgnoreCandidates from "./git-ignore-candidates";
import readGitRef, { readGitSymbolicRef } from "./git-ref-files";
import commitGitRefTransaction, { type GitRefTransactionChange } from "./git-ref-transaction";
import gitRepositoryFacts, { resolveGitRepositoryRoot } from "./git-repository-facts";
import { readGitRepositoryProcessState } from "./git-repository-process-state";
import GitTreeObjects, { type GitTreeEdit } from "./GitTreeObjects";
import { FILTERED_BLOB_BATCH_ARGS, parseFilteredBlobBatch, planFilteredBlobBatch } from "./filtered-blob-batch";
import GitMergeTreeSession, { mergeTreeArgs, parseMergeTreeOutput, type GitMergeTreeOptions } from "./GitMergeTreeSession";
import parseGitFileChangeOutput, { parseGitChangeTotalsOutput } from "./git-file-change-output";
import { BoundaryWalkLimitError, listBoundaryFiles, nestedRepositoryScopes } from "./machine-git-boundaries";
import { isMachineGitWorktree, machineGitEnvironment, readMachineKnownPaths } from "./machine-git-worktrees";
import retryWorktreeIndexing from "./worktree-indexing-retry";
import WorktreeLinks from "./worktree-links";
import WorktreeSnapshotIndex, { copyGitIndex } from "./worktree-snapshot-index";
import { comparablePath, isPathInside as isWithinRoot } from "../../comparable-path";
import type { GitCheckpointFileChange } from "workbench-shared/workbench/git/checkpoint-contracts";
import { listWorktreeContentChanges } from "workbench-shared/workbench/git/worktree-content-changes";

const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const COMMIT_PATTERN = /^[a-f0-9]{7,64}$/iu;
/** A repository-relative path already in normalized form: forward slashes, no empty, `.` or `..` segments, no drive colon. */
const CANONICAL_RELATIVE_PATH = /^(?!\.\.?(?:\/|$))[^/\\:]+(?:\/(?!\.\.?(?:\/|$))[^/\\:]+)*$/u;
export const GIT_STATE_GENERATION_REF = "refs/worktree/workbench/state-generation";

/** Real index paths and repository roots never move while their repository exists, so one process resolves each once. */
const { repositoryRoots } = readGitRepositoryProcessState();
/** Concurrent opens of one directory (every project at startup) share a single `rev-parse`. */
const resolvingRoots = new Map<string, Promise<string>>();
// Windows command lines cap near 32k characters; larger pathspec sets are batched or listed unscoped and filtered.
const PATHSPEC_ARGUMENT_BUDGET = 16_000;
/** Base64 of more bytes than this would not fit the JSON string a held read answers with anyway. */
const CHECKOUT_BYTES_MAX_BUFFER = 512 * 1024 * 1024;
export const GIT_SYMLINK_MODE = "120000";
/** Git processes one diff read keeps in flight; each spawn blocks the event loop briefly, so fan-out stays small. */
const GIT_DIFF_CONCURRENCY = 4;
/** More ignored files than this under edit scopes means dependency or build trees, which no edit means to rewrite. */
const IGNORED_FILE_LIMIT = 50_000;

/**
 * Answers about objects named by full ids (ancestry, full tree listings) never change, so they are kept across
 * operations, least recently used first out. Only settled answers are kept; a failure is recomputed next time.
 */
class ImmutableFacts<T> {
  readonly #values = new Map<string, T>();

  constructor(private readonly limit: number) {}

  async remember(key: string, compute: () => Promise<T>): Promise<T> {
    const known = this.#values.get(key);
    if (known !== undefined) {
      this.#values.delete(key);
      this.#values.set(key, known);
      return known;
    }
    const value = await compute();
    this.#values.set(key, value);
    for (const oldest of this.#values.keys()) {
      if (this.#values.size <= this.limit) break;
      this.#values.delete(oldest);
    }
    return value;
  }
}

/** Whether `head..base` holds any commit, by root and both full ids. */
const commitsOnlyOnBase = new ImmutableFacts<boolean>(512);
/** Every path of a full-id tree-ish, by root; a listing of 10k paths is well under a megabyte. */
const fullTreePaths = new ImmutableFacts<readonly string[]>(32);
/** Every changed file's totals between two full-id trees, by root; a stack view and its apply count the same proposals. */
const fullChangeTotals = new ImmutableFacts<ReturnType<typeof parseGitChangeTotalsOutput>>(2_048);

type GitProcessLimit = <T>(work: () => Promise<T>) => Promise<T>;

/** Admits at most GIT_DIFF_CONCURRENCY Git processes from one read at a time, in request order. */
function gitProcessLimit(): GitProcessLimit {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (work) => {
    if (active >= GIT_DIFF_CONCURRENCY) await new Promise<void>(resolve => waiting.push(resolve));
    else active += 1;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

/**
 * Reads never opportunistically lock the real index; explicit index writers are unaffected by this setting.
 * Machine worktrees also point Git at their internal Git dir.
 */
function processEnvironment(root: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, GIT_OPTIONAL_LOCKS: "0", ...machineGitEnvironment(root) };
}

/** Conflict messages are matched by their English text. */
function mergeTreeEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: "C" };
}

function isStdoutCapacityError(error: unknown) {
  return error instanceof Error && "code" in error
    && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && error.message.startsWith("stdout ");
}

function halves<T>(values: readonly T[]) {
  const middle = Math.ceil(values.length / 2);
  return [values.slice(0, middle), values.slice(middle)] as const;
}

/** A worktree's real index sits in its own Git dir, which the repository's facts already name. */
async function realIndexPath(repository: WorkbenchGitRepository) {
  return path.join((await gitRepositoryFacts(repository.root)).gitDirectory, "index");
}

export interface GitHeadMovement {
  changedPaths: string[];
  currentHead: string | null;
  kind: "fast-forward" | "incompatible" | "same";
}

export interface GitWorktreeMergeResult {
  conflictedPaths: string[];
  tree: string;
  unsupportedConflictTypes: string[];
}

export interface GitCommitPathChange {
  changedPaths: string[];
  commit: string;
  subject: string;
}

export interface GitRefUpdate {
  newValue: string;
  oldValue?: string | null;
  ref: string;
}

export interface GitCommitIdentity {
  authorDate: string;
  authorEmail: string;
  authorName: string;
  committerDate: string;
  committerEmail: string;
  committerName: string;
  message: string;
  parents: string[];
  signed: boolean;
  tree: string;
}

export interface GitCommitBatch {
  commits: Map<string, GitCommitIdentity>;
  errors: Map<string, string>;
}

export interface GitBlobBatch {
  blobs: Map<string, GitResolvedBlob | null>;
  errors: Map<string, string>;
}

interface GitObject {
  contents: Buffer;
  objectId: string;
  type: string;
}

export interface GitResolvedBlob {
  blob: string;
  contents: string;
}

export interface GitResolvedCommit {
  commit: string;
  identity: GitCommitIdentity;
}

export type GitResolvedCommitRef = GitResolvedCommit & { ref: string };

/** One file's exact blob bytes and Git mode. */
export interface GitTreeFile {
  bytes: Buffer;
  mode: string;
}

export interface GitWorktreeSnapshot {
  head: string | null;
  tree: string;
}

async function gitDirectoryExists(root: string) {
  if (isMachineGitWorktree(root)) return true;
  try {
    await fs.stat(path.join(root, ".git"));
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function parseNullPaths(output: string) {
  return output.split("\0").filter(Boolean);
}

function filterPathsByScopes(candidates: string[], scopes: readonly string[]) {
  if (!scopes.length || scopes.includes(".")) return candidates;
  const selection = new GitArcPathSet(scopes);
  return candidates.filter((candidate) => selection.covers(candidate));
}

function pathspecInput(paths: readonly string[]) {
  return `${paths.map((candidate) => `:(top,literal)${candidate}`).join("\0")}\0`;
}

function parseCommitActor(line: string, label: string) {
  const match = /^(.*) <([^<>]*)> (\d+) ([+-]\d{4})$/u.exec(line);
  if (!match) throw new Error(`Git commit ${label} metadata is invalid.`);
  return { date: `${match[3]} ${match[4]}`, email: match[2], name: match[1] };
}

/** Parsed identities per cached commit buffer; GitImmutableObjects shares the buffer, so the parse is shared too. */
const parsedCommits = new WeakMap<Buffer, GitCommitIdentity>();

function parseRawCommit(contents: Buffer): GitCommitIdentity {
  let identity = parsedCommits.get(contents);
  if (!identity) {
    identity = parseCommitContents(contents);
    parsedCommits.set(contents, identity);
  }
  return { ...identity, parents: [...identity.parents] };
}

function parseCommitContents(contents: Buffer): GitCommitIdentity {
  const separator = contents.indexOf("\n\n");
  if (separator < 0) throw new Error("Git commit headers are invalid.");
  const headers = contents.subarray(0, separator).toString("utf8").split("\n");
  const value = (name: string) => headers.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1) ?? "";
  const tree = value("tree");
  const parents = headers.filter((line) => line.startsWith("parent ")).map((line) => line.slice(7));
  const author = parseCommitActor(value("author"), "author");
  const committer = parseCommitActor(value("committer"), "committer");
  if (!tree) throw new Error("Git commit tree metadata is invalid.");
  return {
    authorDate: author.date,
    authorEmail: author.email,
    authorName: author.name,
    committerDate: committer.date,
    committerEmail: committer.email,
    committerName: committer.name,
    message: contents.subarray(separator + 2).toString("utf8"),
    parents,
    signed: headers.some((line) => line.startsWith("gpgsig ") || line.startsWith("gpgsig-sha256 ")),
    tree,
  };
}

export default class WorkbenchGitRepository {
  static async tryOpen(cwd: string) {
    try {
      return await WorkbenchGitRepository.open(cwd);
    } catch (error) {
      const stderr = error instanceof Error && "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
      if (/not a git repository/u.test(stderr)) return null;
      throw error;
    }
  }

  static async open(cwd: string) {
    const key = path.resolve(cwd);
    const cached = repositoryRoots.get(key);
    if (cached && await gitDirectoryExists(cached)) return new WorkbenchGitRepository(cached);
    let resolving = resolvingRoots.get(key);
    if (!resolving) {
      resolving = WorkbenchGitRepository.resolveRoot(key).finally(() => resolvingRoots.delete(key));
      resolvingRoots.set(key, resolving);
    }
    return new WorkbenchGitRepository(await resolving);
  }

  private static async resolveRoot(key: string) {
    const isKey = (root: string) => comparablePath(root) === comparablePath(key);
    const root = await resolveGitRepositoryRoot(key, processEnvironment(key, process.env), isKey);
    // Only roots themselves are cached: a subdirectory could later become a nested repository of its own.
    if (isKey(root)) repositoryRoots.set(key, root);
    return root;
  }

  private static async runAt(
    cwd: string,
    args: string[],
    env: NodeJS.ProcessEnv = process.env,
    signal?: AbortSignal,
  ) {
    return await gitProcesses.runText({
      args, cwd, env: processEnvironment(cwd, env), maxBuffer: GIT_MAX_BUFFER, ...(signal ? { signal } : {}),
    });
  }

  readonly root: string;
  /** Machine worktrees track only arc-scoped paths, so whole-worktree reads never walk untracked files. */
  readonly machine: boolean;
  private readonly objects: GitObjectWriter;
  private readonly trees: GitTreeObjects;

  constructor(repoRoot: string, private readonly platform: NodeJS.Platform = process.platform) {
    this.root = path.resolve(repoRoot);
    this.machine = isMachineGitWorktree(this.root);
    this.objects = new GitObjectWriter(this.root);
    this.trees = new GitTreeObjects(this.root, this.objects);
  }

  async run(args: string[], env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal) {
    return await WorkbenchGitRepository.runAt(this.root, args, env, signal);
  }

  private async runWithInputResult(
    args: string[],
    input: string,
    env: NodeJS.ProcessEnv,
    acceptedExitCodes: readonly number[],
    signal?: AbortSignal,
  ) {
    try {
      const { stdout } = await gitProcesses.run({
        args, cwd: this.root, env: processEnvironment(this.root, env), input, ...(signal ? { signal } : {}),
        answerExitCodes: acceptedExitCodes,
      });
      return { exitCode: 0, stdout: stdout.toString("utf8") };
    } catch (error) {
      if (!(error instanceof GitProcessError) || typeof error.code !== "number") throw error;
      if (acceptedExitCodes.includes(error.code)) return { exitCode: error.code, stdout: error.stdout };
      throw new Error(error.stderr.trim() || `git ${args[0] ?? "command"} failed with exit code ${error.code}.`, { cause: error });
    }
  }

  async runWithInput(args: string[], input: string, env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal) {
    return (await this.runWithInputResult(args, input, env, [0], signal)).stdout;
  }

  /** Feeds `input` to a command and hands its stdout to `onText` as it arrives, so output of any size is never held whole. */
  async readTextWithInput(args: string[], input: string, onText: (text: string) => void) {
    const session = await gitProcesses.open({ args, cwd: this.root, env: processEnvironment(this.root, process.env) });
    session.write(input);
    const closed = session.close();
    closed.catch(() => undefined);
    const decoder = new StringDecoder("utf8");
    for (let chunk = await session.read(); chunk; chunk = await session.read()) onText(decoder.write(chunk));
    onText(decoder.end());
    await closed;
  }

  async runBufferWithInput(
    args: string[],
    input: string | Uint8Array,
    env: NodeJS.ProcessEnv = process.env,
    options: { maxBuffer?: number; signal?: AbortSignal | undefined } = {},
  ) {
    try {
      return (await gitProcesses.run({
        args, cwd: this.root, env: processEnvironment(this.root, env), input,
        ...options.maxBuffer ? { maxBuffer: options.maxBuffer } : {},
        ...options.signal ? { signal: options.signal } : {},
      })).stdout;
    } catch (error) {
      if (!(error instanceof GitProcessError) || typeof error.code !== "number") throw error;
      throw new Error(error.stderr.trim() || `git ${args[0] ?? "command"} failed with exit code ${error.code}.`, { cause: error });
    }
  }

  async succeeds(args: string[]) {
    try {
      await this.run(args);
      return true;
    } catch {
      return false;
    }
  }

  normalizeCommit(commit: string) {
    const normalized = String(commit ?? "").trim();
    if (!COMMIT_PATTERN.test(normalized)) throw new Error("Invalid checkpoint commit.");
    return normalized;
  }

  normalizePaths(paths: string[]) {
    if (!Array.isArray(paths) || !paths.length) throw new Error("At least one checkpoint path is required.");
    const normalized = paths.map((candidate) => {
      const value = String(candidate ?? "").trim();
      if (!value) throw new Error("Checkpoint paths must not be empty.");
      // Git and stored claims already hold this form; resolving each of a tree's thousands of paths was a CPU hot spot.
      if (CANONICAL_RELATIVE_PATH.test(value)) return value;
      const absolute = path.isAbsolute(value) ? path.resolve(value) : path.resolve(this.root, value);
      if (!isWithinRoot(absolute, this.root, this.platform)) throw new Error("Checkpoint paths must stay inside the Git repository.");
      const relative = path.relative(this.root, absolute).replace(/\\/g, "/");
      if (!relative || relative.startsWith("../")) {
        throw new Error("Checkpoint paths must identify content inside the Git repository.");
      }
      return relative;
    });
    return [...new Set(normalized)].sort((left, right) => left.localeCompare(right));
  }

  /** Paths the worktree's ignore rules exclude, judged as if nothing were tracked. */
  async listIgnoredUntrackedPaths(paths: readonly string[]) {
    if (!paths.length) return [];
    return await this.checkIgnored(this.normalizePaths([...paths]), { index: false, env: process.env });
  }

  /** Env Git config is looked up with: one shape per repository, so every caller shares the same cached lookup. */
  private gitConfigEnvironment(): NodeJS.ProcessEnv {
    return { ...process.env, ...machineGitEnvironment(this.root) };
  }

  /**
   * `git check-ignore` over only the paths it could call ignored, in input order; Git sees none of the provably
   * unignored ones, and is not started when that is all of them.
   */
  private async checkIgnored(paths: readonly string[], { env, index, signal }: { env: NodeJS.ProcessEnv; index: boolean; signal?: AbortSignal }) {
    const candidates = this.machine
      ? paths
      : await gitIgnoreCandidates(this.root, this.gitConfigEnvironment(), await gitRepositoryFacts(this.root), paths, { index });
    if (!candidates.length) return [];
    const result = await this.runWithInputResult(
      ["check-ignore", "-z", ...index ? [] : ["--no-index"], "--stdin"], `${candidates.join("\0")}\0`, env, [0, 1], signal,
    );
    return result.exitCode === 1 ? [] : parseNullPaths(result.stdout);
  }

  /** Each path's file entry in a tree (null when absent or a directory). */
  async readTreeEntries(treeish: string, paths: readonly string[]) {
    if (!paths.length) return new Map<string, GitTreeEdit>();
    return await this.trees.entriesAt(await this.resolveTree(treeish), this.normalizePaths([...paths]));
  }

  async listIgnoredPaths(paths: string[]) {
    if (!paths.length) return [];
    const ignoredPaths = await this.checkIgnored(this.normalizePaths(paths), { index: true, env: process.env });
    if (!ignoredPaths.length) return [];
    const stagedDeletedPaths = new GitArcPathSet(parseNullPaths(await this.run([
      "diff", "--cached", "--name-only", "-z", "--diff-filter=D", "--no-renames", "--",
    ])));
    return ignoredPaths.filter((ignoredPath) => !stagedDeletedPaths.has(ignoredPath) && !stagedDeletedPaths.contains(ignoredPath));
  }

  literalPathspec(relativePath: string) {
    return `:(top,literal)${relativePath}`;
  }

  resolvePath(relativePath: string) {
    const absolute = path.resolve(this.root, relativePath);
    if (!isWithinRoot(absolute, this.root, this.platform)) throw new Error("Git path must stay inside the repository.");
    return absolute;
  }

  async currentHead() {
    const [object] = await GitObjectReadSession.read(this.root, ["HEAD^{commit}"], "info");
    if (!object || object.type !== "commit") throw new Error("Git HEAD does not resolve to a commit.");
    return object.objectId;
  }

  async headOrNull(): Promise<string | null> {
    return (await this.readHead())?.commit ?? null;
  }

  async readHead(): Promise<GitResolvedCommit | null> {
    const head = await this.readCommitAt("HEAD");
    if (head) return head;
    const branch = await this.symbolicHead();
    if (!branch?.startsWith("refs/heads/") || (await readGitRef(await gitRepositoryFacts(this.root), branch)).kind !== "absent") {
      throw new Error("Git HEAD is missing but the repository is not on an unborn branch.");
    }
    return null;
  }

  private async contentBase(treeish: string | null): Promise<string> {
    if (treeish === "HEAD") return await this.contentBase(await this.headOrNull());
    return treeish ?? await this.trees.emptyTree();
  }

  async symbolicHead() {
    // Arc operations move HEAD along its branch but never switch branches, so one read serves until refs are republished.
    return await GitObjectReadSession.memo(`${this.refMemoPrefix()}head-name`, async () => (
      await readGitSymbolicRef(await gitRepositoryFacts(this.root), "HEAD")
    ));
  }

  /** Any revision a user typed (`main`, `HEAD~2`), through Git's own parser; null when it names no commit. */
  async resolveRevision(revision: string) {
    const { stdout, exitCode } = await this.runWithInputResult(
      ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`], "", process.env, [1],
    );
    return exitCode === 0 ? stdout.trim() || null : null;
  }

  async resolveCommit(commit: string) {
    const [object] = await GitObjectReadSession.read(this.root, [`${this.normalizeCommit(commit)}^{commit}`], "info");
    if (!object || object.type !== "commit") throw new Error("Git object does not resolve to a commit.");
    return object.objectId;
  }

  async resolveTree(treeish: string | null) {
    const [object] = await GitObjectReadSession.read(this.root, [`${await this.contentBase(treeish)}^{tree}`], "info");
    if (!object || object.type !== "tree") throw new Error("Git object does not resolve to a tree.");
    return object.objectId;
  }

  async resolveParent(commit: string) {
    return (await this.readCommit(commit)).parents[0] ?? null;
  }

  async isAncestor(ancestor: string, descendant: string) {
    return await this.succeeds(["merge-base", "--is-ancestor", ancestor, descendant]);
  }

  async readCommit(commit: string): Promise<GitCommitIdentity> {
    const batch = await this.readCommits([commit]);
    const metadata = batch.commits.get(commit);
    if (metadata) return metadata;
    throw new Error(batch.errors.get(commit) ?? `Unable to read commit metadata for ${commit}.`);
  }

  /** Null only when Git has no such ref; a torn ref or one naming a missing object rejects instead of reading as empty. */
  async readBlobAtRef(ref: string): Promise<GitResolvedBlob | null> {
    const object = await this.readObject(ref);
    if (!object) {
      // The object read treats torn refs as missing; only a truly absent ref means empty state.
      if ((await readGitRef(await gitRepositoryFacts(this.root), ref)).kind === "absent") return null;
      throw new Error(`Git ref ${ref} is unreadable (torn ref or missing object); Workbench will not treat its state as empty.`);
    }
    if (object.type !== "blob") throw new Error(`Git ref ${ref} does not resolve to a blob.`);
    return { blob: object.objectId, contents: object.contents.toString("utf8") };
  }

  async readCommitAt(commitish: string): Promise<GitResolvedCommit | null> {
    const object = await this.readObject(commitish);
    if (!object) return null;
    if (object.type !== "commit") throw new Error(`Git object ${commitish} is not a commit.`);
    return { commit: object.objectId, identity: parseRawCommit(object.contents) };
  }

  async readCommits(commits: string[]): Promise<GitCommitBatch> {
    const batch = await this.readObjects(commits);
    const result: GitCommitBatch = { commits: new Map(), errors: batch.errors };
    for (const [requestedCommit, object] of batch.objects) {
      // Checkpoint messages run to tens of kilobytes each, so decoding a long history in one go holds the event loop.
      await yieldEventLoopSlice();
      if (!object || object.type !== "commit") {
        result.errors.set(requestedCommit, object
          ? `Git object ${object.objectId} is not a commit.`
          : `Git object ${requestedCommit} is missing.`);
        continue;
      }
      try {
        result.commits.set(requestedCommit, parseRawCommit(object.contents));
      } catch (error) {
        result.errors.set(requestedCommit, error instanceof Error ? error.message : String(error));
      }
    }
    return result;
  }

  /** The smallest-named ref in `namespaces` naming a full commit id, with its commit; null when none does or the object is missing. */
  async readCommitRef(commit: string, ...namespaces: string[]): Promise<GitResolvedCommitRef | null> {
    const normalized = this.normalizeCommit(commit);
    // State-tree timelines hold checkpoints by commit, so each is one lookup where a locator miss lists every checkpoint.
    const ref = namespaces.length && namespaces.every(namespace => this.holdsCheckpointsByCommit(namespace))
      ? (await this.refsPointingAt(normalized, ...namespaces)).sort()[0] ?? null
      : await GitCommitRefLocator.for(this.root, namespaces).locate(normalized, {
        scan: async () => await this.listRefsWithValues(...namespaces),
        verify: async candidate => await this.readRef(candidate),
      });
    if (!ref) return null;
    const resolved = await this.readCommitAt(normalized);
    return resolved ? { commit: resolved.commit, identity: resolved.identity, ref } : null;
  }

  async readBlobs(refs: string[]): Promise<GitBlobBatch> {
    const batch = await this.readObjects(refs);
    const result: GitBlobBatch = { blobs: new Map(), errors: batch.errors };
    for (const [ref, object] of batch.objects) {
      if (object && object.type !== "blob") {
        result.errors.set(ref, `Git ref ${ref} does not resolve to a blob.`);
      } else {
        result.blobs.set(ref, object ? { blob: object.objectId, contents: object.contents.toString("utf8") } : null);
      }
    }
    return result;
  }

  /** The message exactly as `git show -s --format=%B` prints it: raw message plus the format terminator. */
  async readCommitMessage(commit: string) {
    const resolved = await this.readCommitAt(commit);
    if (!resolved) throw new Error(`Git object ${commit} is missing.`);
    return `${resolved.identity.message}\n`;
  }

  async refsPointingAt(commit: string, ...namespaces: string[]) {
    const real = this.realRefNamespaces(namespaces);
    const output = real.length ? await this.run(["for-each-ref", "--format=%(refname)", "--points-at", commit, ...real]) : "";
    const virtual = (await Promise.all(namespaces.map(async namespace => await this.virtualRefsPointingAt(namespace, commit)))).flat();
    return [...output.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean), ...virtual];
  }

  /** Namespaces Git's ref store can hold: a converted repository keeps nothing under the thread namespaces there. */
  private realRefNamespaces(namespaces: readonly string[]) {
    return gitArcStateEnabled() ? namespaces.filter(namespace => !isVirtualArcNamespace(namespace)) : [...namespaces];
  }

  /** Whether `namespace` is a state-tree checkpoint timeline, whose refs are named and found by commit. */
  private holdsCheckpointsByCommit(namespace: string) {
    return gitArcStateEnabled() && isVirtualArcNamespace(namespace) && namespace.endsWith("/checkpoints");
  }

  /** A thread's timeline holds checkpoints by commit, so whether one names `commit` is a single lookup, not a listing. */
  private async virtualRefsPointingAt(namespace: string, commit: string) {
    if (!gitArcStateEnabled() || !isVirtualArcNamespace(namespace)) return [];
    if (this.holdsCheckpointsByCommit(namespace)) {
      const ref = `${namespace}/${commit}`;
      return await this.readRef(ref) === commit ? [ref] : [];
    }
    return (await this.virtualRefs(namespace)).filter(({ value }) => value === commit).map(({ ref }) => ref);
  }

  async listRefsContaining(commit: string, namespace: string) {
    const output = await this.run(["for-each-ref", "--contains", commit, "--format=%(refname)", namespace]);
    return output.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
  }

  async listRefs(namespace: string) {
    const output = this.realRefNamespaces([namespace]).length ? await this.run(["for-each-ref", "--format=%(refname)", namespace]) : "";
    return [
      ...output.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean),
      ...(await this.virtualRefs(namespace)).map(({ ref }) => ref),
    ];
  }

  /** The object a ref names, or null when it is absent (a ref naming a missing object reads as absent too). */
  async readRef(ref: string): Promise<string | null> {
    const view = await this.arcStateView(ref);
    if (view) return await readVirtualArcRef(view, ref);
    const [object] = await GitObjectReadSession.read(this.root, [ref], "info");
    return object?.objectId ?? null;
  }

  /** The operation's Git arc state when the state tree is on and `ref` is a virtual arc ref, else null. */
  private async arcStateView(ref: string): Promise<GitArcStateTree | null> {
    return gitArcStateEnabled() && parseVirtualArcRef(ref) ? (await GitArcStateTransaction.forOperation(this)).view : null;
  }

  /** Virtual arc refs `namespace` covers, when the state tree is on. */
  private async virtualRefs(namespace: string) {
    if (!gitArcStateEnabled() || !isVirtualArcNamespace(namespace)) return [];
    return await listVirtualArcRefs((await GitArcStateTransaction.forOperation(this)).view, namespace);
  }

  async writeBlob(contents: string | Uint8Array) {
    return await this.objects.writeObject("blob", typeof contents === "string" ? Buffer.from(contents, "utf8") : Buffer.from(contents));
  }

  async readBlob(blob: string) {
    const object = await this.readBlobAtRef(blob);
    if (!object) throw new Error(`Git object ${blob} is missing.`);
    return object.contents;
  }

  private async zeroObjectId() {
    return "0".repeat(await this.objects.objectIdLength());
  }

  async updateRef(ref: string, newValue: string, oldValue?: string | null) {
    if (gitArcStateEnabled() && parseVirtualArcRef(ref)) {
      await GitObjectReadSession.run(async () => await this.updateRefs([{ newValue, oldValue, ref }]));
      return;
    }
    const expected = oldValue === null ? await this.zeroObjectId() : oldValue;
    try {
      await this.run(["update-ref", ref, newValue, ...(expected !== undefined ? [expected] : [])]);
      GitCommitRefLocator.observe(this.root, [{ newValue, ref }], []);
    } finally {
      GitObjectReadSession.forget(this.refMemoPrefix());
    }
  }

  async deleteRef(ref: string, oldValue?: string) {
    if (gitArcStateEnabled() && parseVirtualArcRef(ref)) {
      await GitObjectReadSession.run(async () => await this.updateRefs([], [{ oldValue, ref }]));
      return;
    }
    try {
      await this.run(["update-ref", "-d", ref, ...(oldValue !== undefined ? [oldValue] : [])]);
      GitCommitRefLocator.observe(this.root, [], [{ ref }]);
    } finally {
      GitObjectReadSession.forget(this.refMemoPrefix());
    }
  }

  /**
   * One ref transaction; the operation's staged Git arc state publishes in it too. Returns the updates applied, the
   * staged state's included, so callers can compensate them.
   */
  async updateRefs(
    requested: GitRefUpdate[],
    deletes: Array<{ oldValue?: string; ref: string }> = [],
    options: { expectedStateGeneration?: string | null } = {},
  ): Promise<GitRefUpdate[]> {
    // Staged state lives in the read scope, so a caller outside one still stages and publishes in the same scope.
    return gitArcStateEnabled()
      ? await GitObjectReadSession.run(async () => await this.#publishRefs(requested, deletes, options))
      : await this.#publishRefs(requested, deletes, options);
  }

  async #publishRefs(
    requested: GitRefUpdate[],
    deletes: Array<{ oldValue?: string; ref: string }>,
    options: { expectedStateGeneration?: string | null },
  ): Promise<GitRefUpdate[]> {
    let real = { deletes, updates: requested };
    if (gitArcStateEnabled()) await GitArcStateTransaction.adopt(this, requested.filter(({ ref }) => ref === GIT_ARC_STATE_REF));
    if (gitArcStateEnabled() &&[...requested, ...deletes].some(({ ref }) => parseVirtualArcRef(ref))) {
      real = await stageVirtualArcRefs(this.root, await GitArcStateTransaction.forOperation(this), requested, deletes);
    }
    deletes = real.deletes;
    const staged = await GitArcStateTransaction.stagedUpdate(this);
    // Mirror peers must hold a source thread's new claims before this publishes, so peer threads are denied them at once.
    const transaction = staged ? await GitArcStateTransaction.staged(this) : null;
    const mirrored = transaction ? await gitArcMirrorGate.changes(this.root, transaction.base, transaction.view) : null;
    if (mirrored?.port && mirrored.changes.some(change => change.added.length)) await mirrored.port.beforePublish(mirrored.changes);
    // Owners report the staged update as of their own staging; the latest one publishes, exactly once.
    const updates = staged ? [...real.updates.filter(({ ref }) => ref !== staged.ref), staged] : real.updates;
    const updatesGeneration = updates.some(({ ref }) => ref === GIT_STATE_GENERATION_REF);
    const deletesGeneration = deletes.some(({ ref }) => ref === GIT_STATE_GENERATION_REF);
    const advancesGeneration = !updatesGeneration && !deletesGeneration && (updates.length > 0 || deletes.length > 0);
    const generationValue = advancesGeneration
      ? await this.writeBlob(`workbench-git-state-generation-v1 ${randomUUID()}\n`)
      : null;
    const expectsMissing = updates.some(({ oldValue }) => oldValue === null)
      || options.expectedStateGeneration === null;
    const missingObjectId = expectsMissing ? await this.zeroObjectId() : undefined;
    const encodeExpected = (value: string | null | undefined) => value === null ? missingObjectId! : value;
    const lines = ["start"];
    for (const update of updates) {
      const oldValue = encodeExpected(update.oldValue);
      lines.push(`update ${update.ref} ${update.newValue}${oldValue !== undefined ? ` ${oldValue}` : ""}`);
    }
    for (const deletion of deletes) {
      lines.push(`delete ${deletion.ref}${deletion.oldValue !== undefined ? ` ${deletion.oldValue}` : ""}`);
    }
    if (generationValue) {
      const expected = options.expectedStateGeneration === undefined
        ? ""
        : ` ${encodeExpected(options.expectedStateGeneration)}`;
      lines.push(`update ${GIT_STATE_GENERATION_REF} ${generationValue}${expected}`);
    }
    lines.push("prepare", "commit", "");
    const changes: GitRefTransactionChange[] = [
      ...updates,
      ...deletes.map(({ oldValue, ref }) => ({ newValue: null, oldValue, ref })),
      ...generationValue ? [{ newValue: generationValue, oldValue: options.expectedStateGeneration, ref: GIT_STATE_GENERATION_REF }] : [],
    ];
    let committed = false;
    try {
      if (!await commitGitRefTransaction(this.root, this.gitConfigEnvironment(), await gitRepositoryFacts(this.root), changes)) {
        await this.runWithInput(["update-ref", "--stdin"], lines.join("\n"));
      }
      committed = true;
      GitCommitRefLocator.observe(this.root, updates, deletes);
    } finally {
      // Even a rejected transaction may race other writers, so ref-derived memos never outlive a publication attempt.
      GitObjectReadSession.forget(this.refMemoPrefix());
      if (mirrored?.port && mirrored.changes.length) mirrored.port.settled(mirrored.changes, committed);
    }
    return updates;
  }

  /** Memo keys for facts derived from this repository's refs; ref publication invalidates them. */
  refMemoPrefix() {
    return WorkbenchGitRepository.refMemoPrefix(this.root);
  }

  static refMemoPrefix(root: string) {
    return `refs:${path.resolve(root)}:`;
  }

  /** Drops the operation's ref-derived facts, e.g. after other writers may have run while a long operation yielded its gate. */
  static forgetRefFacts(root: string) {
    GitObjectReadSession.forget(WorkbenchGitRepository.refMemoPrefix(root));
  }

  async withTemporaryIndex<T>(callback: (indexPath: string) => Promise<T>) {
    const temporaryDirectory = await WorkbenchTemporaryDirectory.create("workbench-git-index-");
    try {
      return await callback(path.join(temporaryDirectory.path, "index"));
    } finally {
      await temporaryDirectory.dispose();
    }
  }

  /**
   * Write selected tree files under `directory` exactly as Git would check them out, without touching the real index or
   * worktree. Git replaces whatever stands in a file's place, including non-directory leading components, never writing through them.
   */
  async checkoutInto(treeish: string, directory: string, paths: readonly string[], signal?: AbortSignal) {
    if (!paths.length) return;
    const selected = this.normalizePaths([...paths]);
    await this.withTemporaryIndex(async (indexPath) => await this.checkoutWithIndex(indexPath, treeish, directory, selected, signal));
  }

  private async checkoutWithIndex(indexPath: string, treeish: string, directory: string, selected: readonly string[], signal?: AbortSignal) {
    const base = await this.contentBase(treeish);
    const env = { ...process.env, GIT_ATTR_SOURCE: base, GIT_INDEX_FILE: indexPath };
    await fs.mkdir(directory, { recursive: true });
    await this.run(["read-tree", base], env, signal);
    await this.runWithInput([
      "checkout-index",
      "--force",
      `--prefix=${directory.replace(/\\/gu, "/")}/`,
      "-z",
      "--stdin",
    ], `${selected.join("\0")}\0`, env, signal);
  }

  /**
   * Selected tree files' bytes as a checkout writes them, filtered under the tree's own attributes through one process:
   * regular files filtered, symlinks as their raw target. Paths holding no file bytes, such as submodules, are omitted.
   */
  async readCheckoutBytes(treeish: string, paths: readonly string[], signal?: AbortSignal) {
    if (!paths.length) return new Map<string, Buffer>();
    return await GitObjectReadSession.run(async () => {
      const tree = await this.resolveTree(treeish);
      const entries = [...(await this.trees.entriesAt(tree, this.normalizePaths([...paths])))];
      const links = entries.flatMap(([relative, entry]) => entry?.mode === GIT_SYMLINK_MODE ? [relative] : []);
      const regular = entries.flatMap(([relative, entry]) => entry?.mode.startsWith("100") ? [{ id: entry.id, path: relative }] : []);
      const batch = planFilteredBlobBatch(regular);
      const filtered = regular.length
        ? parseFilteredBlobBatch(await this.runBufferWithInput(FILTERED_BLOB_BATCH_ARGS, batch.input, { ...process.env, GIT_ATTR_SOURCE: tree }, {
          maxBuffer: CHECKOUT_BYTES_MAX_BUFFER, signal,
        }), batch)
        : new Map<string, Buffer>();
      const targets = await this.readTreeFiles(tree, links);
      for (const relative of links) {
        const target = targets.get(relative);
        if (target) filtered.set(relative, target.bytes);
      }
      return filtered;
    });
  }

  /**
   * Load `base` into a temporary index that starts as a copy of the repository's real index. `read-tree --reset` keeps
   * stat info only for entries whose blob matches `base`, so a following `add` re-hashes just the changed files instead
   * of the whole worktree. The real index is only ever read.
   */
  private async seedTemporaryIndex(indexPath: string, baseTreeish: string | null, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
    const base = await this.contentBase(baseTreeish);
    const realIndex = await realIndexPath(this);
    try {
      await copyGitIndex(realIndex, indexPath);
    } catch (error) {
      // Repositories without a real index yet (fresh or unborn) simply have no stat cache to reuse.
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
      await this.run(["read-tree", base], env, signal);
      return;
    }
    try {
      await this.run(["read-tree", "--reset", base], env, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      logProcess({
        source: "GIT", subject: `${path.basename(this.root)} stat-seeded snapshot`, status: "unavailable", detail: "hashing the full worktree", error,
      });
      await fs.rm(indexPath, { force: true });
      await this.run(["read-tree", base], env, signal);
    }
  }

  async writeWorktreeTree(baseTreeish: string | null = "HEAD", signal?: AbortSignal) {
    return await operationUsage.snapshot(async () => await this.snapshotWorktreeTree(baseTreeish, signal));
  }

  private async snapshotWorktreeTree(baseTreeish: string | null, signal?: AbortSignal) {
    if (this.machine) {
      return await this.withTemporaryIndex(async (indexPath) => {
        const env = { ...process.env, GIT_INDEX_FILE: indexPath };
        await this.seedTemporaryIndex(indexPath, baseTreeish, env, signal);
        // Tracked files plus paths arcs requested, which may be new and untracked; an empty index rejects a `.` pathspec.
        await retryWorktreeIndexing(async () => await this.run(["add", "-u"], env, signal), { signal });
        const known = await readMachineKnownPaths(this.root);
        if (known.length) await this.stageScopedPaths(known, env, signal);
        return (await this.run(["write-tree"], env, signal)).trim();
      });
    }
    const base = await this.contentBase(baseTreeish);
    const cache = new WorktreeSnapshotIndex(await realIndexPath(this));
    const stage = async (indexPath: string, fromCache: boolean) => {
      const env = { ...process.env, GIT_INDEX_FILE: indexPath };
      await retryWorktreeIndexing(async () => await this.run(["add", "-A", "--", "."], env, signal), { signal });
      let tree = (await this.run(["write-tree"], env, signal)).trim();
      if (fromCache && await this.reconcileSnapshotIndex(base, tree, env, signal)) tree = (await this.run(["write-tree"], env, signal)).trim();
      await cache.store(indexPath, tree);
      return tree;
    };
    try {
      const cached = await this.withTemporaryIndex(async (indexPath) => await cache.seed(indexPath) ? await stage(indexPath, true) : null);
      if (cached) return cached;
    } catch (error) {
      if (signal?.aborted) throw error;
      logProcess({
        source: "GIT", subject: `${path.basename(this.root)} snapshot stat cache`, status: "unavailable", detail: "snapshotting from the real index", error,
      });
      await cache.forget();
    }
    return await this.withTemporaryIndex(async (indexPath) => {
      await this.seedTemporaryIndex(indexPath, base, { ...process.env, GIT_INDEX_FILE: indexPath }, signal);
      return await stage(indexPath, false);
    });
  }

  /**
   * Makes an index staged from the snapshot cache, whose tree is `staged`, equal a fresh snapshot of `base`, which holds
   * every unignored file plus the base's own ignored files still on disk: entries for files ignored since they were cached
   * leave, and base files the cache dropped while they were missing return. Directories never return, since Git would
   * stage ignored files inside. True when it changed the index, so `staged` no longer describes it.
   */
  private async reconcileSnapshotIndex(base: string, staged: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
    // Only immutable trees are read, so a scope of its own serves snapshots taken after their operation's scope closed.
    const { added, missing } = await GitObjectReadSession.detached(async () => {
      const baseTree = await this.resolveTree(base);
      const changed = await this.trees.changedPaths(baseTree, staged);
      const [before, after] = await Promise.all([this.trees.entriesAt(baseTree, changed), this.trees.entriesAt(staged, changed)]);
      return {
        added: changed.filter(filePath => !before.get(filePath) && after.get(filePath)),
        missing: changed.filter(filePath => before.get(filePath) && !after.get(filePath)),
      };
    });
    signal?.throwIfAborted();
    const leaving = added.length ? await this.checkIgnored(added, { index: false, env, ...signal ? { signal } : {} }) : [];
    if (leaving.length) await this.runWithInput(["update-index", "-z", "--force-remove", "--stdin"], `${leaving.join("\0")}\0`, env, signal);
    const returning: string[] = [];
    for (const filePath of missing) {
      const stats = await fs.lstat(path.join(this.root, filePath)).catch((error: unknown) => {
        if (error && typeof error === "object" && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return null;
        throw error;
      });
      if (stats && !stats.isDirectory()) returning.push(filePath);
    }
    if (returning.length) {
      await retryWorktreeIndexing(async () => await this.runWithInput([
        "add", "-A", "-f", "--pathspec-from-file=-", "--pathspec-file-nul",
      ], pathspecInput(returning), env, signal), { signal });
    }
    return leaving.length > 0 || returning.length > 0;
  }

  async writeWorktreeSnapshot(signal?: AbortSignal): Promise<GitWorktreeSnapshot> {
    const head = await this.headOrNull();
    return {
      head,
      tree: await this.writeWorktreeTree(head, signal),
    };
  }

  /** Machine worktrees list links as leaf entries, never what Git reached through them. */
  async listWorktreePaths(
    scopes: readonly string[] = [],
    env: NodeJS.ProcessEnv = process.env,
    signal?: AbortSignal,
  ) {
    const links = this.machine ? new WorktreeLinks(this.root) : null;
    const { linkScopes, walked } = await this.splitLinkScopes(links, scopes);
    const [outputs, boundary] = scopes.length && !walked.length ? [[], []] : await Promise.all([
      Promise.all(this.scopeBatches(walked).map(async (pathspecs) => await this.run([
        "ls-files", "-z", "--cached", ...this.walksUntracked(pathspecs) ? ["--others", "--exclude-standard"] : [], ...pathspecs,
      ], env, signal))),
      this.listBoundaryPaths(walked),
    ]);
    const listed = [...outputs.flatMap(parseNullPaths), ...boundary];
    const entries = links ? await Promise.all(listed.map(async (entry) => await links.outermostLink(entry) ?? entry)) : listed;
    const candidates = [...new Set([...entries, ...linkScopes])].sort((left, right) => left.localeCompare(right));
    return filterPathsByScopes(candidates, scopes);
  }

  /** Splits scopes into links, which Git must never walk, and the rest; without `links`, every scope is walked. */
  private async splitLinkScopes(links: WorktreeLinks | null, scopes: readonly string[]) {
    if (!links) return { linkScopes: [], walked: [...scopes] };
    const linked = await Promise.all(scopes.map(async (scope) => await links.isLink(scope)));
    return {
      linkScopes: scopes.filter((_scope, index) => linked[index]),
      walked: scopes.filter((_scope, index) => !linked[index]),
    };
  }

  /** Machine worktrees: files under scopes inside nested repositories, which Git cannot walk itself. */
  private async listBoundaryPaths(scopes: readonly string[]) {
    if (!this.machine || !scopes.length) return [];
    return (await listBoundaryFiles(this.root, await nestedRepositoryScopes(this.root, scopes))).map(file => file.path);
  }

  /**
   * Stage machine files inside nested repositories, where `git add` silently stages nothing; missing paths and links
   * are removed, since machine Git never tracks links.
   */
  private async stageBoundaryFiles(paths: readonly string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) {
    const present = (await listBoundaryFiles(this.root, paths)).filter(file => file.mode !== GIT_SYMLINK_MODE);
    const found = new Set(present.map(file => file.path));
    const ids = present.length
      ? (await this.runWithInput(["hash-object", "-w", "--stdin-paths"], `${present.map(file => file.path).join("\n")}\n`, env, signal))
        .trim().split(/\r?\n/u)
      : [];
    await this.replaceIndexEntries(
      paths.filter(filePath => !found.has(filePath)),
      present.map((file, index) => ({ id: ids[index], mode: file.mode, path: file.path })),
      env, signal,
    );
  }

  /**
   * Removes then writes index entries through one `update-index --index-info`, where mode 0 removes. Removals go first,
   * so a removed file never collides with a written directory of the same name.
   */
  private async replaceIndexEntries(
    removed: readonly string[], written: readonly { id: string; mode: string; path: string }[], env: NodeJS.ProcessEnv, signal?: AbortSignal,
  ) {
    if (!removed.length && !written.length) return;
    const zero = await this.zeroObjectId();
    const records = [...removed.map(filePath => `0 ${zero}\t${filePath}`), ...written.map(entry => `${entry.mode} ${entry.id}\t${entry.path}`)];
    await this.runWithInput(["update-index", "-z", "--index-info"], `${records.join("\0")}\0`, env, signal);
  }

  /** Literal pathspecs that let Git walk only the selected scopes; none (walk everything, then filter) when too many. */
  scopePathspecs(scopes: readonly string[]) {
    if (!scopes.length || scopes.includes(".")) return [];
    const pathspecs = scopes.map(scope => this.literalPathspec(scope));
    return pathspecs.reduce((total, pathspec) => total + pathspec.length + 1, 0) > PATHSPEC_ARGUMENT_BUDGET ? [] : ["--", ...pathspecs];
  }

  /**
   * Pathspec argument lists covering the scopes; `[]` means one unscoped walk. Machine worktrees batch oversized scope
   * sets instead, since an unscoped walk there would cross the whole machine.
   */
  private scopeBatches(scopes: readonly string[]): string[][] {
    const pathspecs = this.scopePathspecs(scopes);
    if (pathspecs.length || !this.machine || !scopes.length || scopes.includes(".")) return [pathspecs];
    const batches: string[][] = [];
    let current: string[] = [];
    let size = 0;
    for (const pathspec of scopes.map(scope => this.literalPathspec(scope))) {
      if (current.length && size + pathspec.length + 1 > PATHSPEC_ARGUMENT_BUDGET) {
        batches.push(["--", ...current]);
        current = [];
        size = 0;
      }
      current.push(pathspec);
      size += pathspec.length + 1;
    }
    if (current.length) batches.push(["--", ...current]);
    return batches;
  }

  /** Untracked files are only listed where Git walks a bounded tree: anywhere in a project, only within scopes on a machine. */
  private walksUntracked(pathspecs: readonly string[]) {
    return !this.machine || pathspecs.length > 0;
  }

  async listWorktreeChangedPaths(
    baseTreeish: string | null,
    scopes: readonly string[] = [],
    signal?: AbortSignal,
  ) {
    const links = this.machine ? new WorktreeLinks(this.root) : null;
    const { walked } = await this.splitLinkScopes(links, scopes);
    if (scopes.length && !walked.length) return [];
    return await this.withTemporaryIndex(async (indexPath) => {
      // Read-only: diff's auto-refresh must not rewrite the index it reads.
      const env = { ...process.env, GIT_INDEX_FILE: indexPath, GIT_OPTIONAL_LOCKS: "0" };
      const base = await this.contentBase(baseTreeish);
      await this.seedTemporaryIndex(indexPath, base, env, signal);
      const [outputs, boundary] = await Promise.all([
        Promise.all(this.scopeBatches(walked).map(async (pathspecs) => await listWorktreeContentChanges(
          async (args) => await this.run([...args], env, signal), pathspecs, { untracked: this.walksUntracked(pathspecs) },
        ))),
        this.listBoundaryPaths(walked),
      ]);
      // Git diffs tracked boundary files itself; only files the base never held are new.
      const known = boundary.length ? new Set(await this.listTreePaths(base, boundary)) : new Set<string>();
      const listed = [...new Set([...outputs.flat(), ...boundary.filter(filePath => !known.has(filePath))])];
      const changedPaths = (links ? await links.withoutLinked(listed) : listed).sort((left, right) => left.localeCompare(right));
      return filterPathsByScopes(changedPaths, scopes);
    });
  }

  async writeScopedWorktreeTree(paths: string[], baseTreeish: string | null = "HEAD", signal?: AbortSignal) {
    return await operationUsage.snapshot(async () => {
      if (!this.machine) {
        const cache = new WorktreeSnapshotIndex(await realIndexPath(this));
        try {
          const cached = await this.withTemporaryIndex(async (indexPath) => (
            await cache.seed(indexPath) ? await this.stageScopedFromCache(paths, baseTreeish, indexPath, await cache.tree(indexPath), signal) : null
          ));
          if (cached) return cached;
        } catch (error) {
          if (signal?.aborted) throw error;
          logProcess({
            source: "GIT", subject: `${path.basename(this.root)} scoped snapshot stat cache`, status: "unavailable", detail: "snapshotting from the real index", error,
          });
        }
      }
      return await this.withTemporaryIndex(async (indexPath) => {
        const env = { ...process.env, GIT_INDEX_FILE: indexPath };
        await this.seedTemporaryIndex(indexPath, baseTreeish, env, signal);
        await this.stageScopedPaths(paths, env, signal);
        return (await this.run(["write-tree"], env, signal)).trim();
      });
    });
  }

  /**
   * A scoped snapshot staged from the full snapshot's stat cache, so dirty files that have not changed since are not
   * re-hashed; seeding from the real index cannot spare them, since `read-tree --reset` keeps stat only for entries
   * matching the base. Outside the scopes every entry returns to `base`, then the cache is reconciled as a full snapshot's is.
   */
  private async stageScopedFromCache(
    paths: readonly string[], baseTreeish: string | null, indexPath: string, cachedTree: string | null, signal?: AbortSignal,
  ) {
    const env = { ...process.env, GIT_INDEX_FILE: indexPath };
    const base = await this.contentBase(baseTreeish);
    const differing = cachedTree
      ? await GitObjectReadSession.detached(async () => await this.trees.changedPaths(await this.resolveTree(base), cachedTree))
      : parseNullPaths(await this.run(["diff-index", "--cached", "--name-only", "--no-renames", "-z", base], env, signal));
    const inside = new Set(filterPathsByScopes(differing, paths));
    const outside = differing.filter(filePath => !inside.has(filePath));
    if (outside.length) {
      const entries = await this.trees.entriesAt(await this.resolveTree(base), outside);
      await this.replaceIndexEntries(
        outside.filter(filePath => !entries.get(filePath)),
        outside.flatMap(filePath => {
          const entry = entries.get(filePath);
          return entry ? [{ id: entry.id, mode: entry.mode, path: filePath }] : [];
        }),
        env, signal,
      );
    }
    await this.stageScopedPaths(paths, env, signal);
    const staged = (await this.run(["write-tree"], env, signal)).trim();
    return await this.reconcileSnapshotIndex(base, staged, env, signal) ? (await this.run(["write-tree"], env, signal)).trim() : staged;
  }

  /**
   * Stages current content beneath scopes into the index `env` names, walking untracked files only inside them.
   * Machine link entries stay unstaged: Git would write them as directories, or restore through them.
   */
  private async stageScopedPaths(paths: readonly string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) {
    const direct = await this.unignoredFileScopes(paths);
    const walked = direct.size ? paths.filter(scope => !direct.has(scope)) : paths;
    const listed = walked.length ? await this.listWorktreePaths(walked, env, signal) : [];
    const matchedPaths = this.machine ? await new WorktreeLinks(this.root).withoutLinked(listed) : listed;
    const boundary = new Set(this.machine ? await nestedRepositoryScopes(this.root, matchedPaths) : []);
    const added = [...direct, ...matchedPaths.filter(filePath => !boundary.has(filePath))];
    if (added.length) {
      await retryWorktreeIndexing(async () => await this.runWithInput([
        "add", "-A", "-f", "--pathspec-from-file=-", "--pathspec-file-nul",
      ], pathspecInput(added), env, signal), { signal });
    }
    if (boundary.size) await retryWorktreeIndexing(async () => await this.stageBoundaryFiles([...boundary], env, signal), { signal });
  }

  /**
   * Scopes Git would list as just themselves: files on disk under their exact spelling, which no ignore rule can match,
   * so `add -A` on the scope stages the same entries, index entries beneath a replaced folder included, without a listing.
   */
  private async unignoredFileScopes(scopes: readonly string[]) {
    if (this.machine || !scopes.length) return new Set<string>();
    const root = await fs.realpath(this.root);
    const files = (await Promise.all(scopes.map(async (scope) => {
      if (scope === "." || scope.endsWith("/")) return null;
      const target = path.join(this.root, scope);
      const stats = await fs.lstat(target).catch(() => null);
      if (!stats?.isFile()) return null;
      const real = await fs.realpath(target).catch(() => null);
      return real && path.relative(root, real).split(path.sep).join("/") === scope ? scope : null;
    }))).filter(scope => scope !== null);
    if (!files.length) return new Set<string>();
    const candidates = new Set(await gitIgnoreCandidates(this.root, this.gitConfigEnvironment(), await gitRepositoryFacts(this.root), files, { index: true }));
    return new Set(files.filter(scope => !candidates.has(scope)));
  }

  async writeTreeWithPathsFromSource(baseTreeish: string | null, sourceTreeish: string, paths: string[]) {
    return (await this.writeTreeWithPathSources(baseTreeish, [{ paths, source: sourceTreeish }])).tree;
  }

  /**
   * `base` with each source's paths taken from that source, in order, through one temporary index. Also reports, per
   * source, the paths that actually differed from `base` (and were therefore swapped).
   */
  async writeTreeWithPathSources(baseTreeish: string | null, sources: ReadonlyArray<{ paths: string[]; source: string | null }>) {
    return await GitObjectReadSession.run(async () => {
      const base = await this.resolveTree(baseTreeish);
      const resolved = await Promise.all(sources.map(async ({ paths, source }) => {
        const tree = await this.resolveTree(source);
        return { changedPaths: await this.listChangedPaths(base, tree, paths), tree };
      }));
      // Later sources win where selections overlap, as successive index swaps did.
      const edits = new Map<string, GitTreeEdit>();
      for (const swap of resolved) {
        for (const [filePath, entry] of await this.trees.entriesAt(swap.tree, swap.changedPaths)) edits.set(filePath, entry);
      }
      return { changedPaths: resolved.map(swap => swap.changedPaths), tree: edits.size ? await this.trees.withEdits(base, edits) : base };
    });
  }

  /** `base` with each path set to an existing object and mode (a gitlink's commit, say), or removed when null. */
  async writeTreeWithEntries(baseTreeish: string | null, entries: ReadonlyMap<string, GitTreeEdit>) {
    return await GitObjectReadSession.run(async () => await this.trees.withEdits(await this.resolveTree(baseTreeish), entries));
  }

  /** `base` with each file path set to the given bytes and mode, or removed when null; writes loose objects only. */
  async writeTreeWithFiles(baseTreeish: string | null, files: ReadonlyMap<string, GitTreeFile | null>) {
    return await GitObjectReadSession.run(async () => {
      const base = await this.resolveTree(baseTreeish);
      const edits = new Map<string, GitTreeEdit>();
      for (const [filePath, file] of files) {
        edits.set(filePath, file ? { id: await this.objects.writeObject("blob", file.bytes), mode: file.mode } : null);
      }
      return await this.trees.withEdits(base, edits);
    });
  }

  /** Raw blob bytes and modes at file paths of a tree; null where the tree holds no file. */
  async readTreeFiles(treeish: string | null, paths: readonly string[]) {
    return await GitObjectReadSession.run(async () => {
      const entries = await this.trees.entriesAt(await this.resolveTree(treeish), paths);
      const ids = [...new Set([...entries.values()].flatMap(entry => entry ? [entry.id] : []))];
      const objects = ids.length ? await GitObjectReadSession.read(this.root, ids) : [];
      const bytesById = new Map(ids.map((id, index) => [id, objects[index]?.contents ?? null]));
      return new Map(paths.map((filePath): [string, GitTreeFile | null] => {
        const entry = entries.get(filePath);
        const bytes = entry ? bytesById.get(entry.id) : null;
        return [filePath, entry && bytes ? { bytes, mode: entry.mode } : null];
      }));
    });
  }

  /**
   * Untracked files Git ignores beneath the scopes, file by file. Git lists wholly-ignored folders collapsed (`--directory`), and Workbench walks
   * them and scopes already inside them (where Git's `--directory` fails), so the walk can stop past `limit`.
   */
  async listIgnoredWorktreePaths(scopes: readonly string[], options: { limit?: number; signal?: AbortSignal } = {}) {
    const { limit = IGNORED_FILE_LIMIT, signal } = options;
    const ignoredScopes = await this.listPatternIgnoredScopes(scopes, signal);
    const ignored = new Set(ignoredScopes);
    const gitScopes = scopes.filter(scope => !ignored.has(scope));
    const batches = scopes.length && !gitScopes.length ? []
      : this.scopeBatches(gitScopes).filter(pathspecs => this.walksUntracked(pathspecs));
    const entries = (await Promise.all(batches.map(async (pathspecs) => await this.run([
      "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", ...pathspecs,
    ], process.env, signal)))).flatMap(parseNullPaths);
    const files = entries.filter(entry => !entry.endsWith("/"));
    const folders = filterPathsByScopes(entries.filter(entry => entry.endsWith("/")).map(entry => entry.slice(0, -1)), gitScopes);
    const tooMany = (stoppedAt: string) => new Error(`includeIgnored roots hold more than ${limit} ignored files (stopped at ${stoppedAt}). `
      + "Narrow roots to the ignored files or folders you mean.");
    if (files.length > limit) throw tooMany(files[limit]!);
    let walked;
    try {
      walked = await listBoundaryFiles(this.root, [...ignoredScopes, ...folders], { limit: limit - files.length, signal });
    } catch (error) {
      if (error instanceof BoundaryWalkLimitError) throw tooMany(error.path);
      throw error;
    }
    // Force-added files inside ignored folders are tracked, never ignored.
    const tracked = new Set(ignoredScopes.length
      ? parseNullPaths(await this.run(["ls-files", "-z", "--cached", ...this.scopePathspecs(ignoredScopes)], process.env, signal))
      : []);
    const candidates = [...new Set([...files, ...walked.map(file => file.path).filter(filePath => !tracked.has(filePath))])]
      .sort((left, right) => left.localeCompare(right));
    return filterPathsByScopes(candidates, scopes);
  }

  /** Scopes Git's ignore patterns exclude, regardless of the index; Git's own ignored walk cannot start inside them. */
  private async listPatternIgnoredScopes(scopes: readonly string[], signal?: AbortSignal) {
    const candidates = scopes.filter(scope => scope && scope !== ".");
    if (!candidates.length) return [];
    return await this.checkIgnored(candidates, { index: false, env: process.env, ...signal ? { signal } : {} });
  }

  /** Whether every commit is reachable from `descendant`, in one walk; unreadable commits are never proven reachable. */
  async allAncestors(commits: readonly string[], descendant: string) {
    if (!commits.length) return true;
    try {
      return !(await this.run(["rev-list", "--max-count=1", ...commits, "--not", descendant])).trim();
    } catch (error) {
      // A missing commit (rewritten or pruned history) fails the walk exactly like `merge-base --is-ancestor` did.
      if (error instanceof Error && /bad revision|unknown revision|bad object/iu.test(error.message)) return false;
      throw error;
    }
  }

  async createCommitFromTree(
    tree: string,
    parent: string | string[] | null,
    message: string,
    /** Supplied actor fields override Git's defaults; omitted ones keep them. */
    identity?: Partial<Omit<GitCommitIdentity, "message" | "parents" | "signed" | "tree">>,
  ) {
    const parents = parent === null ? [] : Array.isArray(parent) ? parent : [parent];
    const written = await GitObjectReadSession.run(async () => await this.objects.writeCommit(tree, parents, message, identity));
    if (written) return written;
    const overrides = identity ? Object.fromEntries(Object.entries({
      GIT_AUTHOR_DATE: identity.authorDate,
      GIT_AUTHOR_EMAIL: identity.authorEmail,
      GIT_AUTHOR_NAME: identity.authorName,
      GIT_COMMITTER_DATE: identity.committerDate,
      GIT_COMMITTER_EMAIL: identity.committerEmail,
      GIT_COMMITTER_NAME: identity.committerName,
    }).filter(([, value]) => value !== undefined)) : {};
    const env = identity ? { ...process.env, ...overrides } : process.env;
    return (await this.runWithInput([
      "commit-tree", tree, "--no-gpg-sign", ...parents.flatMap((candidate) => ["-p", candidate]), "-F", "-",
    ], message, env)).trim();
  }

  /** Lets Git validate and canonicalise supplied actor fields; unsupplied fields are omitted from the result. */
  async normalizeCommitActor(kind: "author" | "committer", actor: { date?: string; email?: string; name?: string }) {
    const prefix = kind === "author" ? "GIT_AUTHOR" : "GIT_COMMITTER";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      [`${prefix}_EMAIL`]: actor.email ?? "workbench@localhost",
      [`${prefix}_NAME`]: actor.name ?? "workbench",
    };
    if (actor.date === undefined) delete env[`${prefix}_DATE`];
    else env[`${prefix}_DATE`] = actor.date;
    const output = await this.run(["var", `${prefix}_IDENT`], env);
    const parsed = parseCommitActor(output.trim(), kind);
    return {
      ...(actor.date === undefined ? {} : { date: parsed.date }),
      ...(actor.email === undefined ? {} : { email: parsed.email }),
      ...(actor.name === undefined ? {} : { name: parsed.name }),
    };
  }

  /** First-parent commits in a Git revision range such as `base..tip`, oldest first. */
  async listFirstParentRange(range: string) {
    if (!range.includes("..") || range.startsWith("-")) throw new Error(`Invalid commit range: ${range}`);
    return (await this.run(["rev-list", "--reverse", "--first-parent", range, "--"]))
      .split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
  }

  /** Clean three-way merge tree; any conflict rejects, naming its paths. */
  async mergeTree(base: string, left: string, right: string) {
    const merged = await this.mergeWorktreeTrees(base, left, right);
    if (merged.conflictedPaths.length || merged.unsupportedConflictTypes.length) {
      throw new Error(`Commit rewrite conflicts in ${merged.conflictedPaths.join(", ") || "unlisted paths"} while merging changes after ${base}.`);
    }
    return merged.tree;
  }

  /**
   * `favorCurrent` resolves overlapping text hunks to `current` while still taking `stashed`'s other hunks. `renames: false`
   * merges each path on its own, without file or directory rename detection.
   */
  async mergeWorktreeTrees(
    baseTreeish: string | null,
    currentTreeish: string | null,
    stashedTreeish: string,
    { favorCurrent = false, renames = true }: { favorCurrent?: boolean; renames?: boolean } = {},
  ): Promise<GitWorktreeMergeResult> {
    const [base, current, stashed] = await Promise.all([
      this.resolveTree(baseTreeish),
      this.resolveTree(currentTreeish),
      this.resolveTree(stashedTreeish),
    ]);
    const result = await this.runWithInputResult([
      ...mergeTreeArgs({ favorCurrent, renames }), `--merge-base=${base}`, current, stashed,
    ], "", mergeTreeEnvironment(), [0, 1]);
    return parseMergeTreeOutput(result.stdout, result.exitCode === 0);
  }

  /**
   * `mergeWorktreeTrees` with fixed options for a chain of merges, answered one at a time by one Git process; close it
   * once done, since it holds a Git process slot until then.
   */
  async openTreeMerges(options: GitMergeTreeOptions) {
    const session = await GitMergeTreeSession.open(this.root, processEnvironment(this.root, mergeTreeEnvironment()), options);
    return {
      merge: async (baseTreeish: string | null, currentTreeish: string | null, stashedTreeish: string) => {
        const [base, current, stashed] = await Promise.all([
          this.resolveTree(baseTreeish), this.resolveTree(currentTreeish), this.resolveTree(stashedTreeish),
        ]);
        return await session.merge(base, current, stashed);
      },
      close: async () => await session.close(),
    };
  }

  /** `target` through `head` along first parents; the walk stops at the target's parents instead of the root. */
  async firstParentRange(target: string, head: string) {
    const { parents } = await this.readCommit(target);
    const commits = (await this.run(["rev-list", "--reverse", "--first-parent", head, ...parents.length ? ["--not", ...parents] : [], "--"]))
      .split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
    if (commits[0] !== target) throw new Error("Amend target is not on the current branch's first-parent chain.");
    return commits;
  }

  /** Refs under the namespaces with their values and object types; shared within an operation until it publishes refs. */
  async listRefsWithValues(...namespaces: string[]) {
    return [...await GitObjectReadSession.memo(`${this.refMemoPrefix()}list:${namespaces.join("\0")}`, () => this.readRefsWithValues(namespaces))];
  }

  private async readRefsWithValues(namespaces: readonly string[]) {
    const virtual = (await Promise.all(namespaces.map(async namespace => await this.virtualRefs(namespace)))).flat();
    // No namespace lists every ref.
    const real = this.realRefNamespaces(namespaces);
    return [...real.length || !namespaces.length ? await this.readRealRefsWithValues(real) : [], ...virtual];
  }

  private async readRealRefsWithValues(namespaces: readonly string[]) {
    const output = await this.runWithInput(
      ["for-each-ref", "--stdin", "--format=%(refname)%00%(objectname)"],
      namespaces.length ? `${namespaces.join("\n")}\n` : "",
    );
    const refs = output.split(/\r?\n/u).filter(Boolean).map((line) => {
      const [ref = "", value = ""] = line.split("\0");
      return { ref, value };
    });
    const values = [...new Set(refs.map(({ value }) => value).filter(Boolean))];
    if (!values.length) return [];
    const objects = await GitObjectReadSession.read(this.root, values, "info");
    const types = new Map(values.map((value, index) => [value, objects[index]?.type ?? "missing"]));
    return refs.map(({ ref, value }) => ({ objectType: types.get(value) ?? "missing", ref, value }));
  }

  async listChangedPaths(from: string | null, to: string | null, paths: string[], signal?: AbortSignal) {
    return await this.listTreeChanges(from, to, paths, signal);
  }

  async listAllChangedPaths(from: string | null, to: string | null, signal?: AbortSignal) {
    return await this.listTreeChanges(from, to, [], signal);
  }

  /** Tree-to-tree changes, read in-process through the operation's object reader and pruned to `scopes`. */
  private async listTreeChanges(from: string | null, to: string | null, scopes: readonly string[], signal?: AbortSignal) {
    return await GitObjectReadSession.run(async () => {
      const [fromTree, toTree] = await Promise.all([this.resolveTree(from), this.resolveTree(to)]);
      signal?.throwIfAborted();
      const changed = await this.trees.changedPaths(fromTree, toTree, scopes.includes(".") ? [] : scopes);
      signal?.throwIfAborted();
      return filterPathsByScopes(changed, scopes).sort((left, right) => left.localeCompare(right));
    });
  }

  async listPathsModifiedSince(paths: readonly string[], modifiedSince: number) {
    if (!Number.isFinite(modifiedSince) || modifiedSince < 0) {
      throw new Error("Git workspace dirt timestamp must be a finite non-negative number.");
    }
    const matches = await Promise.all(paths.map(async (candidate) => {
      try {
        const stats = await fs.lstat(this.resolvePath(candidate));
        return stats.mtimeMs >= modifiedSince ? candidate : null;
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
        throw error;
      }
    }));
    return matches.filter((candidate): candidate is string => candidate !== null);
  }

  async listFirstParentCommitPathChanges(fromExclusive: string | null, toInclusive: string | null, paths: string[]): Promise<GitCommitPathChange[]> {
    if (fromExclusive === toInclusive || !toInclusive || !paths.length) return [];
    const commits = (await this.run([
      "rev-list", "--reverse", "--first-parent", fromExclusive ? `${fromExclusive}..${toInclusive}` : toInclusive,
    ])).split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
    const batch = await this.readCommits(commits);
    return (await Promise.all(commits.map(async (commit): Promise<GitCommitPathChange | null> => {
      const identity = batch.commits.get(commit);
      if (!identity) throw new Error(batch.errors.get(commit) ?? `Unable to read commit metadata for ${commit}.`);
      const parent = identity.parents[0] ?? null;
      const changedPaths = await this.listChangedPaths(parent, commit, paths);
      if (!changedPaths.length) return null;
      return {
        changedPaths,
        commit,
        subject: identity.message.split(/\r?\n/u, 1)[0]?.trim() ?? "",
      };
    }))).filter((change): change is GitCommitPathChange => change !== null);
  }

  async classifyHeadMovement(
    ancestryBaseCommit: string | null,
    paths: string[],
    contentBaseline = ancestryBaseCommit,
    knownCurrentHead?: string | null,
  ): Promise<GitHeadMovement> {
    const currentHead = knownCurrentHead === undefined ? await this.headOrNull() : knownCurrentHead;
    if (currentHead === ancestryBaseCommit) {
      return {
        changedPaths: contentBaseline === currentHead ? [] : await this.listChangedPaths(contentBaseline, currentHead, paths),
        currentHead,
        kind: "same",
      };
    }
    if (currentHead === null) return { changedPaths: [], currentHead, kind: "incompatible" };
    if (ancestryBaseCommit !== null) {
      const range = `${currentHead}..${ancestryBaseCommit}`;
      const readDiverged = async () => Boolean((await this.run(["rev-list", "--max-count=1", range])).trim());
      const diverged = isFullGitObjectId(currentHead) && isFullGitObjectId(ancestryBaseCommit)
        ? await commitsOnlyOnBase.remember(`${this.root}\0${range}`, readDiverged)
        : await readDiverged();
      if (diverged) return { changedPaths: [], currentHead, kind: "incompatible" };
    }
    return {
      changedPaths: await this.listChangedPaths(contentBaseline, currentHead, paths),
      currentHead,
      kind: "fast-forward",
    };
  }

  /** Per-file changes with patches; plain --patch gives binary files Git's header-only stub, never a base85 payload. */
  async buildFileChanges(from: string | null, to: string, paths: string[], signal?: AbortSignal) {
    const base = await this.contentBase(from);
    const changedPaths = await this.listChangedPaths(base, to, paths, signal);
    const limit = gitProcessLimit();
    const changes = (await Promise.all(this.pathspecBatches(changedPaths).map(async batch => (
      await this.diffPatchBatch(base, to, batch, limit, signal)
    )))).flat();
    return changes.sort((left, right) => left.path.localeCompare(right.path));
  }

  /** Per-file totals without patches, for durable summaries; scoped like `buildFileChanges`. */
  async buildChangeTotals(from: string | null, to: string, paths: string[], signal?: AbortSignal) {
    if (!paths.length) return [];
    const base = await this.contentBase(from);
    const allChanged = await this.listAllChangedPaths(base, to, signal);
    const changedPaths = filterPathsByScopes(allChanged, paths);
    if (!changedPaths.length) return [];
    const limit = gitProcessLimit();
    const sorted = (totals: ReturnType<typeof parseGitChangeTotalsOutput>) => totals.sort((left, right) => left.path.localeCompare(right.path));
    // Asking for every change needs no pathspecs, which spares Git matching thousands of them against both trees.
    if (changedPaths.length === allChanged.length) {
      try {
        const all = async () => sorted(await this.diffTotalsBatch(base, to, [], limit, signal));
        return base && isFullGitObjectId(base) && isFullGitObjectId(to)
          ? [...await fullChangeTotals.remember(`${this.root}\0${base}\0${to}`, all)]
          : await all();
      } catch (error) {
        if (!isStdoutCapacityError(error)) throw error;
      }
    }
    return sorted((await Promise.all(this.pathspecBatches(changedPaths).map(async batch => (
      await this.diffTotalsBatch(base, to, batch, limit, signal)
    )))).flat());
  }

  /** `buildFileChanges` without patch text (`diff` is empty), for callers that only show which files changed and by how much. */
  async buildFileChangeSummaries(from: string | null, to: string, paths: string[], signal?: AbortSignal): Promise<GitCheckpointFileChange[]> {
    return (await this.buildChangeTotals(from, to, paths, signal)).map(({ additions, deletions, kind, path: filePath }) => ({
      additions, deletions, diff: "",
      kind: kind === "add" ? { type: "add" } : kind === "delete" ? { type: "delete" } : { move_path: null, type: "update" },
      path: filePath,
    }));
  }

  /** Exact changed files grouped so each Git invocation's literal pathspecs stay inside the command-line budget. */
  private pathspecBatches(changedPaths: readonly string[]) {
    const batches: string[][] = [];
    let current: string[] = [];
    let size = 0;
    for (const filePath of changedPaths) {
      const length = this.literalPathspec(filePath).length + 1;
      if (current.length && size + length > PATHSPEC_ARGUMENT_BUDGET) {
        batches.push(current);
        current = [];
        size = 0;
      }
      current.push(filePath);
      size += length;
    }
    if (current.length) batches.push(current);
    return batches;
  }

  private async diffTotalsBatch(
    from: string, to: string, batch: string[], limit: GitProcessLimit, signal?: AbortSignal,
  ): Promise<ReturnType<typeof parseGitChangeTotalsOutput>> {
    try {
      return parseGitChangeTotalsOutput(await limit(() => this.run([
        "diff", "--raw", "--numstat", "-z", "--no-renames", from, to, "--", ...batch.map(filePath => this.literalPathspec(filePath)),
      ], process.env, signal)));
    } catch (error) {
      if (!isStdoutCapacityError(error) || batch.length < 2) throw error;
      const [left, right] = halves(batch);
      return [...await this.diffTotalsBatch(from, to, left, limit, signal), ...await this.diffTotalsBatch(from, to, right, limit, signal)];
    }
  }

  /** One batch's patches; overflowing output splits the batch, and gitlinks inspect their files singly. */
  private async diffPatchBatch(
    from: string, to: string, batch: string[], limit: GitProcessLimit, signal?: AbortSignal,
  ): Promise<GitCheckpointFileChange[]> {
    let output: string;
    try {
      output = await limit(() => this.run([
        "diff", "--raw", "--numstat", "--patch", "-z", "--no-renames", from, to,
        "--", ...batch.map(filePath => this.literalPathspec(filePath)),
      ], process.env, signal));
    } catch (error) {
      if (!isStdoutCapacityError(error)) throw error;
      if (batch.length < 2) return [await this.inspectFileChange(from, to, batch[0], limit, signal)];
      const [left, right] = halves(batch);
      return [...await this.diffPatchBatch(from, to, left, limit, signal), ...await this.diffPatchBatch(from, to, right, limit, signal)];
    }
    const parsed = parseGitFileChangeOutput(output);
    if (parsed.kind === "changes") return parsed.changes;
    // Expanded submodule patches can nest headers, so each file in the batch reads on its own.
    return await Promise.all(parsed.paths.map(async filePath => await this.inspectFileChange(from, to, filePath, limit, signal)));
  }

  private async inspectFileChange(
    from: string, to: string, filePath: string, limit: GitProcessLimit, signal?: AbortSignal,
  ): Promise<GitCheckpointFileChange> {
    const inspected = await limit(() => this.run([
      "diff", "--raw", "--numstat", "--patch", "--no-renames", from, to, "--", this.literalPathspec(filePath),
    ], process.env, signal));
    const patchOffset = inspected.indexOf("diff --git ");
    if (patchOffset < 0) throw new Error(`Git did not return a patch for changed path ${filePath}.`);
    const metadata = inspected.slice(0, patchOffset);
    const status = /^:[0-7]{6} [0-7]{6} [a-f0-9]+ [a-f0-9]+ ([A-Z])/mu.exec(metadata)?.[1] ?? "";
    const numstat = /^(\d+|-)\t(\d+|-)\t/mu.exec(metadata);
    if (!status || !numstat) throw new Error(`Git returned invalid change metadata for ${filePath}.`);
    const [, added = "0", deleted = "0"] = numstat;
    return {
      additions: /^\d+$/u.test(added) ? Number(added) : 0,
      deletions: /^\d+$/u.test(deleted) ? Number(deleted) : 0,
      diff: inspected.slice(patchOffset),
      kind: status === "A" ? { type: "add" } : status === "D"
        ? { type: "delete" }
        : { move_path: null, type: "update" },
      path: filePath,
    };
  }

  /** A tree's files, links and gitlinks in `ls-tree -r` order, read in-process; scopes only spare folders outside them. */
  async listTreeFiles(treeish: string, scopes: readonly string[] = []) {
    return await this.trees.files(await this.resolveTree(treeish), scopes);
  }

  async listTreePaths(treeish: string | null, paths?: string[]) {
    const scopes = paths?.length && !paths.includes(".") ? this.normalizePaths(paths) : [];
    const base = await this.contentBase(treeish);
    const all = isFullGitObjectId(base)
      ? await fullTreePaths.remember(`${this.root}\0${base}`, async () => (await this.listTreeFiles(base)).map(file => file.path))
      : parseNullPaths(await this.run(["ls-tree", "-r", "--name-only", "-z", base]));
    return filterPathsByScopes([...all], scopes);
  }

  /** Every real-index writer runs through this: dead writers' locks never need manual removal, live ones are waited out. */
  async writeRealIndex<T>(work: () => Promise<T>) {
    return await GitIndexLock.write(await realIndexPath(this), work);
  }

  async resetMixedPaths(commit: string, paths: string[]) {
    if (!paths.length) return;
    await this.writeRealIndex(async () => await this.runWithInput([
      "reset", "--mixed", "--quiet", "--pathspec-from-file=-", "--pathspec-file-nul", commit,
    ], pathspecInput(paths)));
  }

  /**
   * Tracked paths whose index stat is stale while their filtered content still matches the index. A tool rewriting a
   * file with other line endings under autocrlf changes its size, which Git reports as modified without re-hashing.
   */
  async listStatOnlyDirtyPaths() {
    const statDirty = parseNullPaths(await this.run(["diff-files", "--name-only", "-z"]));
    if (!statDirty.length) return [];
    const changed = new Set(await listWorktreeContentChanges(async (args) => await this.run([...args]), [], { untracked: false }));
    return statDirty.filter(file => !changed.has(file));
  }

  /** Re-record index stat for stat-only dirty paths; their blobs stay identical. */
  async refreshStaleIndexStat() {
    const stale = await this.listStatOnlyDirtyPaths();
    if (!stale.length) return;
    await this.writeRealIndex(async () => await this.runWithInput(["-c", "core.safecrlf=false", "update-index", "-z", "--stdin"], `${stale.join("\0")}\0`));
  }

  /**
   * Move the real index and worktree from one commit's tree to another's, touching only paths that differ.
   * Git refuses before writing when a differing path is dirty or an untracked file would be overwritten; stat-only
   * dirt is refreshed first so it never counts. Never recurses, whatever `submodule.recurse` says: a submodule's HEAD
   * moves only through its own arc.
   */
  async checkoutTreeTransition(from: string, to: string) {
    await this.refreshStaleIndexStat();
    await this.writeRealIndex(async () => await this.run([
      "read-tree", "-m", "-u", "--no-recurse-submodules", this.normalizeCommit(from), this.normalizeCommit(to),
    ]));
  }

  async writeIndexTree() {
    return (await this.writeRealIndex(async () => await this.run(["write-tree"]))).trim();
  }

  async publishRefsAfterIndexNormalization({
    deletes = [],
    expectedStateGeneration,
    indexCommit,
    paths,
    updates,
  }: {
    deletes?: Array<{ oldValue?: string; ref: string }>;
    expectedStateGeneration?: string | null;
    indexCommit: string;
    paths: string[];
    updates: GitRefUpdate[];
  }) {
    const previousIndexTree = await this.writeIndexTree();
    await this.resetMixedPaths(indexCommit, paths);
    try {
      return await this.updateRefs(updates, deletes, { expectedStateGeneration });
    } catch (publicationError) {
      try {
        await this.resetMixedPaths(previousIndexTree, paths);
      } catch (rollbackError) {
        throw new AggregateError(
          [publicationError, rollbackError],
          "Git ref publication failed and the selected index paths could not be restored.", { cause: rollbackError },
        );
      }
      throw publicationError;
    }
  }

  async restorePaths(source: string | null, paths: string[]) {
    if (!paths.length) return;
    const base = await this.contentBase(source);
    // `restore --worktree` still locks the index to refresh restored entries' stat info.
    await this.writeRealIndex(async () => await this.runWithInput([
      "restore", "--source", base, "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul",
    ], pathspecInput(paths)));
  }

  /** Makes exactly `paths` (files or folders) match `source` in the worktree, deleting files it lacks there. */
  async replaceWorktreePaths(source: string | null, paths: string[]) {
    if (!paths.length) return;
    const [present, wanted] = await Promise.all([this.listWorktreePaths(paths), this.listTreePaths(source, paths)]);
    const kept = new GitArcPathSet(wanted);
    await Promise.all(present.filter(value => !kept.covers(value)).map(async value => {
      await fs.rm(this.resolvePath(value), { force: true });
    }));
    await this.restorePaths(source, wanted);
  }

  async restoreWorktree(source: string) {
    await this.writeRealIndex(async () => await this.run(["restore", "--source", source, "--worktree", "--", "."]));
  }

  async remotes() {
    return await GitObjectReadSession.memo(`remotes:${this.root}`, async () => (await this.run(["remote"]))
      .split(/\r?\n/u)
      .map((value) => value.trim())
      .filter(Boolean));
  }

  async fetchRemotes() {
    await this.run(["fetch", "--all", "--prune", "--quiet", "--no-auto-maintenance"]);
  }

  private async readObject(objectish: string) {
    const normalized = String(objectish ?? "").trim();
    const batch = await this.readObjects([normalized]);
    const error = batch.errors.get(normalized);
    if (error) throw new Error(error);
    return batch.objects.get(normalized) ?? null;
  }

  private async readObjects(objectishes: string[]) {
    const requested = [...new Set(objectishes)];
    const objects = new Map<string, GitObject | null>();
    const errors = new Map<string, string>();
    if (!requested.length) return { objects, errors };
    if (requested.some((value) => !value.trim() || /[\r\n]/u.test(value))) {
      throw new Error("A valid Git object expression is required.");
    }
    // Virtual arc refs resolve from the state tree; an absent one reads as missing, as an absent ref does.
    const expressions = await Promise.all(requested.map(async expression => {
      const view = await this.arcStateView(expression);
      return view ? await readVirtualArcRef(view, expression) : expression;
    }));
    const resolved = expressions.map((expression, index) => expression ?? requested[index]!);
    const present = await GitObjectReadSession.read(this.root, resolved.filter((_, index) => expressions[index] !== null));
    let next = 0;
    const results = expressions.map(expression => expression === null ? null : present[next++] ?? null);
    results.forEach((object, index) => {
      objects.set(requested[index]!, object ? {
        contents: object.contents!, objectId: object.objectId, type: object.type,
      } : null);
    });
    return { objects, errors };
  }
}
