/*
 * Exports:
 * - default WorkbenchGitPeerController: own this daemon's side of app-relayed peer transfers: held commits, branch bundles,
 *   received bundles, inspected ancestry, expected-tip integration (or force-push replacement, refused over arc work) of a
 *   peer's branch, which in a pinned submodule also bumps its pin, both sides of a folder clone (into a new project
 *   folder or an empty folder inside one, a folder's populated submodules listed to travel after it), and
 *   both sides of an arc transfer, staged only for sending threads this daemon granted the folder, and both sides of a
 *   thread mirror send (the folder's or a member submodule's), whose installs need that folder's grant too.
 */
import type http from "node:http";
import path from "node:path";
import { requestDisconnectAbort } from "workbench-shared/http/request-disconnect-abort";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import { pipeline } from "node:stream/promises";
import { z } from "workbench-shared/schema";
import {
  GIT_PEER_CLONE_MANIFEST_HEADER, GIT_PEER_CLONE_SUBMODULES_HEADER, GIT_PEER_NO_BUNDLE_HEADER, GIT_PEER_ROUTES, GIT_PEER_TIP_HEADER,
  GitBranchNameSchema, GitPeerBundleRequestSchema, GitPeerCloneBundleRequestSchema, GitPeerCloneIntoQuerySchema,
  GitPeerCloneManifestSchema, GitPeerCloneReceiveQuerySchema,
  GitPeerHavesRequestSchema, GitPeerIntegrateRequestSchema, GitPeerReceiveQuerySchema, type GitPeerAddress,
  type GitPeerIntegrationResult, type GitPeerApplyOptions, type GitPeerIntegrationSnapshot,
} from "workbench-shared/workbench/git/git-peer-contracts";
import {
  GitArcTransferBundleRequestSchema, GitArcTransferReceiveQuerySchema,
} from "workbench-shared/workbench/git/git-arc-transfer-contracts";
import {
  GitMirrorBundleRequestSchema, GitMirrorHavesRequestSchema, GitMirrorReceiveQuerySchema,
} from "workbench-shared/workbench/git/git-mirror-contracts";
import {
  DaemonIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema, type DaemonId, type ProjectId, type WorkbenchThreadId,
} from "workbench-shared/workbench/identity";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import { comparablePath, isPathInside } from "../lib/comparable-path";
import { readPopulatedGitSubmodules } from "../lib/git";
import GitArcRegistry from "../lib/workbench/git/GitArcRegistry";
import GitArcTransfer from "../lib/workbench/git/GitArcTransfer";
import WorkbenchGitSubmodules from "../lib/workbench/git/WorkbenchGitSubmodules";
import WorkbenchGitIntegration from "../lib/workbench/git/WorkbenchGitIntegration";
import WorkbenchGitPeerClone, { GIT_PEER_CLONE_REFUSED } from "../lib/workbench/git/WorkbenchGitPeerClone";
import type WorkbenchProjectCreationController from "../project/WorkbenchProjectCreationController";
import WorkbenchGitPeerTransport, { GitPeerMissingBranchError } from "../lib/workbench/git/WorkbenchGitPeerTransport";
import WorkbenchGitRepository from "../lib/workbench/git/WorkbenchGitRepository";
import type WorkbenchGitMirrorController from "./WorkbenchGitMirrorController";
import { GIT_MIRROR_UNAVAILABLE } from "./WorkbenchGitMirrorController";
import WorkbenchNestedRootLanding from "./WorkbenchNestedRootLanding";
import type { createWorktreeGitTransitions } from "./worktree-git-transitions";

const MAX_JSON_BYTES = 64 * 1024;
const INVALID_DAEMON_ID = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000000");
const INVALID_PROJECT_ID = ProjectIdSchema.parse("__invalid_peer_request__");
const INVALID_BRANCH = GitBranchNameSchema.parse("__invalid_peer_request__");
const INVALID_TIP = "0".repeat(40);
const INVALID_TRANSFER_ID = "00000000-0000-4000-8000-000000000000";
const INVALID_THREAD_ID = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000000");
const INVALID_PEER = { daemonId: INVALID_DAEMON_ID, projectId: INVALID_PROJECT_ID };
const INVALID_HAVES_REQUEST = { projectId: INVALID_PROJECT_ID, peer: INVALID_PEER, branch: INVALID_BRANCH };
const INVALID_BUNDLE_REQUEST = { projectId: INVALID_PROJECT_ID, branch: INVALID_BRANCH, haves: [] };
const INVALID_CLONE_QUERY = { parentPath: "/", name: "__invalid_peer_request__", manifest: "__invalid_peer_request__" };
const INVALID_RECEIVE_QUERY = {
  projectId: INVALID_PROJECT_ID,
  peerDaemonId: INVALID_DAEMON_ID,
  peerProjectId: INVALID_PROJECT_ID,
  branch: INVALID_BRANCH,
  tip: INVALID_TIP,
};

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function readJson(request: http.IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > MAX_JSON_BYTES) throw new RequestError(413, "Peer request is too large.");
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
  catch { throw new RequestError(400, "Peer request is not JSON."); }
}

