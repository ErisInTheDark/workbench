/*
 * Exports:
 * - GitArcStateEntrySchema/GitArcStateEntry: a thread's arc lifecycle without its path sets, which live in claims tries.
 * - GitArcStateCountsSchema/GitArcStateCounts: claim and proposal counters gating decisions read instead of listing.
 * - GitArcStateLifecycleSchema/GitArcStateLifecycle: a thread's ordered lifecycle proposal ids; the last is current.
 * - GitArcStateLayerSchema/GitArcStateLayer: one sealed stack layer and how many of its proposals are still pending.
 * - GitArcStateProposalMetaSchema/GitArcStateOutcomeSchema: identity and status checks on stored proposal metadata and
 *   arc outcomes.
 * - parseStateBlob: decode and validate one state blob, failing closed on anything malformed.
 */
import { z } from "workbench-shared/schema";
import { GitArcSavedStashSchema, type ArcOutcome, type ProposalMetadata } from "workbench-shared/workbench/git/git-arc-storage";

const ObjectId = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u);
const Count = z.number().int().nonnegative();

export const GitArcStateCountsSchema = z.object({
  active: Count,
  guard: Count,
  parked: Count,
  pendingProposals: Count,
}).strict();
export type GitArcStateCounts = z.infer<typeof GitArcStateCountsSchema>;

export const GitArcStateEntrySchema = z.object({
  version: z.literal(1),
  phase: z.enum(["active", "plan", "stashed", "resolved"]),
  checkpointCommit: ObjectId,
  intentName: z.string(),
  intentDescription: z.string(),
  proposalId: z.string().min(1).nullable(),
  stackTip: ObjectId.nullable(),
  savedStash: GitArcSavedStashSchema.nullable(),
  /** The arc an inactive plan sits on; its claims are the live `claims` trie, the plan's own list is parked. */
  retainedArc: z.object({
    checkpointCommit: ObjectId,
    intentName: z.string(),
    intentDescription: z.string(),
    phase: z.enum(["active", "resolved"]),
  }).strict().nullable(),
  acceptedVisibility: z.object({ dismissed: z.array(z.string()), viewed: z.array(z.string()) }).strict().nullable(),
  reloadScopes: z.array(z.string()),
  /** Source checkpoint of the newest outcome that accepted proposals, so acceptance lookups never walk lineage. */
  lastAcceptedOutcome: ObjectId.nullable(),
  counts: GitArcStateCountsSchema,
  updatedAt: z.string(),
}).strict();
export type GitArcStateEntry = z.infer<typeof GitArcStateEntrySchema>;

export const GitArcStateLifecycleSchema = z.object({
  version: z.literal(1),
  proposalIds: z.array(z.string().min(1)),
  /** The lifecycle of the arc an inactive plan sits on. */
  retainedProposalIds: z.array(z.string().min(1)),
}).strict();
export type GitArcStateLifecycle = z.infer<typeof GitArcStateLifecycleSchema>;

export const GitArcStateLayerSchema = z.object({
  version: z.literal(1),
  layerId: z.string().min(1),
  threadId: z.string().min(1),
  title: z.string(),
  sealedAt: z.string(),
  tipCommit: ObjectId,
  /** The layer beneath, or null for a chain's lowest layer. */
  parentSeq: z.string().nullable(),
  proposalIds: z.array(z.string().min(1)),
  pendingProposals: Count,
}).strict();
export type GitArcStateLayer = z.infer<typeof GitArcStateLayerSchema>;

/** Arc outcomes keep their stored shape; identity and status are checked here. */
export const GitArcStateOutcomeSchema = z.object({
  sourceCheckpoint: ObjectId,
  status: z.enum(["committed", "continued", "partial", "proposed", "released"]),
  version: z.literal(1),
}).passthrough().transform(value => value as unknown as ArcOutcome);

/** Proposal metadata keeps its stored shape; only identity and status are checked here. */
export const GitArcStateProposalMetaSchema = z.object({
  proposalId: z.string().min(1),
  status: z.enum(["committed", "proposed", "rescinded", "superseded", "unavailable"]),
  version: z.union([z.literal(1), z.literal(2)]),
}).passthrough().transform(value => value as unknown as ProposalMetadata);

export function parseStateBlob<T>(schema: z.ZodType<T>, contents: Buffer, where: string): T {
  let value: unknown;
  try {
    value = JSON.parse(contents.toString("utf8"));
  } catch {
    throw new Error(`Git arc state ${where} is not valid JSON.`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`Git arc state ${where} is invalid: ${parsed.error.issues[0]?.message ?? "unknown"}.`);
  return parsed.data;
}
