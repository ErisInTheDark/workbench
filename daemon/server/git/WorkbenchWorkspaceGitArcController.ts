/*
 * Exports:
 * - WorkspaceGitArcMemberError: preserve failed/completed member facts around the original failure.
 * - GitArcStackFamily: a thread's same-folder parent and children, whose pending stacks it shares.
 * - default WorkbenchWorkspaceGitArcController: aggregate status, recovery, stack layers and paged diffs; route mutations, process documents, settlement parking, saved-work eviction, history retention and durable-commit time reads; admit agent file changes; report per-path claim states for shell tools; read build views as a thread or as nobody, and list registered owners with the files their claims hold.
 * - WorkspaceGitArcMemberState: active repository plus root identity.
 * - WorkspaceGitArcLifecycleState: workspace lifecycle projection.
 * - WorkspaceGitArcPlanMemberState: planned repository plus root identity.
 * - WorkspaceGitArcPlanState: workspace plan projection.
 * - WorkspaceGitArcPlanClaimCollisionResult: project-qualified inactive member collision results.
 * Local mechanics: observe mutation claims while the Git transition remains held; machine members reject unusable paths before gates and absorb unowned
 * requested paths into their baseline inside them; daemon scratch needs no claims;
 * unclaimed folders, machine folders included, are admitted by the present entries claim expansion would list, and folders
 * holding other roots need real claims.
 */
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { logProcess } from "workbench-shared/process/process-log";
import path from "node:path";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import type { GitArcFailure } from "workbench-shared/workbench/git/git-arc-failures";
import type { GitArcRepositoryScope } from "workbench-shared/workbench/git/git-arc-scope-response";
import type { GitArcScopeState } from "workbench-shared/workbench/git/git-arc-state";

import type { ResolvedProjectRoot } from "../lib/project";
import type {
  GitArcClaimCheckPath,
  GitArcClaimCheckResult,
  GitArcClaimViewResult,
  GitArcDirtStashResult,
  GitArcHeldPathsResult,
  GitArcProposalCommitEntry,
  GitArcStackResult,
  GitArcViewInclude,
  GitCheckpointFileChange,
  GitCheckpointProposal,
  GitCheckpointRequest,
} from "workbench-shared/workbench/git/checkpoint-contracts";
import { createGitArcDiffPage } from "workbench-shared/workbench/git/git-arc-diff-pages";
import { gitArcHistoryOperation } from "../lib/workbench/git/GitArcHistorySession";
import WorkbenchGitCheckpointController, {
  type GitArcLifecycleState,
  type GitArcPlanClaimCollisionResult,
  type GitArcPlanState,
  type GitArcRetentionResult,
} from "../lib/workbench/git/WorkbenchGitCheckpointController";
import type { GitArcPlanTransferEdit } from "../lib/workbench/git/GitArcOwnershipTransferController";
import { expandClaimScopes } from "../lib/workbench/git/git-claim-scopes";
import GitObjectReadSession from "../lib/workbench/git/GitObjectReadSession";
import WorkbenchGitRepository, { type GitWorktreeSnapshot } from "../lib/workbench/git/WorkbenchGitRepository";
import { listGitArcScopeFiles } from "../lib/workbench/git/git-arc-claim-expansion";
import type { GitArcStatus } from "workbench-shared/workbench/git/git-arc-status";
import { parseProcessDocumentRevision } from "workbench-shared/workbench/git/git-arc-storage";
import type { AgentEndpointProjectResolution } from "../lib/workbench/project/agent-endpoint-project";
import type { WorkbenchGitClaimSnapshot } from "../stats/git-claim-observation";
import type { GitArcPreparedOperation } from "../lib/workbench/git/GitArcRegistry";
import {
  assertGitArcAdoptionStashChoice, gitArcAdoptionHandlesStash, type GitArcAdoptionInput,
} from "../lib/workbench/git/GitArcOwnershipTransferController";
import type { WorkbenchFileClaimCheckResult } from "../lib/workbench/file-claim-check";
import {
  claimSnapshotsFor, isConfiguredMultiRoot, isNestedGitSubmoduleRoot, isNestedGitWorktreeRoot, qualifiesGitArcRoot,
} from "./nested-git-roots";
import { isMachineGitArcRoot, machineArcDisplayPath, machineArcPathRejection } from "./machine-git-arc-roots";
import WorkbenchNestedRootLanding, { type NestedRootRecordReport } from "./WorkbenchNestedRootLanding";
import { withBulkIo } from "../lib/bulk-io-lane";
import { comparablePath as comparable, isPathInside as isInside } from "../lib/comparable-path";
import { isDaemonWorkspacePath } from "../lib/daemon-workspace-paths";

