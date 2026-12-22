/*
 * Exports:
 * - default GitArcStateTransaction: stage one operation's Git arc state changes over the state it began from, writing
 *   new objects only along the changed paths, and finish as one ref update for the caller's ref transaction. Reads
 *   through `view` see the staged changes. Claim changes keep the repository-wide holder index and the thread's counters
 *   in step, each costing only the paths changed. Prepared operations hand over their final staged state via finalizePrepared;
 *   `staged` exposes the operation's transaction to publication checks.
 * - GitArcStateEntryInput: an entry as callers set it; the transaction owns its counters and version.
 */
import { normalizeThreadId, type ArcOutcome, type ProposalMetadata } from "workbench-shared/workbench/git/git-arc-storage";
import GitObjectReadSession from "../GitObjectReadSession";
import GitObjectWriter from "../GitObjectWriter";
import GitTreeObjects, { type GitTreeEdit } from "../GitTreeObjects";
import type WorkbenchGitRepository from "../WorkbenchGitRepository";
import type { GitRefUpdate } from "../WorkbenchGitRepository";
import GitArcStateTree from "./GitArcStateTree";
import {
  CLAIM_MARKER, claimTriePath, fannedKey, GIT_ARC_STATE_REF, HOLDER_INDEX, threadStatePath, type GitArcClaimKind,
  type GitArcClaimTrie, type GitArcThreadNode,
} from "./git-arc-state-paths";
import type { GitArcStateCounts, GitArcStateEntry, GitArcStateLayer, GitArcStateLifecycle } from "./git-arc-state-schema";

const BLOB_MODE = "100644";
const GITLINK_MODE = "160000";
const EMPTY_COUNTS: GitArcStateCounts = { active: 0, guard: 0, parked: 0, pendingProposals: 0 };
const STATE_COMMIT_ACTOR = { email: "workbench@localhost", name: "Workbench" };

export type GitArcStateEntryInput = Omit<GitArcStateEntry, "counts" | "version">;

function json(value: unknown) {
  return Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
}

function operationKey(repository: WorkbenchGitRepository) {
  // Under the ref memo prefix: every publication attempt forgets it, so the next change begins from published state.
  return `${repository.refMemoPrefix()}arc-state-transaction`;
}

export default class GitArcStateTransaction {
  /** `durable: false` writes objects unflushed; the caller must pack them before publishing, as conversion does. */
  static async begin(repository: WorkbenchGitRepository, options: { durable?: boolean } = {}): Promise<GitArcStateTransaction> {
    return new GitArcStateTransaction(repository, await GitArcStateTree.read(repository), options);
  }

  /** The operation's one transaction for this repository, which every owner stages into; requires a read scope. */
  static async forOperation(repository: WorkbenchGitRepository): Promise<GitArcStateTransaction> {
    return await GitObjectReadSession.memo(operationKey(repository), async () => await GitArcStateTransaction.begin(repository));
  }

