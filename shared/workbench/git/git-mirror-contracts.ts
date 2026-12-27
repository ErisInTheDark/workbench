/*
 * Exports:
 * - GIT_MIRROR_MANIFEST: the file naming a mirror send's contents inside its send commit's tree.
 * - GitMirrorSendIdSchema: one streamed mirror send.
 * - GitMirrorClaimKindSchema/GitMirrorClaim: one mirrored path and the source thread's claim kind on it.
 * - GitMirrorManifestSchema/GitMirrorManifest: one mirror send: an install of a source thread's held paths and chosen
 *   ignored files into its peer folder, or a remote command's changes coming back to the source.
 * - GitMirrorPeerFactsSchema/GitMirrorPeerFacts: the peer daemon's platform and default shell, so commands are written for it.
 * - GitMirrorKeptPathSchema: a path a sync left alone, and why.
 * - GitMirrorReceiveResultSchema/GitMirrorReceiveResult: what receiving one send did: installed, denied or staged.
 * - GitMirrorRelayRequestSchema/GitMirrorRelayRequest, GitMirrorRelayOutcomeSchema/GitMirrorRelayOutcome: a daemon's
 *   relayed request to stream one send between its folder (or one submodule of it, as a mirror member) and a peer
 *   folder of the same project, to fast-forward the peer's branch to its own, or to copy its folder onto another device
 *   first, and the answer.
 * - GitMirrorHavesRequestSchema, GitMirrorHavesResultSchema, GitMirrorBundleRequestSchema, GitMirrorReceiveQuerySchema:
 *   daemon HTTP shapes for one app-relayed send.
 * - GitMirrorShellResultSchema/GitMirrorShellResult, GitMirrorShellTailSchema, GitMirrorRemoveResultSchema: answers of
 *   relayed mirror calls.
 */
import { z } from "workbench-shared/schema";
import { WorkbenchShellSchema } from "../commands/workbench-shell-command";
import { ProjectIdSchema, WorkbenchThreadIdSchema } from "../identity";
import { GitBranchNameSchema, GitPeerAddressSchema } from "./git-peer-contracts";

const sha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u);
const repositoryPath = z.string().min(1).max(4096);
const count = z.number().int().nonnegative();
const MAX_MIRRORED_PATHS = 100_000;

export const GIT_MIRROR_MANIFEST = "manifest.json";

export const GitMirrorSendIdSchema = z.uuid();

export const GitMirrorClaimKindSchema = z.enum(["active", "guard"]);
export const GitMirrorClaimSchema = z.object({ path: repositoryPath, kind: GitMirrorClaimKindSchema }).strict();
export type GitMirrorClaim = z.infer<typeof GitMirrorClaimSchema>;

export const GitMirrorManifestSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("install"),
    version: z.literal(1),
    sendId: GitMirrorSendIdSchema,
    thread: z.object({ threadId: WorkbenchThreadIdSchema, title: z.string().max(512) }).strict(),
    source: z.object({ hostname: z.string().max(512), rootPath: z.string().max(4096) }).strict(),
    /** The source's HEAD when sent. */
    base: sha,
    /** A commit whose tree holds every mirrored path's content; claimed paths it lacks are deleted at the source. */
    content: sha,
    /** Every path the source thread holds now; the replica becomes exactly this set. */
    claims: z.array(GitMirrorClaimSchema).max(MAX_MIRRORED_PATHS),
    /** Ignored files the content carries byte for byte; ignored files earlier sends carried and this one lacks are deleted. */
    ignored: z.array(repositoryPath).max(MAX_MIRRORED_PATHS),
  }).strict(),
  z.object({
    kind: z.literal("pullBack"),
    version: z.literal(1),
    sendId: GitMirrorSendIdSchema,
    threadId: WorkbenchThreadIdSchema,
    /** The install content the peer measured the command's changes against. */
    base: sha,
    content: sha,
    /** Paths the command changed; those `content` lacks were deleted. */
    paths: z.array(repositoryPath).max(MAX_MIRRORED_PATHS),
  }).strict(),
]);
export type GitMirrorManifest = z.infer<typeof GitMirrorManifestSchema>;

export const GitMirrorPeerFactsSchema = z.object({
  platform: z.string().min(1).max(32),
  shell: WorkbenchShellSchema.nullable(),
}).strict();
export type GitMirrorPeerFacts = z.infer<typeof GitMirrorPeerFactsSchema>;

export const GitMirrorKeptPathSchema = z.object({ path: repositoryPath, reason: z.string().max(512) }).strict();

export const GitMirrorReceiveResultSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("installed"),
    written: count,
    /** Paths that left the replica and went back to the peer's HEAD. */
    restored: count,
    kept: z.array(GitMirrorKeptPathSchema).max(200),
    peer: GitMirrorPeerFactsSchema,
  }).strict(),
  z.object({ kind: z.literal("denied"), reason: z.string().max(2048), paths: z.array(repositoryPath).max(200) }).strict(),
  z.object({ kind: z.literal("staged") }).strict(),
]);
export type GitMirrorReceiveResult = z.infer<typeof GitMirrorReceiveResultSchema>;

/** A mirror member's submodule path inside both folders; absent for the folder itself. */
const submodule = repositoryPath.optional();

const relayed = {
  caller: z.object({ threadId: WorkbenchThreadIdSchema, title: z.string().max(512) }).strict(),
  projectId: ProjectIdSchema,
  peer: GitPeerAddressSchema,
  submodule,
};
/** The asking daemon owns `projectId`; the app stamps its identity from the connection, never from here. */
export const GitMirrorRelayRequestSchema = z.discriminatedUnion("direction", [
  /** `push` streams the asking folder's send to the peer; `pull` streams the peer's send back. */
  z.object({ ...relayed, direction: z.enum(["push", "pull"]), sendId: GitMirrorSendIdSchema }).strict(),
  /** Fast-forwards the peer's branch to the asking folder's when it is strictly behind, as a peer push would. */
  z.object({ ...relayed, direction: z.literal("follow"), branch: GitBranchNameSchema }).strict(),
  /** Copies the asking folder into a new folder under `parentPath` on the device `host` names, before mirroring into it. */
  z.object({
    caller: relayed.caller, projectId: ProjectIdSchema, direction: z.literal("clone"),
    host: z.string().trim().min(1).max(512), parentPath: z.string().min(1).max(4096), name: z.string().min(1).max(255),
  }).strict(),
]);
export type GitMirrorRelayRequest = z.infer<typeof GitMirrorRelayRequestSchema>;
export const GitMirrorRelayOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("done"), result: GitMirrorReceiveResultSchema }).strict(),
  z.object({ kind: z.literal("followed"), state: z.enum(["current", "applied", "blocked"]), reason: z.string().max(1024).nullable() }).strict(),
  z.object({
    kind: z.literal("cloned"), daemonId: GitPeerAddressSchema.shape.daemonId, projectId: ProjectIdSchema,
    hostname: z.string().max(512), rootPath: z.string().min(1).max(4096),
  }).strict(),
  z.object({ kind: z.literal("failed"), failure: z.string().max(1024) }).strict(),
]);
export type GitMirrorRelayOutcome = z.infer<typeof GitMirrorRelayOutcomeSchema>;

export const GitMirrorHavesRequestSchema = z.object({
  projectId: ProjectIdSchema, submodule, peer: GitPeerAddressSchema, threadId: WorkbenchThreadIdSchema,
}).strict();
export const GitMirrorHavesResultSchema = z.object({ haves: z.array(sha).max(8) }).strict();
export const GitMirrorBundleRequestSchema = z.object({
  projectId: ProjectIdSchema, submodule, sendId: GitMirrorSendIdSchema, haves: z.array(sha).max(8),
}).strict();
/** The bundle streams as the request body; the receiver authorizes the sending thread before reading it. */
export const GitMirrorReceiveQuerySchema = z.object({
  projectId: ProjectIdSchema, submodule, peerDaemonId: GitPeerAddressSchema.shape.daemonId, peerProjectId: ProjectIdSchema,
  sendId: GitMirrorSendIdSchema, callerThreadId: WorkbenchThreadIdSchema,
}).strict();

export const GitMirrorShellResultSchema = z.object({
  exitCode: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
  queuedMs: z.number().nonnegative().optional(),
  shell: WorkbenchShellSchema.nullable(),
  /** The peer's absolute working directory. */
  cwd: z.string().min(1).max(4096),
  /** The command's changes, waiting as a send the caller pulls; null when it changed nothing it may bring back. */
  pullBack: z.object({ sendId: GitMirrorSendIdSchema, paths: count }).strict().nullable(),
  /** The same per mirror member whose submodule the command changed. */
  submodules: z.array(z.object({ path: repositoryPath, sendId: GitMirrorSendIdSchema, paths: count }).strict()).max(1000).optional(),
}).strict();
export type GitMirrorShellResult = z.infer<typeof GitMirrorShellResultSchema>;
/** Output printed past the asked offsets; `running` false once the command finished and nothing more will come. */
export const GitMirrorShellTailSchema = z.object({
  running: z.boolean(), stdout: z.string(), stderr: z.string(), stdoutEnd: count, stderrEnd: count,
}).strict();
export type GitMirrorShellTail = z.infer<typeof GitMirrorShellTailSchema>;
export const GitMirrorRemoveResultSchema = z.object({ restored: count, kept: z.array(GitMirrorKeptPathSchema).max(200) }).strict();
export type GitMirrorRemoveResult = z.infer<typeof GitMirrorRemoveResultSchema>;
