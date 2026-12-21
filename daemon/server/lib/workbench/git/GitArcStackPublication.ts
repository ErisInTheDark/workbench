/*
 * Exports:
 * - default GitArcStackPublication: land a rewritten own stack in one ref transaction: new and replaced stack layer refs,
 *   every other ref naming an old layer tip remapped (settled proposals frozen), rebuilt proposals rebased or published
 *   under new ids with their originals superseded, retired proposals rescinded or superseded, and the owner's registry
 *   row moved to the new tip with released paths back in its active claims. Restack and stack history sessions share it.
 * - GitArcStackPublishedProposal: one proposal as the rewrite rebuilt it, with any new message.
 * - GitArcStackRetiredProposal: a proposal the rewrite removes, and what replaced it.
 * - GitArcStackPublicationInput: everything one publication writes.
 */
import { logProcess } from "workbench-shared/process/process-log";
import { remapProposalMetadata, type ProposalMetadata } from "workbench-shared/workbench/git/git-arc-storage";
import GitArcClaimOwnershipController from "./GitArcClaimOwnershipController";
import GitArcHistoryRewriter from "./GitArcHistoryRewriter";
import GitArcRegistry, { REGISTRY_REF, type GitArcRegistryEntry } from "./GitArcRegistry";
import type { GitArcStackRebuilt } from "./GitArcStackRebuild";
import GitCheckpointStore, { type StoredProposal } from "./GitCheckpointStore";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";
import type { GitRefUpdate } from "./WorkbenchGitRepository";
import { passthroughGitArcThreadIdentityResolver, type GitArcThreadIdentityResolver } from "./git-arc-thread-identity";

export interface GitArcStackPublishedProposal extends GitArcStackRebuilt {
  /** Replaces the message of a proposal published under a new id. */
  message?: { description: string; sourceCheckpoint?: string; title: string };
  /** False when `proposal` only lends its metadata to a new proposal and lives on elsewhere; it is then left as is. */
  supersedesOriginal?: boolean;
}

export type GitArcStackRetiredProposal =
  | { proposal: StoredProposal; status: "rescinded" }
  | { proposal: StoredProposal; status: "superseded"; supersededByProposalId: string };

export interface GitArcStackPublicationInput {
  entry: GitArcRegistryEntry;
  identity: { threadId: string };
  layers: {
    /** Old layer tip to its replacement, for every other ref that names it. */
    commits: ReadonlyMap<string, string>;
    deletes: Array<{ oldValue: string; ref: string }>;
    /** Layer refs the remap must leave alone: they are deleted or written here. */
    replacedRefs: readonly string[];
    /** Commits that are stack tips after the rewrite; a proposal built on one records it as its stack base. */
    tips: ReadonlySet<string>;
    updates: GitRefUpdate[];
  };
  /** Retained and saved-stash lifecycle ids after the rewrite, from the ids before it. */
  mapProposalIds(ids: readonly string[]): string[];
  /** The owner's own lifecycle ids after the rewrite. */
  proposalIds: string[];
  rebuilt: readonly GitArcStackPublishedProposal[];
  /** Paths returning to the owner's active claims. */
  releasedClaims: readonly string[];
  retired: readonly GitArcStackRetiredProposal[];
  stackTip: string | null;
  /** Proposal ids whose rebuilt state changed and is written. */
  touched: ReadonlySet<string>;
}

export default class GitArcStackPublication {
  constructor(
    private readonly repository: WorkbenchGitRepository,
    private readonly resolveThreadIdentity: GitArcThreadIdentityResolver = passthroughGitArcThreadIdentityResolver,
  ) {}

