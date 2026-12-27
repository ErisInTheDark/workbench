/*
 * Exports:
 * - default WorkbenchGitRefs: one checkout's ref facts and object reads: branch position against its upstream and peers,
 *   marked HEAD history, local branches, stashes, commit and stash details with their file sides, and the checked-out
 *   branch's upstream target, non-interactive fetch, what a push would send, and push, creating and tracking a missing
 *   remote branch; both refuse while HEAD pins a submodule commit that submodule's remotes lack.
 * - GitPushTarget: the remote, remote branch and upstream choice a push asks for.
 * - GitOutgoing: a push's resolved target, whether it becomes the upstream, the HEAD it sends and the commits the target lacks.
 * - GitObjectSides: the base commit and changed tree one object's file diffs and previews compare.
 */
import path from "node:path";
import type { GitBranchList, GitObjectDetail, GitObjectFile, GitObjectRef, GitStashList } from "workbench-shared/workbench/git/git-object-contracts";
import type { GitBranchPosition, GitPeerAddress } from "workbench-shared/workbench/git/git-peer-contracts";
import type { GitHistory, GitHistoryRequest, GitPushResult } from "workbench-shared/workbench/git/git-history-contracts";
import { resolveGitDirectory } from "../../git";
import { GitSubmodule, readGitSubmodules } from "../../git-config-text";
import readGitRef, { isGitRefName } from "./git-ref-files";
import gitRepositoryFacts from "./git-repository-facts";
import { listTreeFileChanges } from "./git-tree-file-changes";
import WorkbenchGitHistoryRewriter from "./WorkbenchGitHistoryRewriter";
import WorkbenchGitPeerTransport from "./WorkbenchGitPeerTransport";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import { GitProcessError } from "./GitProcessHost";
import { GITLINK_MODE } from "./GitTreeObjects";

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
/** Git Credential Manager would otherwise open a sign-in window for a background fetch nobody is watching. */
const FETCH_ENV = { ...GIT_ENV, GCM_INTERACTIVE: "never" };
const FIELD = "\u001f";

const gitFailureReason = (error: unknown) =>
  (error instanceof GitProcessError && error.stderr.trim()) || (error instanceof Error ? error.message : String(error));

/** Where a push lands; omitted fields follow the branch's upstream, then Git's push defaults. */
export interface GitPushTarget {
  remote?: string | undefined;
  /** The remote branch name. */
  branch?: string | undefined;
  /** Make the target the branch's upstream even when it already tracks another. */
  setUpstream?: boolean | undefined;
}

/** A push's target and what it sends: `commits` lists at most the oldest `MAX_OUTGOING_LISTED` of `ahead`. */
export interface GitOutgoing {
  branch: string;
  /** The target as `remote/branch`, its fetched tip (null when the push creates it), and the remote and remote branch ref it lands on. */
  name: string;
  tip: string | null;
  remote: string;
  merge: string;
  /** The push also makes the target the branch's upstream. */
  track: boolean;
  head: string;
  ahead: number;
  commits: string[];
}

const MAX_OUTGOING_LISTED = 200;

/**
 * Counts between two commits never change, and positions re-read after every ref move while most pairs stay put, so
 * each count is computed once per pair. A failed count is forgotten, so the next read retries.
 */
const MAX_REMEMBERED_COUNTS = 256;
const rememberedCounts = new Map<string, Promise<unknown>>();

function remembered<Value>(key: string, count: () => Promise<Value>): Promise<Value> {
  const held = rememberedCounts.get(key) as Promise<Value> | undefined;
  if (held) {
    rememberedCounts.delete(key);
    rememberedCounts.set(key, held);
    return held;
  }
  const counting = count();
  rememberedCounts.set(key, counting);
  counting.catch(() => { if (rememberedCounts.get(key) === counting) rememberedCounts.delete(key); });
  if (rememberedCounts.size > MAX_REMEMBERED_COUNTS) rememberedCounts.delete(rememberedCounts.keys().next().value!);
  return counting;
}

export interface GitObjectSides {
  /** The base commit; null compares against the empty tree. */
  head: string | null;
  tree: string;
}

