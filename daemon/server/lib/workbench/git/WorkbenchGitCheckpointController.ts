/*
 * Exports:
 * - default WorkbenchGitCheckpointController: route plan, lifecycle, stack (including restacks), proposal, arc and dirt stash, claim-view and edit-session owners; orchestrate inspection, edit-session claiming and restoration.
 * - GitArcNoopResult: ignored-path no-op result.
 * - GitArcLifecycleState: registered lifecycle projection.
 * - GitArcDurableProposalReader: permanent-history proposal ids that lifecycle projections leave out.
 * - GitArcPlanClaimCollisionResult: inactive-plan collision facts.
 * - GitArcReleaseResult: released ownership result.
 * - GitArcStashResult: whole-arc stash or unstash result.
 * - GitArcActiveClaim/GitArcPlanState/GitArcProposalStatus: active, planned and proposal state.
 * - GitArcInspectionSnapshot: one shared repository, HEAD, tree and registry view per inspection.
 * - GitCheckpointDirtyPathsError/GitCheckpointIgnoredPathsError: rejected ownership paths.
 * - GitCheckpointCreateResult/GitCheckpointCompareResult/GitCheckpointDiffResult/GitCheckpointProposalReceipt/GitArcRetentionResult: controller results.
 * Notable members: readCommitTimes reads committer times for durable-commit backfill; absorbMachineBaseline moves a
 * machine worktree's HEAD over unowned requested paths before scope is published or acquired.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type {
  GitArcProposalCommitEntry,
  GitArcRestackEdits,
  GitArcStackResult,
  GitCheckpointFileChange,
  GitCheckpointProposal,
  GitCheckpointRequest,
} from "workbench-shared/workbench/git/checkpoint-contracts";
import type { GitArcRestackResult } from "workbench-shared/workbench/git/git-arc-restack";
import { GitArcMissingClaimSetError } from "workbench-shared/workbench/git/git-arc-failures";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import { assertSelectedLiveClaims, type GitArcClaimChanges, type GitArcPlanningDrift } from "workbench-shared/workbench/git/git-arc-state";
import GitArcLifecycleController from "./GitArcLifecycleController";
import GitArcClaimOwnershipController from "./GitArcClaimOwnershipController";
import GitArcRegistry, {
  getGitArcLiveClaimPaths,
  listGitArcUnclaimedPaths,
  type GitArcCollision,
  type GitArcRegistryEntry,
} from "./GitArcRegistry";
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import { gitArcStateEnabled } from "./arc-state/git-arc-state-switch";
import { createGitArcDiffPage, type GitArcDiffPage } from "workbench-shared/workbench/git/git-arc-diff-pages";
import GitArcEditSessionController, { type GitArcClaimPathStates, type GitArcEditArcPort } from "./GitArcEditSessionController";
import { expandGitArcClaimPaths } from "./git-arc-claim-expansion";
import GitArcPlanController, {
  partitionIgnoredGitArcPaths,
  rejectIgnoredGitArcPaths,
  type GitArcNoopResult,
  type GitArcPlanState,
  type GitArcStartResult,
} from "./GitArcPlanController";
import GitArcProposalController, {
  type GitArcDurableProposalReader,
  type GitArcLifecycleState,
  type GitCheckpointProposalReceipt,
} from "./GitArcProposalController";
import GitArcProposalDiffController from "./GitArcProposalDiffController";
import {
  passthroughGitArcThreadIdentityResolver,
  type GitArcThreadIdentityResolver,
} from "./git-arc-thread-identity";
import GitArcRetentionController, { type GitArcRetentionResult } from "./GitArcRetentionController";
import GitArcStackController from "./GitArcStackController";
import GitArcStackEditor from "./GitArcStackEditor";
import GitArcHistorySession, { type GitArcHistoryOperation } from "./GitArcHistorySession";
import GitArcClaimViewController, { type GitArcClaimViewInput, type GitArcHeldContentsInput } from "./GitArcClaimViewController";
import GitCheckpointStore from "./GitCheckpointStore";
import GitObjectReadSession from "./GitObjectReadSession";
import GitProcessDocumentStore from "./GitProcessDocumentStore";
import { absorbMachineBaseline } from "./machine-git-baseline";
import GitArcClaimLossStore from "./GitArcClaimLossStore";
import GitArcStashController from "./GitArcStashController";
import GitArcDirtStashController, { type GitArcDirtStashOperation } from "./GitArcDirtStashController";
import GitArcOwnershipTransferController, { type GitArcAdoptionInput, type GitArcPlanTransferInput, type GitArcSelectedTransferInput } from "./GitArcOwnershipTransferController";
import { collectGitArcDrift } from "./git-arc-drift";
import { prepareContinuedOutcome, prepareGuardReturns, type GitArcGuardReturn } from "./git-arc-guard-returns";
import type { GitArcStatus } from "workbench-shared/workbench/git/git-arc-status";
import type { GitArcInvalidatedProposal } from "workbench-shared/workbench/git/git-arc-receipts";
import WorkbenchGitRepository, { type GitWorktreeSnapshot } from "./WorkbenchGitRepository";
import { parseGitRawDate } from "./GitObjectWriter";
import {
  type ArcOutcome,
  checkpointMessage,
  type CheckpointKind,
  type CheckpointMetadata,
  type GitArcProposalStatus,
  normalizeThreadId,
  parseProcessDocumentRevision,
} from "workbench-shared/workbench/git/git-arc-storage";

export type { GitArcProposalStatus } from "workbench-shared/workbench/git/git-arc-storage";
export { GitCheckpointDirtyPathsError, GitCheckpointIgnoredPathsError } from "./GitArcPlanController";
export type { GitArcPlanState } from "./GitArcPlanController";
export type { GitArcNoopResult } from "./GitArcPlanController";
export type { GitArcDurableProposalReader, GitArcLifecycleState, GitCheckpointProposalReceipt } from "./GitArcProposalController";
export type { GitArcRetentionResult } from "./GitArcRetentionController";

export interface GitArcActiveClaim extends GitArcRegistryEntry {
  proposalStatus: GitArcProposalStatus | null;
}

export interface GitArcPlanClaimCollisionResult {
  checkpointCommit: string;
  collisions: GitArcCollision[];
  repoRoot: string;
  scopePaths: string[];
}

export interface GitArcInspectionSnapshot extends GitWorktreeSnapshot {
  entries: GitArcRegistryEntry[];
  repository: WorkbenchGitRepository;
}


interface ControllerInput {
  cwd: string;
  threadId: string;
}

interface CheckpointInput extends ControllerInput {
  checkpointCommit: string;
}

interface GitArcRestoreResult {
  checkpointCommit: string;
  checkpointRef: string;
  intentName: string | null;
  repoRoot: string;
  restored: true;
  restoredPaths?: string[];
  scopePaths: string[];
}

const ARC_SHA = /^[a-f0-9]{7,64}$/iu;

export interface GitCheckpointCreateResult {
  phase?: "plan" | "active" | "stashed" | "resolved";
  checkpointCommit: string;
  checkpointRef: string;
  intentName: string | null;
  kind: CheckpointKind;
  planningDrift?: GitArcPlanningDrift;
  repoRoot: string;
  scopePaths: string[];
  skippedIgnoredPaths?: string[];
}

export interface GitArcReleaseResult extends GitCheckpointCreateResult {
  claimedPaths?: string[];
  /** Proposals of the releasing thread that lost their files to the receiver. */
  invalidatedProposals?: GitArcInvalidatedProposal[];
  plannedPaths?: string[];
  releasedClaims: string[];
  unchanged?: boolean;
}

export interface GitArcStashResult extends GitCheckpointCreateResult {
  conflictedPaths: string[];
  stashedPaths: string[];
}

type GitArcContinuationResult = GitCheckpointCreateResult;

export interface GitCheckpointCompareResult {
  phase?: "plan" | "active" | "stashed" | "resolved" | "workspace";
  changes: GitCheckpointFileChange[];
  checkpointCommit: string;
  checkpointRef: string;
  hasUncommittedChanges?: boolean;
  intentName: string | null;
  proposalId?: string;
  repoRoot: string;
  scopePaths: string[];
}

export interface GitCheckpointDiffResult extends GitCheckpointCompareResult, GitArcDiffPage {}

interface ReadCheckpointResult {
  checkpointCommit: string;
  checkpointRef: string;
  metadata: CheckpointMetadata | null;
  parent: string | null;
}

function isArcMetadata(metadata: CheckpointMetadata | null): metadata is CheckpointMetadata {
  return Boolean(metadata && (metadata.kind === "arc" || metadata.kind === "implement") && metadata.scopePaths.length);
}

function requireArcMetadata(checkpoint: ReadCheckpointResult) {
  if (!isArcMetadata(checkpoint.metadata)) {
    throw new GitArcMissingClaimSetError();
  }
  return checkpoint.metadata;
}

async function resolveRepoRoot(cwd: string) {
  return (await WorkbenchGitRepository.open(cwd)).root;
}

async function readArcOutcome(repository: WorkbenchGitRepository, threadId: string, sourceCheckpoint: string) {
  return await new GitCheckpointStore(repository).readOutcome(threadId, sourceCheckpoint);
}

async function prepareArcOutcome(repository: WorkbenchGitRepository, threadId: string, outcome: ArcOutcome) {
  return await new GitCheckpointStore(repository).prepareOutcome(threadId, outcome);
}

function checkpointRefName(repoRoot: string, threadId: string, commit: string) {
  return new GitCheckpointStore(new WorkbenchGitRepository(repoRoot)).checkpointRefName(threadId, commit);
}

async function readCheckpoint(repoRoot: string, threadId: string, rawCommit: string): Promise<ReadCheckpointResult> {
  return await new GitCheckpointStore(new WorkbenchGitRepository(repoRoot)).readCheckpoint(threadId, rawCommit);
}

async function readRestorableCheckpoint(repoRoot: string, threadId: string, rawCommit: string) {
  const repository = new WorkbenchGitRepository(repoRoot);
  const checkpoint = await readCheckpoint(repoRoot, threadId, rawCommit);
  const currentHead = await repository.headOrNull();
  if (checkpoint.parent !== currentHead) throw new Error("Checkpoint parent differs from current HEAD. Ask the user before overriding.");
  return checkpoint;
}

