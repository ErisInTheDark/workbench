/*
 * Exports:
 * - threadDaemonRequests: daemon requests for draft launches, presentation export, thread identity lookup, questionnaire answers,
 *   thread grant revocation, app-only relayed calls and network grants, and Browse sessions.
 * - WorkbenchThreadGrantRevokeRequestSchema/WorkbenchThreadGrantRevokeRequest: revoking one thread grant.
 * - WorkbenchQuestionnaireRespondRequest/WorkbenchQuestionnaireRespondResult: daemon-owned questionnaire answer contract.
 * - WorkbenchQuestionnaireSetAsideRequestSchema/WorkbenchQuestionnaireSetAsideRequest: setting a background questionnaire aside
 *   unanswered, dismissed or as a todo.
 */
import { z } from "workbench-shared/schema";
import type {
  WorkbenchBrowseSessionControlRequest,
  WorkbenchBrowseSessionControlResponse,
  WorkbenchBrowseSessionListRequest,
  WorkbenchBrowseSessionListResponse,
  WorkbenchHarness,
  WorkbenchUserInputResponse,
} from "../../../types.ts";
import type { WorkbenchUserInput } from "../../provider/provider-input.ts";
import type { ThreadDelegate } from "../../thread/thread-delegation.ts";
import { WorkbenchThreadLaunchStateSchema, type WorkbenchThreadLaunchRequest, type WorkbenchThreadLaunchState } from "../../thread/thread-launch.ts";
import {
  WorkbenchPresentationAttachmentChunkSchema,
  WorkbenchPresentationExportPageSchema,
  WorkbenchPresentationManifestPageSchema,
  type WorkbenchPresentationAttachmentChunk,
  type WorkbenchPresentationAttachmentChunkRequest,
  type WorkbenchPresentationExportPage,
  type WorkbenchPresentationExportRequest,
  type WorkbenchPresentationManifestPage,
  type WorkbenchPresentationManifestRequest,
} from "../../thread/thread-presentation-export.ts";
import {
  WorkbenchThreadIdentityResolutionSchema,
  type WorkbenchThreadIdentityResolution,
  type WorkbenchThreadIdentityResolveRequest,
} from "../../thread/workbench-thread-identity.ts";
import { defineDaemonRequest } from "../define-daemon-request.ts";
import {
  NetworkGrantSchema, type NetworkGrant, type NetworkGrantCreate, type NetworkGrantRevoke,
} from "../../network/network-grants.ts";
import { RELAY_EXECUTE_METHOD, type RelayExecuteParams } from "../../network/network-relay-contracts.ts";
import { RemoteCallOutcomeSchema, type RemoteCallOutcome } from "../../network/network-remote-calls.ts";

export interface WorkbenchQuestionnaireRespondRequest {
  activatedSkillPaths?: string[];
  harness?: WorkbenchHarness;
  insertAfterItemId?: string | null;
  insertAfterItemIndex?: number | null;
  projectId: string;
  requestKey: string;
  response: WorkbenchUserInputResponse;
  skipAutoCompact?: boolean;
  /** Whether the answer form showed that answering compacts first; false bounces an answer that is due to. */
  expectAutoCompact?: boolean;
  supplementalInput?: WorkbenchUserInput[];
  threadId: string;
  turnId?: string | null;
  /** Set in-process only, by a personal agent answering for the user; request handlers never read it from the wire. */
  delegate?: ThreadDelegate;
}

/** A bounced answer left the questionnaire pending; the thread now reports it will compact. */
export type WorkbenchQuestionnaireRespondResult =
  | { ok: true; route: "admitted" | "live" | "provider"; warning?: string }
  | { ok: false; reason: "autoCompactDue" };

/** The user sets an open background questionnaire aside unanswered; a todo carries its text. */
export const WorkbenchQuestionnaireSetAsideRequestSchema = z.discriminatedUnion("outcome", [
  z.object({ projectId: z.string(), threadId: z.string(), requestKey: z.string(), outcome: z.literal("dismissed") }).strict(),
  z.object({
    projectId: z.string(), threadId: z.string(), requestKey: z.string(), outcome: z.literal("todo"), todo: z.string().trim().min(1),
  }).strict(),
]);
export type WorkbenchQuestionnaireSetAsideRequest = z.infer<typeof WorkbenchQuestionnaireSetAsideRequestSchema>;

/** The user revokes one standing grant from its thread's status row. */
export const WorkbenchThreadGrantRevokeRequestSchema = z.object({ projectId: z.string(), threadId: z.string(), grantId: z.string().min(1) }).strict();
export type WorkbenchThreadGrantRevokeRequest = z.infer<typeof WorkbenchThreadGrantRevokeRequestSchema>;

