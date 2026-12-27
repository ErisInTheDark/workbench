/*
 * Exports:
 * - default WorkbenchGitPeerSync: own each observed folder's upstream position and peers (its logical project's other
 *   folders on any daemon, worktrees of its own checkout aside), fetch a peer's branch whenever its HEAD moves, Pull from
 *   and fast-forward or force Push to one peer as a remote, clone a folder into a new project folder on any daemon, and
 *   fetch a named peer, copy a folder into one of its folders, stream an approved arc transfer into one, or carry a
 *   thread mirror (and its submodule members) for a daemon's agent; peer rows
 *   count threads mirroring between the folders.
 * - WorkbenchGitPeersFact: observed peer rows and freshness.
 */
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import {
  WorkspaceGitPeers, type GitBranchPosition, type GitPeerAddress, type GitPeerClone, type GitPeerCloneIntoOutcome,
  type GitPeerCloneIntoRequest, type GitPeerFetchOutcome, type GitPeerFetchQuestion, type GitPeerStatus, type GitPeerTransfer,
  type GitPeerTransferResult,
} from "workbench-shared/workbench/git/git-peer-contracts";
import type { GitArcSendOutcome, GitArcSendRequest } from "workbench-shared/workbench/git/git-arc-transfer-contracts";
import type { GitMirrorRelayOutcome, GitMirrorRelayRequest } from "workbench-shared/workbench/git/git-mirror-contracts";
import type { ProjectCreateResult } from "workbench-shared/workbench/project/project-creation";
import type { WorkspaceSourcePhase } from "workbench-shared/workbench/workspace/workspace-observation";
import type { DaemonId } from "workbench-shared/workbench/identity";
import { ProjectFolderAddress } from "workbench-shared/workbench/project/project-folder-address";
import { isNestedLocation } from "workbench-shared/workbench/project/workbench-project-projection";
import type WorkbenchDaemonSource from "./WorkbenchDaemonSource";
import type WorkbenchWorkspaceController from "./WorkbenchWorkspaceController";
import { GIT_PEER_UNSUPPORTED, type GitPeerLocation } from "./WorkbenchGitPeerRelay";
import type WorkbenchGitPeerRelay from "./WorkbenchGitPeerRelay";

type Observation = ReturnType<WorkbenchDaemonSource["observe"]>;

export interface WorkbenchGitPeersFact {
  phase: WorkspaceSourcePhase;
  failure: string | null;
  data: WorkspaceGitPeers | null;
}

interface Peer extends GitPeerAddress {
  hostname: string;
  rootPath: string;
  observed: boolean;
}

interface FetchAttempt {
  head: string;
  failure: { unsupported: boolean; message: string } | null;
}

interface Entry {
  location: GitPeerLocation;
  listeners: Set<() => void>;
  peers: Peer[];
  own: { key: string; observation: Observation } | null;
  /** Each peer's own branch position, read to notice its HEAD moving. */
  remotes: Map<string, Observation>;
  /** The last fetch started per peer, keyed by the peer HEAD it chased. */
  attempts: Map<string, FetchAttempt>;
  fact: WorkbenchGitPeersFact;
  stop: Array<() => void>;
}

const peerKey = (peer: GitPeerAddress) => `${peer.daemonId}/${peer.projectId}`;

function bounded(error: unknown) {
  return (error instanceof Error ? error.message : "Peer sync failed.").replace(/\p{Cc}/gu, " ").slice(0, 512);
}

export default class WorkbenchGitPeerSync {
  private readonly entries = new Map<string, Entry>();
  private readonly transfers = new Set<string>();
  private closed = false;

  constructor(private readonly options: {
    sources: {
      get(id: DaemonId): Pick<WorkbenchDaemonSource, "available" | "observe"> | null;
      subscribe(listener: () => void): () => void;
    };
    workspace: Pick<WorkbenchWorkspaceController, "getSnapshot" | "subscribe">;
    relay: Pick<WorkbenchGitPeerRelay, "fetch" | "inspect" | "integrate" | "clone" | "cloneInto" | "sendArc" | "sendMirror">;
    log: ProcessLogPort;
  }) {}

