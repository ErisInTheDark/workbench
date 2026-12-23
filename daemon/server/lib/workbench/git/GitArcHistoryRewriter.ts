/*
 * Exports:
 * - default GitArcHistoryRewriter: remap affected arc objects, reusing content when parent trees are unchanged and judging
 *   untouched checkpoints and proposals from process-wide commit digests; resolve rewritten commits forward through aliases
 *   and back through origins.
 * - GitArcHistoryRewritePlan: prepared ref updates, deletes, commit aliases and bounded warnings.
 * - GitArcHistoryRewriteOptions: refs excluded from remapping, whether settled proposal states stay frozen, the merge
 *   every three-way remap goes through, a HEAD move that pending work follows without rewriting history, and for
 *   rewrites that are not one-to-one, which commit holds each old commit's change, its origins, and whether stored
 *   commit identities stay as they were.
 * - GitArcRewriteMerge: one three-way merge a rewrite needs, named for whoever resolves its conflicts.
 * - remapGitArcClaimLossHead: preserve frozen stash bases and remap ordinary loss boundaries.
 * - oneToOneOrigins: the origins an amend or replay records, each new commit from the one it replaced.
 * - COMMIT_REWRITE_MAP_REF: durable commit alias ref; with Git arc state on, aliases live in its rewrites trie instead.
 */
import ByteBoundedCache from "../../byte-bounded-cache";
import GitArcRegistry, { REGISTRY_REF } from "./GitArcRegistry";
import GitObjectReadSession from "./GitObjectReadSession";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
import { GIT_ARC_STATE_REF } from "./arc-state/git-arc-state-paths";
import { gitArcStateEnabled } from "./arc-state/git-arc-state-switch";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import { GitArcClaimLossSchema } from "workbench-shared/workbench/git/git-arc-status";
import WorkbenchGitRepository, { type GitCommitIdentity, type GitRefUpdate } from "./WorkbenchGitRepository";
import {
  CHECKPOINT_METADATA_MARKER,
  PROPOSAL_METADATA_MARKER,
  checkpointMessage,
  type CheckpointMetadata,
  GIT_ARC_THREAD_REFS,
  LEGACY_GIT_ARC_AGENT_REFS,
  parseGitArcThreadRef,
  parseMarkedMetadata,
  proposalMessage,
  type ProposalMetadata,
  proposalNamespace,
  remapArcOutcome,
  remapCheckpointMetadata,
  remapProposalMetadata,
  type ArcOutcome,
  type StackLayerMetadata,
} from "workbench-shared/workbench/git/git-arc-storage";

export const COMMIT_REWRITE_MAP_REF = "refs/worktree/workbench/commit-rewrites";

export function remapGitArcClaimLossHead(
  claimLoss: { frozen: boolean; head?: string | null },
  commits: ReadonlyMap<string, string>,
) {
  const head = claimLoss.head ?? null;
  return claimLoss.frozen || head === null
    ? head
    : commits.get(head) ?? head;
}

export interface GitArcHistoryRewritePlan {
  commits: Map<string, string>;
  deletes: Array<{ oldValue: string; ref: string }>;
  updates: GitRefUpdate[];
  warnings: string[];
}

export interface GitArcHistoryRewriteOptions {
  excludeRefs?: Iterable<string>;
  /** Stack edits only rewrite unlanded tips, so settled proposal states are history that could only fail to merge. */
  freezeSettledProposals?: boolean;
  /** Where each old branch commit's own change now lives, which `resolveAlias` answers; the branch map by default. */
  aliases?: ReadonlyMap<string, string>;
  /** Each new branch commit's old commits, which owner lookups walk back; only branch rewrites record them. */
  origins?: ReadonlyMap<string, readonly string[]>;
  /** False keeps stored commit identities (accepted, amended, superseding commits) for aliases and origins to answer. */
  remapCommitFacts?: boolean;
  /** Every three-way merge the rewrite needs; a clean `mergeTree` that rejects on conflict by default. */
  merge?: GitArcRewriteMerge;
  /**
   * HEAD moved from `from` to `to` without rewriting it: pending stacks and commit-mode pending proposals on `from` move
   * onto `to`. `from` stays in history, so it never aliases and stored commit facts keep naming it.
   */
  rebase?: { from: string; to: string };
}

