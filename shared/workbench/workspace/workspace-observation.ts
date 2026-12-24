/*
 * Exports:
 * - WorkspaceSourcePhaseSchema/WorkspaceSourcePhase: independently observed source freshness.
 * - WorkspaceTranscriptStateSchema/WorkspaceTranscriptState: caller-local transcript subscription freshness.
 * - DaemonWorkspaceQuerySchema/DaemonWorkspaceQuery: demanded daemon facts (incl. the running checkout's `update` position, the machine's `gitRuntime`, a project's unclaimed working-tree `workingTreeSummary`, its `branchPosition` against peers and a provider's `accountLimits`), independent of socket selection.
 * - DaemonWorkspaceObserveSchema/DaemonWorkspaceObserve: named daemon observation arguments.
 * - DaemonWorkspaceObservationSchema/DaemonWorkspaceObservation: versioned partial daemon results.
 * - WorkspaceProjectReferenceSchema/WorkspaceProjectReference: registered project or explicit observed location.
 * - WorkspaceQuerySchema/WorkspaceQuery: browser workspace intents without transport destinations (incl. relayed `daemonUpdate`, every connected daemon's `gitRuntimes`, the app's `reloadOperation` and `userAvailability`, a folder's `gitPeers`, its paged `gitHistory`, `gitBranches` and `gitStashes`).
 * - WorkspaceDaemonFactSchema/WorkspaceDaemonFact: app-owned daemon connection facts.
 * - WorkspaceProjectsSchema/WorkspaceProjects: merged and not-yet-registered projects.
 * - WorkspaceProjectGroupsSchema/WorkspaceProjectGroups: app-owned cross-daemon sidebar project pools.
 * - WorkspaceThreadRowsSchema/WorkspaceThreadRows: selected sidebar membership (members, placement keys, home folders) per listed location.
 * - WorkspaceThreadMemberSchema/WorkspaceThreadMember: one listed thread (with its lean row) or draft, with its location.
 * - WorkspaceThreadPlacementSchema/WorkspaceThreadPlacement/WorkspaceThreadPlacementItem/WorkspaceThreadHomeFolder: the combined
 *   sidebar sections as placement keys, plus folders whose members may sit in any section and project.
 * - WorkspaceThreadOwnerSchema/WorkspaceThreadOwner: resolved ownership or a scoped unresolved result.
 * - WorkspaceObservationSchema/WorkspaceObservation: independently revisioned app query results.
 * - WorkspaceObserveSchema/WorkspaceObserve: replace one named observation's arguments.
 * - WorkspaceReleaseSchema: release only the matching observation generation.
 * - WORKSPACE_RETARGET_METHOD/DaemonWorkspaceRetargetSchema/WorkspaceRetargetSchema/WorkspaceRetargetResultSchema: swap a live observation's arguments, answered with a delta.
 * - RETARGETABLE_QUERY_KINDS: batch kinds that accept a retarget.
 * - ThreadSummariesPatchSchema/ThreadSummariesPatch/diffThreadSummaryIds/applyThreadSummariesPatch: a summary batch's gained and lost ids.
 * - WorkspaceThreadSummarySchema/WorkspaceThreadSummariesSchema: located thread summaries a `threadSummaries` batch returns, keyed by thread id.
 * - WORKSPACE_OBSERVE_METHOD/WORKSPACE_RELEASE_METHOD/WORKSPACE_UPDATED_METHOD: shared observation protocol.
 * - WORKSPACE_DELTA_METHOD/WorkspaceObservationDeltaSchema/WorkspaceObservationDelta: keyed delta onto one observation revision.
 * - WorkspaceArchivedThreadsSchema/WorkspaceArchivedThreads: paged archived members with per-project totals.
 * - daemonObservationShape/workspaceObservationShape: how each observation kind decomposes into keyed deltas.
 * Queries include live `projectSelection` demand, a document's `projectLanguage` facts, a thread's `threadVis` sessions and one
 * stored `visSnapshot`.
 */
import { z } from "workbench-shared/schema";
import { ProjectFileSnapshotSchema } from "../project/project-file";
import { LanguageDiagnosticSchema, LanguageDocumentFactSchema, type LanguageDiagnostic } from "../language/project-language";
import {
  DaemonIdSchema, FolderIdSchema, LogicalProjectIdSchema, ProjectIdSchema, ProjectIdentityKeySchema,
  ThreadReferenceSchema, WorkbenchThreadIdSchema,
} from "../identity";
import { CanonicalThreadDisplayKeySchema } from "../thread/thread-display-layout";
import { HOME_FOLDER_PRIORITIES } from "../thread/home-folders";
import {
  WorkbenchProjectStateUpdateSchema, WorkbenchProjectsPayloadSchema, WorkbenchProjectOptionSchema,
  WorkbenchProjectSnapshotSchema, WorkbenchProjectTreeNodeSchema, WorkbenchProjectTreeNodeFieldsSchema,
} from "../project/project-state";
import {
  ProjectLocationReferenceSchema, WorkbenchProjectLocationsPayloadSchema,
} from "../project/project-location";
import {
  WorkbenchProjectThreadSummarySchema, WorkbenchThreadSidebarEntrySchema,
  WorkbenchThreadSidebarSnapshotSchema, WorkbenchThreadObservationSnapshotSchema,
  WorkbenchProjectThreadSummaryCountsSchema, WorkbenchPinnedThreadSummaryEntrySchema,
  WorkbenchProjectThreadSummaryEntrySchema, ThreadRuntimeRecordSchema, ThreadRuntimeSchema,
} from "../thread/thread-state";
import { WorkbenchThreadIdentityResolutionSchema } from "../thread/workbench-thread-identity";
import { LocatedThreadSummariesSchema, LocatedThreadSummarySchema, ThreadSummarySchema } from "../thread/thread-summary";
import { PresentationSnapshotSchema } from "../../state/workbench-presentation-state";
import type { WorkbenchClientStateResponse } from "../../state/workbench-client-state";
import { conformWorkbenchClientStateResponse } from "../../state/workbench-client-state-conformance";
import { appStateClientTables } from "../../state/workbench-app-state-schema";
import { tablePrimaryKeyColumns } from "../../database/schema/schema-definition";
import { WorkbenchNetworkSnapshotSchema } from "../../http/workbench-network";
import { PredictedInstallationUpdateSchema } from "../installation-update-prediction";
import { DaemonReloadDirtEnvelopeSchema, ReloadDirtScopeSchema } from "../../reload/reload-dirt-scope";
import { DeviceReloadOperationSchema } from "../../reload/device-reload-operation";
import { WorkbenchSearchRequestSchema } from "../search/workbench-search";
import { WorkspaceSearchResponseSchema } from "./workspace-commands";
import { WorkbenchStatsReadRequestSchema } from "../stats/workbench-stats-contract";
import { WorkbenchStatsObservedResponseSchema } from "../stats/workbench-stats-conformance";
import { statsDataShape } from "../stats/workbench-stats-observation-shape";
import { ObservationDeltaSchema, observationShape, type ObservationShape } from "./observation-patch";
import { WorkingTreeSummarySchema } from "../git/working-tree-contracts";
import { GitRuntimeStatusSchema, GitRuntimesSchema } from "../git/git-runtime";
import { GitBranchPositionSchema, GitPeerAddressSchema, GitPeerCommitSchema, GitPeerCommitsRequestSchema, GitPeerCommitsSchema, WorkspaceGitPeersSchema } from "../git/git-peer-contracts";
import { GitHistoryCommitSchema, GitHistoryRequestSchema, GitHistorySchema } from "../git/git-history-contracts";
import { GitBranchListSchema, GitBranchSchema, GitStashEntrySchema, GitStashListSchema } from "../git/git-object-contracts";
import { WorkbenchAccountLimitsSchema } from "../provider/provider-account";
import { ProviderKeySchema } from "../provider/provider-key";
import { VisSnapshotKindSchema, VisSnapshotSchema, VisThreadSchema, type VisLiveSession } from "../vis/vis-contract";
import {
  WorkbenchThreadSidebarRowSchema, WorkbenchThreadSidebarRowSnapshotSchema, WorkbenchThreadSidebarThreadRowSchema,
  WorkbenchThreadSidebarRowVersionSchema, sidebarRowKey,
} from "../thread/thread-sidebar-row";

