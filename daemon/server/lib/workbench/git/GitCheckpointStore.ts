/*
 * Exports:
 * - default GitCheckpointStore: own a thread's checkpoint, lineage, outcome, history, and proposal reads and writes.
 * - GitArcProposalSummary: normalized proposal identity, status, message, stored/live scope and recorded totals, read in
 *   bulk without diffs; state-tree summaries read stored metadata, so lost content leaves them intact.
 * - GitArcProposalSummaryRequest: thread-qualified proposal summary selection.
 * - StoredCheckpoint: owned checkpoint identity, metadata, and nullable parent.
 * - StoredProposal: owned proposal identity, metadata, and tree.
 * - GitCheckpointMissingObjectError: preserve a requested checkpoint ref that Git cannot resolve.
 */
import GitObjectReadSession from "./GitObjectReadSession";
import WorkbenchGitRepository, { type GitBlobBatch, type GitCommitIdentity, type GitRefUpdate } from "./WorkbenchGitRepository";
import GitArcHistoryRewriter from "./GitArcHistoryRewriter";
import { parseGitRawDate } from "./GitObjectWriter";
import { gitArcStateEnabled } from "./arc-state/git-arc-state-switch";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import {
  type ArcOutcome,
  CHECKPOINT_METADATA_MARKER,
  checkpointMessage,
  checkpointNamespace,
  type CheckpointMetadata,
  type GitArcProposalStatus,
  normalizeArcOutcome,
  outcomeRef,
  parseMarkedMetadata,
  PROPOSAL_METADATA_MARKER,
  proposalNamespace,
  normalizeCommit,
  proposalMessage,
  type ProposalMetadata,
} from "workbench-shared/workbench/git/git-arc-storage";
import type { GitArcChangeTotal } from "workbench-shared/workbench/git/git-arc-receipts";

/** Metadata-only proposal facts: message, status, scope and recorded totals, without building diffs. */
export interface GitArcProposalSummary {
  /** Null when the proposal predates recorded totals. */
  changes: GitArcChangeTotal[] | null;
  /** ISO time the committed state was written, i.e. acceptance; null unless committed. */
  committedAt: string | null;
  committedSha: string | null;
  description: string;
  livePaths: string[];
  mode: "amend" | "commit";
  paths: string[];
  proposalId: string;
  /** Pre-amend commit an accepted amend replaced; absent otherwise. */
  replacedSha?: string;
  status: GitArcProposalStatus;
  title: string;
}

export interface GitArcProposalSummaryRequest {
  proposalIds: string[];
  threadId: string;
}

export interface StoredCheckpoint {
  checkpointCommit: string;
  checkpointRef: string;
  metadata: CheckpointMetadata | null;
  parent: string | null;
}

export interface StoredProposal {
  metadata: ProposalMetadata;
  proposalCommit: string;
  proposalRef: string;
  tree: string;
}

export class GitCheckpointMissingObjectError extends Error {
  constructor(readonly requestedRef: string) {
    super(`Git object ${requestedRef} is missing.`);
    this.name = "GitCheckpointMissingObjectError";
  }
}

/**
 * Lineage steps read one by one before switching to one batched read of the whole timeline. Transfers, proposals and
 * seals between claim edits leave a dozen or more checkpoints above the last lineage outcome; the batch costs thousands
 * of reads on a long timeline, so it is only for lineages that predate those outcomes.
 */
const DEEP_LINEAGE_STEPS = 64;

function validateOutcome(value: Partial<ArcOutcome>, sourceCheckpoint: string) {
  if (
    value.version !== 1
    || value.sourceCheckpoint !== sourceCheckpoint
    || !["committed", "continued", "partial", "proposed", "released"].includes(value.status ?? "")
  ) throw new Error("Arc outcome metadata is invalid.");
  return value as ArcOutcome;
}

function normalizeProposalMetadata(metadata: ProposalMetadata): ProposalMetadata {
  return metadata.version === 1
    ? {
      ...metadata,
      amendTargetSha: null,
      liveBaseCommit: metadata.baseCommit,
      livePaths: metadata.paths,
      mode: "commit",
      supersededByProposalId: null,
      supersededBySha: null,
    }
    : metadata;
}

