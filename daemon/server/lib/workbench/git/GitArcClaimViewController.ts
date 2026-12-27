/*
 * Exports:
 * - GitArcClaimViewInput: owner and how much of its own work a build view includes.
 * - GitArcHeldContentsInput: an immutable baseline's held paths, optionally with the caller's disk digests.
 * - default GitArcClaimViewController: write the worktree as one owner builds it (every file of other live owners' claims
 *   at HEAD plus the sealed layers the caller builds on, written through one index, reused while its inputs' object
 *   ids are unchanged once Git arc state is on); list just those held paths
 *   and the baseline holding their view bytes without walking the worktree; read those bytes as a checkout writes
 *   them from the shared checkout cache, only where they differ from the caller's disk when it sends digests; list a ref
 *   view's held paths (everywhere the worktree differs from a commit, at that commit); list every registered
 *   owner with what its claims hold; and mirror selected paths of a view, with the submodule views beneath it at their
 *   own paths, into an ignored directory, checking out only
 *   files whose content differs and removing only files its own record says it wrote. A null owner is the base view:
 *   every live owner held at plain HEAD, or with a non-live include at what that include shows in each owner's own
 *   view. All stop once the caller's signal aborts.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "workbench-shared/schema";

import type { GitArcClaimView, GitArcHeldPaths, GitArcViewInclude } from "workbench-shared/workbench/git/checkpoint-contracts";
import { normalizeThreadId } from "workbench-shared/workbench/git/git-arc-storage";
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import { withBulkIo } from "../../bulk-io-lane";
import createKeyedExclusive from "../../keyed-exclusive";
import GitArcRegistry, { getGitArcLiveClaimPaths, type GitArcRegistryEntry } from "./GitArcRegistry";
import GitArcStackController from "./GitArcStackController";
import GitCheckoutCache from "./GitCheckoutCache";
import GitObjectReadSession from "./GitObjectReadSession";
import { GITLINK_MODE } from "./GitTreeObjects";
import WorkbenchGitRepository, { GIT_SYMLINK_MODE } from "./WorkbenchGitRepository";
import { passthroughGitArcThreadIdentityResolver, type GitArcThreadIdentityResolver } from "./git-arc-thread-identity";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
import { gitArcStateEnabled } from "./arc-state/git-arc-state-switch";

export interface GitArcClaimViewInput {
  cwd: string;
  include: GitArcViewInclude;
  /** Aborts once the caller is gone, so abandoned views stop composing. */
  signal?: AbortSignal;
  /** The caller's same-folder parent, whose pending stack a caller with no stack reads through. */
  stackParentThreadId?: string | null;
  /** Null for the base view: every live owner held, at plain HEAD or, by `include`, at its own view's bytes. */
  threadId: string | null;
}

/** Claims an entry holds in every view but its own; inactive plans with no retained arc own nothing yet. */
function heldClaimsOf(entry: GitArcRegistryEntry) {
  return entry.phase === "plan" && !entry.retainedArc ? [] : getGitArcLiveClaimPaths(entry);
}

export interface GitArcHeldContentsInput {
  /** A held-paths read's baseline: immutable, so this runs outside the Git gate. */
  baseline: string;
  /** The caller's disk bytes per held path (sha256 hex, null where absent); only differing or undigested paths are read. */
  diskDigests?: ReadonlyMap<string, string | null>;
  paths: readonly string[];
  repoRoot: string;
  signal?: AbortSignal;
}

interface WantedFile {
  blob: string;
  mode: string;
}

type ComposedView = Awaited<ReturnType<WorkbenchGitRepository["writeTreeWithPathSources"]>>;
/** Recent composed views by their inputs' object ids; immutable, so entries never go stale, only old. */
const COMPOSED_VIEW_LIMIT = 32;
const composedViews = new Map<string, ComposedView>();

function rememberComposedView(key: string, view: ComposedView) {
  composedViews.delete(key);
  composedViews.set(key, view);
  if (composedViews.size > COMPOSED_VIEW_LIMIT) composedViews.delete(composedViews.keys().next().value!);
}

/**
 * The mirror's record of files it wrote (or adopted as identical), so it never lists the directory: builds run inside
 * mirrors and can leave millions of files there. A file whose size and mtime still match skips re-hashing.
 */