  private get relay() { return this.options.relay; }

  observe(target: GitPeerLocation, listener: () => void) {
    if (this.closed) throw new Error("Peer sync is reloading.");
    // Locations travel into strict daemon bodies, so only the address fields are kept.
    const location = { daemonId: target.daemonId, projectId: target.projectId };
    const key = peerKey(location);
    let entry = this.entries.get(key);
    if (!entry) {
      const created: Entry = {
        location, listeners: new Set(), peers: [], own: null, remotes: new Map(), attempts: new Map(),
        fact: { phase: "pending", failure: null, data: null }, stop: [],
      };
      entry = created;
      this.entries.set(key, created);
      created.stop.push(this.options.workspace.subscribe(() => this.refresh(created)),
        this.options.sources.subscribe(() => this.refresh(created)));
      this.refresh(created);
    }
    const retained = entry;
    retained.listeners.add(listener);
    return {
      read: () => retained.fact,
      release: () => {
        if (!retained.listeners.delete(listener) || retained.listeners.size) return;
        this.retire(retained);
      },
    };
  }

  /**
   * Peers behave as remotes. Pull integrates the peer's branch into the folder alone; Push fast-forwards the peer to the
   * folder and refuses while any remote holds commits the folder lacks. Force push replaces the peer's branch, which the
   * peer refuses while it holds a commit without an equivalent here. Only the receiving checkout ever changes.
   */
  async transfer(input: GitPeerTransfer): Promise<GitPeerTransferResult> {
    if (this.closed) throw new Error("Peer sync is reloading.");
    const location = { daemonId: input.location.daemonId, projectId: input.location.projectId };
    const peer = { daemonId: input.peer.daemonId, projectId: input.peer.projectId };
    const entry = this.entries.get(peerKey(location));
    const branch = entry?.fact.data?.branch;
    if (!entry || !branch) throw new Error("This folder's branch is not known yet.");
    const known = entry.peers.find(candidate => peerKey(candidate) === peerKey(peer));
    if (!known) throw new Error("That folder is not a visible peer of this one.");
    const [receiver, sender] = input.action === "pull" ? [location, peer] : [peer, location];
    const keys = [peerKey(receiver), peerKey(sender)];
    if (keys.some(key => this.transfers.has(key))) throw new Error("A transfer involving one of these folders is already running.");
    for (const key of keys) this.transfers.add(key);
    let progress: Extract<GitPeerTransferResult, { kind: "blocked" }>["progress"] = "none";
    const warnings: string[] = [];
    const blocked = (reason: string, conflicts: string[] = []): GitPeerTransferResult =>
      ({ kind: "blocked", location: receiver, progress, reason: [reason, ...warnings].join(" ").slice(0, 1024), conflicts });
    const checkOpen = () => { if (this.closed) throw new Error("Peer sync reloaded; refresh and retry to finish."); };
    const force = input.action === "push" && input.force === true;
    const pullFirst = (remote: string, behind: number) =>
      blocked(`Pull first: ${remote} has ${behind} commit${behind === 1 ? "" : "s"} this folder lacks.`);
    try {
      const waiting = input.action === "push" && entry.fact.data ? WorkspaceGitPeers.pullFirst(entry.fact.data) : null;
      if (waiting) return pullFirst(waiting.remote, waiting.behind);
      const incoming = await this.relay.fetch(sender, receiver, branch);
      checkOpen();
      const destination = await this.relay.inspect(receiver, sender, branch);
      if (destination.incoming !== incoming) return blocked("The incoming branch changed during inspection; refresh and try again.");
      if (!destination.behind) return { kind: "current" };
      const mode = input.action === "pull" ? input.mode : force ? "replace" : "fastForward";
      if (destination.ahead && input.action === "push" && !force) return pullFirst(`${known.hostname}:${known.rootPath}`, destination.ahead);
      if (destination.ahead && mode === "fastForward") return blocked("Branches have diverged; choose merge or rebase.");
      checkOpen();
      progress = "uncertain";
      const result = await this.relay.integrate(receiver, sender, branch, {
        mode: mode === "rebase" ? "replay" : mode, expectedHead: destination.head, incoming,
      });
      if (result.kind === "blocked") {
        progress = "none";
        return blocked(result.reason ?? "Incoming work needs resolution.", result.conflicts);
      }
      if (result.kind === "current") return { kind: "current" };
      warnings.push(...result.warnings);
      try {
        checkOpen();
        await this.relay.fetch(receiver, sender, branch);
      } catch (error) {
        warnings.push(bounded(`Work integrated, but the peer tracking ref could not be refreshed: ${bounded(error)}`));
      }
      return { kind: "applied", mode, fromSha: destination.head, toSha: result.toSha, warnings };
    } catch (error) {
      return blocked(bounded(error));
    } finally {
      for (const key of keys) this.transfers.delete(key);
    }
  }