  /**
   * Makes a state update prepared in an earlier read scope the operation's transaction, so publishing it (with anything
   * staged after) keeps its edits. A different transaction already staged here cannot merge with it, so that fails closed.
   */
  static async adopt(repository: WorkbenchGitRepository, snapshots: readonly GitRefUpdate[]) {
    const prepared = snapshots.at(-1);
    if (!prepared) return;
    const existing = GitObjectReadSession.peek<GitArcStateTransaction>(operationKey(repository));
    if (existing) {
      const transaction = await existing;
      const staged = await transaction.commit("arc state");
      if (snapshots.every(({ newValue }) => staged?.newValue === newValue || transaction.#reported.has(newValue))) return;
      throw new Error("Git arc state was prepared by two separate transactions in one publication.");
    }
    // Outside its scope nothing proves which snapshot is final; prepared operations hand over one via finalizePrepared.
    if (new Set(snapshots.map(({ newValue }) => newValue)).size > 1) {
      throw new Error("Git arc state was prepared as several snapshots without its final staged state.");
    }
    await GitObjectReadSession.memo(operationKey(repository), async () => {
      const treeOf = async (commit: string) => {
        const [tree] = await GitObjectReadSession.read(repository.root, [`${commit}^{tree}`], "info");
        if (!tree) throw new Error(`Git arc state ${commit} has no readable tree.`);
        return tree.objectId;
      };
      const base = prepared.oldValue
        ? new GitArcStateTree(repository.root, prepared.oldValue, await treeOf(prepared.oldValue))
        : new GitArcStateTree(repository.root, null, null);
      const transaction = new GitArcStateTransaction(repository, base);
      const tree = await treeOf(prepared.newValue);
      transaction.#view = new GitArcStateTree(repository.root, base.commit, tree);
      transaction.#committed = { tree, update: prepared };
      transaction.#reported.add(prepared.newValue);
      return transaction;
    });
  }

  /**
   * Ref updates for an operation prepared now but published later, maybe in another read scope: snapshots owners reported
   * mid-staging give way to the operation's final staged state, so publishing never depends on their order.
   */
  static async finalizePrepared(repository: WorkbenchGitRepository, updates: readonly GitRefUpdate[]) {
    const staged = await GitArcStateTransaction.stagedUpdate(repository);
    return staged ? [...updates.filter(({ ref }) => ref !== GIT_ARC_STATE_REF), staged] : [...updates];
  }

  /** The operation's transaction when one is staging, so publication can compare its base and staged state. */
  static async staged(repository: WorkbenchGitRepository): Promise<GitArcStateTransaction | null> {
    const staged = GitObjectReadSession.peek<GitArcStateTransaction>(operationKey(repository));
    return staged ? await staged : null;
  }

  /** The ref update for the operation's staged changes, or null when none are staged; updateRefs folds it in. */
  static async stagedUpdate(repository: WorkbenchGitRepository) {
    const staged = GitObjectReadSession.peek<GitArcStateTransaction>(operationKey(repository));
    return staged ? await (await staged).commit("arc state") : null;
  }

  readonly #writer: GitObjectWriter;
  readonly #trees: GitTreeObjects;
  #view: GitArcStateTree;
  /** Marker blob ids by contents. */
  readonly #markers = new Map<string, Promise<string>>();

  private constructor(
    private readonly repository: WorkbenchGitRepository,
    readonly base: GitArcStateTree,
    options: { durable?: boolean } = {},
  ) {
    this.#writer = new GitObjectWriter(repository.root, options);
    this.#trees = new GitTreeObjects(repository.root, this.#writer);
    this.#view = base;
  }

  /** The state as staged so far. */
  get view() {
    return this.#view;
  }

  get changed() {
    return this.#view.tree !== this.base.tree;
  }

  async #blob(contents: Buffer) {
    return await this.#writer.writeObject("blob", contents);
  }

  /** Marker blobs repeat across every claim, so each distinct one is written once per transaction. */
  #marker(contents: string) {
    let id = this.#markers.get(contents);
    if (!id) {
      id = this.#blob(Buffer.from(`${contents}\n`, "utf8"));
      this.#markers.set(contents, id);
    }
    return id;
  }

