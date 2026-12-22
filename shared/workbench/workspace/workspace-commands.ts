/*
 * Exports:
 * - workspaceCommandRoutes: command ownership derived from the daemon request and thread action registries, shared by app routing and client facades.
 * - WorkspaceCommandMethod/WorkspaceCommand/WorkspaceCommandResult: domain-typed workspace commands.
 * - WorkspaceCommandSchema: closed method registry and bounded JSON edge validation before owner validation.
 * - WORKSPACE_COMMAND_NOT_SENT/WORKSPACE_COMMAND_UNCERTAIN: distinguish dispatch outcomes.
 * - WorkspaceThreadMutation/WorkspaceThreadMutationSchema: admitted thread state operations.
 * - LegacyWorkspaceThreadMutation: the provider-addressed form clients send while older app servers run.
 * - WorkspaceThreadActionSchema: identity-addressed user actions.
 * - WorkspaceThreadActionResult/WorkspaceThreadActionResultSchema: app result for thread actions.
 * - WorkspaceDraftLaunchSchema: saved-draft launch intent.
 * - WorkspaceAttachmentDeliverSchema/WorkspaceAttachmentDeliver/WorkspaceAttachmentDeliverResultSchema: hand a saved draft
 *   attachment to its draft's own thread, answering the path the agent reads.
 * - WorkspaceLayoutRequest/WorkspaceLayoutRequestSchema: app-owned layout edits.
 * - WorkspaceHomeLayoutIntent/WorkspaceHomeLayoutIntentSchema: home row or project-folder move intent.
 * - WorkspaceHomeFolderIntent/WorkspaceHomeFolderIntentSchema: group, join, leave, rename, dissolve, pin or snooze a cross-section home folder.
 * - WorkspaceTranscriptDemandTargetSchema/WorkspaceTranscriptDemandTarget: where a history demand loads, when not simply older.
 * - WorkspaceTranscriptDemandSchema/WorkspaceTranscriptDemandResultSchema/WorkspaceTranscriptBodiesSchema/WorkspaceTranscriptRequestSchema: typed transcript reads, subscriptions, bounded item demand, and deferred body reads.
 * - WorkspaceSearchResponseSchema: source-qualified search results and applied typo corrections.
 * - WorkspaceNetworkApproveSchema/WorkspaceNetworkApproveResultSchema: a user's approval of a pending network prompt.
 * - WorkspaceNetworkRevokeSchema/WorkspaceNetworkRevoke/WorkspaceNetworkRevokeResultSchema: revoke one approved target from a thread's network pill.
 */
import { z } from "workbench-shared/schema";
import type { DaemonRequestRoute } from "../daemon/define-daemon-request";
import {
  workbenchDaemonRequests, type WorkbenchDaemonRequestMap, type WorkbenchDaemonMethod,
} from "../daemon/workbench-daemon-requests";
import { workbenchThreadActions } from "../thread/thread-actions";
import { ProjectLocationReferenceSchema } from "../project/project-location";
import { DaemonIdSchema, ThreadReferenceSchema, LogicalProjectIdSchema, ThreadDisplayKeySchema } from "../identity";
import { WorkbenchThreadStateRequestSchema, WorkbenchHomeThreadDisplayOrderSchema, type WorkbenchThreadStateRequest } from "../thread/thread-state";
import { WorkbenchThreadDisplayOrderSchema } from "../thread/thread-display-order";
import { CanonicalThreadDisplayKeySchema, canonicalThreadDisplayKey } from "../thread/thread-display-layout";
import { homeFolderEditSchema } from "../thread/home-folders";
import { NetworkTargetSchema } from "../network/network-access";
import { WorkbenchMessageContextSchema } from "../provider/provider-input";
import {
  WORKBENCH_SEARCH_RESULT_LIMIT, WorkbenchSearchCorrectionSchema, WorkbenchSearchResultSchema,
} from "../search/workbench-search";
import {
  workbenchTranscriptOperations,
  type WorkbenchTranscriptReadRequest, type WorkbenchTranscriptSubscribeParams,
  type WorkbenchTranscriptUnsubscribeParams,
  type WorkbenchTranscriptConformanceReport,
} from "../database/transcript/workbench-transcript-contract";

export const WORKSPACE_COMMAND_NOT_SENT = -32012;
export const WORKSPACE_COMMAND_UNCERTAIN = -32013;

type DaemonRequests = typeof workbenchDaemonRequests;
type ThreadActions = typeof workbenchThreadActions;
type RouteOf<Method extends WorkbenchDaemonMethod> = Method extends keyof DaemonRequests ? DaemonRequests[Method]["route"]
  : Method extends keyof ThreadActions ? ThreadActions[Method] extends { route: infer Route } ? Route : "thread"
    : never;
