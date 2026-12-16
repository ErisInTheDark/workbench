/*
 * Exports:
 * - default GitProcessDocumentStore: keep one thread's process documents out of commits through its own `info/exclude` block,
 *   back them up as a parentless ref chain outside branch history, and restore them from it; documents in the thread's
 *   scratch folder back up and restore through their own chain.
 */
import fs from "node:fs/promises";
import path from "node:path";

import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import { threadStorageRef } from "workbench-shared/workbench/git/git-arc-storage";
import { syncGitInfoExclude } from "../../git";
import GitArcRegistry, { getGitArcLiveClaimPaths, type GitArcIdentity } from "./GitArcRegistry";
import { passthroughGitArcThreadIdentityResolver, type GitArcThreadIdentityResolver } from "./git-arc-thread-identity";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";
import type { GitTreeFile } from "./WorkbenchGitRepository";

const BACKUP_MESSAGE = "workbench process documents backup";
const FILE_MODE = "100644";

export default class GitProcessDocumentStore {
  constructor(
    private readonly repository: WorkbenchGitRepository,
    private readonly resolveThreadIdentity: GitArcThreadIdentityResolver = passthroughGitArcThreadIdentityResolver,
  ) {}

  private relative(paths: readonly string[]) {
    return paths.length ? this.repository.normalizePaths([...paths]) : [];
  }

  /**
   * Each thread owns one block per worktree: linked worktrees share one exclude file, so a shared block would let one's sync wipe
   * another's, and a document two threads list stays hidden until both drop it. Machine repositories have nothing to hide from.
   */
  private async hide(threadId: string, relativePaths: readonly string[]) {
    if (!this.repository.machine) await syncGitInfoExclude(this.repository.root, `process documents ${threadId} ${this.repository.root}`, relativePaths);
  }

  /** `info/exclude` cannot hide tracked files and a claim is a route into a commit, so both refuse rather than quietly stay committable. */
  private async assertListable(relativePaths: readonly string[]) {
    if (this.repository.machine || !relativePaths.length) return;
    const tracked = (await this.repository.run([
      "ls-files", "-z", "--cached", "--", ...relativePaths.map(candidate => this.repository.literalPathspec(candidate)),
    ])).split("\0").filter(Boolean);
    if (tracked.length) throw new Error(`Tracked files cannot be process documents, since Git cannot ignore them: ${tracked.join(", ")}.`);
    const claims = new GitArcPathSet((await new GitArcRegistry(this.repository, this.resolveThreadIdentity).list()).flatMap(getGitArcLiveClaimPaths));
    const claimed = relativePaths.filter(candidate => claims.covers(candidate));
    if (claimed.length) throw new Error(`Claimed files cannot be process documents until released: ${claimed.join(", ")}.`);
  }

  /** The thread's complete list in this repository: replaces its block, so anything left out becomes committable again. */
  async admit({ threadId }: GitArcIdentity, paths: readonly string[]) {
    const relativePaths = this.relative(paths);
    await this.assertListable(relativePaths);
    await this.hide(threadId, relativePaths);
  }

  /** Commits the documents on the previous backup when their contents changed; returns the new commit, or null when nothing changed. */
  async backup({ threadId }: GitArcIdentity, paths: readonly string[]) {
    const relativePaths = this.relative(paths);
    await this.hide(threadId, relativePaths);
    return await this.commit(threadStorageRef(threadId, "process-documents"), relativePaths.map(relativePath => ({
      treePath: relativePath, absolute: this.repository.resolvePath(relativePath),
    })));
  }