  async #apply(edits: ReadonlyMap<string, GitTreeEdit>) {
    if (!edits.size) return;
    const tree = await this.#trees.withEdits(this.#view.tree, edits);
    this.#view = new GitArcStateTree(this.repository.root, this.base.commit, tree);
  }

  async #counts(threadId: string) {
    return (await this.#view.entry(threadId))?.counts ?? { ...EMPTY_COUNTS };
  }

  /** The entry blob, plus a gitlink per commit it names, so maintenance keeps them reachable; written together always. */
  async #writeEntry(threadId: string, entry: GitArcStateEntry, edits: Map<string, GitTreeEdit>) {
    edits.set(threadStatePath(threadId, "entry"), { id: await this.#blob(json(entry)), mode: BLOB_MODE });
    const roots = threadStatePath(threadId, "roots");
    const named: Record<string, string | null> = {
      checkpoint: entry.checkpointCommit,
      "last-accepted-outcome": entry.lastAcceptedOutcome,
      "retained-checkpoint": entry.retainedArc?.checkpointCommit ?? null,
      "saved-stash": entry.savedStash?.checkpointCommit ?? null,
      "stack-tip": entry.stackTip,
    };
    for (const [field, commit] of Object.entries(named)) edits.set(`${roots}/${field}`, commit ? { id: commit, mode: GITLINK_MODE } : null);
  }

  async setEntry(threadId: string, input: GitArcStateEntryInput) {
    const edits = new Map<string, GitTreeEdit>();
    await this.#writeEntry(threadId, { ...input, counts: await this.#counts(threadId), version: 1 }, edits);
    await this.#apply(edits);
  }

  /**
   * Sets or clears claim markers in a thread's trie. Live `claims` changes also update the holder index; the entry's
   * counters follow either trie. Requires the thread's entry.
   */
  async setClaims(threadId: string, changes: ReadonlyMap<string, GitArcClaimKind | null>, trie: GitArcClaimTrie = "claims") {
    if (!changes.size) return;
    const entry = await this.#view.entry(threadId);
    if (!entry) throw new Error(`Git arc state has no entry for thread ${threadId}.`);
    const counts = { ...entry.counts };
    const edits = new Map<string, GitTreeEdit>();
    await this.#claimEdits(threadId, changes, trie, counts, edits);
    if (!edits.size) return;
    await this.#writeEntry(threadId, { ...entry, counts }, edits);
    await this.#apply(edits);
  }

  /**
   * Replaces a thread's entry and applies its claim and lifecycle changes as one tree rewrite, as a registry row change
   * makes them; creates the entry when absent.
   */
  async setRow(threadId: string, input: GitArcStateEntryInput, claims: ReadonlyArray<{
    changes: ReadonlyMap<string, GitArcClaimKind | null>; trie: GitArcClaimTrie;
  }>, lifecycle: { proposalIds: readonly string[]; retainedProposalIds: readonly string[] } | null) {
    const counts = { ...(await this.#view.entry(threadId))?.counts ?? EMPTY_COUNTS };
    const edits = new Map<string, GitTreeEdit>();
    for (const { changes, trie } of claims) await this.#claimEdits(threadId, changes, trie, counts, edits);
    await this.#writeEntry(threadId, { ...input, counts, version: 1 }, edits);
    if (lifecycle) edits.set(threadStatePath(threadId, "lifecycle"), await this.#lifecycleEdit(lifecycle.proposalIds, lifecycle.retainedProposalIds));
    await this.#apply(edits);
  }

  /** Claim marker and holder-index edits for `changes`, adjusting `counts` by delta. */
  async #claimEdits(
    threadId: string,
    changes: ReadonlyMap<string, GitArcClaimKind | null>,
    trie: GitArcClaimTrie,
    counts: GitArcStateCounts,
    edits: Map<string, GitTreeEdit>,
  ) {
    if (!changes.size) return;
    const paths = [...changes.keys()];
    const [previous, holders] = await Promise.all([
      this.#view.claimKinds(threadId, paths, trie),
      trie === "claims" ? this.#view.holders(paths) : Promise.resolve(new Map<string, string[]>()),
    ]);
    const root = threadStatePath(threadId, trie);
    const owner = normalizeThreadId(threadId);
    for (const [repositoryPath, kind] of changes) {
      const before = previous.get(repositoryPath) ?? null;
      if (before === kind) continue;
      if (trie !== "claims") counts.parked += (kind ? 1 : 0) - (before ? 1 : 0);
      else {
        if (before) counts[before] -= 1;
        if (kind) counts[kind] += 1;
      }
      edits.set(`${claimTriePath(root, repositoryPath)}/${CLAIM_MARKER}`, kind ? { id: await this.#marker(kind), mode: BLOB_MODE } : null);
      if (trie !== "claims" || Boolean(before) === Boolean(kind)) continue;
      const current = holders.get(repositoryPath) ?? [];
      const next = kind ? [...new Set([...current, owner])].sort() : current.filter(holder => holder !== owner);
      edits.set(`${claimTriePath(HOLDER_INDEX, repositoryPath)}/${CLAIM_MARKER}`, next.length
        ? { id: await this.#marker(next.join("\n")), mode: BLOB_MODE } : null);
    }
  }

  /**
   * Removes a thread's arc lifecycle (entry, claims, parked paths, plan scope, lifecycle and roots) while its
   * proposals, outcomes and single-purpose nodes stay, as releasing a registry row left its refs.
   */
  async deleteEntry(threadId: string) {
    const claims = await this.#view.claims(threadId);
    if (claims.size) await this.setClaims(threadId, new Map([...claims.keys()].map(claimed => [claimed, null])));
    await this.#apply(new Map((["entry", "claims", "parked", "parked-retained", "plan", "lifecycle", "roots"] as const)
      .map(child => [threadStatePath(threadId, child), null])));
  }

  /** Removes a thread's node and its holder index markers; costs its claims, which only final release pays. */
  async deleteThread(threadId: string) {
    const claims = await this.#view.claims(threadId);
    if (claims.size) await this.setClaims(threadId, new Map([...claims.keys()].map(claimed => [claimed, null])));
    await this.#apply(new Map([[threadStatePath(threadId), null]]));
  }

  /**
   * Puts a thread's whole node back exactly as `from` holds it, moving its holder index markers to match; costs the
   * claims the two sides differ in.
   */
  async restoreThread(threadId: string, from: GitArcStateTree) {
    const [current, restored] = await Promise.all([this.#view.claims(threadId), from.claims(threadId)]);
    const changes = new Map<string, GitArcClaimKind | null>();
    for (const claimed of current.keys()) if (!restored.has(claimed)) changes.set(claimed, null);
    for (const [claimed, kind] of restored) if (current.get(claimed) !== kind) changes.set(claimed, kind);
    if (changes.size) await this.setClaims(threadId, changes);
    const node = await from.node(threadStatePath(threadId));
    await this.#apply(new Map([[threadStatePath(threadId), node ? { id: node.id, mode: node.mode } : null]]));
  }

  /** Stages `from`'s whole state, for undoing an operation nothing has changed the state after. */
  async restoreState(from: GitArcStateTree) {
    const [current, restored] = await Promise.all([this.#view.children(""), from.children("")]);
    const edits = new Map<string, GitTreeEdit>(current.map(entry => [entry.name, null]));
    for (const entry of restored) edits.set(entry.name, { id: entry.id, mode: entry.mode });
    await this.#apply(edits);
  }

  /** Proposals outlive their thread's entry (released arcs keep them until retention); counters follow only an entry. */
  async setProposal(threadId: string, metadata: ProposalMetadata, contentCommit: string) {
    const entry = await this.#view.entry(threadId);
    const statePath = `${threadStatePath(threadId, "proposals")}/${fannedKey(metadata.proposalId)}`;
    const before = await this.#view.proposal(threadId, metadata.proposalId);
    const pending = (metadata.status === "proposed" ? 1 : 0) - (before?.metadata.status === "proposed" ? 1 : 0);
    const edits = new Map<string, GitTreeEdit>([
      [`${statePath}/meta`, { id: await this.#blob(json(metadata)), mode: BLOB_MODE }],
      [`${statePath}/content`, { id: contentCommit, mode: GITLINK_MODE }],
    ]);
    if (pending && entry) {
      await this.#writeEntry(threadId, { ...entry, counts: { ...entry.counts, pendingProposals: entry.counts.pendingProposals + pending } }, edits);
    }
    await this.#apply(edits);
  }

  async deleteProposal(threadId: string, proposalId: string) {
    const before = await this.#view.proposal(threadId, proposalId);
    if (!before) return;
    const edits = new Map<string, GitTreeEdit>([[`${threadStatePath(threadId, "proposals")}/${fannedKey(proposalId)}`, null]]);
    const entry = await this.#view.entry(threadId);
    if (entry && before.metadata.status === "proposed") {
      await this.#writeEntry(threadId, { ...entry, counts: { ...entry.counts, pendingProposals: entry.counts.pendingProposals - 1 } }, edits);
    }
    await this.#apply(edits);
  }

  /** Adds (true) or removes (false) paths of an inactive plan's scope. */
  async setPlanScope(threadId: string, changes: ReadonlyMap<string, boolean>) {
    const root = threadStatePath(threadId, "plan");
    const edits = new Map<string, GitTreeEdit>();
    for (const [repositoryPath, scoped] of changes) {
      edits.set(`${claimTriePath(root, repositoryPath)}/${CLAIM_MARKER}`, scoped ? { id: await this.#marker("scope"), mode: BLOB_MODE } : null);
    }
    await this.#apply(edits);
  }

  async setLifecycle(threadId: string, proposalIds: readonly string[], retainedProposalIds: readonly string[] = []) {
    await this.#apply(new Map([[threadStatePath(threadId, "lifecycle"), await this.#lifecycleEdit(proposalIds, retainedProposalIds)]]));
  }

  async #lifecycleEdit(proposalIds: readonly string[], retainedProposalIds: readonly string[]): Promise<GitTreeEdit> {
    const lifecycle: GitArcStateLifecycle = { proposalIds: [...proposalIds], retainedProposalIds: [...retainedProposalIds], version: 1 };
    return proposalIds.length || retainedProposalIds.length ? { id: await this.#blob(json(lifecycle)), mode: BLOB_MODE } : null;
  }

  async setOutcome(threadId: string, outcome: ArcOutcome) {
    const statePath = `${threadStatePath(threadId, "outcomes")}/${fannedKey(outcome.sourceCheckpoint)}`;
    await this.#apply(new Map([[statePath, { id: await this.#blob(json(outcome)), mode: BLOB_MODE }]]));
  }

  /** Stores an outcome blob already written, as legacy outcome refs named it; null removes it. */
  async setOutcomeBlob(threadId: string, sourceCheckpoint: string, blob: string | null) {
    const statePath = `${threadStatePath(threadId, "outcomes")}/${fannedKey(sourceCheckpoint)}`;
    await this.#apply(new Map([[statePath, blob ? { id: blob, mode: BLOB_MODE } : null]]));
  }

  /** Adds a checkpoint to (or removes one from) the thread's timeline; its gitlink keeps the commit reachable. */
  async setCheckpoint(threadId: string, commit: string, present: boolean) {
    await this.setTimeline([{ commit, present, threadId }]);
  }

  /** Many timeline and outcome changes as one tree write, as one publication's history remap makes them. */
  async setTimeline(
    checkpoints: ReadonlyArray<{ commit: string; present: boolean; threadId: string }>,
    outcomes: ReadonlyArray<{ blob: string | null; sourceCheckpoint: string; threadId: string }> = [],
  ) {
    const edits = new Map<string, GitTreeEdit>();
    for (const { commit, present, threadId } of checkpoints) {
      edits.set(`${threadStatePath(threadId, "checkpoints")}/${fannedKey(commit)}`, present ? { id: commit, mode: GITLINK_MODE } : null);
    }
    for (const { blob, sourceCheckpoint, threadId } of outcomes) {
      edits.set(`${threadStatePath(threadId, "outcomes")}/${fannedKey(sourceCheckpoint)}`, blob ? { id: blob, mode: BLOB_MODE } : null);
    }
    await this.#apply(edits);
  }

  /** Replaces one of a thread's single-purpose nodes: an optional data blob and named gitlinks; null removes it. */
  async setThreadNode(threadId: string, node: GitArcThreadNode, value: { data?: Buffer; links?: Readonly<Record<string, string>> } | null) {
    const statePath = threadStatePath(threadId, node);
    // Clearing first drops links the new value no longer names.
    await this.#apply(new Map([[statePath, null]]));
    if (!value) return;
    const edits = new Map<string, GitTreeEdit>();
    if (value.data) edits.set(`${statePath}/data`, { id: await this.#blob(value.data), mode: BLOB_MODE });
    for (const [name, commit] of Object.entries(value.links ?? {})) edits.set(`${statePath}/links/${name}`, { id: commit, mode: GITLINK_MODE });
    await this.#apply(edits);
  }

  async setLayer(seq: string, layer: GitArcStateLayer | null) {
    await this.#apply(new Map([[`layers/${fannedKey(seq)}`, layer ? { id: await this.#blob(json(layer)), mode: BLOB_MODE } : null]]));
  }

  async setAlias(from: string, to: string | null) {
    await this.setAliases(new Map([[from, to]]));
  }

  /** Many aliases as one tree write, as a conversion or a large history rewrite records them. */
  async setAliases(aliases: ReadonlyMap<string, string | null>) {
    const edits = new Map<string, GitTreeEdit>();
    for (const [from, to] of aliases) {
      edits.set(`rewrites/${fannedKey(from)}`, to ? { id: await this.#blob(Buffer.from(`${to}\n`)), mode: BLOB_MODE } : null);
    }
    await this.#apply(edits);
  }

  /** Adds each rewritten branch commit's origins to any it already has, as one tree write. */
  async addOrigins(origins: ReadonlyMap<string, readonly string[]>) {
    const edits = new Map<string, GitTreeEdit>();
    for (const [commit, from] of origins) {
      const merged = [...new Set([...await this.#view.origins(commit), ...from])].filter(origin => origin !== commit).sort();
      if (merged.length) edits.set(`origins/${fannedKey(commit)}`, { id: await this.#blob(Buffer.from(`${merged.join("\n")}\n`)), mode: BLOB_MODE });
    }
    await this.#apply(edits);
  }

  /** A thread's proposals as one tree write, adjusting its pending counter once; for bulk loads such as conversion. */
  async setProposals(threadId: string, proposals: ReadonlyArray<{ contentCommit: string; metadata: ProposalMetadata }>) {
    if (!proposals.length) return;
    const entry = await this.#view.entry(threadId);
    const edits = new Map<string, GitTreeEdit>();
    let pending = 0;
    // A thread with no proposals yet (every thread a conversion loads) has nothing to replace.
    const existing = Boolean(await this.#view.node(threadStatePath(threadId, "proposals")));
    for (const { contentCommit, metadata } of proposals) {
      const statePath = `${threadStatePath(threadId, "proposals")}/${fannedKey(metadata.proposalId)}`;
      const before = existing ? await this.#view.proposal(threadId, metadata.proposalId) : null;
      pending += (metadata.status === "proposed" ? 1 : 0) - (before?.metadata.status === "proposed" ? 1 : 0);
      edits.set(`${statePath}/meta`, { id: await this.#blob(json(metadata)), mode: BLOB_MODE });
      edits.set(`${statePath}/content`, { id: contentCommit, mode: GITLINK_MODE });
    }
    if (pending && entry) {
      await this.#writeEntry(threadId, { ...entry, counts: { ...entry.counts, pendingProposals: entry.counts.pendingProposals + pending } }, edits);
    }
    await this.#apply(edits);
  }

  /**
   * The ref update publishing the staged state, guarded on the state this began from; null when nothing changed. Asking
   * again without new staging returns the same update, so owners may report it and updateRefs still publishes it once.
   */
  async commit(message: string): Promise<GitRefUpdate | null> {
    if (!this.changed && !this.#cutsHistory) return null;
    if (this.#committed?.tree === this.#view.tree) return this.#committed.update;
    const tree = this.#view.tree ?? await this.#trees.emptyTree();
    const parent = this.#cutsHistory ? null : this.base.commit;
    // Nobody reads who wrote a state commit, so it skips the per-operation identity lookup.
    const commit = await this.#writer.writeBookkeepingCommit(tree, parent ? [parent] : [], message, STATE_COMMIT_ACTOR)
      ?? await this.repository.createCommitFromTree(tree, parent, message);
    const update = { newValue: commit, oldValue: this.base.commit, ref: GIT_ARC_STATE_REF };
    this.#committed = { tree: this.#view.tree, update };
    this.#reported.add(commit);
    return update;
  }

  /**
   * Publishes the staged state as a fresh root, so earlier states, and whatever only they reached, become collectable.
   * Retention owns this; nothing reads the state's history.
   */
  cutHistory() {
    this.#cutsHistory = true;
    this.#committed = null;
  }

  #cutsHistory = false;
  #committed: { tree: string | null; update: GitRefUpdate } | null = null;
  /** Every state commit this transaction reported, each a snapshot its latest one supersedes. */
  readonly #reported = new Set<string>();
}
