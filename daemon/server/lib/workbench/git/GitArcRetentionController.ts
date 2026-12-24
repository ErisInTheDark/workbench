/*
 * Exports:
 * - default GitArcRetentionController: expire one resolved thread's refs (with Git arc state on, its state node, cutting
 *   the state's history) only after rechecking all actionable work; drop live threads' durably committed proposals; and
 *   as a thread writes a plan, trim its finished arcs' checkpoints that nothing still names.
 * - GitArcRetentionResult: exact thread-namespace cleanup result.
 */
import { commitTokens, readArcCommitDigests, type ArcCommitDigest } from "./git-arc-commit-digests";
import GitArcRegistry, { getGitArcLiveClaimPaths } from "./GitArcRegistry";
import GitArcStackController from "./GitArcStackController";
import GitCheckpointStore from "./GitCheckpointStore";
import GitObjectReadSession from "./GitObjectReadSession";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
import { threadStatePath } from "./arc-state/git-arc-state-paths";
import { parseVirtualArcRef } from "./arc-state/git-arc-state-refs";
import { gitArcStateEnabled } from "./arc-state/git-arc-state-switch";
import {
  checkpointNamespace,
  LEGACY_GIT_ARC_AGENT_REFS,
  normalizeThreadId,
} from "workbench-shared/workbench/git/git-arc-storage";
import {
  passthroughGitArcThreadIdentityResolver,
  type GitArcThreadIdentityResolver,
} from "./git-arc-thread-identity";

export interface GitArcRetentionResult {
  prunedRefCount: number;
  registryEntryRemoved: boolean;
}

const FINISHED_ARC_RETENTION_MS = 24 * 60 * 60 * 1_000;
/** Checkpoints one plan write trims at most, so a long-untrimmed thread's backlog spreads over its next writes. */
const TRIM_LIMIT = 500;
const BLOB_READ_CHUNK = 512;
const LAST_SEGMENT = /([^/]+)$/u;

/** Every entry under `paths` of a state tree, from one Git listing. */
async function listStateTree(repository: WorkbenchGitRepository, tree: string, paths: readonly string[]) {
  const entries: Array<{ id: string; statePath: string; type: string }> = [];
  for (const record of (await repository.run(["ls-tree", "-r", "-z", tree, "--", ...paths])).split("\0")) {
    await GitObjectReadSession.yieldSlice();
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [, type, id] = record.slice(0, tab).split(" ");
    if (type && id) entries.push({ id, statePath: record.slice(tab + 1), type });
  }
  return entries;
}

/** Each blob's text in order; unreadable ones are empty. */
async function readBlobTexts(repository: WorkbenchGitRepository, blobs: readonly string[]) {
  const texts: string[] = [];
  for (let start = 0; start < blobs.length; start += BLOB_READ_CHUNK) {
    for (const object of await GitObjectReadSession.read(repository.root, blobs.slice(start, start + BLOB_READ_CHUNK))) {
      await GitObjectReadSession.yieldSlice();
      texts.push(object?.contents?.toString("utf8") ?? "");
    }
  }
  return texts;
}

/** Provider-keyed refs the storage conversion left under the thread's own id: shadowed duplicates of what it moved. */
function isLegacyRefOf(ref: string, threadId: string) {
  const segments = ref.slice(LEGACY_GIT_ARC_AGENT_REFS.length + 1).split("/");
  return segments[0] === threadId || segments[1] === threadId;
}

export default class GitArcRetentionController {
  constructor(
    private readonly resolveThreadIdentity: GitArcThreadIdentityResolver = passthroughGitArcThreadIdentityResolver,
  ) {}

  async canPruneThread({
    cwd, durableProposalIds, threadId,
  }: { cwd: string; durableProposalIds: readonly string[]; threadId: string }) {
    const repository = await WorkbenchGitRepository.tryOpen(cwd);
    if (!repository) return true;
    const registry = new GitArcRegistry(repository, this.resolveThreadIdentity);
    const entry = await registry.find({ threadId });
    return !await this.hasActionableState(repository, threadId, entry)
      && await this.hasDurableCommitCoverage(repository, threadId, durableProposalIds);
  }

