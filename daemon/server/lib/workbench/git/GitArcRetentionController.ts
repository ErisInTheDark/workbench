/*
 * Exports:
 * - default GitArcRetentionController: expire one resolved thread's refs (with Git arc state on, its state node, cutting
 *   the state's history) only after rechecking all actionable work; and drop live threads' durably committed proposals
 *   that nothing still names.
 * - GitArcRetentionResult: exact thread-namespace cleanup result.
 */
import GitArcRegistry, { getGitArcLiveClaimPaths } from "./GitArcRegistry";
import GitArcStackController from "./GitArcStackController";
import GitCheckpointStore from "./GitCheckpointStore";
import GitObjectReadSession from "./GitObjectReadSession";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
import { parseVirtualArcRef } from "./arc-state/git-arc-state-refs";
import { gitArcStateEnabled } from "./arc-state/git-arc-state-switch";
import {
  checkpointNamespace,
  LEGACY_GIT_ARC_AGENT_REFS,
  normalizeThreadId,
} from "workbench-shared/workbench/git/git-arc-storage";
import {
  passthroughGitArcThreadIdentityResolver,
  type GitArcThreadIdentityResolver,
} from "./git-arc-thread-identity";

export interface GitArcRetentionResult {
  prunedRefCount: number;
  registryEntryRemoved: boolean;
}

/** Provider-keyed refs the storage conversion left under the thread's own id: shadowed duplicates of what it moved. */
function isLegacyRefOf(ref: string, threadId: string) {
  const segments = ref.slice(LEGACY_GIT_ARC_AGENT_REFS.length + 1).split("/");
  return segments[0] === threadId || segments[1] === threadId;
}

export default class GitArcRetentionController {
  constructor(
    private readonly resolveThreadIdentity: GitArcThreadIdentityResolver = passthroughGitArcThreadIdentityResolver,
  ) {}

  async canPruneThread({
    cwd, durableProposalIds, threadId,
  }: { cwd: string; durableProposalIds: readonly string[]; threadId: string }) {
    const repository = await WorkbenchGitRepository.tryOpen(cwd);
    if (!repository) return true;
    const registry = new GitArcRegistry(repository, this.resolveThreadIdentity);
    const entry = await registry.find({ threadId });
    return !await this.hasActionableState(repository, threadId, entry)
      && await this.hasDurableCommitCoverage(repository, threadId, durableProposalIds);
  }