export const WORKSPACE_OBSERVE_METHOD = "workspace/observe";
export const WORKSPACE_RELEASE_METHOD = "workspace/release";
export const WORKSPACE_UPDATED_METHOD = "workspace/updated";
export const WORKSPACE_DELTA_METHOD = "workspace/delta";
export const WORKSPACE_RETARGET_METHOD = "workspace/retarget";

export const WorkspaceSourcePhaseSchema = z.enum(["pending", "current", "stale", "failed", "unavailable"]);
export type WorkspaceSourcePhase = z.infer<typeof WorkspaceSourcePhaseSchema>;
const failure = z.string().max(512).nullable();
export const WorkspaceTranscriptStateSchema = z.object({
  subscriptionId: z.string().min(1).max(256), phase: WorkspaceSourcePhaseSchema, failure,
}).strict();
export type WorkspaceTranscriptState = z.infer<typeof WorkspaceTranscriptStateSchema>;
const revision = z.number().int().nonnegative();
/** Archived rows are paged newest-first; the caller grows `limit` to see more. */
const archivedLimit = z.number().int().min(1).max(500);
/** Settled subagents active before this time (epoch ms) stay out of a thread observation; absent lists every one, as older browsers expect. */
const settledSince = z.number().int().nonnegative();
const envelope = {
  subscriptionId: z.uuid(),
  generation: revision,
  revision,
  phase: WorkspaceSourcePhaseSchema,
  failure,
};

export const DaemonWorkspaceQuerySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("projectSelection"), projectIds: z.array(ProjectIdSchema) }).strict(),
  z.object({ kind: z.literal("runtime") }).strict(),
  z.object({ kind: z.literal("update") }).strict(),
  z.object({ kind: z.literal("gitRuntime") }).strict(),
  z.object({ kind: z.literal("catalogue") }).strict(),
  z.object({ kind: z.literal("summaries") }).strict(),
  z.object({ kind: z.literal("projectPlacement") }).strict(),
  z.object({
    kind: z.literal("projectThreads"), projectIds: z.array(ProjectIdSchema),
    sidebarRowVersion: WorkbenchThreadSidebarRowVersionSchema.optional(),
  }).strict(),
  z.object({ kind: z.literal("projectTree"), projectId: ProjectIdSchema }).strict(),
  z.object({ kind: z.literal("projectFile"), projectId: ProjectIdSchema, path: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("projectLanguage"), projectId: ProjectIdSchema, path: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("workingTreeSummary"), projectId: ProjectIdSchema }).strict(),
  z.object({ kind: z.literal("branchPosition"), projectId: ProjectIdSchema, peers: z.array(GitPeerAddressSchema).max(32) }).strict(),
  GitPeerCommitsRequestSchema.extend({ kind: z.literal("branchCommits"), projectId: ProjectIdSchema }).strict(),
  GitHistoryRequestSchema.extend({ kind: z.literal("branchHistory"), projectId: ProjectIdSchema }).strict(),
  z.object({ kind: z.literal("branchList"), projectId: ProjectIdSchema }).strict(),
  z.object({ kind: z.literal("stashList"), projectId: ProjectIdSchema }).strict(),
  z.object({ kind: z.literal("accountLimits"), provider: ProviderKeySchema }).strict(),
  z.object({ kind: z.literal("threadIdentity"), threadId: ThreadReferenceSchema }).strict(),
  z.object({
    kind: z.literal("thread"), projectId: ProjectIdSchema, threadId: ThreadReferenceSchema,
    settledSince: settledSince.optional(), focusThreadId: ThreadReferenceSchema.optional(),
  }).strict(),
  z.object({ kind: z.literal("stats"), request: WorkbenchStatsReadRequestSchema }).strict(),
  z.object({ kind: z.literal("archivedThreads"), projectIds: z.array(ProjectIdSchema), limit: archivedLimit }).strict(),
  z.object({ kind: z.literal("threadVis"), threadId: ThreadReferenceSchema }).strict(),
  z.object({ kind: z.literal("visSnapshot"), sessionId: z.uuid(), snapshotKind: VisSnapshotKindSchema }).strict(),
  /** One batch of thread summaries; callers retarget the id set instead of observing each thread. */
  z.object({ kind: z.literal("threadSummaries"), threadIds: z.array(ThreadReferenceSchema) }).strict(),
]);
export type DaemonWorkspaceQuery = z.infer<typeof DaemonWorkspaceQuerySchema>;
export const DaemonWorkspaceObserveSchema = z.object({
  subscriptionId: z.uuid(),
  generation: revision,
  query: DaemonWorkspaceQuerySchema,
}).strict();
export type DaemonWorkspaceObserve = z.infer<typeof DaemonWorkspaceObserveSchema>;
export const WorkspaceReleaseSchema = z.object({
  subscriptionId: z.uuid(),
  generation: revision,
}).strict();
/** The ids a `threadSummaries` batch gains and loses, instead of resending every id it holds. */
export const ThreadSummariesPatchSchema = z.object({
  kind: z.literal("threadSummaries"),
  add: z.array(ThreadReferenceSchema),
  remove: z.array(ThreadReferenceSchema),
}).strict();
export type ThreadSummariesPatch = z.infer<typeof ThreadSummariesPatchSchema>;
const retargetPatch = z.object({ subscriptionId: z.uuid(), generation: revision, patch: ThreadSummariesPatchSchema }).strict();
/**
 * Swap a live observation's arguments for the same kind, as a whole query or a summary-id patch; the change arrives
 * as an ordinary delta against its last value.
 */
