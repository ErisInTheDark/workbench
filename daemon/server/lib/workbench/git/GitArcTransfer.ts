/*
 * Exports:
 * - default GitArcTransfer: both ends of moving a thread's arc work to another folder. `export` packs the caller's
 *   pending stack layers, unsealed pending proposals and dirty claimed files into one transfer commit named by a
 *   short-lived send ref; `import` rebuilds a staged transfer as a fresh receiver's own layers, proposals and claims in
 *   one ref transaction; `list` and `discard` read and drop staged transfers.
 * - GitArcTransferExport: one exported transfer: its id, send ref, manifest and counts for the approval prompt.
 * - GitArcTransferStaged: one transfer staged in this folder, as `list` reports it.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { z } from "workbench-shared/schema";
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import {
  GIT_ARC_TRANSFER_MANIFEST, GitArcTransferManifestSchema, type GitArcTransferManifest,
} from "workbench-shared/workbench/git/git-arc-transfer-contracts";
import {
  CHECKPOINT_METADATA_MARKER, parseMarkedMetadata, PROPOSAL_METADATA_MARKER, remapProposalMetadata,
  type CheckpointMetadata, type ProposalMetadata,
} from "workbench-shared/workbench/git/git-arc-storage";
import GitArcClaimOwnershipController from "./GitArcClaimOwnershipController";
import GitArcRegistry, { findGitArcCollisions, getGitArcLiveClaimPaths, type GitArcRegistryEntry } from "./GitArcRegistry";
import GitArcStackController, { type GitArcStackLayer } from "./GitArcStackController";
import GitCheckpointStore, { type StoredProposal } from "./GitCheckpointStore";
import GitObjectReadSession from "./GitObjectReadSession";
import WorkbenchGitRepository, { type GitRefUpdate } from "./WorkbenchGitRepository";
import { passthroughGitArcThreadIdentityResolver, type GitArcThreadIdentityResolver } from "./git-arc-thread-identity";

export interface GitArcTransferExport {
  transferId: string;
  sendRef: string;
  manifest: GitArcTransferManifest;
  counts: { layers: number; sealedProposals: number; pendingProposals: number; dirtyFiles: number };
}

export interface GitArcTransferStaged {
  transferId: string;
  ref: string;
  commit: string;
  manifest: GitArcTransferManifest;
}

const SEND_NAMESPACE = "refs/workbench/arc-send";
const STAGED_REF = /^refs\/remotes\/wb-[^/]+\/workbench-arc\/([0-9a-f-]{36})$/u;

/** The fields import reads from a sender's proposal state; everything else is rewritten for the receiver. */
const IncomingProposalSchema = z.object({
  amendTargetSha: z.string().nullable(),
  baseCommit: z.string().nullable(),
  description: z.string(),
  liveBaseCommit: z.string().nullable(),
  livePaths: z.array(z.string().min(1)),
  mode: z.enum(["amend", "commit"]),
  paths: z.array(z.string().min(1)),
  proposalId: z.string().regex(/^[A-Za-z0-9._-]+$/u),
  status: z.literal("proposed"),
  title: z.string(),
}).passthrough();

function sorted(paths: Iterable<string>) {
  return [...new Set(paths)].sort((left, right) => left.localeCompare(right));
}

function lifecycleOf(entry: GitArcRegistryEntry) {
  return entry.phase === "plan" ? entry.retainedArc ?? null : entry;
}

export default class GitArcTransfer {
  constructor(
    private readonly repository: WorkbenchGitRepository,
    private readonly resolveThreadIdentity: GitArcThreadIdentityResolver = passthroughGitArcThreadIdentityResolver,
  ) {}

  static sendRef(transferId: string) {
    return `${SEND_NAMESPACE}/${transferId}`;
  }

