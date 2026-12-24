/*
 * Exports:
 * - CHECKPOINT_METADATA_MARKER/PROPOSAL_METADATA_MARKER: identify stored metadata messages.
 * - CheckpointKind: checkpoint lifecycle kind.
 * - GitArcProposalStatus/GitArcProposalUnavailableReasonCode: proposal state and unavailability reason.
 * - CheckpointMetadata/ProposalMetadata/ArcOutcome: durable arc metadata and nullable history bases.
 * - GitArcRestoredStashEvidence: unstash base HEAD and changed paths kept on the restored checkpoint.
 * - StackLayerMetadata: sealed proposal layer owned by a stack tip checkpoint.
 * - normalizeArcOutcome: conform legacy acceptance receipts.
 * - normalizeThreadId/normalizeCommit: validate ref identity inputs.
 * - GIT_ARC_THREAD_REFS/LEGACY_GIT_ARC_AGENT_REFS: thread-keyed arc storage root, and the provider-keyed root it replaced.
 * - checkpointNamespace/proposalNamespace/outcomeRef: a thread's checkpoint, proposal and checkpoint-qualified outcome refs.
 * - GitArcThreadRefKind/threadStorageRef: a thread's single-valued storage refs.
 * - parseGitArcThreadRef: the owner and remainder a thread-keyed ref names.
 * - parseProcessDocumentRevision: the restore refs that name a thread's process document backups.
 * - checkpointMessage/proposalMessage: serialise marked metadata.
 * - parseMarkedMetadata: decode marked metadata messages.
 * - remapCheckpointMetadata/remapProposalMetadata/remapArcOutcome: rewrite stored commit identities.
 * - GitArcSavedStashSchema/GitArcSavedStash: caller-owned adopted-stash registry metadata.
 * - GitArcDirtStashNameSchema/GitArcDirtStashSchema/GitArcDirtStash: one named dirt stash's registry metadata.
 * - guardedGitArcDirtStashPaths: the paths a thread's unparked dirt stashes keep guarded.
 * - GitArcDirtStashBundleSchema/GitArcDirtStashBundle: the thread's dirt-stash node commit naming each stash's snapshot.
 */
import { z } from "workbench-shared/schema";
import type { GitArcChangeTotal, GitArcStackedProposal } from "./git-arc-receipts";

export const CHECKPOINT_METADATA_MARKER = "workbench-git-checkpoint-v1";
export const PROPOSAL_METADATA_MARKER = "workbench-git-checkpoint-proposal-v1";
const CHECKPOINT_COMMIT_PATTERN = /^[a-f0-9]{7,64}$/iu;

export type CheckpointKind = "arc" | "implement" | "plan" | "stack";
export type GitArcProposalStatus = "committed" | "proposed" | "rescinded" | "superseded" | "unavailable";
export type GitArcProposalUnavailableReasonCode = "committed-outside-proposal";

export interface GitArcRestoredStashEvidence {
  head: string | null;
  paths: string[];
}

export interface CheckpointMetadata {
  adoptedPaths?: string[];
  amendedFrom: string | null;
  intentDescription?: string;
  kind: CheckpointKind;
  intentName?: string;
  priorProposalId?: string;
  registryLifecycle?: true;
  /** Unstash evidence: the stash's base HEAD and the paths it changed. `true` is the older form without evidence. */
  restoredFromStash?: true | GitArcRestoredStashEvidence;
  scopePaths: string[];
  /** Present only on `stack` tips: the sealed layer this tip commit owns. */
  stackLayer?: StackLayerMetadata;
  version: 1 | 2 | 3;
}

export interface StackLayerMetadata {
  layerId: string;
  proposalIds: string[];
  /** Message and per-file totals captured at sealing; absent on layers sealed before they were recorded. */
  proposals?: GitArcStackedProposal[];
  /** ISO time; orders one workspace layer across repositories. */
  sealedAt: string;
  threadId: string;
  title: string;
}

