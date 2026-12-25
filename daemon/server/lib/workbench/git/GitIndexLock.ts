/*
 * Exports:
 * - default GitIndexLock: remove a Git index lock only when a dead writer provably left it incomplete, and run index
 *   writes that wait out a live writer's lock.
 * - GitIndexLockState: outcome of one orphan check.
 * - GIT_INDEX_LOCK_RETRY_DELAYS_MS: waits between write attempts while another writer holds the lock.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { logProcess } from "workbench-shared/process/process-log";
import fs from "node:fs/promises";

export type GitIndexLockState = "absent" | "complete" | "held" | "removed" | "unverifiable";

/** Editors refresh the index after every worktree write, holding its lock for about as long as `git status` runs. */
export const GIT_INDEX_LOCK_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1600] as const;

/** Handles Windows refuses while a lock is open without sharing or pending deletion. */
const BUSY_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);
const LOCK_EXISTS = /index\.lock'?: File exists/u;

type Wait = (milliseconds: number) => Promise<unknown>;

/**
 * libuv's UV_FS_O_EXLOCK: opens with Windows share mode 0, so it fails with EBUSY while any other handle is open.
 * Node does not expose the constant on Windows, but libuv honours the flag.
 */
const WINDOWS_EXCLUSIVE_OPEN = 0x10000000;
const INDEX_HASHES = [["sha1", 20], ["sha256", 32]] as const;

/** A complete index ends in its content hash, or in zeros when `index.skipHash` is set. */
function isCompleteIndex(bytes: Buffer) {
  if (bytes.length < 12 || bytes.toString("latin1", 0, 4) !== "DIRC") return false;
  const version = bytes.readUInt32BE(4);
  if (version < 2 || version > 4) return false;
  return INDEX_HASHES.some(([algorithm, size]) => {
    if (bytes.length < 12 + size) return false;
    const trailer = bytes.subarray(bytes.length - size);
    return trailer.every(byte => byte === 0)
      || createHash(algorithm).update(bytes.subarray(0, bytes.length - size)).digest().equals(trailer);
  });
}

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

/*
 * Git keeps its lock handle open from O_EXCL creation until the complete index is written; only then may it close the
 * handle (git commit does so before hooks and the editor, then renames later). So on Windows an incomplete lock that
 * nobody holds open can only belong to a writer that died, e.g. one terminated with its job object. Complete locks may
 * belong to a live commit and are never touched; Git cannot distinguish those either.
 */
export default class GitIndexLock {
  static async clearOrphan(indexPath: string): Promise<GitIndexLockState> {
    const lockPath = `${indexPath}.lock`;
    let observed: Buffer;
    try {
      // Shared read: never blocks a live writer or a hook reading the lock as GIT_INDEX_FILE.
      observed = await fs.readFile(lockPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return "absent";
      if (BUSY_CODES.has(String(errorCode(error)))) return "held";
      throw error;
    }
    if (isCompleteIndex(observed)) return "complete";
    if (process.platform !== "win32") return "unverifiable";

    let handle: fs.FileHandle;
    try {
      handle = await fs.open(lockPath, constants.O_RDONLY | WINDOWS_EXCLUSIVE_OPEN);
    } catch (error) {
      if (BUSY_CODES.has(String(errorCode(error)))) return "held";
      if (errorCode(error) === "ENOENT") return "absent";
      throw error;
    }
    let size: number;
    let modifiedAt: number;
    try {
      // A writer may have finished and closed between the shared read and the exclusive open.
      const bytes = await handle.readFile();
      if (isCompleteIndex(bytes)) return "complete";
      ({ size, mtimeMs: modifiedAt } = await handle.stat());
    } finally {
      await handle.close();
    }
    try {
      await fs.unlink(lockPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return "absent";
      // Someone opened it since; the following Git command reports the lock normally.
      if (errorCode(error) === "EBUSY" || errorCode(error) === "EPERM") return "held";
      throw error;
    }
    logProcess({
      source: "GIT", subject: `index lock ${lockPath}`, status: "recovered",
      detail: `removed orphaned ${size}-byte lock, unchanged for ${Math.max(0, Math.round((Date.now() - modifiedAt) / 1000))}s`,
    });
    return "removed";
  }

  /**
   * Runs one real-index write, first clearing orphans. Git takes the index lock before changing anything, so a write
   * refused for a lock another process holds is rerun after a wait; the last refusal keeps Git's own error.
   */
  static async write<T>(
    indexPath: string,
    work: () => Promise<T>,
    { wait = GitIndexLock.pause }: { wait?: Wait } = {},
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      await GitIndexLock.clearOrphan(indexPath);
      try {
        return await work();
      } catch (error) {
        const nextDelay = GIT_INDEX_LOCK_RETRY_DELAYS_MS[attempt];
        if (nextDelay === undefined || !LOCK_EXISTS.test(error instanceof Error ? error.message : String(error))) throw error;
        await wait(nextDelay);
      }
    }
  }

  /** The default wait between write attempts; tests holding a lock on purpose replace it. */
  static readonly pause = async (milliseconds: number) => {
    await delay(milliseconds);
  };
}