function parse<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
  defaults: z.input<Schema>,
  context: string,
  log: ProcessLogPort,
): z.output<Schema> {
  const conformed = conformToZodSchema(schema, value, defaults);
  if (conformed.fallbackPaths.length) throw new RequestError(400, "Peer request is invalid.");
  if (conformed.repairedPaths.length) {
    const paths = conformed.repairedPaths
      .slice(0, 10)
      .map(path => path.map(part => String(part).replace(/\p{Cc}/gu, "")).join(".") || "<root>")
      .join(", ")
      .slice(0, 500);
    log({ source: "GIT", subject: `peer ${context} request`, status: "repaired", detail: `paths ${paths}` });
  }
  return conformed.data;
}

function readManifest(encoded: string) {
  try {
    return GitPeerCloneManifestSchema.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
  } catch {
    throw new RequestError(400, "Clone manifest is invalid.");
  }
}

function sendJson(response: http.ServerResponse, status: number, payload: object) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

function bounded(error: unknown) {
  return (error instanceof Error ? error.message : "Peer request failed.").replace(/\p{Cc}/gu, " ").slice(0, 512);
}

export default class WorkbenchGitPeerController {
  constructor(private readonly options: {
    resolveRoot(projectId: string): Promise<string | null>;
    transitions: Pick<ReturnType<typeof createWorktreeGitTransitions>, "run" | "runMany">;
    /** Places and fills a cloned folder as a new project. */
    creation: Pick<WorkbenchProjectCreationController, "checkPlacement" | "createWith">;
    /** Re-runs discovery so a folder whose identity changed is re-keyed. */
    rediscover(rootPath: string): Promise<unknown>;
    /** Whether this daemon granted the sending thread the folder an arc transfer targets. */
    authorizeArcSender(caller: { daemonId: DaemonId; threadId: WorkbenchThreadId }, projectId: ProjectId): Promise<boolean>;
    /** The HTTP sides of thread mirror sends. */
    mirrors: Pick<WorkbenchGitMirrorController, "haves" | "bundle" | "expects" | "receive">;
    log: ProcessLogPort;
  }) {}

