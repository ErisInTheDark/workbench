/*
 * Exports:
 * - default WorkbenchGitHistoryRewriter: amend unpushed commits in a linear local stack without touching worktree files;
 *   classify amendability, deriving it without Git reads for commits an acceptance just created; read an unpushed linear
 *   range and publish any rewrite of it (branch, arc refs, aliases, origins) in one ref transaction; preview an amend's
 *   commits before the user approves exactly those.
 * - WorkbenchGitAmendOptions: one amend's target, selected files, message and identity rewrites.
 * - WorkbenchGitHistoryRewriteResult: target/tip replacements, selected commit replacements, committed paths and bounded warnings.
 * - WorkbenchGitIdentityOverride: canonical author/committer fields overlaid onto selected commits.
 * - WorkbenchGitCommitAmendability: whether one exact commit can use the history rewriter.
 * - WorkbenchGitPreparedHead: future history used only for read-only presentation.
 * - WorkbenchGitHistoryMutationContext: prepared history and arc changes before atomic publication.
 * - WorkbenchGitHistoryAdditionalMutation: extra ref mutations included in history publication.
 */
import GitArcHistoryRewriter, { oneToOneOrigins, type GitArcHistoryRewriteOptions } from "./GitArcHistoryRewriter";
import GitArcPublishState from "./GitArcPublishState";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import { replaceCoAuthorTrailers } from "./git-commit-trailers";
import WorkbenchGitRepository, { GIT_STATE_GENERATION_REF, type GitCommitIdentity, type GitRefUpdate } from "./WorkbenchGitRepository";
import type { GitArcHistoryRewritePlan } from "./GitArcHistoryRewriter";
import { GIT_ARC_STATE_REF } from "./arc-state/git-arc-state-paths";

export type WorkbenchGitIdentityOverride = Partial<Pick<
  GitCommitIdentity,
  "authorDate" | "authorEmail" | "authorName" | "committerDate" | "committerEmail" | "committerName"
>>;

export interface WorkbenchGitHistoryRewriteResult {
  amendedCommit: string;
  /** Selected commits in history order, oldest first. */
  amendedCommits: Array<{ commit: string; original: string }>;
  commit: string;
  committedPaths: string[];
  rewrittenCommitCount: number;
  warnings: string[];
}

export type WorkbenchGitCommitAmendability =
  | { resolvedTarget: string; status: "available" }
  | { reason: string; status: "unavailable" };

export interface WorkbenchGitPreparedHead {
  commit: string;
  ref: string | null;
}

export interface WorkbenchGitHistoryMutationContext {
  amendedCommit: string;
  arcPlan: GitArcHistoryRewritePlan;
  branchCommits: ReadonlyMap<string, string>;
  headRef: string;
  newHead: string;
  oldHead: string;
  targetTree: string;
}

export interface WorkbenchGitHistoryAdditionalMutation {
  deletes?: Array<{ oldValue: string; ref: string }>;
  replaceRefs: string[];
  updates: GitRefUpdate[];
}

export interface WorkbenchGitAmendOptions {
  coAuthors?: string[] | null;
  expectedHead?: string;
  identity?: WorkbenchGitIdentityOverride;
  identityTargets?: readonly string[];
  /** Replacement message for `target`; omitted keeps its original message exactly. */
  message?: string;
  /** Keep the target tree and publish refs without index normalization. */
  metadataOnly?: boolean;
  paths: string[];
  target: string;
  targetTree?: string;
}

const DETACHED_HEAD_REASON = "Detached HEAD is unsafe for an amend.";

export default class WorkbenchGitHistoryRewriter {
  constructor(private readonly repository: WorkbenchGitRepository) {}

  /**
   * Amendability of a commit just created on HEAD and published under `headRef`, without walking history: a new commit
   * sits on no remote ref, and only this acceptance's unsigned single-parent commits lie between it and HEAD.
   */
  static freshCommitAmendability(commit: string, headRef: string | null): WorkbenchGitCommitAmendability {
    return headRef ? { resolvedTarget: commit, status: "available" } : { reason: DETACHED_HEAD_REASON, status: "unavailable" };
  }

