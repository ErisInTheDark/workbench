/*
 * Exports:
 * - default GitArcStackController: own stack layer tips, chain reads, baseline tips and the sealed baseline they shape, unsealed pending proposals and the tree they represent, a subagent's inherited tips, rebases onto HEAD, arc drift, the selected-restore baseline, seal/reopen operations (sealing amendments as fresh commits, moving following children), checks that layer changes and branch rewrites spare other threads' held work, and which layer owners take back guards on disown.
 * - GitArcPreparedStackRevision: atomic ref and commit updates for one chain rebase.
 * - GitArcStackLayer: one readable stack tip with its sealed layer facts.
 * - GitArcStackStatusResolver: derived proposal status supplied by the proposal owner.
 * - GitArcStackedProposalState: waiting, replayable or broken stacked proposal classification.
 */
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import { logProcess } from "workbench-shared/process/process-log";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import type { GitArcStackResult } from "workbench-shared/workbench/git/checkpoint-contracts";
import type { GitArcStackedProposal } from "workbench-shared/workbench/git/git-arc-receipts";
import {
  CHECKPOINT_METADATA_MARKER,
  checkpointMessage,
  type CheckpointMetadata,
  type GitArcProposalStatus,
  normalizeThreadId,
  parseMarkedMetadata,
  type StackLayerMetadata,
} from "workbench-shared/workbench/git/git-arc-storage";
import GitArcHistoryRewriter from "./GitArcHistoryRewriter";
import GitArcClaimOwnershipController from "./GitArcClaimOwnershipController";
import GitArcRegistry, {
  getGitArcLifecycleProposalIds, getGitArcLiveClaimPaths, REGISTRY_REF, type GitArcPreparedOperation, type GitArcRegistryEntry,
} from "./GitArcRegistry";
import GitCheckpointStore from "./GitCheckpointStore";
import type { StoredProposal } from "./GitCheckpointStore";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
import type { GitArcGuardReturn } from "./git-arc-guard-returns";
import GitObjectReadSession from "./GitObjectReadSession";
import WorkbenchGitRepository, { type GitRefUpdate } from "./WorkbenchGitRepository";
import freshCommitProposal from "./fresh-commit-proposal";
import { passthroughGitArcThreadIdentityResolver, type GitArcThreadIdentityResolver } from "./git-arc-thread-identity";

export interface GitArcStackLayer {
  layer: StackLayerMetadata;
  parent: string | null;
  scopePaths: string[];
  tipCommit: string;
}

export type GitArcStackStatusResolver = (owner: { threadId: string }, proposalId: string) => Promise<GitArcProposalStatus>;

export type GitArcStackedProposalState =
  | { kind: "waiting"; layerTitle: string }
  | { kind: "replayable" }
  | { kind: "broken" };

interface StackIdentity {
  threadId: string;
}

export interface GitArcPreparedStackRevision {
  commits: Map<string, string>;
  deletes: Array<{ oldValue: string; ref: string }>;
  replacedRefs: string[];
  updates: GitRefUpdate[];
}

function chainScope(chain: readonly GitArcStackLayer[]) {
  return [...new Set(chain.flatMap(({ scopePaths }) => scopePaths))];
}

function sameThread(left: StackIdentity, right: StackIdentity) {
  return normalizeThreadId(left.threadId) === normalizeThreadId(right.threadId);
}

function ownsLayer(layer: StackLayerMetadata, identity: StackIdentity) {
  return sameThread(layer, identity);
}

export default class GitArcStackController {
  constructor(
    private readonly repository: WorkbenchGitRepository,
    private readonly resolveThreadIdentity: GitArcThreadIdentityResolver = passthroughGitArcThreadIdentityResolver,
  ) {}

  private registry() {
    return new GitArcRegistry(this.repository, this.resolveThreadIdentity);
  }

  private store() {
    return new GitCheckpointStore(this.repository);
  }

  /** Bottom-first stack tips reachable from `tip`. An unreadable tip ends the chain with a warning. */
  async readChain(tip: string | null | undefined): Promise<GitArcStackLayer[]> {
    if (!tip) return [];
    const immutable = /^[a-f0-9]{40,64}$/iu.test(tip);
    const key = immutable
      ? `stack-chain:${this.repository.root}:${tip}`
      : `${this.repository.refMemoPrefix()}stack-chain:${tip}`;
    return await GitObjectReadSession.memo(key, async () => {
      const layers: GitArcStackLayer[] = [];
      let cursor: string | null = tip;
      while (cursor) {
        const resolved = await this.repository.readCommitAt(cursor);
        if (!resolved) {
          GitObjectReadSession.forget(key);
          logProcess({ source: "GIT", subject: `arc stack tip ${cursor.slice(0, 12)}`, status: "unavailable", detail: "unreadable; it and lower layers are ignored" });
          break;
        }
        const metadata = parseMarkedMetadata<CheckpointMetadata>(resolved.identity.message, CHECKPOINT_METADATA_MARKER);
        if (metadata?.kind !== "stack" || !metadata.stackLayer) break;
        const parent = resolved.identity.parents[0] ?? null;
        layers.push({ layer: metadata.stackLayer, parent, scopePaths: metadata.scopePaths, tipCommit: resolved.commit });
        cursor = parent;
      }
      return layers.reverse();
    });
  }

