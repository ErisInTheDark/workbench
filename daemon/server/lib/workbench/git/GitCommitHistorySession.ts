/*
 * Exports:
 * - default GitCommitHistorySession: one thread's resumable reshape of unpushed linear commits (oldest named commit to
 *   HEAD) into the commits a plan names: squashes, reorders, splits by path and drops, rebuilt through GitHistoryRebuild.
 *   Apply moves the branch and every arc ref in one ref transaction, recording where each old commit's change lives and
 *   each new commit's origins; dropped hunks stay in the worktree, uncommitted. Undo restores refs and arc state exactly
 *   while nothing changed them since. Apply and undo previews show what they would land before the user approves it.
 * - GitCommitHistoryOperation: the operations a session answers, each with a GitArcHistoryReport except `diff`.
 */
import { z } from "workbench-shared/schema";

import {
  gitCommitHistoryStackPlan, type GitArcHistoryReport, type GitArcHistoryStrategy, type GitCommitHistoryPlan,
} from "workbench-shared/workbench/git/git-arc-history";
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import GitArcPublishState from "./GitArcPublishState";
import { splitCommitMessage } from "./git-approval-preview";
import GitArcRegistry from "./GitArcRegistry";
import GitArcStackController from "./GitArcStackController";
import GitCheckpointStore from "./GitCheckpointStore";
import GitHistoryRebuild, { GitHistoryRebuildStateSchema, type GitHistorySource } from "./GitHistoryRebuild";
import GitObjectReadSession from "./GitObjectReadSession";
import WorkbenchGitHistoryRewriter from "./WorkbenchGitHistoryRewriter";
import { GIT_STATE_GENERATION_REF, type GitCommitIdentity } from "./WorkbenchGitRepository";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
import GitArcStateTree from "./arc-state/GitArcStateTree";
import { GIT_ARC_STATE_REF } from "./arc-state/git-arc-state-paths";
import { gitArcStateEnabled } from "./arc-state/git-arc-state-switch";

export type GitCommitHistoryOperation =
  | { operation: "start"; plan: GitCommitHistoryPlan | null; from: string | null }
  | { operation: "view" }
  | { operation: "resolve"; strategies: ReadonlyArray<{ path: string; strategy: GitArcHistoryStrategy }>; forget: readonly string[] }
  | { operation: "rewind"; step: number }
  | { operation: "replan"; plan: GitCommitHistoryPlan }
  | { operation: "diff"; commit: string }
  | { operation: "apply"; approvedHead?: string }
  | { operation: "undo"; approvedHead?: string }
  | { operation: "end" };

const EMPTY_REPORT: Omit<GitArcHistoryReport, "phase"> = {
  source: null, rebuilt: null, steps: null, unplaced: [], paused: null, layers: [], top: null, refusals: [], movedThreads: [],
  releasedClaims: [], uncommitted: [], undoable: false,
};

const sha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u);
const SessionSchema = GitHistoryRebuildStateSchema.extend({
  headRef: z.string(),
  /** HEAD when the session started; apply refuses once it moved. */
  oldHead: sha,
  /** The oldest rewritten commit's parent; null when it is a root commit. */
  baseCommit: sha.nullable(),
}).strict();
type Session = z.infer<typeof SessionSchema>;
const UndoSchema = z.object({
  version: z.literal(1),
  headRef: z.string(),
  oldHead: sha,
  newHead: sha,
  stateBefore: sha.nullable(),
  stateAfter: sha,
  /** Other refs the apply wrote, to put back. */
  refs: z.array(z.object({ ref: z.string(), before: sha.nullable(), after: sha }).strict()),
  uncommitted: z.array(z.string()),
}).strict();

function joinMessage(title: string, description: string) {
  return `${title.trim()}\n${description.trim() ? `\n${description.trim()}\n` : ""}`;
}

