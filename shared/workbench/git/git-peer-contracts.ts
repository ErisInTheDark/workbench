/*
 * Exports:
 * - GitBranchNameSchema: a branch name safe to place under `refs/heads/` and peer tracking refs.
 * - GitPeerAddressSchema/GitPeerAddress: another folder, on any daemon, sharing a folder's logical project.
 * - GitPeerCommitsRequestSchema/GitPeerCommitsRequest: directional preview or full-history demand.
 * - GitPeerCommitSchema/GitPeerCommitsSchema/GitPeerCommits: transferable commit subjects from captured branch tips.
 * - GitUpstreamSchema/GitUpstream: a branch's upstream name and counts against it.
 * - GitPeerMirrorCountsSchema/GitPeerMirrorCounts: threads mirroring between a folder and one peer, either way.
 * - GitBranchPositionSchema/GitBranchPosition: a checkout's branch, HEAD, upstream and counts against each requested peer's
 *   tracking ref, plus threads mirroring with it.
 * - GitPeerStatusSchema/GitPeerStatus, WorkspaceGitPeersSchema/WorkspaceGitPeers: the app's upstream and peer rows for one folder;
 *   WorkspaceGitPeers.pullFirst names the remote every push waits on.
 * - GitPeerTransferSchema/GitPeerTransfer: a browser Pull (with its integration mode), fast-forward Push or force Push.
 * - GitPeerPullModeSchema/GitPeerPullMode: how a pull integrates: fast-forward only, merge or local rebase.
 * - GitPeerSyncModeSchema/GitPeerSyncMode: user-selected merge or local-rebase pull policy.
 * - GitPeerTransferResultSchema/GitPeerTransferResult: complete or device-specific interrupted transfer.
 * - GitPeerIntegrationSnapshotSchema/GitPeerIntegrationSnapshot: inspected receiver and incoming tips with ancestry counts.
 * - GitPeerApplyOptions: pinned tips and local integration mode for one guarded mutation.
 * - GitPeerIntegrationResultSchema/GitPeerIntegrationResult: what integrating a peer's branch did.
 * - GIT_PEER_ROUTES/GIT_PEER_TIP_HEADER/GIT_PEER_NO_BUNDLE_HEADER: daemon HTTP routes (branch, clone, arc and mirror transfers),
 *   the header naming a sent branch tip and the marker for a receive without a bundle.
 * - GitPeerHavesRequestSchema, GitPeerBundleRequestSchema, GitPeerReceiveQuerySchema, GitPeerIntegrateRequestSchema,
 *   GitPeerHavesResultSchema, GitPeerReceiveResultSchema: daemon HTTP bodies for one app-relayed transfer.
 * - GIT_PEER_CLONE_MANIFEST_HEADER, GitPeerCloneManifestSchema/GitPeerCloneManifest, GitPeerCloneBundleRequestSchema,
 *   GitPeerCloneReceiveQuerySchema, GitPeerCloneIntoQuerySchema/GitPeerCloneIntoResultSchema,
 *   GIT_PEER_CLONE_SUBMODULES_HEADER/GitPeerCloneSubmodulesSchema: daemon HTTP shapes for one app-relayed clone, into a new
 *   project folder or a folder inside one, and the submodules that travel after it.
 * - GitPeerCloneIntoRequestSchema/GitPeerCloneIntoRequest, GitPeerCloneIntoOutcomeSchema/GitPeerCloneIntoOutcome: a
 *   daemon's relayed request to copy another daemon's folder into one of its own folders, and its answer.
 * - GitPeerCloneSchema/GitPeerClone: a browser request to clone a folder into a new project folder on any daemon.
 * - GitPeerFetchQuestionSchema/GitPeerFetchQuestion, GitPeerFetchOutcomeSchema/GitPeerFetchOutcome: a daemon's relayed
 *   request to fetch a named peer's branch for `wb git integrate`, and its answer.
 */
import { z } from "workbench-shared/schema";
import { DaemonIdSchema, ProjectIdSchema } from "../identity";
import { ProjectLocationReferenceSchema } from "../project/project-location";

const sha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u);
const failure = z.string().max(512).nullable();
const count = z.number().int().nonnegative();