const MANIFEST_NAME = ".wb-arc-tree.json";
const ManifestSchema = z.object({
  version: z.literal(1),
  files: z.record(z.string(), z.object({ blob: z.string(), mtimeMs: z.number(), size: z.number() })),
});
type MirroredStat = z.infer<typeof ManifestSchema>["files"][string];

/** One mirror at a time per directory; parallel builds of one owner must not interleave writes. */
const exclusive = createKeyedExclusive();

function isInside(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

type MirroredView = Pick<GitArcClaimView, "repoRoot" | "tree">;

/** A submodule's share of a mirror's scopes: all of it when none or one covers its folder, else those inside; null for none. */
function submoduleScopes(scopes: readonly string[], folder: string) {
  if (!scopes.length || new GitArcPathSet(scopes).covers(folder)) return [];
  const inside = scopes.filter(scope => scope.startsWith(`${folder}/`)).map(scope => scope.slice(folder.length + 1));
  return inside.length ? inside : null;
}

/** The deepest existing ancestor's real path, so symlinked segments cannot escape the repository. */
async function realAncestor(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
    const parent = path.dirname(target);
    if (parent === target) throw error;
    return path.join(await realAncestor(parent), path.basename(target));
  }
}

function blobId(contents: Buffer, algorithm: "sha1" | "sha256") {
  return createHash(algorithm).update(`blob ${contents.length}\0`).update(contents).digest("hex");
}

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? String(error.code) : null;
}

async function lstatOrNull(file: string) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

async function readManifest(file: string) {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return new Map<string, MirroredStat>();
    throw error;
  }
  let parsed: z.infer<typeof ManifestSchema>;
  try {
    parsed = ManifestSchema.parse(JSON.parse(text));
  } catch {
    throw new Error(`The mirror record ${file} is unreadable. Delete it and mirror again; identical files are re-adopted.`);
  }
  return new Map(Object.entries(parsed.files));
}

async function writeManifest(file: string, files: ReadonlyMap<string, MirroredStat>) {
  if (!files.size) {
    await fs.rm(file, { force: true });
    return;
  }
  const temporary = `${file}.tmp`;
  await fs.writeFile(temporary, JSON.stringify({ version: 1, files: Object.fromEntries(files) }));
  await fs.rename(temporary, file);
}

export default class GitArcClaimViewController {
  constructor(
    private readonly resolveThreadIdentity: GitArcThreadIdentityResolver = passthroughGitArcThreadIdentityResolver,
    private readonly checkouts: GitCheckoutCache = GitCheckoutCache.shared,
  ) {}

  /** Build the view from the live worktree and registry; callers hold the repository's read gate around this only. */
  async readClaimView(input: GitArcClaimViewInput): Promise<GitArcClaimView> {
    return await GitObjectReadSession.run(async () => {
      input.signal?.throwIfAborted();
      const repository = await WorkbenchGitRepository.open(input.cwd);
      const [snapshot, { baseline, owners }] = await Promise.all([
        repository.writeWorktreeSnapshot(input.signal),
        this.readOwners(repository, input),
      ]);
      input.signal?.throwIfAborted();
      const compose = async () => await repository.writeTreeWithPathSources(
        snapshot.tree, owners.map(({ claimed }) => ({ paths: claimed, source: baseline })),
      );
      // The composed tree is a pure function of the snapshot, every owner's claims (the state tree) and the baseline, so
      // repeated views of an unchanged worktree reuse it instead of rewriting every held path.
      const state = gitArcStateEnabled() ? (await GitArcStateTransaction.forOperation(repository)).view.tree : null;
      const viewer = input.threadId === null ? "" : normalizeThreadId(input.threadId);
      const key = state ? [repository.root, snapshot.tree, state, baseline, viewer, input.include].join("\0") : null;
      const cached = key ? composedViews.get(key) : undefined;
      // Unreferenced trees expire under object maintenance, so a reused tree must still exist.
      const reusable = cached && (await GitObjectReadSession.read(repository.root, [cached.tree], "info"))[0];
      const composed = reusable ? cached : await compose();
      if (key) rememberComposedView(key, composed);
      const { changedPaths, tree } = composed;
      const held = await this.heldFiles(repository, baseline, owners, changedPaths.flat());
      return { head: snapshot.head, held, repoRoot: repository.root, tree };
    });
  }