type BrowseSessionParams = Omit<WorkbenchBrowseSessionControlRequest, "action">;
const recordSchema = z.object({}).passthrough();

export const threadDaemonRequests = {
  // Browser creation uses saved-draft launch through the app server, not workspace commands.
  "thread/launch": defineDaemonRequest<WorkbenchThreadLaunchRequest, WorkbenchThreadLaunchState>()({
    route: "app", result: WorkbenchThreadLaunchStateSchema,
  }),
  "thread/launch/read": defineDaemonRequest<{ launchId: string }, { state: WorkbenchThreadLaunchState | null }>()({
    route: "app", result: z.object({ state: WorkbenchThreadLaunchStateSchema.nullable() }).strict(),
  }),
  // Continues a recorded launch with its own saved request; null state when none is recorded.
  "thread/launch/resume": defineDaemonRequest<{ launchId: string }, { state: WorkbenchThreadLaunchState | null }>()({
    route: "app", result: z.object({ state: WorkbenchThreadLaunchStateSchema.nullable() }).strict(),
  }),
  // App-owned presentation exports.
  "thread/presentation/export": defineDaemonRequest<WorkbenchPresentationExportRequest, WorkbenchPresentationExportPage>()({
    route: "app", result: WorkbenchPresentationExportPageSchema,
  }),
  "thread/presentation/manifest/read": defineDaemonRequest<WorkbenchPresentationManifestRequest, WorkbenchPresentationManifestPage>()({
    route: "app", result: WorkbenchPresentationManifestPageSchema,
  }),
  "thread/presentation/attachment/read": defineDaemonRequest<WorkbenchPresentationAttachmentChunkRequest, WorkbenchPresentationAttachmentChunk>()({
    route: "app", result: WorkbenchPresentationAttachmentChunkSchema,
  }),
  // Browser identity lookup uses the workspace owner observation.
  "thread/identity/resolve": defineDaemonRequest<WorkbenchThreadIdentityResolveRequest, { data: WorkbenchThreadIdentityResolution | null }>()({
    route: "app", result: z.object({ data: WorkbenchThreadIdentityResolutionSchema.nullable() }).strict(),
  }),
  "questionnaire/respond": defineDaemonRequest<WorkbenchQuestionnaireRespondRequest, WorkbenchQuestionnaireRespondResult>()({
    route: "thread",
    result: z.union([
      z.object({ ok: z.literal(true), route: z.enum(["admitted", "live", "provider"]), warning: z.string().optional() }).strict(),
      z.object({ ok: z.literal(false), reason: z.literal("autoCompactDue") }).strict(),
    ]),
  }),
  "questionnaire/setAside": defineDaemonRequest<WorkbenchQuestionnaireSetAsideRequest, { ok: true }>()({
    route: "thread", result: z.object({ ok: z.literal(true) }).strict(),
  }),
  "thread/grants/revoke": defineDaemonRequest<WorkbenchThreadGrantRevokeRequest, { ok: true }>()({
    route: "thread", result: z.object({ ok: z.literal(true) }).strict(),
  }),
  // App-only: relayed calls and network grants are written by apps, never by browsers or other daemons.
  [RELAY_EXECUTE_METHOD]: defineDaemonRequest<RelayExecuteParams, RemoteCallOutcome>()({
    route: "app", result: RemoteCallOutcomeSchema,
  }),
  "network/grants/create": defineDaemonRequest<NetworkGrantCreate, { grant: NetworkGrant }>()({
    route: "app", result: z.object({ grant: NetworkGrantSchema }).strict(),
  }),
  "network/grants/revoke": defineDaemonRequest<NetworkGrantRevoke, { revoked: number }>()({
    route: "app", result: z.object({ revoked: z.number().int().nonnegative() }).strict(),
  }),
  /** Marks a requesting thread's approved target revoked in its history. */
  "network/history/revoke": defineDaemonRequest<{ threadId: string; entryId: string }, { revoked: boolean }>()({
    route: "app", result: z.object({ revoked: z.boolean() }).strict(),
  }),
  "browse/sessions/read": defineDaemonRequest<WorkbenchBrowseSessionListRequest, WorkbenchBrowseSessionListResponse>()({
    route: "thread", result: z.object({ sessions: z.array(recordSchema) }).passthrough(),
  }),
  "browse/sessions/forget": defineDaemonRequest<BrowseSessionParams, WorkbenchBrowseSessionControlResponse>()({ route: "thread", result: recordSchema }),
  "browse/sessions/stop": defineDaemonRequest<BrowseSessionParams, WorkbenchBrowseSessionControlResponse>()({ route: "thread", result: recordSchema }),
};
