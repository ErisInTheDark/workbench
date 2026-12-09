/*
 * Exports:
 * - GitArcGuardReturn: sealed-layer guards a whole disown hands back to that layer's live owner.
 * - prepareGuardReturns: owner rows widened by returned guards, each on a successor checkpoint, for one registry write.
 * - prepareContinuedOutcome: outcome linking an arc checkpoint to its scope-changing successor.
 */
import GitCheckpointStore from "./GitCheckpointStore";
import type { GitArcOwnerReplacement, GitArcRegistryEntry } from "./GitArcRegistry";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";
import type { GitRefUpdate } from "./WorkbenchGitRepository";

export interface GitArcGuardReturn {
  owner: GitArcRegistryEntry;
  paths: string[];
}

export async function prepareContinuedOutcome(store: GitCheckpointStore, threadId: string, sourceCheckpoint: string, successorCheckpoint: string) {
  const previous = await store.readOutcome(threadId, sourceCheckpoint);
  return await store.prepareOutcome(threadId, {
    acceptedProposals: previous?.acceptedProposals ?? [],
    ...previous?.acceptedLineage ? { acceptedLineage: true as const } : {},
    committedSha: previous?.committedSha ?? null,
    proposalId: previous?.proposalId ?? null,
    sourceCheckpoint,
    status: "continued",
    successorCheckpoint,
    version: 1,
  });
}

/** Returned paths keep the releasing checkpoint's baseline content, so the owner's drift reads exactly as the holder's did. */
export async function prepareGuardReturns(repository: WorkbenchGitRepository, releasingCheckpoint: string, returns: readonly GitArcGuardReturn[]) {
  const store = new GitCheckpointStore(repository);
  const owners: GitArcOwnerReplacement[] = [];
  const updates: GitRefUpdate[] = [];
  for (const { owner, paths } of returns) {
    const arc = owner.phase === "plan" ? owner.retainedArc : owner;
    if (!arc) throw new Error("A guard can only return to an owner with a live arc.");
    const checkpoint = await store.readCheckpoint(owner.threadId, arc.checkpointCommit);
    if (!checkpoint.metadata || !["arc", "implement"].includes(checkpoint.metadata.kind)) {
      throw new Error("The layer owner's arc has no implementation checkpoint.");
    }
    const claimedPaths = [...new Set([...arc.claimedPaths, ...paths])].sort();
    const successor = await store.prepareCheckpoint(owner.threadId,
      await repository.writeTreeWithPathsFromSource(checkpoint.checkpointCommit, releasingCheckpoint, paths),
      checkpoint.parent, { ...checkpoint.metadata, amendedFrom: checkpoint.checkpointCommit, scopePaths: claimedPaths });
    updates.push(successor.update, await prepareContinuedOutcome(store, owner.threadId, checkpoint.checkpointCommit, successor.checkpointCommit));
    const widened = { checkpointCommit: successor.checkpointCommit, claimedPaths };
    owners.push({
      identity: { threadId: owner.threadId },
      expectedCheckpointCommit: owner.checkpointCommit,
      next: owner.phase === "plan" && owner.retainedArc
        ? { ...owner, retainedArc: { ...owner.retainedArc, ...widened } }
        : { ...owner, ...widened },
    });
  }
  return { owners, updates };
}