  /**
   * The view's held paths without composing it or walking the worktree: claims name files, so a claim outside the
   * baseline is a new file exactly when it exists on disk unignored.
   */
  async readHeldPaths(input: GitArcClaimViewInput): Promise<GitArcHeldPaths> {
    return await GitObjectReadSession.run(async () => {
      input.signal?.throwIfAborted();
      const repository = await WorkbenchGitRepository.open(input.cwd);
      const { baseline, head, owners } = await this.readOwners(repository, input);
      input.signal?.throwIfAborted();
      const held = await this.heldFiles(repository, baseline, owners, null);
      return { baseline: await repository.resolveTree(baseline), head, held, repoRoot: repository.root };
    });
  }

  /**
   * Held paths' bytes in the baseline (null where it lacks them). With digests, only paths whose bytes differ from the
   * caller's disk, or that it did not digest; it holds its own disk bytes for the rest.
   */
  async readHeldContents(input: GitArcHeldContentsInput): Promise<Map<string, Buffer | null>> {
    if (!input.paths.length) return new Map();
    return await GitObjectReadSession.run(async () => {
      input.signal?.throwIfAborted();
      const repository = await WorkbenchGitRepository.open(input.repoRoot);
      const { diskDigests } = input;
      let paths = input.paths;
      if (diskDigests) {
        const digests = await this.checkouts.readDigests(repository, input.baseline, paths, input.signal);
        paths = paths.filter(relative => !diskDigests.has(relative) || diskDigests.get(relative) !== digests.get(relative));
      }
      return await this.checkouts.readBytes(repository, input.baseline, paths, input.signal);
    });
  }

  /**
   * A claim announces intent to edit, so clean claims hold too: builds reading disk must not see edits made after this
   * read. Claims with no file yet are planned new files; links and empty folders exist on disk and stay readable there.
   * `changed` (a composed view's changes from the baseline) names the new files; without it, present unignored claims
   * outside the baseline are.
   */
  private async heldFiles(
    repository: WorkbenchGitRepository,
    baseline: string | null,
    owners: ReadonlyArray<{ claimed: string[]; threadId: string }>,
    changed: readonly string[] | null,
  ) {
    const claimed = [...new Set(owners.flatMap(({ claimed }) => claimed))];
    if (!claimed.length) return [];
    const known = new GitArcPathSet([...await repository.listTreePaths(baseline, claimed), ...changed ?? []]);
    const outside = claimed.filter(claim => !known.overlaps(claim));
    const stats = await Promise.all(outside.map(async claim => await withBulkIo(async () => await lstatOrNull(repository.resolvePath(claim)))));
    const present = stats.map(stat => stat !== null);
    // Folders (an empty one claimed by name) stay readable on disk; only files can be new.
    const existing = outside.filter((_claim, index) => stats[index] && !stats[index].isDirectory());
    const ignored = changed || !existing.length ? null : new Set(await repository.listIgnoredUntrackedPaths(existing));
    const files = [
      ...known.values(),
      ...ignored ? existing.filter(claim => !ignored.has(claim)) : [],
      ...outside.filter((_claim, index) => !present[index]),
    ];
    const order = new Map(files.map((file, index) => [file, index]));
    const fileSet = new GitArcPathSet(files);
    return owners.flatMap(({ claimed: scopes, threadId }) => {
      const scope = new GitArcPathSet(scopes);
      const paths = [...new Set(scopes.flatMap(claim => fileSet.overlapping(claim)))]
        .filter(file => scope.covers(file))
        .sort((left, right) => order.get(left)! - order.get(right)!);
      return paths.length ? [{ paths, threadId }] : [];
    });
  }