  ownLayers(chain: readonly GitArcStackLayer[], identity: StackIdentity) {
    return chain.filter(({ layer }) => ownsLayer(layer, identity));
  }

  /** The entry's own sealed layers, bottom first. */
  async readOwnLayers(entry: GitArcRegistryEntry | null | undefined) {
    return entry?.stackTip ? this.ownLayers(await this.readChain(entry.stackTip), entry) : [];
  }

  /** Stored statuses are enough to decide whether a chain still shapes the baseline. */
  private async storedPendingIds(chain: readonly GitArcStackLayer[]) {
    const summaries = await this.store().readProposalSummaryGroups(chain.map(({ layer }) => ({
      proposalIds: layer.proposalIds,
      threadId: layer.threadId,
    })));
    return chain.map((layer, index) => ({
      layer,
      complete: summaries[index]?.length === layer.layer.proposalIds.length,
      pending: (summaries[index] ?? []).filter(({ status }) => status === "proposed").map(({ proposalId }) => proposalId),
    }));
  }

  async chainHasPending(chain: readonly GitArcStackLayer[], excludedProposalIds: ReadonlySet<string> = new Set()) {
    return (await this.storedPendingIds(chain)).some(({ pending }) => pending.some(id => !excludedProposalIds.has(id)));
  }

  /** The tip that new work builds on, or null when no pending layer shapes the baseline. */
  async pendingTip(entry: Pick<GitArcRegistryEntry, "stackTip"> | null | undefined) {
    if (!entry?.stackTip) return null;
    const chain = await this.readChain(entry.stackTip);
    return chain.length && await this.chainHasPending(chain) ? chain.at(-1)!.tipCommit : null;
  }

  /** The shorter stack for whole disown, or undefined when there is no proven orphaned suffix. */
  async tipAfterDisown(entry: GitArcRegistryEntry): Promise<string | null | undefined> {
    const chain = await this.completeRegisteredChain(entry.stackTip);
    if (!chain?.length) return undefined;

    const registry = this.registry();
    const pending = await this.storedPendingIds(chain);
    let retainedLength = chain.length;
    while (retainedLength) {
      const { complete, layer: { layer }, pending: ids } = pending[retainedLength - 1]!;
      if (!complete || !ids.length || ownsLayer(layer, entry)) break;
      const owner = await registry.find({ threadId: layer.threadId });
      if (!owner) break;
      const registered = await this.completeRegisteredChain(owner.stackTip);
      if (!registered) break;
      if (registered.some(current => current.layer.layerId === layer.layerId)) break;
      retainedLength -= 1;
    }
    if (retainedLength === chain.length) return undefined;
    return chain[retainedLength - 1]?.tipCommit ?? null;
  }

  /**
   * Guards a whole disown can hand back: `guards` on another thread's pending layer go to that layer's owner when it
   * still stacks the layer and holds a live arc. Guards with no such owner are absent and stay with the holder.
   */
  async guardReturns(entry: GitArcRegistryEntry, guards: readonly string[]): Promise<GitArcGuardReturn[]> {
    const chain = await this.readChain(entry.stackTip);
    const summaries = await this.store().readProposalSummaryGroups(chain.map(({ layer }) => ({
      proposalIds: layer.proposalIds,
      threadId: layer.threadId,
    })));
    const registry = this.registry();
    const returns = new Map<string, { owner: GitArcRegistryEntry; paths: Set<string> }>();
    const claimed = new Set<string>();
    for (const [index, { layer }] of chain.entries()) {
      if (ownsLayer(layer, entry)) continue;
      const live = new GitArcPathSet((summaries[index] ?? [])
        .filter(({ status }) => status === "proposed").flatMap(({ livePaths }) => livePaths));
      const paths = guards.filter(guard => !claimed.has(guard) && live.overlaps(guard));
      if (!paths.length) continue;
      const owner = returns.get(layer.threadId)?.owner ?? await registry.find({ threadId: layer.threadId });
      const arc = owner?.phase === "plan" ? owner.retainedArc : owner;
      if (!owner || arc?.phase !== "active") continue;
      if (!(await this.completeRegisteredChain(owner.stackTip))?.some(current => current.layer.layerId === layer.layerId)) continue;
      const target = returns.get(layer.threadId) ?? { owner, paths: new Set<string>() };
      for (const guard of paths) {
        target.paths.add(guard);
        claimed.add(guard);
      }
      returns.set(layer.threadId, target);
    }
    return [...returns.values()].map(({ owner, paths }) => ({ owner, paths: [...paths].sort() }));
  }

