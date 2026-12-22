/*
 * Exports:
 * - default CodexProviderObservations: translate admitted Codex ingress and quota snapshots into Workbench facts.
 * - CodexProviderPublication: public notification and typed shared-state facts beside retained native input.
 * - mapProviderLifecycleNotification: decode compatible Codex lifecycle events, including failed-turn messages and usage-limit or transient causes, at the provider edge.
 * - mapProviderTurnStartedNotification: decode compatible Codex turn starts at the provider edge.
 * - admitCodexTranscriptObservations/mapCodexTranscriptObservation: supply Codex identity evidence to shared admission.
 */
import type { ServerNotification } from "workbench-shared/codex/generated/app-server/ServerNotification";
import type { WorkbenchProviderObservation } from "workbench-shared/workbench/provider/provider-observation";
import type { WorkbenchRateLimitSnapshot } from "workbench-shared/workbench/provider/provider-account";
import { codexRateLimitSnapshot } from "./codex-rate-limits";
import { WorkbenchDurableQuestionnaireSchema, normalizeWorkbenchTimestampMs } from "workbench-shared/workbench/thread/thread-state";
import { NativeThreadIdSchema, ThreadReferenceSchema, TurnReferenceSchema } from "workbench-shared/workbench/identity";
import type { JsonRpcNotification } from "../../bridge-types";
import type { NativeTranscriptIdentityOwners } from "../../transcript/thread-identity-transcript-mapping";
import { admitNativeTranscriptObservations, mapNativeTranscriptObservation } from "../../transcript/thread-identity-transcript-mapping";
import { getCodexItemIdentityKind } from "workbench-shared/codex/thread-item-source";
import type WorkbenchThreadIdentityController from "../../thread/WorkbenchThreadIdentityController";
import { mapProviderNotification, mapProviderThreadItem } from "./CodexProviderIdentity";
import { normalizeThreadTitle } from "workbench-shared/workbench/thread/thread-title";
import { toThreadPayload, toThreadTurn, toWorkbenchCodexItem, type CodexTurnSource } from "workbench-shared/codex/thread-adapter";
import type { Thread } from "workbench-shared/codex/generated/app-server/v2/Thread";
import type { ThreadItem } from "workbench-shared/codex/generated/app-server/v2/ThreadItem";

/** An unreadable limits notification is skipped; the next read reports limits again. */
const optionalLimits = (accountLimits: WorkbenchRateLimitSnapshot | null) => accountLimits ? { accountLimits } : {};

export function admitCodexTranscriptObservations(
  owners: NativeTranscriptIdentityOwners,
  observations: Parameters<typeof admitNativeTranscriptObservations>[1],
) {
  return admitNativeTranscriptObservations(owners, observations, "codex", getCodexItemIdentityKind);
}
export function mapCodexTranscriptObservation(...[owners, native, observation]: Parameters<typeof mapNativeTranscriptObservation>) {
  return mapNativeTranscriptObservation(owners, native, observation,
    native?.harness === "codex" ? getCodexItemIdentityKind : undefined,
    (destination, item) => item.type === "generic" ? item : mapProviderThreadItem(owners, destination, item));
}