  /**
   * The worktree as `ref`'s commit has it: every path where the worktree's files (untracked unignored ones included)
   * differ from that commit is held, its baseline the commit's tree; ignored files are not the commit's to say.
   */
  async readRefHeldPaths(input: { cwd: string; ref: string; signal?: AbortSignal }): Promise<GitArcHeldPaths> {
    return await GitObjectReadSession.run(async () => {
      input.signal?.throwIfAborted();
      const repository = await WorkbenchGitRepository.open(input.cwd);
      const commit = await repository.resolveRevision(input.ref);
      if (!commit) throw new Error(`Git ref ${JSON.stringify(input.ref)} does not name a commit.`);
      const snapshot = await repository.writeWorktreeSnapshot(input.signal);
      const paths = await repository.listAllChangedPaths(commit, snapshot.tree, input.signal);
      return {
        baseline: await repository.resolveTree(commit),
        head: snapshot.head,
        held: paths.length ? [{ paths, threadId: null }] : [],
        repoRoot: repository.root,
      };
    });
  }

  /** Every registered owner with its intent and how many files its live claims hold back from other views (0 without claims). */
  async listViews(input: { cwd: string; signal?: AbortSignal }) {
    return await GitObjectReadSession.run(async () => {
      input.signal?.throwIfAborted();
      const repository = await WorkbenchGitRepository.open(input.cwd);
      const [head, entries] = await Promise.all([
        repository.headOrNull(),
        new GitArcRegistry(repository, this.resolveThreadIdentity).list(),
      ]);
      const owners = entries.map(entry => ({ claimed: heldClaimsOf(entry), intent: entry.intentName || null, threadId: entry.threadId }));
      input.signal?.throwIfAborted();
      const held = new Map((await this.heldFiles(repository, head, owners, null)).map(({ paths, threadId }) => [threadId, paths.length]));
      return owners.map(({ intent, threadId }) => ({ heldPaths: held.get(threadId) ?? 0, intent, threadId }));
    });
  }

  /**
   * Other live owners, and the caller's unless its live work is included, with the caller's baseline they are held at;
   * including proposed work lays its unsealed pending proposals onto that baseline. With no caller, a non-live include
   * holds each owner's claims at what that include shows in its own view.
   */
  private async readOwners(repository: WorkbenchGitRepository, input: GitArcClaimViewInput) {
    const caller = input.threadId === null ? null : normalizeThreadId(input.threadId);
    const [head, entries] = await Promise.all([
      repository.headOrNull(),
      new GitArcRegistry(repository, this.resolveThreadIdentity).list(),
    ]);
    const isCaller = (entry: GitArcRegistryEntry) => entry.threadId === caller;
    const holders = entries.flatMap((entry) => {
      const claimed = heldClaimsOf(entry);
      return claimed.length && (input.include !== "live" || !isCaller(entry)) ? [{ claimed, entry }] : [];
    });
    const owners = holders.map(({ claimed, entry }) => ({ claimed, threadId: entry.threadId }));
    const stack = new GitArcStackController(repository, this.resolveThreadIdentity);
    if (caller === null) {
      if (input.include === "live") return { baseline: head, head, owners };
      // Claims, sealed guards included, are exclusive, so owners' sources never overlap and one tree holds them all.
      const sources = await Promise.all(holders.map(async ({ claimed, entry }) => ({
        paths: claimed, source: await this.includedTree(stack, input.include, entry, await stack.sealedBaseline(entry, head) ?? head),
      })));
      return { baseline: (await repository.writeTreeWithPathSources(head, sources)).tree, head, owners };
    }
    const entry = entries.find(isCaller);
    const sealed = await this.callerBaseline(repository, input, entry, head);
    return { baseline: await this.includedTree(stack, input.include, entry, sealed), head, owners };
  }

  /** An owner's sealed baseline, with its unsealed pending proposals laid on when proposed work is included. */
  private async includedTree(stack: GitArcStackController, include: GitArcViewInclude, entry: GitArcRegistryEntry | undefined, sealed: string | null) {
    return include === "proposed" && entry ? await stack.representedTree(sealed, await stack.unsealedProposals(entry)) : sealed;
  }

  /**
   * HEAD with the sealed layers the caller builds on (its own, or a parent's) whatever its lifecycle phase, else plain
   * HEAD. Other owners' layers never shape it: their sealed work is theirs until the caller's stack contains it.
   */
  private async callerBaseline(repository: WorkbenchGitRepository, input: GitArcClaimViewInput, entry: GitArcRegistryEntry | undefined, head: string | null) {
    const stack = new GitArcStackController(repository, this.resolveThreadIdentity);
    const inherited = await stack.viewTip(entry, input.stackParentThreadId);
    if (inherited) return await stack.sealedTree(head, inherited);
    return await stack.sealedBaseline(entry, head) ?? head;
  }

