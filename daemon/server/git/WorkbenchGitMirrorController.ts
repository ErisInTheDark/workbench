/*
 * Exports:
 * - WorkbenchGitMirrorOptions: the catalogue, leases, identity, app relay and remote calls a daemon's mirrors use.
 * - WorkbenchGitMirrorCaller: the local thread behind a mirror command.
 * - WorkbenchGitMirrorRoute: where a routed thread's shell commands run.
 * - GitMirrorUnavailableError/GIT_MIRROR_UNAVAILABLE: a send names a folder or member submodule with no checkout here,
 *   and the error name callers match.
 * - default WorkbenchGitMirrorController: this daemon's thread mirrors. Source threads: start, status, ignored roots, shell
 *   routing and stop; their claim growth installs on the peer before it publishes (git-arc-mirror-gate), and worktree
 *   changes, claim changes and branch moves follow there. Each populated submodule of a mirrored folder is a member: its
 *   own source in its own repository, installed at the same path in the peer folder. Replicas other daemons' threads
 *   install here: the HTTP sides of their app-relayed sends, removal, and settlement release.
 */
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchShell } from "workbench-shared/workbench/commands/workbench-shell-command";
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import { normalizeThreadId } from "workbench-shared/workbench/git/git-arc-storage";
import type {
  GitMirrorClaim, GitMirrorManifest, GitMirrorReceiveResult, GitMirrorRelayOutcome, GitMirrorRelayRequest,
} from "workbench-shared/workbench/git/git-mirror-contracts";
import type { GitPeerAddress } from "workbench-shared/workbench/git/git-peer-contracts";
import type { DaemonId, ProjectId } from "workbench-shared/workbench/identity";
import { isPathInside, normalizePathKey } from "../lib/comparable-path";
import { readPopulatedGitSubmodules } from "../lib/git";
import { GitBranchNameSchema } from "workbench-shared/workbench/git/git-peer-contracts";
import { GitMirrorSendIdSchema } from "workbench-shared/workbench/git/git-mirror-contracts";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import GitArcMirror from "../lib/workbench/git/GitArcMirror";
import GitArcStateTree from "../lib/workbench/git/arc-state/GitArcStateTree";
import gitArcMirrorGate, { type GitArcMirrorClaimChange } from "../lib/workbench/git/git-arc-mirror-gate";
import GitObjectReadSession from "../lib/workbench/git/GitObjectReadSession";
import WorkbenchGitPeerTransport from "../lib/workbench/git/WorkbenchGitPeerTransport";
import WorkbenchGitRepository from "../lib/workbench/git/WorkbenchGitRepository";
import type { GitArcMirrorNode, GitArcMirrorPeer } from "../lib/workbench/git/arc-state/git-arc-state-schema";
import type { GitArcThreadIdentityResolver } from "../lib/workbench/git/git-arc-thread-identity";

type SourceNode = Extract<GitArcMirrorNode, { role: "source" }>;

/** Errors cross reload nodes, so callers recognise this one by name. */
export const GIT_MIRROR_UNAVAILABLE = "GitMirrorUnavailableError";
/** A send names a folder or member submodule this daemon has no checkout for; expected, so never logged as a fault. */
export class GitMirrorUnavailableError extends Error {
  override readonly name = GIT_MIRROR_UNAVAILABLE;
}

export interface WorkbenchGitMirrorCaller {
  threadId: string;
  title: string;
  projectId: ProjectId;
  cwd: string;
}

export interface WorkbenchGitMirrorRoute {
  /** This folder's root, which the caller's cwd is measured from. */
  root: string;
  peer: GitArcMirrorPeer;
  shell: WorkbenchShell | null;
  platform: string | null;
}

export interface WorkbenchGitMirrorOptions {
  /** Catalogued Git folders, scanned once for mirrors to resume. */
  projects(): Promise<ReadonlyArray<{ projectId: ProjectId; root: string }>>;
  resolveRoot(projectId: string): Promise<string | null>;
  /** Worktree write leases: every replica change and source node write runs under one. */
  transitions: { run<Value>(worktreePath: string, operation: () => Promise<Value>): Promise<Value> };
  resolveIdentity: GitArcThreadIdentityResolver;
  selfDaemonId(): string | null;
  /** This device's hostname, which replicas name their source by. */
  selfHostname(): string;
  /** Streams one send or fast-forwards the peer through a connected app. */
  relay(request: GitMirrorRelayRequest, signal: AbortSignal): Promise<GitMirrorRelayOutcome>;
  /** Removes the thread's replica from the peer daemon. */
  removeAtPeer(caller: { threadId: string; title: string }, peer: GitArcMirrorPeer, signal: AbortSignal): Promise<void>;
  /** This daemon's default shell, reported to sources so their commands suit it. */
  shellKind(): WorkbenchShell | null;
  log: ProcessLogPort;
  /** Recursive change notifications for one folder; injectable for tests. */
  watch?(root: string, listener: (relativePath: string) => void): { close(): void };
  /** Delay batching a burst of worktree changes into one sync. */
  debounceMs?: number;
}