export const DaemonWorkspaceRetargetSchema = z.union([DaemonWorkspaceObserveSchema, retargetPatch]);
export type DaemonWorkspaceRetarget = z.infer<typeof DaemonWorkspaceRetargetSchema>;
export const WorkspaceRetargetResultSchema = z.object({ revision }).strict();

/** The patch turning `from` into `to`, or null when nothing changes. */
export function diffThreadSummaryIds(from: readonly string[], to: readonly string[]): ThreadSummariesPatch | null {
  const before = new Set(from);
  const after = new Set(to);
  const add = [...after].filter(id => !before.has(id)).map(id => ThreadReferenceSchema.parse(id));
  const remove = [...before].filter(id => !after.has(id)).map(id => ThreadReferenceSchema.parse(id));
  return add.length || remove.length ? { kind: "threadSummaries", add, remove } : null;
}

/** The sorted id set a patch leaves, matching how batches order their ids. */
export function applyThreadSummariesPatch(threadIds: readonly string[], patch: ThreadSummariesPatch) {
  const removed = new Set<string>(patch.remove);
  return [...new Set([...threadIds.filter(id => !removed.has(id)), ...patch.add])].sort()
    .map(id => ThreadReferenceSchema.parse(id));
}
/** Batch kinds a sole observer retargets in place on the daemon and app alike, so the change ships as a delta. */
export const RETARGETABLE_QUERY_KINDS: ReadonlySet<string> = new Set([
  "threadSummaries", "projectSelection", "projectThreads", "archivedThreads", "thread",
] satisfies Array<DaemonWorkspaceQuery["kind"]>);

/**
 * One stats section. `refinement` stays pending while published data is provisional: claim hotspots arrive
 * before rename history is merged. Sections without a refinement step publish it as current.
 */
const statsObservation = {
  refinement: WorkspaceSourcePhaseSchema,
  data: WorkbenchStatsObservedResponseSchema.nullable(),
};

const projectRows = z.object({
  projectId: ProjectIdSchema,
  phase: WorkspaceSourcePhaseSchema,
  failure,
  sidebar: WorkbenchThreadSidebarRowSnapshotSchema.nullable(),
}).strict();
const archivedProject = z.object({
  projectId: ProjectIdSchema,
  phase: WorkspaceSourcePhaseSchema,
  failure,
  total: z.number().int().nonnegative(),
  rows: z.array(WorkbenchThreadSidebarRowSchema),
}).strict();

export const DaemonWorkspaceObservationSchema = z.discriminatedUnion("kind", [
  z.object({ ...envelope, kind: z.literal("projectFile"), data: ProjectFileSnapshotSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("projectLanguage"), data: LanguageDocumentFactSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("projectSelection") }).strict(),
  z.object({ ...envelope, kind: z.literal("runtime"), data: DaemonReloadDirtEnvelopeSchema.shape.snapshot }).strict(),
  // Null until a daemon owns installation updates; the observation then stays pending.
  z.object({ ...envelope, kind: z.literal("update"), data: PredictedInstallationUpdateSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("gitRuntime"), data: GitRuntimeStatusSchema.nullable() }).strict(),
  z.object({
    ...envelope, kind: z.literal("catalogue"),
    catalogue: WorkbenchProjectsPayloadSchema.nullable(),
    locations: WorkbenchProjectLocationsPayloadSchema.nullable(),
  }).strict(),
  z.object({
    ...envelope, kind: z.literal("summaries"),
    projects: z.array(WorkbenchProjectThreadSummarySchema),
    pendingProjectIds: z.array(ProjectIdSchema),
    failures: z.array(z.object({ projectId: ProjectIdSchema, message: z.string().max(512) }).strict()),
  }).strict(),
  z.object({
    ...envelope, kind: z.literal("projectPlacement"),
    projects: z.array(z.object({ projectId: ProjectIdSchema, hasUnarchivedWork: z.boolean() }).strict()),
    pendingProjectIds: z.array(ProjectIdSchema),
    failures: z.array(z.object({ projectId: ProjectIdSchema, message: z.string().max(512) }).strict()),
  }).strict(),
  z.object({
    ...envelope, kind: z.literal("projectThreads"), projects: z.array(projectRows),
  }).strict(),
  z.object({
    ...envelope, kind: z.literal("projectTree"), project: WorkbenchProjectStateUpdateSchema.nullable(),
  }).strict(),
  z.object({
    ...envelope, kind: z.literal("workingTreeSummary"), summary: WorkingTreeSummarySchema.nullable(),
  }).strict(),
  z.object({ ...envelope, kind: z.literal("branchPosition"), position: GitBranchPositionSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("branchCommits"), data: GitPeerCommitsSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("branchHistory"), data: GitHistorySchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("branchList"), data: GitBranchListSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("stashList"), data: GitStashListSchema.nullable() }).strict(),
  z.object({
    ...envelope, kind: z.literal("accountLimits"), limits: WorkbenchAccountLimitsSchema.nullable(),
  }).strict(),
  z.object({
    ...envelope, kind: z.literal("threadIdentity"), identity: WorkbenchThreadIdentityResolutionSchema.nullable(),
  }).strict(),
  z.object({
    ...envelope, kind: z.literal("thread"), data: WorkbenchThreadObservationSnapshotSchema.nullable(),
    runtime: ThreadRuntimeRecordSchema.default({}),
  }).strict(),
  z.object({ ...envelope, kind: z.literal("stats"), ...statsObservation }).strict(),
  z.object({ ...envelope, kind: z.literal("archivedThreads"), projects: z.array(archivedProject) }).strict(),
  z.object({ ...envelope, kind: z.literal("threadVis"), data: VisThreadSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("visSnapshot"), data: VisSnapshotSchema.nullable() }).strict(),
  /** Every requested thread this daemon holds, with its project; null for threads it does not hold. */
  z.object({ ...envelope, kind: z.literal("threadSummaries"), summaries: LocatedThreadSummariesSchema }).strict(),
]);
export type DaemonWorkspaceObservation = z.infer<typeof DaemonWorkspaceObservationSchema>;

export const WorkspaceProjectReferenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("logical"), projectId: LogicalProjectIdSchema }).strict(),
  z.object({ kind: z.literal("location"), location: ProjectLocationReferenceSchema }).strict(),
]);
export type WorkspaceProjectReference = z.infer<typeof WorkspaceProjectReferenceSchema>;

