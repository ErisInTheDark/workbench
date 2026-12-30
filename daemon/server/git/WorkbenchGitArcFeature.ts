/*
 * Exports:
 * - WorkbenchGitArcFeatureOptions: project resolution, canonical thread callbacks, and stable transition ports.
 * - WorkbenchGitArcLifecycleState: public lifecycle with canonical owner and member identities.
 * - WorkbenchGitArcPlanState: public plan with canonical owner and member identities.
 * - default WorkbenchGitArcFeature: own Git arc dispatch, canonical identity ingress and registry owner resolution (mirror
 *   replica owners included), nested
 *   worktree and machine roots, machine claim approval, proposal diff lifecycle, held-path answers naming their write stamps,
 *   thread-less base and ref view reads and the parented view listing, accepted bytes of every live claim's held files (kept per
 *   write stamp), slow-operation usage lines, and observable mutation-driven waits. Thread-state
 *   reads name their project by id; cwd requests resolve shared roots toward the acting thread's project.
 */
import fs from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import { requestDisconnectAbort } from "workbench-shared/http/request-disconnect-abort";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ARC_HELD_FRAME_TYPE, encodeArcHeldFrame } from "../../../package/arc-held-wire.mjs";
import { comparablePath } from "../lib/comparable-path";
import { logProcess } from "workbench-shared/process/process-log";
import operationUsage, { SLOW_OPERATION_MS } from "../lib/operation-usage";
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import { SUBAGENT_IDENTITIES_KEY, type WorkbenchSubagentIdentity } from "workbench-shared/workbench/thread/subagent-identity";
import type { WorkbenchApprovalDecision, WorkbenchApprovalSubject } from "workbench-shared/workbench/provider/provider-approval";
import { isDaemonWorkspacePath } from "../lib/daemon-workspace-paths";
import { isPathWithinRoot } from "../lib/project-paths";
import { normalizeThreadId, parseProcessDocumentRevision } from "workbench-shared/workbench/git/git-arc-storage";
import GitArcAcceptedFiles, { type GitArcAcceptedFileView } from "../lib/workbench/git/GitArcAcceptedFiles";
import GitArcMirror from "../lib/workbench/git/GitArcMirror";
import WorkbenchGitRepository from "../lib/workbench/git/WorkbenchGitRepository";
import { isMachineGitWorktree } from "../lib/workbench/git/machine-git-worktrees";
import { isMachineGitArcRoot, withMachineGitArcRoots } from "./machine-git-arc-roots";
import GitArcAcceptanceProgress, { type GitArcAcceptance } from "./GitArcAcceptanceProgress";

import WorkbenchGitCheckpointController, { type GitArcDurableProposalReader } from "../lib/workbench/git/WorkbenchGitCheckpointController";
import GitObjectReadSession from "../lib/workbench/git/GitObjectReadSession";
import { gitArcHistoryOperation } from "../lib/workbench/git/GitArcHistorySession";
import { gitArcStateEnabled } from "../lib/workbench/git/arc-state/git-arc-state-switch";
import { GitArcAcceptedProposalsError } from "../lib/workbench/git/GitArcProposalController";
import {
  createGitArcOperationRejected,
  createGitArcFailureFromError,
  formatGitArcFailureText,
  GitArcFailureException,
  GitArcMissingClaimSetError,
  GitArcProposalAlreadyCommittedError,
  type GitArcFailure,
} from "workbench-shared/workbench/git/git-arc-failures";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import { GitCheckpointDirtyPathsError, GitCheckpointIgnoredPathsError } from "../lib/workbench/git/GitArcPlanController";
import { GitArcStartDiagnosticError } from "../lib/workbench/git/git-arc-start-diagnostics";
import { GitArcCollisionError } from "../lib/workbench/git/GitArcRegistry";
import { GitCheckpointMissingObjectError } from "../lib/workbench/git/GitCheckpointStore";
import {
  GitArcBaseViewRequestSchema,
  GitCheckpointProposalSchema,
  GitCheckpointRequestSchema,
  type GitArcBaseViewRequest,
  type GitArcClaimViewResult,
  type GitArcViewsResult,
  type GitArcClaimCheckResult,
  type GitArcHeldPathsResult,
  type GitArcProposalCommitManyResult,
  type GitCheckpointRequest,
} from "workbench-shared/workbench/git/checkpoint-contracts";
import { GitArcStatusSchema, type GitArcStatus } from "workbench-shared/workbench/git/git-arc-status";
import type { WorkbenchContextAdmission } from "workbench-shared/workbench/provider/provider-context";
import type WorkbenchThreadTransitionCoordinator from "../turn/WorkbenchThreadTransitionCoordinator";
import type { createWorktreeGitTransitions } from "./worktree-git-transitions";
import type { AgentEndpointProjectResolution } from "../lib/workbench/project/agent-endpoint-project";
import type { ResolvedProject } from "../lib/project";
import type { WorkbenchThreadClaimContext, WorkbenchUnsettledThread } from "../thread/WorkbenchThreadStateController";
import type { WorkbenchGitClaimSnapshot } from "../stats/git-claim-observation";
import WorkbenchWorkspaceGitArcController, { WorkspaceGitArcMemberError, type GitArcStackFamily, type WorkspaceGitArcLifecycleState, type WorkspaceGitArcPlanState } from "./WorkbenchWorkspaceGitArcController";
import type WorkbenchThreadIdentityController from "../thread/WorkbenchThreadIdentityController";
import {
  WorkbenchHarnessSchema, withoutLegacyProvider, type WorkbenchGitArcLifecycleState as ObservedGitArcLifecycleState,
} from "workbench-shared/workbench/thread/thread-state";
import { ThreadReferenceSchema, WorkbenchThreadIdSchema, type ProjectId, type WorkbenchThreadId, type WorkbenchTurnId } from "workbench-shared/workbench/identity";
import GitArcProposalDiffController, { type GitArcProposalDiffStore } from "../lib/workbench/git/GitArcProposalDiffController";
import GitArcMutations, { type GitArcWaitPhase } from "./GitArcMutations";
import WorkbenchGitArcWaitController from "./WorkbenchGitArcWaitController";
import type { GitArcEditOwner, GitArcEditPendingCheck } from "../lib/workbench/git/GitArcEditSessionController";
import { isNestedGitRootOf } from "../lib/git";
import {
  claimSnapshotsFor,
  qualifiesGitArcRoot,
  withNestedGitRoots,
  type NestedGitCatalogProject,
} from "./nested-git-roots";

/** Held-path reads carry a digest per held path; projects holding tens of thousands of files stay well within this. */
const MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
const UNSTASH_CONFLICT_CONTEXT = "Git unstash left editable conflict markers. Inspect `wb git arc status` and resolve the markers before continuing.";

export interface WorkbenchGitArcFeatureOptions {
  identities: WorkbenchThreadIdentityController;
  /** Edits the caller's workflow mode denies, checked after claims so gitignored paths are told apart. */
  workflow?: Pick<import("../thread/WorkbenchThreadWorkflowReader").default, "readEditDenial">;
  /** The managed thread's scratch folder path, whose listed process documents back up through their own chain. */
  scratchFolder?(threadId: WorkbenchThreadId): string;
  /** Claimed paths the thread's pending task slices hold away from it; built after this feature, read at call time. */
  taskSliceFences?: () => Pick<import("../thread/WorkbenchTaskSliceController").default, "heldPaths"> | null;
  proposalDiffStore?: GitArcProposalDiffStore;
  legacyDiffStore?: Pick<import("../database/WorkbenchDatabaseController").default, "readLegacyDiffArtifact">;
  /** Accepted proposals already in permanent thread history; lifecycle reads stop publishing them. */
  readDurableProposalIds?: GitArcDurableProposalReader;
  getReloadScopesForPaths?(paths: readonly string[]): string[];
  getThreadCreatedAt(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<number | null>;
  getThreadClaimContext(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<WorkbenchThreadClaimContext | null>;
  listUnsettledThreads(projectId: ProjectId): Promise<WorkbenchUnsettledThread[]>;
  publishGitArcAcceptance?(
    projectId: ProjectId,
    threadId: WorkbenchThreadId,
    acceptance: GitArcAcceptance,
  ): Promise<void>;
  refreshThreadGitArcState(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<void>;
  publishAgentContext?(target: { threadId: WorkbenchThreadId }, text: string): Promise<WorkbenchContextAdmission | "failed">;
  resolveSubagentPeer?(input: { cwd: string; parentThreadId: WorkbenchThreadId; name: string }): Promise<{
    identity: WorkbenchSubagentIdentity; threadId: WorkbenchThreadId;
  }>;
  /** The identity of a thread that is the caller's own child; null for any other thread. */
  findOwnedSubagentIdentity?(input: { cwd: string; parentThreadId: WorkbenchThreadId; threadId: WorkbenchThreadId }): Promise<WorkbenchSubagentIdentity | null>;
  resolveStackFamily?(input: { projectId: ProjectId; threadId: WorkbenchThreadId }): Promise<GitArcStackFamily>;
  onReloadEligibilityChanged?: () => void;
  observeClaimSnapshot?: (snapshot: WorkbenchGitClaimSnapshot) => void;
  reloadScopeProjectRoot?: string;
  /** Catalogue projects whose linked worktrees nested in a project root join its arc; absent means none join. */
  listCatalogProjects?(): Promise<readonly NestedGitCatalogProject[]>;
  /** The owner thread's project wins when several catalogued projects share the root containing cwd. */
  resolveProjectFromCwd(cwd: string, ownerThreadId?: string): Promise<AgentEndpointProjectResolution | { cwd: string; project: { id: ProjectId } }>;
  /** Thread-state reads name their project; a root path could belong to several projects. */
  resolveProjectById(projectId: ProjectId): Promise<ResolvedProject>;
  /** Daemon-project machine roots; defaults to this machine's filesystem roots. */
  withMachineRoots?(resolution: AgentEndpointProjectResolution, requestPaths: readonly string[]): Promise<AgentEndpointProjectResolution>;
  /** The thread's approval mode deciding new machine claims; absent rejects them. `invocation` is the call a reload replays. */
  approveMachineClaims?(request: {
    threadId: WorkbenchThreadId;
    turnId: WorkbenchTurnId | null;
    itemId: string | null;
    subject: WorkbenchApprovalSubject;
  }, signal: AbortSignal, invocation?: AbortSignal): Promise<WorkbenchApprovalDecision>;
  transitions: Pick<WorkbenchThreadTransitionCoordinator, "run">
    & Partial<Pick<WorkbenchThreadTransitionCoordinator, "read" | "readMany" | "runMany">>
    & Pick<ReturnType<typeof createWorktreeGitTransitions>, "ownership">
    & Partial<Pick<ReturnType<typeof createWorktreeGitTransitions>, "prepare">>;
  /** The stamps those transitions' write leases bump; held-path answers name them. Absent names none. */
  writeStamps?: Pick<import("./GitWorktreeWriteStamps").default, "stampPath">;
}

type PublicGitOwner<T extends { threadId: string }> = Omit<T, "threadId"> & { threadId: WorkbenchThreadId };
type PublicGitState<T extends { threadId: string; members: Array<{ threadId: string }> }> =
  Omit<T, "threadId" | "members"> & {
    threadId: WorkbenchThreadId;
    members: Array<PublicGitOwner<T["members"][number]>>;
  };
export type WorkbenchGitArcLifecycleState = PublicGitState<WorkspaceGitArcLifecycleState> & Pick<ObservedGitArcLifecycleState, "acceptance">;
export type WorkbenchGitArcPlanState = PublicGitState<WorkspaceGitArcPlanState>;

const GIT_ARC_STATE_MUTATION_ACTIONS = new Set<GitCheckpointRequest["action"]>([
  "arcAdoptSource",
  "arcTransferClaims",
  "planClaims", "arcClaims",
  "arcAdd", "arcAdopt", "arcContinue", "arcRelease", "arcRemove", "arcStart", "arcStack", "arcStash", "arcStashDirt", "arcUnstack", "arcRestack", "arcUnstash", "arcUnstashDirt", "arcDiscardStash", "plan", "planAdd", "planAdopt", "planRemove", "planStart",
  "proposalCommit", "proposalCommitMany", "proposalCreate", "proposalRescind", "restore",
]);
const COALESCED_CARD_READ_ACTIONS = new Set<GitCheckpointRequest["action"]>(["compare", "proposalState"]);
const CLAIM_START_ACTIONS = new Set<GitCheckpointRequest["action"]>(["arcContinue", "arcStart", "planStart"]);
const STACK_FAMILY_ACTIONS = new Set<GitCheckpointRequest["action"]>(["arcClaims", "arcHeld", "arcStack", "arcTree", "plan", "planClaims", "planStart"]);

function acceptanceKey(owner: { threadId: string }) {
  return owner.threadId;
}

function sanitizeError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/\p{Cc}/gu, "?").slice(0, 500);
}

/** A Git arc mutation succeeded, but the passive context telling an affected thread about it did not land. */
function reportPassiveContext(subject: string, threadId: string, outcome: "unsupported" | "failed" | (string & {})) {
  logProcess({
    source: "GIT", subject: `${subject} context for ${threadId.slice(0, 8)}`,
    status: outcome === "unsupported" ? "unavailable" : "failed",
    ...outcome === "unsupported" || outcome === "failed" ? {} : { error: outcome },
  });
}

function findIgnoredPathsError(error: unknown) {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    if (current instanceof GitCheckpointIgnoredPathsError) return current;
    seen.add(current);
    current = current.cause;
  }
  return null;
}