  /** Packs `threadId`'s pending arc work; the caller deletes `sendRef` once the transfer has streamed or failed. */
  async export(threadId: string): Promise<GitArcTransferExport> {
    return await GitObjectReadSession.run(async () => {
      const repository = this.repository;
      const head = await repository.headOrNull();
      const branchRef = await repository.symbolicHead();
      if (!head || !branchRef?.startsWith("refs/heads/")) throw new Error("Sending arc work needs a checked-out branch with commits.");
      const registry = new GitArcRegistry(repository, this.resolveThreadIdentity);
      const entry = await registry.find({ threadId });
      const lifecycle = entry ? lifecycleOf(entry) : null;
      if (!entry || !lifecycle || lifecycle.phase === "resolved") throw new Error("This thread holds no arc work to send.");
      const store = new GitCheckpointStore(repository);
      const stack = new GitArcStackController(repository, this.resolveThreadIdentity);

      const { chain, aliases } = await this.chainOnHead(stack, entry, head);
      const summaries = await store.readProposalSummaryGroups(chain.map(({ layer }) => ({
        proposalIds: layer.proposalIds, threadId: layer.threadId,
      })));
      const layers: GitArcTransferManifest["layers"] = [];
      let sealedProposals = 0;
      for (const [index, current] of chain.entries()) {
        const pending = (summaries[index] ?? []).filter(({ status }) => status === "proposed");
        if (!pending.length) continue;
        const proposals = await Promise.all(pending.map(async ({ proposalId }) =>
          (await store.readProposal(current.layer.threadId, proposalId)).proposalCommit));
        sealedProposals += proposals.length;
        layers.push({ tip: current.tipCommit, aliases: aliases.get(current.tipCommit) ?? [], proposals });
      }

      const sealed = new Set(chain.flatMap(({ layer }) => layer.proposalIds));
      const unsealed: StoredProposal[] = [];
      for (const proposalId of lifecycle.proposalIds ?? []) {
        if (sealed.has(proposalId)) continue;
        const proposal = await store.readProposal(threadId, proposalId);
        if (proposal.metadata.status === "proposed") unsealed.push(proposal);
      }

      let represented = await repository.resolveTree(chain.at(-1)?.tipCommit ?? head);
      for (const proposal of unsealed) {
        represented = await repository.writeTreeWithPathsFromSource(represented, proposal.tree, proposal.metadata.livePaths);
      }
      const active = (await new GitArcClaimOwnershipController(repository, this.resolveThreadIdentity).project(entry)).activeClaims;
      const dirtyTree = active.length ? await repository.writeScopedWorktreeTree(active, represented) : represented;
      const dirtyPaths = active.length ? await repository.listChangedPaths(represented, dirtyTree, active) : [];
      if (!layers.length && !unsealed.length && !dirtyPaths.length) {
        throw new Error("This thread has no pending proposals, stack layers or dirty claimed files to send.");
      }
      const dirtyCommit = dirtyPaths.length
        ? await repository.createCommitFromTree(dirtyTree, null, "workbench arc transfer: dirty claimed files\n")
        : null;

      const transferId = randomUUID();
      const manifest: GitArcTransferManifest = GitArcTransferManifestSchema.parse({
        version: 1,
        transferId,
        sender: { threadId, intentName: lifecycle.intentName, intentDescription: lifecycle.intentDescription },
        base: head,
        branch: branchRef.slice("refs/heads/".length),
        layers,
        pending: unsealed.map(({ proposalCommit }) => proposalCommit),
        dirty: dirtyCommit ? { commit: dirtyCommit, paths: dirtyPaths } : null,
      });
      const tree = await repository.writeTreeWithFiles(null, new Map([[GIT_ARC_TRANSFER_MANIFEST, {
        bytes: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"), mode: "100644",
      }]]));
      // Every carried commit is a parent, so one bundle of this commit carries all of them.
      const parents = [...new Set([
        head, ...layers.at(-1) ? [layers.at(-1)!.tip] : [], ...layers.flatMap(({ proposals }) => proposals),
        ...manifest.pending, ...dirtyCommit ? [dirtyCommit] : [],
      ])];
      const transferCommit = await repository.createCommitFromTree(tree, parents, `workbench arc transfer ${transferId}\n`);
      const sendRef = GitArcTransfer.sendRef(transferId);
      await repository.updateRef(sendRef, transferCommit, null);
      return {
        transferId, sendRef, manifest,
        counts: { layers: layers.length, sealedProposals, pendingProposals: unsealed.length, dirtyFiles: dirtyPaths.length },
      };
    });
  }