export default class WorkbenchGitCheckpointController {
  private readonly plans: GitArcPlanController;
  private readonly proposals: GitArcProposalController;
  private readonly lifecycle: GitArcLifecycleController;
  private readonly stashes: GitArcStashController;
  private readonly dirtStashes: GitArcDirtStashController;
  private readonly transfers: GitArcOwnershipTransferController;
  private readonly views: GitArcClaimViewController;
  /** Active-arc facts and claim publication edit sessions borrow. */
  readonly editArcPort: GitArcEditArcPort;
  readonly editSessions: GitArcEditSessionController;

  constructor(
    proposalDiffs = new GitArcProposalDiffController(),
    private readonly resolveThreadIdentity: GitArcThreadIdentityResolver = passthroughGitArcThreadIdentityResolver,
    private readonly legacyDiffs?: Pick<import("../../../database/WorkbenchDatabaseController").default, "readLegacyDiffArtifact">,
    readDurableProposalIds?: GitArcDurableProposalReader,
  ) {
    this.plans = new GitArcPlanController(resolveThreadIdentity);
    this.proposals = new GitArcProposalController(proposalDiffs, resolveThreadIdentity, readDurableProposalIds);
    this.lifecycle = new GitArcLifecycleController(resolveThreadIdentity);
    this.stashes = new GitArcStashController(resolveThreadIdentity);
    this.dirtStashes = new GitArcDirtStashController(resolveThreadIdentity);
    this.transfers = new GitArcOwnershipTransferController(resolveThreadIdentity);
    this.views = new GitArcClaimViewController(resolveThreadIdentity);
    this.editArcPort = {
      ownedClaimPaths: async identity => await this.findOwnedArcClaimPaths(identity),
      claimAndWrite: async input => await this.claimArcEditPaths(input),
      classifyClaimPaths: async (identity, paths) => await this.classifyClaimPaths(identity, paths),
      releaseClaims: async input => await this.removeFromArc(input),
    };
    this.editSessions = new GitArcEditSessionController(this.editArcPort);
  }

  /** The worktree as one owner (null: nobody) builds it; hold the repository read gate around this only. */
  async readClaimView(input: GitArcClaimViewInput) {
    return await this.views.readClaimView(input);
  }

  /** That view's held paths and baseline, without composing it; hold the repository read gate around this only. */
  async readHeldPaths(input: GitArcClaimViewInput) {
    return await this.views.readHeldPaths(input);
  }

  /** Paths where the worktree differs from a commit, held at it; hold the repository read gate around this only. */
  async readRefHeldPaths(input: { cwd: string; ref: string; signal?: AbortSignal }) {
    return await this.views.readRefHeldPaths(input);
  }

  /** Owners whose live claims views hold; hold the repository read gate around this only. */
  async listViews(input: { cwd: string; signal?: AbortSignal }) {
    return await this.views.listViews(input);
  }

  /** Held paths' baseline bytes, outside any Git gate: the baseline tree is immutable. */
  async readHeldContents(input: GitArcHeldContentsInput) {
    return await this.views.readHeldContents(input);
  }

  /** Mirror a view tree into an ignored directory, outside any Git gate. */
  async mirrorClaimView(input: Parameters<GitArcClaimViewController["mirrorClaimView"]>[0]) {
    return await this.views.mirrorClaimView(input);
  }

  private registry(repository: WorkbenchGitRepository) {
    return new GitArcRegistry(repository, this.resolveThreadIdentity);
  }

  /** Machine worktrees only: take unowned requested paths' disk content as baseline; hold the repository write gate. */
  async absorbMachineBaseline({ cwd, paths, adoptPaths }: { cwd: string; paths: string[]; adoptPaths: string[] }) {
    const repository = await WorkbenchGitRepository.open(cwd);
    if (!repository.machine || !paths.length) return [];
    return await GitObjectReadSession.run(async () => await absorbMachineBaseline(repository, await this.registry(repository).list(), {
      paths: repository.normalizePaths(paths),
      adoptPaths: adoptPaths.length ? repository.normalizePaths(adoptPaths) : [],
    }));
  }

  private store(repository: WorkbenchGitRepository) {
    return new GitCheckpointStore(repository);
  }

  private stack(repository: WorkbenchGitRepository) {
    return new GitArcStackController(repository, this.resolveThreadIdentity);
  }

  /** Prepare one repository's stack or unstack so workspace callers can apply or compensate it. Null means nothing to change here. */
  async prepareStackOperation(
    input: ControllerInput,
    operation: { action: "stack"; layerId: string; sealedAt: string; stackChildThreadIds?: readonly string[]; title: string } | { action: "unstack"; layerId?: string },
  ) {
    return await GitObjectReadSession.run(async () => {
      const repository = await WorkbenchGitRepository.open(input.cwd);
      const identity = { threadId: input.threadId };
      return operation.action === "stack"
        ? await this.stack(repository).prepareStack(identity, operation, this.proposals.stackStatusResolver(repository))
        : await this.stack(repository).prepareUnstack(identity, operation.layerId);
    });
  }

  /** Latest own stack layer for workspace unstack selection. */
  async readTopStackLayer(input: ControllerInput) {
    return await GitObjectReadSession.run(async () => {
      const repository = await WorkbenchGitRepository.open(input.cwd);
      return await this.stack(repository).topOwnLayer({ threadId: input.threadId });
    });
  }

  async stackArc(input: ControllerInput & { stackChildThreadIds?: readonly string[]; title: string }): Promise<GitArcStackResult> {
    const prepared = await this.prepareStackOperation(input, {
      action: "stack", layerId: randomUUID(), sealedAt: new Date().toISOString(),
      ...(input.stackChildThreadIds ? { stackChildThreadIds: input.stackChildThreadIds } : {}),
      title: input.title,
    });
    if (!prepared) throw new GitArcRejectionError({ reason: "noProposalsToStack" });
    return await prepared.apply();
  }

  async unstackArc(input: ControllerInput): Promise<GitArcStackResult> {
    const prepared = await this.prepareStackOperation(input, { action: "unstack" });
    if (!prepared) throw new GitArcRejectionError({ reason: "noOwnStackLayer" });
    return await prepared.apply();
  }

  async restackArc(input: ControllerInput & Partial<GitArcRestackEdits>): Promise<GitArcRestackResult> {
    return await GitObjectReadSession.run(async () => {
      const repository = await WorkbenchGitRepository.open(input.cwd);
      const { replacements: _replacements, ...result } = await new GitArcStackEditor(repository, this.resolveThreadIdentity).apply(
        { threadId: input.threadId },
        { drop: input.drop ?? [], dryRun: input.dryRun ?? false, fold: input.fold ?? [], partial: input.partial ?? false, strip: input.strip ?? [] },
      );
      return result;
    });
  }

  /** One operation of the caller's stack history session, answered as text for agents. */
  async runHistorySession(input: ControllerInput & { request: GitArcHistoryOperation }) {
    const repository = await WorkbenchGitRepository.open(input.cwd);
    return await new GitArcHistorySession(repository, input.threadId, this.resolveThreadIdentity).run(input.request);
  }

  async createInspectionSnapshot(cwd: string, signal?: AbortSignal): Promise<GitArcInspectionSnapshot> {
    return await GitObjectReadSession.run(async () => {
      const repository = await WorkbenchGitRepository.open(cwd);
      // The state tree answers per thread and per path (inspectionEntry, inspectionUnclaimed), so it lists no rows.
      const [snapshot, entries] = await Promise.all([
        repository.writeWorktreeSnapshot(signal),
        gitArcStateEnabled() ? Promise.resolve([]) : this.registry(repository).list(),
      ]);
      signal?.throwIfAborted();
      return { ...snapshot, entries, repository };
    });
  }

  private async inspectionEntry(inspection: GitArcInspectionSnapshot, threadId: string) {
    if (gitArcStateEnabled()) return await this.registry(inspection.repository).find({ threadId }) ?? undefined;
    return inspection.entries.find(entry => entry.threadId === normalizeThreadId(threadId));
  }

  private async inspectionUnclaimed(inspection: GitArcInspectionSnapshot, changedPaths: readonly string[]) {
    return gitArcStateEnabled()
      ? await this.registry(inspection.repository).unclaimedPaths(changedPaths)
      : listGitArcUnclaimedPaths(inspection.repository, changedPaths, inspection.entries);
  }

  async findPlanClaimCollisions({
    checkpointCommit: requestedCommit,
    cwd,
    threadId,
  }: ControllerInput & { checkpointCommit?: string }): Promise<GitArcPlanClaimCollisionResult> {
    return await GitObjectReadSession.run(async () => {
      const repository = await WorkbenchGitRepository.open(cwd);
      const registry = this.registry(repository);
      const current = await registry.find({ threadId });
      const checkpointCommit = requestedCommit
        ?? (current?.phase === "plan" ? current.checkpointCommit : null);
      if (!checkpointCommit) throw new Error("This thread does not have an inactive Git arc plan.");
      const checkpoint = await readCheckpoint(repository.root, threadId, checkpointCommit);
      if (!checkpoint.metadata || checkpoint.metadata.kind !== "plan" || !checkpoint.metadata.scopePaths.length) {
        throw new Error("The selected checkpoint is not an inactive Git arc plan.");
      }
      const scopePaths = (await partitionIgnoredGitArcPaths(repository, checkpoint.metadata.scopePaths)).paths;
      return {
        checkpointCommit: checkpoint.checkpointCommit,
        collisions: await registry.collisions({ threadId }, scopePaths),
        repoRoot: repository.root,
        scopePaths,
      };
    });
  }

  private async requireActiveArc(
    { cwd, threadId }: ControllerInput,
    inspection?: GitArcInspectionSnapshot,
  ) {
    const repository = inspection?.repository ?? await WorkbenchGitRepository.open(cwd);
    const registry = this.registry(repository);
    const active = inspection ? await this.inspectionEntry(inspection, threadId) ?? null : await registry.find({ threadId });
    if (!active || active.phase !== "active") throw new Error("This thread does not own an active Git arc.");
    const checkpoint = await readCheckpoint(repository.root, threadId, active.checkpointCommit);
    const metadata = requireArcMetadata(checkpoint);
    // Claim sets compare as sets: stored order is the writer's, and the state tree keeps claims as a trie.
    const claimed = new Set(active.claimedPaths);
    if (metadata.scopePaths.length !== claimed.size || metadata.scopePaths.some(scopePath => !claimed.has(scopePath))) {
      throw new Error("The active Git arc registry does not match its checkpoint claim set.");
    }
    return { active, checkpoint, metadata, registry, repository };
  }