/**
 * `stateCommitterDate` is the proposal state commit's committer date: when its current status was written. Null when
 * that commit cannot be read, which leaves an acceptance undated.
 */
function proposalSummary(metadata: ProposalMetadata, stateCommitterDate: string | null): GitArcProposalSummary {
  const normalized = normalizeProposalMetadata(metadata);
  const writtenAt = normalized.status === "committed" && stateCommitterDate !== null ? parseGitRawDate(stateCommitterDate) : null;
  return {
    changes: normalized.changes ?? null,
    committedAt: writtenAt === null ? null : new Date(writtenAt).toISOString(),
    committedSha: normalized.committedSha,
    description: normalized.description,
    livePaths: normalized.livePaths,
    mode: normalized.mode,
    paths: normalized.paths,
    proposalId: normalized.proposalId,
    ...(normalized.replacedSha ? { replacedSha: normalized.replacedSha } : {}),
    status: normalized.status,
    title: normalized.title,
  };
}

function unavailableSummary(proposalId: string): GitArcProposalSummary {
  return {
    changes: null, committedAt: null, committedSha: null, description: "", livePaths: [], mode: "commit", paths: [],
    proposalId, status: "unavailable", title: "",
  };
}

export default class GitCheckpointStore {
  constructor(private readonly repository: WorkbenchGitRepository) {}

  proposalRefName(threadId: string, proposalId: string) {
    return `${proposalNamespace(threadId)}/${proposalId}`;
  }

  async readOutcome(threadId: string, sourceCheckpoint: string) {
    const ref = outcomeRef(threadId, sourceCheckpoint);
    const value = (await this.repository.readBlobs([ref])).blobs.get(ref);
    if (!value) return null;
    return await this.decodeOutcome(value.contents, sourceCheckpoint);
  }

  private async decodeOutcome(contents: string, sourceCheckpoint: string) {
    const outcome = validateOutcome(JSON.parse(contents) as Partial<ArcOutcome>, sourceCheckpoint);
    return outcome.acceptedProposals
      ? normalizeArcOutcome(outcome)
      : normalizeArcOutcome(outcome, await this.repository.currentHead());
  }

  /**
   * Every owned checkpoint by commit, from one ref listing and one batched commit read, shared until the operation next
   * publishes refs. Checkpoint commits are immutable, so an unindexed one only falls back to readCheckpoint.
   */
  private async checkpointIndex(threadId: string) {
    const namespace = checkpointNamespace(threadId);
    const { byCommit, commits, decoded } = await GitObjectReadSession.memo(`${this.repository.refMemoPrefix()}checkpoint-index:${namespace}`, async () => {
      const refs = await this.repository.listRefsWithValues(namespace);
      const byCommit = new Map<string, (typeof refs)[number]>();
      for (const ref of refs) if (!byCommit.has(ref.value)) byCommit.set(ref.value, ref);
      // Checkpoint commits are immutable, so each message is parsed at most once per index.
      return { byCommit, commits: await this.repository.readCommits([...byCommit.keys()]), decoded: new Map<string, StoredCheckpoint>() };
    });
    return {
      commits: [...byCommit.keys()],
      /**
       * The checkpoint at `commit`, or null when the index cannot decode it (callers fall back to readCheckpoint). A
       * one-pass walk sets `remember: false`: thousands of decoded scopes held at once once ran the heap out.
       */
      decode: (commit: string, { remember = true } = {}) => {
        const entry = byCommit.get(normalizeCommit(commit));
        const identity = entry && commits.commits.get(entry.value);
        if (!entry || !identity) return null;
        let checkpoint = decoded.get(entry.value);
        if (!checkpoint) {
          checkpoint = this.decodeCheckpoint(entry.value, entry.ref, identity);
          if (remember) decoded.set(entry.value, checkpoint);
        }
        return checkpoint;
      },
    };
  }

