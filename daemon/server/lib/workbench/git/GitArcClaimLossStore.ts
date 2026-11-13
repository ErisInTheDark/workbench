/*
 * Exports:
 * - default GitArcClaimLossStore: own frozen claim-loss snapshots and guarded adopted-stash ref moves.
 */
import { GitArcClaimLossSchema, type GitArcClaimLoss } from "workbench-shared/workbench/git/git-arc-status";
import { threadStorageRef } from "workbench-shared/workbench/git/git-arc-storage";
import WorkbenchGitRepository, { type GitRefUpdate, type GitWorktreeSnapshot } from "./WorkbenchGitRepository";
import type { GitArcIdentity, GitArcRegistryEntry } from "./GitArcRegistry";

type Identity = GitArcIdentity;

/** Claim scopes are unique paths whose stored order differs between writers, so snapshots match by membership. */
function matchesPaths(snapshot: { paths: readonly string[] } | null | undefined, expected: readonly string[]) {
  if (!snapshot || snapshot.paths.length !== expected.length) return false;
  const members = new Set(expected);
  return snapshot.paths.every(value => members.has(value));
}

export default class GitArcClaimLossStore {
  constructor(private readonly repository: WorkbenchGitRepository) {}

  private ref(identity: Identity) {
    return threadStorageRef(identity.threadId, "claim-loss");
  }

  private adoptedRef(identity: Identity) {
    return threadStorageRef(identity.threadId, "arc-stash");
  }

  async prepare(
    identity: Identity,
    paths: string[],
    snapshot?: GitWorktreeSnapshot,
    options: { frozen?: boolean } = {},
  ): Promise<GitRefUpdate> {
    const boundary = snapshot ?? await this.repository.writeWorktreeSnapshot();
    const metadata: GitArcClaimLoss = GitArcClaimLossSchema.parse({
      version: 1,
      paths,
      head: boundary.head,
      frozen: options.frozen ?? false,
    });
    const commit = await this.repository.createCommitFromTree(boundary.tree, boundary.head, JSON.stringify(metadata));
    const ref = this.ref(identity);
    return { newValue: commit, oldValue: await this.repository.readRef(ref), ref };
  }

  async read(identity: Identity) {
    const ref = this.ref(identity);
    const commit = await this.repository.readRef(ref);
    return commit ? await this.readSnapshotRef(ref, commit) : null;
  }

  private async readSnapshotRef(ref: string, commit: string) {
    const batch = await this.repository.readCommits([commit]);
    const stored = batch.commits.get(commit);
    if (!stored) throw new Error("The claim-loss snapshot is unreadable.");
    const metadata = GitArcClaimLossSchema.parse(JSON.parse(stored.message));
    if ((stored.parents[0] ?? null) !== metadata.head || stored.parents.length > 1) throw new Error("Invalid claim-loss snapshot parent.");
    return { ...metadata, commit, ref, tree: stored.tree };
  }

  async readAdopted(identity: Identity) {
    const ref = this.adoptedRef(identity);
    const commit = await this.repository.readRef(ref);
    if (!commit) return null;
    const snapshot = await this.readSnapshotRef(ref, commit);
    if (!snapshot.frozen) throw new Error("The adopted stash snapshot is not frozen.");
    return snapshot;
  }

  private async prepareAdoptedAddress(snapshot: NonNullable<Awaited<ReturnType<GitArcClaimLossStore["read"]>>>, destination: Identity, deletions: Array<{ oldValue: string; ref: string }>) {
    const ref = this.adoptedRef(destination);
    if (await this.repository.readRef(ref)) throw new Error("The caller's saved-stash address is already occupied.");
    return {
      snapshot,
      updates: [{ ref, oldValue: null, newValue: snapshot.commit }] satisfies GitRefUpdate[],
      deletions,
    };
  }

  async prepareRehomeFrozen(source: Identity, destination: Identity, expectedPaths: readonly string[]) {
    const snapshot = await this.read(source);
    if (!snapshot?.frozen || !matchesPaths(snapshot, expectedPaths)) {
      throw new Error("The source frozen stash snapshot does not match its claim set.");
    }
    const { deletions } = await this.prepareDeleteFrozen(source, expectedPaths);
    return await this.prepareAdoptedAddress(snapshot, destination, deletions);
  }

  async prepareRehomeAdopted(source: Identity, destination: Identity, expectedPaths: readonly string[]) {
    const snapshot = await this.readAdopted(source);
    if (!snapshot || !matchesPaths(snapshot, expectedPaths)) {
      throw new Error("The source adopted stash snapshot does not match its claim set.");
    }
    return await this.prepareAdoptedAddress(snapshot, destination, [{ ref: snapshot.ref, oldValue: snapshot.commit }]);
  }

  async prepareDeleteAdopted(identity: Identity, expectedPaths: readonly string[]) {
    const snapshot = await this.readAdopted(identity);
    if (!snapshot || !matchesPaths(snapshot, expectedPaths)) {
      throw new Error("The adopted stash snapshot does not match its registered paths.");
    }
    return [{ ref: snapshot.ref, oldValue: snapshot.commit }];
  }

  async readOwnedStash(identity: Identity, entry: GitArcRegistryEntry | null) {
    if (!entry) return null;
    if (entry.savedStash) {
      const snapshot = await this.readAdopted(identity);
      const saved = entry.savedStash;
      if (!snapshot || !matchesPaths(snapshot, saved.paths)) {
        throw new Error("The adopted stash snapshot does not match its registered paths.");
      }
      return {
        ...snapshot, checkpointCommit: saved.checkpointCommit,
        intentName: saved.intentName, intentDescription: saved.intentDescription,
        proposalIds: saved.proposalIds, legacy: false,
      };
    }
    if (entry.phase !== "stashed" || !entry.claimedPaths.length) return null;
    const snapshot = await this.read(identity);
    if (!snapshot?.frozen || !matchesPaths(snapshot, entry.claimedPaths)) {
      throw new Error("The ordinary stash snapshot does not match its registered paths.");
    }
    const arc = entry.retainedArc ?? entry;
    return {
      ...snapshot, checkpointCommit: arc.checkpointCommit,
      intentName: arc.intentName, intentDescription: arc.intentDescription,
      proposalIds: arc.proposalIds ?? [], legacy: true,
    };
  }

  async prepareDeleteFrozen(identity: Identity, expectedPaths: readonly string[]) {
    const snapshot = await this.read(identity);
    if (!snapshot?.frozen || !matchesPaths(snapshot, expectedPaths)) {
      throw new Error("The frozen Git arc stash snapshot does not match its saved paths.");
    }
    return { deletions: [{ oldValue: snapshot.commit, ref: snapshot.ref }] };
  }
}
