/*
 * Exports:
 * - WorkbenchAppRpcRequestSchema/WorkbenchAppRpcRequest/WorkbenchAppRpcIntent: bounded browser-to-app JSON intents (incl. peer Pull/Push,
 *   folder clones, agent network approvals and grants, draft attachment delivery, and the user's away toggle).
 * - WorkbenchAppRuntimeResponseSchema: validated app reload and frontend projection.
 * - WorkbenchPresentationIntent/WorkbenchPresentationIntentSchema: browser-owned draft edits only.
 * - WorkbenchAppReloadAllRequestSchema/WorkbenchAppReloadScopesRequestSchema/WorkbenchAppPullRequestSchema/WorkbenchAppOperationAdmissionSchema:
 *   app-sequenced reload-all, picked-scope reload and pull intents.
 */
import { z } from "workbench-shared/schema";
import { WorkbenchNetworkActionSchema } from "./workbench-network";
import { WorkbenchClientStateMutationSchema } from "../state/workbench-client-state";
import { WORKBENCH_RELOAD_SCOPE_PATTERN } from "../reload/workbench-reload";
import { ReloadDirtScopeSchema } from "../reload/reload-dirt-scope";
import { PresentationMutationSchema, type PresentationMutation } from "../state/workbench-presentation-state";
import { WorkbenchAppSettingsUpdateRequestSchema } from "./workbench-app-settings";
import { DaemonIdSchema } from "../workbench/identity";
import { GitPeerCloneSchema, GitPeerTransferSchema } from "../workbench/git/git-peer-contracts";
import { WorkspaceObserveSchema, WorkspaceReleaseSchema, WorkspaceRetargetSchema } from "../workbench/workspace/workspace-observation";
import {
  WorkspaceCommandSchema, WorkspaceTranscriptRequestSchema, WorkspaceThreadMutationSchema, WorkspaceDraftLaunchSchema,
  WorkspaceAttachmentDeliverSchema,
  WorkspaceLayoutRequestSchema, WorkspaceThreadActionSchema, WorkspaceNetworkApproveSchema, WorkspaceNetworkRevokeSchema,
  type LegacyWorkspaceThreadMutation,
} from "../workbench/workspace/workspace-commands";

const dirtyScope = ReloadDirtScopeSchema.extend({
  dependantScopes: z.array(z.string().regex(WORKBENCH_RELOAD_SCOPE_PATTERN)).default([]),
  scope: z.string().regex(WORKBENCH_RELOAD_SCOPE_PATTERN),
});

export const WorkbenchAppRuntimeResponseSchema = z.object({
  frontendGeneration: z.object({
    javascript: z.string().min(1).max(200),
    stylesheet: z.string().min(1).max(200),
  }).strict().nullable().optional().default(null),
  reloadDirt: z.object({
    dirtyScopes: z.array(dirtyScope),
    error: z.string().max(500).nullable(),
    pendingScopes: z.array(z.string().regex(WORKBENCH_RELOAD_SCOPE_PATTERN)),
  }).strict(),
  updateScopes: z.array(dirtyScope).nullable().optional(),
}).strict();

/** `daemonId` selects whose server scopes and checkout; omitted means the attached daemon. */
export const WorkbenchAppReloadAllRequestSchema = z.object({ daemonId: DaemonIdSchema.optional() }).strict();
export const WorkbenchAppReloadScopesRequestSchema = z.object({
  daemonId: DaemonIdSchema.optional(),
  scopes: z.array(z.string().regex(WORKBENCH_RELOAD_SCOPE_PATTERN)).min(1).max(200),
}).strict();
export const WorkbenchAppPullRequestSchema = z.object({ daemonId: DaemonIdSchema.optional(), reload: z.boolean() }).strict();
export const WorkbenchAppOperationAdmissionSchema = z.object({ admitted: z.literal(true) }).strict();

const browserStateId = z.uuid().nullable();
const id = z.number().int().positive();
export type WorkbenchPresentationIntent = Extract<PresentationMutation,
  { kind: "putDraft" | "deleteDraft" | "setDraftPriority" | "setDraftTitle" | "setLocationsHidden" | "deleteAttachment" | "putProjectFileAttachment" }>;