  async pruneThread({
    cwd,
    durableProposalIds,
    threadId,
  }: {
    cwd: string;
    durableProposalIds: readonly string[];
    threadId: string;
  }): Promise<GitArcRetentionResult> {
    // One read scope, so the registry release and the thread's removal stage one state.
    return await GitObjectReadSession.run(async () => await this.#pruneThread({ cwd, durableProposalIds, threadId }));
  }

  async #pruneThread({
    cwd,
    durableProposalIds,
    threadId,
  }: {
    cwd: string;
    durableProposalIds: readonly string[];
    threadId: string;
  }): Promise<GitArcRetentionResult> {
    const repository = await WorkbenchGitRepository.tryOpen(cwd);
    if (!repository) return { prunedRefCount: 0, registryEntryRemoved: false };
    const identity = await this.resolveThreadIdentity({ repositoryRoot: repository.root, threadId });
    if (!identity) throw new Error("The Git arc owner identity is unavailable.");
    const registry = new GitArcRegistry(repository, this.resolveThreadIdentity);
    const entry = await registry.find({ threadId });
    if (await this.hasActionableState(repository, threadId, entry)) {
      throw new Error("Git arc history cannot expire while the thread owns actionable work.");
    }
    if (!await this.hasDurableCommitCoverage(repository, threadId, durableProposalIds)) {
      throw new Error("Git arc history cannot expire before every accepted commit has durable thread ownership.");
    }
    const storageId = normalizeThreadId(identity.threadId);
    // Only the thread's own namespace; Git matches the prefix up to a slash, never a longer thread id.
    const refs = [
      ...await repository.listRefsWithValues(checkpointNamespace(storageId).replace(/\/checkpoints$/u, "")),
      ...(await repository.listRefsWithValues(LEGACY_GIT_ARC_AGENT_REFS)).filter(({ ref }) => isLegacyRefOf(ref, storageId)),
    ];
    const registryMutation = await registry.prepareRelease(
      { threadId },
      entry ? { expectedCheckpointCommit: entry.checkpointCommit } : undefined,
    );
    if (gitArcStateEnabled()) {
      // One subtree removal instead of one edit per ref; the expiry also starts the state's history afresh.
      const transaction = await GitArcStateTransaction.forOperation(repository);
      await transaction.deleteThread(storageId);
      transaction.cutHistory();
      await repository.updateRefs([], refs.filter(({ ref }) => !parseVirtualArcRef(ref)).map(({ ref, value }) => ({ oldValue: value, ref })));
    } else {
      await repository.updateRefs(
        registryMutation?.updates ?? [],
        refs.map(({ ref, value }) => ({ oldValue: value, ref })),
      );
    }
    return {
      prunedRefCount: refs.length,
      registryEntryRemoved: Boolean(registryMutation?.updates.length),
    };
  }

  /**
   * With Git arc state on, drops a live thread's committed proposals whose commits SQLite already holds durably, so the
   * state keeps only proposals that can still change. Anything a lifecycle, saved stash or sealed layer still names stays.
   * Returns how many were dropped.
   */
  async pruneLandedProposals({ cwd, durableProposalIds, threadId }: {
    cwd: string; durableProposalIds: readonly string[]; threadId: string;
  }): Promise<number> {
    if (!gitArcStateEnabled() || !durableProposalIds.length) return 0;
    return await GitObjectReadSession.run(async () => {
      const repository = await WorkbenchGitRepository.tryOpen(cwd);
      if (!repository) return 0;
      const identity = await this.resolveThreadIdentity({ repositoryRoot: repository.root, threadId });
      if (!identity) return 0;
      const entry = await new GitArcRegistry(repository, this.resolveThreadIdentity).find({ threadId });
      const named = new Set([
        ...entry?.proposalIds ?? [],
        ...entry?.retainedArc?.proposalIds ?? [],
        ...entry?.savedStash?.proposalIds ?? [],
        ...await new GitArcStackController(repository, this.resolveThreadIdentity).sealedProposalIds(entry),
      ]);
      const storageId = normalizeThreadId(identity.threadId);
      const transaction = await GitArcStateTransaction.forOperation(repository);
      let pruned = 0;
      for (const proposalId of new Set(durableProposalIds)) {
        if (named.has(proposalId)) continue;
        if ((await transaction.view.proposal(storageId, proposalId))?.metadata.status !== "committed") continue;
        await transaction.deleteProposal(storageId, proposalId);
        pruned += 1;
      }
      if (pruned) await repository.updateRefs([]);
      return pruned;
    });
  }

  private async hasDurableCommitCoverage(
    repository: WorkbenchGitRepository,
    threadId: string,
    durableProposalIds: readonly string[],
  ) {
    const durable = new Set(durableProposalIds);
    const committed = await new GitCheckpointStore(repository).readCommittedProposalHistory(threadId);
    return committed.every(({ proposalId }) => durable.has(proposalId));
  }

  private async hasActionableState(
    repository: WorkbenchGitRepository,
    threadId: string,
    entry: Awaited<ReturnType<GitArcRegistry["find"]>>,
  ) {
    if (!entry) return false;
    if (entry.savedStash) return true;
    // Other threads' chains read a thread's own layers; a tip inherited from elsewhere needs nothing kept here.
    if ((await new GitArcStackController(repository, this.resolveThreadIdentity).readOwnLayers(entry)).length) return true;
    if (entry.phase !== "resolved"
      && !(entry.phase === "plan" && !getGitArcLiveClaimPaths(entry).length)) return true;
    const proposals = await new GitCheckpointStore(repository).readProposalSummaries(threadId, entry.proposalIds ?? []);
    return proposals.some(({ status }) => status === "proposed" || status === "unavailable");
  }
}
