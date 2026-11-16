/*
 * Exports:
 * - default GitArcPathMerges: rename-free three-way merges for a replay, answered by one long-lived `merge-tree` process
 *   per option set: whole trees, or just the files whose three sides really diverge, merged as small trees holding only
 *   those files at their real paths (so attributes still apply). Close it once the replay is done.
 * - GitArcPathSides: one file's base, current and incoming entries.
 */
import type { GitWorktreeMergeResult } from "./WorkbenchGitRepository";
import GitObjectWriter from "./GitObjectWriter";
import GitTreeObjects, { type GitTreeEdit } from "./GitTreeObjects";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";

export interface GitArcPathSides {
  base: GitTreeEdit;
  ours: GitTreeEdit;
  theirs: GitTreeEdit;
}

type TreeMerges = Awaited<ReturnType<WorkbenchGitRepository["openTreeMerges"]>>;

export default class GitArcPathMerges {
  readonly #sessions = new Map<boolean, Promise<TreeMerges>>();
  /**
   * The small input trees are never referenced by anything published: only the blob ids merged out of them are, so
   * they skip the per-object flush.
   */
  readonly #inputs: GitTreeObjects;

  constructor(private readonly repository: WorkbenchGitRepository) {
    this.#inputs = new GitTreeObjects(repository.root, new GitObjectWriter(repository.root, { durable: false }));
  }

  async mergeTrees(favorCurrent: boolean, base: string, ours: string, theirs: string): Promise<GitWorktreeMergeResult> {
    return await (await this.#session(favorCurrent)).merge(base, ours, theirs);
  }

  /** Merges each file's sides; `entries` holds every file's merged entry, conflicted ones with their markers. */
  async mergeFiles(favorCurrent: boolean, files: ReadonlyMap<string, GitArcPathSides>) {
    const side = async (pick: (sides: GitArcPathSides) => GitTreeEdit) => (
      await this.#inputs.withEdits(null, new Map([...files].map(([file, sides]) => [file, pick(sides)])))
    );
    const [base, ours, theirs] = await Promise.all([side(({ base }) => base), side(({ ours }) => ours), side(({ theirs }) => theirs)]);
    const merged = await this.mergeTrees(favorCurrent, base, ours, theirs);
    return { ...merged, entries: await this.#inputs.entriesAt(merged.tree, [...files.keys()]) };
  }

  async close() {
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.allSettled(sessions.map(async opened => await (await opened).close()));
  }

  #session(favorCurrent: boolean) {
    let session = this.#sessions.get(favorCurrent);
    if (!session) {
      session = this.repository.openTreeMerges({ favorCurrent, renames: false });
      this.#sessions.set(favorCurrent, session);
    }
    return session;
  }
}
