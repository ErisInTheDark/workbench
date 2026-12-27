/*
 * Exports:
 * - default WorkbenchGitPeerRelay: stream one branch's new commits from a sender folder's daemon into a receiver folder's
 *   tracking ref, joining repeat requests, inspect ancestry, request expected-tip integration, stream a whole folder's
 *   clone (its populated submodules after it) into a new project folder on any daemon or into an empty folder inside
 *   one, stream an approved arc transfer into another folder's staging ref, and stream one thread mirror send between
 *   two folders, or between the same submodule of each for a mirror member.
 * - GitPeerUnsupportedError/GIT_PEER_UNSUPPORTED: a daemon predates peer transfers, and the error name callers match.
 * - GitPeerLocation: one folder on one daemon.
 */
import type { DaemonId, ProjectId } from "workbench-shared/workbench/identity";
import { logProcess } from "workbench-shared/process/process-log";
import {
  GIT_PEER_CLONE_MANIFEST_HEADER, GIT_PEER_CLONE_SUBMODULES_HEADER, GIT_PEER_NO_BUNDLE_HEADER, GIT_PEER_ROUTES, GIT_PEER_TIP_HEADER,
  GitPeerCloneIntoResultSchema, GitPeerCloneSubmodulesSchema, GitPeerHavesResultSchema, GitPeerIntegrationResultSchema,
  GitPeerReceiveResultSchema, GitPeerIntegrationSnapshotSchema, type GitPeerClone, type GitPeerIntegrationResult,
  type GitPeerApplyOptions,
} from "workbench-shared/workbench/git/git-peer-contracts";
import { GitArcTransferReceiveResultSchema } from "workbench-shared/workbench/git/git-arc-transfer-contracts";
import { GitMirrorHavesResultSchema, GitMirrorReceiveResultSchema } from "workbench-shared/workbench/git/git-mirror-contracts";
import { ProjectCreateResultSchema, type ProjectCreateResult } from "workbench-shared/workbench/project/project-creation";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import { z } from "workbench-shared/schema";
import type WorkbenchDaemonSource from "./WorkbenchDaemonSource";

export interface GitPeerLocation { daemonId: DaemonId; projectId: ProjectId }
type Source = Pick<WorkbenchDaemonSource, "id" | "httpOrigin" | "available" | "retain" | "subscribe" | "getSnapshot">;
/** Errors cross reload nodes, so callers recognise this one by name. */
export const GIT_PEER_UNSUPPORTED = "GitPeerUnsupportedError";
export class GitPeerUnsupportedError extends Error {
  override readonly name = GIT_PEER_UNSUPPORTED;
}

function bounded(text: string) {
  return text.replace(/\p{Cc}/gu, " ").slice(0, 512);
}

/** A sender's submodule list; senders that predate submodule copies send none, and an unreadable list copies none. */
function readSubmodules(header: string | null) {
  if (!header) return [];
  try {
    return GitPeerCloneSubmodulesSchema.parse(JSON.parse(Buffer.from(header, "base64url").toString("utf8")));
  } catch (error) {
    logProcess({ source: "GIT", subject: "peer clone submodules", status: "skipped", error });
    return [];
  }
}

export default class WorkbenchGitPeerRelay {
  private readonly fetches = new Map<string, Promise<string>>();
  private readonly active = new Set<AbortController>();
  private closed = false;

  constructor(private readonly options: {
    sources: { get(id: DaemonId): Source | null };
    fetcher?: typeof fetch;
  }) {}

