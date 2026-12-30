/*
 * Exports:
 * - default WorkbenchAgentRelay: answer daemons' agent relay requests (resolve targets, including other projects' named folders,
 *   read summaries, answered once every thread is found, forward calls to their target
 *   daemon, fetch peer branches, copy folders into the asking daemon's folders, send arc transfers, carry thread mirror sends, and for this app's own attached daemon only, its app view and draft
 *   attachments) stamping each with the daemon whose connection asked; describe this app's reach and
 *   its user's availability to every daemon;
 *   and carry out users' network approvals (their own, or a personal agent's relayed for them) and pill revocations, which write
 *   grants onto the daemons that enforce them.
 */
import type { DaemonId } from "workbench-shared/workbench/identity";
import type { WorkbenchLogicalProject, WorkbenchLogicalProjectLocation } from "workbench-shared/types";
import { NetworkAccessDecision, type NetworkTarget } from "workbench-shared/workbench/network/network-access";
import { NetworkGrant, type NetworkGrantCreate } from "workbench-shared/workbench/network/network-grants";
import type {
  RelayOutcome, RelayPresence, RelayRemoteSummary, RelayRequest, RelayResolved, RelayResolveTarget,
} from "workbench-shared/workbench/network/network-relay-contracts";
import { ProjectFolderAddress } from "workbench-shared/workbench/project/project-folder-address";
import type { LocatedThreadSummary } from "workbench-shared/workbench/thread/thread-summary";
import type { WorkspaceNetworkRevoke } from "workbench-shared/workbench/workspace/workspace-commands";
import type {
  GitPeerCloneIntoOutcome, GitPeerCloneIntoRequest, GitPeerFetchOutcome, GitPeerFetchQuestion,
} from "workbench-shared/workbench/git/git-peer-contracts";
import type { GitArcSendOutcome, GitArcSendRequest } from "workbench-shared/workbench/git/git-arc-transfer-contracts";
import type { GitMirrorRelayOutcome, GitMirrorRelayRequest } from "workbench-shared/workbench/git/git-mirror-contracts";
import type WorkbenchDaemonSource from "./WorkbenchDaemonSource";
import type WorkbenchWorkspaceThreads from "./WorkbenchWorkspaceThreads";
import type WorkbenchAgentAppView from "./WorkbenchAgentAppView";

/** How long a relayed call may wait for a sleeping or reconnecting target daemon to come up. */
const TARGET_CONNECT_TIMEOUT_MS = 30_000;

type Source = Pick<WorkbenchDaemonSource, "id" | "available" | "retain" | "subscribe" | "getSnapshot" | "observe" | "daemon" | "request">;

function bounded(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/\p{Cc}/gu, " ").slice(0, 1000);
}

export default class WorkbenchAgentRelay {
  constructor(private readonly options: {
    sources: { all(): Source[]; get(id: DaemonId): Source | null; readonly attached: Pick<Source, "id"> | null };
    threads: Pick<WorkbenchWorkspaceThreads, "withThread">;
    appView: Pick<WorkbenchAgentAppView, "read" | "attachment">;
    workspace: { getSnapshot(): { projects: readonly WorkbenchLogicalProject[] } };
    fetchPeer(daemonId: DaemonId, question: GitPeerFetchQuestion): Promise<GitPeerFetchOutcome>;
    /** Copies another daemon's folder into a folder of `daemonId`'s project. */
    cloneInto(daemonId: DaemonId, request: GitPeerCloneIntoRequest): Promise<GitPeerCloneIntoOutcome>;
    sendArc(daemonId: DaemonId, request: GitArcSendRequest): Promise<GitArcSendOutcome>;
    /** One thread mirror request of `daemonId`; a copy names the daemon of the device it goes to. */
    mirror(daemonId: DaemonId, request: GitMirrorRelayRequest,
      cloneTo: { daemonId: DaemonId; hostname: string } | null): Promise<GitMirrorRelayOutcome>;
    /** Whether this app's user marked themselves available. */
    userAvailable(): boolean;
    signal: AbortSignal;
  }) {}

