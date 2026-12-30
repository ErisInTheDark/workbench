/*
 * Exports:
 * - WorkbenchThreadGitFeatureOptions: project and nested-root resolution, thread Git construction, stable transition,
 *   integration claim, arc transfer, thread mirror, submodule claim-check and folder rediscovery ports.
 * - WorkbenchThreadGitArcSend: one exported arc transfer the agent command host asks the user about and relays.
 * - WorkbenchThreadGitMirrorApproval: one mirror start the agent command host asks the user about.
 * - WorkbenchThreadGitFolder: a folder `wb git submodule add --folder` names, and whether this daemon holds it.
 * - WorkbenchThreadGitRequestPorts: per-request cancellation, peer fetch, arc send, mirror approval, the user's Git approval,
 *   sign-in wait reports, and folder resolution and copies supplied by the agent command host.
 * - whileGitSignInMayWait: run a Git network call, reporting a likely credential-window wait once it runs long.
 * - CommitThreadLookup/findCommitThreadId: classify committed proposal ownership across thread arc summaries.
 * - default WorkbenchThreadGitFeature: own validated thread-scoped mutations, committed-proposal owner lookup through
 *   rewrite origins, `wb git history` and `wb git integrate` sessions (an applied one records submodule moves like any
 *   integration), `wb git transfer` sends, receives and
 *   staged-transfer housekeeping, `wb git mirror`, `wb git submodule` adds, removals, pin updates and syncs, and
 *   `wb git worktree` adds, lists and removals; pushes, commits, history edits, mirrors and submodule and worktree
 *   changes happen only as the user approved. A thread's commands also run
 *   in its project's nested repository roots, though the catalogue names those as their own projects.
 */
import type http from "node:http";
import path from "node:path";
import { ThreadReferenceSchema, type DaemonId, type WorkbenchThreadId, type ProjectId } from "workbench-shared/workbench/identity";
import type WorkbenchDatabaseController from "../database/WorkbenchDatabaseController";
import { logProcess } from "workbench-shared/process/process-log";
import type { WorkbenchGitArcLifecycleState } from "workbench-shared/workbench/thread/thread-state";

import WorkbenchThreadGit from "../lib/workbench/git/WorkbenchThreadGit";
import type { WorkbenchThreadGitAmendRequest, WorkbenchThreadGitCommitResult } from "../lib/workbench/git/WorkbenchThreadGit";
import { z } from "workbench-shared/schema";
import {
  COMMIT_HISTORY_SUBJECT, formatGitArcHistoryText, GitArcHistoryStrategySchema, GitCommitHistoryPlanSchema, type GitArcHistoryReport,
} from "workbench-shared/workbench/git/git-arc-history";
import type { GitGatedAction } from "workbench-shared/workbench/thread/thread-grants";
import WorkbenchGitRepository from "../lib/workbench/git/WorkbenchGitRepository";
import WorkbenchNestedRootLanding from "../git/WorkbenchNestedRootLanding";
import WorkbenchGitRefs from "../lib/workbench/git/WorkbenchGitRefs";
import { approvalCommits } from "../lib/workbench/git/git-approval-preview";
import { approveThreadGitAction, type GitApprovalSubject, type ThreadGitApprovalPorts } from "./thread-git-approval";
import GitArcHistoryRewriter from "../lib/workbench/git/GitArcHistoryRewriter";
import GitArcTransfer from "../lib/workbench/git/GitArcTransfer";
import GitCommitHistorySession, { type GitCommitHistoryOperation } from "../lib/workbench/git/GitCommitHistorySession";
import type { GitArcThreadIdentityResolver } from "../lib/workbench/git/git-arc-thread-identity";
import type { GitArcMirrorPeer } from "../lib/workbench/git/arc-state/git-arc-state-schema";
import type WorkbenchGitMirrorController from "../git/WorkbenchGitMirrorController";
import WorkbenchGitIntegrationSession, {
  type WorkbenchGitIntegrationClaim, type WorkbenchGitIntegrationSource,
} from "../lib/workbench/git/WorkbenchGitIntegrationSession";
import WorkbenchGitSubmodules, { type SubmodulePlace } from "../lib/workbench/git/WorkbenchGitSubmodules";
import WorkbenchGitWorktrees from "../lib/workbench/git/WorkbenchGitWorktrees";
import { planBaselineSync, planBaselineUpdate, readPatchRecord } from "../lib/workbench/git/git-patch-baseline";
import { resolveGitDirectory } from "../lib/git";
import type { GitSubmodule } from "../lib/git-config-text";
import { comparablePath, isPathInside } from "../lib/comparable-path";
import type { GitPeerFetchOutcome, GitPeerFetchQuestion } from "workbench-shared/workbench/git/git-peer-contracts";
import { ProjectFolderAddress } from "workbench-shared/workbench/project/project-folder-address";
import type WorkbenchThreadTransitionCoordinator from "../turn/WorkbenchThreadTransitionCoordinator";
import type WorkbenchThreadIdentityController from "./WorkbenchThreadIdentityController";

const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

const THREAD_GIT_ACTIONS = ["add", "amend", "commit", "history", "integrate", "mirror", "push", "submodule", "thread", "transfer", "unstage", "worktree"] as const;
type ThreadGitAction = typeof THREAD_GIT_ACTIONS[number];
const DENIED: Record<GitGatedAction, string> = {
  push: "push", commit: "commit", history: "edit history", clone: "copy this project to another device", submodule: "change submodules",
  worktree: "change worktrees",
};
const NETWORK_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
const INTEGRATE_OPERATIONS = ["start", "view", "resolve", "wait", "apply", "end"] as const;
type IntegrateOperation = typeof INTEGRATE_OPERATIONS[number];
const TRANSFER_OPERATIONS = ["send", "list", "receive", "discard"] as const;
const requiredText = z.string().trim().min(1);
const MirrorRequestSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("start"), to: requiredText, clone: requiredText.nullable().default(null),
    ignored: z.array(requiredText).default([]), shell: z.enum(["peer", "local"]).default("peer"),
  }),
  z.object({ operation: z.literal("ignored"), add: z.array(requiredText).default([]), remove: z.array(requiredText).default([]) }),
  z.object({ operation: z.literal("shell"), shell: z.enum(["peer", "local"]) }),
  z.object({ operation: z.enum(["status", "stop"]) }),
]);

const PushRequestSchema = z.object({ remote: requiredText.optional(), branch: requiredText.optional(), setUpstream: z.boolean().optional() });

const SubmoduleRequestSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("add"), path: requiredText, url: requiredText.nullable().default(null), folder: requiredText.nullable().default(null),
    patch: requiredText.nullable().default(null), floating: z.boolean().default(false), branch: requiredText.nullable().default(null),
  }),
  z.object({ operation: z.literal("remove"), path: requiredText }),
  z.object({ operation: z.literal("update"), path: requiredText, to: requiredText, carryOwn: z.boolean().default(false) }),
  z.object({ operation: z.literal("sync"), paths: z.array(requiredText).default([]) }),
]);

const WorktreeRequestSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("add"), path: requiredText.nullable().default(null), branch: requiredText, create: z.boolean().default(false),
    from: requiredText.nullable().default(null),
  }),
  z.object({ operation: z.literal("list") }),
  z.object({ operation: z.literal("remove"), path: requiredText }),
]);

