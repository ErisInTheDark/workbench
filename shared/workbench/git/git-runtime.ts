/*
 * Exports:
 * - GIT_MINIMUM_VERSION: the oldest Git Workbench supports.
 * - GitVersion: read the version from `git version` output, and whether a version meets the minimum.
 * - GitRuntimePlatformSchema/GitRuntimePlatform: the daemon machine's platform as the Git row explains upgrades for it.
 * - GitRuntimeUpgradeSchema/GitRuntimeUpgrade: how this machine's Git can be upgraded for the user, or null when only they can.
 * - GitRuntimeStatusSchema/GitRuntimeStatus: one daemon machine's Git, as settings and the attention pips read it.
 * - GitRuntimeEntrySchema/GitRuntimesSchema/GitRuntimes: every connected daemon's Git status, for the app-wide pips.
 * - gitRuntimeNeedsAttention: whether a status asks the user to fix their Git.
 */
import { z } from "workbench-shared/schema";
import { DaemonIdSchema } from "../identity";

/**
 * Workbench uses the system Git on every platform; 2.49 is the first that flushes each `merge-tree --stdin` answer,
 * which chained merges wait on. NixOS ships 2.50+, but other Linux LTS distros pin older Git (Ubuntu 24.04: 2.43,
 * Debian 12: 2.39); if Workbench needs to support those without a PPA, build and commit our own static (musl) Git
 * like the tray binary, since there is no official portable Linux Git.
 */
export const GIT_MINIMUM_VERSION = "2.49.0";

const VERSION_OUTPUT = /^git version (\S+)/u;

function numbers(version: string) {
  return version.split(".").slice(0, 3).map(part => Number.parseInt(part, 10));
}

export const GitVersion = {
  /** `2.47.1.windows.1` from `git version 2.47.1.windows.1`; null when the output names no version. */
  parse(output: string): string | null {
    return VERSION_OUTPUT.exec(output.trim())?.[1] ?? null;
  },

  /** Compares the numeric major, minor and patch; vendor suffixes such as `.windows.1` never count. */
  supported(version: string): boolean {
    const actual = numbers(version);
    const minimum = numbers(GIT_MINIMUM_VERSION);
    if (actual.some(Number.isNaN)) return false;
    for (const [index, wanted] of minimum.entries()) {
      const have = actual[index] ?? 0;
      if (have !== wanted) return have > wanted;
    }
    return true;
  },
};

export const GitRuntimePlatformSchema = z.enum(["win32", "linux", "darwin"]);
export type GitRuntimePlatform = z.infer<typeof GitRuntimePlatformSchema>;

/** `winget`: Workbench can run `winget upgrade --id Git.Git` on this Windows machine. */
export const GitRuntimeUpgradeSchema = z.enum(["winget"]).nullable();
export type GitRuntimeUpgrade = z.infer<typeof GitRuntimeUpgradeSchema>;

const version = z.string().min(1).max(64);
const platform = GitRuntimePlatformSchema;

export const GitRuntimeStatusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ready"), version }).strict(),
  z.object({ state: z.literal("outdated"), version, platform, upgrade: GitRuntimeUpgradeSchema }).strict(),
  /** An upgrade is running; the installer may be waiting on its administrator prompt. */
  z.object({ state: z.literal("upgrading"), version }).strict(),
  z.object({
    state: z.literal("failed"), version, platform, upgrade: GitRuntimeUpgradeSchema,
    error: z.string().max(512),
  }).strict(),
]);
export type GitRuntimeStatus = z.infer<typeof GitRuntimeStatusSchema>;

export const GitRuntimeEntrySchema = z.object({ daemonId: DaemonIdSchema, status: GitRuntimeStatusSchema }).strict();
export const GitRuntimesSchema = z.array(GitRuntimeEntrySchema).max(64);
export type GitRuntimes = z.infer<typeof GitRuntimesSchema>;

export function gitRuntimeNeedsAttention(status: GitRuntimeStatus) {
  return status.state !== "ready";
}
