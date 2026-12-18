/*
 * Exports:
 * - default GitArcHistorySession: one thread's resumable rewrite of its own sealed stack into the shape a plan names,
 *   rebuilt through GitHistoryRebuild; applies atomically through GitArcStackPublication with an exact undo until
 *   anything builds on the result. Never touches the worktree or index.
 * - GitArcHistoryOperation: the operations a session answers, each with a GitArcHistoryReport except `diff`.
 * - gitArcHistoryOperation: the operation an `arcHistory` request names.
 */
import { randomUUID } from "node:crypto";
import { z } from "workbench-shared/schema";

import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import type { GitCheckpointRequest } from "workbench-shared/workbench/git/checkpoint-contracts";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import type { GitArcHistoryPlan, GitArcHistoryReport, GitArcHistoryStrategy } from "workbench-shared/workbench/git/git-arc-history";
import type { GitArcStackedProposal } from "workbench-shared/workbench/git/git-arc-receipts";
import { normalizeThreadId, type CheckpointMetadata } from "workbench-shared/workbench/git/git-arc-storage";
import GitArcRegistry, { getGitArcLiveClaimPaths, type GitArcRegistryEntry } from "./GitArcRegistry";
import GitArcStackController, { type GitArcStackLayer } from "./GitArcStackController";
import GitArcStackPublication, { type GitArcStackPublishedProposal, type GitArcStackRetiredProposal } from "./GitArcStackPublication";
import GitCheckpointStore, { type StoredProposal } from "./GitCheckpointStore";
import GitHistoryRebuild, { GitHistoryRebuildStateSchema, type GitHistoryBuiltEntry, type GitHistoryBuiltLayer } from "./GitHistoryRebuild";
import GitObjectReadSession from "./GitObjectReadSession";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";
import { passthroughGitArcThreadIdentityResolver, type GitArcThreadIdentityResolver } from "./git-arc-thread-identity";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
import GitArcStateTree from "./arc-state/GitArcStateTree";
import { GIT_ARC_STATE_REF, threadStatePath } from "./arc-state/git-arc-state-paths";
import { readGitArcStateRegistryRow } from "./arc-state/git-arc-state-registry-rows";
import { gitArcStateEnabled } from "./arc-state/git-arc-state-switch";

export type GitArcHistoryOperation =
  | { operation: "start"; plan: GitArcHistoryPlan | null; from: string | null }
  | { operation: "view" }
  | { operation: "resolve"; strategies: ReadonlyArray<{ path: string; strategy: GitArcHistoryStrategy }>; forget: readonly string[] }
  | { operation: "rewind"; step: number }
  | { operation: "replan"; plan: GitArcHistoryPlan }
  | { operation: "diff"; proposal: string }
  | { operation: "apply" }
  | { operation: "undo" }
  | { operation: "end" };

/** The session operation a history request names; the request schema guarantees each operation's fields. */
export function gitArcHistoryOperation(input: Extract<GitCheckpointRequest, { action: "arcHistory" }>): GitArcHistoryOperation {
  switch (input.operation) {
    case "start": return { operation: "start", plan: input.plan ?? null, from: input.from ?? null };
    case "resolve": return { operation: "resolve", strategies: input.strategies, forget: input.forget };
    case "rewind": return { operation: "rewind", step: input.step! };
    case "replan": return { operation: "replan", plan: input.plan! };
    case "diff": return { operation: "diff", proposal: input.proposal! };
    default: return { operation: input.operation };
  }
}

const EMPTY_REPORT: Omit<GitArcHistoryReport, "phase"> = {
  source: null, rebuilt: null, steps: null, unplaced: [], paused: null, layers: [], top: null, refusals: [], movedThreads: [],
  releasedClaims: [], uncommitted: [], undoable: false,
};