interface Source {
  key: string;
  root: string;
  /** The mirrored folder's project, for members too: peers address members through their folder. */
  projectId: ProjectId;
  threadId: string;
  title: string;
  node: SourceNode;
  /** A member's submodule path inside its folder, and its folder's key; both null for a folder. */
  submodule: string | null;
  folder: string | null;
  /** Commits-mode members follow their own branch; patch-mode ones move with their folder's. */
  follows: boolean;
  /** Claimed paths and ignored roots, for telling which worktree changes need a sync. */
  scopes: GitArcPathSet;
  /** Every send of a folder and its members runs in order, so an older one never lands after a newer one. */
  queue: Promise<void>;
  /** A folder's batched sync, which covers its members. */
  timer: ReturnType<typeof setTimeout> | null;
  /** The source HEAD last fast-forwarded onto the peer. */
  followed: string | null;
  last: { at: number; summary: string } | null;
  failure: string | null;
}

type Member = { folder: Source; submodule: string; follows: boolean };

/** A member's share of its folder's ignored roots: those inside its submodule, relative to it. */
function memberIgnored(ignored: readonly string[], submodule: string) {
  return ignored.filter(item => item.startsWith(`${submodule}/`)).map(item => item.slice(submodule.length + 1));
}

function bounded(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/\p{Cc}/gu, " ").slice(0, 1024);
}

function where(peer: Pick<GitArcMirrorPeer, "hostname" | "rootPath">) {
  return `${peer.hostname}:${peer.rootPath}`;
}

function defaultWatch(root: string, listener: (relativePath: string) => void) {
  const watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
    if (filename) listener(String(filename).split(path.sep).join("/"));
  });
  watcher.on("error", () => undefined);
  return { close: () => watcher.close() };
}

function describeInstall(result: GitMirrorReceiveResult) {
  if (result.kind !== "installed") return result.kind;
  const kept = result.kept.length ? `; kept ${result.kept.length}: ${result.kept.slice(0, 5).map(item => `${item.path} (${item.reason})`).join(", ")}` : "";
  return `wrote ${result.written}, restored ${result.restored}${kept}`;
}

export default class WorkbenchGitMirrorController {
  private readonly sources = new Map<string, Source>();
  /** Folder watchers, shared by every source of the folder. */
  private readonly watchers = new Map<string, { close(): void }>();
  /** Sends in flight or queued to each peer daemon, for breaking a lease cycle between two mirroring daemons. */
  private readonly outbound = new Map<string, number>();
  /** Pull-back sends this daemon asked a peer for; only those may stream in without a folder grant. */
  private readonly expectedPulls = new Set<string>();
  private readonly cancellation = new AbortController();
  private readonly unregister: () => void;
  private loaded: Promise<void> | null = null;

  constructor(private readonly options: WorkbenchGitMirrorOptions) {
    this.unregister = gitArcMirrorGate.register({
      beforePublish: async (root, changes) => await this.beforePublish(root, changes),
      settled: (root, changes, committed) => this.settled(root, changes, committed),
    });
  }

  /** Resumes every source mirror the catalogue's folders hold, and retries stops their peers never confirmed. */
  load() {
    // Its own read scope: a publication that first needs it must not lend its staged state to other folders' reads.
    this.loaded ??= GitObjectReadSession.detached(async () => {
      for (const { projectId, root } of await this.options.projects()) {
        const repository = await WorkbenchGitRepository.tryOpen(root);
        if (!repository) continue;
        let nodes;
        try {
          nodes = await new GitArcMirror(repository, this.options.resolveIdentity).list();
        } catch (error) {
          this.options.log({ source: "GIT", subject: `mirror load ${root}`, status: "failed", error });
          continue;
        }
        for (const { threadId, value } of nodes) {
          // Members resume through their folder, which may live in another catalogued folder or none.
          if (value.role !== "source" || value.submodule) continue;
          if (value.stopping) void this.finishStop(root, threadId, threadId, value).catch(() => undefined);
          else this.track(repository.root, projectId, threadId, threadId, value, null);
        }
      }
      // Never writes: a publication waiting on this load may hold a member's lease.
      for (const folder of [...this.sources.values()]) await this.joinMembers(folder, { write: false });
    }).catch(error => this.options.log({ source: "GIT", subject: "mirror load", status: "failed", error }));
    return this.loaded;
  }

  dispose() {
    this.unregister();
    this.cancellation.abort(new Error("Mirrors are reloading."));
    for (const source of this.sources.values()) if (source.timer) clearTimeout(source.timer);
    for (const watcher of this.watchers.values()) watcher.close();
    this.sources.clear();
    this.watchers.clear();
  }

  private key(root: string, threadId: string) {
    return `${normalizePathKey(root)}\0${normalizeThreadId(threadId)}`;
  }

  /** Tracks a folder source, or with `member` one of its members, whose scopes the caller then refreshes. */
  private track(root: string, projectId: ProjectId, threadId: string, title: string, node: SourceNode,
    claims: readonly GitMirrorClaim[] | null, member: Member | null = null) {
    const key = this.key(root, threadId);
    const existing = this.sources.get(key);
    const source: Source = existing ?? {
      key, root, projectId, threadId: normalizeThreadId(threadId), title, node,
      submodule: member?.submodule ?? null, folder: member?.folder.key ?? null, follows: member?.follows ?? true,
      scopes: new GitArcPathSet([]), queue: Promise.resolve(), timer: null, followed: null, last: null, failure: null,
    };
    source.node = node;
    source.title = title;
    if (claims) source.scopes = new GitArcPathSet([...claims.map(claim => claim.path), ...node.ignored]);
    else if (!existing && !member) void this.refreshScopes(source).catch(error => this.options.log({
      source: "GIT", subject: `mirror scopes ${source.threadId}`, status: "failed", error,
    }));
    this.sources.set(key, source);
    gitArcMirrorGate.setSource(root, source.threadId, true);
    // A folder's watcher sees its submodules' files too.
    if (!member) this.watchFolder(root);
    return source;
  }