export const GitBranchNameSchema = z.string().min(1).max(255)
  // dxlint-ignore es-no-control-regex -- reject control characters in branch names
  .regex(/^[^\u0000- ~^:?*[\\\u007f]+$/u)
  .refine(name => !name.startsWith("-") && !name.startsWith("/") && !name.endsWith("/") && !name.endsWith(".")
    && !name.endsWith(".lock") && !name.includes("..") && !name.includes("//") && !name.includes("@{")
    && !name.split("/").some(part => part.startsWith(".")), "Invalid branch name.");

export const GitPeerAddressSchema = z.object({ daemonId: DaemonIdSchema, projectId: ProjectIdSchema }).strict();
export type GitPeerAddress = z.infer<typeof GitPeerAddressSchema>;

/** Previews keep `send` for commits the peer lacks: daemons of every version answer it. */
export const GitPeerCommitsRequestSchema = z.object({
  peer: GitPeerAddressSchema,
  branch: GitBranchNameSchema,
  action: z.enum(["pull", "send"]),
  all: z.boolean(),
}).strict();
export type GitPeerCommitsRequest = z.infer<typeof GitPeerCommitsRequestSchema>;
export const GitPeerCommitSchema = z.object({ commit: sha, subject: z.string() }).strict();
export const GitPeerCommitsSchema = z.object({
  branch: GitBranchNameSchema,
  head: sha.nullable(),
  tip: sha,
  total: count,
  commits: z.array(GitPeerCommitSchema),
}).strict();
export type GitPeerCommits = z.infer<typeof GitPeerCommitsSchema>;

export const GitUpstreamSchema = z.object({
  /** Such as `origin/main`. */
  name: z.string().min(1).max(512),
  /** Commits the upstream lacks. */
  ahead: count,
  /** Commits this checkout lacks. */
  behind: count,
}).strict();
export type GitUpstream = z.infer<typeof GitUpstreamSchema>;

/** Threads of this folder mirroring into the peer (`outbound`), and the peer's threads mirrored here (`inbound`). */
export const GitPeerMirrorCountsSchema = z.object({ outbound: count, inbound: count }).strict();
export type GitPeerMirrorCounts = z.infer<typeof GitPeerMirrorCountsSchema>;

export const GitBranchPositionSchema = z.object({
  /** Null while HEAD is detached. */
  branch: GitBranchNameSchema.nullable(),
  /** Null on an unborn branch. */
  head: sha.nullable(),
  /** The branch's configured upstream; null without one, absent from daemons that predate it. */
  upstream: GitUpstreamSchema.nullable().optional(),
  peers: z.array(GitPeerAddressSchema.extend({
    /** This checkout's copy of the peer's same-named branch; null until first fetched. */
    tip: sha.nullable(),
    /** Commits the peer lacks. */
    ahead: count,
    /** Commits this checkout lacks, excluding those it carries equivalents of. */
    behind: count,
    /** Peer commits this checkout carries equivalents of, such as copies a rebase rewrote; absent from older daemons. */
    replaced: count.optional(),
    /** Threads mirroring between this checkout and the peer; absent from older daemons. */
    mirrors: GitPeerMirrorCountsSchema.optional(),
  }).strict()),
}).strict();
export type GitBranchPosition = z.infer<typeof GitBranchPositionSchema>;

export const GitPeerStatusSchema = GitPeerAddressSchema.extend({
  hostname: z.string(),
  rootPath: z.string(),
  /**
   * `otherBranch`: the peer has another branch checked out. `unsupported`: the peer's daemon predates peer sync.
   * `offline`: the app cannot reach it now.
   */
  state: z.enum(["pending", "current", "otherBranch", "offline", "unsupported", "failed"]),
  ahead: count,
  behind: count,
  /** Peer commits this folder rewrote; only a force push replaces them. */
  replaced: count,
  /** Mirrored threads either way; absent while unknown. */
  mirrors: GitPeerMirrorCountsSchema.optional(),
  failure,
}).strict();
export type GitPeerStatus = z.infer<typeof GitPeerStatusSchema>;
export const WorkspaceGitPeersSchema = z.object({
  branch: GitBranchNameSchema.nullable(),
  /** The folder's upstream position; null without one or while unknown. */
  upstream: GitUpstreamSchema.nullable().optional(),
  peers: z.array(GitPeerStatusSchema),
}).strict();
export type WorkspaceGitPeers = z.infer<typeof WorkspaceGitPeersSchema>;

export namespace WorkspaceGitPeers {
  /** The first remote holding commits the folder lacks, upstream before peers; every push waits until it is pulled. */
  export function pullFirst(peers: Pick<WorkspaceGitPeers, "upstream" | "peers">): { remote: string; behind: number } | null {
    if (peers.upstream?.behind) return { remote: peers.upstream.name, behind: peers.upstream.behind };
    const peer = peers.peers.find(candidate => candidate.state === "current" && candidate.behind > 0);
    return peer ? { remote: `${peer.hostname}:${peer.rootPath}`, behind: peer.behind } : null;
  }
}

export const GitPeerSyncModeSchema = z.enum(["merge", "rebase"]);
export type GitPeerSyncMode = z.infer<typeof GitPeerSyncModeSchema>;
export const GitPeerPullModeSchema = GitPeerSyncModeSchema.or(z.literal("fastForward"));
export type GitPeerPullMode = z.infer<typeof GitPeerPullModeSchema>;
const transferMode = GitPeerPullModeSchema;

/**
 * A peer folder is a remote: `pull` integrates its commits into `location` alone; `push` fast-forwards the peer to
 * `location` and refuses while any remote holds commits `location` lacks. A `force` push replaces the peer's branch
 * instead, refusing while the peer holds any commit without an equivalent in `location`.
 */
export const GitPeerTransferSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("pull"), location: ProjectLocationReferenceSchema, peer: GitPeerAddressSchema, mode: transferMode }).strict(),
  z.object({
    action: z.literal("push"), location: ProjectLocationReferenceSchema, peer: GitPeerAddressSchema, force: z.boolean().optional(),
  }).strict(),
]);
export type GitPeerTransfer = z.infer<typeof GitPeerTransferSchema>;