type AdmittedIdentities = {
  knownThread(reference: (typeof ThreadReferenceSchema)["_output"]): Pick<ReturnType<WorkbenchThreadIdentityController["knownThread"]>, "threadId">;
  knownTurn(reference: (typeof TurnReferenceSchema)["_output"]): Pick<ReturnType<WorkbenchThreadIdentityController["knownTurn"]>, "turnId">;
};
function record(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function timestamp(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? normalizeWorkbenchTimestampMs(value) : null;
}

const TRANSIENT_SERVER_ERRORS: ReadonlySet<string> = new Set(["serverOverloaded", "internalServerError"]);
/** Connection variants carry the upstream status when one arrived: none, or a server-side one, means the failure was transient. */
const TRANSIENT_CONNECTION_ERRORS: ReadonlySet<string> = new Set([
  "httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts",
]);
const SERVER_ERROR_STATUS = 500;

/** Codex already retried within the turn; these failures are a lost connection or a temporary provider outage. */
function isTransientCodexError(info: unknown) {
  if (typeof info === "string") return TRANSIENT_SERVER_ERRORS.has(info);
  const variant = record(info);
  if (!variant) return false;
  const [key] = Object.keys(variant);
  if (!key || !TRANSIENT_CONNECTION_ERRORS.has(key)) return false;
  const status = record(variant[key])?.httpStatusCode;
  return typeof status !== "number" || status >= SERVER_ERROR_STATUS;
}

/** User messages and Workbench agent messages both hand a thread new input; other tool output is passive context. */
function isDeliveredInput(item: Record<string, unknown> | null) {
  return item?.type === "userMessage"
    || (item?.type === "functionCallOutput" && item.namespace === "workbench" && item.name === "agent_message");
}

export function mapProviderLifecycleNotification(
  notification: JsonRpcNotification, identities: AdmittedIdentities,
): WorkbenchProviderObservation["lifecycle"] {
  const params = record(notification.params);
  if (!params) return null;
  const threadId = typeof params.threadId === "string" && params.threadId.trim()
    ? identities.knownThread(ThreadReferenceSchema.parse(params.threadId)).threadId : null;
  if (!threadId) return null;
  if (notification.method === "item/started" || notification.method === "item/completed") {
    const item = record(params.item);
    const turnId = typeof params.turnId === "string" ? identities.knownTurn(TurnReferenceSchema.parse(params.turnId)).turnId : null;
    return isDeliveredInput(item) && turnId ? { event: { kind: "userInputDelivered", turnId }, threadId } : null;
  }
  if (notification.method === "turn/started") {
    const turn = record(params.turn);
    if (turn?.workbenchAdmission === "connecting" || turn?.workbenchAdmission === "providerPending") return null;
    const turnId = typeof turn?.id === "string" ? identities.knownTurn(TurnReferenceSchema.parse(turn.id)).turnId : null;
    const items = Array.isArray(turn?.items) ? turn.items : [];
    return turnId && items.some(item => isDeliveredInput(record(item)))
      ? { event: { kind: "userInputDelivered", turnId }, threadId } : null;
  }
  if (notification.method === "turn/completed") {
    const turn = record(params.turn);
    const turnId = typeof turn?.id === "string" ? identities.knownTurn(TurnReferenceSchema.parse(turn.id)).turnId : null;
    const status = turn?.status;
    const turnError = record(turn?.error);
    const message = turnError?.message;
    const error = status === "failed" && typeof message === "string" && message.trim() ? message.trim() : null;
    const usageLimited = status === "failed" && turnError?.codexErrorInfo === "usageLimitExceeded";
    const transient = status === "failed" && isTransientCodexError(turnError?.codexErrorInfo);
    return turnId && (status === "completed" || status === "interrupted" || status === "failed")
      ? { event: {
        kind: "turnCompleted", status, turnId, ...(error ? { error } : {}), ...(usageLimited ? { usageLimit: { resumeAt: null } } : {}),
        ...(transient ? { transient: true as const } : {}),
      }, threadId } : null;
  }
  if (notification.method === "questionnaire/requested") {
    const requestKey = typeof params.requestKey === "string" ? params.requestKey : null;
    const turnId = typeof params.turnId === "string" ? identities.knownTurn(TurnReferenceSchema.parse(params.turnId)).turnId : null;
    if (!requestKey) return null;
    const questionnaire = WorkbenchDurableQuestionnaireSchema.safeParse({
      itemId: typeof params.itemId === "string" ? params.itemId : null, request: params.request, requestKey, turnId,
    });
    return { event: { kind: "pendingInput", questionnaire: questionnaire.success ? questionnaire.data : null, requestKey, turnId }, threadId };
  }
  if (notification.method === "questionnaire/resolved") {
    const requestKey = typeof params.requestKey === "string" ? params.requestKey : null;
    return requestKey ? { event: { kind: "inputResolved", requestKey, ...(params.answered === true ? { answered: true as const } : {}) }, threadId } : null;
  }
  return notification.method === "thread/status/changed" && record(params.status)?.type === "systemError"
    ? { event: { kind: "providerSystemError" }, threadId } : null;
}

export function mapProviderTurnStartedNotification(
  notification: JsonRpcNotification, identities: AdmittedIdentities,
): WorkbenchProviderObservation["turnStarted"] {
  if (notification.method !== "turn/started") return null;
  const params = record(notification.params);
  if (!params) return null;
  const threadId = typeof params.threadId === "string" && params.threadId.trim()
    ? identities.knownThread(ThreadReferenceSchema.parse(params.threadId)).threadId : null;
  return threadId ? { startedAt: timestamp(record(params.turn)?.startedAt), threadId } : null;
}

export type CodexProviderPublication = {
  notification: JsonRpcNotification;
  nativeNotification: JsonRpcNotification;
  observation: WorkbenchProviderObservation;
};

export default class CodexProviderObservations {
  constructor(private readonly owners: NativeTranscriptIdentityOwners) {}

  native(notification: JsonRpcNotification): CodexProviderPublication {
    const params = record(notification.params);
    const sourceId = typeof params?.threadId === "string" ? params.threadId : record(params?.thread)?.id;
    const native = typeof sourceId === "string"
      ? this.owners.threads.knownNativeBinding("codex", NativeThreadIdSchema.parse(sourceId)) : null;
    let publicNotification = native
      ? mapProviderNotification(this.owners, native, notification as ServerNotification) : notification;
    const publicParams = record(publicNotification.params);
    if (publicNotification.method === "thread/started" && publicParams?.thread) {
      publicNotification = { ...publicNotification, params: {
        ...publicParams, thread: { ...toThreadPayload(publicParams.thread as Thread, "codex"), isDraft: false },
      } };
    } else if ((publicNotification.method === "turn/started" || publicNotification.method === "turn/completed") && publicParams?.turn) {
      publicNotification = { ...publicNotification, params: {
        ...publicParams, turn: toThreadTurn(publicParams.turn as CodexTurnSource, "codex"),
      } };
    } else if ((publicNotification.method === "item/started" || publicNotification.method === "item/completed") && publicParams?.item) {
      publicNotification = { ...publicNotification, params: {
        ...publicParams, item: toWorkbenchCodexItem(publicParams.item as ThreadItem),
      } };
    }
    const observation = this.workbench(publicNotification);
    if (publicNotification.method === "account/rateLimits/updated") {
      publicNotification = { ...publicNotification, params: { rateLimits: observation.accountLimits ?? null } };
    }
    return { notification: publicNotification, nativeNotification: notification, observation };
  }

  workbench(notification: JsonRpcNotification): WorkbenchProviderObservation {
    const params = record(notification.params);
    const identity = typeof params?.threadId === "string"
      ? this.owners.threads.knownThread(ThreadReferenceSchema.parse(params.threadId)) : null;
    const labelValue = typeof params?.threadName === "string" ? params.threadName : params?.name;
    const displayLabel = notification.method === "thread/name/updated" && typeof labelValue === "string"
      ? normalizeThreadTitle(labelValue) : null;
    return {
      ...(notification.method === "account/rateLimits/updated"
        ? optionalLimits(codexRateLimitSnapshot(params?.rateLimits)) : {}),
      ...(notification.method === "account/updated" ? { accountChanged: true as const } : {}),
      ...(identity ? { projectId: identity.projectId } : {}),
      lifecycle: mapProviderLifecycleNotification(notification, this.owners.threads),
      turnStarted: mapProviderTurnStartedNotification(notification, this.owners.threads),
      displayLabel: identity && displayLabel ? { threadId: identity.threadId, label: displayLabel } : null,
    };
  }
}
