/*
 * Exports:
 * - GitIndexRead: runs one Git command against a chosen repository and index, resolving stdout.
 * - listWorktreeContentChanges: worktree paths whose filtered content differs from that index, plus untracked ones on request.
 */

/** Runs Git with the caller's repository, index and pathspec settings; resolves stdout. */
export type GitIndexRead = (args: readonly string[]) => Promise<string>;

function parseNullPaths(output: string) {
  return output.split("\0").filter(Boolean);
}

/**
 * Only stat-dirty files are hashed. `status` trusts a stale index size (a line-ending rewrite under autocrlf) and calls
 * the file modified unhashed; porcelain `diff` re-hashes it through the filters and drops it when its blob is unchanged.
 */
export async function listWorktreeContentChanges(
  read: GitIndexRead,
  pathspecArgs: readonly string[],
  { untracked }: { untracked: boolean },
) {
  const [changed, others] = await Promise.all([
    read([
      "-c", "diff.autoRefreshIndex=true",
      "diff", "--name-only", "-z", "--no-color", "--no-relative", "--ignore-submodules=none", ...pathspecArgs,
    ]),
    untracked ? read(["ls-files", "-z", "--others", "--exclude-standard", "--full-name", ...pathspecArgs]) : "",
  ]);
  return [...new Set([...parseNullPaths(changed), ...parseNullPaths(others)])];
}