const sha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u);
const SessionSchema = GitHistoryRebuildStateSchema.extend({
  /** The owner's stack tip when the session started; apply refuses once it moved. */
  stackTip: sha,
  baseCommit: sha.nullable(),
  oldTop: sha,
  rangeTips: z.array(sha),
}).strict();
type Session = z.infer<typeof SessionSchema>;
const UndoSchema = z.object({
  version: z.literal(1),
  before: sha,
  after: sha,
  /** The owner first, then every thread whose tips the apply moved. */
  threads: z.array(z.string()),
  aliases: z.array(z.string()),
  appliedTip: sha,
}).strict();
type Undo = z.infer<typeof UndoSchema>;

export default class GitArcHistorySession {
  private readonly store: GitCheckpointStore;
  private readonly identity: { threadId: string };
  private readonly rebuild: GitHistoryRebuild<Session>;

  constructor(
    private readonly repository: WorkbenchGitRepository,
    threadId: string,
    private readonly resolveThreadIdentity: GitArcThreadIdentityResolver = passthroughGitArcThreadIdentityResolver,
  ) {
    this.identity = { threadId };
    this.store = new GitCheckpointStore(repository);
    this.rebuild = new GitHistoryRebuild(repository, {
      threadId,
      schema: SessionSchema,
      folder: "arc-history",
      words: { session: "stack history session", command: "wb git arc history", source: "sealed proposal", unit: "proposal" },
      loadSources: async ids => new Map(await Promise.all(ids.map(async id => {
        const proposal = await this.store.readProposal(this.identity.threadId, id);
        return [id, {
          id, base: proposal.metadata.baseCommit, tree: proposal.tree, paths: proposal.metadata.paths, description: proposal.metadata.description,
        }] as const;
      }))),
      revivable: async (plan, range) => await this.revivable(plan, range),
    });
  }

  /** A report for every operation but `diff`, which answers a unified diff; one thread's operations never interleave. */
  async run(request: GitArcHistoryOperation): Promise<GitArcHistoryReport | string> {
    return await this.rebuild.queue(async () => {
      switch (request.operation) {
        case "start": return await this.start(request.plan, request.from);
        case "view": return await this.view();
        case "resolve":
          await this.rebuild.resolve(request.strategies, request.forget);
          return await this.view();
        case "rewind":
          await this.rebuild.rewind(request.step);
          return await this.view();
        case "replan":
          await this.rebuild.replan(request.plan);
          return await this.view();
        case "diff": return await this.rebuild.diff(request.proposal);
        case "apply": return await this.apply();
        case "undo": return await this.undo();
        case "end":
          await this.rebuild.discard();
          return { ...EMPTY_REPORT, phase: "ended" };
      }
    });
  }

  // ---- start and plans ----

  private async start(plan: GitArcHistoryPlan | null, from: string | null) {
    await this.rebuild.requireNone();
    const registry = new GitArcRegistry(this.repository, this.resolveThreadIdentity);
    const entry = await registry.find(this.identity);
    if (!entry?.stackTip) throw new GitArcRejectionError({ reason: "noOwnStackLayer" });
    const stack = new GitArcStackController(this.repository, this.resolveThreadIdentity);
    const chain = await stack.readChain(entry.stackTip);
    const owner = normalizeThreadId(this.identity.threadId);
    const own = (layer: GitArcStackLayer) => normalizeThreadId(layer.layer.threadId) === owner;
    const lowestOwn = chain.findIndex(own);
    if (lowestOwn < 0 || !own(chain.at(-1)!)) throw new GitArcRejectionError({ reason: "noOwnStackLayer" });
    const fromId = plan?.from ?? from;
    let startIndex = lowestOwn;
    if (fromId) {
      startIndex = chain.findIndex(layer => layer.layer.proposalIds.includes(fromId));
      if (startIndex < 0) this.rebuild.rejection(`Proposal ${fromId} is not sealed in this thread's stack.`);
    }
    const range = chain.slice(startIndex);
    if (range.some(layer => !own(layer))) this.rebuild.rejection("The range holds a layer this thread inherited; start above it.");
    const baseCommit = range[0]!.parent;
    await this.rebuild.begin({
      version: 1,
      stackTip: entry.stackTip,
      baseCommit,
      baseTree: await this.repository.resolveTree(baseCommit),
      oldTop: range.at(-1)!.tipCommit,
      oldTopTree: await this.repository.resolveTree(range.at(-1)!.tipCommit),
      rangeTips: range.map(({ tipCommit }) => tipCommit),
      rangeIds: range.flatMap(({ layer }) => layer.proposalIds),
      revivedIds: [],
      plan: plan ?? this.currentShape(range),
      entries: [],
      unplaced: [],
      strategies: {},
      steps: [],
      pending: null,
    });
    return await this.view();
  }

