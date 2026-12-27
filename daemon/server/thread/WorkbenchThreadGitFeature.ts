/*
 * Exports:
 * - WorkbenchThreadGitFeatureOptions: project resolution, thread Git construction, stable transition, integration claim,
 *   arc transfer and thread mirror ports.
 * - WorkbenchThreadGitArcSend: one exported arc transfer the agent command host asks the user about and relays.
 * - WorkbenchThreadGitMirrorApproval: one mirror start the agent command host asks the user about.
 * - WorkbenchThreadGitRequestPorts: per-request cancellation, peer fetch, arc send, mirror approval, the user's Git approval
 *   and sign-in wait reports supplied by the agent command host.
 * - whileGitSignInMayWait: run a Git network call, reporting a likely credential-window wait once it runs long.
 * - CommitThreadLookup/findCommitThreadId: classify committed proposal ownership across thread arc summaries.
 * - default WorkbenchThreadGitFeature: own validated thread-scoped mutations, committed-proposal owner lookup through
 *   rewrite origins, `wb git history` and `wb git integrate` sessions (an applied one records submodule moves like any
 *   integration), `wb git transfer` sends, receives and
 *   staged-transfer housekeeping, and `wb git mirror`; pushes, commits, history edits and mirrors happen only as the
 *   user approved.
 */
import type http from "node:http";
import path from "node:path";
import { ThreadReferenceSchema, type WorkbenchThreadId, type ProjectId } from "workbench-shared/workbench/identity";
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
import WorkbenchGitIntegrationSession, { type WorkbenchGitIntegrationClaim } from "../lib/workbench/git/WorkbenchGitIntegrationSession";
import type { GitPeerFetchOutcome, GitPeerFetchQuestion } from "workbench-shared/workbench/git/git-peer-contracts";
import { ProjectFolderAddress } from "workbench-shared/workbench/project/project-folder-address";
import type WorkbenchThreadTransitionCoordinator from "../turn/WorkbenchThreadTransitionCoordinator";
import type WorkbenchThreadIdentityController from "./WorkbenchThreadIdentityController";

const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

const THREAD_GIT_ACTIONS = ["add", "amend", "commit", "history", "integrate", "mirror", "push", "thread", "transfer", "unstage"] as const;
type ThreadGitAction = typeof THREAD_GIT_ACTIONS[number];
const DENIED: Record<GitGatedAction, string> = {
  push: "push", commit: "commit", history: "edit history", clone: "copy this project to another device",
};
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
  let raised: Promise<void> | null = null;
  const timer = setTimeout(() => { raised = send(true); }, SIGN_IN_ATTENTION_MS);
  try {
    return await work();
  } finally {
    clearTimeout(timer);
    if (raised) {
      await raised;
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
      const threadId = readString(body.threadId);
      if (!threadId) throw new Error("A managed Workbench thread id is required.");
      const identity = await this.options.identities.resolve({ threadId: ThreadReferenceSchema.parse(threadId), projectId: resolved.project?.id });
      if (!identity) throw new Error("The managed thread has no Git storage identity.");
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
    const threadId = readString(body.threadId);
    if (!threadId) throw new Error("A managed Workbench thread id is required.");
    const identity = await this.options.identities.resolve({ threadId: ThreadReferenceSchema.parse(threadId), projectId: resolved.project?.id });
    if (!identity) throw new Error("The managed thread has no Git storage identity.");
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
    const threadId = readString(body.threadId);
    if (!threadId) throw new Error("A managed Workbench thread id is required.");
    const identity = await this.options.identities.resolve({ threadId: ThreadReferenceSchema.parse(threadId), projectId: resolved.project?.id });
    if (!identity) throw new Error("The managed thread has no Git storage identity.");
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
          if (!upstream) throw new Error("The checked-out branch has no upstream.");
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
        // A submodule's integration bumps its pin, and one that changes a patch record moves that submodule onto it.
        const recorded = await new WorkbenchNestedRootLanding(this.options.transitions).recordIntegration(repository.root, {
          kind: "applied", mode: preview ? "replay" : "fastForward", fromSha: applied.fromSha, toSha: applied.toSha, warnings: [],
        });
        const warnings = recorded.kind === "applied" ? recorded.warnings : [];
        return textResponse(`${applied.text}${warnings.map(warning => `Warning: ${warning}\n`).join("")}`);
      }
      case "end": return textResponse(await session.end());
    }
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

function transferContents(layers: number, sealed: number, pending: number, dirty: number) {
  return `${layers} stack layers (${sealed} proposals), ${pending} unsealed proposals and ${dirty} dirty files`;
}

function mirrorRequest(body: Record<string, unknown>) {
  const parsed = MirrorRequestSchema.safeParse(body);
  if (!parsed.success) throw new Error(`Invalid mirror request: ${parsed.error.issues[0]?.message ?? "unknown"}.`);
  return parsed.data;
}