/** `right`'s change since `base` merged onto `left`, as a tree; `subject` names the arc object being merged. */
export type GitArcRewriteMerge = (base: string, left: string, right: string, subject: string) => Promise<string>;

/** The origins of a one-to-one branch rewrite: each new commit came from the one it replaced. */
export function oneToOneOrigins(branchCommits: ReadonlyMap<string, string>) {
  const origins = new Map<string, string[]>();
  for (const [from, to] of branchCommits) if (from !== to) origins.set(to, [...origins.get(to) ?? [], from]);
  return origins;
}

function replaceCheckpointSuffix(ref: string, shortCommit: string) {
  return ref.replace(/-[a-f0-9]{7,64}$/iu, `-${shortCommit}`);
}

const COMMIT_TOKEN = /(?<![0-9a-f])(?:[0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-f])/gu;

/** Full commit ids named anywhere in stored metadata text, found without decoding it. */
function commitTokens(text: string) {
  return new Set(text.match(COMMIT_TOKEN) ?? []);
}

/** Commit-mode pending work follows a HEAD move; everything else stays on the history it named. */
function followsHead(metadata: ProposalMetadata | null) {
  return Boolean(metadata && metadata.status === "proposed" && metadata.mode === "commit" && !metadata.messageOnly);
}

function isLiveStatus(status: ProposalMetadata["status"]) {
  return status === "proposed" || status === "committed";
}

/** What a rewrite reads from a checkpoint or proposal commit to decide whether it must touch it at all. */
interface ArcCommitDigest {
  tree: string;
  parents: readonly string[];
  /** Every full commit id the message names: a superset of the metadata commits remapping can change. */
  tokens: readonly string[];
  /** The sealed layer a stack tip checkpoint records. */
  stackLayer: (Pick<StackLayerMetadata, "threadId" | "title"> & { proposalIds: readonly string[] }) | null;
  /** A proposal commit's metadata facts the rewrite checks before reading the whole commit. */
  proposal: { status: ProposalMetadata["status"]; followsHead: boolean } | null;
}

const DIGEST_BUDGET_BYTES = 32 * 1_024 * 1_024;
const DIGEST_ENTRY_OVERHEAD_BYTES = 200;
const DIGEST_READ_CHUNK = 512;

/**
 * Every rewrite judges every arc commit a repository ever made, while their messages (checkpoint scope lists above all)
 * outgrow the shared object cache in long-lived repositories. Commits never change, so a digest of what the judgement
 * reads stays true for as long as the commit exists.
 */
const digests = ByteBoundedCache.processWide<ArcCommitDigest>("gitArcCommitDigests", DIGEST_BUDGET_BYTES);

function digestCommit(commit: GitCommitIdentity): ArcCommitDigest {
  const stackLayer = commit.message.includes("\"stackLayer\"")
    ? parseMarkedMetadata<CheckpointMetadata>(commit.message, CHECKPOINT_METADATA_MARKER)?.stackLayer ?? null
    : null;
  const proposal = parseMarkedMetadata<ProposalMetadata>(commit.message, PROPOSAL_METADATA_MARKER);
  return {
    tree: commit.tree,
    parents: [...commit.parents],
    tokens: [...commitTokens(commit.message)],
    stackLayer: stackLayer
      ? { proposalIds: [...stackLayer.proposalIds], threadId: stackLayer.threadId, title: stackLayer.title }
      : null,
    proposal: proposal ? { status: proposal.status, followsHead: followsHead(proposal) } : null,
  };
}

function digestBytes(digest: ArcCommitDigest) {
  const ids = digest.parents.length + digest.tokens.length + (digest.stackLayer?.proposalIds.length ?? 0) + 2;
  return DIGEST_ENTRY_OVERHEAD_BYTES + ids * 2 * 64 + 2 * (digest.stackLayer?.title.length ?? 0);
}