  /**
   * Mirror view trees' `paths` into an ignored directory: the first view's repository holds it, and each later view is
   * a submodule beneath that repository, mirrored at its own path with the paths inside it. Trees are immutable and the
   * directory is outside Git's reach, so this runs after the read gate is released; mirrors into one directory still
   * run one at a time. Resolves each view's counts in order.
   */
  async mirrorClaimViews(input: { into: string; paths: string[]; signal?: AbortSignal; views: readonly [MirroredView, ...MirroredView[]] }) {
    return await GitObjectReadSession.run(async () => {
      input.signal?.throwIfAborted();
      const [holding, ...submodules] = input.views;
      const repository = await WorkbenchGitRepository.open(holding.repoRoot);
      const mirror = await this.resolveMirror(repository, input.into);
      const scopes = input.paths.length ? repository.normalizePaths(input.paths) : [];
      const key = process.platform === "win32" ? mirror.toLowerCase() : mirror;
      return await exclusive(key, async () => {
        const counts = [await this.mirror(repository, holding.tree, mirror, scopes, input.signal)];
        for (const view of submodules) {
          if (!isInside(repository.root, view.repoRoot)) throw new Error(`${view.repoRoot} is not a submodule beneath ${repository.root}.`);
          const folder = path.relative(repository.root, view.repoRoot).replace(/\\/gu, "/");
          const share = submoduleScopes(scopes, folder);
          counts.push(share ? await this.mirror(await WorkbenchGitRepository.open(view.repoRoot), view.tree, path.join(mirror, folder), share, input.signal)
            : { deleted: 0, written: 0 });
        }
        return counts;
      });
    });
  }

  /** Mirrors may only live in ignored, untracked directories inside the repository. */
  private async resolveMirror(repository: WorkbenchGitRepository, into: string) {
    const target = path.resolve(repository.root, into);
    const [realRoot, realTarget] = await Promise.all([fs.realpath(repository.root), realAncestor(target)]);
    if (!isInside(realRoot, realTarget) || !isInside(repository.root, target)) {
      throw new Error("The mirror directory must be inside the repository, below its root.");
    }
    const relative = path.relative(repository.root, target).replace(/\\/g, "/");
    // Probing a child makes Git treat a not-yet-created mirror as a folder, so folder-only patterns match it.
    const probe = `${relative}/wb-arc-tree-probe`;
    if (!(await repository.listIgnoredPaths([probe])).includes(probe)) {
      throw new Error(`The mirror directory ${relative} must be gitignored so mirroring never touches tracked or claimed work.`);
    }
    if ((await repository.run(["ls-files", "-z", "--", repository.literalPathspec(relative)])).length) {
      throw new Error(`The mirror directory ${relative} contains tracked files.`);
    }
    return target;
  }