export const WorkbenchPresentationIntentSchema = PresentationMutationSchema.refine(
  value => ["putDraft", "deleteDraft", "setDraftPriority", "setDraftTitle", "setLocationsHidden", "deleteAttachment", "putProjectFileAttachment"]
    .includes(value.kind),
  "This presentation operation belongs to the app workspace.",
).transform(value => value as WorkbenchPresentationIntent);

export const WorkbenchAppRpcRequestSchema = z.discriminatedUnion("method", [
  z.object({ id, method: z.literal("workspace/thread/action"), params: WorkspaceThreadActionSchema }).strict(),
  z.object({ id, method: z.literal("workspace/command"), params: WorkspaceCommandSchema }).strict(),
  z.object({ id, method: z.literal("workspace/transcript"), params: WorkspaceTranscriptRequestSchema }).strict(),
  z.object({ id, method: z.literal("workspace/thread/mutate"), params: WorkspaceThreadMutationSchema }).strict(),
  z.object({ id, method: z.literal("workspace/layout"), params: WorkspaceLayoutRequestSchema }).strict(),
  z.object({ id, method: z.literal("workspace/observe"), params: WorkspaceObserveSchema }).strict(),
  z.object({ id, method: z.literal("workspace/release"), params: WorkspaceReleaseSchema }).strict(),
  z.object({ id, method: z.literal("workspace/retarget"), params: WorkspaceRetargetSchema }).strict(),
  z.object({ id, method: z.literal("workspace/draft/launch"), params: WorkspaceDraftLaunchSchema }).strict(),
  z.object({ id, method: z.literal("workspace/attachment/deliver"), params: WorkspaceAttachmentDeliverSchema }).strict(),
  z.object({ id, method: z.literal("workspace/git/peer"), params: GitPeerTransferSchema }).strict(),
  z.object({ id, method: z.literal("workspace/git/clone"), params: GitPeerCloneSchema }).strict(),
  z.object({ id, method: z.literal("workspace/network/approve"), params: WorkspaceNetworkApproveSchema }).strict(),
  z.object({ id, method: z.literal("workspace/network/revoke"), params: WorkspaceNetworkRevokeSchema }).strict(),
  z.object({
    id, method: z.literal("app/network/action"),
    params: z.object({ action: WorkbenchNetworkActionSchema }).strict(),
  }).strict(),
  z.object({
    id, method: z.literal("app/state/mutate"),
    params: z.object({ browserStateId, mutation: WorkbenchClientStateMutationSchema }).strict(),
  }).strict(),
  z.object({
    id, method: z.literal("app/presentation/mutate"),
    params: z.object({ mutation: WorkbenchPresentationIntentSchema }).strict(),
  }).strict(),
  z.object({
    id, method: z.literal("app/settings/read"),
    params: z.object({}).strict(),
  }).strict(),
  z.object({
    id, method: z.literal("app/settings/update"),
    params: WorkbenchAppSettingsUpdateRequestSchema,
  }).strict(),
  z.object({
    id, method: z.literal("app/availability/set"),
    params: z.object({ away: z.boolean() }).strict(),
  }).strict(),
  z.object({
    id, method: z.literal("app/port/read"),
    params: z.object({}).strict(),
  }).strict(),
  // Each admits one app-owned sequence and answers immediately; progress is the `reloadOperation` observation.
  z.object({ id, method: z.literal("app/reload/all"), params: WorkbenchAppReloadAllRequestSchema }).strict(),
  z.object({ id, method: z.literal("app/reload/scopes"), params: WorkbenchAppReloadScopesRequestSchema }).strict(),
  z.object({ id, method: z.literal("app/update/pull"), params: WorkbenchAppPullRequestSchema }).strict(),
]);
export type WorkbenchAppRpcRequest = z.infer<typeof WorkbenchAppRpcRequestSchema>;
export type WorkbenchAppRpcIntent = {
  [Method in WorkbenchAppRpcRequest["method"]]: Omit<
    Extract<WorkbenchAppRpcRequest, { method: Method }>, "id"
  >;
}[WorkbenchAppRpcRequest["method"]] | { method: "workspace/thread/mutate"; params: LegacyWorkspaceThreadMutation };