export const WorkspaceQuerySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("projectSelection"), projects: z.array(WorkspaceProjectReferenceSchema) }).strict(),
  z.object({ kind: z.literal("search"), request: WorkbenchSearchRequestSchema }).strict(),
  z.object({ kind: z.literal("daemonRuntime"), daemonId: DaemonIdSchema.optional() }).strict(),
  z.object({ kind: z.literal("daemonUpdate"), daemonId: DaemonIdSchema.optional() }).strict(),
  /** Every connected daemon's Git, for the settings attention pips. */
  z.object({ kind: z.literal("gitRuntimes") }).strict(),
  z.object({ kind: z.literal("network") }).strict(),
  z.object({ kind: z.literal("projects"), daemonIds: z.array(DaemonIdSchema).optional() }).strict(),
  z.object({ kind: z.literal("projectGroups") }).strict(),
  z.object({
    kind: z.literal("projectThreads"),
    projects: z.array(WorkspaceProjectReferenceSchema).nullable(),
    sidebarRowVersion: WorkbenchThreadSidebarRowVersionSchema.optional(),
    /** Settled threads the sidebar shows (0 while its section is closed); absent lists every one, as older browsers expect. */
    settledLimit: z.number().int().nonnegative().optional(),
  }).strict(),
  z.object({ kind: z.literal("projectTree"), location: ProjectLocationReferenceSchema }).strict(),
  z.object({ kind: z.literal("projectFile"), location: ProjectLocationReferenceSchema, path: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("projectLanguage"), location: ProjectLocationReferenceSchema, path: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("workingTreeSummary"), location: ProjectLocationReferenceSchema }).strict(),
  /** The folder's branch against its logical project's other visible folders on other daemons. */
  z.object({ kind: z.literal("gitPeers"), location: ProjectLocationReferenceSchema }).strict(),
  GitPeerCommitsRequestSchema.extend({ kind: z.literal("gitPeerCommits"), location: ProjectLocationReferenceSchema }).strict(),
  /** The folder's HEAD history, newest first; the caller grows `limit` as it scrolls. */
  GitHistoryRequestSchema.extend({ kind: z.literal("gitHistory"), location: ProjectLocationReferenceSchema }).strict(),
  /** The folder's local branches with upstream counts. */
  z.object({ kind: z.literal("gitBranches"), location: ProjectLocationReferenceSchema }).strict(),
  /** The folder's stashes, newest first. */
  z.object({ kind: z.literal("gitStashes"), location: ProjectLocationReferenceSchema }).strict(),
  /** `daemonId` null observes the app's attached daemon. */
  z.object({ kind: z.literal("accountLimits"), provider: ProviderKeySchema, daemonId: DaemonIdSchema.nullable() }).strict(),
  z.object({ kind: z.literal("threadOwner"), threadId: ThreadReferenceSchema }).strict(),
  z.object({
    kind: z.literal("thread"), threadId: ThreadReferenceSchema, settledSince: settledSince.optional(),
    /** The open subagent tab; it stays listed however long ago it settled. */
    focusThreadId: ThreadReferenceSchema.optional(),
  }).strict(),
  z.object({ kind: z.literal("presentation") }).strict(),
  z.object({
    kind: z.literal("appState"), browserStateId: z.uuid().nullable(),
    schemaVersion: revision.optional(),
  }).strict(),
  z.object({ kind: z.literal("runtime") }).strict(),
  /** The app's one away/available fact, shared by every browser and told to every daemon. */
  z.object({ kind: z.literal("userAvailability") }).strict(),
  z.object({ kind: z.literal("reloadOperation") }).strict(),
  /** Merged across every daemon holding the referenced projects; null reads every project on every daemon. */
  z.object({
    kind: z.literal("stats"),
    projects: z.array(WorkspaceProjectReferenceSchema).nullable(),
    request: WorkbenchStatsReadRequestSchema.omit({ projectIds: true }),
  }).strict(),
  z.object({
    kind: z.literal("archivedThreads"),
    projects: z.array(WorkspaceProjectReferenceSchema).nullable(),
    limit: archivedLimit,
  }).strict(),
  /** A thread's live vis sessions, from the daemon that owns the thread. */
  z.object({ kind: z.literal("threadVis"), threadId: ThreadReferenceSchema }).strict(),
  /** One stored vis moment; the thread routes it to its daemon. */
  z.object({ kind: z.literal("visSnapshot"), threadId: ThreadReferenceSchema, sessionId: z.uuid(), snapshotKind: VisSnapshotKindSchema }).strict(),
  /** Summaries for every thread a page shows, wherever each lives; the browser retargets one batch as displays mount. */
  z.object({ kind: z.literal("threadSummaries"), threadIds: z.array(ThreadReferenceSchema) }).strict(),
]);
export type WorkspaceQuery = z.infer<typeof WorkspaceQuerySchema>;
/** Swap a live observation's arguments for the same kind, as a whole query or a summary-id patch. */
export const WorkspaceRetargetSchema = z.union([z.object({
  subscriptionId: z.uuid(),
  generation: revision,
  query: WorkspaceQuerySchema,
}).strict(), retargetPatch]);
export type WorkspaceRetarget = z.infer<typeof WorkspaceRetargetSchema>;

export const WorkspaceDaemonFactSchema = z.object({
  daemonId: DaemonIdSchema,
  hostname: z.string(),
  connection: z.enum(["idle", "connecting", "current", "reconnecting", "sleeping", "failed", "revoked"]),
  generation: revision,
  failure,
}).strict();
export type WorkspaceDaemonFact = z.infer<typeof WorkspaceDaemonFactSchema>;

const logicalProject = z.object({
  id: LogicalProjectIdSchema,
  matchKey: z.string(),
  label: z.string(),
  storedLabel: z.string().optional(),
  displayName: z.string().optional(),
  displayPath: z.string().nullable().optional(),
  locations: z.array(z.object({
    target: ProjectLocationReferenceSchema,
    daemonId: DaemonIdSchema,
    hostname: z.string(),
    name: z.string(),
    rootPath: z.string(),
    displayPath: z.string().optional(),
    project: WorkbenchProjectOptionSchema.nullable(),
  }).strict()),
  observedLocations: z.array(z.object({
    daemonId: DaemonIdSchema,
    projectId: ProjectIdSchema,
    hostname: z.string(),
    rootPath: z.string(),
    project: WorkbenchProjectOptionSchema,
  }).strict()).optional(),
  hiddenLocations: z.array(z.object({
    daemonId: DaemonIdSchema, projectId: ProjectIdSchema, hostname: z.string(), rootPath: z.string(),
  }).strict()).optional(),
}).strict();
const summary = z.object({
  counts: WorkbenchProjectThreadSummaryCountsSchema,
  lastThreadUpdateAt: z.number().nullable(),
  pinnedThreads: z.array(z.object({
    location: ProjectLocationReferenceSchema, entry: WorkbenchPinnedThreadSummaryEntrySchema,
  }).strict()),
  unsettledThreads: z.array(z.object({
    location: ProjectLocationReferenceSchema, entry: WorkbenchProjectThreadSummaryEntrySchema,
  }).strict()),
}).strict();
const sourceQuery = z.object({
  daemonId: DaemonIdSchema, phase: WorkspaceSourcePhaseSchema, failure,
}).strict();