  /** Brings `sender`'s `branch` into `receiver`'s tracking ref and returns its tip; a repeat request joins the running one. */
  fetch(sender: GitPeerLocation, receiver: GitPeerLocation, branch: string) {
    const key = JSON.stringify([sender.daemonId, sender.projectId, receiver.daemonId, receiver.projectId, branch]);
    const running = this.fetches.get(key);
    if (running) return running;
    const transfer = this.withSources([sender, receiver], async ([senderSource, receiverSource], signal) => {
      const { haves } = await this.post(receiverSource, GIT_PEER_ROUTES.haves, GitPeerHavesResultSchema,
        { projectId: receiver.projectId, peer: sender, branch }, signal);
      const bundle = await this.send(senderSource, GIT_PEER_ROUTES.bundle, {
        method: "POST", signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: sender.projectId, branch, haves }),
      });
      const tip = bundle.headers.get(GIT_PEER_TIP_HEADER);
      if (!tip) throw new Error("The sending daemon did not name its branch tip.");
      const query = new URLSearchParams({
        projectId: receiver.projectId, peerDaemonId: sender.daemonId, peerProjectId: sender.projectId, branch, tip,
      });
      const body = bundle.status === 204 ? null : bundle.body;
      // Streaming request bodies need half-duplex, which the DOM RequestInit declaration omits.
      const received = await this.send(receiverSource, `${GIT_PEER_ROUTES.receive}?${query}`, {
        method: "POST", signal,
        headers: body ? { "Content-Type": "application/x-git-bundle" } : { [GIT_PEER_NO_BUNDLE_HEADER]: "1" },
        ...(body ? { body, duplex: "half" } : {}),
      } as RequestInit);
      return (await this.json(received, GitPeerReceiveResultSchema)).tip;
    });
    this.fetches.set(key, transfer);
    void transfer.then(() => undefined, () => undefined).finally(() => {
      if (this.fetches.get(key) === transfer) this.fetches.delete(key);
    });
    return transfer;
  }

  /**
   * Streams `source`'s clone bundle into a new project folder on `destination`'s daemon. A refused placement answers
   * before the receiver reads the body, and leaving `withSources` then aborts the sender's bundle.
   */
  clone(source: GitPeerLocation, destination: GitPeerClone["destination"]): Promise<ProjectCreateResult> {
    return this.withSources([source, { daemonId: destination.daemonId, projectId: source.projectId }],
      async ([senderSource, receiverSource], signal) => {
        const { result, submodules } = await this.streamClone(senderSource, receiverSource, { projectId: source.projectId, path: null },
          manifest => `${GIT_PEER_ROUTES.cloneReceive}?${new URLSearchParams({ parentPath: destination.parentPath, name: destination.name, manifest })}`,
          ProjectCreateResultSchema, signal);
        if (result.accepted && result.projectId) {
          const copy = { daemonId: destination.daemonId, projectId: result.projectId };
          // A submodule that fails stays unpopulated in the copy, for `wb git submodule sync` there.
          for (const nested of submodules) {
            try {
              await this.streamClone(senderSource, receiverSource, { projectId: source.projectId, path: nested },
                manifest => `${GIT_PEER_ROUTES.cloneInto}?${new URLSearchParams({ projectId: copy.projectId, path: nested, manifest })}`,
                GitPeerCloneIntoResultSchema, signal);
            } catch (error) {
              if (signal.aborted) throw error;
              logProcess({ source: "GIT", subject: `peer clone submodule ${nested}`, status: "failed", error });
            }
          }
        }
        return result;
      });
  }

  /** Streams `source`'s whole folder into the empty folder `destination.path` inside an existing folder; resolves its origin. */
  cloneInto(source: GitPeerLocation, destination: GitPeerLocation & { path: string }) {
    return this.withSources([source, destination], async ([senderSource, receiverSource], signal) => (await this.streamClone(
      senderSource, receiverSource, { projectId: source.projectId, path: null },
      manifest => `${GIT_PEER_ROUTES.cloneInto}?${new URLSearchParams({ projectId: destination.projectId, path: destination.path, manifest })}`,
      GitPeerCloneIntoResultSchema, signal,
    )).result);
  }

  /**
   * Streams `sender`'s exported arc transfer into `receiver`'s staging ref. The receiver checks the calling thread's
   * folder grant before reading the body; leaving `withSources` then aborts the sender's bundle.
   */
  sendArc(sender: GitPeerLocation, receiver: GitPeerLocation, transfer: { branch: string; transferId: string; callerThreadId: string }) {
    return this.withSources([sender, receiver], async ([senderSource, receiverSource], signal) => {
      const { haves } = await this.post(receiverSource, GIT_PEER_ROUTES.haves, GitPeerHavesResultSchema,
        { projectId: receiver.projectId, peer: sender, branch: transfer.branch }, signal);
      const bundle = await this.send(senderSource, GIT_PEER_ROUTES.arcBundle, {
        method: "POST", signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: sender.projectId, transferId: transfer.transferId, haves }),
      });
      if (!bundle.body) throw new Error("The sending daemon did not stream its arc transfer.");
      const query = new URLSearchParams({
        projectId: receiver.projectId, peerDaemonId: sender.daemonId, peerProjectId: sender.projectId,
        transferId: transfer.transferId, callerThreadId: transfer.callerThreadId,
      });
      try {
        // Streaming request bodies need half-duplex, which the DOM RequestInit declaration omits.
        const received = await this.send(receiverSource, `${GIT_PEER_ROUTES.arcReceive}?${query}`, {
          method: "POST", signal, headers: { "Content-Type": "application/x-git-bundle" }, body: bundle.body, duplex: "half",
        } as RequestInit);
        return await this.json(received, GitArcTransferReceiveResultSchema);
      } finally {
        if (!bundle.body.locked) await bundle.body.cancel().catch(() => undefined);
      }
    });
  }

  /**
   * Streams one mirror send from `sender` into `receiver`, both at `submodule` for a member, whose answer says what it
   * did. The receiver checks the mirroring thread's folder grant (or that it asked for this pull-back) before reading
   * the body.
   */
  sendMirror(sender: GitPeerLocation, receiver: GitPeerLocation,
    send: { sendId: string; threadId: string; callerThreadId: string; submodule: string | null }) {
    // Folder sends keep their old shape, so daemons predating members still take them.
    const member: Record<string, string> = send.submodule ? { submodule: send.submodule } : {};
    return this.withSources([sender, receiver], async ([senderSource, receiverSource], signal) => {
      const { haves } = await this.post(receiverSource, GIT_PEER_ROUTES.mirrorHaves, GitMirrorHavesResultSchema,
        { projectId: receiver.projectId, ...member, peer: sender, threadId: send.threadId }, signal);
      const bundle = await this.send(senderSource, GIT_PEER_ROUTES.mirrorBundle, {
        method: "POST", signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: sender.projectId, ...member, sendId: send.sendId, haves }),
      });
      if (!bundle.body) throw new Error("The sending daemon did not stream its mirror send.");
      const query = new URLSearchParams({
        projectId: receiver.projectId, ...member, peerDaemonId: sender.daemonId, peerProjectId: sender.projectId,
        sendId: send.sendId, callerThreadId: send.callerThreadId,
      });
      try {
        // Streaming request bodies need half-duplex, which the DOM RequestInit declaration omits.
        const received = await this.send(receiverSource, `${GIT_PEER_ROUTES.mirrorReceive}?${query}`, {
          method: "POST", signal, headers: { "Content-Type": "application/x-git-bundle" }, body: bundle.body, duplex: "half",
        } as RequestInit);
        return await this.json(received, GitMirrorReceiveResultSchema);
      } finally {
        if (!bundle.body.locked) await bundle.body.cancel().catch(() => undefined);
      }
    });
  }

  inspect(receiver: GitPeerLocation, sender: GitPeerLocation, branch: string) {
    return this.withSources([receiver], async ([source], signal) => await this.post(source, GIT_PEER_ROUTES.inspect,
      GitPeerIntegrationSnapshotSchema, { projectId: receiver.projectId, peer: sender, branch }, signal));
  }

  integrate(receiver: GitPeerLocation, sender: GitPeerLocation, branch: string,
    options: GitPeerApplyOptions): Promise<GitPeerIntegrationResult> {
    return this.withSources([receiver], async ([source], signal) => await this.post(source, GIT_PEER_ROUTES.integrate,
      GitPeerIntegrationResultSchema, { projectId: receiver.projectId, peer: sender, branch, ...options }, signal));
  }

  dispose() {
    this.closed = true;
    for (const cancellation of this.active) cancellation.abort();
    this.active.clear();
  }

  /** Holds every source awake for one transfer and aborts it when any of them drops. */
  private async withSources<Result>(locations: readonly GitPeerLocation[],
    run: (sources: Source[], signal: AbortSignal) => Promise<Result>) {
    if (this.closed) throw new Error("Peer transfers are reloading.");
    const sources = locations.map(location => {
      const source = this.options.sources.get(location.daemonId);
      if (!source?.httpOrigin) throw new Error(`${source?.getSnapshot().hostname ?? "That daemon"} is offline.`);
      return source;
    });
    const cancellation = new AbortController();
    this.active.add(cancellation);
    const releases = sources.map(source => source.retain());
    const origins = sources.map(source => source.httpOrigin);
    const stops = sources.map((source, index) => source.subscribe(() => {
      if (!source.available || source.httpOrigin !== origins[index]) cancellation.abort(new Error(`${source.getSnapshot().hostname} disconnected.`));
    }));
    try { return await run(sources, cancellation.signal); }
    catch (error) {
      if (cancellation.signal.aborted && cancellation.signal.reason instanceof Error) throw cancellation.signal.reason;
      throw error;
    } finally {
      // Ends any stream still open on a failed leg, such as a sender bundle the receiver rejected.
      cancellation.abort();
      for (const stop of stops) stop();
      for (const release of releases) release();
      this.active.delete(cancellation);
    }
  }

  /**
   * One clone leg: the sender's bundle (of its submodule at `bundle.path`, when set) streams into the receiver route
   * `receive` names for its manifest. Also resolves the submodules the sender lists to travel after a whole folder.
   */
  private async streamClone<Schema extends z.ZodType>(senderSource: Source, receiverSource: Source, request: { projectId: ProjectId; path: string | null },
    receive: (manifest: string) => string, schema: Schema, signal: AbortSignal) {
    const bundle = await this.send(senderSource, GIT_PEER_ROUTES.cloneBundle, {
      method: "POST", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(request),
    });
    const manifest = bundle.headers.get(GIT_PEER_CLONE_MANIFEST_HEADER);
    if (!manifest || !bundle.body) throw new Error("The sending daemon did not describe its clone.");
    try {
      // Streaming request bodies need half-duplex, which the DOM RequestInit declaration omits.
      const received = await this.send(receiverSource, receive(manifest), {
        method: "POST", signal, headers: { "Content-Type": "application/x-git-bundle" }, body: bundle.body, duplex: "half",
      } as RequestInit);
      return { result: await this.json(received, schema), submodules: readSubmodules(bundle.headers.get(GIT_PEER_CLONE_SUBMODULES_HEADER)) };
    } finally {
      // A receiver that answered without reading (a refused placement) leaves the sender streaming; end it now.
      if (!bundle.body.locked) await bundle.body.cancel().catch(() => undefined);
    }
  }

  private async send(source: Source, route: string, init: RequestInit) {
    const origin = source.httpOrigin;
    if (!origin) throw new Error(`${source.getSnapshot().hostname} is offline.`);
    const destination = new URL(route, origin);
    destination.searchParams.set("wb-daemon", source.id);
    const response = await (this.options.fetcher ?? fetch)(destination, { ...init, redirect: "manual" });
    if (response.status === 404) {
      await response.body?.cancel();
      throw new GitPeerUnsupportedError(`Update Workbench on ${source.getSnapshot().hostname} to sync with it.`);
    }
    if (!response.ok) {
      const text = await response.text();
      let message = text;
      try {
        message = conformToZodSchema(z.object({ error: z.string().optional() }), JSON.parse(text), {}).data.error ?? text;
      } catch { /* A failed HTTP response may be plain text. */ }
      throw new Error(bounded(`${source.getSnapshot().hostname}: ${message || `peer request failed with ${response.status}`}`));
    }
    return response;
  }

  private async post<Schema extends z.ZodType>(source: Source, route: string, schema: Schema,
    body: object, signal: AbortSignal): Promise<z.infer<Schema>> {
    const response = await this.send(source, route, {
      method: "POST", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return await this.json(response, schema);
  }

  private async json<Schema extends z.ZodType>(response: Response, schema: Schema): Promise<z.infer<Schema>> {
    const conformed = conformToZodSchema(schema.nullable(), await response.json(), null);
    if (conformed.repairedPaths.length) {
      logProcess({
        source: "GIT", subject: "daemon peer response", status: "warning",
        detail: bounded(`conformed fields: ${conformed.repairedPaths.map(path => path.join(".")).join(", ")}`),
      });
    }
    if (conformed.data === null) throw new Error("The daemon returned an invalid peer transfer response.");
    return conformed.data;
  }
}