/** `replace` moves the branch to the incoming tip, dropping only commits the incoming history carries equivalents of. */
const integrationMode = z.enum(["fastForward", "replay", "merge", "replace"]);

export const GitPeerIntegrationResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("current") }).strict(),
  z.object({
    kind: z.literal("applied"), mode: integrationMode, fromSha: sha, toSha: sha,
    warnings: z.array(z.string().max(512)),
  }).strict(),
  z.object({ kind: z.literal("blocked"), reason: failure, conflicts: z.array(z.string()) }).strict(),
]);
export type GitPeerIntegrationResult = z.infer<typeof GitPeerIntegrationResultSchema>;

export const GitPeerIntegrationSnapshotSchema = z.object({
  head: sha, incoming: sha, ahead: count, behind: count,
}).strict();
export type GitPeerIntegrationSnapshot = z.infer<typeof GitPeerIntegrationSnapshotSchema>;

export const GitPeerTransferResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("current") }).strict(),
  z.object({
    kind: z.literal("applied"), mode: transferMode.or(z.literal("replace")), fromSha: sha, toSha: sha,
    warnings: z.array(z.string().max(512)),
  }).strict(),
  z.object({
    kind: z.literal("blocked"), location: GitPeerAddressSchema,
    progress: z.enum(["none", "uncertain"]),
    reason: z.string().max(1024), conflicts: z.array(z.string()),
  }).strict(),
]);
export type GitPeerTransferResult = z.infer<typeof GitPeerTransferResultSchema>;

export const GIT_PEER_ROUTES = {
  haves: "/daemon/git-peer/haves",
  bundle: "/daemon/git-peer/bundle",
  receive: "/daemon/git-peer/receive",
  inspect: "/daemon/git-peer/integration/inspect",
  integrate: "/daemon/git-peer/integration/apply",
  cloneBundle: "/daemon/git-peer/clone/bundle",
  cloneReceive: "/daemon/git-peer/clone/receive",
  cloneInto: "/daemon/git-peer/clone/into",
  arcBundle: "/daemon/git-peer/arc/bundle",
  arcReceive: "/daemon/git-peer/arc/receive",
  mirrorHaves: "/daemon/git-peer/mirror/haves",
  mirrorBundle: "/daemon/git-peer/mirror/bundle",
  mirrorReceive: "/daemon/git-peer/mirror/receive",
} as const;
export const GIT_PEER_TIP_HEADER = "x-workbench-git-tip";
/** Carries a clone bundle's manifest as base64url JSON beside its body. */
export const GIT_PEER_CLONE_MANIFEST_HEADER = "x-workbench-git-clone";

/** What a clone receiver recreates beside the bundle's refs: its project identity, origin, object format and checkout. */
export const GitPeerCloneManifestSchema = z.object({
  /** The sender's `workbench.identity`; every Workbench copy of an origin-less repository carries one. */
  identity: z.uuid().nullable(),
  /** A network origin URL; local and `file:` origins stay home. */
  origin: z.string().min(1).max(2048).nullable(),
  objectFormat: z.enum(["sha1", "sha256"]),
  head: z.object({ branch: GitBranchNameSchema.nullable(), commit: sha }).strict(),
  /** The checked-out branch's upstream branch on origin, such as `main`. */
  upstream: GitBranchNameSchema.nullable(),
}).strict();
export type GitPeerCloneManifest = z.infer<typeof GitPeerCloneManifestSchema>;
const nestedPath = z.string().min(1).max(4096);
/** `path`: a populated submodule inside the folder, folder-relative with forward slashes; null for the folder itself. */
export const GitPeerCloneBundleRequestSchema = z.object({ projectId: ProjectIdSchema, path: nestedPath.nullable().default(null) }).strict();
/**
 * Beside a folder's own clone bundle, its populated submodules as a base64url JSON array of folder-relative paths, parents
 * first; separate from the manifest so receivers that predate submodule copies still read it.
 */