export const WorkspaceProjectsSchema = z.object({
  projects: z.array(logicalProject),
  observedProjects: z.array(z.object({
    identityKey: ProjectIdentityKeySchema,
    locations: z.array(z.object({
      location: ProjectLocationReferenceSchema,
      hostname: z.string(),
      project: WorkbenchProjectOptionSchema,
    }).strict()),
    registrationFailure: failure,
  }).strict()),
  summaries: z.record(z.string(), summary),
  sources: z.array(WorkspaceDaemonFactSchema),
  catalogues: z.array(sourceQuery).default([]),
  navigation: z.array(sourceQuery).default([]),
}).strict();
export type WorkspaceProjects = z.infer<typeof WorkspaceProjectsSchema>;

export const WorkspaceProjectGroupsSchema = z.object({
  orderedProjectIds: z.array(LogicalProjectIdSchema),
  unsettledProjectIds: z.array(LogicalProjectIdSchema),
  unarchivedProjectIds: z.array(LogicalProjectIdSchema),
}).strict();
export type WorkspaceProjectGroups = z.infer<typeof WorkspaceProjectGroupsSchema>;

/** Older app servers name a thread member by `identity: { harness, threadId }`. */
function fromLegacyThreadMemberRef(value: unknown) {
  if (typeof value !== "object" || value === null || !("identity" in value)) return value;
  const { identity, ...rest } = value as { identity: unknown };
  return typeof identity === "object" && identity !== null && "threadId" in identity
    ? { ...rest, threadId: identity.threadId, ...("harness" in identity ? { provider: identity.harness } : {}) } : value;
}

/**
 * One listed sidebar thread or draft: where it lives plus what its row shows. A thread carries its lean row, so it draws
 * at once in the section placement gave it; live facts ride `threadSummaries`. Draft detail is the presentation draft.
 */
export const WorkspaceThreadMemberSchema = z.object({
  /** Delta identity, unique across every listed location. */
  key: z.string().min(1),
  /** Placement key (logical-project-qualified display key); null for rows outside a logical project. */
  homeKey: CanonicalThreadDisplayKeySchema.nullable(),
  logicalProjectId: LogicalProjectIdSchema.nullable(),
  location: ProjectLocationReferenceSchema,
  hostname: z.string(),
  rootPath: z.string(),
  observedOnly: z.boolean().optional(),
  title: z.string(),
  activityAt: z.number(),
  ref: z.preprocess(fromLegacyThreadMemberRef, z.discriminatedUnion("kind", [
    /** `row`: the lean row placement read, its direct subagents' claims and forwarded children folded on. */
    z.object({
      kind: z.literal("thread"), threadId: WorkbenchThreadIdSchema, provider: ProviderKeySchema,
      row: WorkbenchThreadSidebarThreadRowSchema,
    }).strict(),
    /**
     * `launching`: the app is launching this draft, so it stands in for its thread; `uploading` while that launch still
     * delivers the draft's files.
     */
    z.object({
      kind: z.literal("draft"), draftId: z.string().min(1),
      launching: z.literal(true).optional(), uploading: z.literal(true).optional(),
    }).strict(),
  ])),
}).strict();
export type WorkspaceThreadMember = z.infer<typeof WorkspaceThreadMemberSchema>;
const placementKey = CanonicalThreadDisplayKeySchema;
const placementItem = z.object({ kind: z.literal("thread"), key: placementKey }).strict();
/**
 * A folder holding threads of any project wherever their sections put them; each member keeps its own section. Pinned and
 * `snoozedList` folders sit in their list before `beforeKey`'s item (their own members included; null: last); a snoozed
 * one closes the active list. `launchProjectId` is where its new tasks start.
 */
const placementHomeFolder = z.object({
  folderId: FolderIdSchema, title: z.string().min(1), keys: z.array(placementKey).min(2),
  priority: z.enum(HOME_FOLDER_PRIORITIES).optional(),
  beforeKey: z.string().min(1).nullable().optional(),
  launchProjectId: LogicalProjectIdSchema.optional(),
}).strict();
/** The combined sidebar list for every listed logical project, as placement keys; browsers filter it to their selection. */
export const WorkspaceThreadPlacementSchema = z.object({
  main: z.array(placementKey),
  archived: z.array(placementKey),
  pinned: z.array(placementItem),
  snoozed: z.array(placementItem),
  /** Threads tucked into the Working section; one tucked only for its turn keeps its `main` spot, which its folder sits by. */
  working: z.array(placementKey).optional(),
  /** The first settled threads up to the query's `settledLimit`; `settledCount` counts every settled thread. */
  settled: z.array(placementItem),
  settledCount: z.number().int().nonnegative().optional(),
  homeFolders: z.array(placementHomeFolder).optional(),
}).strict();
export type WorkspaceThreadPlacement = z.infer<typeof WorkspaceThreadPlacementSchema>;
export type WorkspaceThreadPlacementItem = z.infer<typeof placementItem>;
export type WorkspaceThreadHomeFolder = z.infer<typeof placementHomeFolder>;
const WorkspaceThreadRowProjectSchema = z.object({
  location: ProjectLocationReferenceSchema,
  phase: WorkspaceSourcePhaseSchema,
  failure,
  archivedCount: z.number().int().nonnegative().optional(),
}).strict();
export const WorkspaceThreadRowsSchema = z.object({
  members: z.array(WorkspaceThreadMemberSchema),
  placement: WorkspaceThreadPlacementSchema,
  projects: z.array(WorkspaceThreadRowProjectSchema),
}).strict();
export type WorkspaceThreadRows = z.infer<typeof WorkspaceThreadRowsSchema>;
export const WorkspaceArchivedThreadsSchema = z.object({
  members: z.array(WorkspaceThreadMemberSchema),
  projects: z.array(WorkspaceThreadRowProjectSchema.omit({ archivedCount: true }).extend({ total: z.number().int().nonnegative() }).strict()),
}).strict();
export type WorkspaceArchivedThreads = z.infer<typeof WorkspaceArchivedThreadsSchema>;

/** One thread's summary with where it lives; null while its owner or summary is unknown. */
export const WorkspaceThreadSummarySchema = z.object({
  location: ProjectLocationReferenceSchema,
  logicalProjectId: LogicalProjectIdSchema.nullable(),
  summary: ThreadSummarySchema,
}).strict();
export type WorkspaceThreadSummary = z.infer<typeof WorkspaceThreadSummarySchema>;
export const WorkspaceThreadSummariesSchema = z.record(z.string().min(1), WorkspaceThreadSummarySchema.nullable());
export type WorkspaceThreadSummaries = z.infer<typeof WorkspaceThreadSummariesSchema>;