  /** Daemons this app can open threads on: every source it still has access to. */
  reach(): Set<DaemonId> {
    return new Set(this.options.sources.all().filter(source => source.getSnapshot().connection !== "revoked").map(source => source.id));
  }

  /**
   * What one daemon learns from this app: its own identity, the daemons the app reaches, whether it is only standing by, and whether
   * its user is available.
   */
  presence(source: Source, standby: boolean): RelayPresence {
    const daemons = this.options.sources.all().filter(item => item.getSnapshot().connection !== "revoked")
      .map(item => ({ daemonId: item.id, hostname: item.getSnapshot().hostname }));
    return {
      self: { daemonId: source.id, hostname: source.getSnapshot().hostname }, standby, daemons, userAvailable: this.options.userAvailable(),
    };
  }

  /**
   * Answers one request that arrived on `origin`'s connection. `accept` stops the asking daemon's acceptance deadline once
   * this app takes the request; an `unreachable` answer still guarantees nothing ran.
   */
  async answer(origin: Source, request: RelayRequest, accept: () => void): Promise<RelayOutcome> {
    try {
      switch (request.kind) {
        case "resolve": {
          accept();
          return { kind: "answered", result: { targets: await Promise.all(request.targets.map(target => this.resolve(origin, target))) } };
        }
        case "summary": {
          accept();
          return { kind: "answered", result: { summaries: await this.summaries(request.threadIds) } };
        }
        case "gitPeerFetch": {
          accept();
          return { kind: "answered", result: await this.options.fetchPeer(origin.id, request.question) };
        }
        case "gitPeerCloneInto": {
          accept();
          // The asking connection's daemon receives the copy; its agent's user already approved it.
          return { kind: "answered", result: await this.options.cloneInto(origin.id, request.request) };
        }
        case "gitArcSend": {
          accept();
          // The asking connection's daemon is both the sender and the calling thread's daemon.
          return { kind: "answered", result: await this.options.sendArc(origin.id, request.request) };
        }
        case "gitMirror": {
          accept();
          const mirror = request.request;
          if (mirror.direction !== "clone") return { kind: "answered", result: await this.options.mirror(origin.id, mirror, null) };
          const device = this.device(mirror.host);
          return { kind: "answered", result: device
            ? await this.options.mirror(origin.id, mirror, { daemonId: device.id, hostname: device.getSnapshot().hostname })
            : { kind: "failed", failure: `No daemon this app reaches is named ${mirror.host}.` } };
        }
        case "appView":
        case "appAttachment": {
          // App state belongs to its device: only this app's own attached daemon reads it; others ask their own app.
          if (origin.id !== this.options.sources.attached?.id) {
            return { kind: "unreachable", failure: "This Workbench app runs on another device." };
          }
          accept();
          return { kind: "answered", result: request.kind === "appView"
            ? await this.options.appView.read(origin.id, request.request)
            : await this.options.appView.attachment(origin.id, request.request) };
        }
        case "networkGrant": {
          accept();
          // The asking daemon answers its own prompt; it may only have grants written for its own threads.
          await this.grantNetwork(request.threadId, request.requestKey, { daemonId: origin.id, answer: false });
          return { kind: "answered", result: { granted: true } };
        }
        case "execute": {
          const target = this.options.sources.get(request.targetDaemonId);
          if (!target || target.getSnapshot().connection === "revoked") {
            return { kind: "unreachable", failure: "This Workbench app does not reach that daemon." };
          }
          // A sleeping or reconnecting target may take longer to come up than the asking daemon waits for acceptance.
          accept();
          const release = target.retain();
          try {
            try { await this.connected(target, this.options.signal); }
            catch (error) { return { kind: "unreachable", failure: bounded(error) }; }
            // The caller's daemon and hostname come from the connection the request arrived on, never from its payload.
            const outcome = await target.daemon.network.execute({
              caller: { daemonId: origin.id, hostname: origin.getSnapshot().hostname, threadId: request.caller.threadId, title: request.caller.title },
              call: request.call,
            });
            return { kind: "answered", result: outcome };
          } finally { release(); }
        }
      }
    } catch (error) {
      return { kind: "failed", failure: bounded(error) };
    }
  }