  /** Whether `required` is `start` or one of the checkpoints it amends, at most 100 steps back. */
  async lineageContains(threadId: string, start: StoredCheckpoint, required: string) {
    if (start.checkpointCommit === required) return true;
    if (!start.metadata?.amendedFrom) return false;
    const index = await this.checkpointIndex(threadId);
    let cursor = start;
    for (let depth = 0; depth < 100; depth += 1) {
      await GitObjectReadSession.yieldSlice();
      if (cursor.checkpointCommit === required) return true;
      const parent = cursor.metadata?.amendedFrom;
      if (!parent) return false;
      // Aliases and unindexed entries keep readCheckpoint's resolution and ownership errors.
      cursor = index.decode(parent) ?? await this.readCheckpoint(threadId, parent);
    }
    return false;
  }

  /**
   * The acceptances on `start`'s amend lineage: the nearest outcome that holds any, or that records the whole lineage's
   * answer (`acceptedLineage`), which claim edits and acceptances write onto every checkpoint they leave. Lineages older
   * than that marker walk back to a plan or their root, switching to one shared index once the walk runs deep.
   */
  async readAcceptedOutcomes(threadId: string, start: string | StoredCheckpoint) {
    const first = typeof start === "string" ? await this.readCheckpoint(threadId, start) : start;
    let deep: { index: Awaited<ReturnType<GitCheckpointStore["checkpointIndex"]>>; outcomes: GitBlobBatch } | null = null;
    const outcomeAt = async (commit: string) => {
      const ref = outcomeRef(threadId, commit);
      if (!deep?.outcomes.blobs.has(ref) && !deep?.outcomes.errors.has(ref)) return await this.readOutcome(threadId, commit);
      const error = deep.outcomes.errors.get(ref);
      if (error) throw new Error(error);
      const blob = deep.outcomes.blobs.get(ref);
      return blob ? await this.decodeOutcome(blob.contents, commit) : null;
    };
    let checkpoint = first;
    for (let steps = 0; ; steps += 1) {
      await GitObjectReadSession.yieldSlice();
      if (steps === DEEP_LINEAGE_STEPS) {
        const index = await this.checkpointIndex(threadId);
        deep = { index, outcomes: await this.repository.readBlobs(index.commits.map(candidate => outcomeRef(threadId, candidate))) };
      }
      const outcome = await outcomeAt(checkpoint.checkpointCommit);
      if (outcome?.acceptedLineage || outcome?.acceptedProposals?.length) return outcome.acceptedProposals ?? [];
      const parent = checkpoint.metadata?.amendedFrom;
      if (!parent || checkpoint.metadata?.kind === "plan") return [];
      // Preserve alias resolution and the existing ownership/missing-object errors.
      checkpoint = deep?.index.decode(parent, { remember: false }) ?? await this.readCheckpoint(threadId, parent);
    }
  }

  async prepareOutcome(threadId: string, outcome: ArcOutcome): Promise<GitRefUpdate> {
    const ref = outcomeRef(threadId, outcome.sourceCheckpoint);
    const previous = await this.repository.readRef(ref);
    const normalized = normalizeArcOutcome(outcome);
    const blob = await this.repository.writeBlob(`${JSON.stringify(normalized)}\n`);
    return { newValue: blob, oldValue: previous, ref };
  }

  async readProposalSummaries(threadId: string, proposalIds: string[]) {
    return (await this.readProposalSummaryGroups([{ proposalIds, threadId }]))[0] ?? [];
  }

  /** Every committed proposal the thread holds, oldest first; `exclude` ids are skipped before any object read. */
  async readCommittedProposalHistory(threadId: string, exclude: ReadonlySet<string> = new Set()) {
    return (await this.readCommittedProposalHistories([{ threadId, exclude }]))[0]!;
  }