export const GIT_PEER_CLONE_SUBMODULES_HEADER = "x-workbench-git-clone-submodules";
export const GitPeerCloneSubmodulesSchema = z.array(nestedPath).max(256);
/** The bundle streams as the request body. */
export const GitPeerCloneReceiveQuerySchema = z.object({
  parentPath: z.string().min(1).max(4096), name: z.string().min(1).max(255), manifest: z.string().min(1).max(8192),
}).strict();
/** A clone into the empty folder `path` inside an existing project folder, folder-relative; the bundle streams as the body. */
export const GitPeerCloneIntoQuerySchema = z.object({ projectId: ProjectIdSchema, path: nestedPath, manifest: z.string().min(1).max(8192) }).strict();
export const GitPeerCloneIntoResultSchema = z.object({ origin: z.string().min(1).max(2048).nullable() }).strict();
/** A daemon's agent asks, through an app relay, to copy another daemon's folder into `path` of one of its own folders. */
export const GitPeerCloneIntoRequestSchema = z.object({ source: GitPeerAddressSchema, projectId: ProjectIdSchema, path: nestedPath }).strict();
export type GitPeerCloneIntoRequest = z.infer<typeof GitPeerCloneIntoRequestSchema>;
export const GitPeerCloneIntoOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cloned"), origin: z.string().min(1).max(2048).nullable() }).strict(),
  z.object({ kind: z.literal("failed"), failure: z.string().max(1024) }).strict(),
]);
export type GitPeerCloneIntoOutcome = z.infer<typeof GitPeerCloneIntoOutcomeSchema>;
/** A browser request to clone one folder into a new project folder on any daemon. */
export const GitPeerCloneSchema = z.object({
  source: GitPeerAddressSchema,
  destination: z.object({ daemonId: DaemonIdSchema, parentPath: z.string().min(1).max(4096), name: z.string().min(1).max(255) }).strict(),
}).strict();
export type GitPeerClone = z.infer<typeof GitPeerCloneSchema>;
/** Marks a receive that records a tip the receiver already holds, so no bundle body follows. */
export const GIT_PEER_NO_BUNDLE_HEADER = "x-workbench-git-no-bundle";

/** Commits the receiver already holds, so the sender's bundle carries only what is new. */
export const GitPeerHavesRequestSchema = z.object({
  projectId: ProjectIdSchema, peer: GitPeerAddressSchema, branch: GitBranchNameSchema,
}).strict();
export const GitPeerHavesResultSchema = z.object({ haves: z.array(sha).max(8) }).strict();
export const GitPeerBundleRequestSchema = z.object({
  projectId: ProjectIdSchema, branch: GitBranchNameSchema, haves: z.array(sha).max(8),
}).strict();
/** The bundle streams as the request body; an empty body records a tip the receiver already holds. */
export const GitPeerReceiveQuerySchema = z.object({
  projectId: ProjectIdSchema, peerDaemonId: DaemonIdSchema, peerProjectId: ProjectIdSchema,
  branch: GitBranchNameSchema, tip: sha,
}).strict();
export const GitPeerReceiveResultSchema = z.object({ tip: sha }).strict();
export const GitPeerIntegrateRequestSchema = GitPeerHavesRequestSchema.extend({
  expectedHead: sha,
  incoming: sha,
  mode: integrationMode,
}).strict();
export type GitPeerApplyOptions = Pick<z.infer<typeof GitPeerIntegrateRequestSchema>, "expectedHead" | "incoming" | "mode">;

/** A daemon's agent asks, through an app relay, to fetch a named peer's branch into one of its folders for `wb git integrate`. */
export const GitPeerFetchQuestionSchema = z.object({
  projectId: ProjectIdSchema,
  branch: GitBranchNameSchema,
  /** The peer's hostname, matched case-insensitively. */
  host: z.string().min(1).max(255),
  /** A path suffix telling apart several folders on that host. */
  folder: z.string().min(1).max(4096).nullable(),
}).strict();
export type GitPeerFetchQuestion = z.infer<typeof GitPeerFetchQuestionSchema>;
export const GitPeerFetchOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fetched"), peer: GitPeerAddressSchema, hostname: z.string(), rootPath: z.string(), tip: sha }).strict(),
  z.object({ kind: z.literal("failed"), failure: z.string().max(1024) }).strict(),
]);
export type GitPeerFetchOutcome = z.infer<typeof GitPeerFetchOutcomeSchema>;