  private async requireMutableActiveArc(input: ControllerInput) {
    const activeArc = await this.requireActiveArc(input);
    await this.proposals.requireNoAcceptedReceipts({
      checkpointCommit: activeArc.active.checkpointCommit,
      cwd: activeArc.repository.root,
      repository: activeArc.repository,
      threadId: input.threadId,
    });
    return activeArc;
  }

  private async requireReleasableArc({ cwd, threadId }: ControllerInput) {
    const repository = await WorkbenchGitRepository.open(cwd);
    const registry = this.registry(repository);
    const active = await registry.find({ threadId });
    const lifecycle = active?.phase === "plan"
      ? active.retainedArc
      : active?.phase === "resolved"
        ? null
        : active ? {
          checkpointCommit: active.checkpointCommit,
          claimedPaths: active.claimedPaths,
          intentDescription: active.intentDescription,
          intentName: active.intentName,
          phase: "active" as const,
          proposalIds: active.proposalIds ?? [],
        } : null;
    if (!active || !lifecycle || lifecycle.phase !== "active" || !lifecycle.claimedPaths.length) {
      throw new Error("This thread does not own any live Git arc claims.");
    }
    const checkpoint = await readCheckpoint(repository.root, threadId, lifecycle.checkpointCommit);
    requireArcMetadata(checkpoint);
    return { active, checkpoint, lifecycle, registry, repository };
  }

  /** Measured from HEAD: a claim holding unlanded stack-layer content guards it, so only claims matching HEAD release. */
  private async partitionArcReleaseClaims(
    repository: WorkbenchGitRepository,
    paths: string[],
  ) {
    const head = await repository.headOrNull();
    const dirtyPaths = new GitArcPathSet(await repository.listWorktreeChangedPaths(head, paths));
    return {
      cleanClaims: paths.filter(claim => !dirtyPaths.overlaps(claim)),
      dirtyClaims: paths.filter(claim => dirtyPaths.overlaps(claim)),
    };
  }

  async prepareStashOperation(input: ControllerInput, action: "stash" | "unstash" | "discard") {
    return await GitObjectReadSession.run(() => this.stashes.prepare(input, action));
  }

  async prepareDirtStashOperation(input: ControllerInput, operation: GitArcDirtStashOperation) {
    return await GitObjectReadSession.run(() => this.dirtStashes.prepare(input, operation));
  }

  async prepareDirtStashSettlement(input: ControllerInput) {
    return await GitObjectReadSession.run(() => this.dirtStashes.prepareSettlement(input));
  }

  async prepareDirtStashEviction(input: ControllerInput) {
    return await GitObjectReadSession.run(() => this.dirtStashes.prepareEviction(input));
  }

  /** Local convenience over the prepared operation, as the workspace controller applies it per repository. */
  async stashDirt(input: ControllerInput & { name: string; paths: string[] }) {
    return await GitObjectReadSession.run(async () => await (await this.dirtStashes.prepare(input, { kind: "stash", name: input.name, paths: input.paths })).apply());
  }

  async unstashDirt(input: ControllerInput & { discard?: boolean; name: string }) {
    return await GitObjectReadSession.run(async () => await (await this.dirtStashes.prepare(input, { kind: input.discard ? "discard" : "unstash", name: input.name })).apply());
  }

  async assertArcStashable(input: ControllerInput) { await this.prepareStashOperation(input, "stash"); }
  async assertArcUnstashable(input: ControllerInput) { await this.prepareStashOperation(input, "unstash"); }
  async assertArcDiscardable(input: ControllerInput) { await this.prepareStashOperation(input, "discard"); }

  async stashArc(input: ControllerInput): Promise<GitArcStashResult> {
    return await GitObjectReadSession.run(async () => await (await this.stashes.prepare(input, "stash")).apply());
  }

  async unstashArc(input: ControllerInput): Promise<GitArcStashResult> {
    return await GitObjectReadSession.run(async () => await (await this.stashes.prepare(input, "unstash")).apply());
  }

  async discardStashedArc(input: ControllerInput) {
    return await GitObjectReadSession.run(async () => {
      const operation = await this.stashes.prepare(input, "discard");
      await operation.apply();
      return operation;
    });
  }

  async undoDiscardedStash(_input: ControllerInput, discarded: Awaited<ReturnType<WorkbenchGitCheckpointController["discardStashedArc"]>>) {
    await discarded.rollback();
  }

  async prepareAdoption(input: GitArcAdoptionInput) {
    return await GitObjectReadSession.run(() => this.transfers.prepareAdoption(input));
  }

  async adoptArc(input: GitArcAdoptionInput) {
    return await GitObjectReadSession.run(async () => await (await this.transfers.prepareAdoption(input)).apply());
  }

  async resolvePlanTransfer(input: GitArcPlanTransferInput) {
    return await GitObjectReadSession.run(() => this.transfers.resolvePlanTransfer(input));
  }

  async prepareReleaseToChild(input: GitArcSelectedTransferInput) {
    return await GitObjectReadSession.run(() => this.transfers.prepareReleaseToChild(input));
  }

  async assertArcReleasable(input: ControllerInput): Promise<void> {
    await GitObjectReadSession.run(async () => {
      const { active, repository } = await this.requireReleasableArc(input);
      const ownership = await new GitArcClaimOwnershipController(repository, this.resolveThreadIdentity).project(active);
      await this.partitionArcReleaseClaims(repository, ownership.activeClaims);
    });
  }

  private async finishArcRelease({
    active,
    checkpoint,
    lifecycle,
    registry,
    repository,
    threadId,
  }: Awaited<ReturnType<WorkbenchGitCheckpointController["requireReleasableArc"]>> & {
    threadId: string;
  }, returns: GitArcGuardReturn[] = []): Promise<GitArcReleaseResult> {
    const releasedEntry = active.phase === "plan"
      ? {
        ...active,
        retainedArc: active.retainedArc
          ? { ...active.retainedArc, activeClaimedPaths: [], claimedPaths: [], phase: "resolved" as const }
          : null,
      }
      : { ...active, activeClaimedPaths: [], claimedPaths: [], phase: "resolved" as const };
    const registryMutation = await this.prepareReleaseRegistry(repository, registry, active, releasedEntry, checkpoint, returns);
    const previousOutcome = await readArcOutcome(repository, threadId, checkpoint.checkpointCommit);
    const outcomeUpdate = await prepareArcOutcome(repository, threadId, {
      acceptedProposals: previousOutcome?.acceptedProposals ?? [],
      ...previousOutcome?.acceptedLineage ? { acceptedLineage: true as const } : {},
      committedSha: previousOutcome?.committedSha ?? null,
      proposalId: previousOutcome?.proposalId ?? null,
      sourceCheckpoint: checkpoint.checkpointCommit,
      status: "released",
      successorCheckpoint: null,
      version: 1,
    });
    await repository.updateRefs([
      outcomeUpdate,
      ...registryMutation.updates,
    ]);
    return {
      checkpointCommit: checkpoint.checkpointCommit,
      checkpointRef: checkpoint.checkpointRef,
      intentName: lifecycle.intentName ?? null,
      kind: "arc",
      releasedClaims: [...lifecycle.claimedPaths],
      phase: releasedEntry.phase ?? "resolved",
      repoRoot: repository.root,
      scopePaths: [],
    };
  }

  private async createActiveSuccessor({
    active,
    activeClaimedPaths,
    metadata,
    parent,
    registry,
    repository,
    scopePaths,
    threadId,
    tree,
    withPublish,
  }: {
    active: GitArcRegistryEntry;
    activeClaimedPaths: string[];
    metadata: CheckpointMetadata;
    parent: string | null;
    registry: GitArcRegistry;
    repository: WorkbenchGitRepository;
    scopePaths: string[];
    threadId: string;
    tree: string;
    withPublish?: (publish: () => Promise<void>) => Promise<void>;
  }): Promise<GitArcContinuationResult> {
    const nextMetadata: CheckpointMetadata = {
      amendedFrom: active.checkpointCommit,
      ...(active.intentDescription ? { intentDescription: active.intentDescription } : {}),
      ...(metadata.intentName ? { intentName: metadata.intentName } : {}),
      kind: "arc",
      ...(metadata.priorProposalId ? { priorProposalId: metadata.priorProposalId } : {}),
      registryLifecycle: true,
      scopePaths,
      version: 3,
    };
    const checkpointCommit = await repository.createCommitFromTree(tree, parent, checkpointMessage(nextMetadata));
    const checkpointRef = checkpointRefName(repository.root, threadId, checkpointCommit);
    const registryMutation = await registry.prepareClaim({
      activeClaimedPaths,
      checkpointCommit,
      claimedPaths: scopePaths,
      intentDescription: active.intentDescription,
      intentName: nextMetadata.intentName ?? active.intentName,
      // Proposals are frozen snapshots validated at commit time, so edit sessions keep every one listed and committable.
      proposalId: active.proposalId,
      proposalIds: active.proposalIds,
      retainedArc: undefined,
      phase: "active",
      threadId,
    }, { expectedCheckpointCommit: active.checkpointCommit });
    const outcomeUpdate = await prepareArcOutcome(repository, threadId, {
      committedSha: null,
      proposalId: active.proposalId ?? null,
      sourceCheckpoint: active.checkpointCommit,
      status: "continued",
      successorCheckpoint: checkpointCommit,
      version: 1,
    });
    const publish = async () => {
      await repository.updateRefs([
        { newValue: checkpointCommit, oldValue: null, ref: checkpointRef },
        outcomeUpdate,
        ...registryMutation.updates,
      ]);
    };
    if (withPublish) await withPublish(publish);
    else await publish();
    return {
      checkpointCommit,
      checkpointRef,
      intentName: nextMetadata.intentName ?? null,
      kind: "arc",
      repoRoot: repository.root,
      scopePaths,
    };
  }