type WorkspaceCommandRoutes = {
  [Method in WorkbenchDaemonMethod as RouteOf<Method> extends "app" ? never : Method]: Exclude<RouteOf<Method>, "app">;
};

function routeOf(method: WorkbenchDaemonMethod): DaemonRequestRoute {
  if (method in workbenchDaemonRequests) return workbenchDaemonRequests[method as keyof DaemonRequests].route;
  const action = workbenchThreadActions[method as keyof ThreadActions] as { route?: DaemonRequestRoute };
  return action.route ?? "thread";
}

/** Every daemon method the app relays as a workspace command, by route; app-owned methods are absent. */
export const workspaceCommandRoutes = Object.fromEntries(
  ([...Object.keys(workbenchDaemonRequests), ...Object.keys(workbenchThreadActions)] as WorkbenchDaemonMethod[])
    .map(method => [method, routeOf(method)] as const)
    .filter(([, route]) => route !== "app"),
) as WorkspaceCommandRoutes;

export type WorkspaceCommandMethod = keyof typeof workspaceCommandRoutes;
const scope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread"), threadId: ThreadReferenceSchema }).strict(),
  z.object({ kind: z.literal("folder"), location: ProjectLocationReferenceSchema }).strict(),
  z.object({ kind: z.literal("installation"), daemonId: DaemonIdSchema.optional() }).strict(),
]);
export const WorkspaceCommandSchema = z.object({
  method: z.enum(Object.keys(workspaceCommandRoutes) as [WorkspaceCommandMethod, ...WorkspaceCommandMethod[]]),
  scope: scope.optional(),
  params: z.record(z.string(), z.json()),
}).strict().superRefine((value, ctx) => {
  const route = workspaceCommandRoutes[value.method];
  const threadRouted = route === "thread" || route === "threadCwd";
  if (threadRouted && (typeof value.params.threadId !== "string" || !value.params.threadId)) {
    ctx.addIssue({ code: "custom", path: ["params", "threadId"], message: "Thread command requires its identity." });
  }
  if (route === "folder" && value.scope?.kind !== "folder" && value.scope?.kind !== "thread") {
    ctx.addIssue({ code: "custom", path: ["scope"], message: "Folder command requires an app location." });
  }
  if (route === "session" && (typeof value.params.sessionId !== "string" || !value.params.sessionId)) {
    ctx.addIssue({ code: "custom", path: ["params", "sessionId"], message: "Session command requires its identity." });
  }
  if ((threadRouted || route === "session") && value.scope) {
    ctx.addIssue({ code: "custom", path: ["scope"], message: "This command is routed by its identity, not a destination." });
  }
});
export type WorkspaceCommand<Method extends WorkspaceCommandMethod = WorkspaceCommandMethod> = {
  [Key in Method]: {
    method: Key;
    params: WorkbenchDaemonRequestMap[Key]["params"];
  } & (typeof workspaceCommandRoutes[Key] extends "folder"
    ? { scope: Extract<z.infer<typeof scope>, { kind: "folder" | "thread" }> }
    : typeof workspaceCommandRoutes[Key] extends "installation"
      ? { scope?: Extract<z.infer<typeof scope>, { kind: "installation" | "thread" }> }
      : { scope?: never });
}[Method];
export type WorkspaceCommandResult<Method extends WorkspaceCommandMethod> = WorkbenchDaemonRequestMap[Method]["result"];

const threadMutationMethods = [
  "workbench/thread-state/title/set", "workbench/thread-state/title/dismiss",
  "workbench/thread-state/pin/set",
  "workbench/thread-state/settle", "workbench/thread-state/restore", "workbench/thread-state/status/set",
  "workbench/thread-state/archive/set",
] as const;
export type WorkspaceThreadMutation = Extract<WorkbenchThreadStateRequest, { method: typeof threadMutationMethods[number] }>;
/** How clients address a thread mutation while app servers that predate thread-keyed identity run; drop with them. */
export type LegacyWorkspaceThreadMutation = WorkspaceThreadMutation extends infer Mutation
  ? Mutation extends { threadId: infer ThreadId } ? Omit<Mutation, "threadId"> & { identity: { harness: string; threadId: ThreadId } } : never
  : never;
export const WorkspaceThreadMutationSchema = WorkbenchThreadStateRequestSchema
  .refine(value => threadMutationMethods.some(method => method === value.method), "Not a workspace thread mutation.")
  .transform(value => value as WorkspaceThreadMutation);

export const WorkspaceDraftLaunchSchema = z.object({
  draftId: z.uuid(), expectedRevision: z.number().int().nonnegative(),
  context: WorkbenchMessageContextSchema.optional(),
  additionalWritableRoots: z.array(z.string().min(1)).optional(),
}).strict();