  /** Pending chain on HEAD: as stored, or rebuilt in memory onto a fast-forwarded HEAD; aliases map new tips to old. */
  private async chainOnHead(stack: GitArcStackController, entry: GitArcRegistryEntry, head: string) {
    const aliases = new Map<string, string[]>();
    const chain = await stack.readChain(entry.stackTip);
    if (!chain.length || !await stack.chainHasPending(chain)) return { chain: [] as GitArcStackLayer[], aliases };
    if (chain[0]!.parent === head) return { chain, aliases };
    // Unpublished rebase commits: the sender's own state stays exactly as it was.
    const revision = await stack.prepareRebase(entry, head);
    const top = revision?.commits.get(chain.at(-1)!.tipCommit);
    if (!revision || !top) {
      throw new Error("This thread's stack layers sit on history HEAD has moved past in a way they cannot follow; restack or land them first.");
    }
    for (const [old, rebased] of revision.commits) aliases.set(rebased, [old]);
    return { chain: await stack.readChain(top), aliases };
  }

  async list(): Promise<GitArcTransferStaged[]> {
    const refs = await this.repository.listRefsWithValues("refs/remotes");
    const staged: GitArcTransferStaged[] = [];
    for (const { ref, value } of refs) {
      const transferId = STAGED_REF.exec(ref)?.[1];
      if (!transferId) continue;
      staged.push({ transferId, ref, commit: value, manifest: await this.readManifest(value, transferId) });
    }
    return staged;
  }

  async discard(transferId: string) {
    const staged = await this.staged(transferId);
    await this.repository.deleteRef(staged.ref, staged.commit);
  }

