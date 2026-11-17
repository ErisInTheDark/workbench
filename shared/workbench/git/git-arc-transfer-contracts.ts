/*
 * Exports:
 * - GIT_ARC_TRANSFER_MANIFEST: the file naming a transfer's contents inside its transfer commit's tree.
 * - GitArcTransferIdSchema/GitArcTransferId: one sent bundle of a thread's arc work.
 * - GitArcTransferManifestSchema/GitArcTransferManifest: what one transfer carries: the HEAD it builds on, its pending
 *   stack layers (tip plus pending proposal state commits), unsealed pending proposals and dirty claimed files.
 * - GitArcSendRequestSchema/GitArcSendRequest, GitArcSendOutcomeSchema/GitArcSendOutcome: a daemon's relayed request to
 *   stream one of its transfers into a peer folder of the same project, and the answer.
 * - GitArcTransferBundleRequestSchema, GitArcTransferReceiveQuerySchema, GitArcTransferReceiveResultSchema: daemon HTTP
 *   shapes for one app-relayed transfer.
 */
import { z } from "workbench-shared/schema";
import { ProjectIdSchema, WorkbenchThreadIdSchema } from "../identity";
import { GitBranchNameSchema, GitPeerAddressSchema } from "./git-peer-contracts";

const sha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u);
const repositoryPath = z.string().min(1).max(4096);

export const GIT_ARC_TRANSFER_MANIFEST = "manifest.json";

export const GitArcTransferIdSchema = z.uuid();
export type GitArcTransferId = z.infer<typeof GitArcTransferIdSchema>;

export const GitArcTransferManifestSchema = z.object({
  version: z.literal(1),
  transferId: GitArcTransferIdSchema,
  sender: z.object({
    threadId: WorkbenchThreadIdSchema,
    intentName: z.string().max(512),
    intentDescription: z.string().max(8192),
  }).strict(),
  /** The sender's HEAD; the receiver's must match it. */
  base: sha,
  branch: GitBranchNameSchema,
  /** Pending sealed layers, bottom first. */
  layers: z.array(z.object({
    tip: sha,
    /** Earlier tips of this layer that proposals may still name, such as before a rebase onto HEAD. */
    aliases: z.array(sha).max(16),
    /** Proposal state commits of the layer's still-pending proposals. */
    proposals: z.array(sha).min(1).max(5000),
  }).strict()).max(1000),
  /** Proposal state commits of unsealed pending proposals. */
  pending: z.array(sha).max(5000),
  /** The sender's dirty claimed files beyond its proposals, as a commit holding the complete resulting tree. */
  dirty: z.object({ commit: sha, paths: z.array(repositoryPath).min(1).max(100_000) }).strict().nullable(),
}).strict();
export type GitArcTransferManifest = z.infer<typeof GitArcTransferManifestSchema>;

/** The asking daemon is the sender and the caller's daemon; the app stamps it from the connection, never from here. */
export const GitArcSendRequestSchema = z.object({
  caller: z.object({ threadId: WorkbenchThreadIdSchema, title: z.string().max(512) }).strict(),
  projectId: ProjectIdSchema,
  target: GitPeerAddressSchema,
  branch: GitBranchNameSchema,
  transferId: GitArcTransferIdSchema,
}).strict();
export type GitArcSendRequest = z.infer<typeof GitArcSendRequestSchema>;
export const GitArcSendOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sent"), transferId: GitArcTransferIdSchema }).strict(),
  z.object({ kind: z.literal("failed"), failure: z.string().max(1024) }).strict(),
]);
export type GitArcSendOutcome = z.infer<typeof GitArcSendOutcomeSchema>;

export const GitArcTransferBundleRequestSchema = z.object({
  projectId: ProjectIdSchema, transferId: GitArcTransferIdSchema, haves: z.array(sha).max(8),
}).strict();
/** The bundle streams as the request body; the receiver checks the caller's folder grant before reading it. */
export const GitArcTransferReceiveQuerySchema = z.object({
  projectId: ProjectIdSchema, peerDaemonId: GitPeerAddressSchema.shape.daemonId, peerProjectId: ProjectIdSchema,
  transferId: GitArcTransferIdSchema, callerThreadId: WorkbenchThreadIdSchema,
}).strict();
export const GitArcTransferReceiveResultSchema = z.object({ transferId: GitArcTransferIdSchema }).strict();