  /** The stack as it stands, so a session without a plan rewrites only what replan or strategies change. */
  private currentShape(range: readonly GitArcStackLayer[]): GitArcHistoryPlan {
    return {
      onConflict: "pause",
      pinned: [],
      drop: [],
      layers: range.map(({ layer }) => ({
        title: layer.title,
        proposals: layer.proposalIds.map(id => {
          const stacked = layer.proposals?.find(({ proposalId }) => proposalId === id);
          return { from: [id], title: stacked?.title ?? id, description: stacked?.description ?? "" };
        }),
      })),
    };
  }

  private async unsealedPending(entry: GitArcRegistryEntry, chain: readonly GitArcStackLayer[]) {
    const sealed = new Set(chain.flatMap(({ layer }) => layer.proposalIds));
    const ids = (entry.proposalIds ?? []).filter(id => !sealed.has(id));
    const summaries = await this.store.readProposalSummaries(this.identity.threadId, ids);
    return summaries.filter(({ status }) => status === "proposed").map(({ proposalId }) => proposalId);
  }

  private async proposals(session: Session) {
    const ids = [...session.rangeIds, ...session.revivedIds];
    return await GitObjectReadSession.memo(`arc-history-proposals:${this.repository.root}:${session.oldTop}:${session.revivedIds.join(",")}`, async () => (
      new Map(await Promise.all(ids.map(async id => [id, await this.store.readProposal(this.identity.threadId, id)] as const)))
    ));
  }

  /**
   * Plan sources outside the range that are the owner's superseded or rescinded proposals: their own change comes back,
   * which restores a proposal an earlier rewrite folded away (placed before the proposal that absorbed it, both sides
   * then made the same change, so the later one merges cleanly without it).
   */
  private async revivable(plan: GitArcHistoryPlan, range: ReadonlySet<string>) {
    const outside = [...new Set(plan.layers.flatMap(layer => layer.proposals.flatMap(({ from }) => Array.isArray(from) ? from : [])))]
      .filter(id => !range.has(id));
    const revived: string[] = [];
    for (const id of outside) {
      const proposal = await this.store.readProposal(this.identity.threadId, id).catch(() => null);
      if (proposal && (proposal.metadata.status === "superseded" || proposal.metadata.status === "rescinded")) revived.push(id);
    }
    return revived;
  }

  // ---- results ----

  private async view(): Promise<GitArcHistoryReport> {
    const session = await this.rebuild.require();
    return await this.rebuild.view(session, { proposals: session.rangeIds.length, layers: session.rangeTips.length }, async layers => {
      const blocked = await this.foreignBlockers(session, layers).catch((error: unknown) => error instanceof Error ? error.message : String(error));
      return [...this.overlaps(layers, session).map(problem => `${problem}; move them to separate layers or merge them`), ...blocked ? [blocked] : []];
    });
  }

  private overlaps(layers: readonly GitHistoryBuiltLayer[], session: Session) {
    const problems: string[] = [];
    for (const layer of layers) {
      const owners = new Map<string, number>();
      for (const { entry, paths } of layer.proposals) {
        for (const file of paths) {
          const other = owners.get(file);
          if (other !== undefined) problems.push(`"${session.entries[other]!.title}" and "${session.entries[entry]!.title}" both change ${file} in layer "${layer.title}"`);
          else owners.set(file, entry);
        }
      }
    }
    return problems;
  }

