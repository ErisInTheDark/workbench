/*
 * Exports:
 * - WorkbenchThreadGitSelectionResult: selected paths after add or unstage.
 * - WorkbenchThreadGitCommitResult: committed paths and history rewrite metadata.
 * - WorkbenchThreadGitAmendRequest: raw amend targets, message, selection and identity rewrites.
 * - default WorkbenchThreadGit: execute Git against database-owned thread selections; preview a commit or amend for the
 *   user's approval, then land only what they approved.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { isSamePath } from "workbench-shared/same-path";

import { isPathWithinRoot, normalizeRelativePath } from "../../project-paths";
import { readRegisteredGitWorktrees } from "../../git";
import type WorkbenchDatabaseController from "../../../database/WorkbenchDatabaseController";
import WorkbenchTemporaryDirectory from "../WorkbenchTemporaryDirectory";
import GitObjectReadSession from "./GitObjectReadSession";
import WorkbenchGitHistoryRewriter, { type WorkbenchGitIdentityOverride } from "./WorkbenchGitHistoryRewriter";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import { gitProcesses } from "./GitProcessHost";
import { approvalCommits, approvalTreeCommit } from "./git-approval-preview";

const GIT_MAX_BUFFER = 32 * 1024 * 1024;

interface WorkbenchThreadGitOptions {
  cwd: string;
  selectionStore: Pick<WorkbenchDatabaseController, "executeThreadGitSelection">;
  targetWorktree?: string;
  threadId: string;
}

export interface WorkbenchThreadGitSelectionResult {
  changedPaths: string[];
  selectedPaths: string[];
}

export interface WorkbenchThreadGitAmendRequest {
  /** `Name <email>` values. */
  author?: string;
  authorDate?: string;
  /** Replaces Co-authored-by trailers; `null` strips them. */
  coAuthors?: string[] | null;
  commits: string[];
  committer?: string;
  committerDate?: string;
  includeSelection: boolean;
  message?: string;
  /** Git `base..tip` ranges expanded along the first-parent chain. */
  ranges: string[];
}

export interface WorkbenchThreadGitCommitResult {
  amendedCommit?: string;
  amendedCommits?: Array<{ commit: string; original: string }>;
  commit: string;
  committedPaths: string[];
  rewrittenCommitCount?: number;
  selectedPaths: string[];
  warnings?: string[];
}

function splitNullTerminated(value: string) {
  return value.split("\0").filter(Boolean);
}

function toLiteralPathspec(filePath: string) {
  return filePath === "." ? ":(top)" : `:(top,literal)${filePath}`;
}

async function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  try {
    return await gitProcesses.runText({ args, cwd, env, maxBuffer: GIT_MAX_BUFFER });
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error && typeof error.stderr === "string"
      ? error.stderr.trim()
      : "";
    throw new Error(stderr || (error instanceof Error ? error.message : "Git command failed."), { cause: error });
  }
}

async function resolveRepoRoot(cwd: string) {
  const repoRoot = (await runGit(cwd, ["rev-parse", "--show-toplevel"])).trim();
  if (!repoRoot) throw new Error("Unable to find Git repository root.");
  return path.resolve(repoRoot);
}

function parsePerson(value: string, label: string) {
  const match = /^\s*([^<>]*?)\s*<([^<>]+)>\s*$/u.exec(value);
  if (!match?.[1]) throw new Error(`${label} must look like "Name <email>": ${value}`);
  return { email: match[2]!.trim(), name: match[1] };
}

async function resolveRegisteredWorktree(controlRepoRoot: string, targetWorktree: string) {
  if (!path.isAbsolute(targetWorktree)) throw new Error("Explicit Git worktree must be an absolute path.");
  const requestedRoot = path.resolve(targetWorktree);
  const registeredRoots = await readRegisteredGitWorktrees(controlRepoRoot);
  const registeredRoot = registeredRoots.find((candidate) => isSamePath(candidate, requestedRoot));
  if (!registeredRoot) throw new Error("Explicit Git target is not a registered Git worktree of the control repository.");
  return registeredRoot;
}

export default class WorkbenchThreadGit {
  readonly cwd: string;
  readonly repoRoot: string;
  readonly threadId: string;