export const WorkspaceThreadOwnerSchema = z.discriminatedUnion("phase", [
  z.object({
    phase: z.literal("current"), identity: WorkbenchThreadIdentityResolutionSchema,
    location: ProjectLocationReferenceSchema,
    logicalProjectId: LogicalProjectIdSchema.nullable(),
  }).strict(),
  z.object({
    phase: z.enum(["pending", "unavailable", "conflict"]), failure,
  }).strict(),
]);
export type WorkspaceThreadOwner = z.infer<typeof WorkspaceThreadOwnerSchema>;

const appState = z.custom<WorkbenchClientStateResponse>(value =>
  conformWorkbenchClientStateResponse(value).success);
const runtime = z.object({
  frontendGeneration: z.object({ javascript: z.string(), stylesheet: z.string() }).nullable(),
  reloadDirt: z.object({
    dirtyScopes: z.array(ReloadDirtScopeSchema),
    error: failure,
    pendingScopes: z.array(z.string()),
  }).strict(),
  /** Client and host scopes the attached daemon's pending update would dirty; null without an update. */
  updateScopes: z.array(ReloadDirtScopeSchema).nullable().optional(),
}).strict();

export const WorkspaceObservationSchema = z.discriminatedUnion("kind", [
  z.object({ ...envelope, kind: z.literal("projectFile"), data: ProjectFileSnapshotSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("projectLanguage"), data: LanguageDocumentFactSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("projectSelection") }).strict(),
  z.object({ ...envelope, kind: z.literal("search"), data: WorkspaceSearchResponseSchema,
    sources: z.array(z.object({
      daemonId: DaemonIdSchema, projectId: ProjectIdSchema.nullable(),
      phase: WorkspaceSourcePhaseSchema, failure,
    }).strict()) }).strict(),
  z.object({ ...envelope, kind: z.literal("daemonRuntime"), daemonId: DaemonIdSchema.nullable(),
    data: DaemonReloadDirtEnvelopeSchema.shape.snapshot.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("daemonUpdate"), daemonId: DaemonIdSchema.nullable(),
    data: PredictedInstallationUpdateSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("gitRuntimes"), data: GitRuntimesSchema }).strict(),
  z.object({ ...envelope, kind: z.literal("network"), data: WorkbenchNetworkSnapshotSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("projects"), data: WorkspaceProjectsSchema }).strict(),
  z.object({ ...envelope, kind: z.literal("projectGroups"), data: WorkspaceProjectGroupsSchema }).strict(),
  z.object({ ...envelope, kind: z.literal("projectThreads"), data: WorkspaceThreadRowsSchema }).strict(),
  z.object({ ...envelope, kind: z.literal("projectTree"), sourceGeneration: revision.default(0),
    data: WorkbenchProjectStateUpdateSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("workingTreeSummary"), data: WorkingTreeSummarySchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("gitPeers"), data: WorkspaceGitPeersSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("gitPeerCommits"), data: GitPeerCommitsSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("gitHistory"), data: GitHistorySchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("gitBranches"), data: GitBranchListSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("gitStashes"), data: GitStashListSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("accountLimits"), data: WorkbenchAccountLimitsSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("threadOwner"), data: WorkspaceThreadOwnerSchema }).strict(),
  z.object({
    ...envelope, kind: z.literal("thread"), owner: WorkspaceThreadOwnerSchema,
    data: WorkbenchThreadObservationSnapshotSchema.nullable(),
    runtime: ThreadRuntimeRecordSchema.default({}),
  }).strict(),
  z.object({ ...envelope, kind: z.literal("presentation"), data: PresentationSnapshotSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("appState"), data: appState.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("runtime"), data: runtime.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("userAvailability"), data: z.object({ away: z.boolean() }).strict() }).strict(),
  z.object({ ...envelope, kind: z.literal("reloadOperation"), data: DeviceReloadOperationSchema }).strict(),
  z.object({ ...envelope, kind: z.literal("stats"), ...statsObservation }).strict(),
  z.object({ ...envelope, kind: z.literal("archivedThreads"), data: WorkspaceArchivedThreadsSchema }).strict(),
  z.object({ ...envelope, kind: z.literal("threadVis"), data: VisThreadSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("visSnapshot"), data: VisSnapshotSchema.nullable() }).strict(),
  z.object({ ...envelope, kind: z.literal("threadSummaries"), data: WorkspaceThreadSummariesSchema }).strict(),
]);
export type WorkspaceObservation = z.infer<typeof WorkspaceObservationSchema>;

/** A keyed delta onto exactly `baseRevision` of one observation; gaps force a fresh full value. */
export const WorkspaceObservationDeltaSchema = z.object({
  subscriptionId: z.uuid(),
  generation: revision,
  kind: z.string().min(1).max(64),
  baseRevision: revision,
  revision,
  delta: ObservationDeltaSchema,
}).strict();
export type WorkspaceObservationDelta = z.infer<typeof WorkspaceObservationDeltaSchema>;

// A busy arc lists thousands of claimed paths and hundreds of proposals; they decompose so one claim or proposal change
// ships only itself. Inner items stay loose: every arc patch revalidates the whole entry.
const pathList = observationShape.keyed((path: string) => path, z.string().min(1));
const gitArcProposals = observationShape.keyed(
  (proposal: { proposalId: string; rootId?: string }) => `${proposal.rootId ?? ""}/${proposal.proposalId}`, z.json());