  private async completeRegisteredChain(tip: string | null | undefined) {
    const chain = await this.readChain(tip);
    if (!tip) return chain;
    if (chain.at(-1)?.tipCommit !== tip) return null;
    const base = chain[0]?.parent;
    if (base) {
      const boundary = await this.repository.readCommitAt(base);
      if (!boundary || parseMarkedMetadata<CheckpointMetadata>(boundary.identity.message, CHECKPOINT_METADATA_MARKER)?.kind === "stack") {
        return null;
      }
    }
    return chain;
  }

  /**
   * Whether a thread may sit on the stack ending at `chain`. Its own layers and pending proposals name their stack base,
   * so those stay put; a layer it would newly sit on must not change a file it holds. Saved work unstashes onto any stack.
   */
  private async canFollow(entry: GitArcRegistryEntry, chain: readonly GitArcStackLayer[]) {
    // A fully landed stack is just history, so it never pins a thread beneath its parent's next one.
    const current = await this.pendingTip(entry) ? await this.readChain(entry.stackTip) : [];
    if (this.ownLayers(current, entry).length) return false;
    const inherited = new Set(current.map(({ tipCommit }) => tipCommit));
    if (current.some(({ tipCommit }) => !chain.some(layer => layer.tipCommit === tipCommit))) return false;
    const held = new GitArcPathSet(getGitArcLiveClaimPaths(entry));
    if (chain.some(({ scopePaths, tipCommit }) => !inherited.has(tipCommit) && scopePaths.some(scope => held.overlaps(scope)))) return false;
    const owned = getGitArcLifecycleProposalIds(entry);
    if (!owned.length) return true;
    const [summaries] = await this.store().readProposalSummaryGroups([{ proposalIds: owned, threadId: entry.threadId }]);
    return !(summaries ?? []).some(({ status }) => status === "proposed");
  }

  /** The pending tip a subagent builds on when it first plans, or null when it should keep its baseline. */
  async parentStackTip(entry: GitArcRegistryEntry | null, parentThreadId: string | null | undefined) {
    const parent = await this.findThread(parentThreadId);
    const tip = await this.pendingTip(parent);
    if (!tip) return null;
    return !entry || await this.canFollow(entry, await this.readChain(tip)) ? tip : null;
  }

  /** A thread with no stack of its own reads as if on its parent's pending stack, which is where it will build. */
  async viewTip(entry: GitArcRegistryEntry | undefined, parentThreadId: string | null | undefined) {
    return await this.pendingTip(entry) ? null : await this.pendingTip(await this.findThread(parentThreadId));
  }

  private async findThread(threadId: string | null | undefined) {
    if (!threadId) return null;
    const normalized = normalizeThreadId(threadId);
    return (await this.registry().list()).find(entry => normalizeThreadId(entry.threadId) === normalized) ?? null;
  }

  /** The own layer sealing a proposal, if any. */
  async sealingLayer(entry: GitArcRegistryEntry | null | undefined, proposalId: string) {
    return (await this.readOwnLayers(entry)).find(({ layer }) => layer.proposalIds.includes(proposalId))?.layer ?? null;
  }

  async sealedProposalIds(entry: GitArcRegistryEntry | null | undefined) {
    return new Set((await this.readOwnLayers(entry)).flatMap(({ layer }) => layer.proposalIds));
  }

  /**
   * Paths of still-pending sealed proposals this owner guards: all of its own layers' paths, plus inherited layers'
   * paths it holds through transfer, since dropping those would leave unlanded content unguarded.
   */
  async pendingBaselinePaths(entry: GitArcRegistryEntry, excludedProposalIds: ReadonlySet<string> = new Set()) {
    const layers = await this.readChain(entry.stackTip);
    const summaries = await this.store().readProposalSummaryGroups(layers.map(({ layer }) => ({
      proposalIds: layer.proposalIds,
      threadId: layer.threadId,
    })));
    const held = new GitArcPathSet(getGitArcLiveClaimPaths(entry));
    const paths: string[] = [];
    layers.forEach(({ layer }, index) => {
      const own = ownsLayer(layer, entry);
      for (const proposal of summaries[index] ?? []) {
        if (!excludedProposalIds.has(proposal.proposalId) && proposal.status === "proposed") {
          paths.push(...own ? proposal.livePaths : proposal.livePaths.filter(path => held.covers(path)));
        }
      }
    });
    return [...new Set(paths)].sort((left, right) => left.localeCompare(right));
  }