function describeChildTransfer(parentThreadId: string, fromPlan?: { addPaths: string[]; removePaths: string[] }) {
  const edits = [
    ...fromPlan?.addPaths.length ? [`added ${fromPlan.addPaths.join(", ")}`] : [],
    ...fromPlan?.removePaths.length ? [`removed ${fromPlan.removePaths.join(", ")}`] : [],
  ];
  return `Selected Git arc claims were transferred to you by coordinating thread ${parentThreadId}.${
    edits.length ? ` It also edited your inactive plan: ${edits.join("; ")}.` : ""
  } Read arc status before editing their paths.`;
}

function failureResponse(failure: GitArcFailure) {
  return Response.json({
    error: formatGitArcFailureText(failure),
    gitArcFailure: failure,
  }, { status: 400 });
}

function liveCollisionOwner(entry: GitArcCollisionError["collisions"][number]["entry"]) {
  return entry.phase === "plan" && entry.retainedArc ? entry.retainedArc : entry;
}

function unmanagedRepository() {
  return new GitArcRejectionError({ reason: "unmanagedRepository" }, "The managed thread has no Git arc identity for this repository.");
}

/** A history session's `diff` answers a unified diff as text; everything else answers JSON. */
function responseOf(result: unknown) {
  return typeof result === "string"
    ? new Response(result, { headers: { "Content-Type": "text/plain; charset=utf-8" } })
    : Response.json(result);
}

function mutatesGitArcState(request: GitCheckpointRequest) {
  if (request.action === "arcHistory") return publishesHistory(request);
  return GIT_ARC_STATE_MUTATION_ACTIONS.has(request.action);
}

/**
 * History sessions write only their own git-dir record and unreferenced objects until apply or undo publishes, and apply
 * refuses a stack that moved since start; so only those two take the repository lease, and minutes-long replays never
 * hold up every other thread's arc work.
 */
function publishesHistory(request: Extract<GitCheckpointRequest, { action: "arcHistory" }>) {
  return request.operation === "apply" || request.operation === "undo";
}

function pendingProposalIds(status: GitArcStatus) {
  return [...new Set([
    ...status.pending.map(({ proposalId }) => proposalId),
    ...(status.stacked?.flatMap(({ pending }) => pending.map(({ proposalId }) => proposalId)) ?? []),
  ])];
}

type GitArcEditRequest = Extract<GitCheckpointRequest, { action: `arcEdit${string}` }>;

function isGitArcEditRequest(request: GitCheckpointRequest): request is GitArcEditRequest {
  return request.action.startsWith("arcEdit");
}

function requireInspectionModifiedSince(value: number | undefined) {
  if (value === undefined) throw new Error("Git arc inspection requires the managed thread creation timestamp.");
  return value;
}

/** Absolute paths a request names, so machine roots for drives it mentions exist before routing. */
function requestPathHints(request: GitCheckpointRequest) {
  const lists: Array<readonly string[] | undefined> = [];
  if ("paths" in request) lists.push(request.paths);
  if ("addPaths" in request) lists.push(request.addPaths);
  if ("adoptPaths" in request) lists.push(request.adoptPaths);
  if ("roots" in request) {
    for (const root of request.roots) {
      if ("paths" in root) lists.push(root.paths);
      if ("addPaths" in root) lists.push(root.addPaths);
      if ("adoptPaths" in root) lists.push(root.adoptPaths);
    }
  }
  return lists.flatMap(list => list ?? []).filter(candidate => path.isAbsolute(candidate));
}

function machinePathKey(candidate: string) {
  const normalized = path.resolve(candidate).replace(/\\/gu, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** A held-path read as one thread, or with a null thread the base view. */
type HeldViewRequest = Pick<Extract<GitCheckpointRequest, { action: "arcHeld" }>, "contents" | "diskDigests" | "include"> & { threadId: string | null };

function spansRoots(project: AgentEndpointProjectResolution) {
  return project.project.roots.length > 1;
}

function usesWorkspaceController(project: AgentEndpointProjectResolution, request: GitCheckpointRequest) {
  if (spansRoots(project)) return true;
  if ("roots" in request && request.roots.length) return true;
  if ("refs" in request && request.refs.length) return true;
  return "rootId" in request && Boolean(request.rootId);
}

async function readBody(request: http.IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > MAX_REQUEST_BODY_BYTES) throw new Error("Workbench Git arc request is too large.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Streams the body, so a large held-paths frame is never copied into one buffer. */
async function sendResponse(response: http.ServerResponse, upstream: Response) {
  response.statusCode = upstream.status;
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", upstream.headers.get("content-type") ?? "application/json; charset=utf-8");
  if (!upstream.body) {
    response.end();
    return;
  }
  await pipeline(Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream<Uint8Array>), response);
}

/** A response streaming `chunks` in order without joining them. */
function streamedResponse(chunks: readonly Uint8Array[], contentType: string) {
  let index = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  }), { headers: { "Content-Type": contentType } });
}

/**
 * The `--contents` held view as JSON, one file per pull: encoding and serialising every held file in one go held the daemon's
 * event loop for seconds on large arcs.
 */
function heldContentsJson(
  repositories: readonly { repository: GitArcHeldPathsResult["repositories"][number]; contents: ReadonlyMap<string, Buffer | null> }[],
  fields: Omit<GitArcHeldPathsResult, "repositories">,
) {
  const encoder = new TextEncoder();
  function* parts() {
    const head = JSON.stringify(fields);
    yield `${head.slice(0, -1)}${head.length > 2 ? "," : ""}"repositories":[`;
    for (const [index, { repository, contents }] of repositories.entries()) {
      const fields = JSON.stringify(Object.fromEntries(Object.entries(repository).filter(([key]) => key !== "contents")));
      yield `${index ? "," : ""}${fields.slice(0, -1)}${fields.length > 2 ? "," : ""}"contents":{`;
      let first = true;
      for (const [relative, bytes] of contents) {
        yield `${first ? "" : ","}${JSON.stringify(relative)}:${JSON.stringify(bytes?.toString("base64") ?? null)}`;
        first = false;
      }
      yield "}}";
    }
    yield "]}";
  }
  const source = parts();
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = source.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
  }), { headers: { "Content-Type": "application/json" } });
}

export default class WorkbenchGitArcFeature {
  readonly waits = new WorkbenchGitArcWaitController();
  private readonly controller: WorkbenchGitCheckpointController;
  private readonly proposalDiffs: GitArcProposalDiffController;
  private readonly disposal = new AbortController();
  private readonly workspaceController: WorkbenchWorkspaceGitArcController;
  private readonly pendingCardReads = new Map<string, Promise<Response>>();
  /** Proposal reads waiting for this turn's shared read lease, by worktree. */
  private readonly proposalReadBatches = new Map<string, Array<{
    read: () => Promise<Response>;
    resolve: (response: Response) => void;
    reject: (error: unknown) => void;
  }>>();
  /** Running batched acceptances by owner: process-local facts overlaid on the observed lifecycle. */
  private readonly acceptances = new GitArcAcceptanceProgress();
  private readonly mutations = new GitArcMutations();
  /** Base held views by repository and folder, for instruction reads that must not see agents' unaccepted edits. */
  private readonly acceptedFiles = new Map<string, GitArcAcceptedFiles>();

  constructor(private readonly options: WorkbenchGitArcFeatureOptions) {
    this.proposalDiffs = new GitArcProposalDiffController({ store: options.proposalDiffStore });
    this.controller = new WorkbenchGitCheckpointController(
      this.proposalDiffs, async input => await this.resolveThreadIdentity(input), options.legacyDiffStore, options.readDurableProposalIds,
    );
    const { transitions } = options;
    this.workspaceController = new WorkbenchWorkspaceGitArcController(this.controller, {
      readMany: async (paths, operation) => transitions.readMany
        ? await transitions.readMany(paths, operation)
        : transitions.runMany
          ? await transitions.runMany(paths, operation)
          : await transitions.run(paths[0] ?? "git-arc", operation),
      runMany: async (paths, operation) => options.transitions.runMany
        ? await options.transitions.runMany(paths, operation)
        : await options.transitions.run(paths[0] ?? "git-arc", operation),
    }, undefined, (snapshot) => this.options.observeClaimSnapshot?.(snapshot));
  }

  /**
   * Resolves a registry owner at a repository boundary: a thread of the repository's own project, or one bound at the
   * checkout a nested worktree belongs to. Other foreign owners stay unresolved.
   */
  async resolveThreadIdentity(input: { repositoryRoot: string; threadId: string }): Promise<{ threadId: string } | null> {
    // Machine worktrees belong to no catalogue location; only daemon-project threads may own their arcs.
    if (isMachineGitWorktree(input.repositoryRoot)) {
      const identity = await this.options.identities.resolve({ threadId: ThreadReferenceSchema.parse(input.threadId) });
      if (!identity || (await this.resolveCatalogProject(identity.projectRoot, identity.threadId)).project.kind !== "daemon") return null;
      return await this.options.identities.resolveGitArcThreadOwner({
        projectId: identity.projectId, repositoryRoot: identity.projectRoot, threadId: input.threadId,
      });
    }
    const project = await this.resolveCatalogProject(input.repositoryRoot, input.threadId);
    // Scoped lookups reject threads of other projects, so the owner's own project picks the binding location.
    const identity = await this.options.identities.resolve({ threadId: ThreadReferenceSchema.parse(input.threadId) });
    if (!identity) return await this.resolveReplicaOwner(input);
    if (identity.projectId === project.project.id) {
      return await this.options.identities.resolveGitArcThreadOwner({
        projectId: project.project.id, repositoryRoot: project.cwd, threadId: input.threadId,
      });
    }
    if (!await isNestedGitRootOf(identity.projectRoot, input.repositoryRoot)) return null;
    return await this.options.identities.resolveGitArcThreadOwner({
      projectId: identity.projectId, repositoryRoot: identity.projectRoot, threadId: input.threadId,
    });
  }