export interface ProposalMetadata {
  amendTargetSha: string | null;
  baseCommit: string | null;
  /** Per-file totals from `baseCommit` to this state's tree; absent on proposals written before totals were recorded. */
  changes?: GitArcChangeTotal[];
  committedSha: string | null;
  description: string;
  freshCommitMessage?: {
    description: string;
    title: string;
  };
  liveBaseCommit: string | null;
  livePaths: string[];
  messageOnly?: true;
  mode: "amend" | "commit";
  paths: string[];
  proposalId: string;
  /** Git raw date (`<unix seconds> <+hhmm>`) the proposal was made; accepted commits reuse it. Absent on older proposals. */
  proposedAt?: string;
  /** Pre-amend commit this accepted amend replaced, owned by the proposal it superseded; never remapped. */
  replacedSha?: string;
  sourceCheckpoint: string;
  /** Stack tip this proposal was built on; absent for proposals based on real history. */
  stackBase?: string;
  status: GitArcProposalStatus;
  supersededByProposalId: string | null;
  supersededBySha: string | null;
  title: string;
  unavailableReason: string | null;
  unavailableReasonCode?: GitArcProposalUnavailableReasonCode | null;
  version: 1 | 2;
}

export interface ArcOutcome {
  acceptedProposals?: Array<{ commitSha: string; headSha: string; proposalId: string }>;
  /** `acceptedProposals` is every acceptance on the source checkpoint's lineage, even when empty, so lookups stop here. */
  acceptedLineage?: true;
  committedSha: string | null;
  proposalId: string | null;
  sourceCheckpoint: string;
  status: "committed" | "continued" | "partial" | "proposed" | "released";
  successorCheckpoint: string | null;
  version: 1;
}

export const GitArcSavedStashSchema = z.object({
  checkpointCommit: z.string().regex(/^[a-f0-9]{40,64}$/u),
  paths: z.array(z.string().min(1)).min(1),
  intentName: z.string().min(1),
  intentDescription: z.string(),
  proposalIds: z.array(z.string().min(1)),
}).strict();
export type GitArcSavedStash = z.infer<typeof GitArcSavedStashSchema>;

export const GitArcDirtStashNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u, "Dirt stash names use letters, digits, dots, dashes and underscores.");
/** `parked` once settlement dropped its guards; its paths then unstash only onto claimed files. */
export const GitArcDirtStashSchema = z.object({
  name: GitArcDirtStashNameSchema,
  parked: z.boolean().default(false),
  paths: z.array(z.string().min(1)).min(1),
}).strict();
export type GitArcDirtStash = z.infer<typeof GitArcDirtStashSchema>;

export function guardedGitArcDirtStashPaths(stashes: readonly GitArcDirtStash[] | null | undefined) {
  return [...new Set((stashes ?? []).filter(({ parked }) => !parked).flatMap(({ paths }) => paths))].sort();
}
/** The `dirt-stash` node's bundle commit message; its parents are the listed snapshots, each parented on its base. */
export const GitArcDirtStashBundleSchema = z.object({
  stashes: z.array(z.object({ name: GitArcDirtStashNameSchema, snapshot: z.string().regex(/^[a-f0-9]{40,64}$/u) }).strict()),
  version: z.literal(1),
}).strict();
export type GitArcDirtStashBundle = z.infer<typeof GitArcDirtStashBundleSchema>;

export function normalizeArcOutcome(outcome: ArcOutcome, currentHead?: string): ArcOutcome {
  if (outcome.acceptedProposals) return outcome;
  if (!outcome.proposalId || !outcome.committedSha) return { ...outcome, acceptedProposals: [] };
  return {
    ...outcome,
    acceptedProposals: [{
      commitSha: outcome.committedSha,
      headSha: currentHead ?? outcome.committedSha,
      proposalId: outcome.proposalId,
    }],
  };
}

export function normalizeThreadId(threadId: string) {
  const normalized = String(threadId ?? "").trim().replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
  if (!normalized) throw new Error("A checkpoint thread id is required.");
  return normalized;
}

export function normalizeCommit(commit: string) {
  const normalized = String(commit ?? "").trim();
  if (!CHECKPOINT_COMMIT_PATTERN.test(normalized)) throw new Error("Invalid checkpoint commit.");
  return normalized;
}

export const GIT_ARC_THREAD_REFS = "refs/worktree/workbench/threads";
/** Provider-keyed storage from before owners were keyed by thread id alone; only the storage converter and history rewrites read it. */
export const LEGACY_GIT_ARC_AGENT_REFS = "refs/worktree/agents";

/** `process-documents-scratch` backs up documents in the thread's scratch folder, its tree relative to that folder. */
export type GitArcThreadRefKind = "arc-stash" | "claim-loss" | "dirt-stash" | "edit-session" | "process-documents" | "process-documents-scratch";

function threadPrefix(threadId: string) {
  return `${GIT_ARC_THREAD_REFS}/${normalizeThreadId(threadId)}`;
}