  async listActiveClaims({ cwd }: { cwd: string }): Promise<GitArcActiveClaim[]> {
    return await GitObjectReadSession.run(async () => {
      const repository = await WorkbenchGitRepository.tryOpen(cwd);
      if (!repository) return [];
      const store = this.store(repository);
      const entries = (await this.registry(repository).list()).filter((entry) => entry.phase === "active" && entry.claimedPaths.length > 0);
      return await Promise.all(entries.map(async (entry) => ({
        ...entry,
        proposalStatus: entry.proposalId
          ? (await store.readProposal(entry.threadId, entry.proposalId)).metadata.status
          : null,
      })));
    });
  }

  async listReloadScopeClaims({ cwd }: { cwd: string }) {
    return await GitObjectReadSession.run(async () => {
      const repository = await WorkbenchGitRepository.tryOpen(cwd);
      if (!repository) return [];
      return (await this.registry(repository).list()).flatMap((entry) => {
        return entry.claimedPaths.length ? [{ threadId: entry.threadId }] : [];
      });
    });
  }

  async findActiveClaim({ cwd, threadId }: ControllerInput): Promise<GitArcActiveClaim | null> {
    return await GitObjectReadSession.run(async () => {
      const repository = await WorkbenchGitRepository.tryOpen(cwd);
      if (!repository) return null;
      const store = this.store(repository);
      const entry = await this.registry(repository).find({ threadId });
      if (!entry || entry.phase !== "active" || !entry.claimedPaths.length) return null;
      return {
        ...entry,
        proposalStatus: entry.proposalId
          ? (await store.readProposal(threadId, entry.proposalId)).metadata.status
          : null,
      };
    });
  }

  async listLifecycleStates({ cwd }: { cwd: string }): Promise<GitArcLifecycleState[]> {
    return await GitObjectReadSession.run(() => this.proposals.listLifecycleStates({ cwd }));
  }

  async readUnviewedAccepted(input: ControllerInput & { proposalIds: string[] }) {
    return await GitObjectReadSession.run(() => this.proposals.readUnviewedAccepted(input));
  }

  async markAcceptedViewed(input: ControllerInput & { proposalIds: string[] }) {
    return await GitObjectReadSession.run(() => this.proposals.markAcceptedViewed(input));
  }

  async findLifecycleState(input: ControllerInput): Promise<GitArcLifecycleState | null> {
    return await GitObjectReadSession.run(() => this.proposals.findLifecycleState(input));
  }

  async hasLiveClaimsAtRepoRoot({ cwd, threadId }: ControllerInput) {
    return await GitObjectReadSession.run(async () => {
      const facts = await this.registry(new WorkbenchGitRepository(cwd)).gatingFacts({ threadId });
      return Boolean(facts?.liveClaims);
    });
  }

  async hasSavedArcStashAtRepoRoot({ cwd, threadId }: ControllerInput) {
    return await GitObjectReadSession.run(async () => {
      const facts = await this.registry(new WorkbenchGitRepository(cwd)).gatingFacts({ threadId });
      return Boolean(facts?.saved);
    });
  }

  async listPlanStates({ cwd }: { cwd: string }): Promise<GitArcPlanState[]> {
    return await GitObjectReadSession.run(() => this.plans.listPlanStates({ cwd }));
  }

  async findPlanState(input: ControllerInput): Promise<GitArcPlanState | null> {
    return await GitObjectReadSession.run(() => this.plans.findPlanState(input));
  }

  async releaseActiveClaim({ cwd, threadId }: ControllerInput): Promise<void> {
    await GitObjectReadSession.run(async () => {
      const repository = await WorkbenchGitRepository.tryOpen(cwd);
      if (!repository) return;
      const registry = this.registry(repository);
      const active = await registry.find({ threadId });
      if (!active) return;
      const mutation = await registry.prepareRelease(
        { threadId },
        { expectedCheckpointCommit: active.checkpointCommit },
      );
      if (mutation) await repository.updateRefs(mutation.updates);
    });
  }

  /** Releases clean claims; `disown` releases every claim, or only the selected `paths`, dirty or clean. */
  async releaseArc({
    cwd, disown, paths = [], threadId,
  }: ControllerInput & { disown: boolean; paths?: string[] }): Promise<GitArcReleaseResult> {
    return await GitObjectReadSession.run(async () => {
      if (paths.length && !disown) {
        throw new Error("Selected release requires disown. Transfer selected claims to a subagent instead.");
      }
      const releasable = await this.requireReleasableArc({ cwd, threadId });
      const ownership = await new GitArcClaimOwnershipController(
        releasable.repository,
        this.resolveThreadIdentity,
      ).project(releasable.active);
      if (paths.length) return await this.disownSelectedClaims({ ...releasable, threadId }, ownership, paths);
      if (disown && ownership.baselineClaims.length) {
        const stack = this.stack(releasable.repository);
        const stackTip = await stack.tipAfterDisown(releasable.active);
        const active = stackTip === undefined ? releasable.active : { ...releasable.active, stackTip };
        const remainingBaseline = stackTip === undefined ? null : new Set(await stack.pendingBaselinePaths(active));
        const guarded = remainingBaseline ? ownership.baselineClaims.filter(value => remainingBaseline.has(value)) : ownership.baselineClaims;
        const returns = await stack.guardReturns(active, guarded);
        const returned = new Set(returns.flatMap(({ paths }) => paths));
        const baselineClaims = guarded.filter(value => !returned.has(value));
        if (!baselineClaims.length) return await this.finishArcRelease({ ...releasable, active, threadId }, returns);
        const kept = new Set(baselineClaims);
        return await this.releaseRetainedClaims({ ...releasable, active }, {
          baselineClaims, keptActive: [], releasedClaims: ownership.guardClaims.filter(value => !kept.has(value)),
        }, returns);
      }
      if (disown) return await this.finishArcRelease({ ...releasable, threadId });
      const { cleanClaims, dirtyClaims } = await this.partitionArcReleaseClaims(
        releasable.repository,
        ownership.activeClaims,
      );
      if (!dirtyClaims.length && !cleanClaims.length) {
        return {
          checkpointCommit: releasable.checkpoint.checkpointCommit,
          checkpointRef: releasable.checkpoint.checkpointRef,
          intentName: releasable.lifecycle.intentName ?? null,
          kind: "arc",
          phase: releasable.active.phase === "plan" ? "plan" : "active",
          releasedClaims: [],
          repoRoot: releasable.repository.root,
          scopePaths: [],
          unchanged: true,
        };
      }
      if (!dirtyClaims.length && !ownership.baselineClaims.length) {
        return await this.finishArcRelease({ ...releasable, threadId });
      }
      if (!cleanClaims.length) {
        return {
          checkpointCommit: releasable.checkpoint.checkpointCommit,
          checkpointRef: releasable.checkpoint.checkpointRef,
          intentName: releasable.lifecycle.intentName ?? null,
          kind: "arc",
          phase: releasable.active.phase === "plan" ? "plan" : "active",
          releasedClaims: [],
          repoRoot: releasable.repository.root,
          scopePaths: dirtyClaims,
          unchanged: true,
        };
      }
      if (releasable.active.phase !== "plan") {
        const { kind: _kind, removedClaims, ...result } = await this.lifecycle.claims({
          cwd: releasable.repository.root,
          threadId,
          inherit: true,
          removePaths: cleanClaims,
        });
        return { ...result, kind: "arc", releasedClaims: removedClaims };
      }
      return await this.releaseRetainedClaims(releasable, {
        baselineClaims: ownership.baselineClaims, keptActive: dirtyClaims, releasedClaims: cleanClaims,
      });
    });
  }

  private async disownSelectedClaims(
    releasable: Awaited<ReturnType<WorkbenchGitCheckpointController["requireReleasableArc"]>> & { threadId: string },
    ownership: { activeClaims: string[]; baselineClaims: string[] },
    paths: string[],
  ): Promise<GitArcReleaseResult> {
    const selected = releasable.repository.normalizePaths(paths);
    assertSelectedLiveClaims(selected, ownership.activeClaims);
    const selectedSet = new Set(selected);
    if (releasable.active.phase !== "plan") {
      const { kind: _kind, removedClaims, ...result } = await this.lifecycle.claims({
        cwd: releasable.repository.root,
        disown: true,
        inherit: true,
        removePaths: selected,
        threadId: releasable.threadId,
      });
      return { ...result, kind: "arc", releasedClaims: removedClaims };
    }
    const keptActive = ownership.activeClaims.filter(value => !selectedSet.has(value));
    if (!keptActive.length && !ownership.baselineClaims.length) return await this.finishArcRelease(releasable);
    return await this.releaseRetainedClaims(releasable, {
      baselineClaims: ownership.baselineClaims, keptActive, releasedClaims: selected,
    });
  }

  /** The releasing row plus every layer owner taking back its guards, in one registry write. */
  private async prepareReleaseRegistry(
    repository: WorkbenchGitRepository, registry: GitArcRegistry, active: GitArcRegistryEntry,
    next: Omit<GitArcRegistryEntry, "updatedAt">, checkpoint: ReadCheckpointResult, returns: readonly GitArcGuardReturn[],
  ) {
    if (!returns.length) return await registry.prepareSet(next, active.checkpointCommit);
    const { owners, updates } = await prepareGuardReturns(repository, checkpoint.checkpointCommit, returns);
    const mutation = await registry.prepareOwners([
      { identity: { threadId: active.threadId }, expectedCheckpointCommit: active.checkpointCommit, next }, ...owners,
    ]);
    return { ...mutation, updates: [...updates, ...mutation.updates] };
  }

