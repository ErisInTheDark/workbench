/*
 * Exports:
 * - default GitArcDirtStashController: save, restore, discard, park and evict a thread's named dirt stashes, each a
 *   snapshot of selected claimed files over the selected-restore baseline they were reset to.
 * - GitArcDirtStashOperation: one named stash, unstash or discard request.
 */
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import type { GitArcDirtStashResult } from "workbench-shared/workbench/git/checkpoint-contracts";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import {
  GitArcDirtStashBundleSchema, threadStorageRef, type GitArcDirtStash, type GitArcDirtStashBundle,
} from "workbench-shared/workbench/git/git-arc-storage";
import GitArcClaimOwnershipController from "./GitArcClaimOwnershipController";
import GitArcProposalController from "./GitArcProposalController";
import GitArcRegistry, { getGitArcLiveClaimPaths, type GitArcPreparedOperation, type GitArcRegistryEntry } from "./GitArcRegistry";
import GitArcStackController from "./GitArcStackController";
import GitCheckpointStore from "./GitCheckpointStore";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
import WorkbenchGitRepository, { type GitRefUpdate } from "./WorkbenchGitRepository";
import { passthroughGitArcThreadIdentityResolver, type GitArcThreadIdentityResolver } from "./git-arc-thread-identity";

interface Identity { cwd: string; threadId: string }

export type GitArcDirtStashOperation =
  | { kind: "stash"; name: string; paths: string[] }
  | { kind: "unstash"; name: string }
  | { kind: "discard"; name: string };

type BundleEntry = GitArcDirtStashBundle["stashes"][number];
type RefDeletion = { oldValue: string; ref: string };

function sorted(paths: Iterable<string>) {
  return [...new Set(paths)].sort((left, right) => left.localeCompare(right));
}

function receipt(
  next: GitArcRegistryEntry,
  outcome: Pick<GitArcDirtStashResult, "conflictedPaths" | "name" | "operation" | "paths">,
): GitArcDirtStashResult {
  return {
    ...outcome, checkpointCommit: next.checkpointCommit, intentName: next.intentName || null,
    scopePaths: sorted(getGitArcLiveClaimPaths(next)),
  };
}

/**
 * The thread's `dirt-stash` node: one commit whose parents are every stash's snapshot, so each snapshot and its base
 * (the snapshot's own parent) stay reachable however history is rewritten.
 */
class DirtStashBundle {
  constructor(
    private readonly repository: WorkbenchGitRepository,
    private readonly threadId: string,
    readonly commit: string | null,
    readonly stashes: readonly BundleEntry[],
  ) {}

  static async read(repository: WorkbenchGitRepository, threadId: string) {
    const commit = await repository.readRef(threadStorageRef(threadId, "dirt-stash"));
    if (!commit) return new DirtStashBundle(repository, threadId, null, []);
    const stored = GitArcDirtStashBundleSchema.parse(JSON.parse((await repository.readCommit(commit)).message));
    return new DirtStashBundle(repository, threadId, commit, stored.stashes);
  }

  snapshot(name: string) {
    const entry = this.stashes.find(stash => stash.name === name);
    if (!entry) throw new Error(`The dirt stash ${name} has no saved snapshot.`);
    return entry.snapshot;
  }

  async prepare(stashes: readonly BundleEntry[]): Promise<{ deletes: RefDeletion[]; updates: GitRefUpdate[] }> {
    const ref = threadStorageRef(this.threadId, "dirt-stash");
    if (!stashes.length) return { deletes: this.commit ? [{ oldValue: this.commit, ref }] : [], updates: [] };
    const message = JSON.stringify({ stashes: [...stashes], version: 1 } satisfies GitArcDirtStashBundle);
    const commit = await this.repository.createCommitFromTree(
      await this.repository.resolveTree(null), stashes.map(({ snapshot }) => snapshot), message,
    );
    return { deletes: [], updates: [{ newValue: commit, oldValue: this.commit, ref }] };
  }
}