  /** Untracks a source, and a folder's members with it. */
  private untrack(source: Source) {
    if (source.timer) clearTimeout(source.timer);
    this.sources.delete(source.key);
    gitArcMirrorGate.setSource(source.root, source.threadId, false);
    for (const member of this.membersOf(source)) this.untrack(member);
    if (source.folder) return;
    if (![...this.sources.values()].some(other => !other.folder && normalizePathKey(other.root) === normalizePathKey(source.root))) {
      this.watchers.get(normalizePathKey(source.root))?.close();
      this.watchers.delete(normalizePathKey(source.root));
    }
  }

  private membersOf(folder: Source) {
    return [...this.sources.values()].filter(source => source.folder === folder.key);
  }

  /** A member's folder, or a folder itself. */
  private folderOf(source: Source) {
    return source.folder ? this.sources.get(source.folder) ?? null : source;
  }

  /**
   * Tracks a member per populated submodule of `folder` and drops members whose submodule went. With `write`, writes
   * the nodes new members lack under their own leases; otherwise only members whose nodes exist resume.
   */
  private async joinMembers(folder: Source, { write }: { write: boolean }) {
    const found = await readPopulatedGitSubmodules(folder.root).catch((error: unknown) => {
      this.options.log({ source: "GIT", subject: `mirror members ${folder.root}`, status: "failed", error });
      return null;
    });
    if (!found) return this.membersOf(folder);
    const wanted = new Map(found.map(item => [this.key(item.absolute, folder.threadId), item]));
    for (const member of this.membersOf(folder)) if (!wanted.has(member.key)) this.untrack(member);
    for (const [key, { absolute, submodule }] of wanted) {
      if (this.sources.has(key)) continue;
      const relative = path.relative(folder.root, absolute).split(path.sep).join("/");
      try {
        const repository = await WorkbenchGitRepository.open(absolute);
        const mirror = new GitArcMirror(repository, this.options.resolveIdentity);
        const current = (await mirror.read(folder.threadId))?.value ?? null;
        let node = current?.role === "source" && current.submodule === relative && !current.stopping ? current : null;
        // Any other node there (a replica, or the thread mirroring that submodule as its own folder) keeps it out.
        if (!node && write && (!current || current.role === "source" && current.submodule)) {
          node = { version: 1, role: "source", peer: folder.node.peer, ignored: memberIgnored(folder.node.ignored, relative),
            shell: folder.node.shell, peerFacts: null, stopping: false, submodule: relative };
          const written = node;
          await this.options.transitions.run(repository.root, async () => { await mirror.writeNode(folder.threadId, written); });
        }
        if (!node) continue;
        const member = this.track(repository.root, folder.projectId, folder.threadId, folder.title, node, null,
          { folder, submodule: relative, follows: !submodule.patch });
        await this.refreshScopes(member);
      } catch (error) {
        this.options.log({ source: "GIT", subject: `mirror member ${relative}`, status: "failed", error });
      }
    }
    return this.membersOf(folder);
  }

  private async refreshScopes(source: Source) {
    const repository = await WorkbenchGitRepository.open(source.root);
    const claims = await GitObjectReadSession.detached(async () => (await GitArcStateTree.read(repository)).claims(source.threadId));
    source.scopes = new GitArcPathSet([...claims.keys(), ...source.node.ignored]);
  }

  private watchFolder(root: string) {
    const key = normalizePathKey(root);
    if (this.watchers.has(key)) return;
    try {
      this.watchers.set(key, (this.options.watch ?? defaultWatch)(root, relative => this.changed(root, relative)));
    } catch (error) {
      this.options.log({ source: "GIT", subject: `mirror watch ${root}`, status: "unavailable", error });
    }
  }

  /** A change in a watched folder schedules the folder's sync when it or a member's scopes reach it. */
  private changed(root: string, relative: string) {
    // Git's own files, the folder's or a submodule's, never need a sync.
    if (relative.split("/").includes(".git")) return;
    for (const source of this.sources.values()) {
      const folder = this.folderOf(source);
      if (!folder || normalizePathKey(folder.root) !== normalizePathKey(root)) continue;
      const inside = source.submodule === null ? relative
        : relative.startsWith(`${source.submodule}/`) ? relative.slice(source.submodule.length + 1) : null;
      if (inside !== null && (source.scopes.covers(inside) || source.scopes.overlapping(inside).length)) this.schedule(folder);
    }
  }

  /** Batches a burst of changes into one sync of a folder and its members. */
  private schedule(folder: Source) {
    if (folder.timer) clearTimeout(folder.timer);
    folder.timer = setTimeout(() => {
      folder.timer = null;
      void this.sync(folder).catch(() => undefined);
    }, this.options.debounceMs ?? 1500);
  }