  /** Rewrites live ownership in place, keeping `keptActive` plus baseline guards; inactive plans edit their retained arc. */
  private async releaseRetainedClaims(
    { active, checkpoint, lifecycle, registry, repository }: Awaited<ReturnType<WorkbenchGitCheckpointController["requireReleasableArc"]>>,
    { baselineClaims, keptActive, releasedClaims }: { baselineClaims: string[]; keptActive: string[]; releasedClaims: string[] },
    returns: GitArcGuardReturn[] = [],
  ): Promise<GitArcReleaseResult> {
    const claims = {
      activeClaimedPaths: keptActive,
      claimedPaths: [...new Set([...keptActive, ...baselineClaims])].sort(),
    };
    const store = new GitCheckpointStore(repository);
    const successor = claims.claimedPaths.length < lifecycle.claimedPaths.length
      ? await store.prepareCheckpoint(active.threadId, await repository.resolveTree(checkpoint.checkpointCommit), checkpoint.parent, {
        ...requireArcMetadata(checkpoint),
        amendedFrom: checkpoint.checkpointCommit,
        scopePaths: claims.claimedPaths,
      })
      : null;
    const remaining = { ...claims, checkpointCommit: successor?.checkpointCommit ?? checkpoint.checkpointCommit };
    const releasedEntry = active.phase === "plan" && active.retainedArc
      ? { ...active, retainedArc: { ...active.retainedArc, ...remaining } }
      : { ...active, ...remaining };
    const registryMutation = await this.prepareReleaseRegistry(repository, registry, active, releasedEntry, checkpoint, returns);
    const updates = [...registryMutation.updates];
    if (successor) {
      updates.push(successor.update, await prepareContinuedOutcome(store, active.threadId, checkpoint.checkpointCommit, successor.checkpointCommit));
    }
    await repository.updateRefs(updates);
    return {
      checkpointCommit: remaining.checkpointCommit,
      checkpointRef: successor?.checkpointRef ?? checkpoint.checkpointRef,
      intentName: lifecycle.intentName ?? null,
      kind: "arc",
      phase: active.phase === "plan" ? "plan" : "active",
      releasedClaims,
      repoRoot: repository.root,
      scopePaths: keptActive,
    };
  }

  async pruneThreadHistory({
    cwd, durableProposalIds, threadId,
  }: ControllerInput & { durableProposalIds?: string[] }): Promise<GitArcRetentionResult> {
    return await GitObjectReadSession.run(() => new GitArcRetentionController(this.resolveThreadIdentity).pruneThread({
      cwd,
      durableProposalIds: durableProposalIds ?? [],
      threadId,
    }));
  }

  async pruneLandedProposals({ cwd, threads }: { cwd: string; threads: ReadonlyArray<{ durableProposalIds: readonly string[]; threadId: string }> }) {
    return await new GitArcRetentionController(this.resolveThreadIdentity).pruneLandedProposals({ cwd, threads });
  }

  /** ISO committer times by sha, through one object stream; missing or malformed commits are omitted. */
  async readCommitTimes({ commits, cwd }: { commits: readonly string[]; cwd: string }) {
    const times = new Map<string, string>();
    if (!commits.length) return times;
    const repository = await WorkbenchGitRepository.open(cwd);
    const read = await GitObjectReadSession.run(() => repository.readCommits([...commits]));
    for (const [commit, identity] of read.commits) {
      const committedAt = parseGitRawDate(identity.committerDate);
      if (committedAt !== null) times.set(commit, new Date(committedAt).toISOString());
    }
    return times;
  }

  async canPruneThreadHistory({
    cwd, durableProposalIds, threadId,
  }: ControllerInput & { durableProposalIds?: string[] }) {
    return await GitObjectReadSession.run(() => new GitArcRetentionController(this.resolveThreadIdentity).canPruneThread({
      cwd, durableProposalIds: durableProposalIds ?? [], threadId,
    }));
  }

  async createPlan({
    adoptPaths,
    cwd,
    intentName,
    intentDescription = "",
    paths: rawPaths,
    stackParentThreadId,
    threadId,
  }: ControllerInput & { adoptPaths?: string[]; intentDescription?: string; intentName: string; paths: string[]; stackParentThreadId?: string | null }): Promise<GitCheckpointCreateResult | GitArcNoopResult> {
    return await GitObjectReadSession.run(() => this.plans.createPlan({ adoptPaths, cwd, intentDescription, intentName, paths: rawPaths, stackParentThreadId, threadId }));
  }

  async addToPlan(input: ControllerInput & { paths: string[] }) {
    return await GitObjectReadSession.run(() => this.plans.addToPlan(input));
  }

  async adoptIntoPlan(input: ControllerInput & { paths: string[] }) {
    return await GitObjectReadSession.run(() => this.plans.adoptIntoPlan(input));
  }

  async removeFromPlan(input: ControllerInput & { paths: string[] }) {
    return await GitObjectReadSession.run(() => this.plans.removeFromPlan(input));
  }

  async createAndStartPlan(input: ControllerInput & { adoptPaths?: string[]; intentDescription?: string; intentName: string; paths: string[]; stackParentThreadId?: string | null }) {
    return await GitObjectReadSession.run(() => this.plans.createAndStartPlan(input));
  }

  async startArc({ checkpointCommit, cwd, threadId }: ControllerInput & { checkpointCommit?: string }): Promise<GitArcStartResult | GitArcNoopResult> {
    return await GitObjectReadSession.run(() => this.plans.startArc({ checkpointCommit, cwd, threadId }));
  }

  async continueArc(input: ControllerInput & { checkpointCommit?: string }) {
    return await GitObjectReadSession.run(() => this.lifecycle.continue(input));
  }

  async editPlanClaims(input: ControllerInput & GitArcClaimChanges & { intentName?: string; intentDescription?: string; stackParentThreadId?: string | null; start?: boolean }) {
    return await GitObjectReadSession.run(() => this.plans.editClaims(input));
  }

  async editArcClaims(input: ControllerInput & GitArcClaimChanges) {
    return await GitObjectReadSession.run(() => this.lifecycle.claims(input));
  }

  async readScope(input: ControllerInput) {
    return await GitObjectReadSession.run(() => this.lifecycle.scope(input));
  }

  async readStatus(input: ControllerInput, existingInspection?: GitArcInspectionSnapshot): Promise<GitArcStatus> {
    return await GitObjectReadSession.run(async () => {
      const inspection = existingInspection ?? await this.createInspectionSnapshot(input.cwd);
      const { repository, head, tree } = inspection;
      const owner = await this.resolveThreadIdentity({
        repositoryRoot: repository.root,
        threadId: input.threadId,
      });
      const current = owner ? await this.inspectionEntry(inspection, owner.threadId) : undefined;
      const ownership = current
        ? await new GitArcClaimOwnershipController(repository, this.resolveThreadIdentity).project(current, tree)
        : { activeClaims: [], baselineClaims: [], guardClaims: [] };
      const claims = ownership.activeClaims;
      const savedPaths = current?.savedStash?.paths ?? (current?.phase === "stashed" ? current.claimedPaths : []);
      const dirt = await repository.listAllChangedPaths(head, tree);
      const baseline = claims.length ? await this.stack(repository).sealedBaseline(current, head) : null;
      const work = baseline ? await repository.listAllChangedPaths(baseline, tree) : dirt;
      const workPaths = new GitArcPathSet(work);
      const lifecycle = current?.phase === "plan" ? current.retainedArc : current;
      const { proposedPaths, status: proposals } = await this.proposals.readStatusProposals({ ...input, threadId: owner?.threadId ?? input.threadId },
        lifecycle?.proposalIds ?? (current?.proposalId ? [current.proposalId] : []), repository, inspection);
      const proposed = new Set(proposedPaths);
      const unproposedWork = new GitArcPathSet(work.filter(file => !proposed.has(file)));
      // Claims matching the sealed baseline but not HEAD guard unlanded layer content, which release must keep.
      const unlanded = new GitArcPathSet(baseline ? dirt : []);
      const matching = claims.filter(claim => !workPaths.overlaps(claim));
      const stackedClaims = matching.filter(claim => unlanded.overlaps(claim));
      const status: GitArcStatus = {
        ...proposals,
        dirtyClaims: claims.filter(claim => unproposedWork.overlaps(claim)),
        cleanClaims: matching.filter(claim => !unlanded.overlaps(claim)),
        ...(stackedClaims.length ? { stackedClaims } : {}),
        baselineClaims: ownership.baselineClaims,
        stashedClaims: savedPaths,
        ...(current?.dirtStashes?.length ? {
          dirtStashes: current.dirtStashes.map(({ name, parked, paths }) => ({ fileCount: paths.length, name, parked })),
        } : {}),
        unclaimedDirt: await this.inspectionUnclaimed(inspection, dirt),
        recovery: [], unavailableRecovery: [],
      };
      if (claims.length && current?.phase === "active") {
        const checkpoint = await readCheckpoint(
          repository.root,
          owner?.threadId ?? input.threadId,
          current.checkpointCommit,
        );
        const restoredFromStash = checkpoint.metadata?.restoredFromStash;
        let evidence = typeof restoredFromStash === "object" ? restoredFromStash : null;
        if (restoredFromStash === true) {
          // Older restored checkpoints kept no evidence; their stash snapshot may since be deleted or replaced.
          const restored = await new GitArcClaimLossStore(repository)
            .read({ threadId: owner?.threadId ?? input.threadId });
          if (restored?.frozen) {
            evidence = { head: restored.head, paths: await repository.listChangedPaths(restored.head, restored.commit, restored.paths) };
          } else {
            status.unavailableRecovery.push(repository.root);
          }
        }
        if (evidence) {
          const restoredPaths = evidence.paths;
          // An unborn checkpoint has no baseline commit to measure conflict drift from.
          if (restoredPaths.length && checkpoint.parent) {
            const drift = await collectGitArcDrift({
              repository,
              baseline: checkpoint.parent,
              baseHead: evidence.head,
              head: checkpoint.parent,
              tree,
              paths: restoredPaths,
            });
            if (drift.headMovement === "incompatible" || drift.commits.length) {
              status.recovery.push({
                ...drift,
                kind: "restored",
                paths: restoredPaths,
                commits: drift.commits.slice(0, 8),
                omittedCommits: Math.max(0, drift.commits.length - 8),
              });
            }
          }
        }
      }
      if (!claims.length && !savedPaths.length) {
        const lost = owner
          ? await new GitArcClaimLossStore(repository).read({ threadId: owner.threadId })
          : null;
        if (lost) {
          const drift = await collectGitArcDrift({
            repository, baseline: lost.commit, baseHead: lost.head, head, tree, paths: lost.paths,
          });
          status.recovery.push({
            ...drift,
            kind: "lost",
            paths: lost.paths,
            commits: drift.commits.slice(0, 8),
            omittedCommits: Math.max(0, drift.commits.length - 8),
          });
        } else if (lifecycle?.phase === "resolved") {
          status.unavailableRecovery.push(repository.root);
        }
      }
      return status;
    });
  }

  async addToArc(input: ControllerInput & { paths: string[] }) {
    return await GitObjectReadSession.run(() => this.lifecycle.add(input));
  }

