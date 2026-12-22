/*
 * Exports:
 * - copyGitIndex: copy an index file keeping the mtime Git's racy-entry check compares stat against.
 * - default WorktreeSnapshotIndex: one worktree's last snapshot index, kept beside its real index as the stat cache that
 *   spares later snapshots from re-hashing unchanged untracked files, with the tree its entries spell so scoped
 *   snapshots compare it to their base without Git. `forgetAll` drops every worktree's cache in a
 *   repository, since cached entries may name objects pruning deleted.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { logProcess } from "workbench-shared/process/process-log";

const SNAPSHOT_INDEX_NAME = "workbench-snapshot-index";
/** Windows refuses to replace a file another snapshot is still copying; that snapshot's older cache stays valid. */
const SHARING_VIOLATIONS = new Set(["EACCES", "EBUSY", "EPERM"]);

/** Beside the cache: `<index checksum> <tree>`, the tree the cached entries spell. */
const TREE_SUFFIX = ".tree";

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

/** An index file's checksum trailer as hex; null when `index.skipHash` left it zero, so it identifies nothing. */
async function indexChecksum(file: string, length: number) {
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    if (!Number.isInteger(length) || length <= 0 || size < length) return null;
    const trailer = Buffer.alloc(length);
    await handle.read(trailer, 0, length, size - length);
    return trailer.some(byte => byte !== 0) ? trailer.toString("hex") : null;
  } finally {
    await handle.close();
  }
}

async function replaceFile(target: string, content: string) {
  const staged = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(staged, content, "utf8");
    await fs.rename(staged, target);
  } finally {
    await fs.rm(staged, { force: true });
  }
}

/**
 * Git trusts an entry's stat only when the entry is older than the index file, so a copy must not look newer than its
 * content. Stat before copying: a concurrent rewrite then only makes entries look racier, which re-hashes them.
 */
export async function copyGitIndex(source: string, target: string) {
  const { atime, mtime } = await fs.stat(source);
  await fs.copyFile(source, target);
  await fs.utimes(target, atime, mtime);
}

export default class WorktreeSnapshotIndex {
  readonly path: string;

  constructor(realIndexPath: string) {
    this.path = path.join(path.dirname(realIndexPath), SNAPSHOT_INDEX_NAME);
  }

  /** Copies the cache into `target`; false when there is none yet. */
  async seed(target: string) {
    try {
      await copyGitIndex(this.path, target);
      return true;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw error;
    }
  }

  /**
   * Keeps `source`, whose entries are exactly `tree`, as the cache. The tree is recorded beside it under the index's
   * checksum trailer, so a cache another snapshot replaced in between never pairs with it.
   */
  async store(source: string, tree: string) {
    const staged = `${this.path}.${randomUUID()}.tmp`;
    try {
      await copyGitIndex(source, staged);
      const checksum = await indexChecksum(staged, tree.length / 2);
      await fs.rename(staged, this.path);
      if (checksum) await replaceFile(this.treePath, `${checksum} ${tree}\n`);
    } catch (error) {
      await fs.rm(staged, { force: true });
      const code = errorCode(error);
      if (typeof code !== "string" || !SHARING_VIOLATIONS.has(code)) {
        logProcess({ source: "GIT", subject: `snapshot stat cache ${this.path} store`, status: "failed", error });
      }
    }
  }

  /** The tree a seeded copy's entries spell, when the cache recorded it for exactly that index; null otherwise. */
  async tree(seeded: string) {
    const recorded = await fs.readFile(this.treePath, "utf8").catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    const match = recorded ? /^([0-9a-f]+) ([0-9a-f]+)\n$/u.exec(recorded) : null;
    if (!match || match[1]!.length !== match[2]!.length) return null;
    return await indexChecksum(seeded, match[2]!.length / 2) === match[1] ? match[2]! : null;
  }

  async forget() {
    await Promise.all([this.path, this.treePath].map(async file => await fs.rm(file, { force: true })));
  }

  private get treePath() {
    return `${this.path}${TREE_SUFFIX}`;
  }

  /** The main worktree's index sits in the common dir, linked worktrees' under `worktrees/<name>`. */
  static async forgetAll(commonDir: string) {
    let linked: string[];
    try {
      linked = await fs.readdir(path.join(commonDir, "worktrees"));
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      linked = [];
    }
    const directories = [commonDir, ...linked.map(name => path.join(commonDir, "worktrees", name))];
    await Promise.all(directories.flatMap(directory => [SNAPSHOT_INDEX_NAME, `${SNAPSHOT_INDEX_NAME}${TREE_SUFFIX}`]
      .map(async name => await fs.rm(path.join(directory, name), { force: true }))));
  }
}