  private readonly selectionStore: WorkbenchThreadGitOptions["selectionStore"];

  private constructor({
    cwd,
    repoRoot,
    selectionStore,
    threadId,
  }: {
    cwd: string;
    repoRoot: string;
    selectionStore: WorkbenchThreadGitOptions["selectionStore"];
    threadId: string;
  }) {
    this.cwd = cwd;
    this.repoRoot = repoRoot;
    this.threadId = threadId;
    this.selectionStore = selectionStore;
  }

  /** `git commit --amend <target>`: the selection and message amended into one commit. */
  static amendRequest(message: string, target: string): WorkbenchThreadGitAmendRequest {
    return { commits: [target], includeSelection: true, message, ranges: [] };
  }

  static async create({ cwd, selectionStore, targetWorktree, threadId }: WorkbenchThreadGitOptions) {
    const normalizedThreadId = threadId.trim();
    if (!normalizedThreadId) throw new Error("A managed Workbench thread id is required.");
    const controlCwd = path.resolve(cwd);
    const controlRepoRoot = await resolveRepoRoot(controlCwd);
    const repoRoot = targetWorktree
      ? await resolveRegisteredWorktree(controlRepoRoot, targetWorktree)
      : controlRepoRoot;
    const resolvedCwd = targetWorktree ? repoRoot : controlCwd;
    return new WorkbenchThreadGit({
      cwd: resolvedCwd,
      repoRoot,
      selectionStore,
      threadId: normalizedThreadId,
    });
  }

  async add(requestedPaths: string[]): Promise<WorkbenchThreadGitSelectionResult> {
    const pathspecs = this.normalizeRequestedPaths(requestedPaths).map(toLiteralPathspec);
    const changedPaths = this.parseChangedPaths(await runGit(this.repoRoot, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--no-renames",
      "--",
      ...pathspecs,
    ], { ...process.env, GIT_OPTIONAL_LOCKS: "0" }));
    if (!changedPaths.length) {
      throw new Error("No changed files were found under the requested paths.");
    }