  /**
   * Resolves targets in input order, following aliases for rewritten ones; the range runs from the oldest target to HEAD
   * along first parents, refusing detached HEAD, merges and signed commits.
   */
  async readLinearRange(targets: readonly string[], preparedHead?: WorkbenchGitPreparedHead) {
    const headRef = preparedHead ? preparedHead.ref : await this.repository.symbolicHead();
    if (!headRef) throw new GitArcRejectionError({ reason: "detachedHead" }, DETACHED_HEAD_REASON);
    const head = preparedHead ? preparedHead.commit : await this.repository.currentHead();
    const arcRewriter = new GitArcHistoryRewriter(this.repository);
    const resolvedTargets: string[] = [];
    let range = [head];
    for (const target of targets) {
      let resolvedTarget = target === head ? head : await this.repository.resolveCommit(target);
      if (resolvedTarget !== head && !await this.repository.isAncestor(resolvedTarget, head)) {
        resolvedTarget = await this.repository.resolveCommit(await arcRewriter.resolveAlias(resolvedTarget));
        if (resolvedTarget !== head && !await this.repository.isAncestor(resolvedTarget, head)) {
          throw new Error(`The amend target ${target} is not on the current branch history.`);
        }
      }
      resolvedTargets.push(resolvedTarget);
      const targetRange = resolvedTarget === head ? [head] : await this.repository.firstParentRange(resolvedTarget, head);
      if (targetRange.length > range.length) range = targetRange;
    }
    const commitBatch = await this.repository.readCommits(range);
    const commits = range.map((commit) => {
      const metadata = commitBatch.commits.get(commit);
      if (!metadata) throw new Error(commitBatch.errors.get(commit) ?? `Unable to read commit metadata for ${commit}.`);
      return { commit, metadata };
    });
    if (commits.some(({ metadata }) => metadata.parents.length > 1)) {
      throw new Error("Rewrite ranges containing merge commits are not supported.");
    }
    if (commits.some(({ metadata }) => metadata.signed)) {
      throw new Error("Rewrite ranges containing signed commits are not supported.");
    }
    return { commits, head, headRef, resolvedTargets };
  }

  async classifyAmendability(target: string, options: {
    preparedHead?: WorkbenchGitPreparedHead;
    refresh?: boolean;
  } = {}): Promise<WorkbenchGitCommitAmendability> {
    try {
      const [resolvedTarget] = (await this.readLinearRange([target], options.preparedHead)).resolvedTargets as [string];
      const publishState = await new GitArcPublishState(this.repository).classifyCommit(resolvedTarget, {
        refresh: options.preparedHead ? false : options.refresh,
      });
      if (publishState.kind === "unpushed") return { resolvedTarget, status: "available" };
      if (publishState.kind === "pushed") {
        return { reason: `Commit is already present on remote refs: ${publishState.refs.join(", ")}`, status: "unavailable" };
      }
      return { reason: publishState.reason, status: "unavailable" };
    } catch (error) {
      return { reason: error instanceof Error ? error.message : String(error), status: "unavailable" };
    }
  }