  /** Clones a visible folder into a new project folder on any daemon; a folder mid-transfer waits for it to finish. */
  async clone(input: GitPeerClone): Promise<ProjectCreateResult> {
    if (this.closed) throw new Error("Peer sync is reloading.");
    const source = { daemonId: input.source.daemonId, projectId: input.source.projectId };
    const known = this.options.workspace.getSnapshot().projects.some(project => project.locations.some(item =>
      item.target.daemonId === source.daemonId && item.target.projectId === source.projectId));
    if (!known) throw new Error("That folder is not in this workspace.");
    const key = peerKey(source);
    if (this.transfers.has(key)) throw new Error("That folder is already pulling or pushing; try again when it finishes.");
    this.transfers.add(key);
    try {
      return await this.relay.clone(source, input.destination);
    } finally {
      this.transfers.delete(key);
    }
  }

  /** Answers a daemon's agent: copy a visible folder into an empty folder of that daemon's own folder; a folder mid-transfer waits for it to finish. */
  async cloneIntoForAgent(daemonId: DaemonId, request: GitPeerCloneIntoRequest): Promise<GitPeerCloneIntoOutcome> {
    if (this.closed) throw new Error("Peer sync is reloading.");
    const source = { daemonId: request.source.daemonId, projectId: request.source.projectId };
    const known = this.options.workspace.getSnapshot().projects.some(project => project.locations.some(item =>
      item.target.daemonId === source.daemonId && item.target.projectId === source.projectId));
    if (!known) return { kind: "failed", failure: "That folder is not in this workspace." };
    const key = peerKey(source);
    if (this.transfers.has(key)) return { kind: "failed", failure: "That folder is already pulling or pushing; try again when it finishes." };
    this.transfers.add(key);
    try {
      const { origin } = await this.relay.cloneInto(source, { daemonId, projectId: request.projectId, path: request.path });
      return { kind: "cloned", origin };
    } catch (error) {
      return { kind: "failed", failure: bounded(error) };
    } finally {
      this.transfers.delete(key);
    }
  }

  /** Answers a daemon's agent: fetch the named peer's branch into that daemon's folder and say which peer it was. */
  async fetchForAgent(daemonId: DaemonId, question: GitPeerFetchQuestion): Promise<GitPeerFetchOutcome> {
    if (this.closed) throw new Error("Peer sync is reloading.");
    const location = { daemonId, projectId: question.projectId };
    const peers = this.findPeers(location);
    const matches = ProjectFolderAddress.matchHost(peers, question.host, question.folder);
    const listed = peers.map(peer => `${peer.hostname}:${peer.rootPath}`).join(", ") || "none";
    if (!matches.length) return { kind: "failed", failure: `No visible peer folder matches ${question.host}${question.folder ? `:${question.folder}` : ""}. Peers: ${listed}.` };
    if (matches.length > 1) return { kind: "failed", failure: `Several folders on ${question.host} match; name one as <host>:<folder>. Peers: ${listed}.` };
    const peer = matches[0]!;
    const address = { daemonId: peer.daemonId, projectId: peer.projectId };
    const tip = await this.relay.fetch(address, location, question.branch);
    return { kind: "fetched", peer: address, hostname: peer.hostname, rootPath: peer.rootPath, tip };
  }