  /** Publishes the rewrite; resolves to the metadata of every proposal published under a new id, by that id. */
  async publish(input: GitArcStackPublicationInput) {
    const { entry, identity, layers, rebuilt, touched } = input;
    const store = new GitCheckpointStore(this.repository);
    const registry = new GitArcRegistry(this.repository, this.resolveThreadIdentity);
    const ownProposalIds = new Set(await store.listProposalIds(identity.threadId));
    const rewrite = layers.commits.size
      ? await new GitArcHistoryRewriter(this.repository).prepare(layers.commits, {
        excludeRefs: [
          REGISTRY_REF,
          ...layers.replacedRefs,
          ...[...touched].filter(id => ownProposalIds.has(id)).map(id => store.proposalRefName(identity.threadId, id)),
        ],
        freezeSettledProposals: true,
      })
      : { commits: new Map<string, string>(), deletes: [], updates: [], warnings: [] };
    if (rewrite.warnings.length) logProcess({ source: "GIT", subject: "arc stack edit", status: "skipped", detail: rewrite.warnings.slice(0, 5).join("; ") });
    const commits = rewrite.commits;

    const proposalUpdates: GitRefUpdate[] = [];
    const replacements = new Map<string, ProposalMetadata>();
    const settle = async (proposal: StoredProposal, metadata: ProposalMetadata) => {
      const { commit } = await store.createProposalCommit(proposal.tree, metadata, { previous: proposal });
      proposalUpdates.push({ newValue: commit, oldValue: proposal.proposalCommit, ref: proposal.proposalRef });
    };
    for (const result of rebuilt) {
      const { proposal } = result;
      const id = proposal.metadata.proposalId;
      if (!touched.has(id)) continue;
      const remapped = remapProposalMetadata(proposal.metadata, commits);
      const { stackBase: _stackBase, ...withoutStackBase } = remapped;
      const rebased: ProposalMetadata = {
        ...withoutStackBase,
        ...(result.base !== proposal.metadata.baseCommit ? { baseCommit: result.base, liveBaseCommit: result.base } : {}),
        ...(result.base && layers.tips.has(result.base) ? { stackBase: result.base } : {}),
        livePaths: result.livePaths,
        paths: result.paths,
      };
      if (!result.newId) {
        const { commit } = await store.createProposalCommit(result.tree, rebased);
        proposalUpdates.push({ newValue: commit, oldValue: proposal.proposalCommit, ref: proposal.proposalRef });
        continue;
      }
      const metadata: ProposalMetadata = {
        ...rebased,
        committedSha: null,
        proposalId: result.newId,
        status: "proposed",
        supersededByProposalId: null,
        supersededBySha: null,
        unavailableReason: null,
        ...(result.message ? {
          description: result.message.description, title: result.message.title,
          ...result.message.sourceCheckpoint ? { sourceCheckpoint: result.message.sourceCheckpoint } : {},
        } : {}),
      };
      const created = await store.createProposalCommit(result.tree, metadata);
      proposalUpdates.push({ newValue: created.commit, oldValue: null, ref: await store.proposalRefName(identity.threadId, result.newId) });
      replacements.set(result.newId, created.metadata);
      if (result.supersedesOriginal !== false) {
        await settle(proposal, { ...remapped, status: "superseded", supersededByProposalId: result.newId, supersededBySha: null, unavailableReason: null });
      }
    }
    for (const retired of input.retired) {
      const remapped = remapProposalMetadata(retired.proposal.metadata, commits);
      await settle(retired.proposal, retired.status === "rescinded"
        ? { ...remapped, status: "rescinded", unavailableReason: null }
        : { ...remapped, status: "superseded", supersededByProposalId: retired.supersededByProposalId, supersededBySha: null, unavailableReason: null });
    }

    let nextEntry: GitArcRegistryEntry = {
      ...entry,
      checkpointCommit: commits.get(entry.checkpointCommit) ?? entry.checkpointCommit,
      proposalId: input.proposalIds.at(-1) ?? null,
      proposalIds: input.proposalIds,
      stackTip: input.stackTip,
      ...(entry.retainedArc ? {
        retainedArc: {
          ...entry.retainedArc,
          checkpointCommit: commits.get(entry.retainedArc.checkpointCommit) ?? entry.retainedArc.checkpointCommit,
          proposalIds: input.mapProposalIds(entry.retainedArc.proposalIds),
        },
      } : {}),
      ...(entry.savedStash ? {
        savedStash: {
          ...entry.savedStash,
          checkpointCommit: commits.get(entry.savedStash.checkpointCommit) ?? entry.savedStash.checkpointCommit,
          proposalIds: input.mapProposalIds(entry.savedStash.proposalIds),
        },
      } : {}),
    };
    if (input.releasedClaims.length) {
      const ownership = new GitArcClaimOwnershipController(this.repository, this.resolveThreadIdentity);
      nextEntry = ownership.withActiveClaims(nextEntry, [...new Set([...(await ownership.project(entry)).activeClaims, ...input.releasedClaims])]);
    }
    const { updatedAt: _updatedAt, ...claim } = nextEntry;
    const registryMutation = await registry.prepareClaim(claim, { commitRemaps: commits, expectedCheckpointCommit: entry.checkpointCommit });
    const applied = await this.repository.updateRefs(
      [...layers.updates, ...rewrite.updates, ...registryMutation.updates, ...proposalUpdates],
      [...layers.deletes, ...rewrite.deletes],
    );
    return { applied, commits, replacements };
  }
}