/** A folder `wb git submodule add --folder` names, and whether it lives on this daemon. */
export interface WorkbenchThreadGitFolder {
  daemonId: DaemonId;
  projectId: ProjectId;
  hostname: string;
  rootPath: string;
  local: boolean;
}

const HistoryRequestSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("start"), plan: GitCommitHistoryPlanSchema.nullable().default(null), from: requiredText.nullable().default(null) }),
  z.object({
    operation: z.literal("resolve"),
    strategies: z.array(z.object({ path: requiredText, strategy: GitArcHistoryStrategySchema }).strict()).default([]),
    forget: z.array(requiredText).default([]),
  }),
  z.object({ operation: z.literal("rewind"), step: z.number().int().positive() }),
  z.object({ operation: z.literal("replan"), plan: GitCommitHistoryPlanSchema }),
  z.object({ operation: z.literal("diff"), commit: requiredText }),
  z.object({ operation: z.enum(["view", "apply", "undo", "end"]) }),
]);

/** One exported arc transfer, ready for the user's approval and the app relay. */
export interface WorkbenchThreadGitArcSend {
  callerThreadId: string;
  cwd: string;
  projectId: ProjectId;
  /** `<host>[:<folder>]` naming a folder of the same project. */
  to: string;
  branch: string;
  transferId: string;
  /** What the approval prompt says is being sent. */
  contents: string;
  /** The approval prompt may wait for an away user. */
  confirmBlockUntilUserAvailability?: true;
}

/** One `wb git mirror start` the agent command host asks the user about. */
export interface WorkbenchThreadGitMirrorApproval {
  callerThreadId: string;
  cwd: string;
  projectId: ProjectId;
  /** `<host>[:<folder>]` naming a folder of the same project, or with `clone`, the host to copy the project to. */
  to: string;
  /** Copy the project into this parent folder on `to` first, named like this folder. */
  clone: { parentPath: string; name: string } | null;
  ignored: readonly string[];
  shell: "peer" | "local";
  confirmBlockUntilUserAvailability?: true;
}

/** Per-request ports the agent command host supplies: caller cancellation and the app-relayed peer fetch and arc send. */
export interface WorkbenchThreadGitRequestPorts {
  signal?: AbortSignal;
  fetchPeer?(question: GitPeerFetchQuestion, signal: AbortSignal): Promise<Extract<GitPeerFetchOutcome, { kind: "fetched" }>>;
  /** Asks the user, then streams the transfer into the named folder; resolves to where it landed. */
  sendArc?(send: WorkbenchThreadGitArcSend, signal: AbortSignal): Promise<{ hostname: string; rootPath: string }>;
  /**
   * Asks the user to let the thread mirror into `to` (first copying the project to `clone` there when given), which writes
   * the folder grant the peer checks; resolves the caller's title and the peer folder.
   */
  approveMirror?(request: WorkbenchThreadGitMirrorApproval, signal: AbortSignal): Promise<{ title: string; peer: GitArcMirrorPeer }>;
  /** Asks the user before a push, commit or history edit; without it those actions refuse. */
  gitApproval?: ThreadGitApprovalPorts;
  /** The caller's Git network call likely waits on a credential window (true), or has ended after that (false). */
  signInWait?: (threadId: string, waiting: boolean) => Promise<void>;
  /** `wb git submodule add --folder`: the folder an address names, resolved for the caller's project. */
  resolveFolder?(address: string, callerProjectId: ProjectId, signal: AbortSignal): Promise<WorkbenchThreadGitFolder>;
  /**
   * Copies another daemon's folder into the empty folder `absolute` inside this daemon's project `projectId` through a
   * connected app; resolves the network origin the copy carries, if any.
   */
  copyFolderInto?(source: { daemonId: DaemonId; projectId: ProjectId }, into: { projectId: ProjectId; absolute: string },
    signal: AbortSignal): Promise<{ origin: string | null }>;
}

/** Git gives no sign of a credential window; a network call still running this long most likely sits on one. */
const SIGN_IN_ATTENTION_MS = 30_000;

/** Runs a Git network call, reporting a likely sign-in wait once it outlasts SIGN_IN_ATTENTION_MS and its end after that. */
export async function whileGitSignInMayWait<Value>(report: ((waiting: boolean) => Promise<void>) | undefined, work: () => Promise<Value>) {
  if (!report) return await work();
  // A failed report only loses the attention hint; it never fails the Git call.
  const send = (waiting: boolean) => report(waiting).catch((error: unknown) => {
    logProcess({ source: "THREAD", subject: "git sign-in wait", status: "failed", error });
  });
  // A holder, since a `let` assigned only in the timer reads as still null after it.
  const attention: { raised: Promise<void> | null } = { raised: null };
  const timer = setTimeout(() => { attention.raised = send(true); }, SIGN_IN_ATTENTION_MS);
  try {
    return await work();
  } finally {
    clearTimeout(timer);
    if (attention.raised) {
      await attention.raised;
      await send(false);
    }
  }
}

export type CommitThreadLookup =
  | { kind: "ambiguous"; threadIds: string[] }
  | { kind: "found"; threadId: string }
  | { kind: "missing" };

interface CommitThreadRecord {
  gitArc?: WorkbenchGitArcLifecycleState | null;
  threadId: string;
}

type ThreadGitPort = Pick<WorkbenchThreadGit, "add" | "amend" | "commit" | "previewAmend" | "previewCommit" | "repoRoot" | "unstage">;