  /** Answers a daemon's agent: stream its approved arc transfer into another folder of the same project. */
  async sendArcForAgent(daemonId: DaemonId, request: GitArcSendRequest): Promise<GitArcSendOutcome> {
    if (this.closed) throw new Error("Peer sync is reloading.");
    const sender = { daemonId, projectId: request.projectId };
    const target = this.findPeers(sender).find(peer => peer.daemonId === request.target.daemonId && peer.projectId === request.target.projectId);
    if (!target) return { kind: "failed", failure: "Arc work can only be sent to another folder of the same project." };
    await this.relay.sendArc(sender, request.target, {
      branch: request.branch, transferId: request.transferId, callerThreadId: request.caller.threadId,
    });
    return { kind: "sent", transferId: request.transferId };
  }

  /**
   * Answers a daemon's thread mirror: stream one send between its folder and a peer folder of the same project, fast-forward
   * that peer's branch to its own, or copy its folder onto `cloneTo` first.
   */
  async mirrorForAgent(daemonId: DaemonId, request: GitMirrorRelayRequest,
    cloneTo: { daemonId: DaemonId; hostname: string } | null): Promise<GitMirrorRelayOutcome> {
    if (this.closed) throw new Error("Peer sync is reloading.");
    const own = { daemonId, projectId: request.projectId };
    try {
      if (request.direction === "clone") {
        if (!cloneTo) return { kind: "failed", failure: `No daemon this app reaches is named ${request.host}.` };
        const created = await this.clone({ source: own, destination: { daemonId: cloneTo.daemonId, parentPath: request.parentPath, name: request.name } });
        if (!created.accepted) return { kind: "failed", failure: `The copy was refused on ${cloneTo.hostname}: ${created.reason}.` };
        if (!created.projectId) {
          return { kind: "failed", failure: `Copied to ${cloneTo.hostname}:${created.path}, which is not a project yet; mirror into it with --to once it appears.` };
        }
        return { kind: "cloned", daemonId: cloneTo.daemonId, projectId: created.projectId, hostname: cloneTo.hostname, rootPath: created.path };
      }
      const peer = { daemonId: request.peer.daemonId, projectId: request.peer.projectId };
      if (!this.findPeers(own).some(candidate => peerKey(candidate) === peerKey(peer))) {
        return { kind: "failed", failure: "Threads can only mirror into another folder of the same project." };
      }
      if (request.direction === "follow") {
        if (!request.submodule) return await this.follow(own, peer, request.branch);
        // A member's branch lives in each folder's catalogued submodule folder.
        const [ownMember, peerMember] = [this.submoduleFolder(own, request.submodule), this.submoduleFolder(peer, request.submodule)];
        if (!ownMember || !peerMember) return { kind: "failed", failure: `${request.submodule} is not a catalogued folder on both devices.` };
        return await this.follow(ownMember, peerMember, request.branch);
      }
      const [sender, receiver] = request.direction === "push" ? [own, peer] : [peer, own];
      const result = await this.relay.sendMirror(sender, receiver, {
        sendId: request.sendId, threadId: request.caller.threadId, callerThreadId: request.caller.threadId,
        submodule: request.submodule ?? null,
      });
      return { kind: "done", result };
    } catch (error) {
      return { kind: "failed", failure: bounded(error) };
    }
  }

  /** Fast-forwards `peer`'s branch to `own`'s when it is strictly behind, as a peer push would. */
  private async follow(own: GitPeerLocation, peer: GitPeerLocation, branch: string): Promise<GitMirrorRelayOutcome> {
    const incoming = await this.relay.fetch(own, peer, branch);
    const destination = await this.relay.inspect(peer, own, branch);
    if (!destination.behind) return { kind: "followed", state: "current", reason: null };
    if (destination.ahead) return { kind: "followed", state: "blocked", reason: `it has ${destination.ahead} commits this folder lacks` };
    const result = await this.relay.integrate(peer, own, branch, { mode: "fastForward", expectedHead: destination.head, incoming });
    return result.kind === "blocked" ? { kind: "followed", state: "blocked", reason: result.reason ?? null }
      : { kind: "followed", state: result.kind === "current" ? "current" : "applied", reason: null };
  }