export class WorkspaceGitArcMemberError extends Error {
  constructor(readonly workspace: NonNullable<GitArcFailure["workspace"]>, cause: unknown) {
    const stage = workspace.stage === "preflight" ? " before any member changed"
      : workspace.completedRootIds.length ? ` after completing ${workspace.completedRootIds.join(", ")}` : "";
    super(`Workspace Git arc member ${workspace.failedRootIds.join(", ")} failed${stage}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "WorkspaceGitArcMemberError";
  }
}

/** Whose view to read: a thread's own, or with a null thread the base view holding every live owner at HEAD or at its own included work. */
interface GitArcViewerRequest {
  include: GitArcViewInclude;
  threadId: string | null;
}

interface GitTransitions {
  readMany<TValue>(worktreePaths: readonly string[], operation: () => Promise<TValue>): Promise<TValue>;
  runMany<TValue>(worktreePaths: readonly string[], operation: () => Promise<TValue>): Promise<TValue>;
}

type ResolveGitRepoRoot = (rootPath: string) => Promise<string | null>;

interface RepoMember {
  repoRoot: string;
  roots: ResolvedProjectRoot[];
}

function isMachineMember(member: RepoMember) {
  return member.roots.some(isMachineGitArcRoot);
}

interface RootPathInput {
  adoptPaths?: string[];
  paths: string[];
  rootId: string;
}

class WorkspaceGitArcWaitBlockedError extends Error {
  constructor(readonly collisions: GitArcPlanClaimCollisionResult["collisions"]) {
    super("Sibling claims still intersect this workspace Git arc plan.");
    this.name = "WorkspaceGitArcWaitBlockedError";
  }
}

function findWorkspaceGitArcWaitBlockedError(error: unknown) {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    if (current instanceof WorkspaceGitArcWaitBlockedError) return current;
    seen.add(current);
    current = current.cause;
  }
  return null;
}

/** Published proposals are placed in a workspace root; their repository paths stay internal. */
type WorkspaceGitArcProposalState = Omit<GitArcLifecycleState["proposals"][number], "paths"> & { rootId: string };

export interface WorkspaceGitArcMemberState extends Omit<GitArcLifecycleState, "proposals"> {
  repoRoot: string;
  rootId: string;
  rootIds: string[];
  proposals: Array<Omit<WorkspaceGitArcProposalState, "summary">>;
}

class WorkspaceGitArcRetentionDeferredError extends Error {
  constructor() {
    super("Git arc history still owns live or stashed work.");
  }
}

export interface WorkspaceGitArcLifecycleState extends Omit<GitArcLifecycleState, "proposals"> {
  members: WorkspaceGitArcMemberState[];
  proposals: WorkspaceGitArcProposalState[];
}

export interface WorkspaceGitArcPlanMemberState extends GitArcPlanState {
  repoRoot: string;
  rootId: string;
  rootIds: string[];
}

export interface WorkspaceGitArcPlanState extends GitArcPlanState {
  members: WorkspaceGitArcPlanMemberState[];
}

export interface WorkspaceGitArcPlanClaimCollisionResult extends GitArcPlanClaimCollisionResult {
  members: Array<GitArcPlanClaimCollisionResult & {
    rootId: string;
    rootIds: string[];
  }>;
}

function transferStashForMember(requested: boolean | undefined, memberHasStash: boolean) {
  return requested === true ? memberHasStash : requested;
}

/** Each repository moves, leaves or discards only the stash it actually holds. */
function stashChoiceForMember(input: Pick<GitArcAdoptionInput, "discardStash" | "transferStash">, memberHasStash: boolean) {
  return {
    discardStash: input.discardStash === true && memberHasStash ? true : undefined,
    transferStash: transferStashForMember(input.transferStash, memberHasStash),
  };
}

function unique(values: readonly string[]) {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function contributesScope(scope: GitArcScopeState) {
  return scope.plannedPaths.length > 0 || scope.claimedPaths.length > 0 || (scope.stashedPaths?.length ?? 0) > 0;
}

function isEmptyPlan(scope: GitArcScopeState) {
  return scope.phase === "plan" && !scope.plannedPaths.length;
}

export interface GitArcStackFamily {
  childThreadIds: readonly string[];
  parentThreadId: string | null;
}

function identityKey(threadId: string) {
  return threadId.toLowerCase();
}

export default class WorkbenchWorkspaceGitArcController {
  constructor(
    private readonly local = new WorkbenchGitCheckpointController(),
    private readonly transitions: GitTransitions,
    private readonly resolveGitRepoRoot: ResolveGitRepoRoot = async (rootPath) => (await WorkbenchGitRepository.tryOpen(rootPath))?.root ?? null,
    private readonly observeClaimSnapshot: ((snapshot: WorkbenchGitClaimSnapshot) => void) | null = null,
    private readonly expandScopes: typeof expandClaimScopes = expandClaimScopes,
  ) {}

  async listLifecycleStates(project: AgentEndpointProjectResolution): Promise<WorkspaceGitArcLifecycleState[]> {
    const members = await this.resolveRepoMembers(project);
    const localStates = (await Promise.all(members.map(async (member) => (
      (await this.local.listLifecycleStates({ cwd: member.repoRoot })).map((state) => ({ member, state }))
    )))).flat();
    const groups = new Map<string, Array<{ member: RepoMember; state: GitArcLifecycleState }>>();
    for (const value of localStates) {
      const key = identityKey(value.state.threadId);
      groups.set(key, [...groups.get(key) ?? [], value]);
    }
    return [...groups.values()].map((values) => this.aggregateLifecycle(project, values));
  }

  async findLifecycleState(project: AgentEndpointProjectResolution, threadId: string) {
    const members = await this.resolveRepoMembers(project);
    return await this.findLifecycleStateInMembers(project, members, threadId);
  }

  async hasLiveClaims(project: AgentEndpointProjectResolution, threadId: string) {
    const members = await this.resolveRepoMembers(project);
    const claims = await Promise.all(members.map(async (member) => (
      await this.local.hasLiveClaimsAtRepoRoot({ cwd: member.repoRoot, threadId })
    )));
    return claims.some(Boolean);
  }

  private async findLifecycleStateInMembers(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    threadId: string,
  ) {
    const values = await this.findMemberLifecycleStates(members, threadId);
    return values.length ? this.aggregateLifecycle(project, values) : null;
  }

  private async findMemberLifecycleStates(members: readonly RepoMember[], threadId: string) {
    return (await Promise.all(members.map(async (member) => {
      const state = await this.local.findLifecycleState({ cwd: member.repoRoot, threadId });
      return state ? { member, state } : null;
    }))).flatMap((value) => value ? [value] : []);
  }

  async listPlanStates(project: AgentEndpointProjectResolution): Promise<WorkspaceGitArcPlanState[]> {
    const members = await this.resolveRepoMembers(project);
    const localStates = (await Promise.all(members.map(async (member) => (
      (await this.local.listPlanStates({ cwd: member.repoRoot })).map((state) => ({ member, state }))
    )))).flat();
    const groups = new Map<string, Array<{ member: RepoMember; state: GitArcPlanState }>>();
    for (const value of localStates) {
      const key = identityKey(value.state.threadId);
      groups.set(key, [...groups.get(key) ?? [], value]);
    }
    return [...groups.values()].map((values) => this.aggregatePlan(project, values));
  }

  async findPlanState(project: AgentEndpointProjectResolution, threadId: string) {
    return (await this.listPlanStates(project)).find((state) => (
      state.threadId === threadId
    )) ?? null;
  }

  /** Inactive members with scope; an all-empty plan keeps every member so start still rejects it. */
  private async inactivePlanRefs(project: AgentEndpointProjectResolution, threadId: string) {
    const members = (await this.findPlanState(project, threadId))?.members ?? [];
    const scoped = members.filter(({ scopePaths }) => scopePaths.length);
    return new Map((scoped.length ? scoped : members).map(({ repoRoot, checkpointCommit }) => [repoRoot, checkpointCommit]));
  }

  async listActiveClaims(project: AgentEndpointProjectResolution) {
    const states = await this.listLifecycleStates(project);
    return states.filter((state) => state.phase === "active");
  }

  async checkActiveClaimPaths(
    project: AgentEndpointProjectResolution,
    threadId: string,
    absolutePaths: readonly string[],
    /** Folders the thread writes without claims, such as its own scratch folder. */
    { freeRoots = [] }: { freeRoots?: readonly string[] } = {},
  ): Promise<WorkbenchFileClaimCheckResult> {
    const members = await this.resolveRepoMembers(project);
    const [memberStates, ignoredPaths] = await Promise.all([
      this.findMemberLifecycleStates(members, threadId),
      this.listIgnoredPatchPaths(project, members, absolutePaths),
    ]);
    const roots = [...project.project.roots].sort((left, right) => right.root.length - left.root.length);
    // Every Edit runs this check, so claims resolve straight from repository paths: qualifying thousands of them for
    // display and parsing them back held the event loop for hundreds of milliseconds on big arcs.
    const active = memberStates.some(({ state }) => state.phase === "active");
    // Same rule as arc ownership: an entry covers itself and anything beneath it, whether or not it exists yet. Only the
    // repository owning a path counts, so a submodule's pin claim admits no edits inside it; a root's own folder has none.
    const claimsOf = (states: typeof memberStates) => new GitArcPathSet(active
      ? states.flatMap(({ member, state }) => state.claimedPaths.map(claimedPath => comparable(path.resolve(member.repoRoot, claimedPath))))
      : []);
    const anyClaims = claimsOf(memberStates);
    const memberClaims = new Map(memberStates.map(entry => [entry.member.repoRoot, claimsOf([entry])]));
    const ownerOf = this.findMember(project, members);
    const claimed = (absolute: string) => {
      const owner = ownerOf(absolute);
      return (owner ? memberClaims.get(owner.repoRoot) : anyClaims)?.covers(absolute) ?? false;
    };
    const daemonScratch = project.project.kind === "daemon" ? isDaemonWorkspacePath : () => false;
    // Deleting a folder destroys every root nested in it, so only a real claim admits one.
    const holdsOtherRoot = (absolute: string) => roots.some(({ root }) => comparable(root) !== absolute && isInside(root, absolute));
    const coverage = absolutePaths.map((candidate) => {
      const absolute = comparable(candidate);
      if (daemonScratch(candidate) || freeRoots.some(root => isInside(absolute, root))) return { candidate, state: "free" } as const;
      if (!roots.some((root) => isInside(absolute, root.root))) return { candidate, state: "uncovered" } as const;
      const nests = holdsOtherRoot(absolute);
      if (ignoredPaths.has(absolute) && !nests) return { candidate, state: "free" } as const;
      if (claimed(absolute)) return { candidate, state: "covered" } as const;
      return { candidate, state: nests ? "uncovered" : "expandable" } as const;
    });
    const directoryFiles = await this.listVisibleDirectoryFiles(
      project, members, coverage.flatMap(({ candidate, state }) => state === "expandable" ? [candidate] : []),
    );
    const uncoveredPaths: string[] = [];
    const admittedPaths: string[] = [];
    for (const { candidate, state } of coverage) {
      if (state === "covered") admittedPaths.push(candidate);
      if (state === "uncovered") uncoveredPaths.push(candidate);
      if (state !== "expandable") continue;
      // An unclaimed folder is covered by what deleting it destroys: its present Git-visible files.
      const files = directoryFiles.get(candidate);
      if (!files) uncoveredPaths.push(candidate);
      else for (const file of files) (claimed(comparable(file)) ? admittedPaths : uncoveredPaths).push(file);
    }
    // Agents build on their own pending proposals only through a stack layer, so unsealed proposal files stay frozen.
    const frozen = memberStates.flatMap(({ member, state }) => {
      if (state.phase !== "active") return [];
      const sealed = new Set(state.stackLayers?.flatMap(({ proposalIds }) => proposalIds) ?? []);
      return state.proposals
        .filter(({ proposalId, status }) => status === "proposed" && !sealed.has(proposalId))
        .map(({ paths, proposalId }) => ({ proposalId, scopes: new GitArcPathSet(paths.map((filePath) => comparable(path.resolve(member.repoRoot, filePath)))) }));
    });
    const pendingProposals = frozen.flatMap(({ proposalId, scopes }) => {
      const held = admittedPaths.filter((candidate) => scopes.overlaps(comparable(candidate)));
      return held.length ? [{ paths: held, proposalId }] : [];
    });
    return { allowed: !uncoveredPaths.length && !pendingProposals.length, claimedPaths: admittedPaths, pendingProposals, uncoveredPaths };
  }

  /**
   * Each requested path's claim state for a tool writing from the caller's shell, echoing paths as given. The thread
   * owns its workflow and task slices, so `thread` answers those from absolute paths.
   */
  async checkClaimPaths(
    project: AgentEndpointProjectResolution,
    threadId: string,
    rawPaths: readonly string[],
    thread: {
      editDenial(visiblePaths: string[]): Promise<string | null>;
      sliceHolds(paths: string[]): Promise<Array<{ paths: string[]; sliceId: string }>>;
    },
  ): Promise<GitArcClaimCheckResult> {
    const members = await this.resolveRepoMembers(project);
    const requested = rawPaths.map((raw) => {
      const { absolute, root } = this.parseRootPath(project, raw, project.root.id);
      const member = this.memberForRoot(members, root);
      if (isMachineMember(member)) throw new Error(`${raw} is on a machine root, whose claims need approval; claim it with wb git arc claims instead.`);
      return { absolute, member, raw, relative: path.relative(member.repoRoot, absolute).replace(/\\/gu, "/") };
    });
    const touched = [...new Set(requested.map(({ member }) => member))];
    const absolutes = requested.map(({ absolute }) => absolute);
    const [classified, admission, slices] = await Promise.all([
      this.runMembers(touched, async (member) => await this.local.classifyClaimPaths(
        { cwd: member.repoRoot, threadId }, requested.filter((entry) => entry.member === member).map(({ absolute }) => absolute),
      ), undefined, "read"),
      this.checkActiveClaimPaths(project, threadId, absolutes),
      thread.sliceHolds(absolutes),
    ]);
    const sliced = new Map(slices.flatMap(({ paths, sliceId }) => paths.map((absolute) => [comparable(absolute), sliceId] as const)));
    const states = new Map(classified.map(({ member, result: state }) => [member, {
      claimed: new Set(state.claimed),
      dirty: new Set(state.dirty),
      holders: new Map(state.collisions.flatMap((holder) => holder.paths.map((heldPath) => [heldPath, holder] as const))),
      ignored: new Set(state.ignored),
      planners: new Map(state.planned.flatMap((planner) => planner.paths.map((plannedPath) => [plannedPath, planner] as const))),
    }]));
    const frozen = new Map((admission.pendingProposals ?? []).flatMap(({ paths, proposalId }) => paths.map((absolute) => [comparable(absolute), proposalId] as const)));
    const paths = requested.map(({ absolute, member, raw, relative }): GitArcClaimCheckPath => {
      const state = states.get(member)!;
      const sliceId = sliced.get(comparable(absolute));
      if (sliceId) return { path: raw, sliceId, state: "sliced" };
      const proposalId = frozen.get(comparable(absolute));
      if (proposalId) return { path: raw, proposalId, state: "frozen" };
      if (state.claimed.has(relative)) return { path: raw, state: "claimed" };
      const holder = state.holders.get(relative);
      if (holder) return { owner: holder.owner, path: raw, state: "held", threadId: holder.threadId };
      const planner = state.dirty.has(relative) || state.ignored.has(relative) ? undefined : state.planners.get(relative);
      if (planner) return { owner: planner.owner, path: raw, state: "planned", threadId: planner.threadId };
      return { path: raw, state: state.dirty.has(relative) ? "dirty" : state.ignored.has(relative) ? "ignored" : "unclaimed" };
    });
    const visible = requested.filter((_entry, index) => paths[index]!.state !== "ignored").map(({ absolute }) => absolute);
    const modeDenial = await thread.editDenial(visible);
    if (modeDenial) return { denial: modeDenial, paths };
    const active = classified.some(({ result }) => result.active);
    return { denial: visible.length && !active ? "This thread has no active arc to claim into; start one with wb git plan start." : null, paths };
  }

  async findPlanClaimCollisions(
    project: AgentEndpointProjectResolution,
    request: Extract<GitCheckpointRequest, { action: "arcWait" }>,
  ): Promise<WorkspaceGitArcPlanClaimCollisionResult> {
    const members = await this.resolveRepoMembers(project);
    const refs = this.refsByRepo(project, members, request.refs);
    if (request.checkpointCommit) refs.set((await this.callerMember(project, members, request)).repoRoot, request.checkpointCommit);
    if (!refs.size) for (const [repoRoot, ref] of await this.inactivePlanRefs(project, request.threadId)) refs.set(repoRoot, ref);
    const selected = members.filter((member) => refs.has(member.repoRoot));
    if (!selected.length) throw new GitArcRejectionError({ reason: "missingInactiveMembers" }, "This workspace Git arc has no matching inactive plan members.");
    const values = await Promise.all(selected.map(async (member) => ({
      member,
      result: await this.local.findPlanClaimCollisions({
        checkpointCommit: refs.get(member.repoRoot),
        cwd: member.repoRoot,
        threadId: request.threadId,
      }),
    })));
    const decorated = values.map(({ member, result }) => ({
      ...result,
      rootId: member.roots[0]!.id,
      rootIds: member.roots.map(({ id }) => id),
      scopePaths: result.scopePaths.map((scopePath) => this.qualify(project, member, scopePath)),
    }));
    return {
      ...decorated[0]!,
      collisions: decorated.flatMap(({ collisions }) => collisions),
      members: decorated,
      scopePaths: decorated.flatMap(({ scopePaths }) => scopePaths),
    };
  }

  async tryStartWaitingArc(
    project: AgentEndpointProjectResolution,
    request: Extract<GitCheckpointRequest, { action: "arcWait" }>,
    options: { beforeStart: () => void; throwIfAborted: () => void },
  ) {
    const members = await this.resolveRepoMembers(project);
    const startRequest = {
      ...request,
      action: "arcStart" as const,
    };
    try {
      return {
        kind: "started" as const,
        result: await this.executeRefOperation(project, members, startRequest, {
          beforeStart: options.beforeStart,
          preflightClaims: true,
          throwIfAborted: options.throwIfAborted,
        }),
      };
    } catch (error) {
      const blocked = findWorkspaceGitArcWaitBlockedError(error);
      if (blocked) return { kind: "blocked" as const, collisions: blocked.collisions };
      throw error;
    }
  }

  /** Repository owning a path strictly inside a project root. */
  private findMember(project: AgentEndpointProjectResolution, members: readonly RepoMember[]) {
    const roots = [...project.project.roots].sort((left, right) => right.root.length - left.root.length);
    const memberByRootId = new Map(members.flatMap((member) => member.roots.map((root) => [root.id, member] as const)));
    return (candidate: string) => {
      const root = roots.find((projectRoot) => isInside(candidate, projectRoot.root));
      const member = root ? memberByRootId.get(root.id) : null;
      return root && member && comparable(candidate) !== comparable(root.root) ? member : null;
    };
  }

  /** Machine writes are approval-gated through claims, so Git ignore state waives claims only in project repositories. */
  private async listIgnoredPatchPaths(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    absolutePaths: readonly string[],
  ) {
    const memberFor = this.findMember(project, members);
    const candidatesByRepo = new Map<string, string[]>();
    for (const candidate of absolutePaths) {
      const member = memberFor(candidate);
      if (member && !isMachineMember(member)) candidatesByRepo.set(member.repoRoot, [...candidatesByRepo.get(member.repoRoot) ?? [], candidate]);
    }
    const ignoredPaths = await Promise.all([...candidatesByRepo].map(async ([repoRoot, candidates]) => {
      const repository = new WorkbenchGitRepository(repoRoot);
      return (await repository.listIgnoredPaths(candidates)).map((ignoredPath) => comparable(repository.resolvePath(ignoredPath)));
    }));
    return new Set(ignoredPaths.flat());
  }

  /**
   * Present entries beneath each existing directory candidate, listed as claim expansion lists them: Git-visible files,
   * with links as leaves. Non-directories, including links themselves, stay absent.
   */
  private async listVisibleDirectoryFiles(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    candidates: readonly string[],
  ) {
    const memberFor = this.findMember(project, members);
    const isDirectory = async (target: string) => await lstat(target).then((stats) => stats.isDirectory(), () => false);
    const listed = await Promise.all(candidates.map(async (candidate) => {
      const member = memberFor(candidate);
      if (!member || !await isDirectory(candidate)) return [];
      const repository = new WorkbenchGitRepository(member.repoRoot);
      const scopes = repository.normalizePaths([candidate]);
      const filesUnder = await listGitArcScopeFiles(repository, scopes);
      const files = scopes.flatMap(filesUnder).map((file) => repository.resolvePath(file));
      const present = await Promise.all(files.map(async (file) => await withBulkIo(async () => await lstat(file).then(() => [file], () => []))));
      return [[candidate, present.flat()] as const];
    }));
    return new Map(listed.flat());
  }

  async releaseActiveClaim(project: AgentEndpointProjectResolution, threadId: string) {
    const members = await this.resolveRepoMembers(project);
    const lifecycle = await this.findLifecycleState(project, threadId);
    const selected = members.filter((member) => lifecycle?.members.some(({ repoRoot }) => repoRoot === member.repoRoot));
    if (!selected.length) return;
    await this.runMembers(
      selected,
      async (member) => await this.local.releaseActiveClaim({ cwd: member.repoRoot, threadId }),
      undefined,
      "write",
      { project, threadId },
    );
  }

  /**
   * Committer times keyed `${rootId}\0${commitSha}`. Each repository is read alone under its own read transition, so
   * a backfill never holds several repositories or runs Git processes in parallel.
   */
  async readCommitTimes(
    project: AgentEndpointProjectResolution,
    requests: ReadonlyArray<{ commitShas: string[]; rootId: string }>,
  ) {
    const times = new Map<string, string>();
    for (const member of await this.resolveRepoMembers(project)) {
      const own = requests.filter(({ rootId }) => member.roots.some(root => root.id === rootId));
      if (!own.length) continue;
      const [{ result }] = await this.runMembers([member], async () => await this.local.readCommitTimes({
        commits: unique(own.flatMap(({ commitShas }) => commitShas)),
        cwd: member.repoRoot,
      }), undefined, "read");
      for (const { commitShas, rootId } of own) {
        for (const commitSha of commitShas) {
          const committedAt = result.get(commitSha);
          if (committedAt) times.set(`${rootId}\0${commitSha}`, committedAt);
        }
      }
    }
    return times;
  }

  /** Paths in roots without a repository stay listable: they only skip hiding and backups. */
  private placeProcessDocuments(project: AgentEndpointProjectResolution, members: readonly RepoMember[], paths: readonly string[]) {
    const placed = new Map<string, string[]>();
    for (const candidate of paths) {
      const { absolute, root } = this.parseRootPath(project, candidate, project.root.id);
      const member = members.find(({ roots }) => roots.some(({ id }) => id === root.id));
      if (member) placed.set(member.repoRoot, [...placed.get(member.repoRoot) ?? [], absolute]);
    }
    return placed;
  }

  /** Every Git member re-syncs, so a document dropped from the list unhides wherever it lives. */
  async admitProcessDocuments(project: AgentEndpointProjectResolution, threadId: string, paths: readonly string[]) {
    const members = await this.resolveRepoMembers(project);
    const placed = this.placeProcessDocuments(project, members, paths);
    const selected = members.filter(member => !isMachineMember(member));
    if (!selected.length) return;
    await this.runMembers(selected, async member => await this.local.admitProcessDocuments({
      cwd: member.repoRoot, paths: placed.get(member.repoRoot) ?? [], threadId,
    }));
  }

  /** Scratch documents back up into the caller's repository, the one its unnamed requests target. */
  async backupProcessDocuments(
    project: AgentEndpointProjectResolution, threadId: string, paths: readonly string[], scratch: { root: string; paths: readonly string[] } | null = null,
  ) {
    const members = await this.resolveRepoMembers(project);
    const placed = this.placeProcessDocuments(project, members, paths);
    const scratchMember = scratch?.paths.length ? await this.scratchMember(project, members, threadId) : null;
    const selected = members.filter(({ repoRoot }) => placed.has(repoRoot) || repoRoot === scratchMember?.repoRoot);
    if (!selected.length) return [];
    const values = await this.runMembers(selected, async member => await this.local.backupProcessDocuments({
      cwd: member.repoRoot, paths: placed.get(member.repoRoot) ?? [], threadId,
      ...member.repoRoot === scratchMember?.repoRoot ? { scratch: scratch! } : {},
    }));
    return values.flatMap(({ result }) => result);
  }

  /** Where scratch process documents back up; null when the caller's root has no repository, like any unbacked document. */
  private async scratchMember(project: AgentEndpointProjectResolution, members: readonly RepoMember[], threadId: string) {
    if (project.project.kind !== "daemon") return members.find(({ roots }) => roots.some(({ id }) => id === project.root.id)) ?? null;
    return members.some(isMachineMember) ? await this.callerMember(project, members, { threadId }) : null;
  }

  /**
   * Drops each repository's live threads' landed proposals. Durable rows keep the root id they were written under, which
   * a renamed root no longer has, so every repository gets all of a thread's durable ids; each only drops the committed
   * proposals its own state holds.
   */
  async pruneLandedProposals(
    project: AgentEndpointProjectResolution,
    identities: ReadonlyArray<{ durableProposalIds: Array<{ proposalIds: string[]; rootId: string }>; threadId: string }>,
  ) {
    const threads = identities.flatMap(identity => {
      const durableProposalIds = identity.durableProposalIds.flatMap(({ proposalIds }) => proposalIds);
      return durableProposalIds.length ? [{ durableProposalIds, threadId: identity.threadId }] : [];
    });
    if (!threads.length) return;
    for (const member of await this.resolveRepoMembers(project)) {
      await this.local.pruneLandedProposals({ cwd: member.repoRoot, threads });
    }
  }

  async pruneThreadHistories(
    project: AgentEndpointProjectResolution,
    identities: ReadonlyArray<{
      durableProposalIds?: Array<{ proposalIds: string[]; rootId: string }>;
      threadId: string;
    }>,
  ): Promise<GitArcRetentionResult & { deferredIdentities: Array<{ threadId: string }> }> {
    const members = await this.resolveRepoMembers(project);
    const result = {
      deferredIdentities: [] as Array<{ threadId: string }>,
      prunedRefCount: 0, registryEntryRemoved: false,
    };
    for (const identity of identities) {
      // As for landed proposals: a renamed root's rows would otherwise never cover that repository's commits.
      const durableProposalIds = (identity.durableProposalIds ?? []).flatMap(({ proposalIds }) => proposalIds);
      try {
        const values = await this.runMembers(
          members,
          async (member) => await this.local.pruneThreadHistory({
            cwd: member.repoRoot, durableProposalIds, threadId: identity.threadId,
          }),
          async (member) => {
            if (!await this.local.canPruneThreadHistory({
              cwd: member.repoRoot, durableProposalIds, threadId: identity.threadId,
            })) {
              throw new WorkspaceGitArcRetentionDeferredError();
            }
          },
        );
        for (const { result: memberResult } of values) {
          result.prunedRefCount += memberResult.prunedRefCount;
          result.registryEntryRemoved ||= memberResult.registryEntryRemoved;
        }
      } catch (error) {
        if (error instanceof WorkspaceGitArcMemberError
          && error.cause instanceof WorkspaceGitArcRetentionDeferredError) {
          result.deferredIdentities.push(identity);
          continue;
        }
        throw error;
      }
    }
    return result;
  }

  /** Stamp accepted rows status showed their owner; only members with unviewed rows take a write lease. */
  async markAcceptedViewed(
    project: AgentEndpointProjectResolution,
    input: { proposalIds: string[]; threadId: string },
  ) {
    const members = await this.joinedMembers(await this.resolveRepoMembers(project), input.threadId);
    const unviewed = await this.runMembers(members, async member => await this.local.readUnviewedAccepted({
      cwd: member.repoRoot, ...input,
    }), undefined, "read");
    const stale = unviewed.filter(({ result }) => result.length);
    if (!stale.length) return;
    const proposalIds = new Map<string, string[]>(stale.map(({ member, result }) => [member.repoRoot, result]));
    await this.runMembers(stale.map(({ member }) => member), async member => await this.local.markAcceptedViewed({
      cwd: member.repoRoot, threadId: input.threadId, proposalIds: proposalIds.get(member.repoRoot) ?? [],
    }), undefined, "write");
  }

  /** Every joined member's held paths, each under its own read lease; a null viewer reads the base view. */
  async readHeldPaths(
    project: AgentEndpointProjectResolution,
    request: GitArcViewerRequest,
    options: { signal?: AbortSignal; stackFamily?: GitArcStackFamily } = {},
  ): Promise<GitArcHeldPathsResult> {
    const members = await this.joinedMembers(await this.resolveRepoMembers(project), request.threadId);
    const values = await this.runMembers(members, async member => await this.local.readHeldPaths({
      cwd: member.repoRoot, threadId: request.threadId, include: request.include,
      signal: options.signal, stackParentThreadId: options.stackFamily?.parentThreadId ?? null,
    }), undefined, "read");
    return { repositories: values.map(({ result }) => result) };
  }

  /** Every joined member's composed view, or the mirror target's alone; a null viewer reads the base view. */
  async readClaimViews(
    project: AgentEndpointProjectResolution,
    request: GitArcViewerRequest & { into?: string },
    options: { signal?: AbortSignal; stackFamily?: GitArcStackFamily } = {},
  ): Promise<GitArcClaimViewResult> {
    const members = await this.resolveRepoMembers(project);
    const selected = request.into ? this.mirrorMembers(members, request.into) : await this.joinedMembers(members, request.threadId);
    // Mirroring happens at ingress after these member read gates are released.
    const values = await this.runMembers(selected, async member => await this.local.readClaimView({
      cwd: member.repoRoot, threadId: request.threadId, include: request.include, signal: options.signal,
      stackParentThreadId: options.stackFamily?.parentThreadId ?? null,
    }), undefined, "read");
    return { repositories: values.map(({ result }) => result) };
  }

  /** Every primary member's registered owners with the files their live claims hold, merged across members. */
  async listViews(project: AgentEndpointProjectResolution, options: { signal?: AbortSignal } = {}) {
    const members = await this.joinedMembers(await this.resolveRepoMembers(project), null);
    const values = await this.runMembers(members, async member => await this.local.listViews({ cwd: member.repoRoot, signal: options.signal }), undefined, "read");
    const views = new Map<string, { heldPaths: number; intent: string | null; threadId: string }>();
    for (const view of values.flatMap(({ result }) => result)) {
      const existing = views.get(view.threadId);
      if (existing) existing.heldPaths += view.heldPaths;
      else views.set(view.threadId, { ...view });
    }
    return [...views.values()];
  }

  async execute(
    project: AgentEndpointProjectResolution,
    request: GitCheckpointRequest,
    /** `scratch`: the caller's scratch folder, whose process documents a backup restore reaches. */
    options: { modifiedSince?: number; scratch?: string; signal?: AbortSignal; stackFamily?: GitArcStackFamily } = {},
  ) {
    const members = await this.resolveRepoMembers(project);
    switch (request.action) {
      case "arcStatus": {
        const joined = await this.joinedMembers(members, request.threadId);
        const values = await this.runMembers(joined, member => this.local.readStatus({
          cwd: member.repoRoot, threadId: request.threadId,
        }), undefined, "read");
        const result: GitArcStatus = {
          pending: [], accepted: [], dirtyClaims: [], cleanClaims: [], stashedClaims: [], unclaimedDirt: [], recovery: [], unavailableRecovery: [],
          ...(request.full.includes("baseline") ? { baselineClaims: [] } : {}),
        };
        for (const { member, result: status } of values) {
          const qualify = (paths: string[]) => paths.map(file => this.qualify(project, member, file));
          result.pending.push(...status.pending);
          for (const layer of status.stacked ?? []) {
            const stacked = result.stacked ??= [];
            const existing = stacked.find(({ title }) => title === layer.title);
            if (existing) existing.pending.push(...layer.pending);
            else stacked.push({ title: layer.title, pending: [...layer.pending] });
          }
          result.accepted.push(...status.accepted);
          if (status.unavailable?.length) (result.unavailable ??= []).push(...status.unavailable);
          result.dirtyClaims.push(...qualify(status.dirtyClaims));
          result.cleanClaims.push(...qualify(status.cleanClaims));
          if (request.full.includes("baseline") && status.baselineClaims?.length) {
            result.baselineClaims!.push(...qualify(status.baselineClaims));
          }
          result.stashedClaims.push(...qualify(status.stashedClaims));
          // One named stash spans every repository it saved files in.
          for (const stash of status.dirtStashes ?? []) {
            const stashes = result.dirtStashes ??= [];
            const existing = stashes.find(({ name }) => name === stash.name);
            if (existing) existing.fileCount += stash.fileCount;
            else stashes.push({ ...stash });
          }
          result.unclaimedDirt.push(...qualify(this.withoutSilentPins(project, member, status.unclaimedDirt)));
          result.unavailableRecovery.push(...status.unavailableRecovery.map(() => member.roots[0]!.id));
          result.recovery.push(...status.recovery.map(lost => ({
            ...lost, paths: qualify(lost.paths),
            commits: lost.commits.map(commit => ({ ...commit, changedPaths: qualify(commit.changedPaths) })),
            comparison: lost.comparison.map(change => ({ ...change, path: this.qualify(project, member, change.path) })),
          })));
        }
        for (const key of ["dirtyClaims", "cleanClaims", "stashedClaims", "unclaimedDirt"] as const) result[key] = unique(result[key]).sort();
        return result;
      }
      case "arcTree": return await this.readClaimViews(project, request, options);
      case "arcHeld": return await this.readHeldPaths(project, request, options);
      case "planClaims":
      case "arcClaims": return await this.executeClaimChanges(project, members, request, options.stackFamily);
      case "arcScope": {
        const values = await this.runMembers(members, async (member) => await this.local.readScope({
          cwd: member.repoRoot, threadId: request.threadId,
        }), undefined, "read");
        const present = values.flatMap(({ member, result }) => result ? [{ member, result }] : []);
        return present.length ? {
          ...this.aggregateResults(project, present),
          repositoryScopes: present.map(({ member, result }) => ({
            repoRoot: member.repoRoot,
            claimedPaths: result.claimedPaths,
          })) satisfies GitArcRepositoryScope[],
        } : null;
      }
      case "plan":
      case "planStart": return await this.executePlan(project, members, request, options.stackFamily);
      case "planAdd":
      case "planAdopt":
      case "planRemove":
      case "arcAdd":
      case "arcAdopt":
      case "arcRemove": return await this.executePathMutation(project, members, request);
      case "arcRelease": return await this.executeRelease(project, members, request);
      case "arcStash":
      case "arcUnstash": return await this.executeStash(project, members, request);
      case "arcDiscardStash": return await this.executeDiscardStash(project, members, request);
      case "arcStashDirt": return await this.executeStashDirt(project, members, request);
      case "arcUnstashDirt": return await this.executeUnstashDirt(project, members, request);
      case "arcStack":
      case "arcUnstack": return await this.executeStack(project, members, request, options.stackFamily);
      case "arcRestack": return await this.executeRestack(project, members, request);
      case "arcHistory": {
        // A history session rewrites one repository's stack: the named root's, else the caller's.
        const member = request.rootId ? this.memberForRoot(members, this.findRoot(project, request.rootId)) : await this.callerMember(project, members, request);
        const reads = request.operation === "view" || request.operation === "diff";
        const values = await this.runMembers([member], async () => await this.local.runHistorySession({
          cwd: member.repoRoot, request: gitArcHistoryOperation(request), threadId: request.threadId,
        }), undefined, reads ? "read" : "write", reads ? undefined : { project, threadId: request.threadId });
        return values[0]!.result;
      }
      case "arcAdoptSource": throw new Error("Source adoption requires canonical identity ingress.");
      case "arcTransferClaims": throw new Error("Selected claim transfer requires canonical child identity ingress.");
      case "arcStart":
      case "arcContinue": return await this.executeRefOperation(project, members, request);
      case "arcWait": return await this.findPlanClaimCollisions(project, request);
      case "compare":
      case "diff": {
        if (options.modifiedSince === undefined) {
          throw new Error("Workspace Git arc inspection requires the managed thread creation timestamp.");
        }
        return await this.executeInspection(project, members, request, options.modifiedSince, options.signal);
      }
      case "arcEditStart":
      case "arcEditView":
      case "arcEditApply":
      case "arcEditRevert":
      case "arcEditEnd": throw new Error("Edit sessions run through their own ingress.");
      case "proposalCreate": return await this.createProposal(project, members, request);
      case "proposalState":
      case "proposalCommit":
      case "proposalRescind": return await this.executeProposalOperation(project, members, request);
      case "proposalCommitMany": throw new Error("Batched acceptance reports per-proposal failures through its own ingress.");
      case "restore": return await this.executeRestore(project, members, request, options.scratch);
      case "readDiffArtifact": return await this.local.readLegacyDiffArtifact({ artifactId: request.diffArtifactId, threadId: request.threadId });
    }
  }

  private async resolveRepoMembers(project: AgentEndpointProjectResolution) {
    const byRepo = new Map<string, RepoMember>();
    for (const root of project.project.roots) {
      // Daemon scratch is never a repository, even when the data root happens to sit inside one.
      if (project.project.kind === "daemon" && !isMachineGitArcRoot(root)) continue;
      const repoRoot = await this.resolveGitRepoRoot(root.root);
      if (!repoRoot) continue;
      const key = comparable(repoRoot);
      const current = byRepo.get(key);
      if (current) current.roots.push(root);
      else byRepo.set(key, { repoRoot, roots: [root] });
    }
    return [...byRepo.values()].map((member) => ({
      ...member,
      roots: member.roots.sort((left, right) => left.id.localeCompare(right.id)),
    })).sort((left, right) => comparable(left.repoRoot).localeCompare(comparable(right.repoRoot)));
  }

  /**
   * Configured roots and submodules always join a thread's agent-facing reads; nested worktrees, being side checkouts, join
   * only once the thread holds arc state there, and never for a null thread.
   */
  private async joinedMembers(members: readonly RepoMember[], threadId: string | null) {
    const joined = await Promise.all(members.map(async (member) => {
      if (!member.roots.every(isNestedGitWorktreeRoot)) return true;
      if (threadId === null) return false;
      const input = { cwd: member.repoRoot, threadId };
      return Boolean(await this.local.findLifecycleState(input) ?? await this.local.findPlanState(input));
    }));
    return members.filter((_member, index) => joined[index]);
  }

  private findRoot(project: AgentEndpointProjectResolution, rootId: string) {
    const normalized = rootId.trim().toLowerCase();
    const root = project.project.roots.find((candidate) => (
      candidate.id.toLowerCase() === normalized || candidate.name.toLowerCase() === normalized
    ));
    if (!root) throw new GitArcRejectionError({ reason: "unknownWorkspaceRoot", rootId }, `Unknown workspace root: ${rootId}`);
    return root;
  }

  private memberForRoot(members: readonly RepoMember[], root: ResolvedProjectRoot) {
    const member = members.find((candidate) => candidate.roots.some(({ id }) => id === root.id));
    if (!member) throw new GitArcRejectionError({ reason: "rootNotRepository", rootId: root.id }, `Workspace root ${root.id} is not inside a Git repository.`);
    return member;
  }

  /**
   * The repository an unnamed request targets. Daemon projects' own root is scratch, never a member, so they use the
   * machine repository holding the thread's arc state, else the first machine root.
   */
  private async callerMember(project: AgentEndpointProjectResolution, members: readonly RepoMember[], identity: { threadId: string }) {
    if (project.project.kind !== "daemon") return this.memberForRoot(members, project.root);
    const machine = members.filter(isMachineMember);
    const holding = (await Promise.all(machine.map(async (member) => {
      const input = { cwd: member.repoRoot, ...identity };
      return await this.local.findLifecycleState(input) ?? await this.local.findPlanState(input) ? member : null;
    }))).filter((member): member is RepoMember => member !== null);
    const member = holding.length === 1 ? holding[0] : machine[0];
    if (!member) throw new GitArcRejectionError({ reason: "rootNotRepository", rootId: project.root.id }, "No machine Git arc root is available.");
    return member;
  }

  private rootForRepoPath(member: RepoMember, repoPath: string) {
    if (member.roots.length === 1) return member.roots[0];
    const absolute = path.resolve(member.repoRoot, repoPath);
    return [...member.roots].filter((root) => isInside(absolute, root.root))
      .sort((left, right) => comparable(right.root).length - comparable(left.root).length)[0] ?? member.roots[0];
  }

  /**
   * A member's repository-relative dirt without the records of submodules it registers that are not its changes:
   * floating roots' gitlinks, and patch roots' gitlinks (their managed HEAD always differs from the pin) and patch files,
   * which only landings write.
   */
  private withoutSilentPins(project: AgentEndpointProjectResolution, member: RepoMember, repoPaths: readonly string[]) {
    const silent = new Set(project.project.roots.flatMap(root => {
      if (!isNestedGitSubmoduleRoot(root) || comparable(root.nested.registeredBy) !== comparable(member.repoRoot)) return [];
      if (root.nested.mode === "patch") return [comparable(root.root), comparable(path.resolve(member.repoRoot, root.nested.patch))];
      return root.nested.pinned ? [] : [comparable(root.root)];
    }));
    if (!silent.size) return [...repoPaths];
    return repoPaths.filter(repoPath => !silent.has(comparable(path.resolve(member.repoRoot, repoPath))));
  }

  /** Patch files are how patch-mode submodules land and only landings write them, so no claim may cover one. */
  private rejectPatchRecords(project: AgentEndpointProjectResolution, groups: ReadonlyArray<{ adoptPaths: string[]; paths: string[] }>) {
    const patches = project.project.roots.flatMap(root => isNestedGitSubmoduleRoot(root) && root.nested.mode === "patch"
      ? [{ file: path.resolve(root.nested.registeredBy, root.nested.patch), root }] : []);
    if (!patches.length) return;
    for (const absolute of groups.flatMap(({ adoptPaths, paths }) => [...paths, ...adoptPaths])) {
      const covered = patches.find(({ file }) => isInside(file, absolute));
      if (!covered) continue;
      throw new GitArcRejectionError({ reason: "nestedRecordPath", rootId: covered.root.id, path: absolute },
        `${path.basename(covered.file)} is how ${covered.root.id} lands; claim its files as ${covered.root.id}:<path> instead.`);
    }
  }

  private qualify(project: AgentEndpointProjectResolution, member: RepoMember, repoPath: string) {
    const root = this.rootForRepoPath(member, repoPath);
    const relative = path.relative(root.root, path.resolve(member.repoRoot, repoPath)).replace(/\\/gu, "/");
    if (isMachineGitArcRoot(root)) return machineArcDisplayPath(root, relative);
    return qualifiesGitArcRoot(project, root) ? `${root.id}:${relative}` : relative;
  }

  /**
   * The deepest root containing a path owns it, matching qualified output and the file claim check. Machine roots take
   * absolute paths only, so a drive letter never reads as an `id:` prefix.
   */
  private parseRootPath(project: AgentEndpointProjectResolution, rawPath: string, fallbackRootId: string) {
    const explicit = project.project.roots.find((root) => !isMachineGitArcRoot(root) && rawPath.toLowerCase().startsWith(`${root.id.toLowerCase()}:`));
    const fallback = explicit ?? this.findRoot(project, fallbackRootId);
    const value = explicit ? rawPath.slice(fallback.id.length + 1) : rawPath;
    const absolute = path.isAbsolute(value) ? path.resolve(value) : path.resolve(fallback.root, value);
    const named = explicit || isInside(absolute, fallback.root)
      ? fallback
      : project.project.roots.find((root) => isMachineGitArcRoot(root) && isInside(absolute, root.root)) ?? fallback;
    if (!isInside(absolute, named.root)) throw new GitArcRejectionError({ reason: "pathOutsideWorkspaceRoot", rootId: named.id, path: rawPath }, `Git arc path escapes workspace root ${named.id}: ${rawPath}`);
    const containing = project.project.roots.filter((candidate) => isInside(absolute, candidate.root))
      .sort((left, right) => comparable(right.root).length - comparable(left.root).length);
    // A submodule's own folder, unless qualified with that submodule, names its pin in the repository registering it.
    const pin = isNestedGitSubmoduleRoot(containing[0]) && explicit?.id !== containing[0].id && comparable(containing[0].root) === comparable(absolute);
    const root = pin && containing[1] ? containing[1] : containing[0];
    if (project.project.kind === "daemon" && isDaemonWorkspacePath(absolute)) {
      throw new GitArcRejectionError({ reason: "pathOutsideWorkspaceRoot", rootId: root.id, path: rawPath }, `${rawPath} is daemon scratch; scratch files need no claims.`);
    }
    return { absolute, root };
  }

  /** Machine scope rejects filesystem roots, Workbench data and other repositories before any Git gate is taken. */
  private async rejectMachinePaths(groups: ReadonlyArray<{ adoptPaths: string[]; member: RepoMember; paths: string[] }>) {
    for (const { adoptPaths, member, paths } of groups) {
      if (!isMachineMember(member)) continue;
      for (const absolute of [...paths, ...adoptPaths]) {
        const rejection = await machineArcPathRejection(absolute, member.repoRoot);
        if (rejection) throw new GitArcRejectionError({ reason: "pathOutsideWorkspaceRoot", rootId: member.roots[0].id, path: absolute }, rejection);
      }
    }
  }

  /** Machine members take unowned requested paths' disk content as baseline before scope is published or acquired. */
  private async absorbMachineBaseline(member: RepoMember, paths: readonly string[], adoptPaths: readonly string[]) {
    if (!isMachineMember(member) || !paths.length) return;
    await this.local.absorbMachineBaseline({ cwd: member.repoRoot, paths: [...paths], adoptPaths: [...adoptPaths] });
  }

  /** The repository holding a mirror directory, then the submodules beneath it, which mirror at their own paths. */
  private mirrorMembers(members: readonly RepoMember[], into: string) {
    const containing = members.filter((member) => isInside(into, member.repoRoot))
      .sort((left, right) => comparable(right.repoRoot).length - comparable(left.repoRoot).length)[0];
    // A lone repository's mirror reports its own containment failure.
    if (!containing && members.length === 1) return [members[0]!];
    if (!containing) throw new Error("A mirror directory must be inside one of this workspace's repositories.");
    return [containing, ...members.filter((member) => member !== containing && member.roots.some(isNestedGitSubmoduleRoot)
      && isInside(member.repoRoot, containing.repoRoot) && !isInside(member.repoRoot, into))];
  }

  private groupRootPaths(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    paths: readonly string[],
    roots: readonly RootPathInput[],
    adoptPaths: readonly string[] = [],
    caller?: RepoMember,
  ) {
    const grouped = new Map<string, { adoptPaths: string[]; member: RepoMember; paths: string[] }>();
    const groupFor = (member: RepoMember) => {
      const current = grouped.get(member.repoRoot) ?? { adoptPaths: [], member, paths: [] };
      grouped.set(member.repoRoot, current);
      return current;
    };
    const install = (rootId: string, values: readonly string[], kind: "adoptPaths" | "paths") => {
      const named = this.findRoot(project, rootId);
      for (const value of values) {
        const parsed = this.parseRootPath(project, value, named.id);
        groupFor(this.memberForRoot(members, parsed.root))[kind].push(parsed.absolute);
      }
    };
    const callerRootId = project.root.id;
    install(callerRootId, paths, "paths");
    install(callerRootId, adoptPaths, "adoptPaths");
    for (const root of roots) {
      // A named root without paths still selects its repository.
      if (!root.paths.length && !root.adoptPaths?.length) groupFor(this.memberForRoot(members, this.findRoot(project, root.rootId)));
      install(root.rootId, root.paths, "paths");
      install(root.rootId, root.adoptPaths ?? [], "adoptPaths");
    }
    if (caller && !grouped.size) grouped.set(caller.repoRoot, { adoptPaths: [], member: caller, paths: [] });
    return [...grouped.values()].map((group) => ({ ...group, adoptPaths: unique(group.adoptPaths), paths: unique(group.paths) }));
  }

  private refsByRepo(project: AgentEndpointProjectResolution, members: readonly RepoMember[], refs: readonly { ref: string; rootId: string }[]) {
    const result = new Map<string, string>();
    for (const entry of refs) {
      const member = this.memberForRoot(members, this.findRoot(project, entry.rootId));
      const existing = result.get(member.repoRoot);
      if (existing && existing !== entry.ref) throw new GitArcRejectionError({ reason: "conflictingRootRefs", rootIds: member.roots.map(({ id }) => id) }, `Workspace roots in ${member.repoRoot} supplied different arc refs.`);
      result.set(member.repoRoot, entry.ref);
    }
    return result;
  }

  private async runMembers<T>(
    selected: readonly RepoMember[],
    operation: (member: RepoMember) => Promise<T>,
    preflight?: (member: RepoMember) => Promise<void>,
    mode: "read" | "write" = "write",
    observation?: { project: AgentEndpointProjectResolution; threadId: string },
  ) {
    if (!selected.length) throw new GitArcRejectionError({ reason: "missingWorkspaceMembers" }, "This workspace Git arc has no matching repository members.");
    const run = mode === "read" ? this.transitions.readMany.bind(this.transitions) : this.transitions.runMany.bind(this.transitions);
    return await run(selected.map(({ repoRoot }) => repoRoot), async () => {
      try {
        if (preflight) {
          for (const member of selected) {
            try {
              await preflight(member);
            } catch (error) {
              throw new WorkspaceGitArcMemberError({
                failedRootIds: member.roots.map(({ id }) => id), completedRootIds: [], stage: "preflight",
              }, error);
            }
          }
        }
        const results: Array<{ member: RepoMember; result: T }> = [];
        for (const member of selected) {
          try {
            results.push({ member, result: await operation(member) });
          } catch (error) {
            const completed = results.flatMap(({ member: value }) => value.roots.map(({ id }) => id));
            throw new WorkspaceGitArcMemberError({
              failedRootIds: member.roots.map(({ id }) => id), completedRootIds: completed, stage: "operation",
            }, error);
          }
        }
        return results;
      } finally {
        if (observation && mode === "write") await this.observeMemberClaims(selected, observation);
      }
    });
  }

  private async observeMemberClaims(
    members: readonly RepoMember[],
    observation: { project: AgentEndpointProjectResolution; threadId: string },
  ) {
    if (!this.observeClaimSnapshot) return;
    for (const member of members) {
      try {
        const state = await this.local.findLifecycleState({
          cwd: member.repoRoot,
          threadId: observation.threadId,
        });
        const roots = member.roots.map(({ id }) => ({ paths: [] as string[], rootId: id }));
        const expandedPaths = state?.claimedPaths.length
          ? await this.expandScopes({
            checkpointCommit: state.checkpointCommit,
            repositoryRoot: member.repoRoot,
            scopePaths: state.claimedPaths,
          })
          : [];
        for (const claimedPath of expandedPaths) {
          const root = this.rootForRepoPath(member, claimedPath);
          const target = roots.find(({ rootId }) => rootId === root.id)!;
          target.paths.push(path.relative(root.root, path.resolve(member.repoRoot, claimedPath)).replace(/\\/gu, "/") || ".");
        }
        const updatedAt = state ? Date.parse(state.updatedAt) : Number.NaN;
        const snapshots = claimSnapshotsFor({
          observedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
          threadId: observation.threadId,
        }, observation.project, member.roots.map((root) => ({
          paths: roots.find(({ rootId }) => rootId === root.id)!.paths, root,
        })));
        for (const snapshot of snapshots) this.observeClaimSnapshot(snapshot);
      } catch (error) {
        logProcess({ source: "GIT", subject: `thread ${observation.threadId.slice(0, 8)} workspace claim observation`, status: "failed", error });
      }
    }
  }

  private decorateResult(project: AgentEndpointProjectResolution, member: RepoMember, raw: object) {
    const value = raw as Record<string, unknown>;
    const qualifyPaths = (candidate: unknown) => Array.isArray(candidate)
      ? unique(candidate.filter((entry): entry is string => typeof entry === "string").map((entry) => this.qualify(project, member, entry)))
      : [];
    const changes = Array.isArray(value.changes) ? value.changes.map((change) => {
      const entry = change as Record<string, unknown>;
      const kind = entry.kind && typeof entry.kind === "object" ? entry.kind as Record<string, unknown> : null;
      return {
        ...entry,
        path: typeof entry.path === "string" ? this.qualify(project, member, entry.path) : entry.path,
        ...(kind?.type === "update" && typeof kind.move_path === "string"
          ? { kind: { ...kind, move_path: this.qualify(project, member, kind.move_path) } }
          : {}),
      };
    }) : [];
    return {
      ...value,
      ...(value.planningDrift && typeof value.planningDrift === "object" ? {
        planningDrift: {
          ...value.planningDrift,
          paths: qualifyPaths((value.planningDrift as { paths?: string[] }).paths),
        },
      } : {}),
      ...(Array.isArray(value.acquiredClaims) ? { acquiredClaims: qualifyPaths(value.acquiredClaims) } : {}),
      changes,
      ...(Array.isArray(value.releasedClaims) ? { releasedClaims: qualifyPaths(value.releasedClaims) } : {}),
      repoRoot: member.repoRoot,
      rootId: member.roots[0].id,
      rootIds: member.roots.map(({ id }) => id),
      scopePaths: qualifyPaths(value.scopePaths),
      ...(Array.isArray(value.claimedPaths) ? { claimedPaths: qualifyPaths(value.claimedPaths) } : {}),
      ...(Array.isArray(value.plannedPaths) ? { plannedPaths: qualifyPaths(value.plannedPaths) } : {}),
      ...(Array.isArray(value.adoptedPaths) ? { adoptedPaths: qualifyPaths(value.adoptedPaths) } : {}),
      ...(Array.isArray(value.addedClaims) ? { addedClaims: qualifyPaths(value.addedClaims) } : {}),
      ...(Array.isArray(value.removedClaims) ? { removedClaims: qualifyPaths(value.removedClaims) } : {}),
      ...(Array.isArray(value.skippedIgnoredPaths) ? { skippedIgnoredPaths: qualifyPaths(value.skippedIgnoredPaths) } : {}),
      ...(Array.isArray(value.retainedPaths) ? { retainedPaths: qualifyPaths(value.retainedPaths) } : {}),
      ...(Array.isArray(value.restoredPaths) ? { restoredPaths: qualifyPaths(value.restoredPaths) } : {}),
      ...(Array.isArray(value.stashedPaths) ? { stashedPaths: qualifyPaths(value.stashedPaths) } : {}),
      ...(Array.isArray(value.conflictedPaths) ? { conflictedPaths: qualifyPaths(value.conflictedPaths) } : {}),
    };
  }

  private aggregateResults(project: AgentEndpointProjectResolution, values: Array<{ member: RepoMember; result: object }>) {
    const members: Array<Record<string, unknown>> = values.map(({ member, result }) => this.decorateResult(project, member, result));
    // Unqualified roots read like a single repository: no member list and no root headings.
    const qualified = values.map(({ member }) => member.roots.some((root) => qualifiesGitArcRoot(project, root)));
    const lead = members.find((member) => typeof member.checkpointCommit === "string" && member.checkpointCommit.length > 0)
      ?? members[0]
      ?? {};
    const { rootId: _rootId, rootIds: _rootIds, ...unrooted } = lead;
    const first = qualified.some(Boolean) ? lead : unrooted;
    const arrays = (name: string) => members.flatMap((member) => Array.isArray(member[name]) ? member[name] as unknown[] : []);
    return {
      ...first,
      ...(members.some((member) => typeof member.phase === "string") ? {
        phase: members.some((member) => member.phase === "plan")
          ? "plan"
          : members.some((member) => member.phase === "active")
            ? "active"
            : members.some((member) => member.phase === "stashed")
              ? "stashed"
              : "resolved",
      } : {}),
      ...(members.every((member) => typeof member.unchanged === "boolean") ? { unchanged: members.every((member) => member.unchanged === true) } : {}),
      acquiredClaims: arrays("acquiredClaims"),
      changes: arrays("changes"),
      ...(members.every((member) => typeof member.hasUncommittedChanges === "boolean") ? {
        hasUncommittedChanges: members.some((member) => member.hasUncommittedChanges === true),
      } : {}),
      ...(qualified.some(Boolean) ? { members } : {}),
      noOp: members.length > 0 && members.every((member) => member.noOp === true),
      releasedClaims: arrays("releasedClaims"),
      restoredPaths: arrays("restoredPaths"),
      stashedPaths: arrays("stashedPaths"),
      conflictedPaths: arrays("conflictedPaths"),
      scopePaths: arrays("scopePaths"),
      claimedPaths: arrays("claimedPaths"),
      plannedPaths: arrays("plannedPaths"),
      adoptedPaths: arrays("adoptedPaths"),
      addedClaims: arrays("addedClaims"),
      removedClaims: arrays("removedClaims"),
      skippedIgnoredPaths: arrays("skippedIgnoredPaths"),
      retainedPaths: arrays("retainedPaths"),
      ...(members.some((member) => typeof member.diff === "string") ? {
        diff: members.map((member, index) => `${qualified[index] ? `### ${member.rootId}\n` : ""}${String(member.diff ?? "")}`).join("\n\n"),
      } : {}),
    };
  }

  private async executeClaimChanges(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "planClaims" | "arcClaims" }>,
    stackFamily?: GitArcStackFamily,
  ) {
    const additions = this.groupRootPaths(project, members, request.addPaths, request.roots.map((root) => ({
      rootId: root.rootId, paths: root.addPaths, adoptPaths: root.adoptPaths,
    })), request.adoptPaths);
    const removals = this.groupRootPaths(project, members, request.removePaths, request.roots.map((root) => ({
      rootId: root.rootId, paths: root.removePaths,
    })));
    await this.rejectMachinePaths(additions);
    this.rejectPatchRecords(project, additions);
    const scopes = new Map(await Promise.all(members.map(async (member) => [
      member.repoRoot,
      await this.local.readScope({ cwd: member.repoRoot, threadId: request.threadId }),
    ] as const)));
    const inheritedIntent = [...scopes.values()].find((scope) => scope)?.intentName;
    const changed = new Set([...additions, ...removals].map(({ member }) => member.repoRoot));
    const candidates = members.filter((member) => scopes.get(member.repoRoot) || changed.has(member.repoRoot));
    // Unnamed repositories join only when they hold scope this request edits: active claims under arc edits, any scope under plan edits.
    const joins = (member: RepoMember) => {
      const scope = scopes.get(member.repoRoot);
      if (changed.has(member.repoRoot) || !scope) return true;
      return request.action === "arcClaims" ? scope.phase !== "plan" : contributesScope(scope);
    };
    const joined = candidates.filter(joins);
    const selected = joined.length ? joined : candidates;
    if (!selected.length) selected.push(await this.callerMember(project, members, request));
    const starting = request.action === "arcClaims" || request.start;
    // Non-inherited starts replace unnamed repositories' scope with an empty plan while named repositories start.
    const startsMember = (member: RepoMember) => request.action === "arcClaims" || request.inherit || changed.has(member.repoRoot);
    const publishesOnly = starting && selected.some(startsMember)
      ? (member: RepoMember) => !startsMember(member)
      : () => false;
    const values = await this.runMembers(selected, async (member) => {
      const scope = scopes.get(member.repoRoot);
      const addition = additions.find((group) => group.member === member);
      const removePaths = removals.find((group) => group.member === member)?.paths ?? [];
      const input = {
        cwd: member.repoRoot, threadId: request.threadId,
        addPaths: addition?.paths ?? [], adoptPaths: addition?.adoptPaths ?? [], removePaths,
        inherit: request.inherit,
      };
      await this.absorbMachineBaseline(member, input.addPaths, input.adoptPaths);
      if (request.action === "arcClaims" && scope && !isEmptyPlan(scope)) return await this.local.editArcClaims(input);
      if (!scope && removePaths.length) throw new GitArcRejectionError({ reason: "unclaimedRemoval", paths: removePaths }, "Removed paths must exactly match inherited entries.");
      return await this.local.editPlanClaims({
        ...input,
        inherit: Boolean(scope) && request.inherit,
        intentName: request.action === "planClaims" ? request.intentName ?? (!scope ? inheritedIntent : undefined) : inheritedIntent,
        ...(request.action === "planClaims" ? { intentDescription: request.intentDescription } : {}),
        stackParentThreadId: stackFamily?.parentThreadId ?? null,
        start: starting && !publishesOnly(member),
      });
    }, undefined, "write", { project, threadId: request.threadId });
    return this.aggregateResults(project, values);
  }

  private async executePlan(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "plan" | "planStart" }>,
    stackFamily?: GitArcStackFamily,
  ) {
    const unnamed = !request.paths.length && !request.adoptPaths.length && !request.roots.length;
    const groups = this.groupRootPaths(project, members, request.paths, request.roots, request.adoptPaths, unnamed ? await this.callerMember(project, members, request) : undefined);
    await this.rejectMachinePaths(groups);
    this.rejectPatchRecords(project, groups);
    const values = await this.runMembers(groups.map(({ member }) => member), async (member) => {
      const group = groups.find((candidate) => candidate.member.repoRoot === member.repoRoot)!;
      await this.absorbMachineBaseline(member, group.paths, group.adoptPaths);
      const input = {
        adoptPaths: group.adoptPaths, cwd: member.repoRoot,
        intentDescription: request.intentDescription, intentName: request.intentName, paths: group.paths,
        stackParentThreadId: stackFamily?.parentThreadId ?? null, threadId: request.threadId,
      };
      return request.action === "plan"
        ? await this.local.createPlan(input)
        : await this.local.createAndStartPlan(input);
    }, undefined, "write", { project, threadId: request.threadId });
    return this.aggregateResults(project, values);
  }

  private async executePathMutation(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "arcAdd" | "arcAdopt" | "arcRemove" | "planAdd" | "planAdopt" | "planRemove" }>,
  ) {
    const groups = this.groupRootPaths(project, members, request.paths, request.roots);
    const removes = request.action === "planRemove" || request.action === "arcRemove";
    const adopts = request.action === "planAdopt" || request.action === "arcAdopt";
    if (!removes) await this.rejectMachinePaths(groups);
    const values = await this.runMembers(groups.map(({ member }) => member), async (member) => {
      const paths = groups.find((candidate) => candidate.member.repoRoot === member.repoRoot)!.paths;
      const input = { cwd: member.repoRoot, paths, threadId: request.threadId };
      if (!removes && !adopts) await this.absorbMachineBaseline(member, paths, []);
      switch (request.action) {
        case "planAdd": return await this.local.addToPlan(input);
        case "planAdopt": return await this.local.adoptIntoPlan(input);
        case "planRemove": return await this.local.removeFromPlan(input);
        case "arcAdd": return await this.local.addToArc(input);
        case "arcAdopt": return await this.local.adoptIntoArc(input);
        case "arcRemove": return await this.local.removeFromArc(input);
      }
    }, undefined, "write", { project, threadId: request.threadId });
    return this.aggregateResults(project, values);
  }

  private async executeRelease(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "arcRelease" }>,
  ) {
    const selectedPaths = request.paths?.length
      ? new Map(this.groupRootPaths(project, members, request.paths, []).map(group => [group.member.repoRoot, group.paths]))
      : null;
    const lifecycle = await this.findLifecycleStateInMembers(project, members, request.threadId);
    const claimedRepoRoots = new Set(lifecycle?.members
      .filter(({ claimedPaths }) => claimedPaths.length > 0)
      .map(({ repoRoot }) => repoRoot));
    const selected = members.filter((member) => selectedPaths
      ? selectedPaths.has(member.repoRoot) : claimedRepoRoots.has(member.repoRoot));
    const values = await this.runMembers(
      selected,
      async (member) => await this.local.releaseArc({
        cwd: member.repoRoot, disown: request.disown,
        paths: selectedPaths?.get(member.repoRoot) ?? [], threadId: request.threadId,
      }),
      request.disown ? undefined : async (member) => await this.local.assertArcReleasable({
        cwd: member.repoRoot, threadId: request.threadId,
      }),
      "write",
      { project, threadId: request.threadId },
    );
    return this.aggregateResults(project, values);
  }

  /** Settlement's Git gate: false while any repository holds live claims of the thread's own. Saved work never holds settlement. */
  async settleThread(project: AgentEndpointProjectResolution, threadId: string) {
    const members = await this.resolveRepoMembers(project);
    return await this.transitions.runMany(members.map(({ repoRoot }) => repoRoot), async () => {
      for (const member of members) {
        if (await this.local.hasLiveClaimsAtRepoRoot({ cwd: member.repoRoot, threadId })) return false;
      }
      return true;
    });
  }

  /** Drops settled threads' saved work (arc stash and dirt stashes) in every repository, files untouched. */
  async evictSavedWork(project: AgentEndpointProjectResolution, threadIds: readonly string[]) {
    const members = await this.resolveRepoMembers(project);
    for (const threadId of threadIds) {
      await this.transitions.runMany(members.map(({ repoRoot }) => repoRoot), async () => {
        const evictions: Array<GitArcPreparedOperation<unknown>> = [];
        for (const member of members) {
          const identity = { cwd: member.repoRoot, threadId };
          const dirt = await this.local.prepareDirtStashEviction(identity);
          if (dirt) evictions.push(dirt);
          if (await this.local.hasSavedArcStashAtRepoRoot(identity)) evictions.push(await this.local.prepareStashOperation(identity, "discard"));
        }
        await this.applyAll(evictions);
        if (evictions.length) await this.observeMemberClaims(members, { project, threadId });
      });
    }
  }

  /** Applies prepared operations in order, compensating the applied ones when a later one fails. */
  private async applyAll(operations: ReadonlyArray<GitArcPreparedOperation<unknown>>) {
    const applied: Array<GitArcPreparedOperation<unknown>> = [];
    for (const operation of operations) {
      try {
        await operation.apply();
        applied.push(operation);
      } catch (error) {
        const failures: unknown[] = [];
        for (const done of applied.reverse()) {
          try { await done.rollback(); } catch (rollbackError) { failures.push(rollbackError); }
        }
        if (failures.length) throw new AggregateError([error, ...failures], "Git arc operation failed and its compensation also failed.", { cause: error });
        throw error;
      }
    }
  }

  private async executeStashDirt(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "arcStashDirt" }>,
  ) {
    const groups = this.groupRootPaths(project, members, request.paths, []);
    const selected = new Map(groups.map(({ member, paths }) => [member.repoRoot, paths]));
    const values = await this.runPreparedMembers(
      members,
      async () => groups.map(({ member }) => member),
      member => this.local.prepareDirtStashOperation(
        { cwd: member.repoRoot, threadId: request.threadId },
        { kind: "stash", name: request.name, paths: selected.get(member.repoRoot) ?? [] },
      ),
      [{ project, threadId: request.threadId }],
    );
    return this.dirtStashResult(project, request.name, "stash", values);
  }

  private async executeUnstashDirt(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "arcUnstashDirt" }>,
  ) {
    const operation = request.discard ? "discard" as const : "unstash" as const;
    const values = await this.runPreparedMembers(
      members,
      async () => {
        const lifecycle = await this.findLifecycleStateInMembers(project, members, request.threadId);
        const holding = new Set(lifecycle?.members.filter(member => member.dirtStashes?.includes(request.name)).map(member => member.repoRoot));
        if (!holding.size) throw new GitArcRejectionError({ reason: "dirtStashNotFound", name: request.name });
        const selected = members.filter(member => holding.has(member.repoRoot));
        // Every repository's files are checked free before any is claimed, so a refusal claims nothing anywhere.
        if (operation === "unstash") {
          const claims = await Promise.all(selected.map(member => this.local.prepareDirtStashClaims(
            { cwd: member.repoRoot, threadId: request.threadId }, request.name,
          )));
          for (const claim of claims) await claim?.apply();
        }
        return selected;
      },
      member => this.local.prepareDirtStashOperation(
        { cwd: member.repoRoot, threadId: request.threadId }, { kind: operation, name: request.name },
      ),
      [{ project, threadId: request.threadId }],
    );
    return this.dirtStashResult(project, request.name, operation, values);
  }

  private dirtStashResult(
    project: AgentEndpointProjectResolution,
    name: string,
    operation: GitArcDirtStashResult["operation"],
    values: ReadonlyArray<{ member: RepoMember; result: GitArcDirtStashResult }>,
  ): GitArcDirtStashResult {
    const qualified = (pick: (result: GitArcDirtStashResult) => readonly string[]) => values.flatMap(({ member, result }) => (
      pick(result).map(candidate => this.qualify(project, member, candidate))
    ));
    const lead = values[0]?.result;
    if (!lead) throw new GitArcRejectionError({ reason: "missingWorkspaceMembers" }, "This workspace Git arc has no matching repository members.");
    return {
      checkpointCommit: lead.checkpointCommit, conflictedPaths: qualified(({ conflictedPaths }) => conflictedPaths),
      intentName: lead.intentName, name, operation, paths: qualified(({ paths }) => paths),
      scopePaths: qualified(({ scopePaths }) => scopePaths),
    };
  }

  private async runPreparedMembers<T>(
    members: readonly RepoMember[],
    select: () => Promise<readonly RepoMember[]>,
    prepare: (member: RepoMember) => Promise<GitArcPreparedOperation<T>>,
    observations: readonly { project: AgentEndpointProjectResolution; threadId: string }[],
  ) {
    return await this.transitions.runMany(members.map(({ repoRoot }) => repoRoot), async () => {
      try {
        const selected = await select();
        if (!selected.length) throw new GitArcRejectionError({ reason: "missingWorkspaceMembers" }, "This workspace Git arc has no matching repository members.");
        const prepared: Array<{ member: RepoMember; operation: GitArcPreparedOperation<T> }> = [];
        for (const member of selected) {
          try {
            prepared.push({ member, operation: await prepare(member) });
          } catch (error) {
            throw new WorkspaceGitArcMemberError({
              failedRootIds: member.roots.map(({ id }) => id), completedRootIds: [], stage: "preflight",
            }, error);
          }
        }
        const results: Array<{ member: RepoMember; result: T }> = [];
        const completed: typeof prepared = [];
        for (const { member, operation } of prepared) {
          try {
            results.push({ member, result: await operation.apply() });
            completed.push({ member, operation });
          } catch (error) {
            const operationError = new WorkspaceGitArcMemberError({
              failedRootIds: member.roots.map(({ id }) => id), completedRootIds: [], stage: "operation",
            }, error);
            const rollbackErrors: unknown[] = [];
            for (const saved of [...completed].reverse()) {
              try {
                await saved.operation.rollback();
              } catch (rollbackError) {
                rollbackErrors.push(rollbackError);
              }
            }
            if (rollbackErrors.length) {
              throw new AggregateError([operationError, ...rollbackErrors], "Workspace Git arc operation failed and member rollback also failed.", { cause: error });
            }
            throw operationError;
          }
        }
        return results;
      } finally {
        for (const observation of observations) await this.observeMemberClaims(members, observation);
      }
    });
  }

  private async executeStash(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "arcStash" | "arcUnstash" }>,
  ) {
    const values = await this.runPreparedMembers(
      members,
      async () => {
        const lifecycle = await this.findLifecycleStateInMembers(project, members, request.threadId);
        if (request.action === "arcStash" && lifecycle?.stashedPaths?.length) {
          throw new Error("This thread already has a stash. Restore or discard it before saving another.");
        }
        const selected = new Set(lifecycle?.members
          .filter(member => request.action === "arcStash" ? member.claimedPaths.length : member.stashedPaths?.length)
          .map(member => member.repoRoot));
        return members.filter(member => selected.has(member.repoRoot));
      },
      member => this.local.prepareStashOperation(
        { cwd: member.repoRoot, threadId: request.threadId },
        request.action === "arcStash" ? "stash" : "unstash",
      ),
      [{ project, threadId: request.threadId }],
    );
    return this.aggregateResults(project, values);
  }

  /** One workspace layer shares its id and title across every repository that had pending work to seal. */
  private async executeStack(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "arcStack" | "arcUnstack" }>,
    stackFamily?: GitArcStackFamily,
  ) {
    const identity = { threadId: request.threadId };
    const prepared = new Map<string, GitArcPreparedOperation<GitArcStackResult>>();
    const values = await this.runPreparedMembers(
      members,
      async () => {
        const operation = request.action === "arcStack"
          ? { action: "stack" as const, layerId: randomUUID(), sealedAt: new Date().toISOString(), stackChildThreadIds: stackFamily?.childThreadIds ?? [], title: request.title }
          : { action: "unstack" as const, layerId: await this.latestOwnStackLayerId(members, identity) };
        for (const member of members) {
          const value = await this.local.prepareStackOperation({ ...identity, cwd: member.repoRoot }, operation);
          if (value) prepared.set(member.repoRoot, value);
        }
        if (!prepared.size) {
          throw new GitArcRejectionError({ reason: request.action === "arcStack" ? "noProposalsToStack" : "noOwnStackLayer" });
        }
        return members.filter(member => prepared.has(member.repoRoot));
      },
      async member => prepared.get(member.repoRoot)!,
      [{ ...identity, project }],
    );
    const first = values[0]!.result;
    return {
      ...this.aggregateResults(project, values),
      layerId: first.layerId,
      ...(values.every(({ result }) => result.layerProposals) ? {
        layerProposals: values.flatMap(({ result }) => result.layerProposals!),
      } : {}),
      layerTitle: first.layerTitle,
      proposalIds: values.flatMap(({ result }) => result.proposalIds),
    };
  }

  private async latestOwnStackLayerId(members: readonly RepoMember[], identity: { threadId: string }) {
    const tops = await Promise.all(members.map(async member => await this.local.readTopStackLayer({ ...identity, cwd: member.repoRoot })));
    const latest = tops.flatMap(layer => layer ? [layer] : [])
      .sort((left, right) => right.sealedAt.localeCompare(left.sealedAt))[0];
    if (!latest) throw new GitArcRejectionError({ reason: "noOwnStackLayer" });
    return latest.layerId;
  }

  private async executeDiscardStash(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "arcDiscardStash" }>,
  ) {
    await this.runPreparedMembers(
      members,
      async () => {
        const lifecycle = await this.findLifecycleStateInMembers(project, members, request.threadId);
        const selected = new Set(lifecycle?.members.filter(member => member.stashedPaths?.length).map(member => member.repoRoot));
        return members.filter(member => selected.has(member.repoRoot));
      },
      member => this.local.prepareStashOperation({
        cwd: member.repoRoot, threadId: request.threadId,
      }, "discard"),
      [{ project, threadId: request.threadId }],
    );
    return { ok: true as const };
  }

  /** Moves a source's complete claims and stash to `input.threadId`, or only the selected live claims when `paths` is set. */
  async adopt(project: AgentEndpointProjectResolution, input: GitArcAdoptionInput, beforeTransfer?: () => Promise<void>, paths?: string[]) {
    const members = await this.resolveRepoMembers(project);
    if (paths) {
      const groups = this.groupRootPaths(project, members, paths, []);
      const selected = new Map(groups.map(group => [group.member.repoRoot, group.paths]));
      let stashMembers = new Set<string>();
      const values = await this.runPreparedMembers(
        members,
        async () => {
          await beforeTransfer?.();
          const source = await this.findLifecycleStateInMembers(project, members, input.source.threadId);
          stashMembers = new Set(source?.members.filter(member => member.stashedPaths?.length).map(member => member.repoRoot));
          assertGitArcAdoptionStashChoice(input, stashMembers.size > 0);
          return members.filter(member => selected.has(member.repoRoot)
            || gitArcAdoptionHandlesStash(input) && stashMembers.has(member.repoRoot));
        },
        member => this.local.prepareAdoption({
          ...input,
          cwd: member.repoRoot,
          selectedPaths: selected.get(member.repoRoot) ?? [],
          ...stashChoiceForMember(input, stashMembers.has(member.repoRoot)),
        }),
        [{ project, threadId: input.threadId }, { ...input.source, project }],
      );
      return this.aggregateResults(project, values);
    }
    let stashMembers = new Set<string>();
    const values = await this.runPreparedMembers(
      members,
      async () => {
        await beforeTransfer?.();
        const [source, caller] = await Promise.all([
          this.findLifecycleStateInMembers(project, members, input.source.threadId),
          this.findLifecycleStateInMembers(project, members, input.threadId),
        ]);
        stashMembers = new Set(source?.members.filter(member => member.stashedPaths?.length).map(member => member.repoRoot));
        assertGitArcAdoptionStashChoice(input, stashMembers.size > 0);
        if (input.transferStash === true && caller?.stashedPaths?.length) {
          throw new Error("The calling thread already has a stash. Adoption cannot replace it.");
        }
        const selected = new Set(source?.members
          .filter(member => {
            const sealed = new Set(member.stackLayers?.flatMap(({ proposalIds }) => proposalIds));
            return member.claimedPaths.length
              || member.proposals.some(({ status, proposalId }) => status === "proposed" && sealed.has(proposalId))
              || gitArcAdoptionHandlesStash(input) && member.stashedPaths?.length;
          })
          .map(member => member.repoRoot));
        return members.filter(member => selected.has(member.repoRoot));
      },
      member => this.local.prepareAdoption({
        ...input,
        cwd: member.repoRoot,
        ...stashChoiceForMember(input, stashMembers.has(member.repoRoot)),
      }),
      [{ project, threadId: input.threadId }, { ...input.source, project }],
    );
    return this.aggregateResults(project, values);
  }

  async releaseToChild(
    project: AgentEndpointProjectResolution,
    input: {
      cwd: string;
      threadId: string;
      destination: { threadId: string };
      paths: string[];
      fromPlan?: GitArcPlanTransferEdit;
      transferStash?: boolean;
      transferDirty?: boolean | undefined;
    },
    beforeTransfer?: () => Promise<void>,
  ) {
    const members = await this.resolveRepoMembers(project);
    if (!input.paths.length && !input.fromPlan && input.transferStash !== true) {
      throw new Error("Release to a subagent requires live claim paths, fromPlan or transferStash: true.");
    }
    const groups = this.groupRootPaths(project, members, input.paths, []);
    const selected = new Map(groups.map(group => [group.member.repoRoot, group.paths]));
    const planEdits = this.groupPlanEdits(project, members, input.fromPlan);
    let sourceHasStash = false;
    let stashMembers = new Set<string>();
    const values = await this.runPreparedMembers<object>(
      members,
      async () => {
        await beforeTransfer?.();
        if (input.fromPlan) {
          const source = { threadId: input.threadId };
          const resolved = await Promise.all(members.map(async member => ({
            member,
            selection: await this.local.resolvePlanTransfer({
              cwd: member.repoRoot, threadId: input.destination.threadId, source,
              addPaths: planEdits.get(member.repoRoot)?.addPaths ?? [], removePaths: planEdits.get(member.repoRoot)?.removePaths ?? [],
            }),
          })));
          if (!resolved.some(({ selection }) => selection)) {
            throw new GitArcRejectionError({ reason: "missingInactivePlan" }, "The subagent has no inactive plan to select claims from.");
          }
          for (const { member, selection } of resolved) {
            if (selection?.selectedPaths.length || selection?.editsPlan) {
              selected.set(member.repoRoot, selection.selectedPaths.map(value => path.join(member.repoRoot, value)));
            }
          }
          if (!selected.size && input.transferStash !== true) {
            throw new Error("The subagent's plan covers none of the releasing thread's claims, and the request edits nothing.");
          }
        }
        const parent = await this.findLifecycleStateInMembers(project, members, input.threadId);
        stashMembers = new Set(parent?.members.filter(member => member.stashedPaths?.length).map(member => member.repoRoot));
        sourceHasStash = stashMembers.size > 0;
        if (sourceHasStash && input.transferStash === undefined) {
          throw new Error("The source has saved stash. Set transferStash explicitly to true or false.");
        }
        if (!sourceHasStash && input.transferStash === true) {
          throw new Error("transferStash is true, but the source has no saved stash.");
        }
        const owned = new Set(parent?.members.filter(member => member.claimedPaths.length).map(member => member.repoRoot));
        return members.filter(member => selected.has(member.repoRoot) || owned.has(member.repoRoot)
          || input.transferStash === true && stashMembers.has(member.repoRoot));
      },
      async member => {
        const paths = selected.get(member.repoRoot);
        const planEdit = planEdits.get(member.repoRoot);
        if (paths || input.transferStash === true && stashMembers.has(member.repoRoot)) return await this.local.prepareReleaseToChild({
          cwd: member.repoRoot,
          threadId: input.destination.threadId,
          source: { threadId: input.threadId },
          selectedPaths: paths ?? [],
          ...(planEdit ? { planEdit } : {}),
          transferStash: transferStashForMember(input.transferStash, stashMembers.has(member.repoRoot)),
          ...(input.transferDirty === undefined ? {} : { transferDirty: input.transferDirty }),
        });
        const scope = await this.local.readScope({
          cwd: member.repoRoot, threadId: input.threadId,
        });
        if (!scope) throw new Error("The releasing thread's unaffected claims are unavailable.");
        const result = {
          checkpointCommit: scope.checkpointCommit, intentName: scope.intentName,
          kind: "arc" as const, phase: scope.phase, repoRoot: member.repoRoot,
          scopePaths: scope.claimedPaths, claimedPaths: scope.claimedPaths, releasedClaims: [],
          ...(scope.phase === "plan" ? { plannedPaths: scope.plannedPaths } : {}),
        };
        return { result, apply: async () => result, rollback: async () => {} };
      },
      [{ project, threadId: input.threadId }, { ...input.destination, project }],
    );
    return this.aggregateResults(project, values);
  }

  /** Plan edits per repository; repositories the edit doesn't name are absent. */
  private groupPlanEdits(project: AgentEndpointProjectResolution, members: readonly RepoMember[], fromPlan?: GitArcPlanTransferEdit) {
    const edits = new Map<string, GitArcPlanTransferEdit>();
    const editFor = (repoRoot: string) => {
      const edit = edits.get(repoRoot) ?? { addPaths: [], removePaths: [] };
      edits.set(repoRoot, edit);
      return edit;
    };
    for (const { member, paths } of this.groupRootPaths(project, members, fromPlan?.addPaths ?? [], [])) editFor(member.repoRoot).addPaths = paths;
    for (const { member, paths } of this.groupRootPaths(project, members, fromPlan?.removePaths ?? [], [])) editFor(member.repoRoot).removePaths = paths;
    return edits;
  }

  private async executeRefOperation(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "arcContinue" | "arcStart" }>,
    options: {
      beforeStart?: () => void;
      preflightClaims?: boolean;
      throwIfAborted?: () => void;
    } = {},
  ) {
    const refs = this.refsByRepo(project, members, request.refs);
    if (request.checkpointCommit) refs.set((await this.callerMember(project, members, request)).repoRoot, request.checkpointCommit);
    if (!refs.size) {
      if (request.action === "arcContinue") {
        for (const member of members) {
          const scope = await this.local.readScope({ cwd: member.repoRoot, threadId: request.threadId });
          if (scope && scope.phase !== "plan") refs.set(member.repoRoot, scope.checkpointCommit);
        }
      } else {
        for (const [repoRoot, ref] of await this.inactivePlanRefs(project, request.threadId)) refs.set(repoRoot, ref);
      }
    }
    const selected = members.filter((member) => refs.has(member.repoRoot));
    if (!selected.length && request.action === "arcStart") {
      throw new GitArcRejectionError({ reason: "missingInactiveMembers" },
        "This thread has no inactive plan to start; its arc may already be active.");
    }
    let started = false;
    const blockedClaims: GitArcPlanClaimCollisionResult["collisions"] = [];
    const values = await this.runMembers(
      selected,
      async (member) => {
        const checkpointCommit = refs.get(member.repoRoot)!;
        if (request.action === "arcStart") {
          if (!started) {
            options.throwIfAborted?.();
            options.beforeStart?.();
            started = true;
          }
          return await this.local.startArc({
            checkpointCommit, cwd: member.repoRoot, threadId: request.threadId,
          });
        }
        return await this.local.continueArc({
          checkpointCommit, cwd: member.repoRoot, threadId: request.threadId,
        });
      },
      options.preflightClaims ? async (member) => {
        options.throwIfAborted?.();
        const result = await this.local.findPlanClaimCollisions({
          checkpointCommit: refs.get(member.repoRoot),
          cwd: member.repoRoot,
          threadId: request.threadId,
        });
        blockedClaims.push(...result.collisions.map(collision => ({
          ...collision,
          overlaps: collision.overlaps.map(overlap => ({
            claimedPath: this.qualify(project, member, overlap.claimedPath),
            requestedPath: this.qualify(project, member, overlap.requestedPath),
          })),
        })));
        if (member === selected.at(-1) && blockedClaims.length) throw new WorkspaceGitArcWaitBlockedError(blockedClaims);
      } : undefined,
      "write",
      { project, threadId: request.threadId },
    );
    return this.aggregateResults(project, values);
  }

  private async executeInspection(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "compare" | "diff" }>,
    modifiedSince: number,
    signal?: AbortSignal,
  ) {
    const groups = this.groupRootPaths(project, members, request.paths ?? [], request.roots);
    const refs = this.refsByRepo(project, members, request.refs);
    if (request.ref) refs.set((await this.inspectionRefMember(project, members, request, request.ref)).repoRoot, request.ref);
    let selected = unique([...groups.map(({ member }) => member.repoRoot), ...refs.keys()])
      .map((repoRoot) => members.find((member) => member.repoRoot === repoRoot)!);
    if (!selected.length) {
      const lifecycle = await this.findLifecycleState(project, request.threadId);
      const plan = await this.findPlanState(project, request.threadId);
      selected = unique([...(lifecycle?.members ?? []), ...(plan?.members ?? [])].map(({ repoRoot }) => repoRoot))
        .map((repoRoot) => members.find((member) => member.repoRoot === repoRoot)!);
    }
    if (!selected.length) throw new GitArcRejectionError({ reason: "missingWorkspaceMembers" }, "This workspace Git arc has no matching repository members.");
    const selectedRepos = new Set(selected.map(({ repoRoot }) => repoRoot));
    const joined = await this.joinedMembers(members, request.threadId);
    const inspected = members.filter((member) => selectedRepos.has(member.repoRoot) || joined.includes(member));
    const values = await this.runMembers(inspected, async (member) => {
      const inspectionSnapshot = await this.local.createInspectionSnapshot(member.repoRoot, signal);
      const unclaimedDirt = this.local.listUnclaimedWorkspaceDirt({
        cwd: member.repoRoot,
        modifiedSince,
        signal,
      }, inspectionSnapshot);
      if (!selectedRepos.has(member.repoRoot)) {
        return { inspection: null, unclaimedDirtPaths: await unclaimedDirt };
      }
      const group = groups.find((candidate) => candidate.member.repoRoot === member.repoRoot);
      const input = {
        cwd: member.repoRoot, threadId: request.threadId,
        // Only diff pages show patch text; compare reads counts.
        patches: request.action === "diff",
        ...(group?.paths.length ? { paths: group.paths } : {}),
        ...(refs.get(member.repoRoot) ? { ref: refs.get(member.repoRoot) } : {}),
        ...(signal ? { signal } : {}),
      };
      const [inspection, unclaimedDirtPaths] = await Promise.all([
        this.local.compare(input, inspectionSnapshot),
        unclaimedDirt,
      ]);
      return {
        inspection,
        unclaimedDirtPaths,
      };
    }, undefined, "read");
    const inspectionValues = values.flatMap(({ member, result }) => (
      result.inspection ? [{ member, result: result.inspection }] : []
    ));
    const unclaimedDirtPaths = unique(values.flatMap(({ member, result }) => (
      this.withoutSilentPins(project, member, result.unclaimedDirtPaths).map((candidate) => this.qualify(project, member, candidate))
    ))).sort((left, right) => left.localeCompare(right));
    const aggregated = this.aggregateResults(project, inspectionValues);
    if (request.action === "compare") return { ...aggregated, unclaimedDirtPaths };

    const units = inspectionValues.flatMap(({ member, result }) => {
      const decorated = this.decorateResult(project, member, result);
      const changes = decorated.changes as GitCheckpointFileChange[];
      const rootId = decorated.rootId as string;
      const headed = member.roots.some((root) => root.id === rootId && qualifiesGitArcRoot(project, root));
      return changes.map((change) => ({
        change,
        content: change.diff,
        ...(headed ? { groupHeading: `### ${rootId}` } : {}),
      }));
    });
    const page = createGitArcDiffPage(units, {
      ...(request.page !== undefined ? { page: request.page } : {}),
      paginate: !request.paths?.length && !request.roots.some(({ paths }) => paths.length > 0),
    });
    const aggregatedMembers = Array.isArray(aggregated.members)
      ? aggregated.members.map((member) => ({ ...member, changes: [] }))
      : aggregated.members;
    return {
      ...aggregated,
      ...page,
      members: aggregatedMembers,
      unclaimedDirtPaths,
    };
  }

  private async createProposal(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "proposalCreate" }>,
  ) {
    const targetedAmend = Boolean(request.amendProposalId);
    const messageOnlyAmend = Boolean(targetedAmend && !request.amend && !request.paths?.length);
    const inferredMember = request.amendProposalId && !request.rootId
      ? await this.findProposalMember(members, { proposalId: request.amendProposalId, threadId: request.threadId })
      : null;
    const configuredMultiRoot = isConfiguredMultiRoot(project);
    if (configuredMultiRoot && !request.rootId && !inferredMember) {
      throw new GitArcRejectionError({ reason: "missingProposalRoot" }, "A multi-root Git arc proposal requires rootId so one proposal cannot cross projects.");
    }
    // An unnamed proposal reads its paths from the caller's root and belongs to the one root they name.
    const callerPaths = inferredMember || request.rootId
      ? undefined
      : request.paths?.map((value) => this.parseRootPath(project, value, project.root.id));
    const pathRoots = unique(callerPaths?.map(({ root: pathRoot }) => pathRoot.id) ?? []);
    const unnamedMember = !inferredMember && !request.rootId && pathRoots.length !== 1 ? await this.callerMember(project, members, request) : null;
    const root = inferredMember?.roots[0]
      ?? (unnamedMember ? unnamedMember.roots.find(({ id }) => id === project.root.id) ?? unnamedMember.roots[0] : undefined)
      ?? this.findRoot(project, request.rootId ?? pathRoots[0]!);
    const member = inferredMember ?? unnamedMember ?? this.memberForRoot(members, root);
    const requestedPaths = callerPaths ?? request.paths?.map((value) => this.parseRootPath(project, value, root.id));
    if (requestedPaths?.some((candidate) => candidate.root.id !== root.id)) {
      throw new GitArcRejectionError({ reason: "crossRootProposal", rootId: root.id }, `A Git arc proposal for ${root.id} cannot include paths from another workspace root.`);
    }
    let selectedPaths = requestedPaths?.map(({ absolute }) => absolute);
    if (!messageOnlyAmend && !selectedPaths?.length && configuredMultiRoot) {
      const state = await this.local.findLifecycleState({ cwd: member.repoRoot, threadId: request.threadId });
      selectedPaths = state?.claimedPaths.filter((candidate) => this.rootForRepoPath(member, candidate).id === root.id) ?? [];
    }
    if (!messageOnlyAmend && configuredMultiRoot && !request.amend && !selectedPaths?.length) {
      throw new GitArcRejectionError({ reason: "noClaimedRootPaths", rootId: root.id }, `Workspace root ${root.id} has no claimed paths to propose.`);
    }
    const values = await this.runMembers([member], async () => await this.local.createProposal({
      amend: request.amend,
      ...(request.amendProposalId ? { amendProposalId: request.amendProposalId } : {}),
      cwd: member.repoRoot, description: request.description,
      ...(request.freshDescription !== undefined ? { freshDescription: request.freshDescription } : {}),
      ...(request.freshTitle ? { freshTitle: request.freshTitle } : {}),
      ...(selectedPaths?.length ? { paths: selectedPaths } : {}),
      threadId: request.threadId, title: request.title,
    }), undefined, "write", { project, threadId: request.threadId });
    const proposal = values[0]!.result;
    return { ...proposal, ...(qualifiesGitArcRoot(project, root) ? { rootId: root.id } : {}) };
  }

  /**
   * Lands proposals in order, each consecutive same-repository run under one hold of its member's gate, so observers
   * read between runs; each repository's worktree is captured once, when its first run lands. The first failure stops
   * the batch and is returned; `onAdvance` runs synchronously inside the gate as the acceptance moves past each proposal.
   */
  async commitProposals(
    project: AgentEndpointProjectResolution,
    request: Extract<GitCheckpointRequest, { action: "proposalCommitMany" }>,
    onAdvance?: (proposalId: string) => void,
  ) {
    const members = await this.resolveRepoMembers(project);
    const located = await Promise.all(request.entries.map(async entry => ({
      entry, member: await this.findProposalMember(members, { ...request, proposalId: entry.proposalId }),
    })));
    const runs: Array<{ entries: GitArcProposalCommitEntry[]; member: RepoMember }> = [];
    for (const { entry, member } of located) {
      const last = runs.at(-1);
      if (last?.member === member) last.entries.push(entry);
      else runs.push({ entries: [entry], member });
    }
    const identity = { threadId: request.threadId };
    const worktrees = new Map<RepoMember, GitWorktreeSnapshot>();
    const landed: Array<{ member: RepoMember; receipt: GitCheckpointProposal }> = [];
    let failed: { error: unknown; proposalId: string } | null = null;
    const landRun = async ({ entries, member }: (typeof runs)[number]) => await this.transitions.runMany([member.repoRoot], async () => {
      // Other writers may have run while the gate was yielded, so ref facts restart with every run.
      WorkbenchGitRepository.forgetRefFacts(member.repoRoot);
      const detached = await this.nestedDetachedHead(member);
      if (detached) return { failed: { error: detached, proposalId: entries[0]!.proposalId }, landed: [] };
      let worktree = worktrees.get(member);
      if (!worktree) {
        worktree = await this.local.captureAcceptanceWorktree({
          ...identity, cwd: member.repoRoot, entries: located.filter(item => item.member === member).map(item => item.entry),
        });
        worktrees.set(member, worktree);
      }
      return await this.local.commitProposals({ ...identity, cwd: member.repoRoot, entries, onAdvance, worktree });
    });
    // One operation scope keeps the object reader and identity facts across runs.
    const batchScope = GitObjectReadSession.share();
    try {
      for (const run of runs) {
        const result = await GitObjectReadSession.run(() => landRun(run), batchScope);
        landed.push(...result.landed.map(receipt => ({ member: run.member, receipt: this.withProposalRoot(run.member, receipt) })));
        if (result.failed) {
          failed = result.failed;
          break;
        }
      }
    } finally {
      try {
        await batchScope.close();
      } finally {
        await this.observeMemberClaims([...worktrees.keys()], { ...identity, project });
      }
    }
    // Every landed run records once the batch's leases are released, so consecutive submodule acceptances share one bump.
    const records = await this.recordNestedLandings(project, landed.map(({ member }) => member));
    return { failed, landed: landed.map(({ member, receipt }) => this.withNestedRecord(project, member, receipt, records)) };
  }

  /**
   * How a submodule member's landings record in the folder registering them, which its root names: pinned commits-mode
   * ones bump a gitlink, patch-mode ones commit their patch file. Null for other members.
   */
  private nestedRecordTarget(project: AgentEndpointProjectResolution, member: RepoMember) {
    const root = member.roots.find(isNestedGitSubmoduleRoot);
    if (!root || (root.nested.mode === "commits" && !root.nested.pinned)) return null;
    const registeredBy = root.nested.registeredBy;
    const into = project.project.roots.find(candidate => comparable(candidate.root) === comparable(registeredBy))?.name ?? path.basename(registeredBy);
    return root.nested.mode === "patch" ? { kind: "patch" as const, into, patch: root.nested.patch } : { kind: "bump" as const, into };
  }

  /** Submodule commits must land on a branch, or the next submodule update orphans them. */
  private async nestedDetachedHead(member: RepoMember) {
    const root = member.roots.find(isNestedGitSubmoduleRoot);
    if (!root || await new WorkbenchGitRepository(member.repoRoot).symbolicHead()) return null;
    const action = root.nested.mode === "patch" ? `Run \`wb git submodule sync ${root.id}\`` : `Switch ${root.id} to a branch`;
    return new GitArcRejectionError({ reason: "nestedDetachedHead", rootId: root.id }, `${action} before accepting.`);
  }

  private async recordNestedLandings(project: AgentEndpointProjectResolution, members: readonly RepoMember[]) {
    const moved = [...new Set(members)].filter(member => this.nestedRecordTarget(project, member));
    if (!moved.length) return new Map<string, NestedRootRecordReport>();
    const landing = new WorkbenchNestedRootLanding(this.transitions);
    return await landing.recordHeadMoves(moved.map(member => member.repoRoot));
  }

  private withNestedRecord<T extends GitCheckpointProposal>(
    project: AgentEndpointProjectResolution,
    member: RepoMember,
    proposal: T,
    records?: ReadonlyMap<string, NestedRootRecordReport>,
  ): T {
    const target = this.nestedRecordTarget(project, member);
    // Only a landing knows whether its record happened, so a later read of a landed proposal states nothing.
    if (!target || (!records && proposal.status !== "proposed")) return proposal;
    const failure = records ? records.get(path.resolve(member.repoRoot))?.failure ?? null : null;
    return { ...proposal, nestedRecord: { ...target, failure } };
  }

  private withProposalRoot<T extends { paths: string[] }>(member: RepoMember, result: T) {
    return { ...result, rootId: this.proposalRootId(member, result.paths) };
  }

  /** The workspace root holding a proposal's first path, else the member's first root. */
  private proposalRootId(member: RepoMember, paths: readonly string[]) {
    return unique(paths.map((candidate) => this.rootForRepoPath(member, candidate).id))[0] ?? member.roots[0].id;
  }

  /** Proposal ids name their own repository; arc SHAs, which linked worktrees share, stay with the caller's root. */
  private async inspectionRefMember(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: { threadId: string },
    ref: string,
  ) {
    const callerMember = await this.callerMember(project, members, request);
    if (members.length === 1 || /^[a-f0-9]{7,64}$/iu.test(ref)) return callerMember;
    try {
      return await this.findProposalMember(members, { ...request, proposalId: ref });
    } catch (error) {
      // An unknown id is reported by the caller root's own inspection.
      if (error instanceof GitArcRejectionError && error.rejection.reason === "proposalNotFound") return callerMember;
      throw error;
    }
  }

  private async findProposalMember(members: readonly RepoMember[], request: { proposalId: string; threadId: string }) {
    // A single repository needs no probe; its own operation reports a missing proposal.
    if (members.length === 1) return members[0];
    for (const member of members) {
      try {
        await this.local.getProposal({ cwd: member.repoRoot, includeNewer: false, proposalId: request.proposalId, threadId: request.threadId });
        return member;
      } catch (error) {
        if (!(error instanceof GitArcRejectionError) || error.rejection.reason !== "proposalNotFound") throw error;
      }
    }
    throw new GitArcRejectionError({ reason: "proposalNotFound", proposalId: request.proposalId }, `Git arc proposal not found: ${request.proposalId}`);
  }

  private async executeProposalOperation(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "proposalCommit" | "proposalRescind" | "proposalState" }>,
  ) {
    const member = await this.findProposalMember(members, request);
    const values = await this.runMembers([member], async () => {
      if (request.action === "proposalState") return await this.local.getProposal({ ...request, cwd: member.repoRoot });
      if (request.action === "proposalRescind") return await this.local.rescindProposal({ ...request, cwd: member.repoRoot });
      const detached = await this.nestedDetachedHead(member);
      if (detached) throw detached;
      return await this.local.commitProposal({ ...request, cwd: member.repoRoot });
    }, undefined, request.action === "proposalState" ? "read" : "write", request.action === "proposalState" ? undefined : {
      project,
      threadId: request.threadId,
    });
    const result = values[0]!.result;
    const placed = { ...result, rootId: this.proposalRootId(member, "paths" in result && Array.isArray(result.paths) ? result.paths : []) };
    if (!("mode" in placed)) return placed;
    const records = request.action === "proposalCommit" ? await this.recordNestedLandings(project, [member]) : undefined;
    return this.withNestedRecord(project, member, placed, records);
  }

  /** A restack rewrites one repository's stack, so every named proposal must live in the same member. */
  private async executeRestack(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "arcRestack" }>,
  ) {
    const proposalIds = [...new Set([
      ...request.drop,
      ...request.strip.map(({ proposalId }) => proposalId),
      ...request.fold.flatMap(({ into, proposalId }) => [proposalId, into]),
    ])];
    if (!proposalIds.length) throw new GitArcRejectionError({ reason: "emptyRestack" });
    const owners = await Promise.all(proposalIds.map(async proposalId => await this.findProposalMember(members, { ...request, proposalId })));
    const member = owners[0]!;
    if (owners.some(owner => owner.repoRoot !== member.repoRoot)) {
      throw new GitArcRejectionError({ reason: "invalidRestackTarget" }, "A restack can only edit proposals in one repository.");
    }
    const values = await this.runMembers([member], async () => await this.local.restackArc({ ...request, cwd: member.repoRoot }), undefined, "write", {
      project,
      threadId: request.threadId,
    });
    return { ...values[0]!.result, rootId: this.proposalRootId(member, values[0]!.result.releasedClaims) };
  }

  private async executeRestore(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "restore" }>,
    scratch?: string,
  ) {
    const revision = request.checkpointCommit ? parseProcessDocumentRevision(request.checkpointCommit) : null;
    const inScratch = (candidate: string) => revision !== null && Boolean(scratch) && path.isAbsolute(candidate) && isInside(path.resolve(candidate), scratch!);
    const scratchPaths = (request.paths ?? []).filter(inScratch);
    const projectPaths = (request.paths ?? []).filter(candidate => !inScratch(candidate));
    if (!scratchPaths.length) return this.aggregateResults(project, await this.restoreProjectPaths(project, members, request));
    const restoredScratch = await this.restoreScratchDocuments(project, members, request.threadId, scratch!, revision!, scratchPaths);
    if (!projectPaths.length && !request.roots.length) return restoredScratch;
    const restored = this.aggregateResults(project, await this.restoreProjectPaths(project, members, { ...request, paths: projectPaths }));
    // Scratch paths are already absolute; qualifying them against a repository root would garble them.
    return {
      ...restored,
      restoredPaths: [...restored.restoredPaths, ...restoredScratch.restoredPaths],
      scopePaths: [...restored.scopePaths, ...restoredScratch.scopePaths],
    };
  }

  private async restoreScratchDocuments(
    project: AgentEndpointProjectResolution, members: readonly RepoMember[], threadId: string, scratch: string, revision: number, paths: readonly string[],
  ) {
    const member = await this.scratchMember(project, members, threadId);
    if (!member) throw new GitArcRejectionError({ reason: "rootNotRepository", rootId: project.root.id }, "This thread has no process document backups here.");
    const [value] = await this.runMembers([member], async () => await this.local.restoreScratchProcessDocuments({
      cwd: member.repoRoot, paths, revision, scratch, threadId,
    }), undefined, "write", { project, threadId });
    return value!.result;
  }

  private async restoreProjectPaths(
    project: AgentEndpointProjectResolution,
    members: readonly RepoMember[],
    request: Extract<GitCheckpointRequest, { action: "restore" }>,
  ) {
    const groups = this.groupRootPaths(project, members, request.paths ?? [], request.roots);
    const refs = this.refsByRepo(project, members, request.refs);
    if (request.checkpointCommit) {
      // Backups live in each document's own repository, whichever repository the caller sits in.
      const targets = parseProcessDocumentRevision(request.checkpointCommit) === null
        ? [await this.inspectionRefMember(project, members, request, request.checkpointCommit)]
        : groups.length ? groups.map(({ member }) => member) : [await this.callerMember(project, members, request)];
      for (const member of targets) refs.set(member.repoRoot, request.checkpointCommit);
    }
    // Any named ref makes the request historical, so a root it misses must fail rather than land on that root's baseline.
    const refFree = !refs.size && !request.confirmRestore;
    if (request.confirmRestore && !refs.size) {
      const lifecycle = await this.findLifecycleState(project, request.threadId);
      for (const member of lifecycle?.members ?? []) refs.set(member.repoRoot, member.checkpointCommit);
    }
    const selected = unique([...groups.map(({ member }) => member.repoRoot), ...refs.keys()])
      .map((repoRoot) => members.find((member) => member.repoRoot === repoRoot)!);
    const values = await this.runMembers(selected, async (member) => {
      const group = groups.find((candidate) => candidate.member.repoRoot === member.repoRoot);
      const checkpointCommit = refs.get(member.repoRoot);
      if (!checkpointCommit && !(refFree && group?.paths.length)) throw new GitArcRejectionError({ reason: "missingRestoreRef", rootId: member.roots[0]!.id }, `Restore is missing the current ref for ${member.roots[0]!.id}.`);
      return await this.local.restore({
        ...(checkpointCommit ? { checkpointCommit } : {}), confirmRestore: request.confirmRestore, cwd: member.repoRoot,
        ...(group?.paths.length ? { paths: group.paths } : {}), threadId: request.threadId,
      });
    }, undefined, "write", { project, threadId: request.threadId });
    return values;
  }

  private aggregateLifecycle(
    project: AgentEndpointProjectResolution,
    values: Array<{ member: RepoMember; state: GitArcLifecycleState }>,
  ): WorkspaceGitArcLifecycleState {
    const placed = values.map(({ member, state }) => state.proposals.map(({ paths, ...proposal }): WorkspaceGitArcProposalState => ({
      ...proposal, rootId: this.proposalRootId(member, paths),
    })));
    const members = values.map(({ member, state }, index): WorkspaceGitArcMemberState => ({
      ...state,
      claimedPaths: state.claimedPaths.map((candidate) => this.qualify(project, member, candidate)),
      ...(state.stashedPaths?.length ? {
        stashedPaths: state.stashedPaths?.map((candidate) => this.qualify(project, member, candidate)) ?? [],
      } : {}),
      // Summaries ride the aggregate proposals only, so each one is published once.
      proposals: placed[index].map(({ summary: _summary, ...proposal }) => proposal),
      repoRoot: member.repoRoot,
      rootId: member.roots[0].id,
      rootIds: member.roots.map(({ id }) => id),
    }));
    const first = members[0];
    const phase = members.some(({ phase }) => phase === "active")
      ? "active" as const
      : members.some(({ phase }) => phase === "stashed")
        ? "stashed" as const
        : "resolved" as const;
    // Workspace layers share ids across repositories; seal time orders layers that only some repositories hold.
    const stackLayers = new Map<string, NonNullable<GitArcLifecycleState["stackLayers"]>[number]>();
    for (const layer of members.flatMap(({ stackLayers: memberLayers }) => memberLayers ?? [])) {
      const existing = stackLayers.get(layer.layerId);
      stackLayers.set(layer.layerId, existing
        ? { ...existing, proposalIds: [...existing.proposalIds, ...layer.proposalIds] }
        : { ...layer, proposalIds: [...layer.proposalIds] });
    }
    return {
      checkpointCommit: first.checkpointCommit,
      claimedPaths: members.flatMap(({ claimedPaths }) => claimedPaths),
      intentDescription: first.intentDescription,
      intentName: first.intentName,
      members,
      phase,
      proposals: placed.flat(),
      ...(stackLayers.size ? {
        stackLayers: [...stackLayers.values()].sort((left, right) => left.sealedAt.localeCompare(right.sealedAt)),
      } : {}),
      threadId: first.threadId,
      updatedAt: members.map(({ updatedAt }) => updatedAt).sort().at(-1) ?? first.updatedAt,
      stashedPaths: members.flatMap(({ stashedPaths }) => stashedPaths ?? []),
      ...(members.some(({ dirtStashes }) => dirtStashes?.length) ? {
        dirtStashes: [...new Set(members.flatMap(({ dirtStashes }) => dirtStashes ?? []))].sort(),
      } : {}),
    };
  }

  private aggregatePlan(
    project: AgentEndpointProjectResolution,
    values: Array<{ member: RepoMember; state: GitArcPlanState }>,
  ): WorkspaceGitArcPlanState {
    const members = values.map(({ member, state }): WorkspaceGitArcPlanMemberState => ({
      ...state,
      repoRoot: member.repoRoot,
      rootId: member.roots[0].id,
      rootIds: member.roots.map(({ id }) => id),
      scopePaths: state.scopePaths.map((candidate) => this.qualify(project, member, candidate)),
    }));
    const first = members[0];
    return {
      checkpointCommit: first.checkpointCommit,
      intentDescription: first.intentDescription,
      intentName: first.intentName,
      members,
      scopePaths: members.flatMap(({ scopePaths }) => scopePaths),
      threadId: first.threadId,
      updatedAt: members.map(({ updatedAt }) => updatedAt).sort().at(-1) ?? first.updatedAt,
    };
  }
}