  async adoptIntoArc(input: ControllerInput & { paths: string[] }) {
    return await GitObjectReadSession.run(() => this.lifecycle.claims({ ...input, inherit: true, adoptPaths: input.paths }));
  }

  async removeFromArc(input: ControllerInput & { paths: string[] }) {
    return await GitObjectReadSession.run(() => this.lifecycle.claims({ ...input, inherit: true, removePaths: input.paths }));
  }

  /** Live claims of the caller's active arc, or null when it has none. */
  private async findOwnedArcClaimPaths({ cwd, threadId }: ControllerInput) {
    const repository = await WorkbenchGitRepository.open(cwd);
    const active = await this.registry(repository).find({ threadId });
    return active?.phase === "active" ? getGitArcLiveClaimPaths(active) : null;
  }

  /** Who may write each path for this caller; paths are absolute or repository-relative, results repository-relative. */
  async classifyClaimPaths({ cwd, threadId }: ControllerInput, paths: string[]): Promise<GitArcClaimPathStates> {
    const repository = await WorkbenchGitRepository.open(cwd);
    const registry = this.registry(repository);
    const [{ paths: visible, skippedIgnoredPaths }, entry] = await Promise.all([
      partitionIgnoredGitArcPaths(repository, paths),
      registry.find({ threadId }),
    ]);
    const active = entry?.phase === "active";
    if (!visible.length) return { active, claimed: [], collisions: [], dirty: [], ignored: skippedIgnoredPaths, planned: [], unclaimed: [] };
    // Empty scopes would list the whole worktree, so changed paths are only read for requested visible paths.
    const [collisions, changed, planned] = await Promise.all([
      registry.collisions({ threadId }, visible),
      repository.listWorktreeChangedPaths(await repository.headOrNull(), visible),
      this.plannedPaths(repository, registry, threadId, visible),
    ]);
    const own = new GitArcPathSet(entry?.phase === "active" ? getGitArcLiveClaimPaths(entry) : []);
    const owners = collisions.map(({ entry: holder, overlaps }) => ({
      owner: (holder.phase === "plan" && holder.retainedArc ? holder.retainedArc.intentName : holder.intentName) || holder.threadId,
      paths: [...new Set(overlaps.map(({ requestedPath }) => requestedPath))],
      threadId: holder.threadId,
    }));
    const held = new Set(owners.flatMap(({ paths: heldPaths }) => heldPaths));
    const dirty = new Set(changed);
    const states: GitArcClaimPathStates = { active, claimed: [], collisions: owners, dirty: [], ignored: skippedIgnoredPaths, planned, unclaimed: [] };
    for (const candidate of visible) {
      if (own.covers(candidate)) states.claimed.push(candidate);
      else if (held.has(candidate)) continue;
      else if (dirty.has(candidate)) states.dirty.push(candidate);
      else states.unclaimed.push(candidate);
    }
    return states;
  }

  /** Other threads' inactive plans covering `paths`: work briefed onto those files that has not started yet. */
  private async plannedPaths(repository: WorkbenchGitRepository, registry: GitArcRegistry, threadId: string, paths: readonly string[]) {
    const self = normalizeThreadId(threadId);
    const planners = (await registry.list()).filter(entry => entry.phase === "plan" && normalizeThreadId(entry.threadId) !== self);
    const store = this.store(repository);
    const found = await Promise.all(planners.map(async (planner) => {
      const plan = await store.readCheckpoint(planner.threadId, planner.checkpointCommit);
      if (plan.metadata?.kind !== "plan") return null;
      const scope = new GitArcPathSet(plan.metadata.scopePaths);
      const covered = paths.filter(candidate => scope.overlaps(candidate));
      return covered.length ? { owner: planner.intentName || planner.threadId, paths: covered, threadId: planner.threadId } : null;
    }));
    return found.filter((planner): planner is NonNullable<typeof planner> => planner !== null);
  }

  /**
   * Claims exact Git-visible edit paths in the caller's active arc. `write` changes the worktree inside successor
   * publication, so a failed publication leaves its rollback to the writer.
   */
  private async claimArcEditPaths({ claimPaths, cwd, threadId, write }: ControllerInput & {
    claimPaths: string[];
    write: (publish: () => Promise<void>, additionalClaims: string[]) => Promise<void>;
  }) {
    return await GitObjectReadSession.run(async () => {
      const { active, checkpoint, metadata, registry, repository } = await this.requireMutableActiveArc({ cwd, threadId });
      const currentHead = await repository.headOrNull();
      const drift = await new GitArcStackController(repository, this.resolveThreadIdentity)
        .arcDrift(active, checkpoint, metadata.scopePaths, currentHead);
      if (drift.incompatible) {
        throw new Error("Repository HEAD moved incompatibly after this arc began. Create a new plan before continuing.");
      }
      if (drift.changedPaths.length) {
        throw new Error(`Claimed paths no longer match the arc baseline: ${drift.changedPaths.join(", ")}`);
      }
      const claimed = new GitArcPathSet(metadata.scopePaths);
      const additionalClaims = claimPaths.filter((candidate) => !claimed.covers(candidate));
      await rejectIgnoredGitArcPaths(repository, additionalClaims);
      const ownership = await new GitArcClaimOwnershipController(repository, this.resolveThreadIdentity).project(active);
      const activeClaimedPaths = [...new Set([
        ...await expandGitArcClaimPaths(repository, ownership.activeClaims),
        ...claimPaths,
      ])].sort((left, right) => left.localeCompare(right));
      // Existing folder claims convert to file claims alongside the new ones.
      const scopePaths = [...new Set([...await expandGitArcClaimPaths(repository, metadata.scopePaths), ...claimPaths])]
        .sort((left, right) => left.localeCompare(right));
      const tree = await repository.writeTreeWithPathsFromSource(currentHead, checkpoint.checkpointCommit, metadata.scopePaths);
      return await this.createActiveSuccessor({
        active, activeClaimedPaths, metadata, parent: currentHead, registry, repository, scopePaths, threadId, tree,
        withPublish: async (publish) => await write(publish, additionalClaims),
      });
    });
  }

  private async compareActiveArc(
    { cwd, patches, paths: rawPaths, signal, threadId }: ControllerInput & {
      patches?: boolean; paths?: string[]; signal?: AbortSignal;
    },
    inspection: GitArcInspectionSnapshot,
  ): Promise<GitCheckpointCompareResult> {
    const { active, checkpoint, metadata, repository } = await this.requireActiveArc(
      { cwd, threadId },
      inspection,
    );
    const ownership = await new GitArcClaimOwnershipController(repository, this.resolveThreadIdentity)
      .project(active, inspection.tree);
    const paths = rawPaths?.length ? repository.normalizePaths(rawPaths) : ownership.activeClaims;
    const baseline = await this.proposals.logicalBaseline({
      checkpointCommit: checkpoint.checkpointCommit,
      checkpointParent: checkpoint.parent,
      cwd: repository.root,
      repository,
      threadId,
    });
    return {
      changes: patches
        ? await repository.buildFileChanges(baseline, inspection.tree, paths, signal)
        : await repository.buildFileChangeSummaries(baseline, inspection.tree, paths, signal),
      checkpointCommit: checkpoint.checkpointCommit,
      checkpointRef: checkpoint.checkpointRef,
      hasUncommittedChanges: (await repository.listChangedPaths(inspection.head, inspection.tree, paths, signal)).length > 0,
      intentName: metadata.intentName ?? null,
      repoRoot: repository.root,
      scopePaths: metadata.scopePaths,
    };
  }

  /** Changed files with counts; patch text only when `patches` is set, since compare callers read counts alone. `signal` stops its Git work. */
  async compare(
    input: ControllerInput & { patches?: boolean; paths?: string[]; ref?: string; signal?: AbortSignal },
    existingInspection?: GitArcInspectionSnapshot,
  ): Promise<GitCheckpointCompareResult> {
    return await GitObjectReadSession.run<GitCheckpointCompareResult>(async () => {
      const { signal } = input;
      const inspection = existingInspection ?? await this.createInspectionSnapshot(input.cwd, signal);
      const repository = inspection.repository;
      const changesOf = (from: string | null, paths: string[]) => input.patches
        ? repository.buildFileChanges(from, inspection.tree, paths, signal)
        : repository.buildFileChangeSummaries(from, inspection.tree, paths, signal);
      const hasUncommittedChanges = async (paths: string[]) =>
        (await repository.listChangedPaths(inspection.head, inspection.tree, paths, signal)).length > 0;
      if (!input.ref) {
        const current = await this.inspectionEntry(inspection, input.threadId);
        if (!current || !getGitArcLiveClaimPaths(current).length) {
          const lost = await new GitArcClaimLossStore(repository)
            .read({ threadId: input.threadId });
          if (lost) {
            const paths = input.paths?.length ? repository.normalizePaths(input.paths) : lost.paths;
            return {
              checkpointCommit: lost.commit, checkpointRef: lost.ref, phase: "resolved",
              changes: await changesOf(lost.commit, paths),
              scopePaths: paths, hasUncommittedChanges: await hasUncommittedChanges(paths),
              intentName: current?.intentName ?? null, repoRoot: repository.root,
            };
          }
          if (current?.phase === "resolved" || current?.retainedArc?.phase === "resolved") {
            throw new Error("The claim-loss baseline is unavailable. Inspect affected files or select an explicit arc ref.");
          }
          if (!current && input.paths?.length && inspection.head) {
            const paths = repository.normalizePaths(input.paths);
            return {
              checkpointCommit: inspection.head, checkpointRef: inspection.head, phase: "workspace",
              changes: await changesOf(inspection.head, paths),
              scopePaths: paths,
              hasUncommittedChanges: await hasUncommittedChanges(paths),
              intentName: null, repoRoot: repository.root,
            };
          }
        }
        if (current?.phase === "plan") input = { ...input, ref: current.checkpointCommit };
        if (current?.phase === "resolved") {
          if (input.paths?.length) {
            input = { ...input, ref: current.checkpointCommit };
          } else {
            const checkpoint = await readCheckpoint(repository.root, input.threadId, current.checkpointCommit);
            return {
              checkpointCommit: checkpoint.checkpointCommit, checkpointRef: checkpoint.checkpointRef,
              phase: "resolved", changes: [], scopePaths: [], hasUncommittedChanges: false,
              intentName: current.intentName, repoRoot: repository.root,
            };
          }
        }
      }
      // A proposal ref reads that proposal's own changes, as its card shows them, never the worktree's drift since.
      if (input.ref && !ARC_SHA.test(input.ref)) {
        const proposal = await this.store(repository).readProposal(input.threadId, input.ref);
        const own = await this.proposals.getProposal({
          cwd: repository.root, includeNewer: false, proposalId: proposal.metadata.proposalId, threadId: input.threadId,
        });
        const selected = input.paths?.length ? new GitArcPathSet(repository.normalizePaths(input.paths)) : null;
        const changes = own.changes.filter(change => !selected || selected.covers(change.path));
        return {
          changes: input.patches ? changes : changes.map(change => ({ ...change, diff: "" })),
          checkpointCommit: proposal.proposalCommit,
          checkpointRef: proposal.proposalRef,
          intentName: null,
          proposalId: proposal.metadata.proposalId,
          repoRoot: repository.root,
          scopePaths: proposal.metadata.paths,
        };
      }
      if (input.ref) {
        const repoRoot = repository.root;
        const checkpoint = await readCheckpoint(repoRoot, input.threadId, input.ref);
        const metadata = checkpoint.metadata;
        if (metadata?.kind === "arc") {
          const active = await this.inspectionEntry(inspection, input.threadId);
          if (active?.phase === "active" && active.checkpointCommit === checkpoint.checkpointCommit) return await this.compareActiveArc(input, inspection);
        }
        if (!metadata || (metadata.kind !== "plan" && metadata.kind !== "arc" && metadata.kind !== "implement")) {
          throw new Error("Explicit inspection refs must identify this thread's plan, arc or proposal.");
        }
        const paths = input.paths?.length ? repository.normalizePaths(input.paths) : metadata.scopePaths;
        const changes = await changesOf(checkpoint.checkpointCommit, paths);
        return {
          changes,
          phase: metadata.kind === "plan" ? "plan" : "active",
          checkpointCommit: checkpoint.checkpointCommit,
          checkpointRef: checkpoint.checkpointRef,
          intentName: metadata.intentName ?? null,
          repoRoot,
          scopePaths: metadata.scopePaths,
        };
      }
      return await this.compareActiveArc(input, inspection);
    });
  }