  /**
   * Rebuild a pending chain onto fast-forwarded HEAD so new work never builds on history HEAD has moved past. Null when
   * nothing moved, HEAD left the chain's history, or HEAD changed a sealed path to content no layer holds.
   */
  async prepareRebase(entry: Pick<GitArcRegistryEntry, "stackTip"> | null | undefined, head: string | null) {
    if (!head || !entry?.stackTip) return null;
    const chain = await this.readChain(entry.stackTip);
    if (!chain.length || !await this.chainHasPending(chain)) return null;
    const root = chain[0]!.parent;
    if (!root || root === head || !await this.repository.isAncestor(root, head)) return null;
    // Landed layers put their own sealed content on HEAD; anything else on a sealed path is a real conflict.
    let unexplained = await this.repository.listChangedPaths(root, head, chainScope(chain));
    for (const { tipCommit } of chain) {
      if (!unexplained.length) break;
      const differing = new Set(await this.repository.listChangedPaths(tipCommit, head, unexplained));
      unexplained = unexplained.filter(candidate => differing.has(candidate));
    }
    if (unexplained.length) return null;
    return await this.rebuildLayers(chain, head, async (current, base, stored) => ({
      metadata: stored,
      tree: await this.repository.writeTreeWithPathsFromSource(base, current.tipCommit, current.scopePaths),
    }));
  }

  /** Apply `prepareRebase`, remapping every dependent Workbench ref and registry stack tip. Returns whether tips moved. */
  async rebaseOntoHead(entry: Pick<GitArcRegistryEntry, "stackTip"> | null | undefined, head: string | null) {
    const revision = await this.prepareRebase(entry, head);
    if (!revision) return false;
    const rewrite = await new GitArcHistoryRewriter(this.repository).prepare(revision.commits, {
      excludeRefs: [REGISTRY_REF, ...revision.replacedRefs],
    });
    if (rewrite.warnings.length) logProcess({ source: "GIT", subject: "arc stack rebase", status: "skipped", detail: rewrite.warnings.slice(0, 5).join("; ") });
    const registryUpdate = await this.registry().prepareCommitRemap(rewrite.commits);
    await this.repository.updateRefs(
      [...revision.updates, ...rewrite.updates, ...registryUpdate ? [registryUpdate] : []],
      [...revision.deletes, ...rewrite.deletes],
    );
    return true;
  }

  /** Recreate `layers` bottom-up on `parent`, each from `rebuild`, replacing their tip refs. */
  private async rebuildLayers(
    layers: readonly GitArcStackLayer[],
    parent: string | null,
    rebuild: (layer: GitArcStackLayer, base: string | null, stored: CheckpointMetadata) => Promise<{ metadata: CheckpointMetadata; tree: string }>,
  ): Promise<GitArcPreparedStackRevision> {
    const store = this.store();
    const commits = new Map<string, string>();
    const updates: GitRefUpdate[] = [];
    const deletes: Array<{ oldValue: string; ref: string }> = [];
    const replacedRefs: string[] = [];
    for (const current of layers) {
      const stored = await store.readCheckpoint(current.layer.threadId, current.tipCommit);
      if (!stored.metadata || stored.metadata.kind !== "stack" || !stored.metadata.stackLayer) {
        throw new Error("The sealed proposal layer is unavailable.");
      }
      const { metadata, tree } = await rebuild(current, parent, stored.metadata);
      const next = await this.repository.createCommitFromTree(
        tree,
        parent,
        checkpointMessage(metadata),
        await this.repository.readCommit(current.tipCommit),
      );
      const nextRef = stored.checkpointRef.replace(/-[a-f0-9]{7,64}$/iu, `-${next.slice(0, 8)}`);
      updates.push({ newValue: next, oldValue: null, ref: nextRef });
      deletes.push({ oldValue: current.tipCommit, ref: stored.checkpointRef });
      replacedRefs.push(stored.checkpointRef, nextRef);
      commits.set(current.tipCommit, next);
      parent = next;
    }
    return { commits, deletes, replacedRefs, updates };
  }

  /**
   * Still-proposed proposals among the entry's lifecycle (or `ids`) that no layer of its stack seals: the work it has up
   * for review beyond its baseline, in lifecycle order.
   */
  async unsealedProposals(entry: GitArcRegistryEntry, ids: readonly string[] = getGitArcLifecycleProposalIds(entry)): Promise<StoredProposal[]> {
    const sealed = new Set((await this.readChain(entry.stackTip)).flatMap(({ layer }) => layer.proposalIds));
    const store = this.store();
    const pending = await store.pendingProposalIds(entry.threadId, [...new Set(ids)].filter(id => !sealed.has(id)));
    return await Promise.all(pending.map(async id => await store.readProposal(entry.threadId, id)));
  }

  /** `base` with each proposal's live paths as it left them; rewords change no live path. */
  async representedTree(base: string | null, proposals: readonly StoredProposal[]) {
    let tree = await this.repository.resolveTree(base);
    for (const { metadata, tree: source } of proposals) {
      tree = await this.repository.writeTreeWithPathsFromSource(tree, source, metadata.livePaths);
    }
    return tree;
  }

  /** `base` with every sealed path in the chain below `tip` taken from that tip; with HEAD as `base`, the tip as if rebased. */
  async sealedTree(base: string | null, tip: string) {
    return await this.repository.writeTreeWithPathsFromSource(base, tip, chainScope(await this.readChain(tip)));
  }

