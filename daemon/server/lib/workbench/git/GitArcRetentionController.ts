/*
 * Exports:
 * - default GitArcRetentionController: expire one resolved thread's refs (with Git arc state on, its state node, cutting
 *   the state's history) only after rechecking all actionable work; and trim live threads: durably committed proposals,
 *   then finished arcs' checkpoints, that nothing still names.
 * - GitArcRetentionResult: exact thread-namespace cleanup result.
 */
import { commitTokens, readArcCommitDigests } from "./git-arc-commit-digests";
import GitArcRegistry, { getGitArcLiveClaimPaths } from "./GitArcRegistry";
import GitArcStackController from "./GitArcStackController";
import GitCheckpointStore from "./GitCheckpointStore";
import GitObjectReadSession from "./GitObjectReadSession";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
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
const FINISHED_ARC_PASS_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const BLOB_READ_CHUNK = 512;
const TIMELINE_PATH = /^threads\/([^/]+)\/checkpoints\//u;
/** When each repository's thread last had its finished arcs trimmed; the pass reads the whole state, so daily at most. */
const finishedArcPasses = new Map<string, number>();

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

  /**
   * With Git arc state on, trims one repository's live threads: their landed proposals (see `#pruneLandedProposals`),
   * then at most daily, checkpoints of their finished arcs (see `#pruneFinishedArcCheckpoints`).
   */
  async pruneLiveHistory({ cwd, now = Date.now(), threads }: {
    cwd: string;
    now?: number;
    threads: ReadonlyArray<{ durableProposalIds: readonly string[]; threadId: string }>;
  }): Promise<{ checkpoints: number; proposals: number }> {
    if (!gitArcStateEnabled() || !threads.length) return { checkpoints: 0, proposals: 0 };
    let proposals = 0;
    for (const thread of threads) proposals += await this.#pruneLandedProposals({ cwd, ...thread });
    const repository = await WorkbenchGitRepository.tryOpen(cwd);
    if (!repository) return { checkpoints: 0, proposals };
    const passKey = (threadId: string) => `${repository.root}\0${threadId}`;
    const due = threads.map(({ threadId }) => threadId).filter(threadId => {
      const lastPass = finishedArcPasses.get(passKey(threadId));
      return lastPass === undefined || now - lastPass >= FINISHED_ARC_PASS_INTERVAL_MS;
    });
    if (!due.length) return { checkpoints: 0, proposals };
    const checkpoints = await GitObjectReadSession.run(async () => await this.#pruneFinishedArcCheckpoints(repository, due, now));
    for (const threadId of due) finishedArcPasses.set(passKey(threadId), now);
    return { checkpoints, proposals };
  }

  /**
   * A live thread's checkpoints older than its newest `plan` checkpoint belong to finished arcs. Each leaves the timeline
   * once the arc after it began a day ago, unless anything else still names it: any id-shaped text or gitlink in the
   * rest of the state (as object maintenance counts names), or the parents and message of any checkpoint that stays.
   * Committed proposals name their checkpoints until landed retention drops them, so revertable work keeps its arc.
   */
  async #pruneFinishedArcCheckpoints(repository: WorkbenchGitRepository, threadIds: readonly string[], now: number) {
    const transaction = await GitArcStateTransaction.forOperation(repository);
    const tree = transaction.view.tree;
    if (!tree) return 0;
    const timelines = new Map<string, string[]>();
    const named = new Set<string>();
    const linked: string[] = [];
    const blobs: string[] = [];
    for (const record of (await repository.run(["ls-tree", "-r", "-z", tree])).split("\0")) {
      const tab = record.indexOf("\t");
      if (tab < 0) continue;
      const [, type, id] = record.slice(0, tab).split(" ");
      const statePath = record.slice(tab + 1);
      const timeline = TIMELINE_PATH.exec(statePath);
      if (timeline && type === "commit" && id) {
        timelines.set(timeline[1]!, [...timelines.get(timeline[1]!) ?? [], id]);
        continue;
      }
      for (const token of commitTokens(statePath)) named.add(token);
      if (type === "commit" && id) {
        named.add(id);
        linked.push(id);
      } else if (type === "blob" && id) blobs.push(id);
    }
    for (let start = 0; start < blobs.length; start += BLOB_READ_CHUNK) {
      for (const object of await GitObjectReadSession.read(repository.root, blobs.slice(start, start + BLOB_READ_CHUNK))) {
        if (object?.contents) for (const token of commitTokens(object.contents.toString("utf8"))) named.add(token);
      }
    }
    const allCheckpoints = [...timelines.values()].flat();
    const { digests } = await readArcCommitDigests(repository, [...allCheckpoints, ...linked]);
    const candidates = new Map<string, string>();
    for (const threadId of threadIds) {
      const storageId = normalizeThreadId((await this.resolveThreadIdentity({ repositoryRoot: repository.root, threadId }))?.threadId ?? threadId);
      const commits = timelines.get(storageId) ?? [];
      const plans = commits.flatMap(commit => digests.get(commit)?.kind === "plan" ? [digests.get(commit)!.committedAt] : [])
        .sort((left, right) => left - right);
      for (const commit of commits) {
        const committedAt = digests.get(commit)?.committedAt;
        if (committedAt === undefined || named.has(commit)) continue;
        const nextArc = plans.find(planAt => planAt > committedAt);
        if (nextArc !== undefined && now - nextArc >= FINISHED_ARC_RETENTION_MS) candidates.set(commit, storageId);
      }
    }
    // Everything kept keeps what it names, walked through so a kept chain never loses a link.
    const kept = new Set([...allCheckpoints, ...linked].filter(commit => !candidates.has(commit)));
    const pending = [...kept];
    while (pending.length) {
      const digest = digests.get(pending.pop()!);
      for (const next of [...digest?.parents ?? [], ...digest?.tokens ?? []]) {
        if (!candidates.has(next) || kept.has(next)) continue;
        kept.add(next);
        pending.push(next);
      }
    }
    const pruned = [...candidates].flatMap(([commit, threadId]) => kept.has(commit) ? [] : [{ commit, present: false, threadId }]);
    if (!pruned.length) return 0;
    await transaction.setTimeline(pruned);
    await repository.updateRefs([]);
    return pruned.length;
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
    if (entry.savedStash) return true;
    // Other threads' chains read a thread's own layers; a tip inherited from elsewhere needs nothing kept here.
    if ((await new GitArcStackController(repository, this.resolveThreadIdentity).readOwnLayers(entry)).length) return true;
    if (entry.phase !== "resolved"
      && !(entry.phase === "plan" && !getGitArcLiveClaimPaths(entry).length)) return true;
    const proposals = await new GitCheckpointStore(repository).readProposalSummaries(threadId, entry.proposalIds ?? []);
    return proposals.some(({ status }) => status === "proposed" || status === "unavailable");
  }
}