export default class WorkbenchGitRefs {
  constructor(readonly repository: WorkbenchGitRepository) {}

  /**
   * Reads the ref files fresh instead of through memoised ref facts: other processes move refs a watch reports. A
   * position read follows every ref move, so it reads files rather than spawning Git.
   */
  private async ref(name: string) {
    if (!isGitRefName(name)) return null;
    const state = await readGitRef(await gitRepositoryFacts(this.repository.root), name);
    return state.kind === "value" ? state.id : null;
  }

  async head() {
    try { return await this.ref("HEAD"); }
    catch { return null; }
  }

  async branch() {
    const branchRef = await this.repository.symbolicHead();
    return branchRef?.startsWith("refs/heads/") ? branchRef.slice("refs/heads/".length) : null;
  }

  /** `ahead`: commits `tip` lacks. `behind`: commits HEAD lacks; an unborn HEAD lacks all of `tip`. */
  private async counts(head: string | null, tip: string | null) {
    if (!tip || tip === head) return { ahead: 0, behind: 0 };
    if (!head) return { ahead: 0, behind: await remembered(`count ${tip}`, async () => Number((await this.repository.run(["rev-list", "--count", tip])).trim())) };
    const [ahead, behind] = await remembered(`left-right ${head}...${tip}`, async () => (
      (await this.repository.run(["rev-list", "--left-right", "--count", `${head}...${tip}`])).trim().split(/\s+/u).map(Number) as [number, number]
    ));
    return { ahead, behind };
  }

  /** Like `counts`, but a peer's commits HEAD carries equivalents of (a rebase rewrote them) count as `replaced`. */
  private async peerCounts(head: string | null, tip: string | null) {
    const counts = await this.counts(head, tip);
    if (!head || !tip || !counts.ahead || !counts.behind) return { ...counts, replaced: 0 };
    const behind = await remembered(`cherry ${head}...${tip}`, async () => (
      Number((await this.repository.run(["rev-list", "--right-only", "--cherry-pick", "--count", `${head}...${tip}`])).trim())
    ));
    if (!Number.isSafeInteger(behind)) throw new Error("Invalid peer equivalence count.");
    return { ahead: counts.ahead, behind, replaced: counts.behind - behind };
  }