  /** The catalogued nested folder at `submodule` inside `folder`, on the same daemon; null when that daemon lists none. */
  private submoduleFolder(folder: GitPeerLocation, submodule: string): GitPeerLocation | null {
    const locations = this.options.workspace.getSnapshot().projects.flatMap(project => project.locations);
    const parts = (rootPath: string) => rootPath.split(/[\\/]+/u).filter(Boolean);
    const container = locations.find(item => item.target.daemonId === folder.daemonId && item.target.projectId === folder.projectId);
    if (!container) return null;
    const wanted = [...parts(container.rootPath), ...submodule.split("/")].join("/");
    const found = locations.find(item => item.target.daemonId === folder.daemonId && isNestedLocation(item)
      && parts(item.rootPath).join("/") === wanted);
    return found ? { daemonId: found.target.daemonId, projectId: found.target.projectId } : null;
  }

  dispose() {
    this.closed = true;
    for (const entry of this.entries.values()) this.retire(entry);
  }

  private retire(entry: Entry) {
    for (const stop of entry.stop.splice(0)) stop();
    entry.own?.observation.release();
    entry.own = null;
    for (const observation of entry.remotes.values()) observation.release();
    entry.remotes.clear();
    entry.listeners.clear();
    if (this.entries.get(peerKey(entry.location)) === entry) this.entries.delete(peerKey(entry.location));
  }

  /** The logical project's other folders, on any daemon, except worktrees sharing this folder's checkout. */
  private findPeers(location: GitPeerLocation): Peer[] {
    const same = (item: { target: GitPeerLocation }) =>
      item.target.daemonId === location.daemonId && item.target.projectId === location.projectId;
    const project = this.options.workspace.getSnapshot().projects.find(candidate => candidate.locations.some(same));
    const checkout = ProjectFolderAddress.checkoutRoot(project?.locations.find(same)?.rootPath ?? "");
    return (project?.locations ?? []).filter(item => !same(item)
      && (item.daemonId !== location.daemonId || ProjectFolderAddress.checkoutRoot(item.rootPath) !== checkout)).map(item => ({
      daemonId: item.target.daemonId, projectId: item.target.projectId, hostname: item.hostname, rootPath: item.rootPath,
      observed: item.project !== null,
    }));
  }

  private refresh(entry: Entry) {
    if (this.closed || this.entries.get(peerKey(entry.location)) !== entry) return;
    entry.peers = this.findPeers(entry.location);
    const addresses = entry.peers.map(peer => ({ daemonId: peer.daemonId, projectId: peer.projectId }));
    const ownKey = JSON.stringify(addresses);
    const source = this.options.sources.get(entry.location.daemonId);
    if (entry.own && (entry.own.key !== ownKey || !source)) {
      entry.own.observation.release();
      entry.own = null;
    }
    if (!entry.own && source) {
      entry.own = { key: ownKey, observation: source.observe({
        kind: "branchPosition", projectId: entry.location.projectId, peers: addresses,
      }, () => this.refresh(entry)) };
    }
    const wanted = new Set(entry.peers.map(peerKey));
    for (const [key, observation] of entry.remotes) {
      if (wanted.has(key)) continue;
      observation.release();
      entry.remotes.delete(key);
      entry.attempts.delete(key);
    }
    for (const peer of entry.peers) {
      const key = peerKey(peer);
      const peerSource = this.options.sources.get(peer.daemonId);
      if (entry.remotes.has(key) || !peerSource) continue;
      entry.remotes.set(key, peerSource.observe({ kind: "branchPosition", projectId: peer.projectId, peers: [] },
        () => this.refresh(entry)));
    }
    this.project(entry);
  }