export default class GitArcDirtStashController {
  constructor(private readonly resolveThreadIdentity: GitArcThreadIdentityResolver = passthroughGitArcThreadIdentityResolver) {}

  async prepare(input: Identity, operation: GitArcDirtStashOperation): Promise<GitArcPreparedOperation<GitArcDirtStashResult>> {
    const repository = await WorkbenchGitRepository.open(input.cwd);
    const registry = new GitArcRegistry(repository, this.resolveThreadIdentity);
    const entry = await registry.find({ threadId: input.threadId });
    if (!entry) throw new GitArcRejectionError({ reason: "missingLifecycle" });
    const bundle = await DirtStashBundle.read(repository, input.threadId);
    if (operation.kind === "stash") return await this.prepareStash(repository, registry, entry, bundle, operation);
    const stash = entry.dirtStashes?.find(({ name }) => name === operation.name);
    if (!stash) throw new GitArcRejectionError({ reason: "dirtStashNotFound", name: operation.name });
    return operation.kind === "unstash"
      ? await this.prepareUnstash(repository, registry, entry, bundle, stash)
      : await this.prepareRemoval(repository, registry, entry, bundle, [stash], next => receipt(next, {
        conflictedPaths: [], name: stash.name, operation: "discard", paths: stash.paths,
      }));
  }

  /**
   * Settlement parks every guarding dirt stash, dropping its guards: null when none guards anything, "blocked" while
   * any other live claim remains, so a refused settlement leaves every stash guarded.
   */
  async prepareSettlement(input: Identity): Promise<GitArcPreparedOperation<{ parked: string[] }> | "blocked" | null> {
    const repository = await WorkbenchGitRepository.open(input.cwd);
    const registry = new GitArcRegistry(repository, this.resolveThreadIdentity);
    const entry = await registry.find({ threadId: input.threadId });
    const guarding = entry?.dirtStashes?.filter(({ parked }) => !parked) ?? [];
    if (!entry || !guarding.length) return null;
    const { activeClaims, baselineClaims } = await new GitArcClaimOwnershipController(repository, this.resolveThreadIdentity).project(entry);
    if (activeClaims.length || baselineClaims.length) return "blocked";
    const dirtOnly = new GitArcPathSet(guarding.flatMap(({ paths }) => paths));
    const next = {
      ...entry,
      claimedPaths: entry.claimedPaths.filter(claimed => !dirtOnly.has(claimed)),
      dirtStashes: (entry.dirtStashes ?? []).map(stash => ({ ...stash, parked: true })),
    };
    const mutation = await registry.prepareSet(next, entry.checkpointCommit);
    return await this.operation(repository, mutation.updates, [], { parked: guarding.map(({ name }) => name) });
  }

  /** Drops every dirt stash outright, files untouched; null when the thread holds none. */
  async prepareEviction(input: Identity): Promise<GitArcPreparedOperation<{ evicted: string[] }> | null> {
    const repository = await WorkbenchGitRepository.open(input.cwd);
    const registry = new GitArcRegistry(repository, this.resolveThreadIdentity);
    const entry = await registry.find({ threadId: input.threadId });
    if (!entry?.dirtStashes?.length) return null;
    const bundle = await DirtStashBundle.read(repository, input.threadId);
    const evicted = entry.dirtStashes.map(({ name }) => name);
    return await this.prepareRemoval(repository, registry, entry, bundle, entry.dirtStashes, () => ({ evicted }));
  }