  /** Runs `job` after every send already queued for `source`'s folder, counting it toward breaking lease cycles meanwhile. */
  private async enqueue<Value>(source: Source, job: () => Promise<Value>) {
    const owner = this.folderOf(source) ?? source;
    const peer = source.node.peer.daemonId;
    this.outbound.set(peer, (this.outbound.get(peer) ?? 0) + 1);
    const run = owner.queue.then(job, job);
    owner.queue = run.then(() => undefined, () => undefined);
    try {
      return await run;
    } finally {
      const left = (this.outbound.get(peer) ?? 1) - 1;
      if (left) this.outbound.set(peer, left);
      else this.outbound.delete(peer);
    }
  }

  /** Sends `source`'s held paths to its peer, as published or as `claims` a publication stages; throws on any refusal. */
  private async push(source: Source, claims?: readonly GitMirrorClaim[]) {
    const repository = await WorkbenchGitRepository.open(source.root);
    const mirror = new GitArcMirror(repository, this.options.resolveIdentity);
    const exported = await GitObjectReadSession.detached(async () => await mirror.exportInstall(source.threadId, {
      title: source.title, hostname: this.options.selfHostname(), rootPath: source.root, ignoredRoots: source.node.ignored, ...claims ? { claims } : {},
    }));
    try {
      const outcome = await this.options.relay({ ...this.relayed(source), direction: "push", sendId: exported.sendId }, this.cancellation.signal)
        .catch((error: unknown) => ({ kind: "failed" as const, failure: bounded(error) }));
      if (outcome.kind === "failed") {
        throw new Error(source.submodule
          ? `The mirror peer ${where(source.node.peer)} cannot take submodule ${source.submodule} (${outcome.failure}); populate it there, or stop mirroring with \`wb git mirror stop\`.`
          : `The mirror peer ${where(source.node.peer)} is offline or unreachable (${outcome.failure}); wait for it, or stop mirroring with \`wb git mirror stop\`.`);
      }
      if (outcome.kind !== "done" || outcome.result.kind === "staged") throw new Error("The mirror peer answered a push unexpectedly.");
      if (outcome.result.kind === "denied") {
        throw new Error(`${where(source.node.peer)}${source.submodule ? ` (${source.submodule})` : ""} refused: ${outcome.result.reason}${outcome.result.paths.length ? ` (${outcome.result.paths.join(", ")})` : ""}`);
      }
      source.scopes = new GitArcPathSet([...exported.manifest.kind === "install" ? exported.manifest.claims.map(claim => claim.path) : [], ...source.node.ignored]);
      source.last = { at: Date.now(), summary: describeInstall(outcome.result) };
      source.failure = null;
      return { manifest: exported.manifest, result: outcome.result };
    } finally {
      await GitObjectReadSession.detached(async () => await repository.deleteRef(exported.sendRef)).catch(() => undefined);
    }
  }

  /**
   * Pushes each member a folder has now; a member failing while it holds nothing only reports, so a submodule the peer
   * never populated cannot stop the folder's mirror.
   */
  private async pushMembers(folder: Source) {
    for (const member of await this.joinMembers(folder, { write: true })) {
      try {
        await this.push(member);
      } catch (error) {
        if (member.scopes.size) throw error;
        member.failure = bounded(error);
      }
    }
  }

  /**
   * A background sync: members joined, then each one's content, and its branch when its HEAD moved; failures wait for the
   * next change. Members follow only once the folder's own branch is current there, since following a commits-mode
   * submodule first would make the peer record a bump commit of its own and diverge from this folder.
   */
  private async sync(folder: Source) {
    if (!this.sources.has(folder.key)) return;
    await this.enqueue(folder, async () => {
      let folderCurrent = false;
      for (const source of [folder, ...await this.joinMembers(folder, { write: true })]) {
        try {
          const { manifest } = await this.push(source);
          if (manifest.kind !== "install") continue;
          if (source === folder) {
            if (manifest.base !== source.followed) await this.follow(source, manifest.base);
            folderCurrent = source.followed === manifest.base;
          } else if (source.follows && folderCurrent && manifest.base !== source.followed) {
            await this.follow(source, manifest.base);
          }
        } catch (error) {
          source.failure = bounded(error);
          if (source !== folder && !source.scopes.size) continue;
          if (!this.cancellation.signal.aborted) {
            this.options.log({ source: "GIT", subject: `mirror sync ${source.threadId}${source.submodule ? ` ${source.submodule}` : ""}`, status: "failed", error: source.failure });
          }
        }
      }
    });
  }