export interface WorkbenchThreadGitFeatureOptions {
  identities: WorkbenchThreadIdentityController;
  createThreadGit?: (options: { cwd: string; targetWorktree?: string; threadId: WorkbenchThreadId }) => Promise<ThreadGitPort>;
  selectionStore?: Pick<WorkbenchDatabaseController, "executeThreadGitSelection" | "findThreadGitCommitOwners" | "readThreadStateProject">;
  /** The thread's newest turn created by `time`, epoch milliseconds. */
  readTurnAt?(threadId: string, time: number): Promise<string | null>;
  resolveProjectFromCwd(cwd: string, ownerThreadId?: string): Promise<{ cwd: string; project?: { id: ProjectId } }>;
  /** Whether `folder` lies in a nested repository root (populated submodule, registered worktree) of project `projectId`. */
  inNestedRoot?(projectId: ProjectId, folder: string): Promise<boolean>;
  transitions: Pick<WorkbenchThreadTransitionCoordinator, "read" | "run" | "runMany">;
  /** `wb git integrate`: live claims per thread, and re-running a blocked check whenever claims change. */
  integrations?: {
    listClaims(repository: WorkbenchGitRepository): Promise<WorkbenchGitIntegrationClaim[]>;
    waitForClaims<Result extends { kind: string }>(
      attempt: () => Promise<Result | { kind: "blocked" }>, signal: AbortSignal,
    ): Promise<Exclude<Result, { kind: "blocked" }>>;
  };
  /** `wb git transfer`: arc owner identities, and republishing a receiver's arc state once its import lands. */
  arcTransfers?: {
    resolveIdentity: GitArcThreadIdentityResolver;
    refreshThreadGitArcState(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<void>;
  };
  /** `wb git mirror`: the daemon's thread mirrors, read at call time. */
  mirrors?: () => WorkbenchGitMirrorController;
  /** `wb git submodule`: which of these paths the caller's claims cover. */
  submodules?: {
    checkClaims(cwd: string, threadId: WorkbenchThreadId, paths: readonly string[]): Promise<{ claimedPaths: readonly string[] }>;
  };
  /** `wb git submodule` and `wb git worktree`: re-cataloguing a folder whose nested repositories changed. */
  rediscover?(rootPath: string): Promise<unknown>;
}

function readAction(value: unknown): ThreadGitAction | null {
  return THREAD_GIT_ACTIONS.find(action => action === value) ?? null;
}

/** `refs/heads/main` as `main`; detached HEAD as `HEAD`. */
function branchName(ref: string | null) {
  return ref ? ref.replace(/^refs\/heads\//u, "") : "HEAD";
}

function readIntegrateOperation(value: unknown): IntegrateOperation {
  const operation = INTEGRATE_OPERATIONS.find(candidate => candidate === value);
  if (!operation) throw new Error("A valid integrate operation is required.");
  return operation;
}

function textResponse(text: string) {
  return new Response(text, { headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
}

function readString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function readOptionalString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readAmendRequest(body: Record<string, unknown>): WorkbenchThreadGitAmendRequest {
  const coAuthors = readPaths(body.coAuthors);
  if (body.clearCoAuthors === true && coAuthors.length) throw new Error("Co-authors cannot be both replaced and cleared.");
  return {
    author: readOptionalString(body.author),
    authorDate: readOptionalString(body.authorDate),
    coAuthors: body.clearCoAuthors === true ? null : coAuthors.length ? coAuthors : undefined,
    commits: readPaths(body.commits),
    committer: readOptionalString(body.committer),
    committerDate: readOptionalString(body.committerDate),
    includeSelection: body.includeSelection === true,
    message: readOptionalString(body.message),
    ranges: readPaths(body.ranges),
  };
}

function rewriteResponse(result: WorkbenchThreadGitCommitResult, amended: ReadonlyArray<{ commit: string; original: string }>) {
  return new Response([
    ...(result.amendedCommit ? [
      ...amended.map(({ commit, original }) => `Amended ${original} as ${commit}`),
      `Rewritten HEAD ${result.commit} (${result.rewrittenCommitCount} commits)`,
    ] : [`Committed ${result.commit}`]),
    ...(result.committedPaths.length || !result.amendedCommit ? [
      `Committed files (${result.committedPaths.length}):`,
      ...result.committedPaths.map((filePath) => `  ${filePath}`),
    ] : []),
    ...(result.warnings?.map((warning) => `Warning: ${warning}`) ?? []),
    "",
  ].join("\n"), {
    headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
  });
}

function readPaths(value: unknown) {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * `commitShas` are the commit and every commit rewrites made it from; `durableOwners` are threads whose permanent history
 * holds any of them; records add live proposal evidence.
 */
export function findCommitThreadId(
  records: readonly CommitThreadRecord[],
  commitShas: readonly string[],
  durableOwners: readonly string[] = [],
): CommitThreadLookup {
  const owners = new Set<string>(durableOwners);
  const shas = new Set(commitShas);
  for (const record of records) {
    if (record.gitArc?.proposals.some(proposal => shas.has(proposal.summary?.committedSha ?? ""))) owners.add(record.threadId);
  }
  const threadIds = [...owners].sort((left, right) => left.localeCompare(right));
  if (!threadIds.length) return { kind: "missing" };
  return threadIds.length === 1 ? { kind: "found", threadId: threadIds[0]! } : { kind: "ambiguous", threadIds };
}

function selectionResponse(verb: string, changedPaths: string[], selectedPaths: string[]) {
  const lines = [
    `${verb} ${changedPaths.length} ${changedPaths.length === 1 ? "file" : "files"}.`,
    `Thread selection (${selectedPaths.length}):`,
    ...selectedPaths.map((filePath) => `  ${filePath}`),
  ];
  return new Response(`${lines.join("\n")}\n`, {
    headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
  });
}

async function readBody(request: http.IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > MAX_REQUEST_BODY_BYTES) throw new Error("Workbench thread Git request is too large.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function sendResponse(response: http.ServerResponse, upstream: Response) {
  response.statusCode = upstream.status;
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", upstream.headers.get("content-type") ?? "application/json; charset=utf-8");
  response.end(Buffer.from(await upstream.arrayBuffer()));
}

export default class WorkbenchThreadGitFeature {
  private readonly createThreadGit: NonNullable<WorkbenchThreadGitFeatureOptions["createThreadGit"]>;

  constructor(private readonly options: WorkbenchThreadGitFeatureOptions) {
    this.createThreadGit = options.createThreadGit ?? (async (input) => {
      if (!options.selectionStore) throw new Error("Thread Git database storage is unavailable.");
      return await WorkbenchThreadGit.create({ ...input, selectionStore: options.selectionStore });
    });
  }

  /** The daemon's thread mirrors, for routing shells and answering peers' mirror calls; null where unavailable. */
  get mirrors() {
    return this.options.mirrors?.() ?? null;
  }

  async handleHttpRequest(request: http.IncomingMessage, response: http.ServerResponse) {
    try {
      await sendResponse(response, await this.executeRequest(JSON.parse(await readBody(request)) as object));
    } catch (error) {
      await sendResponse(response, Response.json({
        error: error instanceof Error ? error.message : "Invalid thread Git request.",
      }, { status: 400 }));
    }
  }

  async executeRequest(input: object, ports: WorkbenchThreadGitRequestPorts = {}) {
    try {
      const body = input as Record<string, unknown>;
      const action = readAction(body.action);
      const cwd = readString(body.cwd);
      const targetWorktree = readString(body.targetWorktree) || undefined;
      if (!action) throw new Error("A valid thread Git action is required.");
      const resolved = await this.options.resolveProjectFromCwd(cwd, readString(body.threadId) || undefined);
      if (action === "history") return await this.history(body, resolved, ports);
      if (action === "integrate") return await this.integrate(body, resolved, ports);
      if (action === "transfer") return await this.transfer(body, resolved, ports);
      if (action === "mirror") return await this.mirror(body, resolved, ports);
      if (action === "submodule") return await this.submodule(body, resolved, ports);
      if (action === "worktree") return await this.worktree(body, resolved, ports);
      if (action === "thread") {
        const commitish = readString(body.commit);
        if (!commitish) throw new Error("A Git commit is required.");
        if (!resolved.project) throw new Error("The current directory has no Workbench project.");
        if (!this.options.selectionStore) throw new Error("Thread Git database storage is unavailable.");
        const projectId = resolved.project.id;
        const selectionStore = this.options.selectionStore;
        const repository = await WorkbenchGitRepository.open(resolved.cwd);
        return await this.options.transitions.read(repository.root, async () => {
          const commit = await repository.resolveRevision(commitish);
          const resolvedCommit = commit ? await repository.readCommitAt(commit) : null;
          if (!resolvedCommit) throw new Error(`Git commit is unavailable: ${commitish}`);
          const shas = await new GitArcHistoryRewriter(repository).originClosure(resolvedCommit.commit);
          const [document, durableOwners] = await Promise.all([
            selectionStore.readThreadStateProject(projectId),
            selectionStore.findThreadGitCommitOwners(projectId, shas),
          ]);
          const match = findCommitThreadId(document.records.map(record => ({
            gitArc: record.gitArc,
            threadId: record.threadId,
          })), shas, durableOwners);
          if (match.kind === "missing") throw new Error(`No Workbench thread owns commit ${resolvedCommit.commit}.`);
          if (match.kind === "ambiguous") {
            throw new Error(`Commit ${resolvedCommit.commit} belongs to multiple Workbench threads: ${match.threadIds.join(", ")}`);
          }
          // Commits land dated at their proposal time, so this finds the turn that proposed them.
          const authoredAt = Number.parseInt(resolvedCommit.identity.authorDate, 10) * 1000;
          const turn = Number.isFinite(authoredAt) ? await this.options.readTurnAt?.(match.threadId, authoredAt) : null;
          const reading = turn ? `Proposing turn: ${turn}\nRead: \`wb thread recall --thread ${match.threadId} --turn ${turn}\`\n` : "";
          return new Response(`${match.threadId}\n${reading}`, {
            headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
          });
        });
      }
      const identity = await this.resolveCaller(body, resolved);
      const threadGit = await this.createThreadGit({
        cwd: resolved.cwd, targetWorktree, threadId: identity.threadId,
      });
      const read = <Value>(work: () => Promise<Value>) => this.options.transitions.read(threadGit.repoRoot, work);
      const run = <Value>(work: () => Promise<Value>) => this.options.transitions.run(threadGit.repoRoot, work);
      const ask = (subject: Omit<GitApprovalSubject, "kind">) => this.approve(ports, body, { threadId: identity.threadId, cwd: resolved.cwd }, subject);
      if (action === "push") {
        const repository = new WorkbenchGitRepository(threadGit.repoRoot);
        const refs = new WorkbenchGitRefs(repository);
        const target = PushRequestSchema.parse(body);
        const outgoing = await read(() => refs.outgoing(target));
        const route = `${outgoing.branch} -> ${outgoing.name}`;
        const creates = outgoing.tip === null;
        if (!outgoing.ahead && !creates && !outgoing.track) return textResponse(`Nothing to push: ${route} is up to date.\n`);
        const push = { ...creates ? { createsBranch: true as const } : {}, ...outgoing.track ? { setsUpstream: true as const } : {} };
        const denied = await ask({
          action: "push", summary: route, commits: await approvalCommits(repository, outgoing.commits), replaced: [],
          ...outgoing.ahead > outgoing.commits.length ? { commitTotal: outgoing.ahead } : {},
          ...creates || outgoing.track ? { push } : {},
        });
        if (denied) return denied;
        // Pushing writes only the remote, its tracking ref and upstream config, so like the app's own push it takes no worktree transition.
        const pushed = await whileGitSignInMayWait(this.signInReport(ports, identity.threadId), () => refs.push(ports.signal, outgoing));
        const commits = `${pushed.pushed} ${pushed.pushed === 1 ? "commit" : "commits"}`;
        return textResponse(`Pushed ${commits} from ${pushed.branch} to ${creates ? "new branch " : ""}${pushed.upstream}${outgoing.track ? ", now its upstream" : ""}.\n`);
      }
      const amendTarget = action === "commit" ? readString(body.amendTarget) || undefined : undefined;
      if (action === "amend" || amendTarget) {
        const request = amendTarget ? WorkbenchThreadGit.amendRequest(readString(body.message), amendTarget) : readAmendRequest(body);
        const preview = await read(() => threadGit.previewAmend(request));
        const denied = await ask({
          action: "history", summary: `Amend ${branchName(preview.branch)}`, commits: preview.commits, replaced: preview.replaced,
        });
        if (denied) return denied;
        const result = await run(() => threadGit.amend(request, preview.newHead));
        return rewriteResponse(result, amendTarget
          ? result.amendedCommit ? [{ commit: result.amendedCommit, original: amendTarget }] : []
          : result.amendedCommits ?? []);
      }
      if (action === "commit") {
        const message = readString(body.message);
        const preview = await read(() => threadGit.previewCommit(message));
        const denied = await ask({ action: "commit", summary: `Commit to ${branchName(preview.branch)}`, commits: [preview.commit], replaced: [] });
        if (denied) return denied;
        const result = await run(() => threadGit.commit(message, undefined, { head: preview.head, tree: preview.tree }));
        return rewriteResponse(result, []);
      }
      return await run(async () => {
        const paths = readPaths(body.paths);
        const result = action === "add" ? await threadGit.add(paths) : await threadGit.unstage(paths);
        return selectionResponse(action === "add" ? "Selected" : "Unselected", result.changedPaths, result.selectedPaths);
      });
    } catch (error) {
      return Response.json({
        error: error instanceof Error ? error.message : "Unable to run thread Git operation.",
      }, {
        headers: { "Cache-Control": "no-store" },
        status: 400,
      });
    }
  }

  /**
   * The calling thread, acting in `resolved.cwd`. A nested repository root of its own project counts as that project,
   * though the catalogue names the root's own; any other folder must belong to the thread's project.
   */
  private async resolveCaller(body: Record<string, unknown>, resolved: { cwd: string; project?: { id: ProjectId } }) {
    const threadId = readString(body.threadId);
    if (!threadId) throw new Error("A managed Workbench thread id is required.");
    const reference = ThreadReferenceSchema.parse(threadId);
    const own = await this.options.identities.resolve({ threadId: reference });
    if (own && resolved.project && own.projectId !== resolved.project.id
      && await this.options.inNestedRoot?.(own.projectId, resolved.cwd)) return own;
    const identity = await this.options.identities.resolve({ threadId: reference, projectId: resolved.project?.id });
    if (!identity) throw new Error("The managed thread has no Git storage identity.");
    return identity;
  }

  /**
   * Asks the user about one gated Git action, which the caller previewed under the worktree transition's read side and
   * publishes under its exclusive side; asking holds neither, so a slow answer never stalls sibling threads. Returns the
   * denial to answer with, or null once allowed.
   */
  private async approve(ports: WorkbenchThreadGitRequestPorts, body: Record<string, unknown>, caller: { threadId: string; cwd: string },
    subject: Omit<GitApprovalSubject, "kind">) {
    if (!ports.gitApproval) throw new Error("This Git action asks the user first, which only agent commands can do.");
    const allowed = await approveThreadGitAction(ports.gitApproval, caller, { kind: "git", ...subject }, {
      signal: ports.signal ?? new AbortController().signal,
      ...body.confirmBlockUntilUserAvailability === true ? { confirmBlockUntilUserAvailability: true } : {},
    });
    return allowed ? null : textResponse(`The user did not let this thread ${DENIED[subject.action]}.\n`);
  }

  private signInReport(ports: WorkbenchThreadGitRequestPorts, threadId: string) {
    const { signInWait } = ports;
    return signInWait ? (waiting: boolean) => signInWait(threadId, waiting) : undefined;
  }

  /** `wb git history`: builds under the worktree transition's read side; apply and undo ask the user, then hold it exclusively. */
  private async history(body: Record<string, unknown>, resolved: { cwd: string; project?: { id: ProjectId } }, ports: WorkbenchThreadGitRequestPorts) {
    const parsed = HistoryRequestSchema.parse(body);
    const identity = await this.resolveCaller(body, resolved);
    const repository = await WorkbenchGitRepository.open(resolved.cwd);
    const session = new GitCommitHistorySession(repository, identity.threadId);
    const format = (result: string | GitArcHistoryReport) => textResponse(typeof result === "string" ? result : formatGitArcHistoryText(result, COMMIT_HISTORY_SUBJECT));
    const read = <Value>(work: () => Promise<Value>) => this.options.transitions.read(repository.root, work);
    const ask = async (preview: { headRef: string; replaced: readonly string[]; commits: readonly string[] }, summary: string) => await this.approve(
      ports, body, { threadId: identity.threadId, cwd: resolved.cwd }, {
        action: "history", summary: `${summary} ${branchName(preview.headRef)}`,
        commits: await approvalCommits(repository, preview.commits), replaced: await approvalCommits(repository, preview.replaced),
      });
    const request: GitCommitHistoryOperation = parsed;
    if (request.operation === "apply") {
      const preview = await read(() => session.applyPreview());
      const denied = await ask(preview, "Rewrite");
      if (denied) return denied;
      return format(await this.options.transitions.run(repository.root, () => session.run({ operation: "apply", approvedHead: preview.newHead })));
    }
    if (request.operation === "undo") {
      const preview = await read(() => session.undoPreview());
      const denied = preview ? await ask(preview, "Undo the last rewrite of") : null;
      if (denied) return denied;
      return format(await this.options.transitions.run(repository.root, () => session.run({ operation: "undo", approvedHead: preview?.oldHead })));
    }
    return format(await read(() => session.run(request)));
  }

  /** `wb git integrate`: builds read-only under the worktree transition; only apply holds it exclusively. */
  private async integrate(body: Record<string, unknown>, resolved: { cwd: string; project?: { id: ProjectId } },
    ports: WorkbenchThreadGitRequestPorts) {
    const integrations = this.options.integrations;
    if (!integrations) throw new Error("Integration sessions are unavailable.");
    const operation = readIntegrateOperation(body.operation);
    const identity = await this.resolveCaller(body, resolved);
    const repository = await WorkbenchGitRepository.open(resolved.cwd);
    const session = new WorkbenchGitIntegrationSession({
      repository, threadId: identity.threadId, listClaims: () => integrations.listClaims(repository),
    });
    const signal = ports.signal ?? new AbortController().signal;
    const read = <Value>(work: () => Promise<Value>) => this.options.transitions.read(repository.root, work);
    switch (operation) {
      case "start": {
        const from = readString(body.from);
        if (!from) throw new Error("--from upstream|<host>[:<folder>] is required.");
        const mode = body.merge === true ? "merge" as const : "replay" as const;
        const carryOwn = body.carryOwn === true;
        if (from === "upstream") {
          const upstream = (await repository.run(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).catch(() => "")).trim();
          if (!upstream) {
            throw new Error(await repository.symbolicHead() ? "The checked-out branch has no upstream."
              : "HEAD is detached, so it has no upstream; move a submodule with `wb git submodule update` run in its containing checkout.");
          }
          // Fetching writes only remote-tracking refs, so it runs outside the worktree transition like the updater's.
          await whileGitSignInMayWait(this.signInReport(ports, identity.threadId),
            () => repository.run(["fetch", "--quiet"], { ...process.env, GIT_TERMINAL_PROMPT: "0" }, signal));
          const incoming = (await repository.run(["rev-parse", "@{u}"])).trim();
          return textResponse(await read(() => session.start({ incoming, source: { kind: "upstream", ref: upstream }, mode, carryOwn })));
        }
        if (!ports.fetchPeer) throw new Error("Peer fetches are unavailable here.");
        if (!resolved.project) throw new Error("The current directory has no Workbench project.");
        const branchRef = await repository.symbolicHead() ?? "";
        if (!branchRef.startsWith("refs/heads/")) throw new Error("Detached HEAD cannot integrate incoming commits.");
        const fetched = await ports.fetchPeer({
          projectId: resolved.project.id, branch: branchRef.slice("refs/heads/".length), ...ProjectFolderAddress.parseHost(from),
        }, signal);
        return textResponse(await read(() => session.start({
          incoming: fetched.tip, source: { kind: "peer", hostname: fetched.hostname, rootPath: fetched.rootPath }, mode, carryOwn,
        })));
      }
      case "view": return textResponse(await read(() => session.view()));
      case "resolve": return textResponse(await read(() => session.resolve()));
      case "wait": {
        const result = await integrations.waitForClaims(() => read(() => session.waitAttempt()), signal);
        return textResponse(result.text);
      }
      case "apply": {
        // Replaying local commits rewrites them, so it asks like history edits; a fast-forward or merge rewrites nothing.
        const preview = await read(() => session.replayPreview());
        const source = await read(() => session.source());
        if (preview) {
          const denied = await this.approve(ports, body, { threadId: identity.threadId, cwd: resolved.cwd }, {
            action: "history", summary: `Replay ${preview.branch} onto ${preview.source}`,
            commits: await approvalCommits(repository, preview.commits), replaced: await approvalCommits(repository, preview.replaced),
          });
          if (denied) return denied;
        }
        const applied = await this.options.transitions.run(repository.root, async () => {
          WorkbenchGitRepository.forgetRefFacts(repository.root);
          const fromSha = await repository.currentHead();
          const text = await session.apply(preview?.newHead);
          WorkbenchGitRepository.forgetRefFacts(repository.root);
          return { fromSha, text, toSha: await repository.currentHead() };
        });
        if (applied.fromSha === applied.toSha) return textResponse(applied.text);
        const warnings = await this.recordApplied(repository.root, source, applied, Boolean(preview));
        return textResponse(`${applied.text}${warnings.map(warning => `Warning: ${warning}\n`).join("")}`);
      }
      case "end": return textResponse(await session.end());
    }
  }

  /**
   * Records an applied integration: a patch baseline's as its submodule's pin and patch landings, any other like every
   * integration (a submodule's bumps its pin; one changing a patch record moves that submodule onto it). Resolves warnings.
   */
  private async recordApplied(root: string, source: WorkbenchGitIntegrationSource, applied: { fromSha: string; toSha: string }, replayed: boolean) {
    const landing = new WorkbenchNestedRootLanding(this.options.transitions);
    if (source.kind === "baseline") {
      const { failure } = await landing.recordPatchPin(root);
      return failure ? [failure] : [];
    }
    const recorded = await landing.recordIntegration(root, {
      kind: "applied", mode: replayed ? "replay" : "fastForward", fromSha: applied.fromSha, toSha: applied.toSha, warnings: [],
    });
    return recorded.kind === "applied" ? recorded.warnings : [];
  }

  /**
   * `wb git submodule`: add, remove and populating sync write only claimed paths and ask the user first; update moves a
   * pin and sync a patch baseline through this thread's integration session in the submodule.
   */
  private async submodule(body: Record<string, unknown>, resolved: { cwd: string; project?: { id: ProjectId } },
    ports: WorkbenchThreadGitRequestPorts) {
    const options = this.options.submodules;
    const integrations = this.options.integrations;
    const rediscover = this.options.rediscover;
    if (!options || !integrations || !rediscover) throw new Error("Submodule changes are unavailable here.");
    const parsed = SubmoduleRequestSchema.safeParse(body);
    if (!parsed.success) throw new Error(`Invalid submodule request: ${parsed.error.issues[0]?.message ?? "unknown"}.`);
    const request = parsed.data;
    const identity = await this.resolveCaller(body, resolved);
    const submodules = await WorkbenchGitSubmodules.open(resolved.cwd);
    const checkout = submodules.checkout.root;
    const signal = ports.signal ?? new AbortController().signal;
    const signIn = this.signInReport(ports, identity.threadId);
    const ask = async (summary: string) => await this.approve(ports, body, { threadId: identity.threadId, cwd: resolved.cwd }, {
      action: "submodule", summary, commits: [], replaced: [],
    });
    const requireClaims = async (absolutes: readonly string[]) => {
      const { claimedPaths } = await options.checkClaims(resolved.cwd, identity.threadId, absolutes);
      const held = new Set(claimedPaths.map(claimed => comparablePath(claimed)));
      const missing = absolutes.filter(absolute => !held.has(comparablePath(absolute))).map(absolute => path.relative(resolved.cwd, absolute) || ".");
      if (missing.length) throw new Error(`Claim ${missing.join(" and ")} first: this changes them.`);
    };
    const session = (nested: WorkbenchGitRepository) => new WorkbenchGitIntegrationSession({
      repository: nested, threadId: identity.threadId, listClaims: () => integrations.listClaims(nested),
    });
    switch (request.operation) {
      case "add": {
        if (Boolean(request.url) === Boolean(request.folder)) throw new Error("Name exactly one source: a url, or --folder <host>[:<folder>].");
        const place = await submodules.placeNew(resolved.cwd, request.path);
        const patch = request.patch ? await submodules.patchPath(resolved.cwd, request.patch, place.path) : null;
        if (patch && request.floating) throw new Error("Patch-mode submodules always record their pin; drop --floating.");
        await requireClaims([submodules.gitmodules, place.absolute]);
        let folder: WorkbenchThreadGitFolder | null = null;
        if (request.folder) {
          if (!resolved.project || !ports.resolveFolder) throw new Error("Folder sources are unavailable here.");
          folder = await ports.resolveFolder(request.folder, resolved.project.id, signal);
          if (!folder.local && request.branch) throw new Error("--branch needs a url or a folder on this device; switch branches once it lands.");
        }
        const from = request.url ?? `${folder!.hostname}:${folder!.rootPath}`;
        const denied = await ask(`add ${place.path} from ${from}${patch ? `, landing as ${patch}` : request.floating ? ", floating" : ""}`);
        if (denied) return denied;
        let url = request.url;
        if (request.url) {
          await whileGitSignInMayWait(signIn, () => submodules.cloneUrl(place, request.url!, request.branch, signal));
        } else if (folder!.local) {
          const copied = await submodules.copyLocal(place, folder!.rootPath, request.branch, signal);
          url = copied.url;
          if (copied.identified) await rediscover(copied.identified);
        } else {
          if (!ports.copyFolderInto) throw new Error("Copying folders from other devices is unavailable here.");
          url = (await ports.copyFolderInto({ daemonId: folder!.daemonId, projectId: folder!.projectId },
            { projectId: resolved.project!.id, absolute: place.absolute }, signal)).origin;
        }
        await this.options.transitions.run(checkout, () => submodules.register(place, { url, floating: request.floating, patch }));
        await rediscover(checkout);
        await this.joinMirrors(checkout);
        const nested = new WorkbenchGitRepository(place.absolute);
        const head = await nested.currentHead();
        const detached = !patch && !await nested.symbolicHead();
        return textResponse([
          `Added ${place.path} at ${head.slice(0, 12)} from ${from}${url ? "" : " (no network origin, so .gitmodules names no url)"}.`,
          `Propose .gitmodules and ${place.path} (its pin) to land it.`,
          ...patch ? [`Once that lands, run \`wb git submodule sync ${place.path}\` to start its patch baseline; its changes then land as ${patch}.`] : [],
          ...detached ? [`${place.path} is not on a branch; switch it to one before accepting proposals there.`] : [],
          "",
        ].join("\n"));
      }
      case "remove": {
        const { place, submodule } = await submodules.find(resolved.cwd, request.path);
        await requireClaims([submodules.gitmodules, place.absolute]);
        const lost = await submodules.removalLoss(place, submodule);
        if (lost) throw new Error(`Nothing removed: ${lost}.`);
        const denied = await ask(`remove ${place.path} with its checkout`);
        if (denied) return denied;
        await this.options.transitions.runMany([checkout, place.absolute], async () => {
          const changed = await submodules.removalLoss(place, submodule);
          if (changed) throw new Error(`Nothing removed: ${changed}.`);
          await submodules.remove(place, submodule);
        });
        await rediscover(checkout);
        await this.joinMirrors(checkout);
        return textResponse([
          `Removed ${place.path}: its checkout, Git data and .gitmodules section. Propose .gitmodules and ${place.path} to land it.`,
          ...submodule.patch ? [`${submodule.patch} is an ordinary file now; delete it too if nothing needs it.`] : [],
          "",
        ].join("\n"));
      }
      case "update": {
        const { place, submodule } = await submodules.find(resolved.cwd, request.path);
        const nested = await populatedRepository(place.absolute, submodule.name);
        if ((await nested.remotes()).includes("origin")) {
          await whileGitSignInMayWait(signIn, () => nested.run(["fetch", "--quiet", "--tags", "origin"], NETWORK_ENV, signal));
        }
        const pin = await resolveRevision(nested, request.to);
        const start = async () => {
          if (!submodule.patch) {
            return await session(nested).start({ incoming: pin, source: { kind: "revision", ref: request.to }, mode: "replay", carryOwn: request.carryOwn });
          }
          const plan = await planBaselineUpdate(nested, await nested.currentHead(), pin);
          return await session(nested).start({
            incoming: plan.incoming, source: { kind: "baseline", name: submodule.name, pin }, mode: "replay", carryOwn: request.carryOwn, replay: plan.replay,
          });
        };
        const text = await this.options.transitions.read(nested.root, start);
        return textResponse(`${text}Continue with \`wb git integrate view\`, \`resolve\` and \`apply\` run in ${place.path}.\n`);
      }
      case "sync": return textResponse(await this.syncSubmodules(submodules, await submodules.select(resolved.cwd, request.paths), {
        ask, session, signal, signIn,
      }));
    }
  }

  /**
   * `wb git worktree`: adds and removes ask the user first and change the repository under its worktree transition, then
   * re-catalogue the folder so it joins or leaves the folder list and its containing project's arc roots.
   */
  private async worktree(body: Record<string, unknown>, resolved: { cwd: string; project?: { id: ProjectId } },
    ports: WorkbenchThreadGitRequestPorts) {
    const rediscover = this.options.rediscover;
    if (!rediscover) throw new Error("Worktree changes are unavailable here.");
    const parsed = WorktreeRequestSchema.safeParse(body);
    if (!parsed.success) throw new Error(`Invalid worktree request: ${parsed.error.issues[0]?.message ?? "unknown"}.`);
    const request = parsed.data;
    const identity = await this.resolveCaller(body, resolved);
    const worktrees = await WorkbenchGitWorktrees.open(resolved.cwd);
    const root = worktrees.repository.root;
    const ask = async (summary: string) => await this.approve(ports, body, { threadId: identity.threadId, cwd: resolved.cwd }, {
      action: "worktree", summary, commits: [], replaced: [],
    });
    switch (request.operation) {
      case "list": {
        const entries = await this.options.transitions.read(root, async () => await worktrees.list());
        return textResponse(entries.map(entry => [
          entry.path, entry.branch ?? `detached at ${entry.head?.slice(0, 12) ?? "unknown"}`,
          ...entry.dirty ? ["dirty"] : [], ...entry.locked ? ["locked"] : [], ...entry.prunable ? ["prunable"] : [],
        ].join("  ")).join("\n") + "\n");
      }
      case "add": {
        const target = request.path ? path.resolve(resolved.cwd, request.path) : await worktrees.defaultPath(request.branch);
        const opened = request.create ? `new branch ${request.branch}${request.from ? ` from ${request.from}` : ""}` : request.branch;
        const denied = await ask(`open ${opened} in a new worktree at ${target}`);
        if (denied) return denied;
        const head = await this.options.transitions.run(root, async () => await worktrees.add({
          target, branch: request.branch, create: request.create, from: request.from,
        }));
        await rediscover(target);
        return textResponse(`Opened ${request.branch} at ${target} (${head.slice(0, 12)}).\n`);
      }
      case "remove": {
        const target = path.resolve(resolved.cwd, request.path);
        if (isPathInside(resolved.cwd, target)) throw new Error(`Nothing removed: this command runs inside ${target}.`);
        const entry = await worktrees.linked(target);
        const lost = await worktrees.removalLoss(entry);
        if (lost) throw new Error(`Nothing removed: ${lost}.`);
        const denied = await ask(`remove the worktree at ${entry.path} with its ignored files${entry.branch ? `, keeping branch ${entry.branch}` : ""}`);
        if (denied) return denied;
        await this.options.transitions.runMany([root, entry.path], async () => {
          const current = await worktrees.linked(target);
          const changed = await worktrees.removalLoss(current);
          if (changed) throw new Error(`Nothing removed: ${changed}.`);
          await worktrees.remove(current);
        });
        await rediscover(entry.path);
        return textResponse(`Removed the worktree at ${entry.path}${entry.branch ? `; branch ${entry.branch} stays` : ""}.\n`);
      }
    }
  }

  /**
   * Populates unpopulated submodules at their recorded pins (asking once first), then moves each patch-mode one onto the
   * baseline its containing checkout records: at once when nothing replays, else through an integration left to apply.
   */
  private async syncSubmodules(submodules: WorkbenchGitSubmodules, selected: ReadonlyArray<{ place: SubmodulePlace; submodule: GitSubmodule }>, tools: {
    ask(summary: string): Promise<Response | null>;
    session(nested: WorkbenchGitRepository): WorkbenchGitIntegrationSession;
    signal: AbortSignal;
    signIn: ((waiting: boolean) => Promise<void>) | undefined;
  }) {
    const checkout = submodules.checkout;
    const lines: string[] = [];
    const empty: Array<{ place: SubmodulePlace; submodule: GitSubmodule; pin: string }> = [];
    for (const entry of selected) {
      if (await resolveGitDirectory(entry.place.absolute)) continue;
      const pin = await submodules.recordedPin(entry.submodule);
      if (pin) empty.push({ ...entry, pin });
      else lines.push(`${entry.submodule.name}: HEAD records no pin yet; land its .gitmodules section and pin first.`);
    }
    if (empty.length) {
      const denied = await tools.ask(`populate ${empty.map(({ place }) => place.path).join(", ")} from their urls`);
      if (denied) return await denied.text();
      for (const { place, submodule, pin } of empty) {
        await whileGitSignInMayWait(tools.signIn, () => submodules.populate(place, submodule, pin, tools.signal));
        lines.push(`${submodule.name}: populated at ${pin.slice(0, 12)}.`);
      }
      await this.options.rediscover?.(checkout.root);
      await this.joinMirrors(checkout.root);
    }
    const head = await checkout.headOrNull();
    for (const { place, submodule } of selected) {
      if (!submodule.patch || !await resolveGitDirectory(place.absolute)) continue;
      const record = head ? await readPatchRecord(checkout, head, { path: submodule.path, patch: submodule.patch }) : null;
      if (!record) {
        lines.push(`${submodule.name}: HEAD records no pin yet; land its .gitmodules section and pin first.`);
        continue;
      }
      const nested = new WorkbenchGitRepository(place.absolute);
      await this.options.transitions.run(nested.root, () => WorkbenchGitSubmodules.onBaselineBranch(nested));
      const plan = await planBaselineSync(nested, await nested.currentHead(), record);
      if (!plan) {
        lines.push(`${submodule.name}: already builds on its patch.`);
        continue;
      }
      const session = tools.session(nested);
      const started = await this.options.transitions.read(nested.root, () => session.start({
        incoming: plan.incoming, source: { kind: "baseline", name: submodule.name, pin: record.pin }, mode: "replay", carryOwn: false, replay: plan.replay,
      }));
      if (plan.replay.local.length) {
        lines.push(`${submodule.name}: ${started.trim()}`, `  Replay with \`wb git integrate apply\` run in ${place.path}.`);
        continue;
      }
      try {
        const fromSha = await nested.currentHead();
        const applied = await this.options.transitions.run(nested.root, () => session.apply());
        const warnings = await this.recordApplied(nested.root, { kind: "baseline", name: submodule.name, pin: record.pin }, { fromSha, toSha: await nested.currentHead() }, false);
        lines.push(`${submodule.name}: ${applied.trim()}`, ...warnings.map(warning => `  Warning: ${warning}`));
      } catch (error) {
        lines.push(`${submodule.name}: ${error instanceof Error ? error.message : String(error)}`, `  Finish with \`wb git integrate view\` and \`apply\` run in ${place.path}.`);
      }
    }
    return `${lines.length ? lines.join("\n") : "Nothing to sync."}\n`;
  }

  /** `wb git transfer`: export reads under the worktree transition; only receive and discard hold it exclusively. */
  private async transfer(body: Record<string, unknown>, resolved: { cwd: string; project?: { id: ProjectId } },
    ports: WorkbenchThreadGitRequestPorts) {
    const arcTransfers = this.options.arcTransfers;
    if (!arcTransfers) throw new Error("Arc transfers are unavailable.");
    const operation = TRANSFER_OPERATIONS.find(candidate => candidate === body.operation);
    if (!operation) throw new Error("A valid transfer operation is required.");
    if (!resolved.project) throw new Error("The current directory has no Workbench project.");
    const project = resolved.project;
    const repository = await WorkbenchGitRepository.open(resolved.cwd);
    const transfers = new GitArcTransfer(repository, arcTransfers.resolveIdentity);
    const transferId = readString(body.transferId);
    const identity = async () => {
      const threadId = readString(body.threadId);
      if (!threadId) throw new Error("A managed Workbench thread id is required.");
      const found = await this.options.identities.resolve({ threadId: ThreadReferenceSchema.parse(threadId), projectId: project.id });
      if (!found) throw new Error("The managed thread has no Git storage identity.");
      return found;
    };
    switch (operation) {
      case "list": {
        const staged = await this.options.transitions.read(repository.root, () => transfers.list());
        return textResponse(staged.length ? `${staged.map(({ transferId: id, manifest }) => [
          `${id}: ${transferContents(manifest.layers.length, manifest.layers.reduce((sum, { proposals }) => sum + proposals.length, 0),
            manifest.pending.length, manifest.dirty?.paths.length ?? 0)}`,
          `  intent: ${manifest.sender.intentName || "(none)"}; from thread ${manifest.sender.threadId}; base ${manifest.base.slice(0, 12)} on ${manifest.branch}`,
        ].join("\n")).join("\n")}\n` : "No arc transfers are staged in this folder.\n");
      }
      case "discard": {
        if (!transferId) throw new Error("A transfer id is required.");
        await this.options.transitions.run(repository.root, () => transfers.discard(transferId));
        return textResponse(`Discarded arc transfer ${transferId}.\n`);
      }
      case "receive": {
        if (!transferId) throw new Error("A transfer id is required.");
        const { threadId } = await identity();
        const receipt = await this.options.transitions.run(repository.root, () => transfers.import(threadId, transferId));
        await arcTransfers.refreshThreadGitArcState(project.id, threadId);
        return textResponse([
          `Received arc transfer ${transferId}: ${receipt.layers} stack layers, ${receipt.proposalIds.length} proposals, ${receipt.active.length} active and ${receipt.guards.length} sealed paths.`,
          "Proposal ids (sent -> here):",
          ...receipt.proposals.map(({ from, to, title }) => `  ${from} -> ${to} ${title}`),
          "",
        ].join("\n"));
      }
      case "send": {
        const to = readString(body.to);
        if (!to) throw new Error("--to <host>[:<folder>] is required.");
        if (!ports.sendArc) throw new Error("Sending arc work is unavailable here.");
        const { threadId } = await identity();
        const exported = await this.options.transitions.read(repository.root, () => transfers.export(threadId));
        const signal = ports.signal ?? new AbortController().signal;
        try {
          const contents = transferContents(exported.counts.layers, exported.counts.sealedProposals,
            exported.counts.pendingProposals, exported.counts.dirtyFiles);
          const landed = await ports.sendArc({
            callerThreadId: threadId, cwd: resolved.cwd, projectId: project.id, to, branch: exported.manifest.branch,
            transferId: exported.transferId, contents,
            ...body.confirmBlockUntilUserAvailability === true ? { confirmBlockUntilUserAvailability: true } : {},
          }, signal);
          return textResponse([
            `Sent arc transfer ${exported.transferId} to ${landed.hostname}:${landed.rootPath}: ${contents}.`,
            "This thread's own arc is unchanged. A thread with no arc work in that folder lands it with",
            `\`wb git transfer receive ${exported.transferId}\`; its HEAD must be ${exported.manifest.base.slice(0, 12)}.`,
            "",
          ].join("\n"));
        } finally {
          await repository.deleteRef(exported.sendRef).catch(() => undefined);
        }
      }
    }
  }

  /** Mirrors of folders holding `checkout` take its submodules' changes as members now; a miss waits for their next sync. */
  private async joinMirrors(checkout: string) {
    await this.options.mirrors?.().joinSubmodules(checkout).catch((error: unknown) => {
      logProcess({ source: "THREAD", subject: "mirror submodules", status: "failed", error });
    });
  }

  /** `wb git mirror`: every start asks the user; the rest act on the thread's own mirror. */
  private async mirror(body: Record<string, unknown>, resolved: { cwd: string; project?: { id: ProjectId } },
    ports: WorkbenchThreadGitRequestPorts) {
    const mirrors = this.options.mirrors?.();
    if (!mirrors) throw new Error("Thread mirrors are unavailable.");
    if (!resolved.project) throw new Error("The current directory has no Workbench project.");
    const projectId = resolved.project.id;
    const threadId = readString(body.threadId);
    if (!threadId) throw new Error("A managed Workbench thread id is required.");
    const identity = await this.options.identities.resolve({ threadId: ThreadReferenceSchema.parse(threadId), projectId });
    if (!identity) throw new Error("The managed thread has no Git storage identity.");
    const root = (await WorkbenchGitRepository.open(resolved.cwd)).root;
    const request = mirrorRequest(body);
    const caller = { threadId: identity.threadId, title: readString(body.title) || identity.threadId, projectId, cwd: resolved.cwd };
    switch (request.operation) {
      case "start": {
        if (!ports.approveMirror) throw new Error("Mirroring is unavailable here.");
        // The copy creates a folder on another device before any folder grant can exist, so it asks first on its own.
        if (request.clone) {
          const name = path.basename(root);
          const denied = await this.approve(ports, body, { threadId: identity.threadId, cwd: resolved.cwd }, {
            action: "clone", summary: `copy ${name} into ${request.clone} on ${request.to}, then mirror this thread there`, commits: [], replaced: [],
          });
          if (denied) return denied;
        }
        const approved = await ports.approveMirror({
          callerThreadId: identity.threadId, cwd: resolved.cwd, projectId, to: request.to,
          clone: request.clone ? { parentPath: request.clone, name: path.basename(root) } : null, ignored: request.ignored, shell: request.shell,
          ...body.confirmBlockUntilUserAvailability === true ? { confirmBlockUntilUserAvailability: true } : {},
        }, ports.signal ?? new AbortController().signal);
        return textResponse(await mirrors.start({ ...caller, title: approved.title }, root, approved.peer, {
          ignored: request.ignored, shell: request.shell,
        }));
      }
      case "status": return textResponse(await mirrors.status(identity.threadId, root));
      case "ignored": return textResponse(await mirrors.setIgnored(caller, root, request.add, request.remove));
      case "shell": return textResponse(await mirrors.setShell(caller, root, request.shell));
      case "stop": return textResponse(await mirrors.stop(caller, root));
    }
  }
}

/** A submodule's own repository, refused while its folder holds none. */
async function populatedRepository(absolute: string, name: string) {
  if (!await resolveGitDirectory(absolute)) throw new Error(`${name} is not populated; run \`wb git submodule sync\` first.`);
  return new WorkbenchGitRepository(absolute);
}

/** `revision` as a commit: origin's branch of that name first (fresher than a local one), then a tag, then anything here. */
async function resolveRevision(repository: WorkbenchGitRepository, revision: string) {
  for (const candidate of [`refs/remotes/origin/${revision}`, `refs/tags/${revision}`, revision]) {
    if (await repository.succeeds(["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`])) {
      return (await repository.run(["rev-parse", "--verify", `${candidate}^{commit}`])).trim();
    }
  }
  throw new Error(`${revision} names no commit in ${path.basename(repository.root)}, even after fetching.`);
}

function transferContents(layers: number, sealed: number, pending: number, dirty: number) {
  return `${layers} stack layers (${sealed} proposals), ${pending} unsealed proposals and ${dirty} dirty files`;
}

function mirrorRequest(body: Record<string, unknown>) {
  const parsed = MirrorRequestSchema.safeParse(body);
  if (!parsed.success) throw new Error(`Invalid mirror request: ${parsed.error.issues[0]?.message ?? "unknown"}.`);
  return parsed.data;
}