/** A saved composer or questionnaire draft attachment, delivered to the thread that owns its draft. */
export const WorkspaceAttachmentDeliverSchema = z.object({
  browserStateId: z.string().min(1),
  attachmentId: z.string().min(1).max(256),
  owner: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("composerDraft"), daemonRegistrationId: z.string().min(1), projectId: z.string().min(1),
      threadId: z.string().min(1) }).strict(),
    z.object({ kind: z.literal("questionnaireDraft"), daemonRegistrationId: z.string().min(1), projectId: z.string().min(1),
      threadId: z.string().min(1), requestKey: z.string().min(1) }).strict(),
  ]),
}).strict();
export type WorkspaceAttachmentDeliver = z.infer<typeof WorkspaceAttachmentDeliverSchema>;
export const WorkspaceAttachmentDeliverResultSchema = z.object({ name: z.string().min(1), path: z.string().min(1) }).strict();

export const WorkspaceThreadActionSchema = z.object({
  threadId: z.uuid(),
  intent: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("priority"), priority: z.enum(["pinned", "main", "snoozed"]) }).strict(),
    z.object({ kind: z.literal("snoozeUntil"), targetThreadId: z.uuid() }).strict(),
    z.object({ kind: z.literal("pin"), pinned: z.boolean() }).strict(),
    /** `requestKey` snoozes a waiting questionnaire, which interrupts its turn first. */
    z.object({ kind: z.literal("snooze"), snoozed: z.boolean(), requestKey: z.string().min(1).optional() }).strict(),
    z.object({ kind: z.literal("archive"), archived: z.boolean() }).strict(),
    z.object({ kind: z.literal("status"), status: z.enum(["needsAttention", "completed", "stopped"]) }).strict(),
    z.object({ kind: z.literal("restore") }).strict(),
    z.object({ kind: z.literal("settle") }).strict(),
    z.object({
      kind: z.literal("stop"),
      requestKey: z.string().min(1).optional(),
      turnId: z.string().min(1).optional(),
    }).strict(),
  ]),
}).strict();

export const WorkspaceThreadActionResultSchema = z.object({
  accepted: z.boolean(),
  // Daemon thread-state mutations report their revision; provider stop has none.
  revision: z.number().int().nonnegative().optional(),
}).strict();
export type WorkspaceThreadActionResult = z.infer<typeof WorkspaceThreadActionResultSchema>;

/** Approve a pending network prompt; the app writes the grant onto the target before answering the prompt. */
export const WorkspaceNetworkApproveSchema = z.object({ threadId: z.uuid(), requestKey: z.string().min(1) }).strict();
export const WorkspaceNetworkApproveResultSchema = z.object({ approved: z.literal(true) }).strict();

/** Revoke one approved target from the requesting thread's network pill; revoking only ever removes access. */
export const WorkspaceNetworkRevokeSchema = z.object({ threadId: z.uuid(), entryId: z.uuid(), target: NetworkTargetSchema }).strict();
export type WorkspaceNetworkRevoke = z.infer<typeof WorkspaceNetworkRevokeSchema>;
export const WorkspaceNetworkRevokeResultSchema = z.object({ revoked: z.number().int().nonnegative() }).strict();

export const WorkspaceSearchResponseSchema = z.object({
  results: z.array(z.object({
    hit: WorkbenchSearchResultSchema,
    source: ProjectLocationReferenceSchema.optional(),
    logicalProjectId: LogicalProjectIdSchema.optional(),
  }).strict()).max(WORKBENCH_SEARCH_RESULT_LIMIT),
  corrections: z.array(WorkbenchSearchCorrectionSchema).max(16).optional(),
}).strict();