  async pruneThread({
    cwd,
    durableProposalIds,
    threadId,
  }: {
    cwd: string;
    durableProposalIds: readonly string[];
    threadId: string;
  }): Promise<GitArcRetentionResult> {
    // One read scope, so the registry release and the thread's removal stage one state.
    return await GitObjectReadSession.run(async () => await this.#pruneThread({ cwd, durableProposalIds, threadId }));
  }

  async #pruneThread({
    cwd,
    durableProposalIds,
    threadId,
  }: {
    cwd: string;
    durableProposalIds: readonly string[];
    threadId: string;
  }): Promise<GitArcRetentionResult> {
    const repository = await WorkbenchGitRepository.tryOpen(cwd);
    if (!repository) return { prunedRefCount: 0, registryEntryRemoved: false };
    const identity = await this.resolveThreadIdentity({ repositoryRoot: repository.root, threadId });
    if (!identity) throw new Error("The Git arc owner identity is unavailable.");
    const registry = new GitArcRegistry(repository, this.resolveThreadIdentity);
    const entry = await registry.find({ threadId });
    if (await this.hasActionableState(repository, threadId, entry)) {
      throw new Error("Git arc history cannot expire while the thread owns actionable work.");
    }
    if (!await this.hasDurableCommitCoverage(repository, threadId, durableProposalIds)) {
      throw new Error("Git arc history cannot expire before every accepted commit has durable thread ownership.");
    }
    const storageId = normalizeThreadId(identity.threadId);
    // Only the thread's own namespace; Git matches the prefix up to a slash, never a longer thread id.
    const refs = [
      ...await repository.listRefsWithValues(checkpointNamespace(storageId).replace(/\/checkpoints$/u, "")),
      ...(await repository.listRefsWithValues(LEGACY_GIT_ARC_AGENT_REFS)).filter(({ ref }) => isLegacyRefOf(ref, storageId)),
    ];
    const registryMutation = await registry.prepareRelease(
      { threadId },
      entry ? { expectedCheckpointCommit: entry.checkpointCommit } : undefined,
    );
    if (gitArcStateEnabled()) {
      // One subtree removal instead of one edit per ref; the expiry also starts the state's history afresh.
      const transaction = await GitArcStateTransaction.forOperation(repository);
      await transaction.deleteThread(storageId);
      transaction.cutHistory();
      await repository.updateRefs([], refs.filter(({ ref }) => !parseVirtualArcRef(ref)).map(({ ref, value }) => ({ oldValue: value, ref })));
    } else {
      await repository.updateRefs(
        registryMutation?.updates ?? [],
        refs.map(({ ref, value }) => ({ oldValue: value, ref })),
      );
    }
    return {
      prunedRefCount: refs.length,
      registryEntryRemoved: Boolean(registryMutation?.updates.length),
    };
  }

  /** With Git arc state on, drops one repository's live threads' landed proposals (see `#pruneLandedProposals`). */
  async pruneLandedProposals({ cwd, threads }: {
    cwd: string;
    threads: ReadonlyArray<{ durableProposalIds: readonly string[]; threadId: string }>;
  }): Promise<number> {
    if (!gitArcStateEnabled()) return 0;
    let pruned = 0;
    for (const thread of threads) pruned += await this.#pruneLandedProposals({ cwd, ...thread });
    return pruned;
  }

  /**
   * Runs as a live thread writes a plan, the moment its previous arc finishes, and reads only that thread's state. A
   * checkpoint leaves its timeline once a plan newer than it is a day old, oldest first and at most TRIM_LIMIT per
   * write, with its outcome and the aliases resolving to it, unless anything still needs it: any id-shaped text the
   * thread's own or shared state holds (as object maintenance counts names), a kept checkpoint's parents, message or
   * outcome, or an amend lineage from a kept checkpoint through it to its arc's plan or another kept checkpoint, so
   * walks from kept checkpoints never meet a gap.
   */
  async trimFinishedArcs({ now = Date.now(), repository, threadId }: {
    now?: number; repository: WorkbenchGitRepository; threadId: string;
  }): Promise<number> {
    if (!gitArcStateEnabled()) return 0;
    return await GitObjectReadSession.run(async () => {
      const storageId = normalizeThreadId((await this.resolveThreadIdentity({ repositoryRoot: repository.root, threadId }))?.threadId ?? threadId);
      const transaction = await GitArcStateTransaction.forOperation(repository);
      const tree = transaction.view.tree;
      if (!tree) return 0;
      const timelinePrefix = `${threadStatePath(storageId, "checkpoints")}/`;
      const outcomesPrefix = `${threadStatePath(storageId, "outcomes")}/`;
      const timeline = new Set<string>();
      const outcomes = new Map<string, string>();
      const named = new Set<string>();
      const namingBlobs: string[] = [];
      for (const { id, statePath, type } of await listStateTree(repository, tree, [threadStatePath(storageId), "layers"])) {
        if (statePath.startsWith(timelinePrefix)) {
          if (type === "commit") timeline.add(id);
        } else if (statePath.startsWith(outcomesPrefix)) {
          if (type === "blob") outcomes.set(LAST_SEGMENT.exec(statePath)![1]!, id);
        } else {
          for (const token of commitTokens(statePath)) named.add(token);
          if (type === "commit") named.add(id);
          else if (type === "blob") namingBlobs.push(id);
        }
      }
      for (const text of await readBlobTexts(repository, namingBlobs)) for (const token of commitTokens(text)) named.add(token);
      // Other threads name this one's checkpoints only through their entries (an inherited stack tip, a transfer).
      for (const entry of await new GitArcRegistry(repository, this.resolveThreadIdentity).list()) {
        for (const token of commitTokens(JSON.stringify(entry))) named.add(token);
      }

      // Stack seals start fresh amend chains, so a thread's timeline is many lineages; every one is judged here.
      const { digests } = await readArcCommitDigests(repository, timeline);
      const plans = [...timeline].flatMap(commit => digests.get(commit)?.kind === "plan" ? [digests.get(commit)!.committedAt] : [])
        .sort((left, right) => left - right);
      const candidates = new Set<string>();
      for (const commit of timeline) {
        const committedAt = digests.get(commit)?.committedAt;
        if (committedAt === undefined || named.has(commit)) continue;
        const nextArc = plans.find(planAt => planAt > committedAt);
        if (nextArc !== undefined && now - nextArc >= FINISHED_ARC_RETENTION_MS) candidates.add(commit);
      }
      const kept = new Set([...timeline].filter(commit => !candidates.has(commit)));
      const pending = [...kept];
      const keep = (commit: string) => {
        if (!candidates.has(commit) || kept.has(commit)) return;
        kept.add(commit);
        pending.push(commit);
      };
      const walked = new Set<string>();
      for (let changed = true; changed;) {
        while (pending.length) {
          await GitObjectReadSession.yieldSlice();
          const commit = pending.pop()!;
          const digest = digests.get(commit);
          for (const id of digest?.parents ?? []) keep(id);
          for (const id of digest?.tokens ?? []) if (id !== digest?.amendedFrom) keep(id);
          const outcome = outcomes.get(commit);
          if (outcome) for (const text of await readBlobTexts(repository, [outcome])) for (const id of commitTokens(text)) keep(id);
        }
        changed = false;
        for (const start of kept) {
          if (walked.has(start)) continue;
          await GitObjectReadSession.yieldSlice();
          // A walk inside an arc reaches its plan or root, as accepted-outcome walks do; from a plan it only ever
          // crosses into older arcs, so that run stays only when it leads to another kept checkpoint.
          const withinArc = digests.get(start)?.kind !== "plan";
          const run: string[] = [];
          let reachesKept = false;
          let cursor = digests.get(start)?.amendedFrom ?? null;
          while (cursor && candidates.has(cursor) && !kept.has(cursor)) {
            run.push(cursor);
            const digest: ArcCommitDigest | undefined = digests.get(cursor);
            if (withinArc && digest && (digest.kind === "plan" || !digest.amendedFrom)) {
              reachesKept = true;
              break;
            }
            cursor = digest?.amendedFrom ?? null;
          }
          reachesKept ||= Boolean(cursor && kept.has(cursor));
          if (!run.length || reachesKept) walked.add(start);
          if (run.length && reachesKept) {
            for (const commit of run) keep(commit);
            changed = true;
          }
        }
      }
      const pruned = [...candidates].filter(commit => !kept.has(commit))
        .sort((left, right) => digests.get(left)!.committedAt - digests.get(right)!.committedAt)
        .slice(0, TRIM_LIMIT);
      if (!pruned.length) return 0;
      const prunedCommits = new Set(pruned);
      await transaction.setTimeline(
        pruned.map(commit => ({ commit, present: false, threadId: storageId })),
        pruned.flatMap(commit => outcomes.has(commit) ? [{ blob: null, sourceCheckpoint: commit, threadId: storageId }] : []),
      );
      const aliases = (await listStateTree(repository, tree, ["rewrites"])).filter(({ type }) => type === "blob");
      const targets = await readBlobTexts(repository, aliases.map(({ id }) => id));
      const dropped = aliases.flatMap(({ statePath }, index) => (
        prunedCommits.has(targets[index]?.trim() ?? "") ? [LAST_SEGMENT.exec(statePath)![1]!] : []
      ));
      if (dropped.length) await transaction.setAliases(new Map(dropped.map(from => [from, null])));
      await repository.updateRefs([]);
      return pruned.length;
    });
  }

  /**
   * Drops a live thread's committed proposals whose commits SQLite already holds durably, so the state keeps only
   * proposals that can still change. Anything a lifecycle, saved stash or sealed layer still names stays. Returns how
   * many were dropped.
   */
  async #pruneLandedProposals({ cwd, durableProposalIds, threadId }: {
    cwd: string; durableProposalIds: readonly string[]; threadId: string;
  }): Promise<number> {
    if (!durableProposalIds.length) return 0;
    return await GitObjectReadSession.run(async () => {
      const repository = await WorkbenchGitRepository.tryOpen(cwd);
      if (!repository) return 0;
      const identity = await this.resolveThreadIdentity({ repositoryRoot: repository.root, threadId });
      if (!identity) return 0;
      const entry = await new GitArcRegistry(repository, this.resolveThreadIdentity).find({ threadId });
      const named = new Set([
        ...entry?.proposalIds ?? [],
        ...entry?.retainedArc?.proposalIds ?? [],
        ...entry?.savedStash?.proposalIds ?? [],
        ...await new GitArcStackController(repository, this.resolveThreadIdentity).sealedProposalIds(entry),
      ]);
      const storageId = normalizeThreadId(identity.threadId);
      const transaction = await GitArcStateTransaction.forOperation(repository);
      let pruned = 0;
      for (const proposalId of new Set(durableProposalIds)) {
        if (named.has(proposalId)) continue;
        if ((await transaction.view.proposal(storageId, proposalId))?.metadata.status !== "committed") continue;
        await transaction.deleteProposal(storageId, proposalId);
        pruned += 1;
      }
      if (pruned) await repository.updateRefs([]);
      return pruned;
    });
  }

  private async hasDurableCommitCoverage(
    repository: WorkbenchGitRepository,
    threadId: string,
    durableProposalIds: readonly string[],
  ) {
    const durable = new Set(durableProposalIds);
    const committed = await new GitCheckpointStore(repository).readCommittedProposalHistory(threadId);
    return committed.every(({ proposalId }) => durable.has(proposalId));
  }

  private async hasActionableState(
    repository: WorkbenchGitRepository,
    threadId: string,
    entry: Awaited<ReturnType<GitArcRegistry["find"]>>,
  ) {
    if (!entry) return false;
    if (entry.savedStash || entry.dirtStashes?.length) return true;
    // Other threads' chains read a thread's own layers; a tip inherited from elsewhere needs nothing kept here.
    if ((await new GitArcStackController(repository, this.resolveThreadIdentity).readOwnLayers(entry)).length) return true;
    if (entry.phase !== "resolved"
      && !(entry.phase === "plan" && !getGitArcLiveClaimPaths(entry).length)) return true;
    const proposals = await new GitCheckpointStore(repository).readProposalSummaries(threadId, entry.proposalIds ?? []);
    return proposals.some(({ status }) => status === "proposed" || status === "unavailable");
  }
}