  private async follow(source: Source, head: string) {
    const repository = await WorkbenchGitRepository.open(source.root);
    const branch = (await repository.symbolicHead())?.replace(/^refs\/heads\//u, "");
    if (!branch) return;
    const outcome = await this.options.relay({
      ...this.relayed(source), direction: "follow", branch: GitBranchNameSchema.parse(branch),
    }, this.cancellation.signal);
    if (outcome.kind === "followed" && outcome.state !== "blocked") source.followed = head;
    else source.failure = outcome.kind === "followed" ? `The peer branch needs a pull on ${where(source.node.peer)}: ${outcome.reason ?? "diverged"}.`
      : outcome.kind === "failed" ? outcome.failure : null;
  }

  private sourceOf(root: string, threadId: string) {
    return this.sources.get(this.key(root, threadId)) ?? null;
  }

  private async beforePublish(root: string, changes: readonly GitArcMirrorClaimChange[]) {
    await this.load();
    for (const change of changes) {
      if (!change.added.length) continue;
      const source = this.sourceOf(root, change.threadId);
      if (!source) throw new Error("This thread mirrors into another folder, but its mirror is not loaded yet; try again.");
      await this.enqueue(source, async () => { await this.push(source, change.claims); });
    }
  }

  private settled(root: string, changes: readonly GitArcMirrorClaimChange[], committed: boolean) {
    for (const change of changes) {
      const source = this.sourceOf(root, change.threadId);
      if (!source) continue;
      if (committed) source.scopes = new GitArcPathSet([...change.claims.map(claim => claim.path), ...source.node.ignored]);
      // Shrinks and failed publications both leave the peer holding more than published; a sync brings it back.
      const folder = this.folderOf(source);
      if (folder) this.schedule(folder);
    }
  }

  // ---- source thread commands ----

  /** Starts mirroring `caller`'s held paths into `peer`; the caller already has the user's approval. */
  async start(caller: WorkbenchGitMirrorCaller, root: string, peer: GitArcMirrorPeer, options: { ignored: string[]; shell: "peer" | "local" }) {
    await this.load();
    const repository = await WorkbenchGitRepository.open(root);
    const mirror = new GitArcMirror(repository, this.options.resolveIdentity);
    return await this.options.transitions.run(repository.root, async () => {
      const existing = await mirror.read(caller.threadId);
      if (existing?.value.role === "replica") throw new Error("This thread is a mirror replica here; it cannot mirror onward.");
      if (existing?.value.role === "source" && !existing.value.stopping) {
        throw new Error(`This thread already mirrors into ${where(existing.value.peer)}; stop that first.`);
      }
      const node: SourceNode = { version: 1, role: "source", peer, ignored: options.ignored, shell: options.shell, peerFacts: null, stopping: false };
      await mirror.writeNode(caller.threadId, node);
      const source = this.track(repository.root, caller.projectId, caller.threadId, caller.title, node, null);
      let installed = false;
      try {
        // Under this lease no claim of the thread can change until the peer holds the current ones.
        const { result } = await this.enqueue(source, async () => {
          const pushed = await this.push(source);
          installed = true;
          await this.pushMembers(source);
          return pushed;
        });
        const facts = result.kind === "installed" ? result.peer : null;
        source.node = { ...node, peerFacts: facts };
        await mirror.writeNode(caller.threadId, source.node);
        return `Mirroring into ${where(peer)} (${facts ? `${facts.platform}, ${facts.shell ?? "default"} shell` : "unknown platform"}): ${describeInstall(result)}.\n`
          + this.describeMembers(source)
          + `Shell commands run ${options.shell === "peer" ? `on ${peer.hostname}` : "here"}; change with \`wb git mirror shell peer|local\`.\n`;
      } catch (error) {
        await this.dropMembers(repository.root, caller.threadId);
        this.untrack(source);
        if (!installed) {
          await mirror.writeNode(caller.threadId, null);
          throw error;
        }
        // A member refused after the folder installed: the peer gives the folder back, or retries that once reachable.
        await mirror.writeNode(caller.threadId, { ...node, stopping: true });
        await this.options.removeAtPeer({ threadId: caller.threadId, title: caller.title }, peer, this.cancellation.signal)
          .then(async () => { await mirror.writeNode(caller.threadId, null); })
          .catch((cleanup: unknown) => this.options.log({ source: "GIT", subject: `mirror start cleanup ${caller.threadId}`, status: "failed", error: cleanup }));
        throw error;
      }
    });
  }

  /** The members a folder mirrors, each with any problem; empty for a folder without populated submodules. */
  private describeMembers(folder: Source) {
    const members = this.membersOf(folder).sort((left, right) => left.submodule!.localeCompare(right.submodule!));
    return members.length
      ? `Submodules mirrored: ${members.map(member => `${member.submodule}${member.failure ? ` (problem: ${member.failure})` : ""}`).join(", ")}.\n`
      : "";
  }

  /**
   * Untracks the members of `threadId`'s mirror of `root` and deletes every member node its submodules hold, tracked or
   * not, so their repositories stop gating claim growth at once.
   */
  private async dropMembers(root: string, threadId: string) {
    const folder = this.sourceOf(root, threadId);
    if (folder) for (const member of this.membersOf(folder)) this.untrack(member);
    for (const { absolute } of await readPopulatedGitSubmodules(root).catch(() => [])) {
      try {
        const repository = await WorkbenchGitRepository.open(absolute);
        const mirror = new GitArcMirror(repository, this.options.resolveIdentity);
        await this.options.transitions.run(repository.root, async () => {
          const current = (await mirror.read(threadId))?.value;
          if (current?.role === "source" && current.submodule) await mirror.writeNode(threadId, null);
        });
      } catch (error) {
        this.options.log({ source: "GIT", subject: `mirror member stop ${absolute}`, status: "failed", error });
      }
    }
  }

  async status(threadId: string, root: string) {
    await this.load();
    const node = await new GitArcMirror(await WorkbenchGitRepository.open(root), this.options.resolveIdentity).read(threadId);
    if (!node) return "This thread does not mirror into another folder.\n";
    if (node.value.role === "replica") {
      return `This thread is a replica mirrored from ${where(node.value.source)}; its ${node.value.claims.length} paths are held here for it.\n`;
    }
    const source = this.sourceOf(root, threadId);
    const value = node.value;
    return [
      `Mirroring into ${where(value.peer)}${value.stopping ? " (stopping: the peer has not confirmed removal yet)" : ""}.`,
      `Peer: ${value.peerFacts ? `${value.peerFacts.platform}, ${value.peerFacts.shell ?? "default"} shell` : "unknown"}. Shell commands run ${value.shell === "peer" ? "there" : "here"}.`,
      `Ignored roots: ${value.ignored.length ? value.ignored.join(", ") : "none"}.`,
      `Last sync: ${source?.last ? `${new Date(source.last.at).toISOString()}: ${source.last.summary}` : "not yet this session"}.`,
      ...source?.failure ? [`Problem: ${source.failure}`] : [],
    ].join("\n") + "\n" + (source ? this.describeMembers(source) : "");
  }

  async setIgnored(caller: WorkbenchGitMirrorCaller, root: string, add: readonly string[], remove: readonly string[]) {
    const source = await this.requireSource(caller, root);
    const ignored = [...new Set([...source.node.ignored.filter(item => !remove.includes(item)), ...add])].sort();
    await this.rewriteNode(source, { ...source.node, ignored });
    for (const member of this.membersOf(source)) await this.rewriteNode(member, { ...member.node, ignored: memberIgnored(ignored, member.submodule!) });
    await this.enqueue(source, async () => {
      await this.push(source);
      await this.pushMembers(source);
    });
    return `Ignored roots mirrored: ${ignored.length ? ignored.join(", ") : "none"}.\n`;
  }

  async setShell(caller: WorkbenchGitMirrorCaller, root: string, shell: "peer" | "local") {
    const source = await this.requireSource(caller, root);
    await this.rewriteNode(source, { ...source.node, shell });
    return `Shell commands now run ${shell === "peer" ? `on ${source.node.peer.hostname}` : "here"}.\n`;
  }

  /** Stops mirroring: the peer drops the replica and returns its paths to its own HEAD; an offline peer is retried later. */
  async stop(caller: WorkbenchGitMirrorCaller, root: string) {
    await this.load();
    const repository = await WorkbenchGitRepository.open(root);
    const node = await new GitArcMirror(repository, this.options.resolveIdentity).read(caller.threadId);
    if (!node || node.value.role !== "source") return "This thread does not mirror into another folder.\n";
    const stopping: SourceNode = { ...node.value, stopping: true };
    await this.dropMembers(repository.root, caller.threadId);
    const source = this.sourceOf(repository.root, caller.threadId);
    if (source) this.untrack(source);
    await this.options.transitions.run(repository.root, async () => {
      await new GitArcMirror(repository, this.options.resolveIdentity).writeNode(caller.threadId, stopping);
    });
    try {
      await this.finishStop(repository.root, caller.threadId, caller.title, stopping);
      return `Stopped mirroring into ${where(stopping.peer)}; its copies of this thread's files went back to its HEAD.\n`;
    } catch (error) {
      return `Stopped mirroring here; ${where(stopping.peer)} could not be reached to clean up (${bounded(error)}), so that retries when it is.\n`;
    }
  }

  private async finishStop(root: string, threadId: string, title: string, node: SourceNode) {
    await this.options.removeAtPeer({ threadId, title }, node.peer, this.cancellation.signal);
    const repository = await WorkbenchGitRepository.open(root);
    await this.options.transitions.run(repository.root, async () => {
      const mirror = new GitArcMirror(repository, this.options.resolveIdentity);
      const current = await mirror.read(threadId);
      if (current?.value.role === "source" && current.value.stopping) await mirror.writeNode(threadId, null);
    });
  }

  private async requireSource(caller: WorkbenchGitMirrorCaller, root: string) {
    await this.load();
    const source = this.sourceOf((await WorkbenchGitRepository.open(root)).root, caller.threadId);
    if (!source || source.folder) throw new Error("This thread does not mirror into another folder; start with `wb git mirror start`.");
    return source;
  }

  private async rewriteNode(source: Source, node: SourceNode) {
    const repository = await WorkbenchGitRepository.open(source.root);
    await this.options.transitions.run(repository.root, async () => {
      await new GitArcMirror(repository, this.options.resolveIdentity).writeNode(source.threadId, node);
    });
    source.node = node;
  }

  /** Where `threadId`'s shell commands run when it routes them to its peer; null runs them here. */
  async route(threadId: string, cwd: string): Promise<WorkbenchGitMirrorRoute | null> {
    await this.load();
    const thread = normalizeThreadId(threadId);
    for (const source of this.sources.values()) {
      if (source.threadId !== thread || source.folder || source.node.shell !== "peer") continue;
      const relative = path.relative(source.root, cwd);
      if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
      return { root: source.root, peer: source.node.peer, shell: source.node.peerFacts?.shell ?? null, platform: source.node.peerFacts?.platform ?? null };
    }
    return null;
  }

  /** Brings the routed thread's current content, its members' included, to the peer before a command runs there. */
  async barrier(threadId: string, root: string) {
    const source = this.sourceOf(root, threadId);
    if (!source) throw new Error("This thread stopped mirroring.");
    if (source.timer) {
      clearTimeout(source.timer);
      source.timer = null;
    }
    await this.enqueue(source, async () => {
      await this.push(source);
      await this.pushMembers(source);
    });
  }

  /**
   * A checkout under some mirrored folder gained or lost populated submodules: those folders' mirrors take them as
   * members now, instead of at their next sync.
   */
  async joinSubmodules(checkout: string) {
    await this.load();
    for (const folder of [...this.sources.values()].filter(source => !source.folder && isPathInside(checkout, source.root))) {
      await this.enqueue(folder, async () => { await this.pushMembers(folder); });
    }
  }

  /** Streams a command's pull-back send from the peer and writes what it may into this folder, or into its `submodule`. */
  async pullBack(threadId: string, root: string, sendId: string, submodule: string | null = null) {
    const folder = this.sourceOf(root, threadId);
    const source = folder && submodule ? this.membersOf(folder).find(member => member.submodule === submodule) ?? null : folder;
    if (!source) throw new Error(submodule ? `This thread no longer mirrors ${submodule}.` : "This thread stopped mirroring.");
    this.expectedPulls.add(sendId);
    try {
      const outcome = await this.options.relay({
        ...this.relayed(source), direction: "pull", sendId: GitMirrorSendIdSchema.parse(sendId),
      }, this.cancellation.signal);
      if (outcome.kind === "failed") throw new Error(outcome.failure);
      const repository = await WorkbenchGitRepository.open(source.root);
      const peer = { daemonId: source.node.peer.daemonId, projectId: source.node.peer.projectId };
      const staged = { ref: WorkbenchGitPeerTransport.mirrorStagingRef(peer, sendId), commit: "" };
      return await this.options.transitions.run(repository.root, async () => {
        const commit = await repository.readRef(staged.ref);
        if (!commit) throw new Error("The command's changes did not arrive.");
        const mirror = new GitArcMirror(repository, this.options.resolveIdentity);
        const manifest = await mirror.readSend(commit);
        if (manifest.kind !== "pullBack" || normalizeThreadId(manifest.threadId) !== source.threadId) throw new Error("The peer sent another thread's changes.");
        return await mirror.applyPullBack(source.threadId, manifest, { ref: staged.ref, commit });
      });
    } finally {
      this.expectedPulls.delete(sendId);
    }
  }

  // ---- HTTP sides of app-relayed sends ----

  /**
   * Commits this folder (or its `submodule`, for a member's send) holds that a send to it may skip: HEAD, and the
   * replica's or source's last content.
   */
  async haves(projectId: string, threadId: string, submodule?: string) {
    const repository = await this.repository(projectId, submodule);
    const node = await new GitArcMirror(repository, this.options.resolveIdentity).read(threadId);
    const head = await repository.headOrNull();
    return [...new Set([head, node?.content ?? null].filter((commit): commit is string => commit !== null))];
  }

  async bundle(projectId: string, sendId: string, haves: readonly string[], signal: AbortSignal, submodule?: string) {
    const repository = await this.repository(projectId, submodule);
    const sendRef = GitArcMirror.sendRef(sendId);
    const opened = await new WorkbenchGitPeerTransport(repository).bundleMirror(sendRef, haves, signal);
    // A send streams once, so its ref goes once streamed: a pull-back's sender never learns when it landed.
    const forget = () => GitObjectReadSession.detached(async () => await repository.deleteRef(sendRef)).catch(() => undefined);
    return { bundle: opened.bundle, done: opened.done.finally(forget) };
  }

  /** Whether a send may stream in without a folder grant: only pull-backs this daemon asked for. */
  expects(sendId: string) {
    return this.expectedPulls.has(sendId);
  }

  /**
   * Receives one send from `peer` into this folder, or into its `submodule` for a member: a pull-back this daemon asked
   * for stays staged for `pullBack`; an install lands as the sending thread's replica under that repository's lease,
   * unless two daemons are sending to each other at once, when the higher daemon id's install is refused so the other
   * proceeds.
   */
  async receive(projectId: string, peer: GitPeerAddress, sendId: string, callerThreadId: string, body: Readable, signal: AbortSignal,
    submodule?: string): Promise<GitMirrorReceiveResult> {
    const repository = await this.repository(projectId, submodule);
    const transport = new WorkbenchGitPeerTransport(repository);
    const staged = await transport.receiveMirror(peer, GitArcMirror.sendRef(sendId), sendId, body, signal);
    const mirror = new GitArcMirror(repository, this.options.resolveIdentity);
    let manifest: GitMirrorManifest;
    try {
      manifest = await mirror.readSend(staged.commit);
    } catch (error) {
      await repository.deleteRef(staged.ref, staged.commit);
      throw error;
    }
    if (manifest.kind === "pullBack") {
      if (!this.expects(sendId)) {
        await repository.deleteRef(staged.ref, staged.commit);
        throw new Error("This daemon did not ask for that pull-back.");
      }
      return { kind: "staged" };
    }
    if (normalizeThreadId(manifest.thread.threadId) !== normalizeThreadId(callerThreadId)) {
      await repository.deleteRef(staged.ref, staged.commit);
      return { kind: "denied", reason: "A thread may only mirror itself.", paths: [] };
    }
    const self = this.options.selfDaemonId();
    if ((this.outbound.get(peer.daemonId) ?? 0) > 0 && self !== null && peer.daemonId > self) {
      await repository.deleteRef(staged.ref, staged.commit);
      return { kind: "denied", reason: "Both folders are installing mirrors into each other at once; retry.", paths: [] };
    }
    return await this.options.transitions.run(repository.root, async () => {
      const result = await mirror.receiveInstall(peer, manifest as Extract<GitMirrorManifest, { kind: "install" }>,
        staged, GitArcMirror.peerFacts(this.options.shellKind()));
      if (result.kind !== "installed") await repository.deleteRef(staged.ref, staged.commit).catch(() => undefined);
      return result;
    });
  }

  // ---- replicas other daemons' threads hold here ----

  /** The folder root where `caller` holds a replica in `projectId`, or null. */
  async replicaRoot(caller: { daemonId: string; threadId: string }, projectId: string) {
    const root = await this.options.resolveRoot(projectId);
    const repository = root ? await WorkbenchGitRepository.tryOpen(root) : null;
    if (!repository) return null;
    const node = await new GitArcMirror(repository, this.options.resolveIdentity).read(caller.threadId);
    return node?.value.role === "replica" && node.value.source.daemonId === caller.daemonId ? repository.root : null;
  }

  /** A replica folder's whole worktree as a tree, measured before and after a command. */
  async snapshot(root: string) {
    const repository = await WorkbenchGitRepository.open(root);
    return await GitObjectReadSession.detached(async () => await repository.writeWorktreeTree("HEAD"));
  }

  /** Packs a replica command's changes between two worktree snapshots as a send its source pulls; null when none may go back. */
  async exportPullBack(root: string, threadId: string, before: string, after: string) {
    const repository = await WorkbenchGitRepository.open(root);
    return await GitObjectReadSession.detached(async () =>
      await new GitArcMirror(repository, this.options.resolveIdentity).exportPullBack(threadId, before, after));
  }

  /** The submodules of replica folder `root` where `caller` holds member replicas, by their path in it. */
  async replicaSubmodules(caller: { daemonId: string; threadId: string }, root: string) {
    const members: Array<{ path: string; root: string }> = [];
    for (const { absolute } of await readPopulatedGitSubmodules(root)) {
      const repository = await WorkbenchGitRepository.tryOpen(absolute);
      if (!repository) continue;
      const node = await new GitArcMirror(repository, this.options.resolveIdentity).read(caller.threadId);
      if (node?.value.role !== "replica" || node.value.source.daemonId !== caller.daemonId) continue;
      members.push({ path: path.relative(root, absolute).split(path.sep).join("/"), root: repository.root });
    }
    return members;
  }

  /** Drops `caller`'s replica in folder `projectId` and its member replicas there, returning their paths to HEAD. */
  async removeReplica(caller: { daemonId: string; threadId: string }, projectId: string) {
    const root = await this.replicaRoot(caller, projectId);
    if (!root) return { restored: 0, kept: [] };
    let restored = 0;
    const kept: Array<{ path: string; reason: string }> = [];
    for (const target of [...await this.replicaSubmodules(caller, root), { path: null, root }]) {
      const repository = await WorkbenchGitRepository.open(target.root);
      const removed = await this.options.transitions.run(target.root, async () =>
        await new GitArcMirror(repository, this.options.resolveIdentity).removeReplica(caller.threadId));
      restored += removed.restored;
      kept.push(...removed.kept.map(item => target.path ? { ...item, path: `${target.path}/${item.path}` } : item));
    }
    return { restored, kept: kept.slice(0, 200) };
  }

  /** Settlement: removes every replica `caller` holds in any catalogued folder; resolves how many. */
  async releaseReplicas(caller: { daemonId: DaemonId; threadId: string }) {
    let removed = 0;
    for (const { projectId } of await this.options.projects()) {
      if (!await this.replicaRoot(caller, projectId)) continue;
      await this.removeReplica(caller, projectId);
      removed += 1;
    }
    return removed;
  }

  /** Mirrored threads between `root` and each peer folder, either way. */
  async counts(root: string, peers: readonly GitPeerAddress[]) {
    const repository = await WorkbenchGitRepository.tryOpen(root);
    if (!repository || !peers.length) return new Map<string, { outbound: number; inbound: number }>();
    const nodes = await new GitArcMirror(repository, this.options.resolveIdentity).list();
    const counts = new Map(peers.map(peer => [`${peer.daemonId}/${peer.projectId}`, { outbound: 0, inbound: 0 }]));
    for (const { value } of nodes) {
      const address = value.role === "source" ? value.peer : value.source;
      const count = counts.get(`${address.daemonId}/${address.projectId}`);
      if (!count) continue;
      if (value.role === "source" && !value.stopping) count.outbound += 1;
      if (value.role === "replica") count.inbound += 1;
    }
    return counts;
  }

  /** A folder's repository, or with `submodule` the repository of that populated submodule of it, checked as one. */
  private async repository(projectId: string, submodule?: string) {
    const root = await this.options.resolveRoot(projectId);
    const repository = root ? await WorkbenchGitRepository.tryOpen(root) : null;
    if (!repository) throw new GitMirrorUnavailableError("This folder is not a Git checkout.");
    if (!submodule) return repository;
    const target = normalizePathKey(path.resolve(repository.root, submodule));
    const found = (await readPopulatedGitSubmodules(repository.root)).find(({ absolute }) => normalizePathKey(absolute) === target);
    if (!found) throw new GitMirrorUnavailableError(`${submodule} is not a populated submodule of this folder.`);
    return await WorkbenchGitRepository.open(found.absolute);
  }

  private relayed(source: Source) {
    return {
      caller: { threadId: WorkbenchThreadIdSchema.parse(source.threadId), title: source.title.slice(0, 512) },
      projectId: source.projectId, peer: { daemonId: source.node.peer.daemonId, projectId: source.node.peer.projectId },
      ...source.submodule ? { submodule: source.submodule } : {},
    };
  }
}