  /** Another daemon's thread owns its mirror replica here: the replica node names it, and only mirror code mutates it. */
  private async resolveReplicaOwner(input: { repositoryRoot: string; threadId: string }) {
    const repository = await WorkbenchGitRepository.tryOpen(input.repositoryRoot);
    const node = repository ? await new GitArcMirror(repository).read(input.threadId).catch(() => null) : null;
    return node?.value.role === "replica" ? { threadId: normalizeThreadId(input.threadId) } : null;
  }

  /**
   * The canonical owner of provider-keyed arc storage, for its one-time conversion: a provider-scoped native id resolves
   * through that provider's bindings first, then the owner must pass the same repository boundary as any arc owner.
   */
  async resolveLegacyOwner(input: { harness: string | null; repositoryRoot: string; threadId: string }) {
    const harness = WorkbenchHarnessSchema.safeParse(input.harness);
    const reference = ThreadReferenceSchema.safeParse(input.threadId);
    if (!reference.success) return null;
    const identity = await this.options.identities.resolve({
      threadId: reference.data, ...(harness.success ? { harness: harness.data } : {}),
    }).catch(() => null);
    if (!identity) return null;
    return (await this.resolveThreadIdentity({ repositoryRoot: input.repositoryRoot, threadId: identity.threadId }))?.threadId ?? null;
  }

  /** The Git arc's view of a project: catalogue roots plus catalogued linked worktrees nested inside them. */
  private async resolveProject(cwd: string, ownerThreadId?: string, requestPaths: readonly string[] = []): Promise<AgentEndpointProjectResolution> {
    return await this.withArcRoots(await this.resolveCatalogProject(cwd, ownerThreadId), requestPaths);
  }

  private async resolveProjectById(projectId: ProjectId): Promise<AgentEndpointProjectResolution> {
    const project = await this.options.resolveProjectById(projectId);
    const cwd = path.resolve(project.rootPath);
    const root = project.roots.find(candidate => path.resolve(candidate.rootPath) === cwd) ?? project.roots[0];
    if (!root) throw new Error("The project has no roots.");
    return await this.withArcRoots({ cwd, project, root });
  }

  private async withArcRoots(project: AgentEndpointProjectResolution, requestPaths: readonly string[] = []) {
    const catalog = project.project.kind === "daemon" ? null : await this.options.listCatalogProjects?.();
    const resolved = project.project.kind === "daemon"
      ? await (this.options.withMachineRoots ?? withMachineGitArcRoots)(project, requestPaths)
      : await withNestedGitRoots(project, catalog ?? []);
    // Arc reads that never enter the Git gate, such as startup reconciliation, still need converted storage first.
    await this.options.transitions.prepare?.(resolved.project.roots.map(root => root.rootPath));
    return resolved;
  }

  /**
   * Machine claims are write permission: before a daemon-project request gives its caller live ownership of machine
   * paths it does not already hold, the thread's approval mode decides. Runs before any Git gate so a human wait never
   * holds the worktree transition.
   */
  private async approveMachineClaims(
    project: AgentEndpointProjectResolution,
    request: GitCheckpointRequest,
    owner: { threadId: WorkbenchThreadId },
    adoptionSource: { threadId: WorkbenchThreadId } | null,
    signal: AbortSignal,
    invocation?: AbortSignal,
  ) {
    if (project.project.kind !== "daemon" || !project.project.roots.some(isMachineGitArcRoot)) return;
    const requested = await this.requestedMachineClaims(project, request, owner, adoptionSource);
    if (!requested.length) return;
    const held = await this.workspaceController.findLifecycleState(project, owner.threadId);
    const owned = new GitArcPathSet(held?.phase === "active" ? held.claimedPaths.map(machinePathKey) : []);
    const machineRoots = project.project.roots.filter(isMachineGitArcRoot);
    const paths = [...new Set(requested.filter(candidate => path.isAbsolute(candidate)
      && !isDaemonWorkspacePath(candidate)
      && machineRoots.some(root => isPathWithinRoot(candidate, root.root))
      && !owned.covers(machinePathKey(candidate))))].sort((left, right) => left.localeCompare(right));
    if (!paths.length) return;
    if (!this.options.approveMachineClaims) throw new Error("Machine Git arc claims need an approval owner, and none is available.");
    const decision = await this.options.approveMachineClaims({
      threadId: owner.threadId, turnId: null, itemId: null,
      subject: { kind: "claims", reason: await this.claimIntent(project, request, owner), paths },
    }, signal, invocation);
    if (decision.kind === "decline") throw new Error(decision.feedback ?? `Machine claims were declined: ${paths.join(", ")}`);
  }

  /** The intent a claim request states, else the thread's published plan intent: why the agent wants these paths. */
  private async claimIntent(
    project: AgentEndpointProjectResolution,
    request: GitCheckpointRequest,
    owner: { threadId: WorkbenchThreadId },
  ) {
    const stated = (request.action === "planStart" || request.action === "planClaims") && request.intentName ? request : null;
    const intent = stated ?? await this.workspaceController.findPlanState(project, owner.threadId);
    const name = intent?.intentName?.trim();
    if (!name) return null;
    const description = intent?.intentDescription?.trim();
    return description ? `${name}\n${description}` : name;
  }

  /** Every path a request could newly activate for its caller; held-path filtering happens in the caller. */
  private async requestedMachineClaims(
    project: AgentEndpointProjectResolution,
    request: GitCheckpointRequest,
    owner: { threadId: WorkbenchThreadId },
    adoptionSource: { threadId: WorkbenchThreadId } | null,
  ) {
    const rootPaths = (roots: ReadonlyArray<{ paths?: string[]; addPaths?: string[]; adoptPaths?: string[] }>) => (
      roots.flatMap(root => [...root.paths ?? [], ...root.addPaths ?? [], ...root.adoptPaths ?? []])
    );
    const planned = async () => (await this.workspaceController.findPlanState(project, owner.threadId))?.scopePaths ?? [];
    switch (request.action) {
      case "planStart": return [...request.paths, ...request.adoptPaths, ...rootPaths(request.roots)];
      case "planClaims":
        if (!request.start) return [];
        return [...request.addPaths, ...request.adoptPaths, ...rootPaths(request.roots), ...request.inherit ? await planned() : []];
      case "arcClaims": return [...request.addPaths, ...request.adoptPaths, ...rootPaths(request.roots)];
      case "arcAdd":
      case "arcAdopt": return [...request.paths, ...rootPaths(request.roots)];
      case "arcStart":
      case "arcWait": return await planned();
      case "arcUnstash": return (await this.workspaceController.findLifecycleState(project, owner.threadId))?.stashedPaths ?? [];
      case "arcAdoptSource": {
        if (request.paths?.length) return request.paths;
        if (!adoptionSource) return [];
        const source = await this.workspaceController.findLifecycleState(project, adoptionSource.threadId);
        return [...source?.claimedPaths ?? [], ...source?.stashedPaths ?? []];
      }
      default: return [];
    }
  }

  private async resolveCatalogProject(cwd: string, ownerThreadId?: string): Promise<AgentEndpointProjectResolution> {
    const resolved = await this.options.resolveProjectFromCwd(cwd, ownerThreadId);
    // Gates, card reads and owner bindings key on the root, whichever folder inside it the caller runs from.
    if ("root" in resolved && "roots" in resolved.project) return { ...resolved, cwd: resolved.root.root };
    const root = { id: resolved.project.id, name: resolved.project.id, root: resolved.cwd, rootPath: resolved.cwd };
    return {
      cwd: resolved.cwd,
      project: { id: resolved.project.id, kind: "git", root: resolved.cwd, rootPath: resolved.cwd, roots: [root] },
      root,
    };
  }

  /** Files every live claim in the repository holding `folder` holds, with their accepted bytes; null outside Git. */
  async readAcceptedHeldFiles(folder: string): Promise<GitArcAcceptedFileView | null> {
    const repository = await WorkbenchGitRepository.tryOpen(folder);
    if (!repository) return null;
    const repoRoot = repository.root;
    const key = `${comparablePath(repoRoot)}\0${comparablePath(folder)}`;
    let files = this.acceptedFiles.get(key);
    if (!files) {
      const { writeStamps } = this.options;
      // Write leases stamp the path their caller named: the repository, or a project folder inside it.
      const stamps = writeStamps ? [...new Set([repoRoot, folder].map(root => writeStamps.stampPath(root)))] : null;
      files = new GitArcAcceptedFiles(repoRoot, {
        readStamp: async () => stamps ? (await Promise.all(stamps.map(async stamp => await fs.readFile(stamp, "utf8")))).join("\0") : null,
        readHeld: async () => {
          const view = await this.readUnderGate(repoRoot, async () => await this.controller.readHeldPaths({
            cwd: repoRoot, threadId: null, include: "live", signal: this.lifecycleSignal(),
          }));
          return { baseline: view.baseline, paths: view.held.flatMap(({ paths }) => paths) };
        },
        readBaseline: async (baseline, paths) => await this.controller.readHeldContents({
          baseline, paths, repoRoot, signal: this.lifecycleSignal(),
        }),
      });
      this.acceptedFiles.set(key, files);
    }
    return await files.view(folder);
  }

  async checkActiveClaimPaths(cwd: string, threadId: WorkbenchThreadId, paths: readonly string[]) {
    const project = await this.resolveProject(cwd, threadId);
    const owner = await this.gitThreadIdentity(project, threadId);
    // The thread's scratch folder is its own, outside every repository: no claim, mode or slice governs it.
    const scratch = this.options.scratchFolder?.(threadId) ?? null;
    const result = await this.workspaceController.checkActiveClaimPaths(project, owner.threadId, paths, { freeRoots: scratch ? [scratch] : [] });
    const governed = this.splitScratch(threadId, paths).project;
    const modeDenial = governed.length ? await this.options.workflow?.readEditDenial(threadId, governed, result.claimedPaths ?? []) : null;
    if (modeDenial) return { ...result, allowed: false, modeDenial };
    const taskSlices = result.allowed ? await this.options.taskSliceFences?.()?.heldPaths(owner.threadId, governed) ?? [] : [];
    return taskSlices.length ? { ...result, allowed: false, taskSlices } : result;
  }

  /** Documents in the thread's scratch folder live outside every repository, so only the rest need hiding. */
  async admitProcessDocuments(cwd: string, threadId: WorkbenchThreadId, paths: readonly string[]) {
    const project = await this.resolveProject(cwd, threadId);
    const owner = await this.gitThreadIdentity(project, threadId);
    await this.workspaceController.admitProcessDocuments(project, owner.threadId, this.splitScratch(threadId, paths).project);
  }

  async backupProcessDocuments(cwd: string, threadId: WorkbenchThreadId, paths: readonly string[]) {
    const project = await this.resolveProject(cwd, threadId);
    const owner = await this.gitThreadIdentity(project, threadId);
    const split = this.splitScratch(threadId, paths);
    return await this.workspaceController.backupProcessDocuments(project, owner.threadId, split.project, split.scratch);
  }

  /** Splits listed documents into the thread's scratch folder's, named by absolute path, and everything else. */
  private splitScratch(threadId: WorkbenchThreadId, paths: readonly string[]) {
    const root = this.options.scratchFolder?.(threadId) ?? null;
    const inScratch = (candidate: string) => Boolean(root) && path.isAbsolute(candidate) && isPathWithinRoot(path.resolve(candidate), root!);
    const scratch = paths.filter(inScratch).map(candidate => path.resolve(candidate));
    return { project: paths.filter(candidate => !inScratch(candidate)), scratch: scratch.length ? { root: root!, paths: scratch } : null };
  }

  async listReloadScopeClaims(_cwd: string) {
    return [];
  }