    const result = await this.selectionStore.executeThreadGitSelection({
      kind: "add", scope: this.scope, paths: changedPaths,
    });
    if (result.kind !== "selection") throw new Error("Unexpected Git selection result.");
    return { changedPaths: result.changedPaths, selectedPaths: result.selectedPaths };
  }

  async unstage(requestedPaths: string[]): Promise<WorkbenchThreadGitSelectionResult> {
    const result = await this.selectionStore.executeThreadGitSelection({
      kind: "unstage", scope: this.scope, paths: this.normalizeRequestedPaths(requestedPaths),
    });
    if (result.kind !== "selection") throw new Error("Unexpected Git selection result.");
    return { changedPaths: result.changedPaths, selectedPaths: result.selectedPaths };
  }

  /**
   * Rewrites unpushed first-parent history. Message and selected files need exactly one target commit;
   * identity and co-author changes apply to every selected commit.
   */
  async amend(request: WorkbenchThreadGitAmendRequest, approvedHead?: string): Promise<WorkbenchThreadGitCommitResult> {
    // One operation scope shares a single object stream and actor/format memos across every rewrite step.
    return await GitObjectReadSession.run(() => this.amendInScope(request, approvedHead));
  }

  /**
   * The commits an amend would replace and build as a Git ask shows them, and the HEAD it would land, reading the selection
   * without claiming it.
   */
  async previewAmend(request: WorkbenchThreadGitAmendRequest) {
    return await GitObjectReadSession.run(async () => {
      const repository = new WorkbenchGitRepository(this.repoRoot);
      const options = await this.amendOptions(repository, request);
      const rewriter = new WorkbenchGitHistoryRewriter(repository);
      const { commits, newHead, replaced } = await rewriter.previewAmend(request.includeSelection
        ? { ...options, paths: await this.readSelection() }
        : { ...options, metadataOnly: true, paths: [] });
      return {
        branch: await repository.symbolicHead(), newHead,
        commits: await approvalCommits(repository, commits), replaced: await approvalCommits(repository, replaced),
      };
    });
  }

  /** What a fresh commit of the selection would hold, reading the selection without claiming it. */
  async previewCommit(message: string) {
    const normalizedMessage = message.trim();
    if (!normalizedMessage) throw new Error("A commit message is required.");
    const selectedPaths = await this.readSelection();
    if (!selectedPaths.length) throw new Error("This thread has no selected files to commit.");
    const repository = new WorkbenchGitRepository(this.repoRoot);
    const head = await repository.currentHead().catch(() => null);
    const tree = await repository.writeScopedWorktreeTree(selectedPaths, "HEAD");
    return {
      branch: await repository.symbolicHead(),
      commit: await approvalTreeCommit(repository, { base: head, message: normalizedMessage, tree }),
      head,
      tree,
    };
  }

  private async readSelection() {
    const result = await this.selectionStore.executeThreadGitSelection({ kind: "read", scope: this.scope });
    if (result.kind !== "selection") throw new Error("Unexpected Git selection result.");
    return result.selectedPaths;
  }

  private async amendOptions(repository: WorkbenchGitRepository, request: WorkbenchThreadGitAmendRequest) {
    const targets: string[] = [];
    for (const commit of request.commits) targets.push(await repository.resolveCommit(commit));
    for (const range of request.ranges) {
      const commits = await repository.listFirstParentRange(range);
      if (!commits.length) throw new Error(`Commit range ${range} selects no commits.`);
      targets.push(...commits);
    }
    if (!targets.length) targets.push(await repository.currentHead());
    const [target, ...identityTargets] = Array.from(new Set(targets));
    if ((request.message !== undefined || request.includeSelection) && identityTargets.length) {
      throw new Error("Message and selected-file amendments need exactly one target commit.");
    }
    const identity = await this.readIdentityOverride(repository, request);
    const coAuthors = request.coAuthors === undefined || request.coAuthors === null
      ? request.coAuthors
      : request.coAuthors.map((coAuthor) => {
        const { email, name } = parsePerson(coAuthor, "Co-author");
        return `${name} <${email}>`;
      });
    if (request.message !== undefined && !request.message.trim()) throw new Error("A commit message cannot be empty.");
    if (!request.includeSelection && request.message === undefined && !Object.keys(identity).length && coAuthors === undefined) {
      throw new Error("Nothing to amend: supply selected files, a message, identity changes or co-authors.");
    }

    return { coAuthors, identity, identityTargets, message: request.message, target: target! };
  }

  private async amendInScope(request: WorkbenchThreadGitAmendRequest, approvedHead?: string): Promise<WorkbenchThreadGitCommitResult> {
    const repository = new WorkbenchGitRepository(this.repoRoot);
    const options = { ...await this.amendOptions(repository, request), approvedHead };
    const rewriter = new WorkbenchGitHistoryRewriter(repository);
    if (!request.includeSelection) {
      return { ...await rewriter.amend({ ...options, metadataOnly: true, paths: [] }), selectedPaths: [] };
    }
    const batch = await this.selectionStore.executeThreadGitSelection({ kind: "claim", scope: this.scope });
    if (batch.kind !== "claimed") throw new Error("Unexpected Git selection claim result.");
    const { batchId, selectedPaths } = batch;
    try {
      const result = await rewriter.amend({ ...options, paths: selectedPaths });
      await this.settleBatch(batchId, "committed");
      return { ...result, selectedPaths };
    } catch (error) {
      await this.settleBatch(batchId, "failed");
      throw error;
    }
  }

  /**
   * Commits the selection, or amends it into `amendTarget`. `approved`: the HEAD and tree the user approved from
   * `previewCommit`; a fresh commit refuses once either changed.
   */
  async commit(message: string, amendTarget?: string, approved?: { head: string | null; tree: string }): Promise<WorkbenchThreadGitCommitResult> {
    const normalizedMessage = message.trim();
    if (!normalizedMessage) throw new Error("A commit message is required.");
    if (amendTarget) return await this.amend(WorkbenchThreadGit.amendRequest(normalizedMessage, amendTarget));
    const batch = await this.selectionStore.executeThreadGitSelection({ kind: "claim", scope: this.scope });
    if (batch.kind !== "claimed") throw new Error("Unexpected Git selection claim result.");
    const { batchId, selectedPaths } = batch;

    let temporaryDirectory: WorkbenchTemporaryDirectory | undefined;
    try {
      if (approved) {
        const repository = new WorkbenchGitRepository(this.repoRoot);
        const head = await repository.currentHead().catch(() => null);
        if (head !== approved.head || await repository.writeScopedWorktreeTree(selectedPaths, "HEAD") !== approved.tree) {
          throw new Error("The selected files changed after the commit was approved; commit again to ask about them.");
        }
      }
      temporaryDirectory = await WorkbenchTemporaryDirectory.create("workbench-thread-git-");
      const pathspecFilePath = path.join(temporaryDirectory.path, "pathspecs");
      await fs.writeFile(
        pathspecFilePath,
        Buffer.from(`${selectedPaths.map(toLiteralPathspec).join("\0")}\0`, "utf8"),
      );
      const pathspecArguments = [
        `--pathspec-from-file=${pathspecFilePath}`,
        "--pathspec-file-nul",
      ];
      const repository = new WorkbenchGitRepository(this.repoRoot);
      await repository.writeRealIndex(async () => await runGit(this.repoRoot, ["add", "-A", ...pathspecArguments]));
      await repository.writeRealIndex(async () => await runGit(this.repoRoot, [
        "commit",
        "--only",
        "-m",
        normalizedMessage,
        ...pathspecArguments,
      ]));
      const commit = (await runGit(this.repoRoot, ["rev-parse", "--verify", "HEAD"])).trim();
      const committedPaths = splitNullTerminated(await runGit(this.repoRoot, [
        "diff-tree",
        "--root",
        "--no-commit-id",
        "--name-only",
        "-r",
        "-z",
        commit,
      ])).sort();
      await this.settleBatch(batchId, "committed");
      return {
        commit,
        committedPaths,
        selectedPaths,
      };
    } catch (error) {
      await this.settleBatch(batchId, "failed");
      throw error;
    } finally {
      await temporaryDirectory?.dispose();
    }
  }

  private async readIdentityOverride(repository: WorkbenchGitRepository, request: WorkbenchThreadGitAmendRequest) {
    const identity: WorkbenchGitIdentityOverride = {};
    for (const kind of ["author", "committer"] as const) {
      const person = kind === "author" ? request.author : request.committer;
      const date = kind === "author" ? request.authorDate : request.committerDate;
      if (person === undefined && date === undefined) continue;
      const actor = await repository.normalizeCommitActor(kind, {
        ...(person === undefined ? {} : parsePerson(person, kind === "author" ? "Author" : "Committer")),
        ...(date === undefined ? {} : { date }),
      });
      if (actor.name !== undefined) identity[`${kind}Name`] = actor.name;
      if (actor.email !== undefined) identity[`${kind}Email`] = actor.email;
      if (actor.date !== undefined) identity[`${kind}Date`] = actor.date;
    }
    return identity;
  }

  private normalizeRequestedPaths(requestedPaths: string[]) {
    if (!requestedPaths.length) throw new Error("At least one repository path is required.");
    return Array.from(new Set(requestedPaths.map((requestedPath) => {
      const trimmedPath = requestedPath.trim();
      if (!trimmedPath) throw new Error("Repository paths cannot be empty.");
      const absolutePath = path.resolve(this.cwd, trimmedPath);
      if (!isPathWithinRoot(absolutePath, this.repoRoot)) {
        throw new Error(`Git path must stay inside the repository: ${requestedPath}`);
      }
      const relativePath = normalizeRelativePath(path.relative(this.repoRoot, absolutePath));
      return relativePath || ".";
    })));
  }

  private parseChangedPaths(status: string) {
    return Array.from(new Set(splitNullTerminated(status).map((entry) => entry.slice(3)).filter(Boolean))).sort();
  }

  private get scope() {
    return { threadId: this.threadId, worktreeRoot: this.repoRoot };
  }

  private async settleBatch(batchId: string, outcome: "committed" | "failed") {
    await this.selectionStore.executeThreadGitSelection({ kind: "settle", scope: this.scope, batchId, outcome });
  }
}
