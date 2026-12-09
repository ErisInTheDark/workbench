/*
 * Exports:
 * - default GitArcStackAdoption: prepare intact sealed layers and pending proposals under the adopting owner's refs.
 */
import { randomUUID } from "node:crypto";
import { normalizeThreadId, remapProposalMetadata } from "workbench-shared/workbench/git/git-arc-storage";
import type { GitArcStackLayer } from "./GitArcStackController";
import GitCheckpointStore from "./GitCheckpointStore";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";
import type { GitRefUpdate } from "./WorkbenchGitRepository";

export default class GitArcStackAdoption {
  constructor(private readonly repository: WorkbenchGitRepository) {}

  async prepare(input: {
    chain: readonly GitArcStackLayer[];
    sourceThreadId: string;
    recipientThreadId: string;
    recipientCheckpoint: string;
  }) {
    const { chain, sourceThreadId, recipientThreadId, recipientCheckpoint } = input;
    const store = new GitCheckpointStore(this.repository);
    const summaries = await store.readProposalSummaryGroups(chain.map(({ layer }) => ({
      threadId: layer.threadId, proposalIds: layer.proposalIds,
    })));
    const commits = new Map<string, string>();
    const movedIds = new Map<string, string>();
    const excludedRefs: string[] = [];
    const updates: GitRefUpdate[] = [];

    for (const [index, current] of chain.entries()) {
      const { layer, parent, tipCommit } = current;
      const movesOwner = normalizeThreadId(layer.threadId) === normalizeThreadId(sourceThreadId);
      const pending = movesOwner ? (summaries[index] ?? []).filter(proposal => proposal.status === "proposed") : [];
      const nextParent = parent ? commits.get(parent) ?? parent : null;
      if (!pending.length && nextParent === parent) continue;
      const stored = await store.readCheckpoint(layer.threadId, tipCommit);
      if (stored.metadata?.kind !== "stack" || !stored.metadata.stackLayer) {
        throw new Error("An adopted stack layer is unavailable.");
      }
      const ids = new Map<string, string>();
      for (const { proposalId } of pending) {
        const proposal = await store.readProposal(layer.threadId, proposalId);
        const nextId = randomUUID();
        const created = await store.createProposalCommit(proposal.tree, {
          ...remapProposalMetadata(proposal.metadata, commits),
          proposalId: nextId,
          sourceCheckpoint: recipientCheckpoint,
        });
        updates.push({
          ref: await store.proposalRefName(recipientThreadId, nextId), oldValue: null, newValue: created.commit,
        });
        ids.set(proposalId, nextId);
        movedIds.set(proposalId, nextId);
      }
      const nextLayer = pending.length ? {
        ...layer,
        threadId: recipientThreadId,
        proposalIds: [...ids.values()],
        ...(layer.proposals ? {
          proposals: layer.proposals.flatMap(proposal => {
            const proposalId = ids.get(proposal.proposalId);
            return proposalId ? [{ ...proposal, proposalId }] : [];
          }),
        } : {}),
      } : layer;
      const prepared = await store.prepareCheckpoint(nextLayer.threadId, await this.repository.resolveTree(tipCommit), nextParent, {
        ...stored.metadata, stackLayer: nextLayer,
      });
      updates.push(prepared.update);
      excludedRefs.push(stored.checkpointRef);
      commits.set(tipCommit, prepared.checkpointCommit);
    }
    return { commits, excludedRefs, movedIds, updates };
  }
}