  private project(entry: Entry) {
    const own = entry.own?.observation.getSnapshot();
    const position = own?.value?.kind === "branchPosition" ? own.value.position : null;
    const peers = entry.peers.map(peer => this.peerStatus(entry, peer, position));
    const upstream = position?.upstream ?? null;
    const fact: WorkbenchGitPeersFact = !entry.own && !entry.peers.length
      ? { phase: "current", failure: null, data: { branch: null, upstream: null, peers: [] } }
      : { phase: own?.phase ?? "pending", failure: own?.failure ?? null,
        data: position || peers.length ? { branch: position?.branch ?? null, upstream, peers } : null };
    if (areDeeplyEqual(entry.fact, fact)) return;
    entry.fact = fact;
    for (const listener of [...entry.listeners]) {
      try { listener(); }
      catch (error) { this.options.log({ source: "GIT", subject: "peer sync observer", status: "failed", error }); }
    }
  }

  private peerStatus(entry: Entry, peer: Peer, position: GitBranchPosition | null): GitPeerStatus {
    const mirrors = position?.peers.find(item => item.daemonId === peer.daemonId && item.projectId === peer.projectId)?.mirrors;
    const base = { daemonId: peer.daemonId, projectId: peer.projectId,
      hostname: peer.hostname, rootPath: peer.rootPath, ahead: 0, behind: 0, replaced: 0, failure: null, ...mirrors ? { mirrors } : {} };
    const remote = entry.remotes.get(peerKey(peer))?.getSnapshot();
    const source = this.options.sources.get(peer.daemonId);
    if (!source?.available || !peer.observed) return { ...base, state: "offline" };
    if (!remote || remote.phase === "pending" || !position) return { ...base, state: "pending" };
    const attempt = entry.attempts.get(peerKey(peer));
    if (remote.phase === "failed" || remote.phase === "unavailable") {
      // A daemon predating peer sync rejects the observation; one transfer attempt tells that apart from a real failure.
      if (position.branch) this.fetch(entry, peer, position.branch, `failed:${remote.failure ?? ""}`);
      return attempt?.failure?.unsupported ? { ...base, state: "unsupported", failure: attempt.failure.message }
        : { ...base, state: "failed", failure: remote.failure };
    }
    const theirs = remote.value?.kind === "branchPosition" ? remote.value.position : null;
    if (!theirs) return { ...base, state: "pending" };
    if (!position.branch || theirs.branch !== position.branch) return { ...base, state: "otherBranch" };
    const counted = position.peers.find(item => item.daemonId === peer.daemonId && item.projectId === peer.projectId);
    const counts = { ahead: counted?.ahead ?? 0, behind: counted?.behind ?? 0, replaced: counted?.replaced ?? 0 };
    if (!theirs.head || counted?.tip === theirs.head) return { ...base, ...counts, state: "current" };
    this.fetch(entry, peer, position.branch, theirs.head);
    const failure = entry.attempts.get(peerKey(peer))?.failure;
    return failure ? { ...base, ...counts, state: failure.unsupported ? "unsupported" : "failed", failure: failure.message }
      : { ...base, ...counts, state: "pending" };
  }

  /** One fetch per peer HEAD, so a failure waits for the peer to move instead of looping. Only the tracking ref moves. */
  private fetch(entry: Entry, peer: Peer, branch: string, head: string) {
    const key = peerKey(peer);
    if (entry.attempts.get(key)?.head === head) return;
    const attempt: FetchAttempt = { head, failure: null };
    entry.attempts.set(key, attempt);
    void this.relay.fetch({ daemonId: peer.daemonId, projectId: peer.projectId }, entry.location, branch).catch(error => {
      const unsupported = error instanceof Error && error.name === GIT_PEER_UNSUPPORTED;
      attempt.failure = { unsupported, message: bounded(error) };
      if (!unsupported) this.options.log({ source: "GIT", subject: `peer fetch from ${peer.hostname}`, status: "failed", error: attempt.failure.message });
      if (entry.attempts.get(key) === attempt) this.project(entry);
    });
  }
}