  /**
   * Sealed paths where HEAD differs from a stack tip, other than those still owned by pending chain proposals. A tip's
   * unsealed paths are just HEAD content from sealing time, and claims keep other threads off claimed paths, so they never drift.
   */
  private async tipDrift(tip: string, paths: string[], head: string | null) {
    const chain = await this.readChain(tip);
    const scope = new GitArcPathSet(chainScope(chain));
    const sealed = paths.filter(candidate => scope.overlaps(candidate));
    const changed = sealed.length ? await this.repository.listChangedPaths(tip, head, sealed) : [];
    if (!changed.length) return [];
    const store = this.store();
    const pending = await this.storedPendingIds(chain);
    const pendingPaths = new GitArcPathSet((await Promise.all(pending.flatMap(({ layer, pending: ids }) => ids.map(async id => (
      (await store.readProposal(layer.layer.threadId, id)).metadata.paths
    ))))).flat());
    return changed.filter(candidate => !pendingPaths.overlaps(candidate));
  }

  /**
   * The stack tip shaping an arc's baseline. Pending tips always do. A landed tip does only until the arc re-baselines
   * past its landing: the tip matches HEAD while the arc checkpoint still sits on older history, but once the checkpoint
   * parent holds every landing commit, later commits on the tip's paths are real history the tip knows nothing about.
   */
  async baselineTip(entry: Pick<GitArcRegistryEntry, "stackTip"> | null | undefined, checkpoint: { parent: string | null }) {
    if (!entry?.stackTip) return null;
    const chain = await this.readChain(entry.stackTip);
    if (!chain.length) return null;
    const summaries = (await this.store().readProposalSummaryGroups(chain.map(({ layer }) => ({
      proposalIds: layer.proposalIds, threadId: layer.threadId,
    })))).flat();
    if (summaries.some(({ status }) => status === "proposed")) return { commit: entry.stackTip, pending: true };
    const landings = summaries.flatMap(({ committedSha }) => committedSha ? [committedSha] : []);
    if (!landings.length) return null;
    return checkpoint.parent && await this.repository.allAncestors(landings, checkpoint.parent)
      ? null
      : { commit: entry.stackTip, pending: false };
  }

  /**
   * HEAD with the sealed layers `entry` builds on, or null when none shape its baseline. Pending tips always do; a landed
   * tip needs a live arc's checkpoint to say whether it has been passed.
   */
  async sealedBaseline(entry: GitArcRegistryEntry | undefined, head: string | null) {
    if (!entry?.stackTip) return null;
    const arc = entry.phase === "plan" ? entry.retainedArc : entry;
    const live = arc && arc.phase !== "resolved" ? arc : null;
    const parent = live
      ? (await this.store().readCheckpoint(entry.threadId, live.checkpointCommit)).parent
      : null;
    const tip = await this.baselineTip(entry, { parent });
    return tip && (live || tip.pending) ? await this.sealedTree(head, tip.commit) : null;
  }

  /** Claimed-path drift for an arc, measured from its baseline tip when one still applies; returns that tip too. */
  async arcDrift(
    entry: Pick<GitArcRegistryEntry, "stackTip"> | null | undefined,
    checkpoint: { checkpointCommit: string; parent: string | null },
    paths: string[],
    head: string | null,
  ) {
    const tip = await this.baselineTip(entry, checkpoint);
    if (tip) return { incompatible: false, changedPaths: await this.tipDrift(tip.commit, paths, head), tip };
    const movement = await this.repository.classifyHeadMovement(checkpoint.parent, paths, checkpoint.checkpointCommit, head);
    return { incompatible: movement.kind === "incompatible", changedPaths: movement.changedPaths, tip: null };
  }

  /**
   * Where selected claimed paths restore to: the arc checkpoint, with a baseline tip's sealed paths when one applies.
   * Rejects paths whose baseline HEAD has since moved.
   */
  async selectedRestoreSource(
    entry: Pick<GitArcRegistryEntry, "stackTip"> | null | undefined,
    checkpoint: { checkpointCommit: string; parent: string | null },
    paths: string[],
    head: string | null,
  ) {
    const tip = await this.baselineTip(entry, checkpoint);
    if (tip) {
      await this.validateBaseline(tip.commit, paths, head);
      return await this.sealedTree(checkpoint.checkpointCommit, tip.commit);
    }
    const movement = await this.repository.classifyHeadMovement(checkpoint.parent, paths, checkpoint.checkpointCommit, head);
    if (movement.kind === "incompatible") {
      throw new Error("Repository HEAD moved incompatibly after this checkpoint. Ask the user before restoring selected paths.");
    }
    if (movement.changedPaths.length) {
      throw new Error(`Selected restore paths no longer match the arc baseline: ${movement.changedPaths.join(", ")}`);
    }
    return checkpoint.checkpointCommit;
  }

  /** HEAD may differ from a stack tip only on paths still owned by pending chain proposals. */
  async validateBaseline(tip: string, paths: string[], head: string | null) {
    const unexplained = await this.tipDrift(tip, paths, head);
    if (unexplained.length) {
      throw new GitArcRejectionError(
        { reason: "baselineChanged", paths: unexplained },
        `Selected paths changed outside the pending stack layers: ${unexplained.join(", ")}`,
      );
    }
  }