export function checkpointNamespace(threadId: string) {
  return `${threadPrefix(threadId)}/checkpoints`;
}

export function proposalNamespace(threadId: string) {
  return `${threadPrefix(threadId)}/checkpoint-proposals`;
}

export function outcomeRef(threadId: string, sourceCheckpoint: string) {
  return `${threadPrefix(threadId)}/arc-outcomes/${normalizeCommit(sourceCheckpoint)}`;
}

export function threadStorageRef(threadId: string, kind: GitArcThreadRefKind) {
  return `${threadPrefix(threadId)}/${kind}`;
}

/** The owner a thread-keyed arc ref names, or null for any other ref. */
export function parseGitArcThreadRef(ref: string) {
  const match = /^refs\/worktree\/workbench\/threads\/([^/]+)\/(.+)$/u.exec(ref);
  return match ? { threadId: match[1]!, rest: match[2]! } : null;
}

/** How many backups before the latest a restore ref names: `process-documents` is 0, `process-documents~2` is 2; null for any other ref. */
export function parseProcessDocumentRevision(ref: string) {
  const match = /^process-documents(?:~(\d+))?$/u.exec(ref);
  return match ? Number(match[1] ?? 0) : null;
}

export function checkpointMessage(metadata: CheckpointMetadata) {
  return `${CHECKPOINT_METADATA_MARKER}\n${JSON.stringify(metadata)}\n`;
}

export function proposalMessage(metadata: ProposalMetadata) {
  return `${PROPOSAL_METADATA_MARKER}\n${JSON.stringify(metadata)}\n`;
}

export function parseMarkedMetadata<T>(message: string, marker: string): T | null {
  const [firstLine, ...rest] = message.trim().split(/\r?\n/u);
  if (firstLine !== marker || !rest.length) return null;
  try {
    return JSON.parse(rest.join("\n")) as T;
  } catch {
    throw new Error("Checkpoint metadata is invalid.");
  }
}

function mapped(value: string | null, commits: ReadonlyMap<string, string>) {
  return value === null ? null : commits.get(value) ?? value;
}

/*
 * `commits` maps positions: where a base, parent or head now sits in rewritten history. `facts` maps identities: which
 * commit an accepted, amended or superseding commit now is. They match for one-to-one rewrites; a reshape that squashes
 * or reorders commits keeps identities unmapped and leaves them to its aliases and origins.
 */

export function remapCheckpointMetadata(
  metadata: CheckpointMetadata, commits: ReadonlyMap<string, string>, facts: ReadonlyMap<string, string> = commits,
): CheckpointMetadata {
  const restored = metadata.restoredFromStash;
  return {
    ...metadata,
    amendedFrom: mapped(metadata.amendedFrom, facts),
    ...(typeof restored === "object" ? { restoredFromStash: { ...restored, head: mapped(restored.head, commits) } } : {}),
  };
}

export function remapProposalMetadata(
  metadata: ProposalMetadata, commits: ReadonlyMap<string, string>, facts: ReadonlyMap<string, string> = commits,
): ProposalMetadata {
  return {
    ...metadata,
    amendTargetSha: mapped(metadata.amendTargetSha, facts),
    baseCommit: mapped(metadata.baseCommit, commits),
    committedSha: mapped(metadata.committedSha, facts),
    liveBaseCommit: mapped(metadata.liveBaseCommit, commits),
    sourceCheckpoint: mapped(metadata.sourceCheckpoint, commits)!,
    ...(metadata.stackBase ? { stackBase: mapped(metadata.stackBase, commits)! } : {}),
    supersededBySha: mapped(metadata.supersededBySha, facts),
  };
}

export function remapArcOutcome(
  outcome: ArcOutcome, commits: ReadonlyMap<string, string>, facts: ReadonlyMap<string, string> = commits,
): ArcOutcome {
  return {
    ...outcome,
    ...(outcome.acceptedProposals ? {
      acceptedProposals: outcome.acceptedProposals.map((proposal) => ({
        ...proposal,
        commitSha: mapped(proposal.commitSha, facts)!,
        headSha: mapped(proposal.headSha, commits)!,
      })),
    } : {}),
    committedSha: mapped(outcome.committedSha, facts),
    sourceCheckpoint: mapped(outcome.sourceCheckpoint, commits)!,
    successorCheckpoint: mapped(outcome.successorCheckpoint, commits),
  };
}