  /**
   * Make `directory` hold the tree's files under `scopes`, leaving matching files (and their mtimes) alone. Only files
   * the mirror recorded writing are ever removed; anything else there (build output, other scopes' files) stays.
   */
  private async mirror(repository: WorkbenchGitRepository, tree: string, directory: string, scopes: string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const wanted = new Map<string, WantedFile>();
    const scope = new GitArcPathSet(scopes);
    const inScope = (relative: string) => !scopes.length || scope.covers(relative);
    for (const file of await repository.listTreeFiles(tree, scopes)) {
      // Submodule commits have no file content to mirror.
      if (file.mode !== GITLINK_MODE && inScope(file.path)) wanted.set(file.path, { blob: file.id, mode: file.mode });
    }
    signal?.throwIfAborted();
    if (wanted.has(MANIFEST_NAME)) throw new Error(`The view contains ${MANIFEST_NAME}, which mirrors reserve for their own record.`);
    const algorithm = tree.length === 64 ? "sha256" : "sha1";
    await fs.mkdir(directory, { recursive: true });
    const manifestPath = path.join(directory, MANIFEST_NAME);
    const recorded = await readManifest(manifestPath);
    const inBatches = async <T>(items: readonly T[], work: (item: T) => Promise<void>) => {
      for (let offset = 0; offset < items.length; offset += 64) {
        signal?.throwIfAborted();
        await Promise.all(items.slice(offset, offset + 64).map(work));
      }
    };

    // Removals first, so a stale file never blocks a folder the view needs at its path.
    const stale = [...recorded.keys()].filter(relative => inScope(relative) && !wanted.has(relative));
    await inBatches(stale, async (relative) => {
      const file = path.join(directory, relative);
      // Something else replaced the recorded file with a folder; that folder isn't the mirror's to delete.
      if ((await lstatOrNull(file))?.isDirectory() === false) await fs.rm(file, { force: true });
      recorded.delete(relative);
    });
    await this.pruneEmptyParents(directory, stale);

    const outdated: string[] = [];
    await inBatches([...wanted.keys()], async (relative) => {
      const want = wanted.get(relative)!;
      const stat = await lstatOrNull(path.join(directory, relative));
      if (stat?.isFile()) {
        const record = recorded.get(relative);
        if (record && record.size === stat.size && record.mtimeMs === stat.mtimeMs && record.blob === want.blob) return;
        // Unrecorded or edited since: an identical file is adopted as is, so builds keep its mtime.
        if (!record || record.size !== stat.size || record.mtimeMs !== stat.mtimeMs) {
          const blob = blobId(await fs.readFile(path.join(directory, relative)), algorithm);
          if (blob === want.blob) {
            recorded.set(relative, { blob, mtimeMs: stat.mtimeMs, size: stat.size });
            return;
          }
        }
      }
      outdated.push(relative);
    });

    // A symlink or folder in a file's place is replaced, never written through.
    await inBatches(outdated, async (relative) => {
      const file = path.join(directory, relative);
      const existing = await lstatOrNull(file);
      if (existing && !existing.isFile()) await fs.rm(file, { force: true, recursive: true });
    });
    const record = async (relative: string) => {
      const written = await fs.lstat(path.join(directory, relative));
      recorded.set(relative, { blob: wanted.get(relative)!.blob, mtimeMs: written.mtimeMs, size: written.size });
    };
    // Links mirror as plain files holding their target, so a mirror never points outside itself.
    const links = outdated.filter(relative => wanted.get(relative)!.mode === GIT_SYMLINK_MODE);
    const files = outdated.filter(relative => wanted.get(relative)!.mode !== GIT_SYMLINK_MODE);
    try {
      // Git writes regular files straight into the mirror; a partial write is re-adopted by content next time.
      await repository.checkoutInto(tree, directory, files, signal);
      await inBatches(files, record);
      const byPath = await repository.readCheckoutBytes(tree, links, signal);
      for (const relative of links) {
        signal?.throwIfAborted();
        const data = byPath.get(relative);
        if (!data) throw new Error(`Git object ${wanted.get(relative)!.blob} for ${relative} is missing.`);
        const file = path.join(directory, relative);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, data);
        await record(relative);
      }
    } finally {
      // A failed pass still records what it changed; unrecorded leftovers are re-adopted by content next time.
      await writeManifest(manifestPath, recorded);
    }
    return { deleted: stale.length, written: outdated.length };
  }

  /** Remove folders left empty by `removed` files, walking up only from those files, never listing the mirror. */
  private async pruneEmptyParents(directory: string, removed: readonly string[]) {
    const folders = new Set<string>();
    for (const relative of removed) {
      for (let folder = path.posix.dirname(relative); folder !== "."; folder = path.posix.dirname(folder)) folders.add(folder);
    }
    const deepestFirst = [...folders].sort((left, right) => right.split("/").length - left.split("/").length);
    for (const folder of deepestFirst) {
      try {
        await fs.rmdir(path.join(directory, folder));
      } catch (error) {
        // Still holding other files (the mirror's or anyone else's), already gone, or not a folder: leave it.
        if (!["ENOTEMPTY", "EEXIST", "ENOENT", "ENOTDIR"].includes(errorCode(error) ?? "")) throw error;
      }
    }
  }
}