  /** Writes the selected documents back from a backup. Paths no longer ignored were unlisted and may hold committed work, so they refuse. */
  async restore({ threadId }: GitArcIdentity, revision: number, paths: readonly string[]) {
    const relativePaths = this.relative(paths);
    return await this.write(threadStorageRef(threadId, "process-documents"), revision, relativePaths.map(relativePath => ({
      treePath: relativePath, absolute: this.repository.resolvePath(relativePath),
    })), this.repository.root, async () => {
      if (this.repository.machine) return;
      const ignored = new Set(await this.repository.listIgnoredPaths(relativePaths));
      const unlisted = relativePaths.filter(candidate => !ignored.has(candidate));
      if (unlisted.length) throw new Error(`Not listed as process documents: ${unlisted.join(", ")}.`);
    });
  }

  /**
   * Documents in the thread's scratch folder sit outside every repository, so nothing hides them; their own chain's tree is
   * relative to the folder, so no project path can collide with them.
   */
  async backupScratch({ threadId }: GitArcIdentity, scratch: string, paths: readonly string[]) {
    return await this.commit(threadStorageRef(threadId, "process-documents-scratch"), scratchFiles(scratch, paths));
  }

  async restoreScratch({ threadId }: GitArcIdentity, scratch: string, revision: number, paths: readonly string[]) {
    const documents = scratchFiles(scratch, paths);
    const restored = await this.write(threadStorageRef(threadId, "process-documents-scratch"), revision, documents, scratch);
    // Tree paths mean nothing outside the chain, so callers see the files' own paths.
    const absolute = documents.map(({ absolute }) => absolute);
    return { ...restored, restoredPaths: absolute, scopePaths: absolute };
  }

  private async commit(ref: string, documents: readonly BackedUpFile[]) {
    const files = new Map<string, GitTreeFile>();
    for (const { absolute, treePath } of documents) {
      const bytes = await fs.readFile(absolute).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (bytes) files.set(treePath, { bytes, mode: FILE_MODE });
    }
    const tip = await this.repository.readRef(ref);
    const tree = await this.repository.writeTreeWithFiles(null, files);
    if (tip ? (await this.repository.readCommit(tip)).tree === tree : !files.size) return null;
    const commit = await this.repository.createCommitFromTree(tree, tip, BACKUP_MESSAGE);
    await this.repository.updateRef(ref, commit, tip);
    return commit;
  }

  /** `admissible` refuses before anything is written, once the backup is known to exist. */
  private async write(ref: string, revision: number, documents: readonly BackedUpFile[], root: string, admissible?: () => Promise<void>) {
    const tip = await this.repository.readRef(ref);
    if (!tip) throw new Error("This thread has no process document backups here.");
    // From the tip's id: with Git arc state on, the backup ref is not one Git can resolve.
    const commit = await this.repository.run(["rev-parse", "-q", "--verify", `${tip}~${revision}^{commit}`]).then(output => output.trim())
      .catch(() => { throw new Error(`This thread has no process document backup ${revision} before its latest.`); });
    await admissible?.();
    const treePaths = documents.map(({ treePath }) => treePath);
    const files = await this.repository.readTreeFiles(commit, treePaths);
    const absent = treePaths.filter(candidate => !files.get(candidate));
    if (absent.length) throw new Error(`Not in that process document backup: ${absent.join(", ")}.`);
    for (const { absolute, treePath } of documents) {
      await fs.mkdir(path.dirname(absolute), { recursive: true });
      await fs.writeFile(absolute, files.get(treePath)!.bytes);
    }
    return {
      checkpointCommit: commit, checkpointRef: ref, intentName: null, repoRoot: root,
      restored: true as const, restoredPaths: treePaths, scopePaths: treePaths,
    };
  }
}

interface BackedUpFile { absolute: string; treePath: string }

function scratchFiles(scratch: string, paths: readonly string[]): BackedUpFile[] {
  return paths.map(candidate => {
    const absolute = path.resolve(scratch, candidate);
    const treePath = path.relative(scratch, absolute).replaceAll("\\", "/");
    if (!treePath || treePath.startsWith("../") || treePath === ".." || path.isAbsolute(treePath)) {
      throw new Error(`Not inside the thread's scratch folder: ${candidate}.`);
    }
    return { absolute, treePath };
  });
}