  private async prepareStash(
    repository: WorkbenchGitRepository,
    registry: GitArcRegistry,
    entry: GitArcRegistryEntry,
    bundle: DirtStashBundle,
    operation: Extract<GitArcDirtStashOperation, { kind: "stash" }>,
  ) {
    const { name } = operation;
    if (entry.phase !== "active") throw new GitArcRejectionError({ reason: "missingActiveArc" });
    if (entry.dirtStashes?.some(stash => stash.name === name)) throw new GitArcRejectionError({ reason: "dirtStashNameTaken", name });
    const paths = repository.normalizePaths(operation.paths);
    const stack = new GitArcStackController(repository, this.resolveThreadIdentity);
    const owned = new GitArcPathSet([...getGitArcLiveClaimPaths(entry), ...await stack.pendingBaselinePaths(entry)]);
    const outside = paths.filter(value => !owned.covers(value));
    if (outside.length) throw new GitArcRejectionError({ reason: "pathsOutsideClaims", paths: outside });
    const sealed = await stack.sealedProposalIds(entry);
    const unsealed = (entry.proposalIds ?? []).filter(id => !sealed.has(id));
    // Unsealed proposals freeze their files' content; resetting those files would leave them describing work gone from disk.
    const covering = await new GitArcProposalController(undefined, this.resolveThreadIdentity)
      .proposalsCoveringPaths(repository, entry.threadId, unsealed, paths);
    if (covering.length) {
      throw new GitArcRejectionError({ reason: "pathsInPendingProposal", paths: sorted(covering.flatMap(({ paths: held }) => held)) },
        `These files are in unsealed pending proposals ${covering.map(({ proposalId }) => proposalId).join(", ")}. Stack or rescind them before stashing their files.`);
    }
    const store = new GitCheckpointStore(repository);
    const checkpoint = await store.readCheckpoint(entry.threadId, entry.checkpointCommit);
    const head = await repository.headOrNull();
    const baseline = await stack.selectedRestoreSource(entry, checkpoint, paths, head);
    const changed = sorted(await repository.listWorktreeChangedPaths(baseline, paths));
    const changedSet = new GitArcPathSet(changed);
    const unchanged = paths.filter(value => !changedSet.overlaps(value));
    if (unchanged.length || !changed.length) {
      throw new GitArcRejectionError({ reason: "dirtStashPathsUnchanged", paths: unchanged.length ? unchanged : paths });
    }
    const baseTree = await repository.resolveTree(baseline);
    const base = await repository.createCommitFromTree(baseTree, head, `workbench dirt stash base ${name}`);
    const current = await repository.writeScopedWorktreeTree(changed, baseTree);
    const snapshot = await repository.createCommitFromTree(current, base, `workbench dirt stash ${name}`);
    const stored = await bundle.prepare([...bundle.stashes, { name, snapshot }]);
    const next = { ...entry, dirtStashes: [...entry.dirtStashes ?? [], { name, parked: false, paths: changed }] };
    const mutation = await registry.prepareSet(next, entry.checkpointCommit);
    return await this.operation(repository, [...stored.updates, ...mutation.updates], stored.deletes,
      receipt(next, { conflictedPaths: [], name, operation: "stash", paths: changed }),
      { before: current, paths: changed, target: baseTree });
  }