  /** Live threads' landed proposals leave arc state; legacy storage skips this. */
  async pruneLandedProposals(projectId: ProjectId, identities: ReadonlyArray<{
    durableProposalIds: Array<{ proposalIds: string[]; rootId: string }>;
    threadId: WorkbenchThreadId;
  }>) {
    if (!gitArcStateEnabled() || !identities.length) return;
    const project = await this.resolveProjectById(projectId);
    const owners = (await Promise.all(identities.map(async ({ durableProposalIds, threadId }) => {
      const identity = await this.options.identities.resolveGitArcThreadOwner({
        projectId: project.project.id, repositoryRoot: project.cwd, threadId,
      });
      return identity ? [{ durableProposalIds, threadId: identity.threadId }] : [];
    }))).flat();
    if (owners.length) await this.workspaceController.pruneLandedProposals(project, owners);
  }

  async pruneThreadHistories(projectId: ProjectId, identities: ReadonlyArray<{
    durableProposalIds?: Array<{ proposalIds: string[]; rootId: string }>;
    threadId: WorkbenchThreadId;
  }>) {
    if (!identities.length) return { deferredIdentities: [] as Array<{ threadId: WorkbenchThreadId }>, prunedRefCount: 0, registryEntryRemoved: false };
    const project = await this.resolveProjectById(projectId);
    const resolved = await Promise.all(identities.map(async ({ durableProposalIds, threadId }) => {
      const identity = await this.options.identities.resolveGitArcThreadOwner({
        projectId: project.project.id, repositoryRoot: project.cwd, threadId,
      });
      return identity ? { durableProposalIds: durableProposalIds ?? [], threadId: identity.threadId } : null;
    }));
    const owners = resolved.filter((owner): owner is NonNullable<typeof owner> => owner !== null);
    if (!owners.length) return { deferredIdentities: [] as Array<{ threadId: WorkbenchThreadId }>, prunedRefCount: 0, registryEntryRemoved: false };
    const result = await this.workspaceController.pruneThreadHistories(project, owners);
    const deferred = new Set(result.deferredIdentities.map(({ threadId }) => threadId));
    return {
      ...result,
      deferredIdentities: identities.flatMap((identity, index) => (
        resolved[index] && deferred.has(resolved[index]!.threadId) ? [identity] : []
      )),
    };
  }

  async readCommitTimes(projectId: ProjectId, requests: ReadonlyArray<{ commitShas: string[]; rootId: string }>) {
    if (!requests.length) return new Map<string, string>();
    return await this.workspaceController.readCommitTimes(await this.resolveProjectById(projectId), requests);
  }

