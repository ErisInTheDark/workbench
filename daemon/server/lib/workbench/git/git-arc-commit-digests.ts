/*
 * Exports:
 * - ArcCommitDigest: what arc history rewrites and retention read from a checkpoint or proposal commit.
 * - commitTokens: full commit ids named anywhere in stored text, found without decoding it.
 * - followsHead: whether pending proposal work follows a HEAD move.
 * - readArcCommitDigests: process-wide cached digests of arc commits, reading only commits never digested before.
 */
import ByteBoundedCache from "../../byte-bounded-cache";
import { yieldEventLoopSlice } from "../../event-loop-slice";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";
import type { GitCommitIdentity } from "./WorkbenchGitRepository";
import {
  CHECKPOINT_METADATA_MARKER,
  PROPOSAL_METADATA_MARKER,
  parseMarkedMetadata,
  type CheckpointKind,
  type CheckpointMetadata,
  type ProposalMetadata,
  type StackLayerMetadata,
} from "workbench-shared/workbench/git/git-arc-storage";

const COMMIT_TOKEN = /(?<![0-9a-f])(?:[0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-f])/gu;
/** Checkpoint metadata is one JSON object whose nested values never use these kinds, so the key reads without parsing. */
const CHECKPOINT_KIND = /[{,]"kind":"(arc|implement|plan|stack)"/u;
const CHECKPOINT_AMENDED_FROM = /[{,]"amendedFrom":"([0-9a-f]{64}|[0-9a-f]{40})"/u;

export function commitTokens(text: string) {
  return new Set(text.match(COMMIT_TOKEN) ?? []);
}

export function followsHead(metadata: ProposalMetadata | null) {
  return Boolean(metadata && metadata.status === "proposed" && metadata.mode === "commit" && !metadata.messageOnly);
}

export interface ArcCommitDigest {
  tree: string;
  parents: readonly string[];
  /** Committer time in epoch milliseconds. */
  committedAt: number;
  /** A checkpoint's kind; null for proposal commits. */
  kind: CheckpointKind | null;
  /** The checkpoint this one amends; null for lineage roots and proposal commits. */
  amendedFrom: string | null;
  /** Every full commit id the message names: a superset of the metadata commits remapping can change. */
  tokens: readonly string[];
  /** The sealed layer a stack tip checkpoint records. */
  stackLayer: (Pick<StackLayerMetadata, "threadId" | "title"> & { proposalIds: readonly string[] }) | null;
  /** A proposal commit's metadata facts a rewrite checks before reading the whole commit. */
  proposal: { status: ProposalMetadata["status"]; followsHead: boolean } | null;
}

const DIGEST_BUDGET_BYTES = 32 * 1_024 * 1_024;
const DIGEST_ENTRY_OVERHEAD_BYTES = 200;
const DIGEST_READ_CHUNK = 512;

/**
 * Rewrites and retention judge every arc commit a repository ever made, while their messages (checkpoint scope lists
 * above all) outgrow the shared object cache in long-lived repositories. Commits never change, so a digest of what the
 * judgement reads stays true for as long as the commit exists.
 */
const digests = ByteBoundedCache.processWide<ArcCommitDigest>("gitArcCommitDigests", DIGEST_BUDGET_BYTES);
/** Keys carry the digest shape, so digests an older generation stored stay unread and age out of the shared budget. */
const DIGEST_SHAPE = 2;
const digestKey = (root: string, commit: string) => `${DIGEST_SHAPE}\0${root}\0${commit}`;

function digestCommit(commit: GitCommitIdentity): ArcCommitDigest {
  const checkpoint = commit.message.includes(CHECKPOINT_METADATA_MARKER);
  const stackLayer = checkpoint && commit.message.includes("\"stackLayer\"")
    ? parseMarkedMetadata<CheckpointMetadata>(commit.message, CHECKPOINT_METADATA_MARKER)?.stackLayer ?? null
    : null;
  const proposal = parseMarkedMetadata<ProposalMetadata>(commit.message, PROPOSAL_METADATA_MARKER);
  const kind = checkpoint ? CHECKPOINT_KIND.exec(commit.message)?.[1] as CheckpointKind | undefined : undefined;
  return {
    tree: commit.tree,
    parents: [...commit.parents],
    committedAt: Number.parseInt(commit.committerDate, 10) * 1_000,
    kind: kind ?? null,
    amendedFrom: checkpoint ? CHECKPOINT_AMENDED_FROM.exec(commit.message)?.[1] ?? null : null,
    tokens: [...commitTokens(commit.message)],
    stackLayer: stackLayer
      ? { proposalIds: [...stackLayer.proposalIds], threadId: stackLayer.threadId, title: stackLayer.title }
      : null,
    proposal: proposal ? { status: proposal.status, followsHead: followsHead(proposal) } : null,
  };
}

function digestBytes(digest: ArcCommitDigest) {
  const ids = digest.parents.length + digest.tokens.length + (digest.stackLayer?.proposalIds.length ?? 0) + 3;
  return DIGEST_ENTRY_OVERHEAD_BYTES + ids * 2 * 64 + 2 * (digest.stackLayer?.title.length ?? 0);
}

/** Digests of `commits`, reading only the ones never digested before; unreadable commits land in `errors`, uncached. */
export async function readArcCommitDigests(repository: WorkbenchGitRepository, commits: Iterable<string>) {
  const found = new Map<string, ArcCommitDigest>();
  const errors = new Map<string, string>();
  const missing: string[] = [];
  for (const commit of new Set(commits)) {
    const cached = digests.get(digestKey(repository.root, commit));
    if (cached) found.set(commit, cached);
    else missing.push(commit);
  }
  // Chunks bound how many whole messages are decoded at once.
  for (let start = 0; start < missing.length; start += DIGEST_READ_CHUNK) {
    const batch = await repository.readCommits(missing.slice(start, start + DIGEST_READ_CHUNK));
    for (const [commit, error] of batch.errors) errors.set(commit, error);
    for (const [commit, identity] of batch.commits) {
      await yieldEventLoopSlice();
      const digest = digestCommit(identity);
      digests.set(digestKey(repository.root, commit), digest, digestBytes(digest));
      found.set(commit, digest);
    }
  }
  return { digests: found, errors };
}