  /**
   * readCommittedProposalHistory for many threads from one ref listing and one batched commit read, so a repository's
   * lifecycle projection costs one Git process however many threads it holds.
   */
  async readCommittedProposalHistories(requests: ReadonlyArray<{ exclude?: ReadonlySet<string>; threadId: string }>) {
    if (!requests.length) return [];
    const resolved = requests.map(request => ({
      exclude: request.exclude ?? new Set<string>(),
      namespace: proposalNamespace(request.threadId),
    }));
    // Proposal refs sit directly under their namespace, so a ref's parent names the requests it answers.
    const requestsByNamespace = new Map<string, number[]>();
    resolved.forEach(({ namespace }, index) => {
      requestsByNamespace.set(namespace, [...requestsByNamespace.get(namespace) ?? [], index]);
    });
    const listed = await this.repository.listRefsWithValues(...requestsByNamespace.keys());
    const refsByRequest = resolved.map(() => [] as Array<{ proposalId: string; ref: string; value: string }>);
    for (const { ref, value } of listed) {
      const slash = ref.lastIndexOf("/");
      const proposalId = ref.slice(slash + 1);
      for (const index of requestsByNamespace.get(ref.slice(0, slash)) ?? []) {
        if (!resolved[index]!.exclude.has(proposalId)) refsByRequest[index]!.push({ proposalId, ref, value });
      }
    }
    const commits = await this.repository.readCommits([...new Set(refsByRequest.flat().map(({ value }) => value))]);
    return refsByRequest.map(refs => {
      const byId = new Map<string, { acceptedAt: number; summary: GitArcProposalSummary }>();
      for (const { proposalId, value } of refs) {
        const identity = commits.commits.get(value);
        if (!identity || byId.has(proposalId)) continue;
        const metadata = parseMarkedMetadata<ProposalMetadata>(identity.message, PROPOSAL_METADATA_MARKER);
        if (!metadata || metadata.proposalId !== proposalId || normalizeProposalMetadata(metadata).status !== "committed") continue;
        byId.set(proposalId, {
          acceptedAt: Number(identity.committerDate.split(" ", 1)[0]) || 0,
          summary: proposalSummary(metadata, identity.committerDate),
        });
      }
      return [...byId.values()]
        .sort((left, right) => left.acceptedAt - right.acceptedAt
          || left.summary.proposalId.localeCompare(right.summary.proposalId))
        .map(({ summary }) => summary);
    });
  }

  async readProposalSummaryGroups(requests: GitArcProposalSummaryRequest[]) {
    const key = `${this.repository.refMemoPrefix()}proposal-summary-groups:${JSON.stringify(requests)}`;
    return await GitObjectReadSession.memo(key, async () => {
      if (!requests.some(request => request.proposalIds.length)) return requests.map(() => []);
      return gitArcStateEnabled() ? await this.readStateProposalSummaries(requests) : await this.readLegacyProposalSummaries(requests);
    });
  }

  /**
   * The state tree holds each proposal's metadata beside its content commit, so a summary needs that commit only to date
   * an acceptance; a finished proposal whose content Git lost still reads as what it is.
   */
  private async readStateProposalSummaries(requests: GitArcProposalSummaryRequest[]) {
    const { view } = await GitArcStateTransaction.forOperation(this.repository);
    const selections = await Promise.all(requests.map(async ({ proposalIds, threadId }) => await Promise.all(
      [...new Set(proposalIds)].map(async proposalId => ({ proposalId, stored: await view.proposal(threadId, proposalId) })),
    )));
    const commits = await this.repository.readCommits(selections.flat()
      .flatMap(({ stored }) => stored?.metadata.status === "committed" ? [stored.contentCommit] : []));
    return selections.map(selection => selection.map(({ proposalId, stored }) => {
      if (!stored || stored.metadata.proposalId !== proposalId) return unavailableSummary(proposalId);
      return proposalSummary(stored.metadata, commits.commits.get(stored.contentCommit)?.committerDate ?? null);
    }));
  }