/** Digests of `commits`, reading only the ones no earlier rewrite digested; unreadable commits land in `errors`, uncached. */
async function readArcCommitDigests(repository: WorkbenchGitRepository, commits: readonly string[]) {
  const found = new Map<string, ArcCommitDigest>();
  const errors = new Map<string, string>();
  const missing: string[] = [];
  for (const commit of new Set(commits)) {
    const cached = digests.get(`${repository.root}\0${commit}`);
    if (cached) found.set(commit, cached);
    else missing.push(commit);
  }
  // Chunks bound how many whole messages are decoded at once.
  for (let start = 0; start < missing.length; start += DIGEST_READ_CHUNK) {
    const batch = await repository.readCommits(missing.slice(start, start + DIGEST_READ_CHUNK));
    for (const [commit, error] of batch.errors) errors.set(commit, error);
    for (const [commit, identity] of batch.commits) {
      const digest = digestCommit(identity);
      digests.set(`${repository.root}\0${commit}`, digest, digestBytes(digest));
      found.set(commit, digest);
    }
  }
  return { digests: found, errors };
}

export default class GitArcHistoryRewriter {
  constructor(private readonly repository: WorkbenchGitRepository) {}

  async resolveAlias(commit: string) {
    if (gitArcStateEnabled()) {
      const view = await GitObjectReadSession.run(async () => (await GitArcStateTransaction.forOperation(this.repository)).view);
      let current = commit;
      const seen = new Set<string>();
      for (let next = await view.alias(current); next && !seen.has(current); next = await view.alias(current)) {
        seen.add(current);
        current = next;
      }
      return current;
    }
    const resolved = await this.repository.readBlobAtRef(COMMIT_REWRITE_MAP_REF);
    if (!resolved) return commit;
    const aliases = JSON.parse(resolved.contents) as Record<string, string>;
    let current = commit;
    const seen = new Set<string>();
    while (aliases[current] && !seen.has(current)) {
      seen.add(current);
      current = aliases[current]!;
    }
    return current;
  }

  /** `commit` and every commit branch rewrites made it from, transitively, for finding who owns rewritten history. */
  async originClosure(commit: string) {
    if (!gitArcStateEnabled()) return [commit];
    const view = await GitObjectReadSession.run(async () => (await GitArcStateTransaction.forOperation(this.repository)).view);
    const found = new Set([commit]);
    for (const pending = [commit]; pending.length;) {
      for (const origin of await view.origins(pending.pop()!)) {
        if (found.has(origin)) continue;
        found.add(origin);
        pending.push(origin);
      }
    }
    return [...found];
  }