  /** The branch's configured upstream (`origin/main`) and its tip; null without one. */
  private async upstream(branch: string | null) {
    if (!branch) return null;
    let name: string;
    try { name = (await this.repository.run(["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{upstream}`])).trim(); }
    catch { return null; }
    if (!name) return null;
    const tip = await this.ref(`refs/remotes/${name}`);
    return tip ? { name, tip } : null;
  }

  async position(peers: readonly GitPeerAddress[]): Promise<GitBranchPosition> {
    const branch = await this.branch();
    const head = await this.head();
    const upstream = await this.upstream(branch);
    const counted = [];
    for (const peer of peers) {
      const tip = branch ? await this.ref(WorkbenchGitPeerTransport.trackingRef(peer, branch)) : null;
      counted.push({ daemonId: peer.daemonId, projectId: peer.projectId, tip, ...await this.peerCounts(head, tip) });
    }
    return {
      branch, head, peers: counted,
      upstream: upstream ? { name: upstream.name, ...await this.counts(head, upstream.tip) } : null,
    };
  }

  /** Commits reachable from HEAD but not `tip`, within HEAD's newest `limit` commits. */
  private async missingFrom(tip: string, limit: number) {
    const output = await this.repository.run(["rev-list", `--max-count=${limit}`, "HEAD", "--not", tip, "--"]);
    return new Set(output.split(/\r?\n/u).filter(Boolean));
  }

  async history(request: GitHistoryRequest): Promise<GitHistory> {
    const branch = await this.branch();
    const head = await this.head();
    if (!head) return { branch, head, commits: [], complete: true };
    const output = await this.repository.run(["log", "--date-order", `--max-count=${request.limit + 1}`,
      `--format=%H${FIELD}%an${FIELD}%at${FIELD}%s`, "-z", "HEAD", "--"]);
    const records = output.split("\0").filter(Boolean);
    const upstream = await this.upstream(branch);
    const unpushed = upstream ? await this.missingFrom(upstream.tip, request.limit) : new Set<string>();
    const unsent = new Set<string>();
    for (const peer of branch ? request.peers : []) {
      const tip = await this.ref(WorkbenchGitPeerTransport.trackingRef(peer, branch!));
      if (tip) for (const commit of await this.missingFrom(tip, request.limit)) unsent.add(commit);
    }
    const commits = records.slice(0, request.limit).map(record => {
      const [commit = "", author = "", authoredAt = "0", ...subject] = record.replace(/^\r?\n/u, "").split(FIELD);
      return {
        commit, author, authoredAt: Number(authoredAt) * 1000, subject: subject.join(FIELD),
        unpushed: unpushed.has(commit), unsent: unsent.has(commit),
      };
    });
    return { branch, head, commits, complete: records.length <= request.limit };
  }

  /** Local branches, most recently committed first, with upstream counts and any other worktree holding them. */
  async branches(): Promise<GitBranchList> {
    const head = await this.head();
    const current = await this.branch();
    const output = await this.repository.run(["for-each-ref", "--sort=-committerdate",
      `--format=%(refname:short)${FIELD}%(objectname)${FIELD}%(committerdate:unix)${FIELD}%(upstream:short)${FIELD}%(worktreepath)`,
      "refs/heads"]);
    const root = this.repository.root.replace(/\\/gu, "/").toLowerCase();
    const branches: GitBranchList["branches"] = [];
    for (const line of output.split(/\r?\n/u).filter(Boolean)) {
      const [name = "", tip = "", committedAt = "0", upstreamName = "", worktree = ""] = line.split(FIELD);
      const upstreamTip = upstreamName ? await this.ref(`refs/remotes/${upstreamName}`) : null;
      const elsewhere = worktree && worktree.replace(/\\/gu, "/").toLowerCase() !== root ? worktree : null;
      branches.push({
        name, head: tip, committedAt: Number(committedAt) * 1000,
        upstream: upstreamName && upstreamTip ? { name: upstreamName, ...await this.counts(tip, upstreamTip) } : null,
        worktree: elsewhere,
      });
    }
    return { current, head, branches };
  }

  /** Every stash in the reflog, newest first, with the branch it was made on when Git recorded one. */
  private async allStashes() {
    if (!await this.ref("refs/stash")) return [];
    const output = await this.repository.run(["log", "-g", `--format=%H${FIELD}%ct${FIELD}%P${FIELD}%s${FIELD}%gs`, "-z", "refs/stash", "--"]);
    return output.split("\0").filter(Boolean).map((record, index) => {
      const [sha = "", createdAt = "0", parents = "", subject = "", ...reflog] = record.replace(/^\r?\n/u, "").split(FIELD);
      const text = reflog.join(FIELD).trim() || subject.trim();
      // Git writes `On <branch>: message` for named stashes and `WIP on <branch>: <sha> <subject>` for unnamed ones.
      const named = /^On ([^:]+): ([\s\S]*)$/u.exec(text);
      const unnamed = /^(?:WIP|index) on ([^:]+):/u.exec(text);
      const recorded = named?.[1] ?? unnamed?.[1];
      return {
        sha, index, createdAt: Number(createdAt) * 1000, base: parents.split(" ")[0] ?? "",
        /** Null for a detached HEAD; undefined when Git recorded no branch at all. */
        branch: recorded === undefined ? undefined : recorded === "(no branch)" ? null : recorded,
        message: named ? named[2].trim() : unnamed ? "" : text,
      };
    });
  }

  /**
   * The checked-out branch's stashes, newest first; `index` is each entry's `stash@{n}` position when read. A stash
   * Git recorded no branch for belongs to the branches whose history holds the commit it was made on.
   */
  async stashes(): Promise<GitStashList> {
    const branch = await this.branch();
    const head = await this.head();
    const stashes: GitStashList["stashes"] = [];
    for (const stash of await this.allStashes()) {
      const own = stash.branch !== undefined ? stash.branch === branch
        : Boolean(head && stash.base && await this.repository.isAncestor(stash.base, head));
      if (own) stashes.push({ sha: stash.sha, index: stash.index, createdAt: stash.createdAt, message: stash.message });
    }
    return { stashes };
  }

  /** The stash entry's current `stash@{n}` name, or null once it left the stash list. */
  async stashName(sha: string) {
    const entry = (await this.allStashes()).find(stash => stash.sha === sha);
    return entry ? `stash@{${entry.index}}` : null;
  }

  private async readMessage(commit: string) {
    const output = await this.repository.run(["show", "-s", `--format=%P${FIELD}%an${FIELD}%at${FIELD}%B`, commit, "--"]);
    const [parents = "", author = "", authoredAt = "0", ...message] = output.split(FIELD);
    const text = message.join(FIELD).trim();
    const [subject = "", ...body] = text.split(/\r?\n/u);
    return {
      parents: parents.trim().split(/\s+/u).filter(Boolean), author, authoredAt: Number(authoredAt) * 1000,
      subject, body: body.join("\n").trim(),
    };
  }

  /**
   * A commit compares against its first parent. A stash compares its saved worktree against the commit it was made on,
   * plus its untracked files (third parent) as additions.
   */
  async objectFiles(object: GitObjectRef): Promise<Array<{ file: GitObjectFile; sides: GitObjectSides }>> {
    const { parents } = await this.readMessage(object.sha);
    const base = parents[0] ?? null;
    const sides: GitObjectSides = { head: base, tree: await this.repository.resolveTree(object.sha) };
    const files = (await listTreeFileChanges(this.repository, await this.repository.resolveTree(base), sides.tree))
      .map(file => ({ file, sides }));
    const untracked = object.kind === "stash" ? parents[2] : undefined;
    if (untracked) {
      const untrackedSides = { head: null, tree: await this.repository.resolveTree(untracked) };
      for (const file of await listTreeFileChanges(this.repository, await this.repository.resolveTree(null), untrackedSides.tree)) {
        if (!files.some(entry => entry.file.path === file.path)) files.push({ file, sides: untrackedSides });
      }
    }
    return files;
  }

  async objectDetail(object: GitObjectRef): Promise<Omit<GitObjectDetail, "threads">> {
    const stash = object.kind === "stash" ? (await this.allStashes()).find(candidate => candidate.sha === object.sha) : undefined;
    if (object.kind === "stash" && !stash) throw new Error("This stash is gone.");
    const message = await this.readMessage(object.sha);
    const head = await this.head();
    let undoBlocked: string | null = "Only the latest commit can be undone.";
    if (object.kind === "stash") undoBlocked = "Stashes are restored, not undone.";
    else if (object.sha === head) {
      if (message.parents.length > 1) undoBlocked = "Merge commits cannot be undone here.";
      else {
        const amend = await new WorkbenchGitHistoryRewriter(this.repository).classifyAmendability(head, { refresh: false });
        undoBlocked = amend.status === "available" ? null : amend.reason;
      }
    }
    return {
      object, ...message,
      // A stash's own name; empty when Git named it for the commit it was made on.
      subject: stash ? stash.message : message.subject,
      body: stash ? "" : message.body,
      undoBlocked,
      files: (await this.objectFiles(object)).map(entry => entry.file),
    };
  }

  /** The checked-out branch's upstream with the remote and remote branch it is configured from; null without one. */
  private async config(key: string) {
    try { return (await this.repository.run(["config", "--get", key])).trim(); }
    catch { return ""; }
  }

  async upstreamTarget() {
    const branch = await this.branch();
    const upstream = await this.upstream(branch);
    if (!branch || !upstream) return null;
    const remote = await this.config(`branch.${branch}.remote`);
    const merge = await this.config(`branch.${branch}.merge`);
    return remote && remote !== "." && merge.startsWith("refs/heads/") ? { branch, ...upstream, remote, merge } : null;
  }

  /** Git's push remote for a branch without an upstream: `remote.pushDefault`, else `origin`, else the only remote. */
  private async defaultRemote(remotes: readonly string[]) {
    const configured = await this.config("remote.pushDefault");
    if (configured && remotes.includes(configured)) return configured;
    if (remotes.includes("origin")) return "origin";
    return remotes.length === 1 ? remotes[0] : null;
  }

  private async remoteBranchRef(name: string) {
    let valid = !name.startsWith("-");
    if (valid) {
      try { await this.repository.run(["check-ref-format", `refs/heads/${name}`]); }
      catch { valid = false; }
    }
    if (!valid) throw new Error(`Cannot push to branch "${name}": not a valid branch name.`);
    return `refs/heads/${name}`;
  }

  /** Resolves `request` against the branch's upstream config; only a missing upstream or `setUpstream` makes the push track it. */
  private async pushTarget(branch: string, request: GitPushTarget) {
    const remotes = (await this.repository.run(["remote"])).split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
    if (request.remote !== undefined && !remotes.includes(request.remote)) {
      throw new Error(`No remote named ${request.remote}; this checkout has ${remotes.join(", ") || "none"}.`);
    }
    const configuredRemote = await this.config(`branch.${branch}.remote`);
    const configuredMerge = await this.config(`branch.${branch}.merge`);
    const configured = remotes.includes(configuredRemote) && configuredMerge.startsWith("refs/heads/")
      ? { remote: configuredRemote, merge: configuredMerge } : null;
    if (configuredRemote && !configured && request.remote === undefined) {
      throw new Error(`Branch ${branch} tracks ${configuredRemote === "." ? "a local branch" : configuredRemote}, not a remote branch; name a remote to push to.`);
    }
    const remote = request.remote ?? configured?.remote ?? await this.defaultRemote(remotes);
    if (!remote) {
      throw new Error(remotes.length
        ? `Branch ${branch} has no upstream and this checkout has several remotes; name one or set remote.pushDefault.`
        : `Branch ${branch} has no upstream and this checkout has no remote to push to.`);
    }
    const merge = request.branch !== undefined ? await this.remoteBranchRef(request.branch)
      : configured?.remote === remote ? configured.merge : `refs/heads/${branch}`;
    const isUpstream = configured?.remote === remote && configured.merge === merge;
    const upstream = isUpstream ? await this.upstream(branch) : null;
    const remoteBranch = merge.slice("refs/heads/".length);
    return {
      branch, remote, merge,
      name: upstream?.name ?? `${remote}/${remoteBranch}`,
      tip: isUpstream ? upstream?.tip ?? null : await this.ref(`refs/remotes/${remote}/${remoteBranch}`),
      track: !isUpstream && (!configuredRemote || request.setUpstream === true),
    };
  }

  /**
   * Fetches the checked-out branch's upstream remote. Only `interactive` fetches, which a user started, may open a
   * credential sign-in window; background fetches have nobody to answer it. Returns false without a fetchable upstream.
   */
  async fetchUpstream(signal?: AbortSignal, { interactive = false } = {}) {
    const target = await this.upstreamTarget();
    if (!target) return false;
    try {
      // No --prune: a remote-tracking ref is what marks its commits published, so a background fetch must not drop one.
      await this.repository.run(["fetch", "--quiet", "--no-auto-maintenance", target.remote], interactive ? GIT_ENV : FETCH_ENV, signal);
    } catch (error) {
      throw new Error(`Could not fetch from ${target.remote}: ${gitFailureReason(error)}`, { cause: error });
    } finally {
      WorkbenchGitRepository.forgetRefFacts(this.repository.root);
    }
    return true;
  }

  /**
   * Refuses a push whose HEAD pins a submodule commit no remote-tracking ref of that submodule holds, which would publish a
   * pin nobody else can check out. Only pinned commits-mode submodules count; unpopulated ones, and pins their checkout
   * lacks, cannot be judged and pass.
   */
  private async assertPinsPublished(branch: string, head: string) {
    const submodules = (await readGitSubmodules(this.repository.root)).filter(GitSubmodule.recordsPins);
    const pins = await this.repository.readTreeEntries(head, submodules.map(submodule => submodule.path));
    const unpublished: string[] = [];
    for (const submodule of submodules) {
      const pin = pins.get(submodule.path);
      const nestedRoot = path.join(this.repository.root, submodule.path);
      if (pin?.mode !== GITLINK_MODE || !await resolveGitDirectory(nestedRoot)) continue;
      const nested = new WorkbenchGitRepository(nestedRoot);
      if (!await nested.resolveRevision(pin.id)) continue;
      if (!(await nested.listRefsContaining(pin.id, "refs/remotes")).length) unpublished.push(submodule.name);
    }
    if (unpublished.length) {
      throw new Error(`Push ${unpublished.join(", ")} first: ${branch} pins ${unpublished.length === 1 ? "a commit its remotes lack" : "commits their remotes lack"}.`);
    }
  }

  /**
   * What a push would send: the checked-out branch's target (its upstream unless `request` names another), its HEAD and the
   * commits the target lacks, oldest first. A target not fetched yet lacks every commit no ref of its remote holds.
   */
  async outgoing(request: GitPushTarget = {}): Promise<GitOutgoing> {
    const branch = await this.branch();
    if (!branch) throw new Error("Pushing needs a checked-out branch.");
    const target = await this.pushTarget(branch, request);
    const head = await this.head();
    if (!head) throw new Error(`Branch ${branch} has no commits to push.`);
    await this.assertPinsPublished(branch, head);
    if (target.tip && (await this.counts(head, target.tip)).behind) {
      throw new Error(`${target.name} has commits this branch lacks; pull them first.`);
    }
    const exclude = target.tip ?? `--remotes=${target.remote}`;
    const ahead = Number((await this.repository.run(["rev-list", "--count", head, "--not", exclude, "--"])).trim());
    const commits = (await this.repository.run(["rev-list", "--reverse", `--max-count=${MAX_OUTGOING_LISTED}`, head, "--not", exclude, "--"]))
      .split(/\r?\n/u).filter(Boolean);
    return { ...target, head, ahead, commits };
  }

  /**
   * Pushes the checked-out branch without force, so a diverged target rejects instead of losing work: to its upstream, or to
   * the target `approved` resolved, which pushes exactly the HEAD the user approved from `outgoing` even if the branch moved
   * on since, and records the target as upstream when `track`.
   */
  async push(signal?: AbortSignal, approved?: GitOutgoing): Promise<GitPushResult> {
    const branch = approved?.branch ?? await this.branch();
    if (!branch) throw new Error("Pushing needs a checked-out branch.");
    const target = approved ?? await this.upstreamTarget();
    if (!target) throw new Error(`Branch ${branch} has no upstream to push to.`);
    const { remote, merge, name, tip } = target;
    const head = approved?.head ?? await this.head();
    if (!approved && head) await this.assertPinsPublished(branch, head);
    const ahead = approved?.ahead ?? (await this.counts(head, tip)).ahead;
    try {
      try {
        await this.repository.run(["push", "--porcelain", remote, `${approved?.head ?? `refs/heads/${branch}`}:${merge}`], GIT_ENV, signal);
      } catch (error) {
        const text = error instanceof GitProcessError ? `${error.message}\n${error.stdout}` : gitFailureReason(error);
        if (!/\[rejected\]|non-fast-forward|fetch first/u.test(text)) throw new Error(`Could not push to ${name}: ${gitFailureReason(error)}`, { cause: error });
        throw new Error(tip
          ? `${name} has commits this branch lacks; pull them first.`
          : `${name} already exists with commits this branch lacks; fetch it first.`, { cause: error });
      }
      // `push -u` sets no upstream for the approved commit id it sends, so the branch config is written directly.
      if (approved?.track) {
        await this.repository.run(["config", `branch.${branch}.remote`, remote]);
        await this.repository.run(["config", `branch.${branch}.merge`, merge]);
      }
    } finally {
      WorkbenchGitRepository.forgetRefFacts(this.repository.root);
    }
    return { branch, upstream: name, pushed: ahead };
  }
}
