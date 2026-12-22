/*
 * Exports:
 * - WorkbenchWebSocketPendingRequestState: transferable browser request timing.
 * - WorkbenchWebSocketDelivery: physical send receipt for the current graph owner.
 * - WorkbenchWebSocketReloadDirtObserverState: reload-dirt subscriber identity.
 * - WorkbenchWebSocketRequestControllerState: request, observer, and stream handoff.
 * - WorkbenchWebSocketRequestControllerOptions: routing, clock, scheduler, and logging ports.
 * - default WorkbenchWebSocketRequestController: route feature requests (aborting daemon requests their caller cancels), own event-stream health,
 *   answer socket spy queries from recorded frames, ask the local app server for CPU profiles and reload ownership, and hand
 *   app relay presence and results to the process-wide relay.
 */
import type { WorkbenchHarness } from "workbench-shared/types";
import { ProviderKeySchema } from "workbench-shared/workbench/provider/provider-key";
import {
  ProjectIdSchema,
  ThreadReferenceSchema,
  TurnReferenceSchema,
} from "workbench-shared/workbench/identity";
import {
  WORKBENCH_RELOAD_DIRT_READ_METHOD,
  WORKBENCH_RELOAD_DIRT_UPDATED_METHOD,
} from "workbench-shared/workbench/daemon-reload";
import {
  decodeWorkbenchTranscriptRequest,
  WORKBENCH_TRANSCRIPT_PROTOCOL_VERSION,
  type WorkbenchTranscriptRequest,
  workbenchTranscriptNotifications,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import type {
  DaemonTranscriptRegistration,
} from "./daemon-runtime-objects";
import {
  WORKBENCH_EVENT_STREAM_ACK_METHOD,
  WorkbenchEventStreamAckSchema,
  type WorkbenchEventStreamHealth,
} from "workbench-shared/workbench/websocket-stream";
import type { BridgeClient, JsonRpcRequest } from "./bridge-types";
import { z } from "workbench-shared/schema";
import { VoiceAudioSchema, VoiceConfigurationSchema, VoiceStartSchema } from "workbench-shared/workbench/voice/voice-session-contract";
import { REPO_RUNTIME_READ_METHOD } from "workbench-shared/workbench/repo/virtual-repo-contract";
import type { DaemonRuntimeObjects } from "./daemon-runtime-objects";
import {
  mapWorkbenchThreadStateRequest,
} from "./thread/thread-identity-workbench-mapping";
import type { NativeTranscriptIdentityOwners } from "./transcript/thread-identity-transcript-mapping";
import { WorkbenchThreadStateRequestSchema } from "workbench-shared/workbench/thread/thread-state";
import type WorkbenchHarnessController from "./providers/WorkbenchHarnessController";
import type WorkbenchDaemonRequestController from "./transport/WorkbenchDaemonRequestController";
import type WorkbenchDaemonReloadController from "./WorkbenchDaemonReloadController";
import type WorkbenchThreadStateController from "./thread/WorkbenchThreadStateController";
import WorkbenchWebSocketStreamController, {
  type WorkbenchWebSocketStreamControllerState,
} from "./transport/WorkbenchWebSocketStreamController";
import WorkbenchWebSocketEventLog, { type WebSocketEventSubject } from "./transport/WorkbenchWebSocketEventLog";
import {
  describeWebSocketEvent, formatWebSocketSendFailure, webSocketMethodLabel as methodLabel,
} from "./transport/websocket-log-format";
import {
  formatWebSocketBytes as formatBytes, threadEventSubject as providerEventSubject,
} from "workbench-shared/process/websocket-traffic-format";
import { formatLogDuration, formatProcessLog, type ProcessLogEntry } from "workbench-shared/process/process-log";
import { nextPendingWarningDelay, PENDING_WARNING_THRESHOLD_MS } from "workbench-shared/process/pending-operation-log";
import {
  transcriptSnapshotForProtocol,
  transcriptStreamUpdateForProtocol,
} from "./database/transcript/transcript-wire-compatibility";
import WorkbenchWorkspaceObservationController, { type DaemonObservationChange } from "./transport/WorkbenchWorkspaceObservationController";
import {
  DaemonWorkspaceObserveSchema, DaemonWorkspaceRetargetSchema, WorkspaceReleaseSchema,
  WORKSPACE_DELTA_METHOD, WORKSPACE_OBSERVE_METHOD, WORKSPACE_RELEASE_METHOD, WORKSPACE_RETARGET_METHOD, WORKSPACE_UPDATED_METHOD,
  type DaemonWorkspaceObservation,
} from "workbench-shared/workbench/workspace/workspace-observation";
import { describeObservationDelta, observationDeltaSubjects } from "workbench-shared/workbench/workspace/observation-patch";
import { observationDeltaCause } from "workbench-shared/workbench/workspace/observation-delta-cause";
import WebSocketTrafficBuffer, {
  WEBSOCKET_SPY_QUERY_METHOD, WEBSOCKET_SPY_RESULT_METHOD, WebSocketSpyResultNotificationSchema,
  type WebSocketTrafficQuery,
} from "workbench-shared/process/WebSocketTrafficBuffer";
import { RELAY_PRESENCE_METHOD, RELAY_RESULT_METHOD } from "workbench-shared/workbench/network/network-relay-contracts";
import { getProcessNetworkRelay } from "./network/WorkbenchNetworkRelayController";
import { WORKBENCH_RPC_CANCEL_METHOD, WorkbenchRpcCancelSchema, WorkbenchRpcInflight } from "workbench-shared/workbench/rpc-cancellation";
import { randomUUID } from "node:crypto";
import {
  CPU_PROFILE_QUERY_METHOD, CPU_PROFILE_RESULT_METHOD, CpuProfileResultNotificationSchema, type CapturedCpuProfile,
} from "workbench-shared/process/cpu-profile-exchange";
import {
  RELOAD_OWNERSHIP_QUERY_METHOD, RELOAD_OWNERSHIP_RESULT_METHOD, ReloadOwnershipResultNotificationSchema,
  type ReloadOwnershipAnswer, type ReloadOwnershipQuery,
} from "workbench-shared/process/reload-ownership-exchange";

const WORKBENCH_HARNESS_FIELD = "workbenchHarness";
/** A keyed delta for one busy thread is hundreds of bytes; pushes past this name themselves in the log. */
const WORKSPACE_PUSH_WARNING_BYTES = 32 * 1024;
/** Owner: socket spy. A local app answers from memory in milliseconds; past this the CLI reports it unanswered. */
const SPY_ANSWER_DEADLINE_MS = 2_000;
/** Owner: app CPU profiles. Past the sampling time itself, the local app has this long to summarize and send its profile. */
const PROFILE_ANSWER_GRACE_MS = 10_000;
const APP_QUERY_RESULT_METHODS: ReadonlySet<string> = new Set([
  WEBSOCKET_SPY_RESULT_METHOD, CPU_PROFILE_RESULT_METHOD, RELOAD_OWNERSHIP_RESULT_METHOD,
]);
const AppQueryResultAddressSchema = z.object({ params: z.object({ requestId: z.string().min(1) }) });

/** A question for one connected app: its query notification and how its result notification reads. */
interface AppQueryRequest<Result> {
  method: string;
  params: object;
  resultMethod: string;
  /** The answer a result notification carries, or null when it breaks its contract. */
  parse(message: unknown): Result | null;
  deadlineMs: number;
}

interface AppQuery {
  resultMethod: string;
  accept(message: unknown): void;
}

function resultOf<Result>(parsed: { success: true; data: { params: { result: Result } } } | { success: false }) {
  return parsed.success ? parsed.data.params.result : null;
}

type RequestId = number | string | null;
type Timer = ReturnType<typeof setTimeout>;
type CompletionOutcome = "closed" | "error" | "ok" | "replaced" | "send-error";

export interface WorkbenchWebSocketPendingRequestState {
  identity?: object;
  client: BridgeClient;
  id: RequestId;
  inBytes: number;
  method: string;
  nextWarningAt: number;
  startedAt: number;
}

/** Transcript frames carry only their subscription id; the subscription's thread is what they are about. */
function transcriptSubject(threadId: string): WebSocketEventSubject | null {
  const subject = providerEventSubject({ threadId });
  return subject && { ...subject, kind: "transcript" };
}

export interface WorkbenchWebSocketDelivery {
  client: BridgeClient;
  request?: { id: RequestId; identity: object };
  streamEvent: ReturnType<WorkbenchWebSocketStreamController["prepareDelivery"]>;
  eventMethod: string | null;
  eventHarness: WorkbenchHarness | "workbench" | "unknown";
  /** The event inside the envelope, such as a workspace observation kind and its thread. */
  eventDetail?: string | null;
  /** The threads the event is about; traffic logs group by these when present. */
  eventSubject?: WebSocketEventSubject | null;
  outcome: CompletionOutcome;
  processMs: number;
  jsonMs: number;
  sendMs: number;
  outBytes: number;
  errorMessage: string | null;
}

export interface WorkbenchWebSocketRequestControllerState {
  pending: WorkbenchWebSocketPendingRequestState[];
  reloadDirtObservers?: WorkbenchWebSocketReloadDirtObserverState[];
  reloadDirtRevision?: number;
  stream?: WorkbenchWebSocketStreamControllerState;
  transcriptSubscriptions?: WorkbenchWebSocketTranscriptSubscriptionState[];
  workspaceInterests?: ReturnType<WorkbenchWorkspaceObservationController<BridgeClient>["captureInterests"]>;
}

export interface WorkbenchWebSocketReloadDirtObserverState {
  client: BridgeClient;
  connectionId: string;
}

interface WorkbenchWebSocketTranscriptSubscriptionState {
  client: BridgeClient;
  connectionId: string;
  initialItemCredit?: number;
  moments?: boolean;
  protocolVersion?: 1 | 2 | 3 | 4 | 5;
  toolPatchPreviews?: boolean;
  subscriptionId: string;
  threadId: string;
  turnIds?: string[];
  turnLimit: number;
}

interface PendingRequest extends WorkbenchWebSocketPendingRequestState {
  identity: object;
  timer: Timer | null;
}

export interface WorkbenchWebSocketRequestControllerOptions {
  workspace?: Omit<ConstructorParameters<typeof WorkbenchWorkspaceObservationController<BridgeClient>>[0], "publish" | "log" | "reload">;
  voice?: DaemonRuntimeObjects["voice"];
  repo?: Pick<DaemonRuntimeObjects["repo"], "readAvailability">;
  reportDelivery: (delivery: WorkbenchWebSocketDelivery) => void;
  clearTimeout?: (timer: Timer) => void;
  daemonRequests?: Pick<WorkbenchDaemonRequestController, "accepts" | "handle">;
  threadActions?: Pick<import("./thread/WorkbenchThreadActionController").default, "materialize">;
  harnesses: Pick<WorkbenchHarnessController, "resolveHarness">
    & Partial<Pick<WorkbenchHarnessController, "resolveThreadIdentity" | "resolveTurnIdentity">>;
  identities?: NativeTranscriptIdentityOwners;
  initialState?: WorkbenchWebSocketRequestControllerState;
  now?: () => number;
  /** Traffic windows (quick small replies included) carrying fewer bytes join the routine traffic line; 0 logs every window. */
  quietTrafficBelowBytes?: number;
  reload: Pick<
    WorkbenchDaemonReloadController,
    "getReloadDirtSnapshot" | "subscribeReloadDirt"
  >;
  setTimeout?: (callback: () => void, delayMs: number) => Timer;
  threadState: Pick<WorkbenchThreadStateController, "handleRequest">;
  transcript: Pick<DaemonTranscriptRegistration, "read" | "subscribe" | "unsubscribe">
    & Partial<Pick<DaemonTranscriptRegistration, "prefetch" | "readBodies">>;
  transcriptReconciliation?: Pick<import("./transcript/WorkbenchTranscriptReconciliationController").default, "healCaptureGaps" | "recoverObservedThread">;
  writeLine?: (line: string) => void;
}

function asRecord(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readResponseId(message: unknown): RequestId | undefined {
  const record = asRecord(message);
  const id = record?.id;
  if (id === null || typeof id === "number" || typeof id === "string") return id as RequestId;
  return undefined;
}

function responseIsError(message: unknown) {
  const record = asRecord(message);
  return Boolean(record && "error" in record && record.error !== undefined);
}

function readResponseErrorMessage(message: unknown) {
  const error = asRecord(asRecord(message)?.error);
  const rawMessage = typeof error?.message === "string" ? error.message : "";
  return rawMessage.trim() ? rawMessage : null;
}

export default class WorkbenchWebSocketRequestController {
  private readonly voice: DaemonRuntimeObjects["voice"] | undefined;
  private readonly repo: WorkbenchWebSocketRequestControllerOptions["repo"];
  private lifecycle: "active" | "suspended" | "disposed" = "active";
  private get detached() { return this.lifecycle !== "active"; }
  private generation = new AbortController();
  private readonly reportDelivery: WorkbenchWebSocketRequestControllerOptions["reportDelivery"];
  private readonly eventLog: WorkbenchWebSocketEventLog;
  private readonly harnesses: WorkbenchWebSocketRequestControllerOptions["harnesses"];
  private readonly identities: WorkbenchWebSocketRequestControllerOptions["identities"];
  private readonly daemonRequests: NonNullable<WorkbenchWebSocketRequestControllerOptions["daemonRequests"]>;
  private readonly now: NonNullable<WorkbenchWebSocketRequestControllerOptions["now"]>;
  private readonly pending = new Map<BridgeClient, Map<RequestId, PendingRequest>>();
  private readonly reload: WorkbenchWebSocketRequestControllerOptions["reload"];
  private readonly reloadDirtObservers = new Map<string, WorkbenchWebSocketReloadDirtObserverState>();
  private reloadDirtRevision: number;
  private unsubscribeReloadDirt: (() => void) | null = null;
  private readonly schedule: NonNullable<WorkbenchWebSocketRequestControllerOptions["setTimeout"]>;
  private readonly cancel: NonNullable<WorkbenchWebSocketRequestControllerOptions["clearTimeout"]>;
  private readonly stream: WorkbenchWebSocketStreamController;
  private readonly threadState: WorkbenchWebSocketRequestControllerOptions["threadState"];
  private readonly transcript: WorkbenchWebSocketRequestControllerOptions["transcript"];
  private readonly transcriptReconciliation: WorkbenchWebSocketRequestControllerOptions["transcriptReconciliation"];
  private readonly transcriptSubscriptions = new Map<string, WorkbenchWebSocketTranscriptSubscriptionState>();
  private readonly transcriptCapabilitiesAnnounced = new WeakSet<BridgeClient>();
  private readonly workspaceOwners: WorkbenchWebSocketRequestControllerOptions["workspace"];
  private workspace: WorkbenchWorkspaceObservationController<BridgeClient> | null = null;
  private workspaceInterests: NonNullable<WorkbenchWebSocketRequestControllerState["workspaceInterests"]> = [];
  private readonly writeLine: NonNullable<WorkbenchWebSocketRequestControllerOptions["writeLine"]>;
  /** Recent frames for `wb debug socket`; memory only and reset with this reloadable owner. */
  private readonly traffic = new WebSocketTrafficBuffer();
  private readonly connectionIds = new Map<BridgeClient, string>();
  /** Questions sent to connected apps, by request id, until their answer, deadline or cancellation. */
  private readonly appQueries = new Map<string, AppQuery>();
  /** Each connection's cancellable running daemon requests. */
  private readonly inflight = new Map<string, WorkbenchRpcInflight>();

  constructor({
    voice,
    repo,
    clearTimeout: cancel = clearTimeout,
    daemonRequests = {
      accepts: () => false,
      handle: async (request) => ({ id: request.id ?? null, error: { code: -32601, message: "Daemon method not found." } }),
    },
    harnesses,
    identities,
    initialState,
    now = Date.now,
    quietTrafficBelowBytes,
    reload,
    reportDelivery,
    setTimeout: schedule = setTimeout,
    threadState,
    transcript,
    transcriptReconciliation,
    workspace,
    writeLine = (line) => process.stdout.write(`${line}\n`),
  }: WorkbenchWebSocketRequestControllerOptions) {
    this.transcriptReconciliation = transcriptReconciliation;
    this.voice = voice;
    this.repo = repo;
    this.cancel = cancel;
    this.eventLog = new WorkbenchWebSocketEventLog({
      clearTimeout: cancel, now, quietBelowBytes: quietTrafficBelowBytes, setTimeout: schedule, writeLine,
    });
    this.daemonRequests = daemonRequests;
    this.harnesses = harnesses;
    this.identities = identities;
    this.now = now;
    this.reload = reload;
    this.reportDelivery = reportDelivery;
    this.reloadDirtRevision = initialState?.reloadDirtRevision ?? 0;
    for (const observer of initialState?.reloadDirtObservers ?? []) {
      this.reloadDirtObservers.set(observer.connectionId, observer);
    }
    this.schedule = schedule;
    this.stream = new WorkbenchWebSocketStreamController({
      clearTimeout: cancel,
      initialState: initialState?.stream,
      now,
      setTimeout: schedule,
      writeLine,
    });
    this.threadState = threadState;
    this.transcript = transcript;
    this.writeLine = writeLine;
    this.workspaceOwners = workspace;
    this.workspaceInterests = initialState?.workspaceInterests ?? [];
    for (const state of initialState?.pending ?? []) this.restorePending(state);
    for (const subscription of initialState?.transcriptSubscriptions ?? []) {
      this.transcriptSubscriptions.set(this.transcriptSubscriptionKey(subscription.connectionId, subscription.subscriptionId), { ...subscription });
    }
  }

  private startWorkspace() {
    if (this.workspace || !this.workspaceOwners) return;
    const workspace = new WorkbenchWorkspaceObservationController<BridgeClient>({
      ...this.workspaceOwners,
      reload: { read: () => this.reload.getReloadDirtSnapshot(), subscribe: listener => this.reload.subscribeReloadDirt(listener) },
      publish: (client, params, change) => this.publishWorkspace(client, params, change),
      log: entry => this.log(entry),
    });
    this.workspace = workspace;
    const interests = this.workspaceInterests;
    this.workspaceInterests = [];
    for (const interest of interests) {
      try {
        const params = workspace.observe(interest.client, interest.connectionId, interest.request, interest.revision + 1);
        void this.sendJsonToClient(interest.client, { method: WORKSPACE_UPDATED_METHOD, params },
          { eventDetail: `${params.kind} reset=restore` })
          .catch(error => this.reportSendFailure({ method: WORKSPACE_UPDATED_METHOD }, error));
      } catch (error) {
        this.reportSendFailure({ method: "workspace/restore" }, error);
        interest.client.close(1012, "Workspace observation needs a new connection.");
      }
    }
  }

  /** Every change after an observation's first value travels as a keyed delta. */
  private publishWorkspace(client: BridgeClient, value: DaemonWorkspaceObservation, change: DaemonObservationChange) {
    const message = change
      ? { method: WORKSPACE_DELTA_METHOD, params: {
        subscriptionId: value.subscriptionId, generation: value.generation, kind: value.kind,
        baseRevision: change.baseRevision, revision: value.revision, delta: change.delta,
      } }
      : { method: WORKSPACE_UPDATED_METHOD, params: value };
    const eventDetail = change ? `${value.kind} ${describeObservationDelta(change.delta)}` : `${value.kind} reset=restore`;
    const cause = change ? observationDeltaCause(change.delta) : null;
    const eventSubject = change
      ? { ...observationDeltaSubjects(change.delta), kind: value.kind, group: `workspace:${value.kind}`, ...cause }
      : null;
    void this.sendJsonToClient(client, message, { eventDetail, eventSubject, warnAboveBytes: WORKSPACE_PUSH_WARNING_BYTES })
      .catch(error => this.reportSendFailure({ method: message.method }, error));
  }

  /**
   * Thread-less provider events (account, models) go everywhere. Everything about one thread reaches browsers
   * through its observation and transcript stream, so a thread's own provider events are never forwarded.
   */
  private wantsProviderEvent(envelope: Record<string, unknown> | null) {
    if (!envelope || !ProviderKeySchema.safeParse(envelope[WORKBENCH_HARNESS_FIELD]).success) return true;
    const params = asRecord(envelope.params);
    const thread = asRecord(params?.thread);
    return typeof params?.threadId !== "string" && typeof thread?.id !== "string";
  }

  async start() {
    this.assertActive();
    this.startWorkspace();
    if (this.unsubscribeReloadDirt) return;
    const signal = this.generation.signal;
    this.unsubscribeReloadDirt = this.reload.subscribeReloadDirt(() => {
      if (!signal.aborted) this.publishReloadDirt();
    });
    if (this.reloadDirtObservers.size) this.publishReloadDirt();
  }

  async handleMessage(client: BridgeClient, connectionId: string, data: Buffer, hardReloadPending: boolean) {
    this.assertActive();
    const signal = this.generation.signal;
    let message: JsonRpcRequest;
    const raw = data.toString();
    this.connectionIds.set(client, connectionId);
    try {
      message = JSON.parse(raw) as JsonRpcRequest;
    } catch {
      this.traffic.record({ direction: "in", connection: connectionId, label: "invalid JSON", payload: raw, bytes: data.length });
      client.close(1003, "Invalid JSON.");
      return;
    }
    const method = typeof message.method === "string" && message.method ? message.method : null;
    this.traffic.record({ direction: "in", connection: connectionId,
      label: `wb:${method ?? "missing method"}${"id" in message ? ` #${String(message.id)}` : ""}`, payload: raw, bytes: data.length });
    if (!method) throw new Error("Workbench WebSocket message is missing a method.");
    this.stream.connect(client);

    if (APP_QUERY_RESULT_METHODS.has(method)) {
      // An answer past its deadline or cancellation finds no question; it is simply late.
      const address = AppQueryResultAddressSchema.safeParse(message);
      const query = address.success ? this.appQueries.get(address.data.params.requestId) : undefined;
      if (query?.resultMethod === method) query.accept(message);
      return;
    }
    // Relay presence and results belong to the process-wide relay, which outlives this routing generation.
    if (method === RELAY_PRESENCE_METHOD) {
      getProcessNetworkRelay().acceptPresence(client, message.params);
      return;
    }
    if (method === RELAY_RESULT_METHOD) {
      getProcessNetworkRelay().acceptResult(client, message.params);
      return;
    }
    if (method === WORKBENCH_RPC_CANCEL_METHOD) {
      const cancel = WorkbenchRpcCancelSchema.safeParse(message);
      if (cancel.success) this.inflight.get(connectionId)?.cancel(cancel.data);
      else this.log({ source: "WS", subject: "request cancellation", status: "invalid", detail: "does not match its contract" });
      return;
    }

    if (method === WORKBENCH_EVENT_STREAM_ACK_METHOD) {
      this.eventLog.record("in", "workbench", method, data.length);
      const acknowledgement = WorkbenchEventStreamAckSchema.safeParse(message);
      if (acknowledgement.success) this.stream.acknowledge(client, acknowledgement.data.params.sequence);
      else this.stream.reportInvalidAcknowledgement();
      return;
    }

    const requestId = "id" in message ? message.id : undefined;
    const isRequest = requestId === null || typeof requestId === "number" || typeof requestId === "string";
    const transcriptRequest = decodeWorkbenchTranscriptRequest(method, message.params);
    const daemonRequest = this.daemonRequests.accepts(method);
    const workspaceRequest = method === WORKSPACE_OBSERVE_METHOD || method === WORKSPACE_RELEASE_METHOD || method === WORKSPACE_RETARGET_METHOD;
    const workbenchRequest = daemonRequest || method.startsWith("voice/") || method === REPO_RUNTIME_READ_METHOD
      || method.startsWith("workbench/thread-state/")
      || workspaceRequest
      || method === WORKBENCH_RELOAD_DIRT_READ_METHOD
      || transcriptRequest !== null;
    const harness = workbenchRequest ? "workbench" : "unknown";
    if (isRequest) this.beginRequest(client, requestId, data.length, methodLabel(harness, method), method);
    else this.eventLog.record("in", harness, method, data.length, describeWebSocketEvent(message.params));

    if (hardReloadPending) {
      if (isRequest) {
        await this.sendJsonToClient(client, {
          id: requestId,
          error: { code: -32000, message: "The daemon is hard reloading; reconnect shortly." },
        });
      }
      return;
    }

    await this.announceTranscriptCapabilities(client);
    signal.throwIfAborted();

    if (workbenchRequest && isRequest) {
      if (workspaceRequest) {
        try {
          this.startWorkspace();
          if (!this.workspace) throw new Error("Workspace observation support is unavailable.");
          const result = method === WORKSPACE_OBSERVE_METHOD
            ? this.workspace.observe(client, connectionId, DaemonWorkspaceObserveSchema.parse(message.params))
            : method === WORKSPACE_RETARGET_METHOD
              ? this.workspace.retarget(connectionId, DaemonWorkspaceRetargetSchema.parse(message.params))
              : this.workspace.release(connectionId, WorkspaceReleaseSchema.parse(message.params));
          await this.sendJsonToClient(client, { id: requestId, result });
        } catch (error) {
          const invalid = error instanceof z.ZodError;
          const message = invalid ? "Workspace observation request is invalid."
            : (error instanceof Error ? error.message : "Workspace observation failed.")
              .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, 512);
          if (!invalid) this.log({ source: "WS", subject: "workspace observation", status: "failed", error });
          await this.sendJsonToClient(client, { id: requestId, error: { code: invalid ? -32602 : -32000, message } });
        }
        return;
      }
      if (method.startsWith("voice/")) {
        try {
          if (!this.voice) throw new Error("Voice support is unavailable or reloading.");
          let result: object = { ok: true };
          const params = message.params;
          const session = () => z.object({ sessionId: z.string().uuid() }).strict().parse(params).sessionId;
          switch (method) {
            case "voice/configuration/read": result = await this.voice.settings.read(); break;
            case "voice/configuration/write": {
              const configuration = VoiceConfigurationSchema.parse(params);
              await this.voice.settings.write(configuration);
              if (!configuration.selection) await this.voice.controller.clear();
              break;
            }
            case "voice/agents": result = { data: await this.voice.agents() }; break;
            case "voice/prepare": await this.voice.controller.prepare(); break;
            case "voice/start": await this.voice.controller.start(connectionId, VoiceStartSchema.parse(params), event => {
              void this.sendJsonToClient(client, { method: "voice/event", params: event })
                .catch(error => this.reportSendFailure({ method: "voice/event" }, error));
            }); break;
            case "voice/audio": await this.voice.controller.audio(connectionId, VoiceAudioSchema.parse(params)); break;
            case "voice/finish": await this.voice.controller.finish(connectionId, session()); break;
            case "voice/cancel": await this.voice.controller.cancel(connectionId, session()); break;
            default: throw new Error("Unknown voice request.");
          }
          await this.sendJsonToClient(client, { id: requestId, result });
        } catch (error) {
          await this.sendJsonToClient(client, { id: requestId, error: { code: -32000,
            message: error instanceof z.ZodError ? "Invalid voice request." : error instanceof Error ? error.message.slice(0, 512) : "Voice request failed." } });
        }
        return;
      }
      if (method === REPO_RUNTIME_READ_METHOD) {
        try {
          if (!this.repo) throw new Error("Virtual repository support is unavailable or reloading.");
          await this.sendJsonToClient(client, { id: requestId, result: await this.repo.readAvailability() });
        } catch (error) {
          await this.sendJsonToClient(client, { id: requestId, error: { code: -32000,
            message: error instanceof Error ? error.message.slice(0, 512) : "Repository availability check failed." } });
        }
        return;
      }
      if (daemonRequest) {
        await this.sendJsonToClient(client, await this.inflightFor(connectionId).run(requestId,
          cancellation => this.daemonRequests.handle(message, connectionId, cancellation)));
        return;
      }
      if (method === WORKBENCH_RELOAD_DIRT_READ_METHOD) {
        const params = asRecord(message.params);
        if (params === null || Object.keys(params).length !== 0) {
          await this.sendJsonToClient(client, { id: requestId, error: { code: -32000, message: "Invalid Workbench reload dirt request." } });
          return;
        }
        this.reloadDirtObservers.set(connectionId, { client, connectionId });
        await this.sendJsonToClient(client, {
          id: requestId,
          result: {
            revision: this.reloadDirtRevision,
            snapshot: this.reload.getReloadDirtSnapshot(),
          },
        });
        return;
      }
      if (transcriptRequest) {
        try {
          if ("message" in transcriptRequest) throw new Error(transcriptRequest.message);
          const result = await this.handleTranscriptRequest(client, connectionId, transcriptRequest.data);
          await this.sendJsonToClient(client, { id: requestId, result });
        } catch (error) {
          await this.sendJsonToClient(client, {
            id: requestId,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : "Transcript request failed.",
            },
          });
        }
        return;
      }
      try {
        const input = { method, ...(asRecord(message.params) ?? {}) };
        const parsed = WorkbenchThreadStateRequestSchema.safeParse(input);
        const request = this.identities && parsed.success ? await mapWorkbenchThreadStateRequest(this.identities, parsed.data) : input;
        signal.throwIfAborted();
        const result = await this.threadState.handleRequest(connectionId, request);
        if (result.error) {
          await this.sendJsonToClient(client, { id: requestId, error: {
            code: -32000, message: result.error.message, data: { reason: result.error.code },
          } });
        } else {
          await this.sendJsonToClient(client, { id: requestId, result: result.result });
        }
      } catch (error) {
        signal.throwIfAborted();
        await this.sendJsonToClient(client, { id: requestId, error: { code: -32000, message: error instanceof Error ? error.message : "Thread state identity projection failed." } });
      }
      return;
    }

    if (isRequest) {
      await this.sendJsonToClient(client, {
        id: requestId,
        error: { code: -32601, message: "Workbench method not found." },
      });
    }
  }

  /**
   * Answers `wb debug socket` from this daemon's frames and each connected app server's frames. Apps answer over
   * the socket they already hold. A CLI inspection has no use for an answer after SPY_ANSWER_DEADLINE_MS, so a
   * silent connection (a peer, or an app mid-reload) is reported as unanswered rather than awaited.
   */
  async spy(query: WebSocketTrafficQuery, target: "all" | "daemon" | "app", signal: AbortSignal) {
    this.assertActive();
    const daemon = target === "app" ? null : this.traffic.query(query);
    if (target === "daemon") return { daemon, apps: [] };
    return {
      daemon,
      apps: await Promise.all(this.openApps().map(async ([client, connection]) => {
        const answer = await this.askApp(client, {
          method: WEBSOCKET_SPY_QUERY_METHOD, params: { query }, resultMethod: WEBSOCKET_SPY_RESULT_METHOD,
          parse: message => resultOf(WebSocketSpyResultNotificationSchema.safeParse(message)),
          deadlineMs: SPY_ANSWER_DEADLINE_MS,
        }, signal);
        return "failure" in answer
          ? { connection, result: null, failure: answer.failure }
          : { connection, result: answer.result, failure: null };
      })),
    };
  }

  /**
   * Answers `wb debug cpu --process app`: only the local app server samples itself (others stay silent, like for the
   * socket spy).
   */
  async profileApp(seconds: number, signal: AbortSignal): Promise<CapturedCpuProfile | { failure: string }> {
    const answer = await this.askLocalApp({
      method: CPU_PROFILE_QUERY_METHOD, params: { seconds }, resultMethod: CPU_PROFILE_RESULT_METHOD,
      parse: message => resultOf(CpuProfileResultNotificationSchema.safeParse(message)),
      deadlineMs: seconds * 1_000 + PROFILE_ANSWER_GRACE_MS,
    }, signal);
    return "failure" in answer ? answer : answer.result;
  }

  /** Answers `wb dirt` for the local app server's scopes, which only that app's loaded sources know. */
  async appReloadOwnership(query: ReloadOwnershipQuery, signal: AbortSignal): Promise<ReloadOwnershipAnswer | { failure: string }> {
    const answer = await this.askLocalApp({
      method: RELOAD_OWNERSHIP_QUERY_METHOD, params: { query }, resultMethod: RELOAD_OWNERSHIP_RESULT_METHOD,
      parse: message => resultOf(ReloadOwnershipResultNotificationSchema.safeParse(message)),
      deadlineMs: SPY_ANSWER_DEADLINE_MS,
    }, signal);
    return "failure" in answer ? answer : answer.result;
  }

  private openApps() {
    this.assertActive();
    return [...this.connectionIds].filter(([client]) => client.readyState === client.OPEN);
  }

  /**
   * Asks every connected app; only the local app server answers. The first answer wins (an answered failure counts as one);
   * with none, each connection's reason is joined.
   */
  private async askLocalApp<Result extends object>(request: AppQueryRequest<Result>, signal: AbortSignal): Promise<{ result: Result } | { failure: string }> {
    const clients = this.openApps();
    if (!clients.length) return { failure: "no app server is connected to this daemon" };
    const answers = clients.map(async ([client, connection]) => {
      const answer = await this.askApp(client, request, signal);
      return "failure" in answer ? { failure: `${connection}: ${answer.failure}` } : answer;
    });
    const answered = await Promise.any(answers.map(async pending => {
      const answer = await pending;
      if ("failure" in answer) throw new Error(answer.failure);
      return answer;
    })).catch(() => null);
    if (answered) return answered;
    return { failure: (await Promise.all(answers)).map(answer => "failure" in answer ? answer.failure : "").join("; ") };
  }

  private askApp<Result>(client: BridgeClient, request: AppQueryRequest<Result>, signal: AbortSignal) {
    const requestId = randomUUID();
    return new Promise<{ result: Result } | { failure: string }>(resolve => {
      const finish = (answer: { result: Result } | { failure: string }) => {
        if (!this.appQueries.delete(requestId)) return;
        this.cancel(timer);
        signal.removeEventListener("abort", abort);
        resolve(answer);
      };
      const abort = () => finish({ failure: "cancelled" });
      const timer = this.schedule(() => finish({
        failure: `no answer within ${request.deadlineMs}ms (not the local app server, or reloading)`,
      }), request.deadlineMs);
      this.appQueries.set(requestId, {
        resultMethod: request.resultMethod,
        accept: message => {
          const result = request.parse(message);
          if (result === null) this.log({ source: "WS", subject: `app ${request.resultMethod}`, status: "invalid", detail: "does not match its contract" });
          else finish({ result });
        },
      });
      signal.addEventListener("abort", abort, { once: true });
      void this.sendJsonToClient(client, { method: request.method, params: { requestId, ...request.params } }).catch(error =>
        finish({ failure: `send failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}` }));
    });
  }

  reportSendFailure(message: unknown, error: unknown) {
    process.stderr.write(`${formatWebSocketSendFailure(message, error)}\n`);
  }

  completeDelivery(delivery: WorkbenchWebSocketDelivery) {
    this.assertActive();
    if (delivery.outcome === "send-error" && delivery.streamEvent) this.stream.failDelivery(delivery.streamEvent);
    if (delivery.outcome !== "send-error" && delivery.eventMethod) {
      this.eventLog.record("out", delivery.eventHarness, delivery.eventMethod, delivery.outBytes, delivery.eventDetail ?? null,
        delivery.eventSubject ?? null);
    }
    const pending = delivery.request ? this.pending.get(delivery.client)?.get(delivery.request.id) : undefined;
    if (pending && pending.identity === delivery.request?.identity) {
      this.complete(pending, delivery.outcome, delivery.processMs, delivery.jsonMs, delivery.sendMs, delivery.outBytes, delivery.errorMessage);
    }
  }

  /**
   * `eventDetail` replaces the generic envelope description in traffic logs; `warnAboveBytes` names any
   * workspace push over budget, the tripwire for an observation regressing to snapshot resends.
   */
  async sendJsonToClient(client: BridgeClient, message: unknown, options: {
    eventDetail?: string; eventSubject?: WebSocketEventSubject | null; warnAboveBytes?: number;
  } = {}) {
    this.assertActive();
    const signal = this.generation.signal;
    const envelope = asRecord(message);
    if (!this.wantsProviderEvent(envelope)) return;
    const eventMethod = typeof envelope?.method === "string" ? envelope.method : null;
    const eventHarness = envelope?.[WORKBENCH_HARNESS_FIELD];
    const responseId = readResponseId(message);
    const pending = responseId === undefined ? null : this.pending.get(client)?.get(responseId) ?? null;
    const streamEvent = this.stream.prepareDelivery(client, message);
    const deliveryMessage = streamEvent?.message ?? message;
    const responseErrorMessage = readResponseErrorMessage(message);
    const serializeStartedAt = this.now();
    let serialized: string;
    try {
      const value = JSON.stringify(deliveryMessage);
      if (typeof value !== "string") throw new Error("Workbench WebSocket message did not serialize to JSON.");
      serialized = value;
    } catch (error) {
      if (streamEvent) this.stream.abandonDelivery(streamEvent);
      if (pending) this.complete(pending, "error", serializeStartedAt - pending.startedAt, this.now() - serializeStartedAt, 0, 0);
      throw error;
    }
    const serializedAt = this.now();
    const processMs = pending ? serializeStartedAt - pending.startedAt : 0;
    const jsonMs = serializedAt - serializeStartedAt;
    const outBytes = Buffer.byteLength(serialized);
    if (options.warnAboveBytes !== undefined && outBytes > options.warnAboveBytes) {
      this.log({ source: "WS", subject: `push ${options.eventDetail ?? eventMethod ?? "message"}`, status: "oversized", detail: formatBytes(outBytes) });
    }
    if (client.readyState !== client.OPEN) {
      if (streamEvent) this.stream.abandonDelivery(streamEvent);
      if (pending) this.complete(pending, "closed", processMs, jsonMs, 0, outBytes);
      return;
    }
    const trafficHarness = ProviderKeySchema.safeParse(eventHarness).success ? eventHarness as WorkbenchHarness : "workbench";
    this.traffic.record({
      direction: "out", connection: this.connectionIds.get(client) ?? "unknown", payload: serialized, bytes: outBytes,
      label: eventMethod
        ? `${methodLabel(trafficHarness, eventMethod)} ${options.eventDetail ?? describeWebSocketEvent(envelope?.params)}`
        : `wb:response #${String(responseId)}${pending ? ` ${pending.method}` : ""}`,
    });

    await new Promise<void>((resolve, reject) => {
      const sentAt = this.now();
      let finished = false;
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true;
        try {
          this.reportDelivery({
            client,
            request: pending ? { id: pending.id, identity: pending.identity } : undefined,
            streamEvent,
            eventMethod,
            // The daemon tags provider events with their harness; every other event it sends is its own.
            eventHarness: ProviderKeySchema.safeParse(eventHarness).success ? eventHarness as WorkbenchHarness : "workbench",
            eventDetail: eventMethod ? options.eventDetail ?? describeWebSocketEvent(envelope?.params) : null,
            eventSubject: options.eventSubject
              ?? (eventMethod && trafficHarness !== "workbench" ? providerEventSubject(envelope?.params) : null),
            outcome: error ? "send-error" : responseIsError(message) ? "error" : "ok",
            processMs,
            jsonMs,
            sendMs: this.now() - sentAt,
            outBytes,
            errorMessage: error ? null : responseErrorMessage,
          });
        } catch (receiptError) {
          this.reportSendFailure({ method: "WebSocket delivery receipt" }, receiptError);
        }
        if (error) reject(error);
        else resolve();
      };
      try {
        if (streamEvent) this.stream.commitDelivery(streamEvent, outBytes);
        client.send(serialized, finish);
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private inflightFor(connectionId: string) {
    let requests = this.inflight.get(connectionId);
    if (!requests) this.inflight.set(connectionId, requests = new WorkbenchRpcInflight());
    return requests;
  }

  async disconnect(client: BridgeClient, connectionId: string) {
    this.assertActive();
    const requests = [...(this.pending.get(client)?.values() ?? [])];
    for (const request of requests) this.complete(request, "closed", this.now() - request.startedAt, 0, 0, 0);
    this.connectionIds.delete(client);
    // Dispatched requests finish without their caller; only an explicit cancellation aborts one.
    this.inflight.delete(connectionId);
    this.stream.disconnect(client);
    this.reloadDirtObservers.delete(connectionId);
    this.unsubscribeTranscriptConnection(connectionId);
    this.workspace?.disconnect(connectionId);
    this.workspaceInterests = this.workspaceInterests.filter(interest => interest.connectionId !== connectionId);
    const cleanup = await Promise.allSettled([
      this.voice?.controller.disconnect(connectionId),
    ]);
    const failures = cleanup.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "WebSocket connection cleanup failed.");
  }

  readEventStreamHealth(): WorkbenchEventStreamHealth {
    this.assertActive();
    return this.stream.readEventStreamHealth();
  }

  detachForReload(): WorkbenchWebSocketRequestControllerState {
    this.suspend();
    const pending = [...this.pending.values()].flatMap((requests) => [...requests.values()].map((request) => {
      const { timer: _timer, ...state } = request;
      return state;
    }));
    return {
      pending,
      reloadDirtObservers: [...this.reloadDirtObservers.values()],
      reloadDirtRevision: this.reloadDirtRevision,
      stream: this.stream.detachForReload(),
      transcriptSubscriptions: [...this.transcriptSubscriptions.values()].map((subscription) => ({ ...subscription })),
      workspaceInterests: [...this.workspaceInterests],
    };
  }

  suspend() {
    if (this.lifecycle !== "active") return;
    this.lifecycle = "suspended";
    if (this.workspace) {
      this.workspaceInterests = this.workspace.captureInterests();
      this.workspace.dispose();
      this.workspace = null;
    }
    this.generation.abort(new Error("Workbench WebSocket request generation retired."));
    this.eventLog.suspend();
    this.stream.suspend();
    for (const requests of this.pending.values()) for (const request of requests.values()) {
      if (request.timer) this.cancel(request.timer);
      request.timer = null;
    }
    for (const { connectionId, subscriptionId } of this.transcriptSubscriptions.values()) {
      this.transcript.unsubscribe(this.transcriptSubscriptionKey(connectionId, subscriptionId));
    }
    this.unsubscribeReloadDirt?.();
    this.unsubscribeReloadDirt = null;
  }

  async resumeAfterFailedReload() {
    if (this.lifecycle === "disposed") throw new Error("Workbench WebSocket request controller is disposed.");
    if (this.lifecycle === "active") return;
    this.lifecycle = "active";
    this.generation = new AbortController();
    this.eventLog.resumeAfterFailedReload();
    this.stream.resumeAfterFailedReload();
    for (const requests of this.pending.values()) for (const request of requests.values()) this.scheduleWarning(request);
    for (const subscription of this.transcriptSubscriptions.values()) {
      void this.subscribeTranscript(subscription).catch((error: unknown) => {
        this.log({ source: "TRANSCRIPT", subject: `thread ${subscription.threadId.slice(0, 8)} subscription restore`, status: "failed", error });
      });
    }
    await this.start();
  }

  dispose() {
    if (this.lifecycle === "disposed") return;
    this.suspend();
    this.lifecycle = "disposed";
    this.workspaceInterests = [];
    this.eventLog.dispose();
    for (const requests of this.pending.values()) {
      for (const request of requests.values()) if (request.timer) this.cancel(request.timer);
    }
    this.pending.clear();
    this.transcriptSubscriptions.clear();
    this.unsubscribeReloadDirt?.();
    this.unsubscribeReloadDirt = null;
    this.reloadDirtObservers.clear();
    this.stream.dispose();
  }

  private async handleTranscriptRequest(
    client: BridgeClient,
    connectionId: string,
    request: WorkbenchTranscriptRequest,
  ) {
    if (request.kind === "read") {
      return {
        snapshot: transcriptSnapshotForProtocol(await this.transcript.read(request.params), request.params.protocolVersion),
      };
    }
    if (request.kind === "prefetch") {
      if (!this.transcript.prefetch) throw new Error("Transcript prefetch is unavailable.");
      return this.transcript.prefetch(request.params);
    }
    if (request.kind === "bodies") {
      if (!this.transcript.readBodies) throw new Error("Transcript body reads are unavailable.");
      return { snapshot: await this.transcript.readBodies(request.params) };
    }
    if (request.kind === "reportConformance") {
      this.log({ source: "TRANSCRIPT", subject: "client conformance", status: "warning", detail: JSON.stringify(request.params) });
      return { reported: true };
    }
    const { subscriptionId } = request.params;
    const key = this.transcriptSubscriptionKey(connectionId, subscriptionId);
    if (request.kind === "unsubscribe") {
      this.transcript.unsubscribe(key);
      this.transcriptSubscriptions.delete(key);
      return { unsubscribed: true };
    }
    await this.subscribeTranscript({
      client,
      connectionId,
      initialItemCredit: request.params.initialItemCredit,
      moments: request.params.moments,
      protocolVersion: request.params.protocolVersion,
      toolPatchPreviews: request.params.toolPatchPreviews,
      subscriptionId,
      threadId: request.params.threadId,
      turnIds: request.params.turnIds,
      turnLimit: request.params.turnLimit,
    });
    void this.transcriptReconciliation?.healCaptureGaps(request.params.threadId);
    void this.transcriptReconciliation?.recoverObservedThread(request.params.threadId);
    return { subscribed: true };
  }

  private async announceTranscriptCapabilities(client: BridgeClient) {
    if (this.transcriptCapabilitiesAnnounced.has(client)) return;
    await this.sendJsonToClient(client, {
      method: workbenchTranscriptNotifications.capabilities.method,
      params: { protocolVersion: WORKBENCH_TRANSCRIPT_PROTOCOL_VERSION },
    });
    this.transcriptCapabilitiesAnnounced.add(client);
  }

  private async subscribeTranscript(subscription: WorkbenchWebSocketTranscriptSubscriptionState) {
    const signal = this.generation.signal;
    const key = this.transcriptSubscriptionKey(subscription.connectionId, subscription.subscriptionId);
    this.transcriptSubscriptions.set(key, subscription);
    try {
      signal.throwIfAborted();
      await this.transcript.subscribe({
        id: key,
        request: {
          threadId: subscription.threadId,
          turnIds: subscription.turnIds,
          turnLimit: subscription.turnLimit,
          ...(subscription.initialItemCredit === undefined ? {} : { itemCredit: subscription.initialItemCredit }),
        },
        publish: async (snapshot) => {
          if (signal.aborted || this.detached || this.transcriptSubscriptions.get(key) !== subscription) return;
          await this.sendJsonToClient(subscription.client, {
            method: workbenchTranscriptNotifications.updated.method,
            params: {
              stream: "workbench:transcript",
              subscriptionId: subscription.subscriptionId,
              snapshot: transcriptSnapshotForProtocol(snapshot, subscription.protocolVersion),
            },
          }, { eventSubject: transcriptSubject(subscription.threadId) });
        },
        ...(subscription.moments ? { moments: true } : {}),
        ...(subscription.protocolVersion !== undefined && subscription.protocolVersion >= 3 ? {
          publishStream: (update: import("workbench-shared/workbench/transcript/thread-transcript-stream").TranscriptStreamUpdate) => {
            if (update.kind === "toolPatch" && !subscription.toolPatchPreviews) return;
            if (signal.aborted || this.detached || this.transcriptSubscriptions.get(key) !== subscription) return;
            void this.sendJsonToClient(subscription.client, {
              method: workbenchTranscriptNotifications.streamed.method,
              params: {
                subscriptionId: subscription.subscriptionId,
                update: transcriptStreamUpdateForProtocol(update, subscription.protocolVersion),
              },
            }, { eventSubject: transcriptSubject(subscription.threadId) }).catch(error => this.log({
              source: "TRANSCRIPT", subject: `thread ${subscription.threadId.slice(0, 8)} stream publication`, status: "failed", error,
            }));
          },
        } : {}),
      });
    } catch (error) {
      if (!signal.aborted && this.transcriptSubscriptions.get(key) === subscription) {
        this.transcriptSubscriptions.delete(key);
        this.transcript.unsubscribe(key);
      }
      throw error;
    }
  }

  private unsubscribeTranscriptConnection(connectionId: string) {
    for (const [key, subscription] of this.transcriptSubscriptions) {
      if (subscription.connectionId !== connectionId) continue;
      this.transcript.unsubscribe(key);
      this.transcriptSubscriptions.delete(key);
    }
  }

  private transcriptSubscriptionKey(connectionId: string, subscriptionId: string) {
    return `${connectionId}\0${subscriptionId}`;
  }

  private publishReloadDirt() {
    this.reloadDirtRevision += 1;
    const envelope = {
      revision: this.reloadDirtRevision,
      snapshot: this.reload.getReloadDirtSnapshot(),
    };
    for (const observer of this.reloadDirtObservers.values()) {
      void this.sendJsonToClient(observer.client, {
        method: WORKBENCH_RELOAD_DIRT_UPDATED_METHOD,
        params: envelope,
      }).catch((error: unknown) => {
        this.log({ source: "RELOAD", subject: "reload dirt publication", status: "failed", error });
      });
    }
  }

  private beginRequest(client: BridgeClient, id: RequestId, inBytes: number, label: string, method: string) {
    let requests = this.pending.get(client);
    if (!requests) {
      requests = new Map();
      this.pending.set(client, requests);
    }
    const existing = requests.get(id);
    if (existing) this.complete(existing, "replaced", this.now() - existing.startedAt, 0, 0, 0);
    const startedAt = this.now();
    const request: PendingRequest = {
      identity: {},
      client,
      id,
      inBytes,
      method: label,
      nextWarningAt: startedAt + PENDING_WARNING_THRESHOLD_MS,
      startedAt,
      timer: null,
    };
    requests.set(id, request);
    this.scheduleWarning(request);
  }

  private restorePending(state: WorkbenchWebSocketPendingRequestState) {
    let requests = this.pending.get(state.client);
    if (!requests) {
      requests = new Map();
      this.pending.set(state.client, requests);
    }
    const request = { ...state, identity: state.identity ?? {}, timer: null } satisfies PendingRequest;
    requests.set(state.id, request);
    this.scheduleWarning(request);
  }

  private scheduleWarning(request: PendingRequest) {
    const timer = this.schedule(() => {
      if (request.timer !== timer) return;
      request.timer = null;
      if (this.detached || this.pending.get(request.client)?.get(request.id) !== request) return;
      const now = this.now();
      this.log({ source: "WS", subject: request.method, status: "pending", elapsedMs: now - request.startedAt });
      request.nextWarningAt = now + nextPendingWarningDelay(now - request.startedAt);
      this.scheduleWarning(request);
    }, Math.max(0, request.nextWarningAt - this.now()));
    request.timer = timer;
  }

  private complete(
    request: PendingRequest,
    outcome: CompletionOutcome,
    processMs: number,
    jsonMs: number,
    sendMs: number,
    outBytes: number,
    errorMessage: string | null = null,
  ) {
    if (request.timer) this.cancel(request.timer);
    const requests = this.pending.get(request.client);
    if (requests?.get(request.id) === request) requests.delete(request.id);
    if (requests?.size === 0) this.pending.delete(request.client);
    const totalMs = this.now() - request.startedAt;
    // A quick, small, successful reply is routine traffic; slow, heavy or failed ones name themselves.
    if (outcome === "ok" && !errorMessage && totalMs < PENDING_WARNING_THRESHOLD_MS && outBytes < WORKSPACE_PUSH_WARNING_BYTES) {
      this.eventLog.recordReply(request.method, request.inBytes + outBytes);
      return;
    }
    this.log({
      source: "WS", subject: request.method, status: outcome, elapsedMs: totalMs,
      detail: `process: ${formatLogDuration(processMs)}, json: ${formatLogDuration(jsonMs)}, send: ${formatLogDuration(sendMs)}, `
        + `in: ${formatBytes(request.inBytes)}, out: ${formatBytes(outBytes)}`,
      ...errorMessage ? { error: errorMessage } : {},
    });
  }

  private log(entry: ProcessLogEntry) {
    this.writeLine(formatProcessLog(entry));
  }

  private assertActive() {
    if (this.detached) throw new Error("Workbench WebSocket request controller is detached.");
  }
}