  /** The reachable daemon whose device is named `host`. */
  private device(host: string) {
    return this.options.sources.all().find(item => item.getSnapshot().hostname.toLowerCase() === host.toLowerCase()
      && item.getSnapshot().connection !== "revoked") ?? null;
  }

  /** A user approved a pending network prompt: write its grants, then answer it. */
  async approve(threadId: string, requestKey: string) {
    await this.grantNetwork(threadId, requestKey, { daemonId: null, answer: true });
    return { approved: true as const };
  }

  /**
   * Write the grant a pending network prompt asks for onto its target (and the reply grant back). The user's own approval also
   * answers it; a relayed one leaves answering to the asking daemon, whose thread it must be.
   */
  private async grantNetwork(threadId: string, requestKey: string, by: { daemonId: DaemonId | null; answer: boolean }) {
    const daemonId = by.daemonId;
    await this.options.threads.withThread(threadId, async (source, owner) => {
      if (daemonId && source.id !== daemonId) throw new Error("That network prompt is not on the asking daemon.");
      const summary = (await this.summaries([owner.identity.threadId]))[owner.identity.threadId];
      const pending = summary?.summary.row.pendingQuestionnaire;
      const permission = pending?.requestKey === requestKey ? pending.request.permission : undefined;
      const target = permission?.kind === "network" ? permission.target : undefined;
      if (!summary || !pending || !target) throw new Error("That network prompt is no longer pending.");
      const targetSource = this.options.sources.get(target.daemonId);
      if (!targetSource || targetSource.getSnapshot().connection === "revoked") {
        throw new Error("You don't have access to the daemon this agent wants to network with. Either gain access or approve this prompt from another device.");
      }
      const caller = { daemonId: source.id, hostname: source.getSnapshot().hostname, threadId: owner.identity.threadId, title: summary.summary.row.title };
      const release = targetSource.retain();
      try {
        await this.connected(targetSource, this.options.signal);
        await targetSource.daemon.network.grants.create(grantFor(target, caller));
      } finally { release(); }
      if (target.kind === "thread") {
        // The target thread may answer the thread that reached it, and nothing more.
        await source.daemon.network.grants.create({
          kind: "message", callerDaemonId: target.daemonId, callerThreadId: target.threadId, callerHostname: target.hostname,
          callerTitle: target.title, targetThreadId: owner.identity.threadId, targetProjectId: null, targetLabel: caller.title,
        });
      }
      if (!by.answer) return;
      await source.daemon.threads.questionnaire.respond({
        projectId: owner.location.projectId, threadId: owner.identity.threadId, harness: owner.identity.provider,
        requestKey, response: NetworkAccessDecision.response(true), insertAfterItemId: null, insertAfterItemIndex: null,
      });
    }, this.options.signal);
  }

  async revoke(request: WorkspaceNetworkRevoke): Promise<{ revoked: number }> {
    const target = this.options.sources.get(request.target.daemonId);
    let revoked = 0;
    await this.options.threads.withThread(request.threadId, async (source, owner) => {
      if (target?.available) {
        revoked = (await target.daemon.network.grants.revoke({
          callerDaemonId: source.id, callerThreadId: owner.identity.threadId, need: NetworkGrant.needFor(request.target),
        })).revoked;
      }
      await source.daemon.network.revokeHistory({ threadId: owner.identity.threadId, entryId: request.entryId });
    }, this.options.signal);
    if (!target?.available) throw new Error(`${request.target.hostname} is unavailable; its grant stays until you revoke it from an app that reaches it.`);
    return { revoked };
  }