const layoutKey = CanonicalThreadDisplayKeySchema;
const projectLayoutKey = z.preprocess(value => typeof value === "string" ? canonicalThreadDisplayKey(value) : value, ThreadDisplayKeySchema);
const layoutEdit = {
  move: z.object({
    kind: z.literal("move"), sourceKey: layoutKey,
    destinationFolderId: z.uuid().nullable(), beforeKey: layoutKey.nullable(),
  }).strict(),
  drop: z.object({
    kind: z.literal("drop"), sourceKey: layoutKey, targetKey: layoutKey,
    destinationFolderId: z.uuid().nullable(), folderId: z.uuid().optional(),
  }).strict(),
  rename: z.object({ kind: z.literal("rename"), folderId: z.uuid(), title: z.string().trim().min(1).max(80) }).strict(),
};
const section = z.enum(["pinned", "snoozed", "settled"]);
export const WorkspaceHomeLayoutIntentSchema = z.object({
  sourceKey: layoutKey, section,
  destinationFolderKey: layoutKey.nullable(), beforeKey: layoutKey.nullable(),
}).strict();
export type WorkspaceHomeLayoutIntent = z.infer<typeof WorkspaceHomeLayoutIntentSchema>;
/** A home folder edit by placement keys. */
export const WorkspaceHomeFolderIntentSchema = homeFolderEditSchema(layoutKey);
export type WorkspaceHomeFolderIntent = z.infer<typeof WorkspaceHomeFolderIntentSchema>;
const layoutRevision = { expectedRevision: z.number().int().nonnegative() };
export const WorkspaceLayoutRequestSchema = z.discriminatedUnion("action", [
  z.object({ ...layoutRevision, action: z.literal("homeEdit"), intent: WorkspaceHomeLayoutIntentSchema }).strict(),
  z.object({ ...layoutRevision, action: z.literal("homeFolderEdit"), intent: WorkspaceHomeFolderIntentSchema }).strict(),
  z.object({ ...layoutRevision, action: z.literal("projectSave"),
    logicalProjectId: LogicalProjectIdSchema, order: WorkbenchThreadDisplayOrderSchema,
  }).strict(),
  z.object({ ...layoutRevision, action: z.literal("homeSave"), order: WorkbenchHomeThreadDisplayOrderSchema }).strict(),
  z.object({ ...layoutRevision, action: z.literal("projectAndHomeSave"),
    logicalProjectId: LogicalProjectIdSchema, order: WorkbenchThreadDisplayOrderSchema, homeOrder: WorkbenchHomeThreadDisplayOrderSchema,
  }).strict(),
  z.object({ ...layoutRevision, action: z.literal("projectEdit"), logicalProjectId: LogicalProjectIdSchema,
    intent: z.discriminatedUnion("kind", [
      layoutEdit.move.extend({ sourceKey: projectLayoutKey, section }),
      layoutEdit.drop.extend({ sourceKey: projectLayoutKey, targetKey: projectLayoutKey, section }),
      layoutEdit.rename,
    ]),
  }).strict(),
]);
export type WorkspaceLayoutRequest = z.infer<typeof WorkspaceLayoutRequestSchema>;

/** Where a history demand loads: at a place inside one unloaded gap (0 its older end, 1 its newer end), or around one item. */
export const WorkspaceTranscriptDemandTargetSchema = z.union([
  z.object({ gapId: z.string().min(1), place: z.number().min(0).max(1) }).strict(),
  z.object({ itemId: z.string().trim().min(1) }).strict(),
]);
export type WorkspaceTranscriptDemandTarget = z.infer<typeof WorkspaceTranscriptDemandTargetSchema>;
export const WorkspaceTranscriptDemandSchema = z.object({
  itemCredit: z.number().int().min(1).max(4_096),
  subscriptionId: z.string().trim().min(1),
  /** Absent: history older than everything loaded. */
  target: WorkspaceTranscriptDemandTargetSchema.optional(),
}).strict();
export const WorkspaceTranscriptDemandResultSchema = z.object({
  demanded: z.literal(true),
  loadedTurnIds: z.array(z.string().trim().min(1)),
}).strict();
export type WorkspaceTranscriptDemandResult = z.infer<typeof WorkspaceTranscriptDemandResultSchema>;
/** Deferred tool bodies of items this subscription delivered. */
export const WorkspaceTranscriptBodiesSchema = z.object({
  itemIds: z.array(z.string().trim().min(1)).min(1).max(64),
  subscriptionId: z.string().trim().min(1),
}).strict();

export const WorkspaceTranscriptRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("demand"), params: WorkspaceTranscriptDemandSchema }).strict(),
  z.object({ kind: z.literal("bodies"), params: WorkspaceTranscriptBodiesSchema }).strict(),
  z.object({ kind: z.literal("report"),
    params: z.custom<WorkbenchTranscriptConformanceReport>(value => workbenchTranscriptOperations.reportConformance.decodeParams(value).success),
  }).strict(),
  z.object({ kind: z.literal("read"),
    params: z.custom<WorkbenchTranscriptReadRequest>(value => workbenchTranscriptOperations.read.decodeParams(value).success),
  }).strict(),
  z.object({ kind: z.literal("subscribe"),
    params: z.custom<WorkbenchTranscriptSubscribeParams>(value => workbenchTranscriptOperations.subscribe.decodeParams(value).success),
  }).strict(),
  z.object({ kind: z.literal("unsubscribe"),
    params: z.custom<WorkbenchTranscriptUnsubscribeParams>(value => workbenchTranscriptOperations.unsubscribe.decodeParams(value).success),
  }).strict(),
]);