  private async prepareUnstash(
    repository: WorkbenchGitRepository,
    registry: GitArcRegistry,
    entry: GitArcRegistryEntry,
    bundle: DirtStashBundle,
    stash: GitArcDirtStash,
  ) {
    if (entry.phase !== "active") throw new GitArcRejectionError({ reason: "missingActiveArc" });
    const ownership = await new GitArcClaimOwnershipController(repository, this.resolveThreadIdentity).project(entry);
    if (stash.parked) {
      // Parked stashes guard nothing, so their files must be claimed again before their changes come back.
      const claimed = new GitArcPathSet(ownership.activeClaims);
      const unclaimed = stash.paths.filter(value => !claimed.covers(value));
      if (unclaimed.length) throw new GitArcRejectionError({ reason: "pathsOutsideClaims", paths: unclaimed });
    }
    const snapshot = bundle.snapshot(stash.name);
    const base = (await repository.readCommit(snapshot)).parents[0] ?? null;
    const current = await repository.writeScopedWorktreeTree(stash.paths, base);
    const merged = await repository.mergeWorktreeTrees(base, current, snapshot);
    if (merged.unsupportedConflictTypes.length) {
      throw new Error(`The dirt stash has conflicts that cannot be represented as editable markers: ${merged.unsupportedConflictTypes.join(", ")}`);
    }
    // Restored files are edits again, so they return to active ownership like any changed claim.
    const active = sorted([...ownership.activeClaims, ...stash.paths]);
    const remaining = (entry.dirtStashes ?? []).filter(({ name }) => name !== stash.name);
    const next = { ...entry, activeClaimedPaths: active, claimedPaths: sorted([...entry.claimedPaths, ...stash.paths]), dirtStashes: remaining };
    const stored = await bundle.prepare(bundle.stashes.filter(({ name }) => name !== stash.name));
    const mutation = await registry.prepareSet(next, entry.checkpointCommit);
    return await this.operation(repository, [...stored.updates, ...mutation.updates], stored.deletes,
      receipt(next, { conflictedPaths: merged.conflictedPaths, name: stash.name, operation: "unstash", paths: stash.paths }),
      { before: current, paths: stash.paths, target: merged.tree });
  }

  /** Drops `removed` stashes without touching files; paths only they guarded leave the claim set. */
  private async prepareRemoval<Result>(
    repository: WorkbenchGitRepository,
    registry: GitArcRegistry,
    entry: GitArcRegistryEntry,
    bundle: DirtStashBundle,
    removed: readonly GitArcDirtStash[],
    result: (next: GitArcRegistryEntry) => Result,
  ) {
    const names = new Set(removed.map(({ name }) => name));
    const remaining = (entry.dirtStashes ?? []).filter(({ name }) => !names.has(name));
    const ownership = await new GitArcClaimOwnershipController(repository, this.resolveThreadIdentity).project(entry);
    const kept = new GitArcPathSet([...ownership.activeClaims, ...ownership.baselineClaims, ...remaining.flatMap(({ paths }) => paths)]);
    const dropped = new GitArcPathSet(removed.flatMap(({ paths }) => paths).filter(value => !kept.has(value)));
    const next = { ...entry, claimedPaths: entry.claimedPaths.filter(claimed => !dropped.has(claimed)), dirtStashes: remaining };
    const stored = await bundle.prepare(bundle.stashes.filter(({ name }) => !names.has(name)));
    const mutation = await registry.prepareSet(next, entry.checkpointCommit);
    return await this.operation(repository, [...stored.updates, ...mutation.updates], stored.deletes, result(next));
  }

  /** Files move first, then refs; either failing restores the files the operation found. */
  private async operation<Result>(
    repository: WorkbenchGitRepository,
    staged: GitRefUpdate[],
    deletes: RefDeletion[],
    result: Result,
    files?: { before: string; paths: string[]; target: string },
  ): Promise<GitArcPreparedOperation<Result>> {
    const updates = await GitArcStateTransaction.finalizePrepared(repository, staged);
    const restoreFiles = async () => { if (files) await repository.replaceWorktreePaths(files.before, files.paths); };
    return {
      result,
      apply: async () => {
        try {
          if (files) await repository.replaceWorktreePaths(files.target, files.paths);
          await repository.updateRefs(updates, deletes);
        } catch (error) {
          try { await restoreFiles(); } catch (compensation) {
            throw new AggregateError([error, compensation], "Dirt stash failed and worktree compensation also failed.", { cause: compensation });
          }
          throw error;
        }
        return result;
      },
      rollback: async () => {
        const failures: Error[] = [];
        try { await restoreFiles(); } catch (error) { failures.push(error instanceof Error ? error : new Error(String(error))); }
        try { await GitArcRegistry.rollbackRefs(repository, updates, deletes); } catch (error) { failures.push(error instanceof Error ? error : new Error(String(error))); }
        if (failures.length) throw new AggregateError(failures, "Dirt stash compensation failed.");
      },
    };
  }
}