  /** Lower layers must land first; afterwards the proposal replays only when its paths still match the tip. */
  async classifyStackedProposal(
    stackBase: string,
    livePaths: string[],
    head: string | null,
    resolveStatus: GitArcStackStatusResolver,
  ): Promise<GitArcStackedProposalState> {
    for (const { layer, pending } of await this.storedPendingIds(await this.readChain(stackBase))) {
      for (const proposalId of pending) {
        if (await resolveStatus(layer.layer, proposalId) === "proposed") return { kind: "waiting", layerTitle: layer.layer.title };
      }
    }
    return (await this.repository.listChangedPaths(stackBase, head, livePaths)).length
      ? { kind: "broken" }
      : { kind: "replayable" };
  }

  /** Own layers in chain order for lifecycle presentation. */
  async projectLayers(entry: GitArcRegistryEntry) {
    return (await this.readOwnLayers(entry)).map(({ layer }) => ({
      layerId: layer.layerId,
      proposalIds: [...layer.proposalIds],
      sealedAt: layer.sealedAt,
      title: layer.title,
    }));
  }

  /**
   * Seal every unsealed pending proposal into one tip checkpoint above the current baseline.
   * Returns null when this repository has nothing to seal so workspace callers can skip it.
   */
  async prepareStack(
    identity: StackIdentity,
    input: { layerId: string; sealedAt: string; stackChildThreadIds?: readonly string[]; title: string },
    resolveStatus: GitArcStackStatusResolver,
  ): Promise<GitArcPreparedOperation<GitArcStackResult> | null> {
    const registry = this.registry();
    const store = this.store();
    const entry = await registry.find(identity);
    if (!entry) return null;
    const chain = await this.readChain(entry.stackTip);
    const stored: StoredProposal[] = [];
    for (const proposal of await this.unsealedProposals(entry)) {
      // Rewords carry no content to seal, so they stay pending beside the layer.
      if (proposal.metadata.messageOnly) continue;
      if (await resolveStatus(identity, proposal.metadata.proposalId) === "proposed") stored.push(proposal);
    }
    if (!stored.length) return null;
    // A stashed arc's proposals hold content that is only in the stash, with no claims left to guard it once sealed.
    if (entry.phase === "stashed") throw new GitArcRejectionError({ reason: "savedWorkBlocksStack" });
    // Sealed work never rewrites history, so amendments seal as the fresh commits they offered.
    const freshUpdates: GitRefUpdate[] = [];
    const pending: StoredProposal[] = [];
    for (const proposal of stored) {
      if (proposal.metadata.mode !== "amend") {
        pending.push(proposal);
        continue;
      }
      const fresh = await freshCommitProposal(this.repository, proposal);
      const state = await store.createProposalCommit(fresh.tree, fresh.metadata, { previous: proposal });
      freshUpdates.push({ newValue: state.commit, oldValue: proposal.proposalCommit, ref: proposal.proposalRef });
      pending.push({ ...proposal, metadata: state.metadata, proposalCommit: state.commit, tree: fresh.tree });
    }
    const parentTip = chain.length && await this.chainHasPending(chain) ? chain.at(-1)!.tipCommit : null;
    const parent = parentTip ?? await this.repository.headOrNull();
    await this.requireSealableOnto(parent, pending);
    let tree = await this.repository.resolveTree(parent);
    for (const proposal of pending) {
      tree = await this.repository.writeTreeWithPathsFromSource(tree, proposal.proposalCommit, proposal.metadata.paths);
    }
    // Summaries live on the tip so stack cards never rehydrate each sealed proposal; proposals record them for this tree.
    const proposals = await Promise.all(pending.map(async ({ metadata, tree }): Promise<GitArcStackedProposal> => ({
      changes: metadata.changes ?? await this.repository.buildChangeTotals(metadata.baseCommit, tree, metadata.paths),
      description: metadata.description,
      proposalId: metadata.proposalId,
      title: metadata.title,
    })));
    const stackLayer: StackLayerMetadata = {
      layerId: input.layerId,
      proposalIds: proposals.map(({ proposalId }) => proposalId),
      proposals,
      sealedAt: input.sealedAt,
      threadId: entry.threadId,
      title: input.title.trim(),
    };
    const scopePaths = [...new Set(pending.flatMap(({ metadata }) => metadata.paths))].sort();
    const prepared = await store.prepareCheckpoint(identity.threadId, tree, parent, {
      amendedFrom: null,
      kind: "stack",
      scopePaths,
      stackLayer,
      version: 3,
    });
    const ownership = new GitArcClaimOwnershipController(this.repository, this.resolveThreadIdentity);
    const active = (await ownership.project(entry)).activeClaims;
    const sealedPaths = new GitArcPathSet(pending.flatMap(({ metadata }) => metadata.paths));
    const nextEntry = ownership.withActiveClaims(
      { ...entry, stackTip: prepared.checkpointCommit },
      active.filter(path => !sealedPaths.covers(path)),
    );
    const nextChain: GitArcStackLayer[] = [...parentTip ? chain : [], { layer: stackLayer, parent, scopePaths, tipCommit: prepared.checkpointCommit }];
    const children = new Set((input.stackChildThreadIds ?? []).map(normalizeThreadId));
    const followers: StackIdentity[] = [];
    for (const candidate of children.size ? await registry.list() : []) {
      if (children.has(normalizeThreadId(candidate.threadId)) && await this.canFollow(candidate, nextChain)) followers.push(candidate);
    }
    const mutation = await registry.prepareSet(nextEntry, entry.checkpointCommit, {
      followStackTip: { identities: followers.map(({ threadId }) => ({ threadId })), tip: prepared.checkpointCommit },
    });
    const updates = [...freshUpdates, prepared.update, ...mutation.updates];
    return this.operation(updates, {
      ...this.resultBase(entry),
      layerId: stackLayer.layerId,
      layerProposals: proposals,
      layerTitle: stackLayer.title,
      proposalIds: stackLayer.proposalIds,
      stackTip: prepared.checkpointCommit,
    });
  }