  /**
   * Rewrites `target` (message, paths and overlays) plus `identityTargets` (overlays only), replaying
   * every later first-parent commit with its original metadata, then publishes all refs atomically.
   * `coAuthors` replaces Co-authored-by trailers on selected commits; `null` strips them.
   * Never invents dates: every commit keeps its original author/committer dates unless `identity` supplies them.
   */
  async amend(options: WorkbenchGitAmendOptions & {
    /** The new HEAD the user approved from `previewAmend`; the amend refuses to publish anything else. */
    approvedHead?: string;
    excludeArcRefs?: Iterable<string>;
    mutatePlan?: (context: WorkbenchGitHistoryMutationContext) => Promise<WorkbenchGitHistoryAdditionalMutation>;
  }): Promise<WorkbenchGitHistoryRewriteResult> {
    const { approvedHead, excludeArcRefs, metadataOnly = false, mutatePlan } = options;
    const built = await this.buildAmend(options);
    const { amendedCommit, branchCommits, committedPaths, generation, head, headRef, livePaths, newHead, targetTree } = built;
    if (approvedHead !== undefined && newHead !== approvedHead) {
      throw new Error("The amend changed after it was approved; amend again to ask about the new result.");
    }
    const { warnings } = await this.publish({
      branchCommits,
      expectedStateGeneration: generation,
      headRef,
      newHead,
      normalizePaths: metadataOnly ? null : livePaths,
      oldHead: head,
      prepare: { excludeRefs: excludeArcRefs, origins: oneToOneOrigins(branchCommits) },
      mutatePlan: mutatePlan ? async arcPlan => await mutatePlan({
        amendedCommit, arcPlan, branchCommits, headRef, newHead, oldHead: head, targetTree,
      }) : undefined,
    });
    return {
      amendedCommit,
      amendedCommits: built.amendedCommits,
      commit: newHead,
      committedPaths,
      rewrittenCommitCount: branchCommits.size,
      warnings,
    };
  }

  /**
   * The commits an amend replaces and the ones it builds, oldest first, without publishing. Rebuilt commits keep their
   * original dates, so the amend rebuilds exactly these commits while nothing changed.
   */
  async previewAmend(options: WorkbenchGitAmendOptions) {
    const { branchCommits, newHead } = await this.buildAmend(options);
    return { replaced: [...branchCommits.keys()], commits: [...branchCommits.values()], newHead };
  }

  private async buildAmend({
    coAuthors,
    expectedHead,
    identity,
    identityTargets = [],
    message,
    metadataOnly = false,
    paths,
    target,
    targetTree: suppliedTargetTree,
  }: WorkbenchGitAmendOptions) {
    const { commits, head, headRef, resolvedTargets } = await this.readLinearRange([target, ...identityTargets]);
    const resolvedTarget = resolvedTargets[0]!;
    if (expectedHead && head !== this.repository.normalizeCommit(expectedHead)) {
      throw new Error("Repository HEAD changed after this amend proposal was created.");
    }
    // Every later commit descends from the oldest, so an unpushed oldest commit proves the whole range unpushed.
    await new GitArcPublishState(this.repository).requireAmendableCommit(commits[0]!.commit);

    const targetIndex = commits.findIndex(({ commit }) => commit === resolvedTarget);
    const targetMetadata = commits[targetIndex]!.metadata;
    const livePaths = metadataOnly
      ? []
      : await this.repository.listWorktreeChangedPaths(head, paths);
    if (!metadataOnly && !livePaths.length) throw new Error("The selected files do not contain any current worktree changes to amend.");
    const targetTree = suppliedTargetTree
      ?? (metadataOnly ? targetMetadata.tree : await this.repository.writeScopedWorktreeTree(paths, resolvedTarget));
    const committedPaths = metadataOnly ? [] : await this.repository.listChangedPaths(resolvedTarget, targetTree, paths);
    if (!metadataOnly && !committedPaths.length) throw new Error("The selected files do not change the amend target.");

    const generation = await this.repository.readRef(GIT_STATE_GENERATION_REF);
    const branchCommits = new Map<string, string>();
    const selected = new Set(resolvedTargets);
    const treeChanged = targetTree !== targetMetadata.tree;
    let newParent: string | null = null;
    for (const [index, { commit, metadata }] of commits.entries()) {
      const tree = index === targetIndex
        ? targetTree
        : index > targetIndex && treeChanged
          ? await this.repository.mergeTree(metadata.parents[0]!, newParent!, commit)
          : metadata.tree;
      let commitMessage = index === targetIndex && message !== undefined ? `${message.trim()}\n` : metadata.message;
      if (selected.has(commit) && coAuthors !== undefined) commitMessage = replaceCoAuthorTrailers(commitMessage, coAuthors ?? []);
      const commitIdentity = selected.has(commit) ? { ...metadata, ...identity } : metadata;
      const rewritten = await this.repository.createCommitFromTree(
        tree,
        newParent ?? metadata.parents,
        commitMessage,
        commitIdentity,
      );
      branchCommits.set(commit, rewritten);
      newParent = rewritten;
    }
    if (!newParent) throw new Error("The amend range is empty.");
    const amendedCommit = branchCommits.get(resolvedTarget)!;
    const amendedCommits = commits
      .filter(({ commit }) => selected.has(commit))
      .map(({ commit }) => ({ commit: branchCommits.get(commit)!, original: commit }));
    return {
      amendedCommit, amendedCommits, branchCommits, committedPaths, generation, head, headRef, livePaths, newHead: newParent, targetTree,
    };
  }