// One thread joins a multi-root arc once per root; a key without the root would repeat and resend every member whole.
const gitArcMemberKey = (member: { threadId: string; rootId: string }) => `${member.threadId}:${member.rootId}`;
const gitArcShape = observationShape.object({ fields: {
  claimedPaths: pathList, stashedPaths: pathList, proposals: gitArcProposals,
  memberRefs: observationShape.keyed(gitArcMemberKey, z.json()),
  // Older daemons still patch whole members; their deltas must apply to the wire value they diffed.
  members: observationShape.keyed(gitArcMemberKey, z.json(), {
    fields: { claimedPaths: pathList, stashedPaths: pathList, proposals: gitArcProposals },
  }),
} });
const gitArcPlanShape = observationShape.object({ fields: {
  scopePaths: pathList,
  members: observationShape.keyed(gitArcMemberKey, z.json(), { fields: { scopePaths: pathList } }),
} });
const entryFields = { gitArc: gitArcShape, gitArcPlan: gitArcPlanShape };
// A row tick re-reads the entry without its arc; only arc changes conform the arc again.
const entryShape: ObservationShape = { fields: entryFields, retained: ["gitArc", "gitArcPlan"] };
// Thread-state revision counters bump on background passes with no visible change; they ride along only with real changes.
const sidebarRowsShape = observationShape.object({
  schema: WorkbenchThreadSidebarRowSnapshotSchema, incidental: ["revision"],
  fields: { entries: observationShape.keyed(sidebarRowKey, WorkbenchThreadSidebarRowSchema, entryShape) },
});
const entriesShape = (schema: z.ZodObject) => observationShape.object({
  schema, incidental: ["revision"],
  fields: { entries: observationShape.keyed(sidebarRowKey, WorkbenchThreadSidebarEntrySchema, entryShape) },
});
const catalogueShape = observationShape.object({
  // The payload schema is a transform, so the whole catalogue is validated after a delta applies.
  validate: WorkbenchProjectsPayloadSchema,
  fields: { data: observationShape.keyed((project: { id: string }) => project.id, WorkbenchProjectOptionSchema) },
});
const locationsShape = observationShape.object({
  schema: WorkbenchProjectLocationsPayloadSchema,
  fields: { data: observationShape.keyed((location: { project: { id: string } }) => location.project.id,
    WorkbenchProjectLocationsPayloadSchema.shape.data.element) },
});
// A large project's tree is hundreds of KB while git change counts churn constantly; both decompose, so a count
// tick ships one record entry and a new file ships one node under its folder.
const projectTreeNodeShape: ObservationShape = { schema: WorkbenchProjectTreeNodeFieldsSchema };
const projectTreeNodes = observationShape.keyed((node: { path: string }) => node.path, WorkbenchProjectTreeNodeSchema, projectTreeNodeShape);
projectTreeNodeShape.fields = { children: projectTreeNodes };
const projectTreeShape = observationShape.object({
  schema: WorkbenchProjectStateUpdateSchema,
  fields: { snapshot: observationShape.object({
    schema: WorkbenchProjectSnapshotSchema,
    fields: { changes: observationShape.record(WorkbenchProjectSnapshotSchema.shape.changes.valueType), tree: projectTreeNodes },
  }) },
});
const byProject = <Item extends { projectId: string }>(item: z.ZodType, shape?: ObservationShape) =>
  observationShape.keyed((value: Item) => value.projectId, item, shape);
// Members are keyed and a thread's row decomposes, so a status or activity tick ships only that member's changed fields;
// placement and folders diff by field.
const memberShape: ObservationShape = {
  fields: { ref: observationShape.object({
    fields: { row: observationShape.object({ validate: WorkbenchThreadSidebarThreadRowSchema, fields: entryFields }) },
  }) },
};
const membersShape = (schema: z.ZodObject, project: z.ZodType) => observationShape.object({
  schema,
  fields: {
    members: observationShape.keyed((member: { key: string }) => member.key, WorkspaceThreadMemberSchema, memberShape),
    projects: observationShape.keyed((item: { location: { daemonId: string; projectId: string } }) =>
      `${item.location.daemonId}/${item.location.projectId}`, project),
  },
});
const threadObservationObject: z.ZodObject = WorkbenchThreadObservationSnapshotSchema;
// A token-usage tick ships one thread's changed runtime field.
const runtimeShape = observationShape.record(ThreadRuntimeSchema, { schema: ThreadRuntimeSchema });
type SummaryEntry = { entryKind?: string; draftId?: string; threadId?: string };
const summaryEntryKey = (entry: SummaryEntry) => entry.threadId ? `thread:${entry.threadId}` : `draft:${entry.draftId ?? ""}`;
const locatedSummaryKey = (item: { location: { daemonId: string; projectId: string }; entry: SummaryEntry }) =>
  `${item.location.daemonId}/${item.location.projectId}/${summaryEntryKey(item.entry)}`;

function memberSchema<Union extends { options: readonly z.ZodObject[] }>(union: Union, kind: string) {
  const member = union.options.find(option => (option.shape.kind as z.ZodLiteral<string>).value === kind);
  if (!member) throw new Error(`Unknown observation kind ${kind}.`);
  return member;
}

/**
 * How each observation decomposes for deltas. Kinds without extra fields still diff field-by-field;
 * keyed collections keep churny lists (rows, entries, projects) at one item per change.
 */
const daemonShapes = new Map<string, ObservationShape>();
const workspaceShapes = new Map<string, ObservationShape>();

export function daemonObservationShape(kind: DaemonWorkspaceObservation["kind"]): ObservationShape {
  let shape = daemonShapes.get(kind);
  if (!shape) daemonShapes.set(kind, shape = buildDaemonObservationShape(kind));
  return shape;
}

export function workspaceObservationShape(kind: WorkspaceObservation["kind"]): ObservationShape {
  let shape = workspaceShapes.get(kind);
  if (!shape) workspaceShapes.set(kind, shape = buildWorkspaceObservationShape(kind));
  return shape;
}

// Startup resolves projects one at a time; each step drops one pending id instead of resending the shrinking list.
const pendingProjectIds = observationShape.keyed((projectId: string) => projectId, ProjectIdSchema);

function buildDaemonObservationShape(kind: DaemonWorkspaceObservation["kind"]): ObservationShape {
  const schema = memberSchema(DaemonWorkspaceObservationSchema, kind);
  switch (kind) {
    case "branchCommits": return { schema, fields: { data: peerCommitsShape } };
    case "branchHistory": return { schema, fields: { data: historyShape } };
    case "branchList": return { schema, fields: { data: branchesShape } };
    case "stashList": return { schema, fields: { data: stashesShape } };
    case "projectThreads": return { schema, fields: {
      projects: byProject(projectRows, { schema: projectRows, fields: { sidebar: sidebarRowsShape } }),
    } };
    case "summaries": return { schema, fields: {
      pendingProjectIds,
      projects: byProject(WorkbenchProjectThreadSummarySchema, { schema: WorkbenchProjectThreadSummarySchema, incidental: ["revision"],
        fields: {
          unsettledThreads: observationShape.keyed(summaryEntryKey, WorkbenchProjectThreadSummaryEntrySchema),
        } }),
    } };
    case "catalogue": return { schema, fields: { catalogue: catalogueShape, locations: locationsShape } };
    case "projectPlacement": return { schema, fields: {
      pendingProjectIds,
      projects: byProject(z.object({ projectId: ProjectIdSchema, hasUnarchivedWork: z.boolean() }).strict()),
    } };
    case "archivedThreads": return { schema, fields: {
      projects: byProject(archivedProject, { schema: archivedProject, fields: {
        rows: observationShape.keyed(sidebarRowKey, WorkbenchThreadSidebarRowSchema, entryShape),
      } }),
    } };
    case "thread": return { schema, fields: { data: entriesShape(threadObservationObject), runtime: runtimeShape } };
    case "projectTree": return { schema, fields: { project: projectTreeShape } };
    case "projectFile": return { schema, fields: { data: observationShape.object({ schema: ProjectFileSnapshotSchema }) } };
    case "projectLanguage": return { schema, fields: { data: languageDocumentShape } };
    case "threadVis": return { schema, fields: { data: visThreadShape } };
    case "stats": return { schema, fields: { data: statsDataShape } };
    // A retarget adds and removes whole threads; one thread's change ships only its changed fields.
    case "threadSummaries": return { schema, fields: { summaries: observationShape.record(LocatedThreadSummarySchema.nullable(), {
      fields: { summary: observationShape.object(threadSummaryShape) },
    }) } };
    default: return { schema };
  }
}