  private async resolve(origin: Source, target: RelayResolveTarget): Promise<RelayResolved> {
    try {
      if (target.kind === "thread") {
        const located = (await this.summaries([target.threadId]))[target.threadId];
        if (!located) return { kind: "failed", failure: `Thread ${target.threadId} is not on any daemon this app reaches.` };
        const location = this.location(located.daemonId, located.projectId);
        return { kind: "resolved", target: {
          kind: "thread", daemonId: located.daemonId, hostname: located.hostname, threadId: located.summary.row.threadId,
          title: located.summary.row.title, projectName: location?.name ?? located.projectId,
          daemonProject: location?.project?.kind === "daemon",
        } };
      }
      const { host, folder } = ProjectFolderAddress.parseHost(target.address);
      if (target.kind === "feedback" && !folder) {
        const source = this.device(host);
        return source
          ? { kind: "resolved", target: { kind: "feedback", daemonId: source.id, hostname: source.getSnapshot().hostname, projectId: null, rootPath: null } }
          : { kind: "failed", failure: `No daemon this app reaches is named ${host}.` };
      }
      const resolved = this.resolveFolder(origin.id, target.callerProjectId, target.address, host, folder);
      if ("failure" in resolved) return { kind: "failed", failure: resolved.failure };
      const match = resolved.match;
      return { kind: "resolved", target: target.kind === "folder"
        ? { kind: "folder", daemonId: match.target.daemonId, hostname: match.hostname, projectId: match.target.projectId, rootPath: match.rootPath }
        : { kind: "feedback", daemonId: match.target.daemonId, hostname: match.hostname, projectId: match.target.projectId, rootPath: match.rootPath } };
    } catch (error) {
      return { kind: "failed", failure: bounded(error) };
    }
  }

  /**
   * The caller's own project answers first; other projects' folders answer only an address naming a folder, so a bare
   * host never lands in an unrelated project. Daemon projects and the caller's own folder are never targets.
   */
  private resolveFolder(originId: DaemonId, callerProjectId: string, address: string, host: string, folder: string | null):
    { match: WorkbenchLogicalProjectLocation } | { failure: string } {
    const own = this.logicalProject(originId, callerProjectId);
    if (!own) return { failure: "The caller's folder is not part of any project this app knows." };
    const targets = (project: WorkbenchLogicalProject) => project.locations.filter(location => location.project?.kind !== "daemon"
      && !(location.target.daemonId === originId && location.target.projectId === callerProjectId));
    const ownFolders = targets(own);
    const listed = (folders: readonly WorkbenchLogicalProjectLocation[]) =>
      folders.map(location => `${location.hostname}:${location.rootPath}`).join(", ") || "none";
    const ownMatches = ProjectFolderAddress.matchHost(ownFolders, host, folder);
    if (ownMatches.length > 1) {
      return { failure: `Several folders of this project match ${address}; name one as <host>:<folder>. Folders: ${listed(ownFolders)}.` };
    }
    if (ownMatches.length) return { match: ownMatches[0] };
    const otherMatches = folder ? ProjectFolderAddress.matchHost(
      this.options.workspace.getSnapshot().projects.filter(project => project.id !== own.id).flatMap(targets), host, folder) : [];
    if (otherMatches.length === 1) return { match: otherMatches[0] };
    if (otherMatches.length > 1) {
      return { failure: `Several folders of other projects match ${address}; name one by a longer path. Folders: ${listed(otherMatches)}.` };
    }
    const devices = this.options.sources.all().filter(source => source.getSnapshot().connection !== "revoked")
      .map(source => `${source.getSnapshot().hostname}${source.id === originId ? " (this device)" : ""}`).join(", ");
    return {
      failure: `No folder matches ${address}. Folders of this project: ${listed(ownFolders)}. Name another project's folder as <host>:<path>; hosts: ${devices}.`,
    };
  }

  private logicalProject(daemonId: DaemonId, projectId: string) {
    return this.options.workspace.getSnapshot().projects.find(project => project.locations.some(location =>
      location.target.daemonId === daemonId && location.target.projectId === projectId)) ?? null;
  }

  private location(daemonId: DaemonId, projectId: string): WorkbenchLogicalProjectLocation | null {
    return this.logicalProject(daemonId, projectId)?.locations.find(location =>
      location.target.daemonId === daemonId && location.target.projectId === projectId) ?? null;
  }