  async listUnclaimedWorkspaceDirt(
    { cwd, modifiedSince, signal }: { cwd: string; modifiedSince: number; signal?: AbortSignal },
    existingInspection?: GitArcInspectionSnapshot,
  ) {
    return await GitObjectReadSession.run(async () => {
      const inspection = existingInspection ?? await this.createInspectionSnapshot(cwd, signal);
      const changedPaths = await inspection.repository.listAllChangedPaths(inspection.head, inspection.tree, signal);
      const unclaimedPaths = await this.inspectionUnclaimed(inspection, changedPaths);
      signal?.throwIfAborted();
      return await inspection.repository.listPathsModifiedSince(unclaimedPaths, modifiedSince);
    });
  }

  async diff(input: ControllerInput & {
    page?: number;
    paths?: string[];
    ref?: string;
    signal?: AbortSignal;
  }, existingInspection?: GitArcInspectionSnapshot): Promise<GitCheckpointDiffResult> {
    return await GitObjectReadSession.run(async () => {
      const result = await this.compare({ ...input, patches: true }, existingInspection);
      return {
        ...result,
        ...createGitArcDiffPage(
          result.changes.map((change) => ({ change, content: change.diff })),
          {
            ...(input.page !== undefined ? { page: input.page } : {}),
            paginate: !input.paths?.length,
          },
        ),
      };
    });
  }

  async createProposal({
    amend,
    amendProposalId,
    cwd,
    description,
    freshDescription,
    freshTitle,
    paths: rawPaths,
    threadId,
    title,
  }: ControllerInput & {
    amend?: boolean;
    amendProposalId?: string;
    description: string;
    freshDescription?: string;
    freshTitle?: string;
    paths?: string[];
    title: string;
  }): Promise<GitCheckpointProposalReceipt> {
    return await GitObjectReadSession.run(() => this.proposals.createProposal({
      amend,
      amendProposalId,
      cwd,
      description,
      freshDescription,
      freshTitle,
      paths: rawPaths,
      threadId,
      title,
    }));
  }

  async getProposal({
    cwd,
    includeNewer,
    includeUnclaimed,
    proposalId,
    threadId,
  }: ControllerInput & { includeNewer: boolean; includeUnclaimed?: boolean; proposalId: string }): Promise<GitCheckpointProposal> {
    return await GitObjectReadSession.run(() => this.proposals.getProposal({ cwd, includeNewer, includeUnclaimed, proposalId, threadId }));
  }

  async rescindProposal(input: ControllerInput & { proposalId: string }) {
    return await GitObjectReadSession.run(() => this.proposals.rescindProposal(input));
  }

  async commitProposal({
    cwd,
    description,
    includeNewer,
    unclaimedSelection,
    mode,
    proposalId,
    threadId,
    title,
  }: ControllerInput & {
    description: string;
    includeNewer: boolean;
    unclaimedSelection?: Extract<GitCheckpointRequest, { action: "proposalCommit" }>["unclaimedSelection"];
    mode?: "amend" | "commit";
    proposalId: string;
    title: string;
  }): Promise<GitCheckpointProposal> {
    return await GitObjectReadSession.run(() => this.proposals.commitProposal({ cwd, description, includeNewer, unclaimedSelection, mode, proposalId, threadId, title }));
  }

  /** Lands proposals in order in one operation; the first failure stops the batch and is returned, not thrown. */
  async commitProposals(input: ControllerInput & {
    entries: GitArcProposalCommitEntry[];
    onAdvance?: (proposalId: string) => void;
    worktree?: GitWorktreeSnapshot;
  }) {
    return await GitObjectReadSession.run(() => this.proposals.commitProposals(input));
  }

  /** The worktree content a whole acceptance measures its claims against, captured once. */
  async captureAcceptanceWorktree(input: ControllerInput & { entries: GitArcProposalCommitEntry[] }) {
    return await GitObjectReadSession.run(() => this.proposals.captureAcceptanceWorktree(input));
  }

  async readLegacyDiffArtifact({ artifactId, threadId }: { artifactId: string; threadId: string }) {
    if (!this.legacyDiffs) throw new Error("Legacy diff storage is not configured.");
    const diff = await this.legacyDiffs.readLegacyDiffArtifact({ artifactId, threadId });
    if (diff === null) throw new Error("Checkpoint diff artifact not found.");
    return diff;
  }

  private processDocuments(repository: WorkbenchGitRepository) {
    return new GitProcessDocumentStore(repository, this.resolveThreadIdentity);
  }

  async admitProcessDocuments({ cwd, paths, threadId }: { cwd: string; paths: readonly string[]; threadId: string }) {
    await this.processDocuments(new WorkbenchGitRepository(await resolveRepoRoot(cwd))).admit({ threadId }, paths);
  }

  /** The backup commits written: project documents' chain, then the scratch folder's; empty when nothing changed. */
  async backupProcessDocuments({ cwd, paths, scratch, threadId }: {
    cwd: string; paths: readonly string[]; scratch?: { root: string; paths: readonly string[] }; threadId: string;
  }) {
    return await GitObjectReadSession.run(async () => {
      const store = this.processDocuments(new WorkbenchGitRepository(await resolveRepoRoot(cwd)));
      const commits = [
        paths.length ? await store.backup({ threadId }, paths) : null,
        scratch?.paths.length ? await store.backupScratch({ threadId }, scratch.root, scratch.paths) : null,
      ];
      return commits.filter((commit): commit is string => commit !== null);
    });
  }

  async restoreScratchProcessDocuments({ cwd, paths, revision, scratch, threadId }: {
    cwd: string; paths: readonly string[]; revision: number; scratch: string; threadId: string;
  }) {
    return await GitObjectReadSession.run(async () => (
      await this.processDocuments(new WorkbenchGitRepository(await resolveRepoRoot(cwd))).restoreScratch({ threadId }, scratch, revision, paths)
    ));
  }

  /** Restores to an arc SHA, a proposal's version of files it changed, a process document backup, or with no ref the active arc's baseline. */
  async restore({
    checkpointCommit,
    confirmRestore,
    cwd,
    paths: rawPaths,
    threadId,
  }: ControllerInput & { checkpointCommit?: string; confirmRestore?: boolean; paths?: string[] }): Promise<GitArcRestoreResult> {
    return await GitObjectReadSession.run(async () => {
      const repoRoot = await resolveRepoRoot(cwd);
      const repository = new WorkbenchGitRepository(repoRoot);
      if (!checkpointCommit) {
        if (!rawPaths?.length || confirmRestore) throw new Error("Checkpoint restore requires a checkpoint ref.");
        const active = await this.registry(repository).find({ threadId });
        if (active?.phase !== "active") throw new Error("This thread does not own an active Git arc.");
        await this.requireRestorableClaims(repository, active, repository.normalizePaths(rawPaths));
        return await this.restoreArc({ checkpointCommit: active.checkpointCommit, cwd: repoRoot, paths: rawPaths, threadId });
      }
      const backupRevision = parseProcessDocumentRevision(checkpointCommit);
      if (backupRevision !== null) {
        if (!rawPaths?.length) throw new Error("Process document restore needs paths.");
        return await this.processDocuments(repository).restore({ threadId }, backupRevision, rawPaths);
      }
      if (!ARC_SHA.test(checkpointCommit)) {
        if (!rawPaths?.length || confirmRestore) {
          throw new GitArcRejectionError({ reason: "invalidRestoreRef" }, "A proposal ID ref needs paths, and accepts only files that proposal changed. For a full restore, pass an arc SHA.");
        }
        return await this.restoreProposalVersion(repository, threadId, checkpointCommit, rawPaths);
      }
      return await this.restoreArc({
        checkpointCommit, ...(confirmRestore !== undefined ? { confirmRestore } : {}), cwd: repoRoot, ...(rawPaths ? { paths: rawPaths } : {}), threadId,
      });
    });
  }

  /** Claims are the write gate for restores that name no arc snapshot; a folder is never covered by the file claims inside it. */
  private async requireRestorableClaims(repository: WorkbenchGitRepository, entry: GitArcRegistryEntry | null, paths: string[]) {
    const owned = new GitArcPathSet(entry
      ? [...getGitArcLiveClaimPaths(entry), ...await this.stack(repository).pendingBaselinePaths(entry)]
      : []);
    const outside = paths.filter((filePath) => !owned.covers(filePath));
    if (outside.length) {
      throw new GitArcRejectionError({ reason: "pathsOutsideClaims", paths: outside }, `Restored paths must stay within this thread's claims: ${outside.join(", ")}`);
    }
  }