const threadSummaryShape: ObservationShape = {
  fields: { row: observationShape.object({ validate: WorkbenchThreadSidebarRowSchema, fields: entryFields }) },
};

function buildWorkspaceObservationShape(kind: WorkspaceObservation["kind"]): ObservationShape {
  const schema = memberSchema(WorkspaceObservationSchema, kind);
  switch (kind) {
    case "gitPeerCommits": return { schema, fields: { data: peerCommitsShape } };
    case "gitHistory": return { schema, fields: { data: historyShape } };
    case "gitBranches": return { schema, fields: { data: branchesShape } };
    case "gitStashes": return { schema, fields: { data: stashesShape } };
    case "projectThreads": return { schema, fields: { data: membersShape(WorkspaceThreadRowsSchema, WorkspaceThreadRowProjectSchema) } };
    case "archivedThreads": return { schema, fields: {
      data: membersShape(WorkspaceArchivedThreadsSchema, WorkspaceArchivedThreadsSchema.shape.projects.element),
    } };
    case "projects": return { schema, fields: { data: observationShape.object({
      schema: WorkspaceProjectsSchema,
      fields: {
        projects: observationShape.keyed((project: { id: string }) => project.id, logicalProject),
        // A working thread's activity tick ships its timestamp, not its whole entry.
        summaries: observationShape.record(summary, { fields: {
          unsettledThreads: observationShape.keyed(locatedSummaryKey, summary.shape.unsettledThreads.element, {
            fields: { entry: observationShape.object({ fields: entryFields }) },
          }),
          pinnedThreads: observationShape.keyed(locatedSummaryKey, summary.shape.pinnedThreads.element, {
            fields: { entry: observationShape.object({ fields: entryFields }) },
          }),
        } }),
      },
    }) } };
    case "thread": return { schema, fields: { data: entriesShape(threadObservationObject), runtime: runtimeShape } };
    case "appState": return { schema, fields: { data: appStateShape() } };
    case "presentation": return { schema, fields: { data: presentationShape } };
    case "projectTree": return { schema, fields: { data: projectTreeShape } };
    case "projectFile": return { schema, fields: { data: observationShape.object({ schema: ProjectFileSnapshotSchema }) } };
    case "projectLanguage": return { schema, fields: { data: languageDocumentShape } };
    case "threadVis": return { schema, fields: { data: visThreadShape } };
    case "stats": return { schema, fields: { data: statsDataShape } };
    case "threadSummaries": return { schema, fields: { data: observationShape.record(WorkspaceThreadSummarySchema.nullable(), {
      fields: { summary: observationShape.object(threadSummaryShape) },
    }) } };
    default: return { schema };
  }
}

// A relint ships only the diagnostics it changed.
const languageDocumentShape = observationShape.object({
  schema: LanguageDocumentFactSchema,
  fields: { diagnostics: observationShape.keyed((diagnostic: LanguageDiagnostic) => diagnostic.key, LanguageDiagnosticSchema) },
});
const peerCommitsShape = observationShape.object({
  schema: GitPeerCommitsSchema,
  fields: { commits: observationShape.keyed((commit: { commit: string }) => commit.commit, GitPeerCommitSchema) },
});
// Scrolling further or one new commit ships only the commits it adds; a push ships only the flipped marks.
const historyShape = observationShape.object({
  schema: GitHistorySchema,
  fields: { commits: observationShape.keyed((commit: { commit: string }) => commit.commit, GitHistoryCommitSchema) },
});

// One branch moving or one stash landing ships only that entry.
const branchesShape = observationShape.object({
  schema: GitBranchListSchema,
  fields: { branches: observationShape.keyed((branch: { name: string }) => branch.name, GitBranchSchema) },
});
const stashesShape = observationShape.object({
  schema: GitStashListSchema,
  fields: { stashes: observationShape.keyed((stash: { sha: string }) => stash.sha, GitStashEntrySchema) },
});

// A rendering flag flip ships one session's field, not every session's whole document.
const visThreadShape = observationShape.object({
  schema: VisThreadSchema,
  fields: { sessions: observationShape.keyed((session: VisLiveSession) => session.sessionId, VisThreadSchema.shape.sessions.element) },
});

// A draft keystroke or one layout move ships that item, not the whole presentation.
type LocationTarget = { target: { daemonId: string; projectId: string } };
type SourceItem = { daemonId: string; sourceKind: string; sourceId: string };
const locationKey = (item: LocationTarget) => `${item.target.daemonId}/${item.target.projectId}`;
const logicalLocationKey = (item: LocationTarget & { logicalProjectId: string }) => `${item.logicalProjectId}/${locationKey(item)}`;
const sourceKey = (item: SourceItem) => `${item.daemonId}/${item.sourceKind}/${item.sourceId}`;
const byId = (item: { id: string }) => item.id;
const presentationFields = PresentationSnapshotSchema.shape;
const presentationShape = observationShape.object({
  schema: PresentationSnapshotSchema,
  fields: {
    daemons: observationShape.keyed(byId, presentationFields.daemons.element),
    projects: observationShape.keyed(byId, presentationFields.projects.element),
    locations: observationShape.keyed(locationKey, presentationFields.locations.element),
    defaults: observationShape.keyed(locationKey, presentationFields.defaults.element),
    recentLaunches: observationShape.keyed(logicalLocationKey, presentationFields.recentLaunches.unwrap().element),
    drafts: observationShape.keyed(byId, presentationFields.drafts.element),
    members: observationShape.keyed(byId, presentationFields.members.element),
    divergences: observationShape.keyed(sourceKey, presentationFields.divergences.element),
    sourceMappings: observationShape.keyed(sourceKey, presentationFields.sourceMappings.element),
    hiddenLocations: observationShape.keyed(logicalLocationKey, presentationFields.hiddenLocations.unwrap().element),
  },
});

/** App state rows key by their table's primary key, so one draft or preference write ships one row. */
function appStateShape() {
  const row = z.record(z.string(), z.json());
  const rows = Object.fromEntries(Object.entries(appStateClientTables).map(([name, table]) => {
    const columns = tablePrimaryKeyColumns(table);
    // Key serialization only; rows compare structurally inside the delta engine.
    return [name, observationShape.keyed((item: Record<string, unknown>) => JSON.stringify(columns.map(column => item[column])), row)];
  }));
  // `revision` is not incidental: a newer snapshot fences acknowledged rows a coalesced read never saw.
  return observationShape.object({ validate: appState, fields: { rows: observationShape.object({ fields: rows }) } });
}

export const WorkspaceObserveSchema = z.object({
  subscriptionId: z.uuid(),
  generation: revision,
  query: WorkspaceQuerySchema,
}).strict();
export type WorkspaceObserve = z.infer<typeof WorkspaceObserveSchema>;