  private async readLegacyProposalSummaries(requests: GitArcProposalSummaryRequest[]) {
    const namespaces = [...new Set(requests.filter(request => request.proposalIds.length).map(request => proposalNamespace(request.threadId)))];
    const byRef = new Map((await this.repository.listRefsWithValues(...namespaces)).map((entry) => [entry.ref, entry]));
    const selections = requests.map(({ proposalIds, threadId }) => [...new Set(proposalIds)].map((proposalId) => ({
      entry: byRef.get(`${proposalNamespace(threadId)}/${proposalId}`) ?? null,
      proposalId,
    })));
    const commits = await this.repository.readCommits(selections.flatMap((selection) => selection.flatMap(({ entry }) => entry ? [entry.value] : [])));
    return selections.map((selection) => selection.map(({ entry, proposalId }): GitArcProposalSummary => {
      const identity = entry ? commits.commits.get(entry.value) : undefined;
      const parsed = identity ? parseMarkedMetadata<ProposalMetadata>(identity.message, PROPOSAL_METADATA_MARKER) : null;
      if (!identity || !parsed || parsed.proposalId !== proposalId) return unavailableSummary(proposalId);
      return proposalSummary(parsed, identity.committerDate);
    }));
  }

  /** The still-proposed ids among `proposalIds`, in order, from summaries alone: finished ones need no proposal read. */
  async pendingProposalIds(threadId: string, proposalIds: readonly string[]) {
    return (await this.readProposalSummaries(threadId, [...proposalIds]))
      .filter(({ status }) => status === "proposed")
      .map(({ proposalId }) => proposalId);
  }

  /**
   * The one writer of proposal state commits: records per-file totals from `baseCommit` to `tree` so summaries never
   * need diff hydration. A transition of `previous` over the same content reuses its recorded totals.
   */
  async createProposalCommit(tree: string, metadata: ProposalMetadata, options: { parent?: string | null; previous?: StoredProposal } = {}) {
    const { parent = metadata.baseCommit, previous } = options;
    const reusable = previous
      && previous.tree === tree
      && previous.metadata.baseCommit === metadata.baseCommit
      && previous.metadata.paths.length === metadata.paths.length
      && previous.metadata.paths.every((candidate, index) => candidate === metadata.paths[index])
      ? previous.metadata.changes
      : undefined;
    const changes = reusable ?? await this.repository.buildChangeTotals(metadata.baseCommit, tree, metadata.paths);
    const recorded: ProposalMetadata = { ...metadata, changes };
    return {
      commit: await this.repository.createCommitFromTree(tree, parent, proposalMessage(recorded)),
      metadata: recorded,
    };
  }

  checkpointRefName(threadId: string, commit: string) {
    const timestamp = new Date().toISOString().replace(/[-:.]/g, "");
    return `${checkpointNamespace(threadId)}/${timestamp}-${normalizeCommit(commit)}`;
  }

  async createCheckpoint(threadId: string, tree: string, parent: string | null, metadata: CheckpointMetadata) {
    const prepared = await this.prepareCheckpoint(threadId, tree, parent, metadata);
    await this.repository.updateRefs([prepared.update]);
    return { checkpointCommit: prepared.checkpointCommit, checkpointRef: prepared.checkpointRef };
  }

  async prepareCheckpoint(threadId: string, tree: string, parent: string | null, metadata: CheckpointMetadata) {
    const checkpointCommit = await this.repository.createCommitFromTree(tree, parent, checkpointMessage(metadata));
    const checkpointRef = this.checkpointRefName(threadId, checkpointCommit);
    return {
      checkpointCommit,
      checkpointRef,
      update: { newValue: checkpointCommit, oldValue: null, ref: checkpointRef },
    };
  }

  /** The ref naming each of the thread's checkpoint commits, from one listing of its timeline; absent ones are missing. */
  async checkpointRefsFor(threadId: string, commits: readonly string[]) {
    const wanted = new Set(commits.map(normalizeCommit));
    const refs = new Map<string, string>();
    for (const { ref, value } of await this.repository.listRefsWithValues(checkpointNamespace(threadId))) {
      if (wanted.has(value) && !refs.has(value)) refs.set(value, ref);
    }
    return refs;
  }

