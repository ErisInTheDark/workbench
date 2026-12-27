/*
 * Exports:
 * - default WorkbenchGitPeerTransport: one checkout's side of a peer transfer: list held commits, stream a bundle of a
 *   branch's new commits, an arc transfer, a mirror send or any revisions, receive a bundle into the peer's tracking ref
 *   or a send's staging ref (or fetch any refspecs from one), preview directional peer commits, and tell peer tracking
 *   refs from configured remotes.
 * - GitPeerMissingBranchError: the sender has no branch of the requested name.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, pipeline as connect, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { GitPeerAddress, GitPeerCommits, GitPeerCommitsRequest } from "workbench-shared/workbench/git/git-peer-contracts";
import GitObjectReadSession from "./GitObjectReadSession";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

export class GitPeerMissingBranchError extends Error {}

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
const PEER_REF_PREFIX = "refs/remotes/wb-";

function stderrText(chunks: readonly Buffer[]) {
  return Buffer.concat(chunks).toString("utf8").replace(/\p{Cc}/gu, " ").trim().slice(0, 512);
}

export default class WorkbenchGitPeerTransport {
  constructor(private readonly repository: WorkbenchGitRepository) {}

  /** Peer refs live under one remote per peer folder, so two folders on one daemon never share a tracking ref. */
  static trackingRef(peer: GitPeerAddress, branch: string) {
    const folder = createHash("sha256").update(peer.projectId).digest("hex").slice(0, 8);
    return `${PEER_REF_PREFIX}${peer.daemonId}-${folder}/${branch}`;
  }

  /** Whether `ref` tracks a peer folder rather than a configured remote. */
  static isPeerRef(ref: string) {
    return ref.startsWith(PEER_REF_PREFIX);
  }

  /** A received arc transfer waits beside the sender's tracking refs: foreign and immutable until a thread imports it. */
  static arcStagingRef(peer: GitPeerAddress, transferId: string) {
    return WorkbenchGitPeerTransport.trackingRef(peer, `workbench-arc/${transferId}`);
  }

  /** A received mirror send waits beside the sender's tracking refs until this folder applies it. */
  static mirrorStagingRef(peer: GitPeerAddress, sendId: string) {
    return WorkbenchGitPeerTransport.trackingRef(peer, `workbench-mirror/${sendId}`);
  }

  /** Opens a bundle of a transfer `GitArcTransfer.export` named by `sendRef`, without commits the receiver holds. */
  async bundleArc(sendRef: string, haves: readonly string[], signal: AbortSignal) {
    return await this.bundleSend(sendRef, haves, signal, "That arc transfer is not being sent from this folder.");
  }

  /** Fetches a streamed arc transfer bundle into its staging ref; HEAD, branches, the index and the worktree stay untouched. */
  async receiveArc(peer: GitPeerAddress, sendRef: string, transferId: string, body: Readable, signal: AbortSignal) {
    const ref = WorkbenchGitPeerTransport.arcStagingRef(peer, transferId);
    await this.receiveSend(sendRef, ref, body, signal);
    return ref;
  }

  /** Opens a bundle of a mirror send `GitArcMirror` wrote, without commits the receiver holds. */
  async bundleMirror(sendRef: string, haves: readonly string[], signal: AbortSignal) {
    return await this.bundleSend(sendRef, haves, signal, "That mirror send is not being sent from this folder.");
  }

  /** Fetches a streamed mirror send into its staging ref and returns the send commit; nothing else moves. */
  async receiveMirror(peer: GitPeerAddress, sendRef: string, sendId: string, body: Readable, signal: AbortSignal) {
    const ref = WorkbenchGitPeerTransport.mirrorStagingRef(peer, sendId);
    return { ref, commit: await this.receiveSend(sendRef, ref, body, signal) };
  }

  private async bundleSend(sendRef: string, haves: readonly string[], signal: AbortSignal, missing: string) {
    if (!await this.ref(sendRef)) throw new GitPeerMissingBranchError(missing);
    const known: string[] = [];
    for (const commit of haves) if (await this.hasCommit(commit)) known.push(commit);
    return this.streamBundle([sendRef, ...known.length ? ["--not", ...known] : []], signal);
  }

  private async receiveSend(sendRef: string, stagingRef: string, body: Readable, signal: AbortSignal) {
    try {
      await this.fetchBundle(body, [`+${sendRef}:${stagingRef}`], signal);
      const commit = await this.ref(stagingRef);
      if (!commit) throw new Error("The received bundle does not carry the announced transfer.");
      return commit;
    } finally {
      WorkbenchGitRepository.forgetRefFacts(this.repository.root);
    }
  }

  /** Reads Git directly instead of through memoised ref facts: other processes move refs a watch reports. */
  private async ref(name: string) {
    const output = await this.repository.run(["for-each-ref", "--format=%(refname) %(objectname)", name]);
    for (const line of output.split(/\r?\n/u)) {
      const [ref, objectId] = line.trim().split(" ");
      if (ref === name && objectId) return objectId;
    }
    return null;
  }

  async trackingTip(peer: GitPeerAddress, branch: string) {
    return await this.ref(WorkbenchGitPeerTransport.trackingRef(peer, branch));
  }

  private async hasCommit(commit: string) {
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu.test(commit)) return false;
    const [object] = await GitObjectReadSession.read(this.repository.root, [`${commit}^{commit}`], "info");
    return object?.type === "commit";
  }

  private async validBranch(branch: string) {
    if (!await this.repository.succeeds(["check-ref-format", `refs/heads/${branch}`])) throw new Error("Invalid branch name.");
  }

  async haves(peer: GitPeerAddress, branch: string) {
    await this.validBranch(branch);
    const head = await this.head();
    const candidates = [await this.ref(WorkbenchGitPeerTransport.trackingRef(peer, branch)),
      await this.ref(`refs/heads/${branch}`), head];
    return [...new Set(candidates.filter((commit): commit is string => commit !== null))];
  }

  /**
   * Opens a bundle of `branch` without commits the receiver holds. `bundle` is null when the receiver already holds the
   * tip; otherwise the caller must consume or destroy it, and `done` settles with Git's exit.
   */
  async bundle(branch: string, haves: readonly string[], signal: AbortSignal) {
    await this.validBranch(branch);
    const tip = await this.ref(`refs/heads/${branch}`);
    if (!tip) throw new GitPeerMissingBranchError(`This folder has no branch ${branch}.`);
    const known: string[] = [];
    for (const commit of haves) if (await this.hasCommit(commit)) known.push(commit);
    const fresh = Number((await this.repository.run(["rev-list", "--count", tip, ...known.length ? ["--not", ...known] : []])).trim());
    if (!fresh) return { tip, bundle: null, done: Promise.resolve() };
    return { tip, ...this.streamBundle([`refs/heads/${branch}`, ...known.length ? ["--not", ...known] : []], signal) };
  }

  /** Streams `git bundle create` over `revArgs`; the caller consumes or destroys `bundle`, and `done` settles with Git's exit. */
  streamBundle(revArgs: readonly string[], signal: AbortSignal) {
    const child = spawn("git", ["bundle", "create", "--quiet", "-", ...revArgs], {
      cwd: this.repository.root, env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, signal,
    });
    const stderr: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 16) stderr.push(chunk); });
    const done = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve()
        : reject(new Error(`git bundle create failed${stderr.length ? `: ${stderrText(stderr)}` : ` with exit ${code}`}.`)));
    });
    // Node discards a child's unread stdout once it exits, which a bundle small enough to fit the pipe outruns.
    // The pipeline carries stdout's errors into `bundle`, and destroying `bundle` stops Git.
    const bundle = new PassThrough();
    connect(child.stdout, bundle, () => undefined);
    return { bundle, done };
  }

  /**
   * Spools a streamed bundle inside the repository's Git storage, verifies it, then fetches `refspecs` from it.
   * `updateHead` lets a fresh clone fill the branch its unborn HEAD names.
   */
  async fetchBundle(body: Readable, refspecs: readonly string[], signal: AbortSignal, { updateHead = false } = {}) {
    const commonDir = path.resolve(this.repository.root, (await this.repository.run(["rev-parse", "--git-common-dir"])).trim());
    const spoolDirectory = path.join(commonDir, "workbench-peer");
    await fs.promises.mkdir(spoolDirectory, { recursive: true });
    const spool = path.join(spoolDirectory, `${randomUUID()}.bundle`);
    try {
      await pipeline(body, fs.createWriteStream(spool), { signal });
      await this.repository.run(["bundle", "verify", "--quiet", spool], GIT_ENV, signal);
      await this.repository.run(["fetch", "--quiet", "--no-auto-maintenance", "--no-tags",
        "--no-write-fetch-head", ...updateHead ? ["--update-head-ok"] : [], spool, ...refspecs], GIT_ENV, signal);
    } finally {
      await fs.promises.rm(spool, { force: true });
    }
  }

  /**
   * Fetches a streamed bundle into the peer's tracking ref; a null body records a tip this checkout already holds.
   * Only that tracking ref moves: HEAD, branches, the index and the worktree stay untouched.
   */
  async receive(peer: GitPeerAddress, branch: string, tip: string, body: Readable | null, signal: AbortSignal) {
    await this.validBranch(branch);
    const ref = WorkbenchGitPeerTransport.trackingRef(peer, branch);
    try {
      if (!body) {
        if (!await this.hasCommit(tip)) throw new Error("The peer's branch tip is not held here and no bundle was sent.");
        await this.repository.run(["update-ref", ref, tip]);
        return tip;
      }
      await this.fetchBundle(body, [`+refs/heads/${branch}:${ref}`], signal);
      const received = await this.ref(ref);
      if (received !== tip) throw new Error("The received bundle does not carry the announced branch tip.");
      return tip;
    } finally {
      WorkbenchGitRepository.forgetRefFacts(this.repository.root);
    }
  }

  private async head() {
    try { return (await this.repository.run(["rev-parse", "-q", "--verify", "HEAD^{commit}"])).trim() || null; }
    catch { return null; }
  }

  async commits(request: GitPeerCommitsRequest): Promise<GitPeerCommits> {
    await this.validBranch(request.branch);
    const branch = await this.repository.symbolicHead();
    if (branch !== `refs/heads/${request.branch}`) throw new Error("The selected branch changed.");
    const head = await this.head();
    const tip = await this.trackingTip(request.peer, request.branch);
    if (!tip) throw new Error("The peer's branch has not been fetched yet.");
    const include = request.action === "pull" ? tip : head;
    const exclude = request.action === "pull" ? head : tip;
    if (!include) return { branch: request.branch, head, tip, total: 0, commits: [] };
    const range = [include, ...exclude ? ["--not", exclude] : [], "--"];
    const total = Number((await this.repository.run(["rev-list", "--count", ...range])).trim());
    if (!Number.isSafeInteger(total) || total < 0) throw new Error("Invalid peer commit count.");
    const output = await this.repository.run(["log", "--date-order", "--format=%H%x00%s", "-z",
      ...request.all ? [] : ["-3"], ...range]);
    const fields = output.split("\0");
    const commits: GitPeerCommits["commits"] = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
      commits.push({ commit: fields[index], subject: fields[index + 1] });
    }
    return { branch: request.branch, head, tip, total, commits };
  }
}
