/*
 * Exports:
 * - GitPeerCloneRefusedError/GIT_PEER_CLONE_REFUSED: a folder that cannot be copied yet, and the error name callers match.
 * - default WorkbenchGitPeerClone: both sides of copying a checkout into a new folder: open the sender's manifest and
 *   bundle (giving an origin-less repository its portable identity first), and populate a fresh folder from them, or
 *   both at once for a sender on this daemon.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { GitPeerCloneManifestSchema, type GitPeerCloneManifest } from "workbench-shared/workbench/git/git-peer-contracts";
import { readGitProjectMetadata } from "../../git";
import WorkbenchGitPeerTransport from "./WorkbenchGitPeerTransport";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

/** Errors cross reload nodes, so callers recognise this one by name. */
export const GIT_PEER_CLONE_REFUSED = "GitPeerCloneRefusedError";
export class GitPeerCloneRefusedError extends Error {
  override readonly name = GIT_PEER_CLONE_REFUSED;
}

const IDENTITY = "workbench.identity";
const execute = promisify(execFile);

async function configValue(repository: WorkbenchGitRepository, key: string) {
  try { return (await repository.run(["config", "--get", key])).trim() || null; }
  catch { return null; }
}

async function checkedOutBranch(repository: WorkbenchGitRepository) {
  const ref = await repository.symbolicHead();
  return ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

export default class WorkbenchGitPeerClone {
  /**
   * The sender's side. A repository without a network origin gets a fresh `workbench.identity` first, so its copies
   * share one project identity; `identified` says the sender's own identity just changed.
   */
  static async open(repository: WorkbenchGitRepository, signal: AbortSignal) {
    const commit = await repository.headOrNull();
    if (!commit) throw new GitPeerCloneRefusedError("This folder has no commits to copy yet.");
    const branch = await checkedOutBranch(repository);
    const metadata = await readGitProjectMetadata(repository.root, signal);
    const origin = metadata?.origin && !metadata.origin.startsWith("file:") ? metadata.origin : null;
    let identity = metadata?.identity ?? null;
    const identified = !origin && !identity;
    if (identified) {
      identity = randomUUID();
      await repository.run(["config", IDENTITY, identity]);
    }
    const merge = branch && origin && await configValue(repository, `branch.${branch}.remote`) === "origin"
      ? await configValue(repository, `branch.${branch}.merge`) : null;
    const manifest = GitPeerCloneManifestSchema.parse({
      identity, origin,
      objectFormat: (await repository.run(["rev-parse", "--show-object-format"])).trim(),
      head: { branch, commit },
      upstream: merge?.startsWith("refs/heads/") ? merge.slice("refs/heads/".length) : null,
    });
    const { bundle, done } = new WorkbenchGitPeerTransport(repository)
      .streamBundle(["--branches", "--tags", ...origin ? ["--remotes=origin"] : []], signal);
    return { manifest, identified, bundle, done };
  }

  /**
   * The receiver's side: `projectPath` is a new empty folder. Recreates the sender's branches, tags, origin tracking
   * refs, identity, origin and checkout; peer refs, stashes, Workbench refs and uncommitted work never travel.
   */
  static async populate(projectPath: string, manifest: GitPeerCloneManifest, body: Readable, signal: AbortSignal) {
    const { branch, commit } = manifest.head;
    await execute("git", ["init", "--quiet", `--object-format=${manifest.objectFormat}`,
      ...branch ? [`--initial-branch=${branch}`] : [], projectPath], { windowsHide: true, signal, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    const repository = await WorkbenchGitRepository.open(projectPath);
    if (manifest.identity) await repository.run(["config", IDENTITY, manifest.identity]);
    if (manifest.origin) await repository.run(["remote", "add", "origin", manifest.origin]);
    await new WorkbenchGitPeerTransport(repository).fetchBundle(body, [
      "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*",
      ...manifest.origin ? ["+refs/remotes/origin/*:refs/remotes/origin/*", "^refs/remotes/origin/HEAD"] : [],
    ], signal, { updateHead: true });
    if (branch) await repository.run(["reset", "--quiet", "--hard", `refs/heads/${branch}`]);
    else await repository.run(["checkout", "--quiet", "--detach", commit]);
    if (branch && manifest.upstream && await repository.succeeds(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${manifest.upstream}`])) {
      await repository.run(["config", `branch.${branch}.remote`, "origin"]);
      await repository.run(["config", `branch.${branch}.merge`, `refs/heads/${manifest.upstream}`]);
    }
    if ((await repository.run(["rev-parse", "HEAD"])).trim() !== commit) {
      throw new Error("The copied checkout does not match the sender's HEAD.");
    }
  }

  /** Both sides at once, for a sender on this daemon: copies `sender` into the new empty folder `projectPath`. */
  static async copyLocal(sender: WorkbenchGitRepository, projectPath: string, signal: AbortSignal) {
    const cancellation = new AbortController();
    const linked = AbortSignal.any([signal, cancellation.signal]);
    const { manifest, identified, bundle, done } = await WorkbenchGitPeerClone.open(sender, linked);
    try {
      await Promise.all([WorkbenchGitPeerClone.populate(projectPath, manifest, bundle, linked), done]);
    } finally {
      // A receiver that failed early leaves the sender's bundle unread; stop it.
      cancellation.abort();
    }
    return { manifest, identified };
  }
}