  /**
   * Rebuilds a staged transfer as `threadId`'s own arc: the same layers, pending proposals under new ids, and dirty
   * files, written into the worktree. Refuses unless this thread holds no arc work, HEAD matches the sender's, and
   * every carried path is clean here and unclaimed by other threads; a refusal changes nothing.
   */
  async import(threadId: string, transferId: string) {
    return await GitObjectReadSession.run(async () => {
      const repository = this.repository;
      const { ref, commit: transferCommit, manifest } = await this.staged(transferId);
      const head = await repository.headOrNull();
      if (head !== manifest.base) {
        throw new Error(`This folder's HEAD (${head?.slice(0, 12) ?? "unborn"}) is not the sender's (${manifest.base.slice(0, 12)}). Push ${manifest.branch} here from the sending folder's git sidebar first, then receive again.`);
      }
      const registry = new GitArcRegistry(repository, this.resolveThreadIdentity);
      const stack = new GitArcStackController(repository, this.resolveThreadIdentity);
      const current = await registry.find({ threadId });
      if (current && (getGitArcLiveClaimPaths(current).length || current.savedStash || current.phase === "plan"
        || await stack.pendingTip(current))) {
        throw new Error("This thread already holds Git arc work; receive into a thread with no claims, plan, proposals, stack or stash.");
      }
      const parents = new Set((await repository.readCommit(transferCommit)).parents);
      const carried = [...manifest.layers.at(-1) ? [manifest.layers.at(-1)!.tip] : [], ...manifest.layers.flatMap(({ proposals }) => proposals),
        ...manifest.pending, ...manifest.dirty ? [manifest.dirty.commit] : []];
      if (carried.some(commit => !parents.has(commit))) throw new Error("The staged transfer does not carry the commits its manifest names.");

      const layers = await Promise.all(manifest.layers.map(async layer => ({
        ...layer, metadata: await this.readTip(layer.tip), proposals: await Promise.all(layer.proposals.map(commit => this.readIncoming(commit))),
      })));
      const pending = await Promise.all(manifest.pending.map(commit => this.readIncoming(commit)));
      const guards = sorted(layers.flatMap(({ proposals }) => proposals.flatMap(({ metadata }) => metadata.livePaths)));
      const active = sorted([...pending.flatMap(({ metadata }) => metadata.livePaths), ...manifest.dirty?.paths ?? []]);
      const claimedPaths = sorted([...guards, ...active]);
      const carriedPaths = claimedPaths;

      const collisions = findGitArcCollisions(await registry.list(), { threadId }, carriedPaths);
      if (collisions.length) {
        throw new Error(`Other threads hold carried paths: ${collisions.map(({ entry, overlaps }) =>
          `${entry.threadId} (${overlaps.map(({ claimedPath }) => claimedPath).join(", ")})`).join("; ")}. Coordinate with them first.`);
      }
      const worktree = await repository.writeScopedWorktreeTree(carriedPaths, head);
      const dirtyHere = await repository.listChangedPaths(head, worktree, carriedPaths);
      if (dirtyHere.length) throw new Error(`Carried paths have uncommitted changes here: ${dirtyHere.join(", ")}. Commit, stash or discard them first.`);

      const store = new GitCheckpointStore(repository);
      const updates: GitRefUpdate[] = [];
      const checkpoint = await store.prepareCheckpoint(threadId, await repository.resolveTree(head), head, {
        amendedFrom: null, intentName: manifest.sender.intentName, intentDescription: manifest.sender.intentDescription,
        kind: "arc", registryLifecycle: true, scopePaths: claimedPaths, version: 3,
      });
      updates.push(checkpoint.update);
      const tips = new Map<string, string>();
      const proposalIds: string[] = [];
      const rebuild = async (incoming: Awaited<ReturnType<GitArcTransfer["readIncoming"]>>, below: string | null) => {
        const proposalId = randomUUID();
        const rebase = async (value: string | null) => value && (tips.has(value) || await this.isStackTip(value))
          ? tips.get(value) ?? below ?? head : value;
        const { stackBase: _stackBase, ...remapped } = remapProposalMetadata(incoming.metadata, tips);
        const metadata: ProposalMetadata = {
          ...remapped,
          baseCommit: await rebase(incoming.metadata.baseCommit),
          liveBaseCommit: await rebase(incoming.metadata.liveBaseCommit),
          ...(below ? { stackBase: below } : {}),
          committedSha: null, proposalId, sourceCheckpoint: checkpoint.checkpointCommit, status: "proposed",
          supersededByProposalId: null, supersededBySha: null, unavailableReason: null, unavailableReasonCode: null,
        };
        const created = await store.createProposalCommit(incoming.tree, metadata);
        updates.push({ newValue: created.commit, oldValue: null, ref: store.proposalRefName(threadId, proposalId) });
        proposalIds.push(proposalId);
        return { from: incoming.metadata.proposalId, to: proposalId };
      };
      let parent: string | null = head;
      let below: string | null = null;
      for (const layer of layers) {
        const mapped = [];
        for (const incoming of layer.proposals) mapped.push(await rebuild(incoming, below));
        const ids = new Map(mapped.map(({ from, to }) => [from, to]));
        const stackLayer = layer.metadata.stackLayer!;
        const prepared = await store.prepareCheckpoint(threadId, await repository.resolveTree(layer.tip), parent, {
          ...layer.metadata, amendedFrom: null,
          stackLayer: {
            ...stackLayer, layerId: randomUUID(), threadId, proposalIds: mapped.map(({ to }) => to),
            ...stackLayer.proposals ? {
              proposals: stackLayer.proposals.flatMap(summary => ids.has(summary.proposalId) ? [{ ...summary, proposalId: ids.get(summary.proposalId)! }] : []),
            } : {},
          },
        });
        updates.push(prepared.update);
        for (const old of [layer.tip, ...layer.aliases]) tips.set(old, prepared.checkpointCommit);
        parent = below = prepared.checkpointCommit;
      }
      for (const incoming of pending) await rebuild(incoming, below);

      const entry: Omit<GitArcRegistryEntry, "updatedAt"> = {
        threadId, checkpointCommit: checkpoint.checkpointCommit, claimedPaths, activeClaimedPaths: active,
        intentName: manifest.sender.intentName, intentDescription: manifest.sender.intentDescription, phase: "active",
        proposalIds, proposalId: proposalIds.at(-1) ?? null, stackTip: below, retainedArc: null, savedStash: null,
      };
      const mutation = current ? await registry.prepareSet(entry, current.checkpointCommit) : await registry.prepareClaim(entry);
      updates.push(...mutation.updates);

      let finalTree = await repository.resolveTree(below ?? head);
      for (const incoming of pending) {
        finalTree = await repository.writeTreeWithPathsFromSource(finalTree, incoming.tree, incoming.metadata.livePaths);
      }
      if (manifest.dirty) finalTree = await repository.writeTreeWithPathsFromSource(finalTree, manifest.dirty.commit, manifest.dirty.paths);
      await this.replaceWorktreePaths(finalTree, carriedPaths);
      try {
        await repository.updateRefs(updates, [{ oldValue: transferCommit, ref }]);
      } catch (error) {
        // The carried paths were clean, so HEAD is exactly what they held before.
        await this.replaceWorktreePaths(head, carriedPaths);
        throw error;
      }
      return {
        transferId, layers: layers.length, proposalIds, guards, active,
        proposals: layers.flatMap(({ proposals }) => proposals).concat(pending).map(({ metadata }, index) => ({
          from: metadata.proposalId, to: proposalIds[index]!, title: metadata.title,
        })),
      };
    });
  }

