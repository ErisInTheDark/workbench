/*
 * Exports:
 * - GitWorktreeEntry: one registered worktree as `wb git worktree list` reports it.
 * - default WorkbenchGitWorktrees: one repository's linked worktrees as the UI and `wb git worktree` change them: opens a
 *   branch in a new one (default `.workbench/worktrees/<branch>`), lists them, says what removing one would lose and
 *   removes it, keeping each containing checkout's `info/exclude` block naming the worktrees inside it.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { comparablePath, isPathInside } from "../../comparable-path";
import { readNestedGitWorktrees, readPopulatedGitSubmodules, syncGitInfoExclude } from "../../git";
import { gitRefusal } from "./git-refusal";
import GitArcRegistry from "./GitArcRegistry";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

const WORKTREE_FOLDER = [".workbench", "worktrees"] as const;
const EXCLUDE_OWNER = "worktrees";

export interface GitWorktreeEntry {
  path: string;
  /** Branch name, or null when detached. */
  branch: string | null;
  head: string | null;
  /** Null when the folder is gone (prunable) or its status cannot be read. */
  dirty: boolean | null;
  locked: boolean;
  prunable: boolean;
}

async function exists(target: string) {
  return await fs.stat(target).then(() => true, () => false);
}

function count(value: number, noun: string) {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

export default class WorkbenchGitWorktrees {
  private constructor(readonly repository: WorkbenchGitRepository) {}

  /** The repository holding `cwd`, through whichever of its worktrees `cwd` lies in. */
  static async open(cwd: string) {
    return new WorkbenchGitWorktrees(await WorkbenchGitRepository.open(cwd));
  }

  static of(repository: WorkbenchGitRepository) {
    return new WorkbenchGitWorktrees(repository);
  }

  /** A free `.workbench/worktrees/<branch>` folder in this checkout. */
  async defaultPath(branch: string) {
    const name = branch.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "") || "worktree";
    let target = path.join(this.repository.root, ...WORKTREE_FOLDER, name);
    for (let suffix = 2; await exists(target); suffix++) target = path.join(this.repository.root, ...WORKTREE_FOLDER, `${name}-${suffix}`);
    return target;
  }

  /** Opens `branch` (new from `from` when `create`) at `target`, which must be absent or empty; resolves its HEAD. */
  async add({ target, branch, create, from }: { target: string; branch: string; create: boolean; from: string | null }) {
    try {
      await this.repository.run(["worktree", "add", "--quiet", ...create ? ["-b", branch, target, ...from ? [from] : []] : [target, branch]]);
    } catch (error) {
      throw new Error(gitRefusal(error, `Could not open ${branch} in a new worktree.`), { cause: error });
    }
    await WorkbenchGitWorktrees.excludeFrom(target);
    return await new WorkbenchGitRepository(target).currentHead();
  }

  async list(): Promise<GitWorktreeEntry[]> {
    const records = (await this.repository.run(["worktree", "list", "--porcelain", "-z"])).split("\0\0").filter(Boolean);
    return await Promise.all(records.map(async (record) => {
      const fields = record.split("\0");
      const value = (name: string) => fields.find(field => field === name || field.startsWith(`${name} `))?.slice(name.length + 1) ?? null;
      const has = (name: string) => fields.some(field => field === name || field.startsWith(`${name} `));
      const worktree = path.resolve(value("worktree")!);
      const branch = value("branch");
      const prunable = has("prunable");
      const dirty = prunable ? null : await new WorkbenchGitRepository(worktree)
        .run(["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]).then(status => Boolean(status.trim()), () => null);
      return {
        path: worktree, branch: branch?.startsWith("refs/heads/") ? branch.slice("refs/heads/".length) : branch,
        head: value("HEAD"), dirty, locked: has("locked"), prunable,
      };
    }));
  }

  /** A linked worktree of this repository at `target`, refused for its main worktree or any other folder. */
  async linked(target: string) {
    const [main, ...linked] = await this.list();
    if (main && comparablePath(main.path) === comparablePath(target)) throw new Error(`${target} is the repository's main worktree.`);
    const found = linked.find(entry => comparablePath(entry.path) === comparablePath(target));
    if (!found) throw new Error(`${target} is not a linked worktree of ${this.repository.root}.`);
    return found;
  }

  /** What removing the linked worktree `entry` would lose, or null; its branch and ignored files are not counted. */
  async removalLoss(entry: GitWorktreeEntry) {
    if (entry.prunable) return null;
    const worktree = new WorkbenchGitRepository(entry.path);
    if ((await worktree.run(["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"])).trim()) {
      return `${entry.path} has uncommitted or untracked files`;
    }
    if (await new GitArcRegistry(worktree).holdsWork()) return `threads hold Workbench arc work in ${entry.path}`;
    if (entry.branch) return null;
    const branchless = Number((await worktree.run(["rev-list", "--count", "HEAD", "--not", "--branches", "--tags", "--remotes"])).trim());
    return branchless ? `${entry.path} holds ${count(branchless, "commit")} no branch, tag or remote holds; branch them first` : null;
  }

  /** Removes `entry`'s folder and registration, keeping its branch. Check `removalLoss` first. */
  async remove(entry: GitWorktreeEntry) {
    await this.repository.run(["worktree", entry.prunable ? "prune" : "remove", ...entry.prunable ? [] : [entry.path]]);
    await WorkbenchGitWorktrees.excludeFrom(entry.path);
  }

  /**
   * Rewrites the `info/exclude` block of the checkout holding `target`'s folder, naming every worktree that checkout's
   * repository or submodules register inside it, outside its submodules' own folders.
   */
  private static async excludeFrom(target: string) {
    let folder = path.dirname(path.resolve(target));
    while (!await exists(folder) && path.dirname(folder) !== folder) folder = path.dirname(folder);
    const containing = await WorkbenchGitRepository.tryOpen(folder);
    if (!containing) return;
    const submodules = (await readPopulatedGitSubmodules(containing.root)).map(({ absolute }) => absolute);
    const inside = (await readNestedGitWorktrees(containing.root)).filter(worktree => isPathInside(worktree, containing.root)
      && comparablePath(worktree) !== comparablePath(containing.root)
      && !submodules.some(submodule => isPathInside(worktree, submodule)));
    await syncGitInfoExclude(containing.root, EXCLUDE_OWNER,
      inside.map(worktree => `${path.relative(containing.root, worktree).replace(/\\/gu, "/")}/`));
  }
}
