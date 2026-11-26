/*
 * Exports:
 * - default GitWorktreeWriteStamps: one small stamp file per worktree, rewritten whenever a write lease on it is granted, so
 *   arc tree readers in other processes notice claims made after they loaded with one read of an open file.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import { comparablePath } from "../lib/comparable-path";

const TOKEN_BYTES = 16;

export default class GitWorktreeWriteStamps {
  #directoryReady = false;

  constructor(
    private readonly directory: string,
    private readonly log: ProcessLogPort,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  /** The worktree's stamp file, created on first use so readers can open it before any write lands. */
  stampPath(worktreePath: string) {
    const file = this.fileOf(worktreePath);
    if (!fs.existsSync(file)) this.write(file);
    return file;
  }

  /** Changes the worktree's stamp. Write leases call it, so failures are logged rather than thrown. */
  bump(worktreePath: string) {
    this.write(this.fileOf(worktreePath));
  }

  private fileOf(worktreePath: string) {
    const key = comparablePath(worktreePath.trim(), this.platform);
    return path.join(this.directory, `${createHash("sha256").update(key).digest("hex")}.stamp`);
  }

  private write(file: string) {
    try {
      if (!this.#directoryReady) fs.mkdirSync(this.directory, { recursive: true });
      this.#directoryReady = true;
      fs.writeFileSync(file, randomBytes(TOKEN_BYTES).toString("hex"));
    } catch (error) {
      this.log({ source: "GIT", subject: "worktree write stamp", status: "failed", detail: file, error });
    }
  }
}