  private async staged(transferId: string) {
    const match = (await this.list()).find(candidate => candidate.transferId === transferId);
    if (!match) throw new Error(`No staged arc transfer ${transferId} in this folder. \`wb git transfer list\` shows staged transfers.`);
    return match;
  }

  private async readManifest(commit: string, transferId: string) {
    const files = await this.repository.readTreeFiles(commit, [GIT_ARC_TRANSFER_MANIFEST]);
    const file = files.get(GIT_ARC_TRANSFER_MANIFEST);
    if (!file) throw new Error(`Staged arc transfer ${transferId} has no manifest.`);
    const manifest = GitArcTransferManifestSchema.parse(JSON.parse(file.bytes.toString("utf8")));
    if (manifest.transferId !== transferId) throw new Error(`Staged arc transfer ${transferId} names another transfer.`);
    return manifest;
  }

  private async readTip(tip: string) {
    const metadata = parseMarkedMetadata<CheckpointMetadata>((await this.repository.readCommit(tip)).message, CHECKPOINT_METADATA_MARKER);
    if (metadata?.kind !== "stack" || !metadata.stackLayer) throw new Error(`Carried stack tip ${tip} is not a stack layer.`);
    return metadata;
  }

  private async isStackTip(commit: string) {
    const resolved = await this.repository.readCommitAt(commit);
    if (!resolved) return false;
    try {
      return parseMarkedMetadata<CheckpointMetadata>(resolved.identity.message, CHECKPOINT_METADATA_MARKER)?.kind === "stack";
    } catch { return false; }
  }

  private async readIncoming(commit: string) {
    const identity = await this.repository.readCommit(commit);
    const parsed = IncomingProposalSchema.safeParse(parseMarkedMetadata<unknown>(identity.message, PROPOSAL_METADATA_MARKER));
    if (!parsed.success) throw new Error(`Carried proposal ${commit} is not a pending proposal.`);
    return { metadata: parsed.data as unknown as ProposalMetadata, tree: identity.tree };
  }

  /** Makes exactly `paths` match `source` in the worktree, deleting those it lacks. */
  private async replaceWorktreePaths(source: string, paths: string[]) {
    const [present, wanted] = await Promise.all([this.repository.listWorktreePaths(paths), this.repository.listTreePaths(source, paths)]);
    const kept = new GitArcPathSet(wanted);
    await Promise.all(present.filter(value => !kept.covers(value)).map(async value => {
      await fs.rm(this.repository.resolvePath(value), { force: true });
    }));
    await this.repository.restorePaths(source, wanted);
  }
}