  /**
   * A seal copies each proposal's files whole onto `parent`, which is its change only when its files there still read as
   * they did where it was proposed. A proposal made on content that has moved since would silently revert that move.
   */
  private async requireSealableOnto(parent: string | null, pending: readonly StoredProposal[]) {
    const stale: string[] = [];
    const paths: string[] = [];
    for (const { metadata } of pending) {
      const changed = await this.repository.listChangedPaths(metadata.stackBase ?? metadata.baseCommit, parent, metadata.paths);
      if (!changed.length) continue;
      stale.push(`${metadata.proposalId} ("${metadata.title}"): ${changed.join(", ")}`);
      paths.push(...changed);
    }
    if (stale.length) {
      throw new GitArcRejectionError(
        { reason: "baselineChanged", paths },
        `These pending proposals were made on content that has since changed beneath them; sealing would revert it. Rescind or drop them first:\n${stale.map(line => `  ${line}`).join("\n")}`,
      );
    }
  }

  /**
   * Reopen the caller's top layer when nothing builds on it. Returns null when this repository's top
   * layer is not `layerId` so workspace callers can skip it.
   */
  async prepareUnstack(identity: StackIdentity, layerId?: string): Promise<GitArcPreparedOperation<GitArcStackResult> | null> {
    const registry = this.registry();
    const entry = await registry.find(identity);
    const chain = await this.readChain(entry?.stackTip);
    const top = chain.at(-1);
    if (!entry || !top || !ownsLayer(top.layer, entry)) {
      if (layerId) return null;
      throw new GitArcRejectionError({ reason: "noOwnStackLayer" });
    }
    if (layerId && top.layer.layerId !== layerId) return null;
    const detachStackTips = await this.requireLayerUnused(entry, top);
    const nextTip = chain.at(-2)?.tipCommit ?? null;
    const ownership = new GitArcClaimOwnershipController(this.repository, this.resolveThreadIdentity);
    const active = (await ownership.project(entry)).activeClaims;
    const mutation = await registry.prepareSet(ownership.withActiveClaims(
      { ...entry, stackTip: nextTip },
      [...active, ...top.scopePaths],
    ), entry.checkpointCommit, { detachStackTips });
    return this.operation(mutation.updates, {
      ...this.resultBase(entry),
      layerId: top.layer.layerId,
      ...(top.layer.proposals ? { layerProposals: top.layer.proposals } : {}),
      layerTitle: top.layer.title,
      proposalIds: [...top.layer.proposalIds],
      stackTip: nextTip,
    });
  }

  /** The caller's top layer when it is their own; workspace unstack picks one layer across repositories. */
  async topOwnLayer(identity: StackIdentity) {
    const entry = await this.registry().find(identity);
    const top = (await this.readChain(entry?.stackTip)).at(-1);
    return entry && top && ownsLayer(top.layer, entry) ? top.layer : null;
  }

  /**
   * Unstack rewrites nothing, so a tip above it could not follow; threads holding work there block. Returns the threads
   * that hold none, whose tips detach instead.
   */
  private async requireLayerUnused(entry: GitArcRegistryEntry, top: GitArcStackLayer) {
    const store = this.store();
    for (const proposalId of await store.pendingProposalIds(entry.threadId, getGitArcLifecycleProposalIds(entry))) {
      const proposal = await store.readProposal(entry.threadId, proposalId);
      if (proposal.metadata.stackBase === top.tipCommit) {
        throw new GitArcRejectionError({ reason: "stackLayerInUse" }, `Pending proposal ${proposalId} builds on the top stack layer.`);
      }
    }
    const blockers: string[] = [];
    const quiet: StackIdentity[] = [];
    for (const { chain, entry: other } of await this.foreignChains(entry)) {
      if (!chain.some(({ tipCommit }) => tipCommit === top.tipCommit)) continue;
      const held = await this.heldStackWork(other, chain);
      if (held.length) blockers.push(`${other.threadId} (${held.map(({ label }) => label).join(", ")})`);
      else quiet.push({ threadId: other.threadId });
    }
    if (blockers.length) {
      throw new GitArcRejectionError({ reason: "stackLayerInUse" }, `Other threads build on the top stack layer: ${blockers.join("; ")}.`);
    }
    return quiet;
  }

