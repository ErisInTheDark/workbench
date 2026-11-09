/*
 * Exports:
 * - copyGitIndex: copy an index file keeping the mtime Git's racy-entry check compares stat against.
 * - default WorktreeSnapshotIndex: one worktree's last snapshot index, kept beside its real index as the stat cache that
 *   spares later snapshots from re-hashing unchanged untracked files.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { dim, yellow } from "workbench-shared/process/terminal-style";

const SNAPSHOT_INDEX_NAME = "workbench-snapshot-index";
/** Windows refuses to replace a file another snapshot is still copying; that snapshot's older cache stays valid. */
const SHARING_VIOLATIONS = new Set(["EACCES", "EBUSY", "EPERM"]);

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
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

  async store(source: string) {
    const staged = `${this.path}.${randomUUID()}.tmp`;
    try {
      await copyGitIndex(source, staged);
      await fs.rename(staged, this.path);
    } catch (error) {
      await fs.rm(staged, { force: true });
      const code = errorCode(error);
      if (typeof code !== "string" || !SHARING_VIOLATIONS.has(code)) {
        console.warn(` GIT snapshot stat cache ${yellow("not stored")} ${
          dim(`(${this.path}: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)})`)}`);
      }
    }
  }

  async forget() {
    await fs.rm(this.path, { force: true });
  }
}