  /** Other threads built on a layer inside the range, or holding files the rewrite changes. */
  private async foreignBlockers(session: Session, layers: readonly GitHistoryBuiltLayer[]) {
    const registry = new GitArcRegistry(this.repository, this.resolveThreadIdentity);
    const inner = new Set(session.rangeTips.slice(0, -1));
    const owner = normalizeThreadId(this.identity.threadId);
    const onInner = (await registry.list()).filter(row => normalizeThreadId(row.threadId) !== owner && row.stackTip && inner.has(row.stackTip));
    if (onInner.length) return `Threads build on a layer inside the range, so apply would strand them: ${onInner.map(({ threadId }) => threadId).join(", ")}.`;
    if (!layers.length) return null;
    // Threads on the old top move to the new one, so the files they hold must read the same in its tree.
    await new GitArcStackController(this.repository, this.resolveThreadIdentity)
      .requireForeignPathsUnchanged(this.identity, new Map([[session.oldTop, layers.at(-1)!.tree]]));
    return null;
  }

  private async apply(): Promise<GitArcHistoryReport> {
    const session = await this.rebuild.require();
    this.rebuild.requireFinished(session);
    const registry = new GitArcRegistry(this.repository, this.resolveThreadIdentity);
    const entry = await registry.find(this.identity);
    if (!entry || entry.stackTip !== session.stackTip) {
      throw new GitArcRejectionError({ reason: "invalidRestackTarget" }, "The stack moved since this session started; `end` it and start again.");
    }
    const { layers, top } = await this.rebuild.finished(session);
    const overlaps = this.overlaps(layers, session);
    if (overlaps.length) this.rebuild.rejection(`Apply refuses until these move to separate layers or merge:\n${overlaps.map(problem => `  ${problem}`).join("\n")}`);
    const blocked = await this.foreignBlockers(session, layers);
    if (blocked) throw new GitArcRejectionError({ reason: "stackLayerInUse" }, blocked);
    const proposals = await this.proposals(session);
    const owner = normalizeThreadId(this.identity.threadId);
    const moved = (await registry.list()).filter(row => normalizeThreadId(row.threadId) !== owner && row.stackTip === session.oldTop).map(({ threadId }) => threadId);
    const stateBefore = gitArcStateEnabled() ? await this.repository.readRef(GIT_ARC_STATE_REF) : null;

    // Layers in order, each on the one below; proposals carry their layer's parent as base.
    const layerUpdates = [];
    const tips = new Set<string>();
    const rebuilt: GitArcStackPublishedProposal[] = [];
    const idOfEntry = new Map<number, string>();
    const superseding = new Map<string, string>();
    const touched = new Set<string>();
    let parent = session.baseCommit;
    const sealedAt = new Date().toISOString();
    const allTotals = await this.rebuild.changeTotals(layers);
    for (const layer of layers) {
      const stacked: GitArcStackedProposal[] = [];
      const planned: Array<{ id: string; keep: boolean; proposal: GitHistoryBuiltEntry; template: StoredProposal }> = [];
      for (const proposal of layer.proposals) {
        const planEntry = session.entries[proposal.entry]!;
        const sources = planEntry.sources ?? [];
        const template = proposals.get(sources[0] ?? session.rangeIds[0]!)!;
        const keep = sources.length === 1 && !planEntry.paths && !session.revivedIds.includes(sources[0]!) && template.metadata.title === planEntry.title
          && template.metadata.description === planEntry.description && !superseding.has(sources[0]!);
        const id = keep ? template.metadata.proposalId : randomUUID();
        idOfEntry.set(proposal.entry, id);
        for (const source of sources) if (!superseding.has(source)) superseding.set(source, id);
        planned.push({ id, keep, proposal, template });
        stacked.push({ changes: allTotals.get(proposal)!, description: planEntry.description, proposalId: id, title: planEntry.title });
      }
      const metadata: CheckpointMetadata = {
        amendedFrom: null,
        kind: "stack",
        scopePaths: [...new Set(layer.proposals.flatMap(({ paths }) => paths))].sort(),
        stackLayer: { layerId: randomUUID(), proposalIds: stacked.map(({ proposalId }) => proposalId), proposals: stacked, sealedAt, threadId: entry.threadId, title: layer.title },
        version: 3,
      };
      const prepared = await this.store.prepareCheckpoint(this.identity.threadId, layer.tree, parent, metadata);
      layerUpdates.push(prepared.update);
      tips.add(prepared.checkpointCommit);
      for (const { id, keep, proposal, template } of planned) {
        const planEntry = session.entries[proposal.entry]!;
        const first = superseding.get(planEntry.sources?.[0] ?? "") === id && (planEntry.sources?.length ?? 0) > 0;
        rebuilt.push({
          base: parent, livePaths: proposal.paths, newId: keep ? null : id, paths: proposal.paths, proposal: template, tree: proposal.tree,
          message: { description: planEntry.description, title: planEntry.title },
          supersedesOriginal: first,
        });
        touched.add(template.metadata.proposalId);
      }
      parent = prepared.checkpointCommit;
    }
    const newTop = parent;
    const rebuiltCount = rebuilt.length;
    // Unsealed pending proposals stay above the stack, rebased onto the new top: they change only their own paths.
    const chain = await new GitArcStackController(this.repository, this.resolveThreadIdentity).readChain(entry.stackTip);
    const topTree = layers.at(-1)?.tree ?? session.baseTree;
    const changedBelow = new GitArcPathSet(top.differing);
    for (const id of await this.unsealedPending(entry, chain)) {
      const proposal = await this.store.readProposal(this.identity.threadId, id);
      if (proposal.metadata.messageOnly) continue;
      const touchedBelow = proposal.metadata.paths.filter(file => changedBelow.overlaps(file));
      if (touchedBelow.length) this.rebuild.rejection(`Pending proposal ${id} changes ${touchedBelow.join(", ")}, which the dropped work changes beneath it; stack, drop or rescind it first.`);
      rebuilt.push({
        base: newTop, livePaths: proposal.metadata.livePaths, newId: null, paths: proposal.metadata.paths, proposal,
        tree: await this.repository.writeTreeWithPathsFromSource(topTree, proposal.tree, proposal.metadata.paths),
      });
      touched.add(id);
    }
    const keptIds = new Set(rebuilt.filter(({ newId }) => !newId).map(({ proposal }) => proposal.metadata.proposalId));
    const supersededByTemplate = new Set(rebuilt.filter(({ newId, supersedesOriginal }) => newId && supersedesOriginal !== false).map(({ proposal }) => proposal.metadata.proposalId));
    const retired: GitArcStackRetiredProposal[] = [
      ...session.plan.drop.map(id => ({ proposal: proposals.get(id)!, status: "rescinded" as const })),
      ...[...superseding].filter(([source]) => !keptIds.has(source) && !supersededByTemplate.has(source))
        .map(([source, by]) => ({ proposal: proposals.get(source)!, status: "superseded" as const, supersededByProposalId: by })),
    ];
    const tipRefs = await this.store.checkpointRefsFor(this.identity.threadId, session.rangeTips);
    const layerDeletes = session.rangeTips.map(tip => {
      const ref = tipRefs.get(tip);
      if (!ref) throw new Error(`The stack layer ${tip} is no longer in this thread's checkpoint timeline; \`end\` the session and start again.`);
      return { oldValue: tip, ref };
    });
    const mapIds = (ids: readonly string[]) => [...new Set(ids.flatMap(id => session.plan.drop.includes(id) ? [] : [superseding.get(id) ?? id]))];
    const proposalIds = mapIds(entry.proposalIds ?? []);
    for (const id of idOfEntry.values()) if (!proposalIds.includes(id)) proposalIds.push(id);
    const dropped = session.plan.drop.flatMap(id => proposals.get(id)!.metadata.paths);
    const guards = new GitArcPathSet(getGitArcLiveClaimPaths(entry));
    const releasedClaims = [...new Set(dropped)].filter(file => guards.covers(file)).sort();
    const { applied, commits } = await new GitArcStackPublication(this.repository, this.resolveThreadIdentity).publish({
      entry,
      identity: this.identity,
      layers: {
        commits: new Map([[session.oldTop, newTop!]]),
        deletes: layerDeletes,
        replacedRefs: [...layerDeletes.map(({ ref }) => ref), ...layerUpdates.map(({ ref }) => ref)],
        tips,
        updates: layerUpdates,
      },
      mapProposalIds: mapIds,
      proposalIds,
      rebuilt,
      releasedClaims,
      retired,
      stackTip: newTop,
      touched,
    });
    const stateAfter = applied.find(({ ref }) => ref === GIT_ARC_STATE_REF)?.newValue ?? null;
    if (stateBefore && stateAfter) {
      await this.rebuild.writeJson(".undo.json", {
        version: 1, before: stateBefore, after: stateAfter, threads: [this.identity.threadId, ...moved], aliases: [...commits.keys()], appliedTip: newTop!,
      } satisfies Undo);
    } else await this.rebuild.removeFile(".undo.json");
    await this.rebuild.discard();
    return {
      ...EMPTY_REPORT,
      phase: "applied",
      source: { proposals: session.rangeIds.length, layers: session.rangeTips.length },
      rebuilt: { proposals: rebuiltCount, layers: layers.length },
      movedThreads: moved,
      releasedClaims,
      undoable: Boolean(stateBefore && stateAfter),
    };
  }