/** Author and committer of a commit, which new commits made from it keep, dates included. */
function actors(commit: GitCommitIdentity) {
  const { authorDate, authorEmail, authorName, committerDate, committerEmail, committerName } = commit;
  return { authorDate, authorEmail, authorName, committerDate, committerEmail, committerName };
}

export default class GitCommitHistorySession {
  private readonly rebuild: GitHistoryRebuild<Session>;
  private readonly identity: { threadId: string };

  constructor(private readonly repository: WorkbenchGitRepository, threadId: string) {
    this.identity = { threadId };
    this.rebuild = new GitHistoryRebuild(repository, {
      threadId,
      schema: SessionSchema,
      folder: "commit-history",
      words: { session: "commit history session", command: "wb git history", source: "commit", unit: "commit" },
      loadSources: async ids => await this.loadSources(ids),
    });
  }

  async run(request: GitCommitHistoryOperation): Promise<GitArcHistoryReport | string> {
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
          await this.rebuild.replan(gitCommitHistoryStackPlan(await this.resolvePlan(request.plan)));
          return await this.view();
        case "diff": return await this.rebuild.diff(request.commit);
        case "apply": return await this.apply(request.approvedHead);
        case "undo": return await this.undo(request.approvedHead);
        case "end":
          await this.rebuild.discard();
          return { ...EMPTY_REPORT, phase: "ended" };
      }
    });
  }

  // ---- start and plans ----

  private async commits(ids: readonly string[]) {
    const batch = await this.repository.readCommits([...ids]);
    return new Map(ids.map(id => {
      const commit = batch.commits.get(id);
      if (!commit) throw new Error(batch.errors.get(id) ?? `Unable to read commit ${id}.`);
      return [id, commit] as const;
    }));
  }

  private async loadSources(ids: readonly string[]) {
    const commits = await this.commits(ids);
    return new Map(await Promise.all(ids.map(async id => {
      const commit = commits.get(id)!;
      const base = commit.parents[0] ?? null;
      const source: GitHistorySource = {
        id, base, tree: commit.tree,
        paths: await this.repository.listAllChangedPaths(base ? await this.repository.resolveTree(base) : null, commit.tree),
        description: splitCommitMessage(commit.message).description,
      };
      return [id, source] as const;
    })));
  }

  /** A commit as the user named it, as its full id; a name that is no commit stays, for the plan check to report. */
  private async resolveId(id: string) {
    return await this.repository.resolveRevision(id) ?? id;
  }

  private async resolvePlan(plan: GitCommitHistoryPlan): Promise<GitCommitHistoryPlan> {
    const ids = async (list: readonly string[]) => await Promise.all(list.map(async id => await this.resolveId(id)));
    return {
      ...plan,
      ...plan.from ? { from: await this.resolveId(plan.from) } : {},
      pinned: await ids(plan.pinned),
      drop: await ids(plan.drop),
      commits: await Promise.all(plan.commits.map(async commit => Array.isArray(commit.from) ? { ...commit, from: await ids(commit.from) } : commit)),
    };
  }

  private async start(plan: GitCommitHistoryPlan | null, from: string | null) {
    await this.rebuild.requireNone();
    const fromId = plan?.from ?? from;
    if (!fromId) throw new Error("Name the oldest commit to rewrite with --from or the plan's \"from\".");
    const resolvedFrom = await this.repository.resolveRevision(fromId);
    if (!resolvedFrom) throw new Error(`${fromId} names no commit.`);
    const { commits, head, headRef } = await new WorkbenchGitHistoryRewriter(this.repository).readLinearRange([resolvedFrom]);
    await new GitArcPublishState(this.repository).requireAmendableCommit(commits[0]!.commit);
    const baseCommit = commits[0]!.metadata.parents[0] ?? null;
    const rangeIds = commits.map(({ commit }) => commit);
    await this.rebuild.begin({
      version: 1,
      headRef,
      oldHead: head,
      baseCommit,
      baseTree: await this.repository.resolveTree(baseCommit),
      oldTopTree: commits.at(-1)!.metadata.tree,
      rangeIds,
      revivedIds: [],
      plan: gitCommitHistoryStackPlan(plan ? await this.resolvePlan(plan) : {
        onConflict: "pause", pinned: [], drop: [],
        commits: commits.map(({ commit, metadata }) => ({ from: [commit], title: splitCommitMessage(metadata.message).title || commit })),
      }),
      entries: [],
      unplaced: [],
      strategies: {},
      steps: [],
      pending: null,
    });
    return await this.view();
  }

  // ---- results ----

  private async view(): Promise<GitArcHistoryReport> {
    const session = await this.rebuild.require();
    const report = await this.rebuild.view(session, { proposals: session.rangeIds.length, layers: 1 }, async layers => {
      if (!layers.length) return [];
      const blocked = await this.blockers(session, layers.at(-1)!.tree).catch((error: unknown) => error instanceof Error ? error.message : String(error));
      return blocked ? [blocked] : [];
    });
    // A branch is one line of commits, so the rebuilt layers (one per commit) read as one.
    const branch = session.headRef.replace(/^refs\/heads\//u, "");
    return {
      ...report,
      rebuilt: report.rebuilt && { proposals: report.rebuilt.proposals, layers: report.layers.length ? 1 : 0 },
      layers: report.layers.length ? [{ title: branch, proposals: report.layers.flatMap(({ proposals }) => proposals) }] : [],
    };
  }

  /** Why apply cannot land now: other threads hold files the rewrite changes, or pending amends target the range. */
  private async blockers(session: Session, newTopTree: string) {
    await new GitArcStackController(this.repository).requireHeldPathsUnchanged(this.identity, session.oldTopTree, newTopTree);
    const range = new Set(session.rangeIds);
    const store = new GitCheckpointStore(this.repository);
    const targeting: string[] = [];
    for (const entry of await new GitArcRegistry(this.repository).list()) {
      const pending = (await store.readProposalSummaries(entry.threadId, entry.proposalIds ?? [])).filter(({ status }) => status === "proposed");
      for (const { proposalId } of pending) {
        const target = (await store.readProposal(entry.threadId, proposalId)).metadata.amendTargetSha;
        if (target && range.has(target)) targeting.push(`${entry.threadId}'s ${proposalId}`);
      }
    }
    return targeting.length
      ? `Pending amend proposals target commits in the range; land or rescind them first: ${targeting.join(", ")}.`
      : null;
  }

  /**
   * What apply would land: the commits it replaces and the commits it builds, oldest first. New commits keep their
   * sources' authors and dates, so apply rebuilds exactly these commits while nothing changed.
   */
  async applyPreview() {
    return await this.rebuild.queue(async () => {
      const session = await this.rebuild.require();
      this.rebuild.requireFinished(session);
      const { newCommits, newHead } = await this.build(session);
      return { headRef: session.headRef, replaced: session.rangeIds, commits: newCommits, newHead };
    });
  }

  /** The commits the last apply made and the ones undoing it brings back, oldest first; null without an undo point. */
  async undoPreview() {
    return await this.rebuild.queue(async () => {
      const undo = await this.rebuild.readJson(".undo.json", UndoSchema.nullable(), null, "undo point");
      if (!undo) return null;
      const between = async (from: string, not: string) => (await this.repository.run(["rev-list", "--reverse", "--max-count=200", from, "--not", not, "--"]))
        .split(/\r?\n/u).filter(Boolean);
      return {
        headRef: undo.headRef, oldHead: undo.oldHead,
        replaced: await between(undo.newHead, undo.oldHead), commits: await between(undo.oldHead, undo.newHead),
      };
    });
  }

  /** Checks apply can land now and builds its commits without publishing them. */
  private async build(session: Session) {
    if (await this.repository.symbolicHead() !== session.headRef || await this.repository.currentHead() !== session.oldHead) {
      this.rebuild.rejection("HEAD moved since this session started; `end` it and start again.");
    }
    await new GitArcPublishState(this.repository).requireAmendableCommit(session.rangeIds[0]!);
    const generation = await this.repository.readRef(GIT_STATE_GENERATION_REF);
    const { layers, top } = await this.rebuild.finished(session);
    const blocked = await this.blockers(session, layers.at(-1)?.tree ?? session.baseTree);
    if (blocked) throw new GitArcRejectionError({ reason: "stackLayerInUse" }, blocked);

    const originals = await this.commits(session.rangeIds);
    const head = originals.get(session.oldHead)!;
    // One commit per entry, in order; a whole single source rebuilt exactly as it was keeps its commit.
    const built = layers.flatMap(layer => layer.proposals);
    const newCommits: string[] = [];
    let parent = session.baseCommit;
    for (const { entry: index } of built) {
      const entry = session.entries[index]!;
      const tree = session.steps[index]!.tree;
      const from = entry.sources?.[0];
      const original = from ? originals.get(from)! : null;
      const message = joinMessage(entry.title, entry.description);
      const kept = original && entry.sources!.length === 1 && !entry.paths && original.tree === tree
        && (original.parents[0] ?? null) === parent && original.message === message;
      const commit = kept ? from! : await this.repository.createCommitFromTree(tree, parent, message, actors(original ?? head));
      newCommits.push(commit);
      parent = commit;
    }
    const newHead = parent ?? session.baseCommit;
    if (!newHead) this.rebuild.rejection("Apply refuses: the plan leaves the branch without commits.");
    return { built, generation, newCommits, newHead: newHead!, top };
  }

  /** `approvedHead`: the new HEAD the user approved from `applyPreview`; apply refuses to land anything else. */
  private async apply(approvedHead?: string): Promise<GitArcHistoryReport> {
    const session = await this.rebuild.require();
    this.rebuild.requireFinished(session);
    const { built, generation, newCommits, newHead, top } = await this.build(session);
    if (approvedHead !== undefined && newHead !== approvedHead) {
      this.rebuild.rejection("The rewrite changed after it was approved; apply again to ask about the new result.");
    }
    const sources = await this.rebuild.sources(session);

    // Where each old commit's change lives, and its origins: the new commits whose entries take any of it.
    const partitions = built.map(({ entry }) => session.entries[entry]!).map(entry => entry.sources === null ? new GitArcPathSet(entry.paths!) : null);
    const holders = new Map(session.rangeIds.map(id => [id, built.flatMap(({ entry: index }, position) => {
      const entry = session.entries[index]!;
      const partition = partitions[position];
      const takes = entry.sources?.includes(id) || (partition && sources.get(id)!.paths.some(file => partition.covers(file)));
      return takes ? [position] : [];
    })] as const));
    const branchCommits = new Map<string, string>();
    const aliases = new Map<string, string>();
    const origins = new Map<string, string[]>();
    let reached = -1;
    for (const id of session.rangeIds) {
      const positions = holders.get(id)!;
      // A commit's history now sits where everything up to it has landed, which a reorder can put after its own change.
      reached = Math.max(reached, ...positions);
      const position = id === session.oldHead ? newCommits.length - 1 : reached;
      const at = position < 0 ? session.baseCommit : newCommits[position]!;
      if (at && at !== id) branchCommits.set(id, at);
      const holder = positions.length ? newCommits[positions.at(-1)!]! : null;
      if (holder && holder !== id) aliases.set(id, holder);
      for (const index of positions) if (newCommits[index] !== id) origins.set(newCommits[index]!, [...origins.get(newCommits[index]!) ?? [], id]);
    }

    const stateBefore = gitArcStateEnabled() ? await this.repository.readRef(GIT_ARC_STATE_REF) : null;
    const uncommitted = top.differing;
    const published = await new WorkbenchGitHistoryRewriter(this.repository).publish({
      branchCommits,
      expectedStateGeneration: generation,
      headRef: session.headRef,
      newHead: newHead!,
      normalizePaths: uncommitted.length ? uncommitted : null,
      oldHead: session.oldHead,
      prepare: { aliases, freezeSettledProposals: true, origins, remapCommitFacts: false },
    });
    const stateAfter = published.updates.find(({ ref }) => ref === GIT_ARC_STATE_REF)?.newValue ?? null;
    if (stateAfter) {
      await this.rebuild.writeJson(".undo.json", {
        version: 1, headRef: session.headRef, oldHead: session.oldHead, newHead: newHead!, stateBefore, stateAfter, uncommitted,
        refs: published.updates.filter(({ ref }) => ref !== session.headRef && ref !== GIT_ARC_STATE_REF)
          .map(({ newValue, oldValue, ref }) => ({ ref, before: oldValue ?? null, after: newValue })),
      } satisfies z.infer<typeof UndoSchema>);
    } else await this.rebuild.removeFile(".undo.json");
    await this.rebuild.discard();
    return {
      ...EMPTY_REPORT,
      phase: "applied",
      source: { proposals: session.rangeIds.length, layers: 1 },
      rebuilt: { proposals: newCommits.length, layers: 1 },
      uncommitted,
      undoable: Boolean(stateAfter),
    };
  }

  /** `approvedHead`: the HEAD the user approved undoing back to; undo refuses another undo point. */
  private async undo(approvedHead?: string): Promise<GitArcHistoryReport> {
    const undo = await this.rebuild.readJson(".undo.json", UndoSchema.nullable(), null, "undo point");
    if (!undo) throw new Error("This thread has no commit history apply to undo.");
    if (approvedHead !== undefined && undo.oldHead !== approvedHead) {
      this.rebuild.rejection("The undo point changed after it was approved; undo again to ask about it.");
    }
    const moved = [
      ...await this.repository.readRef(undo.headRef) === undo.newHead ? [] : [undo.headRef],
      ...await this.repository.readRef(GIT_ARC_STATE_REF) === undo.stateAfter ? [] : [GIT_ARC_STATE_REF],
      ...(await Promise.all(undo.refs.map(async ({ after, ref }) => await this.repository.readRef(ref) === after ? null : ref))).filter(ref => ref !== null),
    ];
    if (moved.length) this.rebuild.rejection(`Undo refuses: these refs changed since the apply: ${moved.join(", ")}.`);
    const transaction = await GitArcStateTransaction.forOperation(this.repository);
    const before = undo.stateBefore ? await (async () => {
      const [tree] = await GitObjectReadSession.read(this.repository.root, [`${undo.stateBefore}^{tree}`], "info");
      if (!tree) throw new Error("The undo point expired: its recorded state is gone.");
      return new GitArcStateTree(this.repository.root, undo.stateBefore, tree.objectId);
    })() : new GitArcStateTree(this.repository.root, null, null);
    await transaction.restoreState(before);
    const state = await transaction.commit("commit history undo");
    const updates = [
      { ref: undo.headRef, newValue: undo.oldHead, oldValue: undo.newHead },
      ...undo.refs.flatMap(({ after, before: value, ref }) => value ? [{ ref, newValue: value, oldValue: after }] : []),
      ...state ? [state] : [],
    ];
    const deletes = undo.refs.flatMap(({ after, before: value, ref }) => value ? [] : [{ ref, oldValue: after }]);
    if (undo.uncommitted.length) {
      await this.repository.publishRefsAfterIndexNormalization({ deletes, indexCommit: undo.oldHead, paths: undo.uncommitted, updates });
    } else await this.repository.updateRefs(updates, deletes);
    await this.rebuild.removeFile(".undo.json");
    return { ...EMPTY_REPORT, phase: "undone" };
  }
}