  /**
   * Moves `headRef` from `oldHead` to `newHead` with every arc ref the rewrite remaps, in one ref transaction guarded by
   * the state generation read before the rewrite was built. `normalizePaths` resets those index entries to `newHead`
   * first (rolled back if publication fails); null leaves the index alone. Returns the updates applied for undo.
   */
  async publish({
    branchCommits, expectedStateGeneration, headRef, mutatePlan, newHead, normalizePaths, oldHead, prepare,
  }: {
    /** Where each old branch commit's history now sits, for rebasing arc refs. */
    branchCommits: ReadonlyMap<string, string>;
    expectedStateGeneration: string | null;
    headRef: string;
    mutatePlan?: (arcPlan: GitArcHistoryRewritePlan) => Promise<WorkbenchGitHistoryAdditionalMutation>;
    newHead: string;
    normalizePaths: string[] | null;
    oldHead: string;
    prepare: GitArcHistoryRewriteOptions;
  }) {
    const arcPlan = await new GitArcHistoryRewriter(this.repository).prepare(branchCommits, prepare);
    const additional = mutatePlan ? await mutatePlan(arcPlan) : null;
    const replacedRefs = new Set(additional?.replaceRefs ?? []);
    const plannedUpdates = [
      { newValue: newHead, oldValue: oldHead, ref: headRef },
      ...arcPlan.updates.filter(({ ref }) => !replacedRefs.has(ref)),
      ...(additional?.updates ?? []),
    ];
    const updatesByRef = new Map<string, (typeof plannedUpdates)[number]>();
    for (const update of plannedUpdates) {
      const existing = updatesByRef.get(update.ref);
      // State-tree updates are successive snapshots of one staged transaction; the publication keeps the latest.
      if (existing && update.ref !== GIT_ARC_STATE_REF && (existing.newValue !== update.newValue || existing.oldValue !== update.oldValue)) {
        throw new Error(`Commit rewrite prepared contradictory updates for ${update.ref}.`);
      }
      updatesByRef.set(update.ref, update);
    }
    const plannedDeletes = [
      ...arcPlan.deletes.filter(({ ref }) => !replacedRefs.has(ref)),
      ...(additional?.deletes ?? []),
    ];
    const updateRefs = new Set(updatesByRef.keys());
    const duplicateDelete = plannedDeletes.find(({ ref }) => updateRefs.has(ref));
    if (duplicateDelete) throw new Error(`Commit rewrite prepared both deletion and update for ${duplicateDelete.ref}.`);
    const updates = [...updatesByRef.values()];
    const applied = normalizePaths?.length
      ? await this.repository.publishRefsAfterIndexNormalization({
        deletes: plannedDeletes, expectedStateGeneration, indexCommit: newHead, paths: normalizePaths, updates,
      })
      : await this.repository.updateRefs(updates, plannedDeletes, { expectedStateGeneration });
    return { deletes: plannedDeletes, updates: applied, warnings: arcPlan.warnings };
  }
}