  async findLifecycleState(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<WorkbenchGitArcLifecycleState | null> {
    const project = await this.resolveProjectById(projectId);
    const owner = await this.gitThreadIdentity(project, threadId);
    const state = await this.workspaceController.findLifecycleState(project, owner.threadId);
    if (!state) return null;
    const acceptance = this.acceptances.read(acceptanceKey(owner));
    return { ...this.publicState(state), ...(acceptance ? { acceptance } : {}) };
  }

  async hasLiveClaims(cwd: string, threadId: WorkbenchThreadId) {
    const project = await this.resolveProject(cwd, threadId);
    const owner = await this.gitThreadIdentity(project, threadId);
    return await this.workspaceController.hasLiveClaims(project, owner.threadId);
  }

  /** Settlement's Git gate: false while live claims remain; otherwise parks the thread's dirt stashes and returns true. */
  async settleThread(projectId: ProjectId, threadId: WorkbenchThreadId) {
    const project = await this.resolveProjectById(projectId);
    const owner = await this.gitThreadIdentity(project, threadId);
    return await this.workspaceController.settleThread(project, owner.threadId);
  }

  async evictSettledSavedWork(projectId: ProjectId, threadIds: readonly WorkbenchThreadId[]) {
    if (!threadIds.length) return;
    const project = await this.resolveProjectById(projectId);
    const owners = await Promise.all(threadIds.map(async threadId => (await this.gitThreadIdentity(project, threadId)).threadId));
    await this.workspaceController.evictSavedWork(project, owners);
  }

  async listLifecycleStates(projectId: ProjectId): Promise<WorkbenchGitArcLifecycleState[]> {
    const project = await this.resolveProjectById(projectId);
    return (await this.workspaceController.listLifecycleStates(project)).map(state => this.publicState(state));
  }

  async findPlanState(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<WorkbenchGitArcPlanState | null> {
    const project = await this.resolveProjectById(projectId);
    const owner = await this.gitThreadIdentity(project, threadId);
    const state = await this.workspaceController.findPlanState(project, owner.threadId);
    return state ? this.publicState(state) : null;
  }

  async listPlanStates(projectId: ProjectId): Promise<WorkbenchGitArcPlanState[]> {
    const project = await this.resolveProjectById(projectId);
    return (await this.workspaceController.listPlanStates(project)).map(state => this.publicState(state));
  }

  async handleHttpRequest(request: http.IncomingMessage, response: http.ServerResponse) {
    const { signal } = requestDisconnectAbort(request, response, "Git arc client disconnected.");
    try {
      const answer = await this.executeRequest(JSON.parse(await readBody(request)) as object, signal);
      if (signal.aborted) {
        await answer.body?.cancel();
        return;
      }
      await sendResponse(response, answer);
    } catch (error) {
      // A caller that left, or a stream that failed part way, has no response left to answer with.
      if (signal.aborted || response.headersSent) {
        response.destroy();
        return;
      }
      await sendResponse(response, failureResponse(createGitArcOperationRejected(
        "unknown",
        error instanceof Error ? error.message : "Invalid Git arc request.",
      )));
    }
  }

  /**
   * The one entry for CLI and websocket arc operations; a slow one logs where its time went.
   * `invocation` is the original agent call a reload replays; approvals this request opens belong to it.
   */
  /** `waitPhase` hears when an edit apply starts and stops waiting on other threads' claims, so only those stretches take steers. */
  async executeRequest(input: object, signal?: AbortSignal, invocation?: AbortSignal, waitPhase?: GitArcWaitPhase) {
    const action = Reflect.get(input, "action");
    const cwd = Reflect.get(input, "cwd");
    const threadId = Reflect.get(input, "threadId");
    // Names the caller in every line this operation logs, including lease holders other operations wait on.
    const caller = typeof threadId === "string" && threadId ? ` (thread ${threadId.split(":").at(-1)!.slice(0, 8)})` : "";
    const label = `arc ${typeof action === "string" ? action : "unknown"}${caller}`;
    const startedAt = performance.now();
    const { usage, completion } = operationUsage.track(label, async () => await this.dispatchRequest(input, signal, invocation, waitPhase));
    let ok = false;
    try {
      const response = await completion;
      ok = response.ok;
      return response;
    } finally {
      const elapsedMs = performance.now() - startedAt;
      // Waits block by design; their time says nothing about arc cost.
      if (elapsedMs >= SLOW_OPERATION_MS && action !== "arcWait") {
        logProcess({
          source: "GIT", subject: label, status: ok ? "ok" : "error", elapsedMs,
          detail: [operationUsage.describe(usage), ...typeof cwd === "string" ? [`repo ${path.basename(cwd)}`] : []].join("; "),
        });
      }
    }
  }

  private async dispatchRequest(input: object, signal?: AbortSignal, invocation?: AbortSignal, waitPhase?: GitArcWaitPhase) {
    // Processes outside agent threads name no thread; only base view reads answer them, anything else fails below.
    if (typeof Reflect.get(input, "threadId") !== "string") {
      const base = GitArcBaseViewRequestSchema.safeParse(input);
      if (base.success) return await this.dispatchBaseView(base.data, signal);
    }
    // Packages and clients keep sending a provider while older daemons still need it; the thread id alone decides here.
    const parsed = GitCheckpointRequestSchema.safeParse(withoutLegacyProvider(input));
    if (!parsed.success) return failureResponse(createGitArcFailureFromError("unknown", parsed.error));
    try {
      const project = await this.resolveProject(parsed.data.cwd, parsed.data.threadId, requestPathHints(parsed.data));
      const identity = await this.options.identities.resolveGitArcThreadOwner({
        projectId: project.project.id,
        repositoryRoot: project.cwd,
        threadId: parsed.data.threadId,
      });
      if (!identity) throw unmanagedRepository();
      const request = { ...parsed.data, cwd: project.cwd, threadId: identity.threadId };
      const target = (request.action === "arcStatus" || request.action === "diff") && request.targetThreadId
        ? await this.options.identities.resolveGitArcThreadOwner({
          projectId: project.project.id,
          repositoryRoot: project.cwd,
          threadId: request.targetThreadId,
        })
        : null;
      if ((request.action === "arcStatus" || request.action === "diff") && request.targetThreadId && !target) {
        throw new Error("The target thread has no Git arc identity for this repository.");
      }
      const owner = target
        ? { threadId: WorkbenchThreadIdSchema.parse(target.threadId) }
        : { threadId: request.threadId };
      const effectiveRequest = target ? { ...request, ...owner } : request;
      const adoption = effectiveRequest.action === "arcAdoptSource"
        ? await this.resolveAdoptionSource(project, effectiveRequest) : null;
      const recipient = effectiveRequest.action === "arcAdoptSource" && effectiveRequest.releaseToSubagent
        ? await this.resolveOwnedSubagent(project, owner.threadId, effectiveRequest.releaseToSubagent.name) : null;
      const adoptionSource = adoption?.owner ?? null;
      const adoptionRecipient = recipient?.owner ?? null;
      if (adoptionSource && adoptionRecipient?.threadId === adoptionSource.threadId) {
        throw new Error("Adopted claims can't be released back to their source.");
      }
      const transfer = effectiveRequest.action === "arcTransferClaims"
        ? await this.resolveOwnedSubagent(project, owner.threadId, effectiveRequest.destination.name) : null;
      const transferDestination = transfer?.owner ?? null;
      // Transfers record the children they involve, so transcripts name them after they settle.
      const transferIdentities = [adoption?.subagent, recipient?.subagent, transfer?.subagent]
        .filter((identity): identity is WorkbenchSubagentIdentity => Boolean(identity));
      const withIdentities = (result: object) => transferIdentities.length
        ? { ...result, [SUBAGENT_IDENTITIES_KEY]: transferIdentities } : result;
      const modifiedSince = effectiveRequest.action === "compare" || effectiveRequest.action === "diff"
        ? await this.options.getThreadCreatedAt(project.project.id, owner.threadId)
        : null;
      if ((effectiveRequest.action === "compare" || effectiveRequest.action === "diff") && modifiedSince === null) {
        throw new Error("The managed thread creation timestamp is unavailable for Git arc inspection.");
      }
      await this.approveMachineClaims(project, effectiveRequest, owner, adoptionSource, this.lifecycleSignal(signal), invocation);
      // Immutable tree reads take no Git gate and change no arc state.
      if (effectiveRequest.action === "arcTreeFiles") {
        try {
          return await this.readTreeFiles(project, effectiveRequest, this.lifecycleSignal(signal));
        } catch (error) {
          throw new GitArcFailureException(await this.createFailure(project.project.id, effectiveRequest, error));
        }
      }
      if (effectiveRequest.action === "arcCheck") {
        try {
          return Response.json(await this.workspaceController.checkClaimPaths(project, owner.threadId, effectiveRequest.paths, {
            editDenial: async visible => await this.options.workflow?.readEditDenial(owner.threadId, visible, visible) ?? null,
            sliceHolds: async paths => await this.options.taskSliceFences?.()?.heldPaths(owner.threadId, paths) ?? [],
          }) satisfies GitArcClaimCheckResult);
        } catch (error) {
          throw new GitArcFailureException(await this.createFailure(project.project.id, effectiveRequest, error));
        }
      }
      if (effectiveRequest.action === "arcWait") {
        try {
          const proposalId = effectiveRequest.proposalId;
          return Response.json(proposalId
            ? await this.waitForProposalAcceptance(project, { ...effectiveRequest, proposalId }, signal)
            : await this.waitForPlanAndStart(project, effectiveRequest, owner, signal));
        } catch (error) {
          throw new GitArcFailureException(await this.createFailure(project.project.id, effectiveRequest, error));
        }
      }
      if (isGitArcEditRequest(effectiveRequest)) {
        try {
          return Response.json(await this.executeEdit(project, effectiveRequest, owner, signal, waitPhase));
        } catch (error) {
          throw new GitArcFailureException(await this.createFailure(project.project.id, effectiveRequest, error));
        }
      }
      // A backup restore naming scratch documents goes through the workspace owner, which reaches their chain.
      const scratchRestore = effectiveRequest.action === "restore" && effectiveRequest.checkpointCommit
        && parseProcessDocumentRevision(effectiveRequest.checkpointCommit) !== null
        ? this.splitScratch(owner.threadId, effectiveRequest.paths ?? []).scratch?.root ?? null
        : null;
      if (mutatesGitArcState(effectiveRequest)) this.fencePendingCardReads(project.cwd);
      const stackFamily = STACK_FAMILY_ACTIONS.has(effectiveRequest.action)
        ? await this.options.resolveStackFamily?.({ projectId: project.project.id, threadId: owner.threadId })
        : undefined;
      const execute = async () => {
        try {
          if (CLAIM_START_ACTIONS.has(effectiveRequest.action)) {
            const before = await this.options.getThreadClaimContext(project.project.id, owner.threadId);
            if (!before) throw new Error("The managed thread is not available for Git arc ownership.");
            if (before.lifecycle.settled) throw new Error("A settled thread cannot start or continue a Git arc.");
          }
          let response: Response;
          try {
            response = effectiveRequest.action === "arcHeld"
              ? await this.respondHeld(project, effectiveRequest, stackFamily, signal)
              : effectiveRequest.action === "arcTransferClaims" && transferDestination
              ? Response.json(withIdentities(await this.options.transitions.ownership([owner.threadId, transferDestination.threadId], async () => await this.workspaceController.releaseToChild(project, {
                cwd: project.cwd, threadId: owner.threadId,
                destination: transferDestination, paths: effectiveRequest.paths,
                ...(effectiveRequest.fromPlan ? { fromPlan: effectiveRequest.fromPlan } : {}),
                transferStash: effectiveRequest.transferStash,
                ...(effectiveRequest.transferDirty === undefined ? {} : { transferDirty: effectiveRequest.transferDirty }),
              }, async () => {
                const [parent, child] = await Promise.all([
                  this.options.getThreadClaimContext(project.project.id, owner.threadId),
                  this.options.getThreadClaimContext(project.project.id, transferDestination.threadId),
                ]);
                if (!parent || parent.lifecycle.settled || !child || child.lifecycle.settled) {
                  throw new Error("Both ownership threads must be available and unsettled during claim transfer.");
                }
              }))))
              : effectiveRequest.action === "arcAdoptSource" && adoptionSource
              ? Response.json(withIdentities(await this.options.transitions.ownership([
                adoptionSource.threadId, adoptionRecipient?.threadId ?? owner.threadId,
              ], async () => await this.workspaceController.adopt(project, {
                cwd: project.cwd, threadId: adoptionRecipient?.threadId ?? owner.threadId, source: adoptionSource,
                transferStash: effectiveRequest.transferStash,
                ...effectiveRequest.discardStash ? { discardStash: true } : {},
              }, async () => {
                const owners = await Promise.all([owner, ...adoptionRecipient ? [adoptionRecipient] : []].map(async identity => (
                  await this.options.getThreadClaimContext(project.project.id, identity.threadId)
                )));
                if (owners.some(context => !context || context.lifecycle.settled)) {
                  throw new Error("A settled or unavailable thread cannot adopt Git arc ownership.");
                }
              }, effectiveRequest.paths))))
              : effectiveRequest.action === "proposalCommitMany"
              ? Response.json(await this.commitProposals(project, effectiveRequest))
              : effectiveRequest.action === "readDiffArtifact"
              ? await this.dispatch(effectiveRequest)
              : usesWorkspaceController(project, effectiveRequest) || scratchRestore
                ? responseOf(await this.workspaceController.execute(project, effectiveRequest, {
                  modifiedSince: modifiedSince ?? undefined, signal: this.lifecycleSignal(signal), stackFamily,
                  ...scratchRestore ? { scratch: scratchRestore } : {},
                }))
                : mutatesGitArcState(effectiveRequest)
                  ? await this.options.transitions.run(project.cwd, async () => {
                    try {
                      return await this.dispatch(effectiveRequest, undefined, undefined, stackFamily);
                    } finally {
                      await this.observeLocalClaimSnapshot(project, effectiveRequest.threadId);
                    }
                  })
                  : effectiveRequest.action === "proposalState"
                    ? await this.readProposalInBatch(project.cwd, async () => await this.dispatch(effectiveRequest))
                    : effectiveRequest.action === "arcHistory"
                    ? await this.dispatch(effectiveRequest)
                    : await this.readUnderGate(project.cwd, async () => await this.dispatch(effectiveRequest, modifiedSince ?? undefined, this.lifecycleSignal(signal), stackFamily));
            // Mirroring copies an immutable view tree into an ignored folder, so it runs after the Git gate is released.
            if (response.ok && effectiveRequest.action === "arcTree" && effectiveRequest.into) {
              response = Response.json(await this.mirrorView(
                await response.json() as GitArcClaimViewResult, effectiveRequest.into, effectiveRequest.paths, this.lifecycleSignal(signal),
              ));
            }
            // Only an owner reading its own status has viewed its accepted rows; the stamp takes its own lease.
            if (response.ok && effectiveRequest.action === "arcStatus" && !effectiveRequest.targetThreadId) {
              const { accepted } = await response.clone().json() as GitArcStatus;
              if (accepted.length) {
                await this.workspaceController.markAcceptedViewed(project, {
                  proposalIds: accepted.map(({ proposalId }) => proposalId), threadId: owner.threadId,
                });
              }
            }
          } catch (error) {
            throw new GitArcFailureException(await this.createFailure(project.project.id, effectiveRequest, error));
          }
          if (response.ok && CLAIM_START_ACTIONS.has(effectiveRequest.action)) {
            const after = await this.options.getThreadClaimContext(project.project.id, owner.threadId);
            if (after?.lifecycle.settled) {
              await this.workspaceController.releaseActiveClaim(project, effectiveRequest.threadId);
              throw new Error("The thread settled while its Git arc claim was starting. The new claim was released.");
            }
          }
          if (response.ok && (effectiveRequest.action === "arcUnstash" || effectiveRequest.action === "arcUnstashDirt")) {
            try {
              const result = await response.clone().json() as { conflictedPaths?: string[] };
              if (result.conflictedPaths?.length) {
                const admission = await this.options.publishAgentContext?.({ threadId: owner.threadId }, UNSTASH_CONFLICT_CONTEXT) ?? "unsupported";
                if (admission === "unsupported") reportPassiveContext("unstash conflict", owner.threadId, admission);
              }
            } catch (error) {
              reportPassiveContext("unstash conflict", owner.threadId, sanitizeError(error));
            }
          }
          if (response.ok && adoptionSource) {
            try {
              const admission = await this.options.publishAgentContext?.({ threadId: adoptionSource.threadId },
                `Git arc claims and saved stash ownership transferred to coordinating thread ${owner.threadId}. Read arc status before further edits; transferred work is no longer yours.`) ?? "unsupported";
              if (admission !== "admitted") reportPassiveContext("adoption source", adoptionSource.threadId, admission);
            } catch (error) {
              reportPassiveContext("adoption source", adoptionSource.threadId, sanitizeError(error));
            }
          }
          if (response.ok && transferDestination) {
            try {
              const admission = await this.options.publishAgentContext?.({ threadId: transferDestination.threadId },
                describeChildTransfer(owner.threadId, effectiveRequest.action === "arcTransferClaims" ? effectiveRequest.fromPlan : undefined)) ?? "unsupported";
              if (admission !== "admitted") reportPassiveContext("transfer recipient", transferDestination.threadId, admission);
            } catch (error) {
              reportPassiveContext("transfer recipient", transferDestination.threadId, sanitizeError(error));
            }
          }
          return response;
        } finally {
          if (mutatesGitArcState(effectiveRequest)) {
            this.mutations.notify();
            await this.refreshThreadGitArcState(project.project.id, owner.threadId);
            if (adoptionSource) await this.refreshThreadGitArcState(project.project.id, adoptionSource.threadId);
            if (transferDestination) await this.refreshThreadGitArcState(project.project.id, transferDestination.threadId);
          }
        }
      };
      if (!COALESCED_CARD_READ_ACTIONS.has(effectiveRequest.action)) return await execute();
      return await this.coalesceCardRead(project.cwd, effectiveRequest, execute);
    } catch (error) {
      const failure = error instanceof GitArcFailureException
        ? error.failure
        : createGitArcFailureFromError(parsed.data.action, error);
      return failureResponse(failure);
    }
  }

  private async waitForPlanAndStart(
    project: AgentEndpointProjectResolution,
    request: Extract<GitCheckpointRequest, { action: "arcWait" }>,
    owner: { threadId: WorkbenchThreadId },
    callerSignal?: AbortSignal,
  ) {
    const signal = this.lifecycleSignal(callerSignal);
    const waiting = this.waits.register(owner.threadId);
    try {
      const attempt = await this.mutations.waitUntil(async () => {
        const attempt = await this.tryStartWaitingPlan(project, request, owner, signal);
        waiting.update(attempt.kind === "blocked" ? {
          owners: attempt.collisions.map(({ entry, overlaps }) => ({
            threadId: WorkbenchThreadIdSchema.parse(entry.threadId),
            paths: overlaps.map(({ requestedPath }) => requestedPath),
          })),
        } : null);
        return attempt;
      }, signal);
      return attempt.result;
    } finally {
      waiting.dispose();
    }
  }

  private async waitForProposalAcceptance(
    project: AgentEndpointProjectResolution,
    request: Extract<GitCheckpointRequest, { action: "arcWait" }> & { proposalId: string },
    callerSignal?: AbortSignal,
  ) {
    const signal = this.lifecycleSignal(callerSignal);
    let targetIds = request.proposalId === "*" ? null : [request.proposalId];
    const attempt = await this.mutations.waitUntil(async () => {
      signal.throwIfAborted();
      const status = await this.readProposalWaitStatus(project, request);
      targetIds ??= pendingProposalIds(status);
      if (!targetIds.length) return { kind: "accepted" as const, result: { accepted: [] } };

      const acceptedById = new Map(status.accepted.map(proposal => [proposal.proposalId, proposal]));
      const pendingIds = new Set(pendingProposalIds(status));
      const unavailableById = new Map(status.unavailable?.map(proposal => [proposal.proposalId, proposal]) ?? []);
      const accepted: GitArcStatus["accepted"] = [];
      let blocked = false;
      for (const proposalId of targetIds) {
        const unavailable = unavailableById.get(proposalId);
        if (unavailable) {
          throw new GitArcRejectionError({ reason: "proposalUnavailable" }, unavailable.reason);
        }
        const acceptedProposal = acceptedById.get(proposalId);
        if (acceptedProposal) {
          accepted.push(acceptedProposal);
          continue;
        }
        if (pendingIds.has(proposalId)) {
          blocked = true;
          continue;
        }
        const proposal = await this.readProposalWaitState(project, request, proposalId);
        if (proposal.status === "proposed") {
          blocked = true;
          continue;
        }
        if (proposal.status === "committed" && proposal.committedSha) {
          accepted.push({
            commitSha: proposal.committedSha,
            proposalId: proposal.proposalId,
            title: proposal.title,
          });
          continue;
        }
        throw new GitArcRejectionError(
          { reason: "proposalUnavailable" },
          proposal.unavailableReason || `Proposal ${proposal.proposalId} became ${proposal.status} before acceptance.`,
        );
      }
      return blocked ? { kind: "blocked" as const } : { kind: "accepted" as const, result: { accepted } };
    }, signal);
    return attempt.result;
  }

  private async readProposalWaitStatus(
    project: AgentEndpointProjectResolution,
    request: Extract<GitCheckpointRequest, { action: "arcWait" }>,
  ) {
    const statusRequest = {
      action: "arcStatus" as const,
      cwd: request.cwd,
      full: [],
      threadId: request.threadId,
    };
    if (usesWorkspaceController(project, request)) {
      return GitArcStatusSchema.parse(await this.workspaceController.execute(project, statusRequest));
    }
    const response = await this.readUnderGate(project.cwd, async () => await this.dispatch(statusRequest));
    return GitArcStatusSchema.parse(await response.json());
  }

  private async readProposalWaitState(
    project: AgentEndpointProjectResolution,
    request: Extract<GitCheckpointRequest, { action: "arcWait" }>,
    proposalId: string,
  ) {
    const proposalRequest = {
      action: "proposalState" as const,
      cwd: request.cwd,
      includeNewer: false,
      proposalId,
      threadId: request.threadId,
    };
    if (usesWorkspaceController(project, request)) {
      return GitCheckpointProposalSchema.parse(await this.workspaceController.execute(project, proposalRequest));
    }
    const response = await this.readUnderGate(project.cwd, async () => await this.dispatch(proposalRequest));
    return GitCheckpointProposalSchema.parse(await response.json());
  }

  /** Re-runs a blocked check after each claim mutation, for other owners that wait on sibling claims clearing. */
  async waitForClaimChanges<Result extends { kind: string }>(
    attempt: () => Promise<Result | { kind: "blocked" }>, callerSignal?: AbortSignal,
  ) {
    return await this.mutations.waitUntil(attempt, this.lifecycleSignal(callerSignal));
  }

  private lifecycleSignal(callerSignal?: AbortSignal) {
    return callerSignal ? AbortSignal.any([callerSignal, this.disposal.signal]) : this.disposal.signal;
  }

  /** Edit sessions run outside the generic dispatch: apply long-waits for claims and writes the worktree itself. */
  private async executeEdit(
    project: AgentEndpointProjectResolution,
    request: GitArcEditRequest,
    owner: { threadId: WorkbenchThreadId },
    callerSignal?: AbortSignal,
    waitPhase?: GitArcWaitPhase,
  ) {
    // Daemon scratch is no repository: machine edit sessions default to the first machine root.
    const machine = project.project.kind === "daemon";
    const root = request.rootId
      ? project.project.roots.find(({ id }) => id === request.rootId)
      : machine ? project.project.roots.find(isMachineGitArcRoot) : project.root;
    if (!root) throw new Error(`Unknown workspace root: ${request.rootId}`);
    const editOwner: GitArcEditOwner = {
      cwd: root.root, threadId: owner.threadId, ...machine ? { claimedOnly: true } : {},
    };
    const sessions = this.controller.editSessions;
    const checkPending: GitArcEditPendingCheck = async (absolutePaths) => (
      (await this.workspaceController.checkActiveClaimPaths(project, owner.threadId, absolutePaths))
        .pendingProposals?.flatMap(({ paths }) => paths) ?? []
    );
    const signal = this.lifecycleSignal(callerSignal);
    const read = this.options.transitions.read ?? this.options.transitions.run;
    const mutate = async <Result>(operation: () => Promise<Result>) => {
      this.fencePendingCardReads(project.cwd);
      try {
        return await this.options.transitions.run(project.cwd, operation);
      } finally {
        this.mutations.notify();
        await this.observeLocalClaimSnapshot(project, owner.threadId);
        await this.refreshThreadGitArcState(project.project.id, owner.threadId);
      }
    };
    switch (request.action) {
      case "arcEditStart":
        return await read.call(this.options.transitions, project.cwd, async () => await sessions.start({
          checkPending, operations: request.operations, owner: editOwner, ...(request.rootId ? { rootId: request.rootId } : {}), signal,
        }));
      case "arcEditView":
        return await read.call(this.options.transitions, project.cwd, async () => await sessions.view({
          diffs: request.diffs, owner: editOwner, page: request.page,
        }));
      case "arcEditApply": {
        const before = await this.options.getThreadClaimContext(project.project.id, owner.threadId);
        if (!before) throw new Error("The managed thread is not available for Git arc ownership.");
        if (before.lifecycle.settled) throw new Error("A settled thread cannot apply an edit session.");
        const applied = await this.mutations.waitUntil(async () => await this.options.transitions.run(project.cwd, async () => {
          const attempt = await sessions.tryApply({ checkPending, owner: editOwner, signal });
          if (attempt.kind === "applied") this.fencePendingCardReads(project.cwd);
          return attempt;
        }), signal, waitPhase);
        this.mutations.notify();
        await this.observeLocalClaimSnapshot(project, owner.threadId);
        await this.refreshThreadGitArcState(project.project.id, owner.threadId);
        return applied.result;
      }
      case "arcEditRevert":
        return await mutate(async () => await sessions.revert({ checkPending, owner: editOwner }));
      case "arcEditEnd":
        return await mutate(async () => await sessions.end({ owner: editOwner }));
    }
  }

  private async tryStartWaitingPlan(
    project: AgentEndpointProjectResolution,
    request: Extract<GitCheckpointRequest, { action: "arcWait" }>,
    owner: { threadId: WorkbenchThreadId },
    signal: AbortSignal,
  ) {
    const before = await this.options.getThreadClaimContext(project.project.id, owner.threadId);
    if (!before) throw new Error("The managed thread is not available for Git arc ownership.");
    if (before.lifecycle.settled) throw new Error("A settled thread cannot start or continue a Git arc.");

    let mutationStarted = false;
    const beforeStart = () => {
      mutationStarted = true;
      this.fencePendingCardReads(project.cwd);
    };
    try {
      const attempt = usesWorkspaceController(project, request)
        ? await this.workspaceController.tryStartWaitingArc(project, request, {
          beforeStart,
          throwIfAborted: () => signal.throwIfAborted(),
        })
        : await this.options.transitions.run(project.cwd, async () => {
          signal.throwIfAborted();
          const collisions = await this.controller.findPlanClaimCollisions({
            checkpointCommit: request.checkpointCommit,
            cwd: project.cwd,
            threadId: request.threadId,
          });
          if (collisions.collisions.length) return { kind: "blocked" as const, collisions: collisions.collisions };
          signal.throwIfAborted();
          beforeStart();
          try {
            const result = {
              kind: "started" as const,
              result: await this.controller.startArc({
                checkpointCommit: request.checkpointCommit,
                cwd: project.cwd,
                threadId: request.threadId,
              }),
            };
            await this.observeLocalClaimSnapshot(project, request.threadId);
            return result;
          } catch (error) {
            if (error instanceof GitArcCollisionError) {
              mutationStarted = false;
              return { kind: "blocked" as const, collisions: error.collisions };
            }
            throw error;
          }
        });
      if (attempt.kind === "blocked") return attempt;

      const after = await this.options.getThreadClaimContext(project.project.id, owner.threadId);
      if (after?.lifecycle.settled) {
        await this.workspaceController.releaseActiveClaim(project, request.threadId);
        throw new Error("The thread settled while its Git arc claim was starting. The new claim was released.");
      }
      return attempt;
    } finally {
      if (mutationStarted) {
        this.mutations.notify();
        await this.refreshThreadGitArcState(project.project.id, owner.threadId);
      }
    }
  }

  dispose() {
    this.waits.dispose();
    this.disposal.abort(new Error("Git arc feature disposed."));
    this.proposalDiffs.dispose();
    this.mutations.notify();
  }

  private async coalesceCardRead(cwd: string, request: GitCheckpointRequest, execute: () => Promise<Response>) {
    const key = `${cwd}\0${JSON.stringify(request)}`;
    const existing = this.pendingCardReads.get(key);
    if (existing) return (await existing).clone();
    const pending = execute().finally(() => {
      if (this.pendingCardReads.get(key) === pending) this.pendingCardReads.delete(key);
    });
    this.pendingCardReads.set(key, pending);
    return (await pending).clone();
  }

  private fencePendingCardReads(cwd: string) {
    const prefix = `${cwd}\0`;
    for (const key of this.pendingCardReads.keys()) {
      if (key.startsWith(prefix)) this.pendingCardReads.delete(key);
    }
    // Reads requested after a mutation must queue behind it, never join a batch formed before it.
    this.flushProposalReads(cwd);
  }

  /**
   * Proposal card reads arriving in the same turn share one read lease and one object-read scope, so their repository,
   * registry, stack and object reads are done once instead of once per card.
   */
  private readProposalInBatch(cwd: string, read: () => Promise<Response>) {
    return new Promise<Response>((resolve, reject) => {
      let batch = this.proposalReadBatches.get(cwd);
      if (!batch) {
        batch = [];
        this.proposalReadBatches.set(cwd, batch);
        setImmediate(() => this.flushProposalReads(cwd));
      }
      batch.push({ read, resolve, reject });
    });
  }

  private flushProposalReads(cwd: string) {
    const batch = this.proposalReadBatches.get(cwd);
    if (!batch) return;
    this.proposalReadBatches.delete(cwd);
    const lease = this.options.transitions.read ?? this.options.transitions.run;
    void lease.call(this.options.transitions, cwd, async () => await GitObjectReadSession.run(async () => {
      await Promise.all(batch.map(async ({ read, resolve, reject }) => {
        try {
          resolve(await read());
        } catch (error) {
          reject(error);
        }
      }));
    })).catch((error: unknown) => {
      for (const { reject } of batch) reject(error);
    });
  }

  /**
   * Publishes the running acceptance as an observed lifecycle fact as it passes each proposal, so every observer renders
   * what is landing and queued. A batch's failed entry reports exactly as its own single commit would have.
   */
  private async commitProposals(
    project: AgentEndpointProjectResolution,
    request: Extract<GitCheckpointRequest, { action: "proposalCommitMany" }>,
  ): Promise<GitArcProposalCommitManyResult> {
    const owner = await this.gitThreadIdentity(project, request.threadId);
    const key = acceptanceKey(owner);
    this.acceptances.start(key, request.entries.map(({ proposalId }) => proposalId), async acceptance => {
      await this.publishGitArcAcceptance(project.project.id, owner.threadId, acceptance);
    });
    let result: Awaited<ReturnType<WorkbenchWorkspaceGitArcController["commitProposals"]>>;
    try {
      await this.refreshThreadGitArcState(project.project.id, owner.threadId);
      result = await this.workspaceController.commitProposals(project, request, proposalId => this.acceptances.advance(key, proposalId));
    } finally {
      // The request's own completion publishes the settled lifecycle without this fact.
      await this.acceptances.finish(key);
    }
    const { failed, landed } = result;
    if (!failed) return { failed: null, landed };
    const { entries: _entries, ...identity } = request;
    const entry = request.entries.find(({ proposalId }) => proposalId === failed.proposalId)!;
    return {
      failed: {
        failure: await this.createFailure(project.project.id, { ...identity, ...entry, action: "proposalCommit" }, failed.error),
        proposalId: failed.proposalId,
      },
      landed,
    };
  }

  private async createFailure(projectId: ProjectId, request: GitCheckpointRequest, error: unknown): Promise<GitArcFailure> {
    if (error instanceof WorkspaceGitArcMemberError) {
      return {
        ...await this.createFailure(projectId, request, error.cause),
        workspace: {
          failedRootIds: error.workspace.failedRootIds.slice(0, 20),
          completedRootIds: error.workspace.completedRootIds.slice(0, 20),
          stage: error.workspace.stage,
        },
      };
    }
    if (error instanceof GitArcAcceptedProposalsError) {
      return {
        action: request.action,
        claimedPaths: error.claimedPaths.slice(0, 20),
        code: "acceptedProposals",
        proposals: error.receipts.slice(0, 20),
        version: 1,
      };
    }
    if (error instanceof GitArcMissingClaimSetError) {
      return {
        action: request.action,
        code: "missingClaimSet",
        version: 1,
      };
    }
    if (error instanceof GitArcProposalAlreadyCommittedError) {
      return {
        action: request.action,
        code: "proposalAlreadyCommitted",
        commitSha: error.commitSha,
        proposalId: error.proposalId,
        proposalTitle: error.proposalTitle,
        version: 1,
      };
    }
    if (error instanceof GitCheckpointMissingObjectError) {
      return {
        action: request.action,
        code: "missingArcRef",
        ref: error.requestedRef,
        version: 1,
      };
    }
    if (error instanceof GitCheckpointDirtyPathsError) {
      return {
        action: request.action,
        code: "dirtyPaths",
        paths: error.dirtyPaths.slice(0, 20),
        version: 1,
      };
    }
    const ignoredPathsError = findIgnoredPathsError(error);
    if (ignoredPathsError) {
      return {
        action: request.action,
        code: "ignoredPaths",
        paths: ignoredPathsError.ignoredPaths.slice(0, 20),
        version: 1,
      };
    }
    const collisions = error instanceof GitArcCollisionError
      ? error.collisions
      : error instanceof GitArcStartDiagnosticError ? error.details.collisions : [];
    const conflicts = await Promise.all(collisions.slice(0, 8).map(async (collision) => {
      const threadId = WorkbenchThreadIdSchema.parse(collision.entry.threadId);
      const ownerContext = await this.options.getThreadClaimContext(projectId, threadId);
      const owner = liveCollisionOwner(collision.entry);
      return {
        overlaps: collision.overlaps.slice(0, 20),
        ...(collision.overlaps.length > 20 ? { overlapCount: collision.overlaps.length } : {}),
        owner: {
          checkpointCommit: owner.checkpointCommit,
          intentName: owner.intentName,
          lifecycle: ownerContext?.lifecycle.kind ?? "unknown",
          threadId,
          title: ownerContext?.title.trim() || owner.intentName,
        },
      };
    }));
    if (error instanceof GitArcCollisionError || (error instanceof GitArcStartDiagnosticError
      && !error.details.snapshotDrift.length && error.details.headMovement !== "incompatible" && conflicts.length)) {
      return {
        action: request.action,
        code: "siblingClaimCollision",
        conflicts,
        version: 1,
      };
    }
    if (error instanceof GitArcStartDiagnosticError) {
      return {
        action: request.action,
        code: "planDrift",
        comparison: error.details.comparison,
        commits: error.details.commitChanges.slice(0, 8).map(({ changedPaths, commit, subject }) => ({
          commit,
          paths: changedPaths.slice(0, 20),
          subject,
        })),
        conflicts,
        dirtyPaths: error.details.dirtyUnclaimedPaths.slice(0, 20),
        headMovement: error.details.headMovement === "fast-forward" ? "fastForward" : error.details.headMovement,
        planRef: error.details.planCheckpointCommit,
        snapshotPaths: error.details.snapshotDrift.slice(0, 20),
        version: 1,
      };
    }
    return createGitArcFailureFromError(request.action, error);
  }

  private async refreshThreadGitArcState(projectId: ProjectId, threadId: WorkbenchThreadId) {
    try {
      await this.options.refreshThreadGitArcState(projectId, threadId);
    } catch (error) {
      logProcess({ source: "GIT", subject: `thread ${threadId.slice(0, 8)} arc state refresh`, status: "failed", error: sanitizeError(error) });
    }
  }

  private async publishGitArcAcceptance(
    projectId: ProjectId,
    threadId: WorkbenchThreadId,
    acceptance: GitArcAcceptance,
  ) {
    try {
      if (this.options.publishGitArcAcceptance) {
        await this.options.publishGitArcAcceptance(projectId, threadId, acceptance);
      } else {
        await this.options.refreshThreadGitArcState(projectId, threadId);
      }
    } catch (error) {
      logProcess({ source: "GIT", subject: `thread ${threadId.slice(0, 8)} acceptance publication`, status: "failed", error: sanitizeError(error) });
    }
  }

  private async observeLocalClaimSnapshot(
    project: AgentEndpointProjectResolution,
    threadId: string,
  ) {
    if (!this.options.observeClaimSnapshot) return;
    try {
      const state = await this.workspaceController.findLifecycleState(project, threadId);
      const updatedAt = state ? Date.parse(state.updatedAt) : Number.NaN;
      this.emitClaimSnapshot(project, threadId, state, Number.isFinite(updatedAt) ? updatedAt : Date.now());
    } catch (error) {
      logProcess({ source: "GIT", subject: `thread ${threadId.slice(0, 8)} claim observation`, status: "failed", error: sanitizeError(error) });
    }
  }

  private emitClaimSnapshot(
    project: AgentEndpointProjectResolution,
    threadId: string,
    state: WorkspaceGitArcLifecycleState | null,
    observedAt: number,
  ) {
    const observe = this.options.observeClaimSnapshot;
    if (!observe) return;
    const paths = state?.claimedPaths ?? [];
    const prefixes = project.project.roots.filter(root => qualifiesGitArcRoot(project, root)).map(({ id }) => `${id}:`);
    const snapshots = claimSnapshotsFor({ observedAt, threadId }, project, project.project.roots.map((root) => ({
      paths: qualifiesGitArcRoot(project, root)
        ? paths.flatMap((candidate) => candidate.startsWith(`${root.id}:`) ? [candidate.slice(root.id.length + 1) || "."] : [])
        : paths.filter((candidate) => !prefixes.some(prefix => candidate.startsWith(prefix))),
      root,
    })));
    for (const snapshot of snapshots) observe(snapshot);
  }

  private async gitThreadIdentity(project: AgentEndpointProjectResolution, threadId: string) {
    const identity = await this.options.identities.resolveGitArcThreadOwner({
      projectId: project.project.id,
      repositoryRoot: project.cwd,
      threadId,
    });
    if (!identity) throw unmanagedRepository();
    return identity;
  }

  private async resolveAdoptionSource(
    project: AgentEndpointProjectResolution,
    input: Extract<GitCheckpointRequest, { action: "arcAdoptSource" }>,
  ) {
    const parentThreadId = WorkbenchThreadIdSchema.parse(input.threadId);
    if (input.source.kind === "subagent") return await this.resolveOwnedSubagent(project, parentThreadId, input.source.name);
    const source = await this.options.identities.resolveGitArcThreadOwner({
      projectId: project.project.id, repositoryRoot: project.cwd, threadId: input.source.threadId,
    });
    if (!source) throw new Error("The source thread has no admitted Git arc identity for this repository.");
    const subagent = await this.options.findOwnedSubagentIdentity?.({
      cwd: project.cwd, parentThreadId, threadId: WorkbenchThreadIdSchema.parse(source.threadId),
    }) ?? null;
    return { owner: source, subagent };
  }

  /** A child's Git arc identity, with the subagent identity its transfer answers record. */
  private async resolveOwnedSubagent(project: AgentEndpointProjectResolution, parentThreadId: WorkbenchThreadId, name: string) {
    const child = await this.options.resolveSubagentPeer?.({ cwd: project.cwd, parentThreadId, name });
    if (!child) throw new Error("Owned subagent resolution is unavailable.");
    return { owner: await this.gitThreadIdentity(project, child.threadId), subagent: child.identity };
  }

  /** Reads take the repository's read gate when the transition owner offers one, else its exclusive gate. */
  private async readUnderGate<TValue>(cwd: string, operation: () => Promise<TValue>) {
    const { transitions } = this.options;
    return transitions.read ? await transitions.read(cwd, operation) : await transitions.run(cwd, operation);
  }

  private publicState(state: WorkspaceGitArcLifecycleState): PublicGitState<WorkspaceGitArcLifecycleState>;
  private publicState(state: WorkspaceGitArcPlanState): PublicGitState<WorkspaceGitArcPlanState>;
  private publicState(state: WorkspaceGitArcLifecycleState | WorkspaceGitArcPlanState) {
    return {
      ...state,
      threadId: WorkbenchThreadIdSchema.parse(state.threadId),
      members: state.members.map(member => ({
        ...member,
        threadId: WorkbenchThreadIdSchema.parse(member.threadId),
      })),
    };
  }

  /**
   * Held paths as the caller's arc tree has them, naming the write stamps of every lease that gates their claims; with
   * `contents` or disk digests, their bytes too. The listing stays an object: serialising and reparsing one spanning every
   * other thread's claims held the event loop for seconds on big projects.
   */
  private async respondHeld(
    project: AgentEndpointProjectResolution,
    request: HeldViewRequest,
    stackFamily: GitArcStackFamily | undefined,
    signal?: AbortSignal,
  ) {
    const view = spansRoots(project)
      ? await this.workspaceController.readHeldPaths(project, request, { signal: this.lifecycleSignal(signal), stackFamily })
      : await this.readUnderGate(project.cwd, async () => ({
        repositories: [await this.controller.readHeldPaths({
          cwd: project.cwd, threadId: request.threadId, include: request.include,
          signal: this.lifecycleSignal(signal), stackParentThreadId: stackFamily?.parentThreadId ?? null,
        })],
      }));
    const { writeStamps } = this.options;
    const answer: GitArcHeldPathsResult = writeStamps ? {
      ...view,
      writeStamps: [...new Set([project.cwd, ...view.repositories.map(({ repoRoot }) => repoRoot)].map(root => writeStamps.stampPath(root)))],
    } : view;
    if (!request.contents && !request.diskDigests) return Response.json(answer);
    return await this.withHeldContents(request.diskDigests ?? null, answer, this.lifecycleSignal(signal));
  }

  /**
   * Held paths with their baseline bytes, read after the Git gate is released since baselines are immutable. Without disk
   * digests, every path as base64 JSON (older clients and the CLI); with them, an arc-held frame of only the paths whose
   * bytes differ from the caller's disk.
   */
  private async withHeldContents(diskDigests: Record<string, Record<string, string | null>> | null, view: GitArcHeldPathsResult, signal?: AbortSignal) {
    const digestsByRoot = diskDigests ? new Map(Object.entries(diskDigests).map(([root, digests]) => [comparablePath(root), digests])) : null;
    const repositories = await Promise.all(view.repositories.map(async repository => {
      const digests = digestsByRoot ? new Map(Object.entries(digestsByRoot.get(comparablePath(repository.repoRoot)) ?? {})) : null;
      return { repository, contents: await this.controller.readHeldContents({
        baseline: repository.baseline, paths: [...new Set(repository.held.flatMap(({ paths }) => paths))], repoRoot: repository.repoRoot, signal,
        ...digests ? { diskDigests: digests } : {},
      }) };
    }));
    const stamps = view.writeStamps ? { writeStamps: view.writeStamps } : {};
    if (!digestsByRoot) return heldContentsJson(repositories, stamps);
    return streamedResponse(encodeArcHeldFrame({
      ...stamps,
      repositories: repositories.map(({ repository }) => repository),
      files: repositories.flatMap(({ contents }, index) => [...contents].map(([relative, bytes]) => ({ repository: index, path: relative, contents: bytes }))),
    }), ARC_HELD_FRAME_TYPE);
  }

  /** Bytes at `paths` of an immutable tree in the project's repository or one nested inside it, as an arc-held frame. */
  private async readTreeFiles(project: AgentEndpointProjectResolution, request: { paths: string[]; repoRoot: string; tree: string }, signal?: AbortSignal) {
    if (!isPathWithinRoot(request.repoRoot, project.cwd)) throw new Error("Tree reads stay inside the caller's project.");
    const contents = await this.controller.readHeldContents({ baseline: request.tree, paths: request.paths, repoRoot: request.repoRoot, signal });
    return streamedResponse(encodeArcHeldFrame({
      repositories: [],
      files: request.paths.map(relative => ({ repository: 0, path: relative, contents: contents.get(relative) ?? null })),
    }), ARC_HELD_FRAME_TYPE);
  }

  /**
   * Mirroring copies immutable view trees into an ignored folder, so it runs after the Git gate is released: the first
   * view's repository holds the folder, and the submodule views after it mirror at their own paths inside it.
   */
  private async mirrorView(views: GitArcClaimViewResult, into: string, paths: string[], signal: AbortSignal): Promise<GitArcClaimViewResult> {
    const [holding, ...submodules] = views.repositories;
    if (!holding) throw new Error("A mirror needs a repository's view.");
    const counts = await this.controller.mirrorClaimViews({ into, paths, signal, views: [holding, ...submodules] });
    return { repositories: views.repositories.map((view, index) => ({ ...view, ...counts[index] })) };
  }

  /**
   * Reads naming no thread: the base view, holding every live owner's claims at plain HEAD or at what `include` shows
   * in each owner's own view, a ref view of the cwd's repository, and the threads whose claims the base view holds.
   * They change nothing and belong to no owner, so they skip identity, approval and lifecycle work.
   */
  private async dispatchBaseView(request: GitArcBaseViewRequest, callerSignal?: AbortSignal) {
    try {
      const project = await this.resolveProject(request.cwd);
      const signal = this.lifecycleSignal(callerSignal);
      const viewer = { threadId: null };
      switch (request.action) {
        case "arcTreeFiles": return await this.readTreeFiles(project, request, signal);
        case "arcHeld": {
          if (request.ref === undefined) return await this.respondHeld(project, { ...request, ...viewer }, undefined, callerSignal);
          if (request.include !== "live") throw new Error("include needs a thread's view; a ref view holds no thread's claims.");
          const { ref } = request;
          // A commit never changes, so a ref view names no write stamps and readers never watch it for later claims.
          const view = await this.readUnderGate(project.cwd, async () => ({
            repositories: [await this.controller.readRefHeldPaths({ cwd: project.cwd, ref, signal })],
          }));
          if (!request.contents && !request.diskDigests) return Response.json(view);
          return await this.withHeldContents(request.diskDigests ?? null, view, signal);
        }
        case "arcViews": return Response.json(await this.listViews(project, signal));
        case "arcTree": {
          const views = spansRoots(project)
            ? await this.workspaceController.readClaimViews(project, { ...viewer, include: request.include, ...request.into ? { into: request.into } : {} }, { signal })
            : await this.readUnderGate(project.cwd, async () => ({
              repositories: [await this.controller.readClaimView({ cwd: project.cwd, ...viewer, include: request.include, signal })],
            }));
          return Response.json(request.into ? await this.mirrorView(views, request.into, request.paths, signal) : views);
        }
      }
    } catch (error) {
      return failureResponse(createGitArcFailureFromError(request.action, error));
    }
  }

  /**
   * Threads whose live claims the base view holds, then every other unsettled thread of the project, arc or not, titled
   * and parented for pickers; one read gate per repository.
   */
  private async listViews(project: AgentEndpointProjectResolution, signal: AbortSignal): Promise<GitArcViewsResult> {
    const [owners, unsettled] = await Promise.all([
      spansRoots(project)
        ? this.workspaceController.listViews(project, { signal })
        : this.readUnderGate(project.cwd, async () => await this.controller.listViews({ cwd: project.cwd, signal })),
      this.options.listUnsettledThreads(project.project.id),
    ]);
    const registered = new Map(owners.map(owner => [owner.threadId, owner]));
    const listed = new Set<string>(unsettled.map(({ threadId }) => threadId));
    const holders = await Promise.all(owners.filter(owner => owner.heldPaths > 0 && !listed.has(owner.threadId)).map(async (owner) => {
      const threadId = WorkbenchThreadIdSchema.safeParse(owner.threadId);
      const context = threadId.success ? await this.options.getThreadClaimContext(project.project.id, threadId.data) : null;
      return { ...owner, parentThreadId: context?.parentThreadId ?? null, title: context?.title || null };
    }));
    const threads = unsettled.map(({ parentThreadId, threadId, title }) => ({
      heldPaths: 0, intent: null, ...registered.get(threadId), parentThreadId, threadId, title: title || null,
    }));
    return { views: [...holders, ...threads].sort((left, right) => Number(right.heldPaths > 0) - Number(left.heldPaths > 0)) };
  }

  private async dispatch(input: GitCheckpointRequest, modifiedSince?: number, signal?: AbortSignal, stackFamily?: GitArcStackFamily) {
    const common = { cwd: input.cwd, threadId: input.threadId };
    const stackParentThreadId = stackFamily?.parentThreadId ?? null;
    switch (input.action) {
      case "planClaims": return Response.json(await this.controller.editPlanClaims({ ...common, ...input, stackParentThreadId }));
      case "arcClaims": return Response.json(await this.controller.editArcClaims({ ...common, ...input }));
      case "arcAdoptSource": throw new Error("Source adoption requires canonical identity ingress.");
      case "arcTreeFiles": throw new Error("Tree reads answer before Git gates as arc-held frames.");
      case "arcCheck": throw new Error("Claim checks answer through the workspace controller's member read gates.");
      case "proposalCommitMany": throw new Error("Batched acceptance reports per-proposal failures through its own ingress.");
      case "arcTransferClaims": throw new Error("Selected claim transfer requires canonical child identity ingress.");
      case "arcScope": return Response.json(await this.controller.readScope(common));
      case "arcStatus": return Response.json(await this.controller.readStatus(common));
      case "arcTree": return Response.json({
        repositories: [await this.controller.readClaimView({ ...common, include: input.include, signal, stackParentThreadId })],
      } satisfies GitArcClaimViewResult);
      case "arcHeld": throw new Error("Held-path reads answer with their write stamps through their own ingress.");
      case "plan": return Response.json(await this.controller.createPlan({
        ...common, adoptPaths: input.adoptPaths, intentDescription: input.intentDescription, intentName: input.intentName, paths: input.paths, stackParentThreadId,
      }));
      case "planAdd": return Response.json(await this.controller.addToPlan({ ...common, paths: input.paths }));
      case "planAdopt": return Response.json(await this.controller.adoptIntoPlan({ ...common, paths: input.paths }));
      case "planRemove": return Response.json(await this.controller.removeFromPlan({ ...common, paths: input.paths }));
      case "planStart": return Response.json(await this.controller.createAndStartPlan({
        ...common, adoptPaths: input.adoptPaths, intentDescription: input.intentDescription, intentName: input.intentName, paths: input.paths, stackParentThreadId,
      }));
      case "arcStart": return Response.json(await this.controller.startArc({ ...common, checkpointCommit: input.checkpointCommit }));
      case "arcWait": return Response.json(await this.controller.findPlanClaimCollisions({ ...common, checkpointCommit: input.checkpointCommit }));
      case "arcContinue": return Response.json(await this.controller.continueArc({ ...common, checkpointCommit: input.checkpointCommit }));
      case "arcAdd": return Response.json(await this.controller.addToArc({ ...common, paths: input.paths }));
      case "arcAdopt": return Response.json(await this.controller.adoptIntoArc({ ...common, paths: input.paths }));
      case "arcRemove": return Response.json(await this.controller.removeFromArc({ ...common, paths: input.paths }));
      case "arcRelease": return Response.json(await this.controller.releaseArc({ ...common, disown: input.disown, paths: input.paths }));
      case "arcStack": return Response.json(await this.controller.stackArc({ ...common, stackChildThreadIds: stackFamily?.childThreadIds ?? [], title: input.title }));
      case "arcUnstack": return Response.json(await this.controller.unstackArc(common));
      case "arcRestack": return Response.json(await this.controller.restackArc({
        ...common, drop: input.drop, dryRun: input.dryRun, fold: input.fold, partial: input.partial, strip: input.strip,
      }));
      case "arcHistory": return responseOf(await this.controller.runHistorySession({ ...common, request: gitArcHistoryOperation(input) }));
      case "arcStash": return Response.json(await this.controller.stashArc(common));
      case "arcUnstash": return Response.json(await this.controller.unstashArc(common));
      case "arcStashDirt": return Response.json(await this.controller.stashDirt({ ...common, name: input.name, paths: input.paths }));
      case "arcUnstashDirt": return Response.json(await this.controller.unstashDirt({ ...common, discard: input.discard, name: input.name }));
      case "arcDiscardStash":
        await this.controller.discardStashedArc(common);
        return Response.json({ ok: true });
      case "compare": {
        const inspection = await this.controller.createInspectionSnapshot(input.cwd, signal);
        const [result, unclaimedDirtPaths] = await Promise.all([
          this.controller.compare({
            ...common, ...(input.paths ? { paths: input.paths } : {}), ...(input.ref ? { ref: input.ref } : {}), signal,
          }, inspection),
          this.controller.listUnclaimedWorkspaceDirt({
            cwd: input.cwd,
            modifiedSince: requireInspectionModifiedSince(modifiedSince),
            signal,
          }, inspection),
        ]);
        return Response.json({ ...result, unclaimedDirtPaths });
      }
      case "diff": {
        const inspection = await this.controller.createInspectionSnapshot(input.cwd, signal);
        const [result, unclaimedDirtPaths] = await Promise.all([
          this.controller.diff({
            ...common,
            ...(input.page !== undefined ? { page: input.page } : {}),
            ...(input.paths ? { paths: input.paths } : {}),
            ...(input.ref ? { ref: input.ref } : {}),
            signal,
          }, inspection),
          this.controller.listUnclaimedWorkspaceDirt({
            cwd: input.cwd,
            modifiedSince: requireInspectionModifiedSince(modifiedSince),
            signal,
          }, inspection),
        ]);
        return Response.json({ ...result, unclaimedDirtPaths });
      }
      case "proposalCreate": return Response.json(await this.controller.createProposal({
        ...common, amend: input.amend, description: input.description,
        ...(input.amendProposalId ? { amendProposalId: input.amendProposalId } : {}),
        ...(input.freshDescription !== undefined ? { freshDescription: input.freshDescription } : {}),
        ...(input.freshTitle ? { freshTitle: input.freshTitle } : {}),
        ...(input.paths ? { paths: input.paths } : {}),
        title: input.title,
      }));
      case "proposalRescind": return Response.json(await this.controller.rescindProposal({ ...common, proposalId: input.proposalId }));
      case "proposalState": return Response.json(await this.controller.getProposal({
        ...common, includeNewer: input.includeNewer, includeUnclaimed: input.includeUnclaimed, proposalId: input.proposalId,
      }));
      case "proposalCommit": return Response.json(await this.controller.commitProposal({
        ...common, description: input.description, includeNewer: input.includeNewer,
        mode: input.mode, unclaimedSelection: input.unclaimedSelection,
        proposalId: input.proposalId, title: input.title,
      }));
      case "readDiffArtifact": return new Response(await this.controller.readLegacyDiffArtifact({
        artifactId: input.diffArtifactId, threadId: input.threadId,
      }), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
      case "restore":
        return Response.json(await this.controller.restore({
          ...common,
          ...(input.checkpointCommit ? { checkpointCommit: input.checkpointCommit } : {}),
          ...(input.confirmRestore !== undefined ? { confirmRestore: input.confirmRestore } : {}),
          ...(input.paths ? { paths: input.paths } : {}),
        }));
      case "arcEditStart":
      case "arcEditView":
      case "arcEditApply":
      case "arcEditRevert":
      case "arcEditEnd":
        throw new Error("Edit sessions run through their own ingress.");
    }
  }
}