  private async undo(): Promise<GitArcHistoryReport> {
    const undo = await this.rebuild.readJson(".undo.json", UndoSchema.nullable(), null, "undo point");
    if (!undo) throw new Error("This thread has no stack history apply to undo.");
    if (!gitArcStateEnabled()) throw new Error("Undo needs Git arc state storage.");
    const transaction = await GitArcStateTransaction.forOperation(this.repository);
    const current = transaction.view;
    const treeOf = async (commit: string) => {
      const [tree] = await GitObjectReadSession.read(this.repository.root, [`${commit}^{tree}`], "info");
      if (!tree) throw new Error("The undo point expired: its recorded state is gone.");
      return new GitArcStateTree(this.repository.root, commit, tree.objectId);
    };
    const [before, after] = await Promise.all([treeOf(undo.before), treeOf(undo.after)]);
    const changed: string[] = [];
    for (const threadId of undo.threads) {
      const [now, then] = await Promise.all([current.node(threadStatePath(threadId)), after.node(threadStatePath(threadId))]);
      if (now?.id !== then?.id) changed.push(threadId);
    }
    if (changed.length) {
      throw new GitArcRejectionError({ reason: "stackLayerInUse" }, `Undo refuses: these threads changed since the apply: ${changed.join(", ")}.`);
    }
    for (const threadId of undo.threads) {
      if (!await readGitArcStateRegistryRow(before, threadId) && !await readGitArcStateRegistryRow(after, threadId)) continue;
      await transaction.restoreThread(threadId, before);
    }
    if (undo.aliases.length) {
      await transaction.setAliases(new Map(await Promise.all(undo.aliases.map(async alias => [alias, await before.alias(alias)] as const))));
    }
    const update = await transaction.commit("arc history undo");
    if (update) await this.repository.updateRefs([update]);
    await this.rebuild.removeFile(".undo.json");
    return { ...EMPTY_REPORT, phase: "undone", movedThreads: undo.threads.slice(1) };
  }
}