  /**
   * A rewrite moves other threads' tips, and worktrees stay put, so changed content on a file they hold would appear in
   * their diff as their own work. `layerCommits` maps each rewritten layer tip to its replacement.
   */
  async requireForeignPathsUnchanged(identity: StackIdentity, layerCommits: ReadonlyMap<string, string>) {
    if (!layerCommits.size) return;
    const blockers: string[] = [];
    for (const { chain, entry } of await this.foreignChains(identity)) {
      const rewritten = chain.findLast(({ tipCommit }) => layerCommits.has(tipCommit))?.tipCommit;
      if (!rewritten) continue;
      const held = [...new Set((await this.heldStackWork(entry, chain)).flatMap(({ paths }) => paths))];
      if (!held.length) continue;
      const changed = await this.repository.listChangedPaths(rewritten, layerCommits.get(rewritten)!, held);
      if (changed.length) blockers.push(`${entry.threadId} (${changed.join(", ")})`);
    }
    if (blockers.length) {
      throw new GitArcRejectionError({ reason: "stackLayerInUse" }, `This rewrite changes files other threads hold: ${blockers.join("; ")}.`);
    }
  }

  /** A branch rewrite turning `from` into `to` beneath every other thread: the files they hold must read the same. */
  async requireHeldPathsUnchanged(identity: StackIdentity, from: string, to: string) {
    const blockers: string[] = [];
    for (const entry of (await this.registry().list()).filter(candidate => !sameThread(candidate, identity))) {
      const chain = entry.stackTip ? await this.readChain(entry.stackTip) : [];
      const held = [...new Set((await this.heldStackWork(entry, chain)).flatMap(({ paths }) => paths))];
      if (!held.length) continue;
      const changed = await this.repository.listChangedPaths(from, to, held);
      if (changed.length) blockers.push(`${entry.threadId} (${changed.join(", ")})`);
    }
    if (blockers.length) {
      throw new GitArcRejectionError({ reason: "stackLayerInUse" }, `This rewrite changes files other threads hold: ${blockers.join("; ")}.`);
    }
  }

  private async foreignChains(identity: StackIdentity) {
    const others = (await this.registry().list()).filter(entry => entry.stackTip && !sameThread(entry, identity));
    return await Promise.all(others.map(async entry => ({ chain: await this.readChain(entry.stackTip), entry })));
  }

  /** What a thread could still land, keep or resume. Plans and settled proposals hold nothing. */
  private async heldStackWork(entry: GitArcRegistryEntry, chain: readonly GitArcStackLayer[]) {
    const summaries = await this.store().readProposalSummaries(entry.threadId, [
      ...getGitArcLifecycleProposalIds(entry),
      ...this.ownLayers(chain, entry).flatMap(({ layer }) => layer.proposalIds),
    ]);
    const work: Array<{ label: "live claims" | "saved work" | "pending proposals"; paths: string[] }> = [
      { label: "live claims", paths: getGitArcLiveClaimPaths(entry) },
      { label: "saved work", paths: [...entry.savedStash?.paths ?? [], ...entry.phase === "stashed" ? entry.claimedPaths : []] },
      { label: "pending proposals", paths: summaries.filter(({ status }) => status === "proposed").flatMap(({ livePaths }) => livePaths) },
    ];
    return work.filter(({ paths }) => paths.length);
  }

  private resultBase(entry: GitArcRegistryEntry) {
    const arc = entry.phase === "plan" ? entry.retainedArc : entry;
    const phase: GitArcStackResult["phase"] = entry.phase === "stashed" ? "stashed"
      : arc?.phase === "resolved" || !arc ? "resolved" : "active";
    return {
      checkpointCommit: arc?.checkpointCommit ?? entry.checkpointCommit,
      intentName: arc?.intentName ?? entry.intentName ?? null,
      phase,
      repoRoot: this.repository.root,
      scopePaths: phase === "active" ? [...(arc?.claimedPaths ?? [])] : [],
    };
  }

  private async operation(staged: GitRefUpdate[], result: GitArcStackResult): Promise<GitArcPreparedOperation<GitArcStackResult>> {
    const updates = await GitArcStateTransaction.finalizePrepared(this.repository, staged);
    return {
      result,
      apply: async () => {
        await this.repository.updateRefs(updates);
        return result;
      },
      rollback: async () => await GitArcRegistry.rollbackRefs(this.repository, updates),
    };
  }
}