  /**
   * Each thread's summary from whichever reachable daemon holds it; threads none holds read as null. Answers as soon as every
   * thread is found, so sleeping or offline daemons only delay threads nobody has answered for.
   */
  private async summaries(threadIds: readonly string[]): Promise<Record<string, RelayRemoteSummary | null>> {
    const result: Record<string, RelayRemoteSummary | null> = Object.fromEntries(threadIds.map(id => [id, null]));
    const missing = new Set(threadIds);
    const found = new AbortController();
    const signal = AbortSignal.any([this.options.signal, found.signal]);
    await Promise.all(this.options.sources.all().filter(source => source.getSnapshot().connection !== "revoked").map(async source => {
      const release = source.retain();
      try {
        await this.connected(source, signal);
        const observed = await this.readSummaries(source, threadIds, signal);
        for (const [threadId, located] of Object.entries(observed)) {
          if (!located || !missing.delete(threadId)) continue;
          result[threadId] = { ...located, daemonId: source.id, hostname: source.getSnapshot().hostname };
        }
        if (!missing.size) found.abort();
      } catch { /* An unreachable daemon holds none of them as far as this answer goes. */ }
      finally { release(); }
    }));
    return result;
  }

  private readSummaries(source: Source, threadIds: readonly string[], signal: AbortSignal) {
    return this.waitFor<Record<string, LocatedThreadSummary | null>>(signal, "Thread summaries did not arrive in time.", settle => {
      let observation: ReturnType<Source["observe"]> | null = null;
      const check = () => {
        const fact = observation?.getSnapshot();
        if (fact?.failure) settle(new Error(fact.failure));
        else if (fact?.value?.kind === "threadSummaries") settle(fact.value.summaries as Record<string, LocatedThreadSummary | null>);
      };
      const opened = observation = source.observe({ kind: "threadSummaries", threadIds: threadIds as never }, check);
      check();
      return () => opened.release();
    });
  }

  /** Waits until a retained source's socket is open, or fails once a sleeping or offline daemon does not come up in time. */
  private connected(source: Source, signal: AbortSignal) {
    if (source.available) return Promise.resolve();
    return this.waitFor<void>(signal, `${source.getSnapshot().hostname} did not connect in time.`, settle => source.subscribe(() => {
      if (source.available) settle(undefined);
    }));
  }

  /**
   * One bounded wait: `start` begins watching and returns its cleanup, then calls `settle` with the outcome. Settling, the
   * connect deadline or `signal` ends it and runs the cleanup exactly once.
   */
  private waitFor<T>(signal: AbortSignal, timeoutFailure: string, start: (settle: (value: T | Error) => void) => () => void) {
    return new Promise<T>((resolve, reject) => {
      let cleanup: (() => void) | null = null;
      let done = false;
      const settle = (value: T | Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", aborted);
        cleanup?.();
        if (value instanceof Error) reject(value);
        else resolve(value);
      };
      const aborted = () => settle(new Error("The wait was cancelled."));
      const timer = setTimeout(() => settle(new Error(timeoutFailure)), TARGET_CONNECT_TIMEOUT_MS);
      if (signal.aborted) return aborted();
      signal.addEventListener("abort", aborted, { once: true });
      const stop = start(settle);
      if (done) stop();
      else cleanup = stop;
    });
  }
}

function grantFor(target: NetworkTarget, caller: { daemonId: DaemonId; hostname: string; threadId: string; title: string }): NetworkGrantCreate {
  return {
    kind: target.kind, callerDaemonId: caller.daemonId, callerThreadId: caller.threadId as NetworkGrantCreate["callerThreadId"],
    callerHostname: caller.hostname, callerTitle: caller.title,
    targetThreadId: target.kind === "thread" ? target.threadId : null,
    targetProjectId: target.kind === "thread" ? null : target.projectId,
    targetLabel: NetworkGrant.targetLabel(target),
  };
}