  /** Outside its own paths a proposal's tree holds stale base content, so only the files it changed have a version to restore. */
  private async restoreProposalVersion(repository: WorkbenchGitRepository, threadId: string, proposalId: string, rawPaths: string[]): Promise<GitArcRestoreResult> {
    const proposal = await this.store(repository).readProposal(threadId, proposalId);
    const paths = repository.normalizePaths(rawPaths);
    const proposalPaths = new GitArcPathSet(proposal.metadata.paths);
    const outside = paths.filter((filePath) => !proposalPaths.covers(filePath));
    if (outside.length) {
      throw new GitArcRejectionError(
        { reason: "restorePathsOutsideProposal", paths: outside },
        `These paths are not in proposal ${proposalId}: ${outside.join(", ")}. Omit ref to restore them to the current arc baseline.`,
      );
    }
    await this.requireRestorableClaims(repository, await this.registry(repository).find({ threadId }), paths);
    return {
      checkpointCommit: proposal.proposalCommit,
      checkpointRef: proposal.proposalRef,
      intentName: null,
      repoRoot: repository.root,
      restored: true as const,
      restoredPaths: await this.writeRestoredPaths(repository, proposal.proposalCommit, paths),
      scopePaths: proposal.metadata.paths,
    };
  }

  /**
   * Restore & unclaim abandons pending sealed layers, measuring only from a landed baseline tip, which is real history;
   * otherwise it lands on the arc's logical baseline.
   */
  private async releasingRestoreSource(
    repository: WorkbenchGitRepository,
    entry: GitArcRegistryEntry | null,
    checkpoint: { checkpointCommit: string; parent: string | null },
    paths: string[],
    threadId: string,
  ) {
    const stack = this.stack(repository);
    const baselineTip = await stack.baselineTip(entry, checkpoint);
    if (baselineTip && !baselineTip.pending) {
      await stack.validateBaseline(baselineTip.commit, paths, await repository.headOrNull());
      return await stack.sealedTree(checkpoint.checkpointCommit, baselineTip.commit);
    }
    const restoreSource = await this.proposals.logicalBaseline({
      checkpointCommit: checkpoint.checkpointCommit,
      checkpointParent: checkpoint.parent,
      cwd: repository.root,
      ignoreStack: true,
      threadId,
    });
    const headMovement = await repository.classifyHeadMovement(restoreSource, paths, restoreSource);
    if (headMovement.kind === "incompatible") {
      throw new Error("Repository HEAD moved incompatibly after this checkpoint. Ask the user before restoring selected paths.");
    }
    if (headMovement.changedPaths.length) {
      throw new Error(`Selected restore paths no longer match the arc baseline: ${headMovement.changedPaths.join(", ")}`);
    }
    return restoreSource;
  }

  /** Makes `paths` match `source`, removing those it lacks; returns what changed. */
  private async writeRestoredPaths(repository: WorkbenchGitRepository, source: string | null, paths: string[]) {
    const currentTree = await repository.writeScopedWorktreeTree(paths, source);
    const changedPaths = await repository.listChangedPaths(source, currentTree, paths);
    const sourcePaths = new Set(await repository.listTreePaths(source, paths));
    await Promise.all(changedPaths.filter((filePath) => !sourcePaths.has(filePath)).map(async (filePath) => {
      await fs.rm(repository.resolvePath(filePath), { force: true, recursive: true });
    }));
    await repository.restorePaths(source, changedPaths.filter((filePath) => sourcePaths.has(filePath)));
    return [...new Set(changedPaths)].sort((left, right) => left.localeCompare(right));
  }

  private async restoreArc({
    checkpointCommit,
    confirmRestore,
    cwd,
    paths: rawPaths,
    threadId,
  }: CheckpointInput & { confirmRestore?: boolean; paths?: string[] }): Promise<GitArcRestoreResult> {
    return await GitObjectReadSession.run(async () => {
      if (!rawPaths?.length && !confirmRestore) throw new Error("Checkpoint restore requires confirmation or selected paths.");
      const repoRoot = await resolveRepoRoot(cwd);
      const repository = new WorkbenchGitRepository(repoRoot);

      if (!rawPaths?.length) {
        const registry = this.registry(repository);
        const active = await registry.find({ threadId });
        const owningArc = active?.phase === "active" ? active : null;
        const checkpoint = owningArc
          ? await readCheckpoint(repoRoot, threadId, checkpointCommit)
          : await readRestorableCheckpoint(repoRoot, threadId, checkpointCommit);
        if (owningArc && owningArc.checkpointCommit !== checkpoint.checkpointCommit) {
          const activeCheckpoint = await readCheckpoint(repoRoot, threadId, owningArc.checkpointCommit);
          if (activeCheckpoint.metadata?.amendedFrom === checkpoint.checkpointCommit) {
            return await this.restore({
              checkpointCommit: owningArc.checkpointCommit,
              confirmRestore: true,
              cwd: repoRoot,
              paths: owningArc.claimedPaths,
              threadId,
            });
          }
          throw new Error("This thread owns a different active Git arc. Restore that arc or release it before restoring historical work.");
        }
        const metadata = requireArcMetadata(checkpoint);
        if (owningArc) {
          return await this.restore({
            checkpointCommit,
            confirmRestore: true,
            cwd: repoRoot,
            paths: owningArc.claimedPaths,
            threadId,
          });
        }
        // A machine checkpoint holds every file any arc absorbed, so only the arc's own scope goes back.
        const scope = repository.machine ? new GitArcPathSet(metadata.scopePaths) : null;
        const currentTree = scope ? await repository.writeScopedWorktreeTree([...metadata.scopePaths]) : await repository.writeWorktreeTree();
        const changedPaths = (await repository.listAllChangedPaths(checkpoint.checkpointCommit, currentTree))
          .filter((filePath) => !scope || scope.covers(filePath));
        const checkpointPaths = new Set(await repository.listTreePaths(checkpoint.checkpointCommit));
        const addedPaths = changedPaths.filter((filePath) => !checkpointPaths.has(filePath));
        await Promise.all(addedPaths.map(async (filePath) => {
          await fs.rm(repository.resolvePath(filePath), { force: true, recursive: true });
        }));
        if (scope) await repository.restorePaths(checkpoint.checkpointCommit, changedPaths.filter((filePath) => checkpointPaths.has(filePath)));
        else await repository.restoreWorktree(checkpoint.checkpointCommit);
        const outcomeUpdate = await prepareArcOutcome(repository, threadId, {
          committedSha: null,
          proposalId: null,
          sourceCheckpoint: checkpoint.checkpointCommit,
          status: "released",
          successorCheckpoint: null,
          version: 1,
        });
        await repository.updateRefs([outcomeUpdate]);
        return {
          checkpointCommit: checkpoint.checkpointCommit,
          checkpointRef: checkpoint.checkpointRef,
          intentName: metadata.intentName ?? null,
          repoRoot,
          restored: true as const,
          scopePaths: metadata.scopePaths,
        };
      }

      const releasingArc = confirmRestore
        ? await this.requireActiveArc({ cwd: repoRoot, threadId })
        : null;
      if (releasingArc && releasingArc.checkpoint.checkpointCommit !== checkpointCommit) {
        if (releasingArc.metadata.amendedFrom !== checkpointCommit) {
          throw new Error("The restore ref does not match this thread's active Git arc.");
        }
      }
      const paths = repository.normalizePaths(rawPaths);
      const releasingPaths = new Set(releasingArc?.active.claimedPaths);
      if (releasingArc && (paths.length !== releasingPaths.size || paths.some(filePath => !releasingPaths.has(filePath)))) {
        throw new Error("Restore & unclaim must select the active arc's complete claimed file set.");
      }
      const checkpoint = releasingArc?.checkpoint
        ?? await readCheckpoint(repoRoot, threadId, checkpointCommit);
      const metadata = releasingArc?.metadata ?? checkpoint.metadata;
      if (!metadata?.scopePaths.length) throw new Error("This checkpoint does not contain a restorable file set.");
      const stack = this.stack(repository);
      const entry = await this.registry(repository).find({ threadId });
      const restoreSource = releasingArc
        ? await this.releasingRestoreSource(repository, entry, checkpoint, paths, threadId)
        : await stack.selectedRestoreSource(entry, checkpoint, paths, await repository.headOrNull());
      const restoredPaths = await this.writeRestoredPaths(repository, restoreSource, paths);
      if (releasingArc) {
        const { updates: proposalUpdates } = await this.proposals.prepareUnavailableUpdates({
          cwd: releasingArc.repository.root,
          proposalIds: releasingArc.active.proposalIds ?? [],
          reason: "The active Git arc was restored and unclaimed without committing this proposal.",
          threadId,
        });
        const registryMutation = await releasingArc.registry.prepareSet({
          ...releasingArc.active,
          claimedPaths: [],
          phase: "resolved",
          stackTip: null,
        }, releasingArc.active.checkpointCommit);
        const previousOutcome = await readArcOutcome(releasingArc.repository, threadId, checkpoint.checkpointCommit);
        const outcomeUpdate = await prepareArcOutcome(releasingArc.repository, threadId, {
          acceptedProposals: previousOutcome?.acceptedProposals ?? [],
          ...previousOutcome?.acceptedLineage ? { acceptedLineage: true as const } : {},
          committedSha: previousOutcome?.committedSha ?? null,
          proposalId: previousOutcome?.proposalId ?? null,
          sourceCheckpoint: checkpoint.checkpointCommit,
          status: "released",
          successorCheckpoint: null,
          version: 1,
        });
        await releasingArc.repository.updateRefs([
          ...proposalUpdates,
          outcomeUpdate,
          ...registryMutation.updates,
        ]);
      }
      return {
        checkpointCommit: checkpoint.checkpointCommit,
        checkpointRef: checkpoint.checkpointRef,
        intentName: metadata.intentName ?? null,
        repoRoot,
        restored: true as const,
        restoredPaths,
        scopePaths: metadata.scopePaths,
      };
    });
  }
}