  /** Prepares inside the caller's read scope (or one of its own), where the registry and aliases stage one state. */
  async prepare(
    branchCommits: ReadonlyMap<string, string>,
    options: GitArcHistoryRewriteOptions = {},
  ): Promise<GitArcHistoryRewritePlan> {
    return await GitObjectReadSession.run(async () => await this.#prepare(branchCommits, options));
  }

  async #prepare(
    branchCommits: ReadonlyMap<string, string>,
    options: GitArcHistoryRewriteOptions,
  ): Promise<GitArcHistoryRewritePlan> {
    const commits = new Map(branchCommits);
    // Rewritten Workbench objects always map by identity too; branch commits only when the rewrite is one-to-one.
    const facts = options.remapCommitFacts === false ? new Map<string, string>() : commits;
    const rewrote = (from: string, to: string) => {
      commits.set(from, to);
      if (facts !== commits) facts.set(from, to);
    };
    const updates: GitRefUpdate[] = [];
    const deletes: Array<{ oldValue: string; ref: string }> = [];
    const warnings: string[] = [];
    const excludedRefs = new Set(options.excludeRefs ?? []);
    // Owners the storage conversion could not resolve keep their provider-keyed refs, which must still follow rewritten history.
    const refs = (await this.repository.listRefsWithValues(GIT_ARC_THREAD_REFS, LEGACY_GIT_ARC_AGENT_REFS))
      .filter(({ ref }) => !excludedRefs.has(ref));
    // Edit sessions and process document backups are parentless snapshot chains outside branch history, so rewrites never touch them.
    const missingRefs = refs.filter(({ objectType, ref }) => (
      objectType === "missing" && /\/(?:(?:arc-outcomes|checkpoint-proposals|checkpoints)\/|claim-loss$|arc-stash$|edit-session$|process-documents(?:-scratch)?$)/u.test(ref)
    ));
    for (const entry of missingRefs.slice(0, 20)) {
      warnings.push(`Skipped unreadable Workbench ref ${entry.ref}: missing object ${entry.value}`);
    }
    if (missingRefs.length > 20) {
      warnings.push(`Skipped ${missingRefs.length - 20} additional unreadable Workbench refs with missing objects.`);
    }

    const checkpointRefs = refs
      .filter(({ objectType, ref }) => objectType === "commit" && /\/checkpoints\//u.test(ref))
      .sort((left, right) => left.ref.localeCompare(right.ref));
    const claimLossRefs = refs
      .filter(({ objectType, ref }) => objectType === "commit" && /\/claim-loss$/u.test(ref))
      .sort((left, right) => left.ref.localeCompare(right.ref));
    const stashRefs = refs.filter(({ objectType, ref }) => objectType === "commit" && ref.endsWith("/arc-stash"));
    const proposalRefs = refs.filter(({ objectType, ref }) => objectType === "commit" && /\/checkpoint-proposals\//u.test(ref));
    const commitBatch = await this.repository.readCommits([
      ...claimLossRefs.map(({ value }) => value),
      ...stashRefs.map(({ value }) => value),
      ...branchCommits.keys(),
      ...branchCommits.values(),
      ...options.rebase ? [options.rebase.from, options.rebase.to] : [],
    ]);
    // Checkpoints and proposals are judged from digests; only the ones a rewrite touches are read whole.
    const arcDigests = await readArcCommitDigests(this.repository, [
      ...checkpointRefs.map(({ value }) => value),
      ...proposalRefs.map(({ value }) => value),
    ]);
    const wholeCommits = new Map<string, Promise<GitCommitIdentity>>();
    const wholeCommit = (commit: string) => {
      let read = wholeCommits.get(commit);
      if (!read) {
        read = this.repository.readCommits([commit]).then(batch => {
          const identity = batch.commits.get(commit);
          if (!identity) throw new Error(batch.errors.get(commit) ?? `Git object ${commit} is missing.`);
          return identity;
        });
        wholeCommits.set(commit, read);
      }
      return read;
    };
    // Newly prepared commits are not in the batch; their tree identities are known at creation.
    const preparedTrees = new Map<string, string>();
    const treeOf = (commit: string) => {
      const tree = preparedTrees.get(commit) ?? commitBatch.commits.get(commit)?.tree ?? arcDigests.digests.get(commit)?.tree;
      if (!tree) {
        throw new Error(commitBatch.errors.get(commit) ?? arcDigests.errors.get(commit) ?? "Rewrite parent tree is unavailable.");
      }
      return tree;
    };
    const merge: GitArcRewriteMerge = options.merge ?? (async (base, left, right) => await this.repository.mergeTree(base, left, right));
    const rebase = options.rebase ?? null;
    /** Where a parent now sits: rewritten history, or for pending work that follows the HEAD move, the new HEAD. */
    const parentOf = (oldParent: string | null, follows: boolean) => oldParent === null
      ? undefined
      : commits.get(oldParent) ?? (follows && rebase && oldParent === rebase.from ? rebase.to : undefined);
    type ArcRef = (typeof refs)[number];
    const proposalsByRef = new Map(proposalRefs.map(entry => [entry.ref, entry]));
    const layerOfProposal = new Map<string, Pick<StackLayerMetadata, "threadId" | "title">>();
    const readProposal = async (entry: ArcRef) => {
      const oldCommit = await wholeCommit(entry.value);
      return { oldCommit, metadata: parseMarkedMetadata<ProposalMetadata>(oldCommit.message, PROPOSAL_METADATA_MARKER) };
    };
    const proposalSubject = (entry: ArcRef, metadata: ProposalMetadata | null) => {
      const proposalId = metadata?.proposalId ?? entry.ref.slice(entry.ref.lastIndexOf("/") + 1);
      const title = metadata?.title ? ` "${metadata.title}"` : "";
      const layer = layerOfProposal.get(entry.ref);
      const owner = layer?.threadId ?? parseGitArcThreadRef(entry.ref)?.threadId ?? entry.ref;
      return layer
        ? `sealed proposal ${proposalId}${title} (layer "${layer.title}", thread ${owner})`
        : `proposal ${proposalId}${title} (thread ${owner})`;
    };
    const proposalTrees = new Map<string, Promise<string>>();
    const isLive = (metadata: ProposalMetadata) => isLiveStatus(metadata.status);
    const rewriteProposalTree = async (entry: ArcRef, oldCommit: GitCommitIdentity, metadata: ProposalMetadata | null) => {
      const oldParent = oldCommit.parents[0] ?? null;
      const newParent = parentOf(oldParent, followsHead(metadata));
      // A committed proposal mirrors its commit's tree, so that commit's rewrite already carries any resolved conflicts.
      const committed = metadata?.committedSha ?? null;
      const rewrittenCommit = committed === null ? undefined : facts.get(committed);
      if (committed !== null && rewrittenCommit && oldCommit.tree === treeOf(committed)) return treeOf(rewrittenCommit);
      // An amend's tree holds its target's content, so a rewritten target (which includes any rewritten parent) must flow in.
      const oldTarget = metadata?.amendTargetSha ?? null;
      const newTarget = oldTarget === null ? undefined : facts.get(oldTarget);
      const [base, left] = oldTarget !== null && newTarget
        ? [oldTarget, newTarget]
        : newParent && oldParent && treeOf(newParent) !== treeOf(oldParent) ? [oldParent, newParent] : [null, null];
      if (base === null || left === null) return oldCommit.tree;
      if (metadata && !isLive(metadata)) {
        // Dead proposals are history: making anyone resolve their conflicts helps nobody, so a conflict keeps their content.
        const merged = await this.repository.mergeWorktreeTrees(base, left, entry.value);
        return merged.conflictedPaths.length || merged.unsupportedConflictTypes.length ? oldCommit.tree : merged.tree;
      }
      return await merge(base, left, entry.value, proposalSubject(entry, metadata));
    };
    /** The tree a proposal moves to, computed once per proposal. */
    const proposalTree = (entry: ArcRef, oldCommit: GitCommitIdentity, metadata: ProposalMetadata | null) => {
      let tree = proposalTrees.get(entry.ref);
      if (!tree) {
        tree = rewriteProposalTree(entry, oldCommit, metadata);
        proposalTrees.set(entry.ref, tree);
      }
      return tree;
    };
    const pendingCheckpoints: Array<{
      entry: ArcRef;
      digest: ArcCommitDigest;
      /** Readable single-parent proposals a stack tip seals, in sealing order. */
      stackProposals: Array<{ entry: ArcRef; digest: ArcCommitDigest & { proposal: NonNullable<ArcCommitDigest["proposal"]> } }>;
    }> = [];
    for (const entry of checkpointRefs) {
      await GitObjectReadSession.yieldSlice();
      const digest = arcDigests.digests.get(entry.value);
      if (!digest) {
        warnings.push(`Skipped unreadable checkpoint ref ${entry.ref}: ${arcDigests.errors.get(entry.value) ?? "invalid commit object"}`);
        continue;
      }
      if (digest.parents.length > 1) continue;
      const stackLayer = digest.stackLayer;
      const stackProposals = (stackLayer?.proposalIds ?? []).flatMap(proposalId => {
        const proposal = proposalsByRef.get(`${proposalNamespace(stackLayer!.threadId)}/${proposalId}`);
        const proposalDigest = proposal && arcDigests.digests.get(proposal.value);
        const metadata = proposalDigest?.proposal;
        if (!proposal || !proposalDigest || !metadata || proposalDigest.parents.length > 1) return [];
        layerOfProposal.set(proposal.ref, stackLayer!);
        return [{ entry: proposal, digest: { ...proposalDigest, proposal: metadata } }];
      });
      pendingCheckpoints.push({ entry, digest, stackProposals });
    }
    // Remapping only changes commits already rewritten, so a message naming none of them needs no decode.
    const namesRewrittenCommit = (tokens: Iterable<string>) => {
      for (const token of tokens) if (commits.has(token)) return true;
      return false;
    };
    const rewriteCheckpoint = async ({ entry, digest, stackProposals }: (typeof pendingCheckpoints)[number]) => {
      const oldParent = digest.parents[0] ?? null;
      const newParent = parentOf(oldParent, stackProposals.some(({ digest: sealed }) => sealed.proposal.status === "proposed"));
      if (!newParent && !namesRewrittenCommit(digest.tokens)) return;
      const oldCommit = await wholeCommit(entry.value);
      const metadata = parseMarkedMetadata<CheckpointMetadata>(oldCommit.message, CHECKPOINT_METADATA_MARKER);
      const remappedMetadata = metadata ? remapCheckpointMetadata(metadata, commits, facts) : null;
      const metadataChanged = Boolean(
        metadata && remappedMetadata && checkpointMessage(metadata) !== checkpointMessage(remappedMetadata),
      );
      if (!newParent && !metadataChanged) return;
      const parent = newParent ?? oldParent;
      let tree = oldCommit.tree;
      if (newParent && oldParent) {
        const parentContentChanged = treeOf(newParent) !== treeOf(oldParent);
        if (!metadata) {
          if (parentContentChanged) tree = await merge(oldParent, newParent, entry.value, `checkpoint ${entry.ref}`);
        } else if (!metadata.scopePaths.length) {
          tree = treeOf(newParent);
        } else if (parentContentChanged && stackProposals.length) {
          // A tip is its parent plus its sealed proposals, so it must hold their rewrites, not stale copies of their paths.
          const sources = [{ paths: metadata.scopePaths, source: entry.value }];
          for (const proposal of stackProposals) {
            const { status } = proposal.digest.proposal;
            if (!isLiveStatus(status) || (options.freezeSettledProposals && status !== "proposed")) continue;
            const sealed = await readProposal(proposal.entry);
            if (!sealed.metadata) throw new Error(`Sealed proposal ${proposal.entry.ref} lost its metadata.`);
            sources.push({ paths: sealed.metadata.paths, source: await proposalTree(proposal.entry, sealed.oldCommit, sealed.metadata) });
          }
          tree = (await this.repository.writeTreeWithPathSources(newParent, sources)).tree;
        } else if (parentContentChanged || oldCommit.tree !== treeOf(oldParent)) {
          // Full checkpoints may capture incidental dirt outside their declared rewrite scope.
          tree = await this.repository.writeTreeWithPathsFromSource(newParent, entry.value, metadata.scopePaths);
        }
      }
      const next = await this.repository.createCommitFromTree(
        tree,
        parent,
        remappedMetadata ? checkpointMessage(remappedMetadata) : oldCommit.message,
        oldCommit,
      );
      rewrote(entry.value, next);
      preparedTrees.set(next, tree);
      const nextRef = replaceCheckpointSuffix(entry.ref, next.slice(0, 8));
      if (nextRef === entry.ref) updates.push({ newValue: next, oldValue: entry.value, ref: entry.ref });
      else {
        deletes.push({ oldValue: entry.value, ref: entry.ref });
        updates.push({ newValue: next, oldValue: null, ref: nextRef });
      }
    };
    // Dependency order in one pass (Kahn): a checkpoint waits for every pending checkpoint its parent, message or sealed
    // proposals' parents name, including every ref sharing that commit, so remapping always sees rewritten dependencies.
    const pendingByValue = new Map<string, number>();
    for (const { entry } of pendingCheckpoints) pendingByValue.set(entry.value, (pendingByValue.get(entry.value) ?? 0) + 1);
    const dependents = new Map<string, number[]>();
    const blockers = pendingCheckpoints.map(({ entry, digest, stackProposals }, index) => {
      const dependencies = new Set([digest.parents[0], ...digest.tokens, ...stackProposals.map(proposal => proposal.digest.parents[0])]
        .filter((dependency): dependency is string => Boolean(dependency && dependency !== entry.value && pendingByValue.has(dependency))));
      for (const dependency of dependencies) {
        const waiting = dependents.get(dependency);
        if (waiting) waiting.push(index);
        else dependents.set(dependency, [index]);
      }
      return dependencies.size;
    });
    const ready = blockers.flatMap((count, index) => count ? [] : [index]);
    for (let cursor = 0; cursor < ready.length; cursor += 1) {
      await GitObjectReadSession.yieldSlice();
      const pending = pendingCheckpoints[ready[cursor]!]!;
      await rewriteCheckpoint(pending);
      const remaining = pendingByValue.get(pending.entry.value)! - 1;
      pendingByValue.set(pending.entry.value, remaining);
      if (remaining) continue;
      for (const dependent of dependents.get(pending.entry.value) ?? []) {
        blockers[dependent]! -= 1;
        if (!blockers[dependent]) ready.push(dependent);
      }
    }
    if (ready.length < pendingCheckpoints.length) {
      const processed = new Set(ready);
      const cycle = pendingCheckpoints.filter((_, index) => !processed.has(index)).map(({ entry }) => entry.ref);
      throw new Error(`Checkpoint metadata contains a dependency cycle: ${cycle.join(", ")}`);
    }

    const invalidClaimLossRefs: string[] = [];
    for (const entry of claimLossRefs) {
      const oldCommit = commitBatch.commits.get(entry.value);
      if (!oldCommit) {
        invalidClaimLossRefs.push(entry.ref);
        continue;
      }
      let stored: ReturnType<typeof GitArcClaimLossSchema.safeParse>;
      try {
        stored = GitArcClaimLossSchema.safeParse(JSON.parse(oldCommit.message));
      } catch {
        invalidClaimLossRefs.push(entry.ref);
        continue;
      }
      if (!stored.success || oldCommit.parents.length > 1 || (oldCommit.parents[0] ?? null) !== stored.data.head) {
        invalidClaimLossRefs.push(entry.ref);
        continue;
      }
      const head = remapGitArcClaimLossHead(stored.data, commits);
      if (head === stored.data.head) continue;
      const next = await this.repository.createCommitFromTree(
        oldCommit.tree,
        head,
        JSON.stringify({ ...stored.data, head }),
        oldCommit,
      );
      rewrote(entry.value, next);
      preparedTrees.set(next, oldCommit.tree);
      updates.push({ newValue: next, oldValue: entry.value, ref: entry.ref });
    }
    for (const ref of invalidClaimLossRefs.slice(0, 20)) {
      warnings.push(`Skipped invalid claim-loss ref ${ref}.`);
    }
    if (invalidClaimLossRefs.length > 20) {
      warnings.push(`Skipped ${invalidClaimLossRefs.length - 20} additional invalid claim-loss refs.`);
    }

    for (const entry of proposalRefs) {
      await GitObjectReadSession.yieldSlice();
      const digest = arcDigests.digests.get(entry.value);
      if (!digest) {
        warnings.push(`Skipped unreadable proposal ref ${entry.ref}: ${arcDigests.errors.get(entry.value) ?? "invalid commit object"}`);
        continue;
      }
      if (digest.parents.length > 1) continue;
      const oldParent = digest.parents[0] ?? null;
      const follows = digest.proposal?.followsHead ?? false;
      const newParent = parentOf(oldParent, follows);
      if (!newParent && !namesRewrittenCommit(digest.tokens)) continue;
      if (options.freezeSettledProposals && digest.proposal && digest.proposal.status !== "proposed") continue;
      if (!newParent && !digest.proposal) continue;
      const { oldCommit, metadata } = await readProposal(entry);
      // Only the moved proposal's own bases follow the HEAD move; nothing else naming the old HEAD changes.
      const positions = follows && rebase ? new Map([...commits, [rebase.from, rebase.to]]) : commits;
      const remapped = metadata ? remapProposalMetadata(metadata, positions, facts) : null;
      const metadataChanged = remapped && proposalMessage(remapped) !== proposalMessage(metadata!);
      if (!newParent && !metadataChanged) continue;
      const parent = newParent ?? oldParent;
      const tree = await proposalTree(entry, oldCommit, metadata);
      const next = await this.repository.createCommitFromTree(tree, parent, remapped ? proposalMessage(remapped) : oldCommit.message, oldCommit);
      rewrote(entry.value, next);
      preparedTrees.set(next, tree);
      updates.push({ newValue: next, oldValue: entry.value, ref: entry.ref });
    }

    const outcomeRefs = refs.filter(({ objectType, ref }) => objectType === "blob" && /\/arc-outcomes\//u.test(ref));
    const outcomeBlobs = await this.repository.readBlobs(outcomeRefs.map(({ value }) => value));
    for (const entry of outcomeRefs) {
      await GitObjectReadSession.yieldSlice();
      const error = outcomeBlobs.errors.get(entry.value);
      if (error) throw new Error(error);
      const contents = outcomeBlobs.blobs.get(entry.value)?.contents;
      if (contents === undefined) throw new Error(`Git object ${entry.value} is missing.`);
      if (!namesRewrittenCommit(commitTokens(contents))) continue;
      const outcome = JSON.parse(contents) as ArcOutcome;
      const remapped = remapArcOutcome(outcome, commits, facts);
      if (areDeeplyEqual(remapped, outcome)) continue;
      const blob = await this.repository.writeBlob(`${JSON.stringify(remapped)}\n`);
      const nextRef = entry.ref.replace(/\/[^/]+$/u, `/${remapped.sourceCheckpoint}`);
      if (nextRef === entry.ref) updates.push({ newValue: blob, oldValue: entry.value, ref: entry.ref });
      else {
        deletes.push({ oldValue: entry.value, ref: entry.ref });
        updates.push({ newValue: blob, oldValue: null, ref: nextRef });
      }
    }

    for (const entry of stashRefs) {
      const oldCommit = commitBatch.commits.get(entry.value);
      if (!oldCommit) {
        warnings.push(`Skipped unreadable saved-work ref ${entry.ref}.`);
        continue;
      }
      let frozen: ReturnType<typeof GitArcClaimLossSchema.safeParse>;
      try { frozen = GitArcClaimLossSchema.safeParse(JSON.parse(oldCommit.message)); }
      catch { throw new Error("Saved work has invalid frozen snapshot metadata."); }
      if (!frozen.success || !frozen.data.frozen || oldCommit.parents.length > 1
        || (oldCommit.parents[0] ?? null) !== frozen.data.head) {
        throw new Error("Saved work has invalid frozen snapshot metadata.");
      }
    }

    const registryUpdate = excludedRefs.has(REGISTRY_REF)
      ? null
      : await new GitArcRegistry(this.repository).prepareCommitRemap(commits);
    if (registryUpdate) updates.push(registryUpdate);

    // Branch commits alias to where their own change lives, which a reorder can put before their position.
    const aliases = new Map([...commits].filter(([oldCommit]) => !branchCommits.has(oldCommit)));
    for (const [oldCommit, next] of options.aliases ?? branchCommits) aliases.set(oldCommit, next);
    if (gitArcStateEnabled()) {
      // Aliases chain (old -> rewritten -> rewritten again), so a rewrite stages only its own commits.
      const transaction = await GitArcStateTransaction.forOperation(this.repository);
      await transaction.setAliases(new Map([...aliases].filter(([oldCommit, next]) => oldCommit !== next)));
      if (options.origins) await transaction.addOrigins(options.origins);
      // The registry reported an earlier snapshot of this same transaction; only its latest publishes.
      const stateUpdate = await transaction.commit("arc state");
      const latest = updates.filter(({ ref }) => ref !== GIT_ARC_STATE_REF);
      if (stateUpdate) latest.push(stateUpdate);
      return { commits, deletes, updates: latest, warnings };
    }
    const priorMapObject = await this.repository.readBlobAtRef(COMMIT_REWRITE_MAP_REF);
    const priorMapBlob = priorMapObject?.blob ?? null;
    const priorMap = priorMapObject ? JSON.parse(priorMapObject.contents) as Record<string, string> : {};
    const nextMap = Object.fromEntries(Object.entries(priorMap).map(([oldCommit, current]) => [oldCommit, aliases.get(current) ?? current]));
    for (const [oldCommit, next] of aliases) if (oldCommit !== next) nextMap[oldCommit] = next;
    const mapBlob = await this.repository.writeBlob(`${JSON.stringify(nextMap)}\n`);
    updates.push({ newValue: mapBlob, oldValue: priorMapBlob, ref: COMMIT_REWRITE_MAP_REF });
    return { commits, deletes, updates, warnings };
  }
}