  async readCheckpoint(threadId: string, rawCommit: string): Promise<StoredCheckpoint> {
    const namespace = checkpointNamespace(threadId);
    const original = normalizeCommit(rawCommit);
    if (original.length === 40 || original.length === 64) {
      const owned = await this.repository.readCommitRef(original, namespace);
      if (owned) {
        return this.decodeCheckpoint(original, owned.ref, owned.identity);
      }
    }
    let checkpointCommit = original;
    let resolved = await this.repository.readCommitAt(checkpointCommit);
    if (!resolved) throw new GitCheckpointMissingObjectError(original);
    let refs = await this.repository.refsPointingAt(checkpointCommit, namespace);
    if (!refs.length) {
      checkpointCommit = await new GitArcHistoryRewriter(this.repository).resolveAlias(checkpointCommit);
      resolved = await this.repository.readCommitAt(checkpointCommit);
      if (!resolved) throw new GitCheckpointMissingObjectError(original);
      refs = await this.repository.refsPointingAt(checkpointCommit, namespace);
    }
    if (!refs.length) throw new GitArcRejectionError({ reason: "wrongCheckpointOwnership" }, "Checkpoint commit is not in this thread/worktree checkpoint timeline.");
    return this.decodeCheckpoint(checkpointCommit, refs[0]!, resolved.identity);
  }

  private decodeCheckpoint(checkpointCommit: string, checkpointRef: string, identity: GitCommitIdentity): StoredCheckpoint {
    if (identity.parents.length > 1) throw new Error("Checkpoint commit parent metadata is invalid.");
    return {
      checkpointCommit, checkpointRef,
      metadata: parseMarkedMetadata<CheckpointMetadata>(identity.message, CHECKPOINT_METADATA_MARKER),
      parent: identity.parents[0] ?? null,
    };
  }

  async readProposal(threadId: string, proposalId: string): Promise<StoredProposal> {
    const normalizedProposalId = String(proposalId ?? "").trim();
    if (!/^[A-Za-z0-9._-]+$/u.test(normalizedProposalId)) throw new GitArcRejectionError({ reason: "invalidProposalId" }, "Invalid checkpoint proposal id.");
    const proposalRef = this.proposalRefName(threadId, normalizedProposalId);
    const resolved = await this.repository.readCommitAt(proposalRef);
    if (!resolved) throw new GitArcRejectionError({ reason: "proposalNotFound", proposalId: normalizedProposalId }, "Checkpoint proposal not found.");
    const parsed = parseMarkedMetadata<ProposalMetadata>(resolved.identity.message, PROPOSAL_METADATA_MARKER);
    if (!parsed || parsed.proposalId !== normalizedProposalId) throw new Error("Checkpoint proposal metadata is invalid.");
    return { metadata: normalizeProposalMetadata(parsed), proposalCommit: resolved.commit, proposalRef, tree: resolved.identity.tree };
  }

  /** Every proposal id the thread stores, from one ref listing that reads no proposal. */
  async listProposalIds(threadId: string) {
    const refs = await this.repository.listRefsWithValues(proposalNamespace(threadId));
    return [...new Set(refs.map(({ ref }) => ref.slice(ref.lastIndexOf("/") + 1)))];
  }

  async findCommittedProposalBySha(
    threadId: string,
    committedSha: string,
    excludedProposalId?: string,
  ): Promise<StoredProposal | null> {
    // Only this thread's proposal namespace; Git matches it as a whole-segment prefix.
    const refs = await this.repository.listRefsWithValues(proposalNamespace(threadId));
    const commits = await this.repository.readCommits(refs.map(({ value }) => value));
    for (const { ref, value } of refs) {
      await GitObjectReadSession.yieldSlice();
      const identity = commits.commits.get(value);
      if (!identity) continue;
      const parsed = parseMarkedMetadata<ProposalMetadata>(identity.message, PROPOSAL_METADATA_MARKER);
      if (!parsed) continue;
      const metadata = normalizeProposalMetadata(parsed);
      if (
        metadata.proposalId !== excludedProposalId
        && metadata.status === "committed"
        && metadata.committedSha === committedSha
      ) {
        return { metadata, proposalCommit: value, proposalRef: ref, tree: identity.tree };
      }
    }
    return null;
  }
}