  async handleHttpRequest(request: http.IncomingMessage, response: http.ServerResponse) {
    const url = new URL(request.url ?? "/", "http://localhost");
    const cancellation = requestDisconnectAbort(request, response, "Peer Git client disconnected.");
    try {
      switch (url.pathname) {
        case GIT_PEER_ROUTES.haves: {
          const body = parse(GitPeerHavesRequestSchema, await readJson(request),
            INVALID_HAVES_REQUEST, "haves", this.options.log);
          const transport = await this.transport(body.projectId);
          sendJson(response, 200, { haves: (await transport.haves(body.peer, body.branch)).slice(0, 8) });
          return;
        }
        case GIT_PEER_ROUTES.bundle: {
          const body = parse(GitPeerBundleRequestSchema, await readJson(request),
            INVALID_BUNDLE_REQUEST, "bundle", this.options.log);
          const transport = await this.transport(body.projectId);
          const { tip, bundle, done } = await transport.bundle(body.branch, body.haves, cancellation.signal);
          if (!bundle) {
            response.writeHead(204, { "Cache-Control": "no-store", [GIT_PEER_TIP_HEADER]: tip }).end();
            return;
          }
          response.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "application/x-git-bundle", [GIT_PEER_TIP_HEADER]: tip });
          try {
            await Promise.all([pipeline(bundle, response), done]);
          } catch (error) {
            if (!cancellation.signal.aborted) this.options.log({ source: "GIT", subject: "peer bundle", status: "failed", error });
            response.destroy();
          }
          return;
        }
        case GIT_PEER_ROUTES.receive: {
          const query = parse(GitPeerReceiveQuerySchema, Object.fromEntries(url.searchParams),
            INVALID_RECEIVE_QUERY, "receive", this.options.log);
          const transport = await this.transport(query.projectId);
          const peer: GitPeerAddress = { daemonId: query.peerDaemonId, projectId: query.peerProjectId };
          const tip = await transport.receive(peer, query.branch, query.tip,
            request.headers[GIT_PEER_NO_BUNDLE_HEADER] === "1" ? null : request, cancellation.signal);
          sendJson(response, 200, { tip });
          return;
        }
        case GIT_PEER_ROUTES.integrate: {
          const body = parse(GitPeerIntegrateRequestSchema, await readJson(request),
            { ...INVALID_HAVES_REQUEST, expectedHead: INVALID_TIP, incoming: INVALID_TIP, mode: "fastForward" },
            "integrate", this.options.log);
          sendJson(response, 200, await this.integrate(body.projectId, body.peer, body.branch, body));
          return;
        }
        case GIT_PEER_ROUTES.cloneBundle: {
          const body = parse(GitPeerCloneBundleRequestSchema, await readJson(request),
            { projectId: INVALID_PROJECT_ID, path: null }, "clone bundle", this.options.log);
          const folder = await this.repository(body.projectId);
          const populated = await readPopulatedGitSubmodules(folder.root);
          const nested = body.path === null ? null : populated.find(({ absolute }) => comparablePath(absolute) === comparablePath(path.resolve(folder.root, body.path!)));
          if (body.path !== null && !nested) throw new RequestError(409, `This folder has no populated submodule at ${body.path}.`);
          const repository = nested ? new WorkbenchGitRepository(nested.absolute) : folder;
          // Submodules travel after their folder, parents first, as the order they were found in.
          const submodules = nested ? [] : populated.map(({ absolute }) => path.relative(folder.root, absolute).replace(/\\/gu, "/"));
          const { manifest, identified, bundle, done } = await WorkbenchGitPeerClone.open(repository, cancellation.signal);
          response.writeHead(200, {
            "Cache-Control": "no-store", "Content-Type": "application/x-git-bundle",
            [GIT_PEER_CLONE_MANIFEST_HEADER]: Buffer.from(JSON.stringify(manifest)).toString("base64url"),
            ...submodules.length ? { [GIT_PEER_CLONE_SUBMODULES_HEADER]: Buffer.from(JSON.stringify(submodules)).toString("base64url") } : {},
          });
          try {
            await Promise.all([pipeline(bundle, response), done]);
          } catch (error) {
            if (!cancellation.signal.aborted) this.options.log({ source: "GIT", subject: "peer clone bundle", status: "failed", error });
            response.destroy();
          } finally {
            // The sender just gained its portable identity; rediscovery re-keys it (a submodule through its folder) to match the copy.
            if (identified) await this.options.rediscover(folder.root).catch((error: unknown) =>
              this.options.log({ source: "GIT", subject: "peer clone identity", status: "failed", error }));
          }
          return;
        }
        case GIT_PEER_ROUTES.cloneInto: {
          const query = parse(GitPeerCloneIntoQuerySchema, Object.fromEntries(url.searchParams),
            { projectId: INVALID_PROJECT_ID, path: "__invalid_peer_request__", manifest: "__invalid_peer_request__" }, "clone into", this.options.log);
          const manifest = readManifest(query.manifest);
          const folder = await this.repository(query.projectId);
          const absolute = path.resolve(folder.root, query.path);
          if (comparablePath(absolute) === comparablePath(folder.root) || !isPathInside(absolute, folder.root)) {
            throw new RequestError(400, "A copy lands inside the folder, never over it.");
          }
          const submodules = await WorkbenchGitSubmodules.containing(absolute);
          // A taken place answers before any bundle byte is read, so the relay stops the sender at once.
          const place = await submodules.emptyPlace(absolute).catch((error: unknown) => {
            throw new RequestError(409, error instanceof Error ? error.message : String(error));
          });
          await submodules.receive(place, manifest, request, cancellation.signal);
          await this.options.rediscover(folder.root);
          sendJson(response, 200, { origin: manifest.origin });
          return;
        }
        case GIT_PEER_ROUTES.cloneReceive: {
          const query = parse(GitPeerCloneReceiveQuerySchema, Object.fromEntries(url.searchParams),
            INVALID_CLONE_QUERY, "clone receive", this.options.log);
          const manifest = readManifest(query.manifest);
          const placement = { parentPath: query.parentPath, name: query.name };
          const checked = await this.options.creation.checkPlacement(placement);
          // A refused placement answers before any bundle byte is read, so the relay stops the sender at once.
          if (!checked.accepted) {
            sendJson(response, 200, checked);
            return;
          }
          sendJson(response, 200, await this.options.creation.createWith(placement,
            projectPath => WorkbenchGitPeerClone.populate(projectPath, manifest, request, cancellation.signal)));
          return;
        }
        case GIT_PEER_ROUTES.arcBundle: {
          const body = parse(GitArcTransferBundleRequestSchema, await readJson(request),
            { projectId: INVALID_PROJECT_ID, transferId: INVALID_TRANSFER_ID, haves: [] }, "arc bundle", this.options.log);
          const transport = await this.transport(body.projectId);
          const { bundle, done } = await transport.bundleArc(GitArcTransfer.sendRef(body.transferId), body.haves, cancellation.signal);
          response.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "application/x-git-bundle" });
          try {
            await Promise.all([pipeline(bundle, response), done]);
          } catch (error) {
            if (!cancellation.signal.aborted) this.options.log({ source: "GIT", subject: "peer arc bundle", status: "failed", error });
            response.destroy();
          }
          return;
        }
        case GIT_PEER_ROUTES.arcReceive: {
          const query = parse(GitArcTransferReceiveQuerySchema, Object.fromEntries(url.searchParams), {
            projectId: INVALID_PROJECT_ID, peerDaemonId: INVALID_DAEMON_ID, peerProjectId: INVALID_PROJECT_ID,
            transferId: INVALID_TRANSFER_ID, callerThreadId: INVALID_THREAD_ID,
          }, "arc receive", this.options.log);
          // The sending thread lives on the sending daemon; a refusal answers before any bundle byte is read.
          if (!await this.options.authorizeArcSender({ daemonId: query.peerDaemonId, threadId: query.callerThreadId }, query.projectId)) {
            throw new RequestError(403, "The user has not approved the sending thread for this folder.");
          }
          const transport = await this.transport(query.projectId);
          await transport.receiveArc({ daemonId: query.peerDaemonId, projectId: query.peerProjectId },
            GitArcTransfer.sendRef(query.transferId), query.transferId, request, cancellation.signal);
          sendJson(response, 200, { transferId: query.transferId });
          return;
        }
        case GIT_PEER_ROUTES.mirrorHaves: {
          const body = parse(GitMirrorHavesRequestSchema, await readJson(request),
            { projectId: INVALID_PROJECT_ID, peer: INVALID_PEER, threadId: INVALID_THREAD_ID }, "mirror haves", this.options.log);
          sendJson(response, 200, { haves: (await this.options.mirrors.haves(body.projectId, body.threadId, body.submodule)).slice(0, 8) });
          return;
        }
        case GIT_PEER_ROUTES.mirrorBundle: {
          const body = parse(GitMirrorBundleRequestSchema, await readJson(request),
            { projectId: INVALID_PROJECT_ID, sendId: INVALID_TRANSFER_ID, haves: [] }, "mirror bundle", this.options.log);
          const { bundle, done } = await this.options.mirrors.bundle(body.projectId, body.sendId, body.haves, cancellation.signal, body.submodule);
          response.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "application/x-git-bundle" });
          try {
            await Promise.all([pipeline(bundle, response), done]);
          } catch (error) {
            if (!cancellation.signal.aborted) this.options.log({ source: "GIT", subject: "peer mirror bundle", status: "failed", error });
            response.destroy();
          }
          return;
        }
        case GIT_PEER_ROUTES.mirrorReceive: {
          const query = parse(GitMirrorReceiveQuerySchema, Object.fromEntries(url.searchParams), {
            projectId: INVALID_PROJECT_ID, peerDaemonId: INVALID_DAEMON_ID, peerProjectId: INVALID_PROJECT_ID,
            sendId: INVALID_TRANSFER_ID, callerThreadId: INVALID_THREAD_ID,
          }, "mirror receive", this.options.log);
          // Installs need the user's folder grant for the sending thread; only pull-backs this daemon asked for skip it.
          if (!this.options.mirrors.expects(query.sendId)
            && !await this.options.authorizeArcSender({ daemonId: query.peerDaemonId, threadId: query.callerThreadId }, query.projectId)) {
            throw new RequestError(403, "The user has not approved the mirroring thread for this folder.");
          }
          sendJson(response, 200, await this.options.mirrors.receive(query.projectId,
            { daemonId: query.peerDaemonId, projectId: query.peerProjectId }, query.sendId, query.callerThreadId, request, cancellation.signal,
            query.submodule));
          return;
        }
        case GIT_PEER_ROUTES.inspect: {
          const body = parse(GitPeerHavesRequestSchema, await readJson(request),
            INVALID_HAVES_REQUEST, "inspect integration", this.options.log);
          const repository = await this.repository(body.projectId);
          sendJson(response, 200, await this.options.transitions.run(repository.root,
            () => this.inspect(repository, body.peer, body.branch)));
          return;
        }
        default:
          sendJson(response, 404, { error: "Not found" });
      }
    } catch (error) {
      if (cancellation.signal.aborted) return;
      const status = error instanceof RequestError ? error.status
        : error instanceof GitPeerMissingBranchError || error instanceof Error && [GIT_PEER_CLONE_REFUSED, GIT_MIRROR_UNAVAILABLE].includes(error.name) ? 409 : 500;
      if (status === 500) this.options.log({ source: "GIT", subject: `peer ${url.pathname}`, status: "failed", error });
      if (response.headersSent) response.destroy();
      else sendJson(response, status, { error: bounded(error) });
    }
  }

  private async repository(projectId: string) {
    const root = await this.options.resolveRoot(projectId);
    const repository = root ? await WorkbenchGitRepository.tryOpen(root) : null;
    if (!repository) throw new RequestError(409, "This folder is not a Git checkout.");
    return repository;
  }

  private async transport(projectId: string) {
    return new WorkbenchGitPeerTransport(await this.repository(projectId));
  }

  private async inspect(repository: WorkbenchGitRepository, peer: GitPeerAddress, branch: string): Promise<GitPeerIntegrationSnapshot> {
    if (await repository.symbolicHead() !== `refs/heads/${branch}`) {
      throw new RequestError(409, `This folder no longer has ${branch} checked out.`);
    }
    const incoming = await new WorkbenchGitPeerTransport(repository).trackingTip(peer, branch);
    if (!incoming) throw new RequestError(409, "The peer's branch has not been fetched here yet.");
    const head = await repository.currentHead();
    const [ahead, behind] = (await repository.run(["rev-list", "--left-right", "--count", `${head}...${incoming}`]))
      .trim().split(/\s+/u).map(Number);
    if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind)) throw new Error("Invalid peer ancestry counts.");
    return { head, incoming, ahead: ahead!, behind: behind! };
  }

  private async integrate(projectId: string, peer: GitPeerAddress, branch: string,
    input: GitPeerApplyOptions): Promise<GitPeerIntegrationResult> {
    const repository = await this.repository(projectId);
    // Network I/O stays outside the worktree lease; expected tips are checked after it.
    if (input.mode === "replay" && (await repository.remotes()).length) await repository.fetchRemotes();
    const result = await this.options.transitions.run(repository.root, async (): Promise<GitPeerIntegrationResult> => {
      const snapshot = await this.inspect(repository, peer, branch);
      if (snapshot.head !== input.expectedHead || snapshot.incoming !== input.incoming) {
        return { kind: "blocked", reason: "A branch changed after inspection; refresh and try again.", conflicts: [] };
      }
      // A replacement drops commits that arc work may stand on, and nothing here could remap it.
      if (input.mode === "replace" && await new GitArcRegistry(repository).holdsWork()) {
        return { kind: "blocked", reason: "A thread in this folder has Workbench arc work; land or move it before a force push.", conflicts: [] };
      }
      const integration = new WorkbenchGitIntegration(repository);
      const plan = await integration.prepare(input.incoming, input.mode, { rewriteDeviceCopies: input.mode === "replay" });
      if (plan.kind === "current") return { kind: "current" };
      if (plan.kind === "blocked") return { kind: "blocked", reason: plan.reason, conflicts: plan.conflicts.slice(0, 50) };
      const applied = await integration.apply(plan);
      return { kind: "applied", mode: plan.kind, fromSha: applied.fromSha, toSha: applied.toSha,
        warnings: applied.warnings.map(warning => bounded(new Error(String(warning)))) };
    });
    // A pinned submodule folder's pull also bumps the pin of the folder registering it.
    return await new WorkbenchNestedRootLanding(this.options.transitions).recordIntegration(repository.root, result);
  }
}
