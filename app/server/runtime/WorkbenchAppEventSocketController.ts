/*
 * Exports:
 * - default WorkbenchAppEventSocketController: own reloadable app event sockets, grants, delivery, browser request cancellation, bounded traffic logs
 *   grouped by the threads frames are about and what they meant (heartbeats left out, app-state writes as one line with
 *   their reply and echo; else named by the event each frame carries; routine windows roll into one line a minute), RPCs
 *   still running after 2s and their totals (named by the daemon method, target and id), and socket spy recording.
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import type WorkbenchProcessLogger from "workbench-shared/process/WorkbenchProcessLogger";
import { WORKBENCH_APP_NETWORK_SOCKET_PATH } from "workbench-shared/http/workbench-app-events";
import {
  WorkbenchAppRpcRequestSchema, WorkbenchAppRuntimeResponseSchema, type WorkbenchAppRpcRequest,
} from "workbench-shared/http/workbench-app-rpc";
import type { WorkspaceObservationDelta } from "workbench-shared/workbench/workspace/workspace-observation";
import { describeObservationDelta, observationDeltaSubjects } from "workbench-shared/workbench/workspace/observation-patch";
import { observationDeltaCause } from "workbench-shared/workbench/workspace/observation-delta-cause";
import type { WorkbenchClientStateMutation } from "workbench-shared/state/workbench-client-state";
import {
  formatWebSocketBytes, formatWebSocketEventSummary, formatWebSocketExchangeSummary, formatWebSocketSubjectSummary,
  threadEventSubject, webSocketSubjectKey, type WebSocketExchangeWindow, type WebSocketSubjectWindow,
} from "workbench-shared/process/websocket-traffic-format";
import type WebSocketTrafficBuffer from "workbench-shared/process/WebSocketTrafficBuffer";
import WebSocketRoutineTraffic, { ROUTINE_WEBSOCKET_WINDOW_BYTES } from "workbench-shared/process/websocket-routine-traffic";
import startPendingLog from "workbench-shared/process/pending-operation-log";
import WorkbenchWorkspaceRequestController from "../workspace/WorkbenchWorkspaceRequestController";
import type WorkbenchWorkspaceController from "../workspace/WorkbenchWorkspaceController";
import type WorkbenchWorkspaceThreads from "../workspace/WorkbenchWorkspaceThreads";
import type WorkbenchThreadPlacementController from "../state/WorkbenchThreadPlacementController";
import type WorkbenchWorkspaceDrafts from "../workspace/WorkbenchWorkspaceDrafts";
import type WorkbenchDaemonSources from "../workspace/WorkbenchDaemonSources";
import type WorkbenchGitPeerSync from "../workspace/WorkbenchGitPeerSync";
import type { VoiceSessionEvent } from "workbench-shared/workbench/voice/voice-session-contract";
import type { WorkbenchAppNetworkEvent } from "workbench-shared/http/workbench-app-events";
import { z } from "workbench-shared/schema";
import { WorkbenchRpcCancelSchema, WorkbenchRpcInflight } from "workbench-shared/workbench/rpc-cancellation";
import { workbenchNetworkActionKeepsAppConnection } from "workbench-shared/http/workbench-network";
import type WorkbenchNetworkController from "../network/WorkbenchNetworkController.ts";
import type WorkbenchNetworkRoutes from "../network/WorkbenchNetworkRoutes.ts";
import type WorkbenchPresentationController from "../state/WorkbenchPresentationController.ts";
import type WorkbenchPresentationImportController from "../state/WorkbenchPresentationImportController.ts";
import type WorkbenchBrowserStateRegistry from "../state/WorkbenchBrowserStateRegistry.ts";
import type WorkbenchUserAvailability from "../state/WorkbenchUserAvailability.ts";
import { readAppRpcFailure } from "./app-rpc-failure.ts";
import type WorkbenchAppSettingsController from "./WorkbenchAppSettingsController.ts";
import type WorkbenchAppPortRoutes from "./WorkbenchAppPortRoutes.ts";
import type WorkbenchAppReloadOrchestrator from "./WorkbenchAppReloadOrchestrator";
import type WorkbenchMcpSignInRoutes from "../workspace/WorkbenchMcpSignInRoutes";

type Frame =
  | Extract<WorkbenchAppNetworkEvent, { kind: "transcriptSnapshot" | "transcriptStream" | "transcriptState" }>
  | Extract<WorkbenchAppNetworkEvent, { kind: "threadEvent" }>
  | { kind: "voice"; event: VoiceSessionEvent }
  | { kind: "workspaceDelta"; delta: WorkspaceObservationDelta }
  | { kind: "network"; snapshot: ReturnType<WorkbenchNetworkRoutes["snapshotFor"]> }
  | { kind: "presentation"; event: { revision: number } }
  | { kind: "presentation-import"; status: ReturnType<WorkbenchPresentationImportController["snapshot"]> }
  | Extract<WorkbenchAppNetworkEvent, { kind: "mcp-sign-in" }>
  | { kind: "state"; revision: number }
  | { kind: "runtime" };

function boundedSocketError(error: Error) {
  return error.message.replace(/\p{Cc}/gu, "").slice(0, 300);
}

const shortRef = (label: "thread" | "daemon", value: unknown) => typeof value === "string" && value
  ? ` ${label}=${value.replace(/[^\w-]/gu, "").slice(0, 8)}` : "";

/** Traffic logs name the event a frame carries, never its payload values. */
function describeFrame(frame: Frame): string {
  switch (frame.kind) {
    case "workspaceDelta":
      return `workspace ${frame.delta.kind} ${describeObservationDelta(frame.delta.delta)}`;
    case "threadEvent": {
      const params = frame.notification.params as { threadId?: unknown } | undefined;
      return `threadEvent ${frame.harness}:${frame.notification.method.slice(0, 80)}${shortRef("thread", params?.threadId)}`;
    }
    case "transcriptSnapshot":
    case "transcriptStream":
      return `${frame.kind}${shortRef("thread", (frame.data as { threadId?: unknown }).threadId)}`;
    default:
      return frame.kind;
  }
}

/** What an RPC asks for and where; the `workspace/command` envelope says nothing, so its daemon method stands in. */
function describeAppRpcCall(input: WorkbenchAppRpcRequest) {
  switch (input.method) {
    case "workspace/command": {
      const { method, params, scope } = input.params;
      return method + shortRef("thread", params.threadId)
        + (scope?.kind === "thread" ? shortRef("thread", scope.threadId)
          : scope?.kind === "folder" ? shortRef("daemon", scope.location.daemonId)
            : scope?.kind === "installation" ? shortRef("daemon", scope.daemonId) : "");
    }
    case "workspace/thread/action": return `${input.method} ${input.params.intent.kind}${shortRef("thread", input.params.threadId)}`;
    case "workspace/transcript": return `${input.method} ${input.params.kind}`;
    case "workspace/layout": return `${input.method} ${input.params.action}`;
    default: return input.method;
  }
}

/** One subject for an RPC's pending, ok and failed lines, so concurrent calls can be told apart. */
function describeAppRpc(input: WorkbenchAppRpcRequest) {
  return `app RPC ${describeAppRpcCall(input)} #${input.id}`;
}

type FrameSubject = {
  subjects: readonly string[]; fields: readonly string[]; kind: string; group?: string; cause?: string; heartbeat?: boolean;
};

/** The threads a frame is about, so traffic logs can say what each thread did instead of listing frames. */
function frameSubject(frame: Frame, aboutThread: string | null): FrameSubject | null {
  if (frame.kind === "workspaceDelta") {
    const found = observationDeltaSubjects(frame.delta.delta);
    const about = found.subjects.length ? null : threadEventSubject({ threadId: aboutThread });
    return {
      subjects: about?.subjects ?? found.subjects, fields: found.fields, kind: frame.delta.kind,
      group: `workspace:${frame.delta.kind}`, ...observationDeltaCause(frame.delta.delta),
    };
  }
  if (frame.kind === "threadEvent") {
    const subject = threadEventSubject(frame.notification.params);
    return subject && { ...subject, kind: `${frame.harness}:${frame.notification.method.slice(0, 80)}` };
  }
  if (frame.kind === "transcriptSnapshot" || frame.kind === "transcriptStream") {
    const subject = threadEventSubject({ threadId: (frame.data as { threadId?: unknown }).threadId });
    return subject && { ...subject, kind: "transcript" };
  }
  return null;
}

const APP_STATE_CAUSES: Readonly<Record<string, Readonly<Record<WorkbenchClientStateMutation["action"], string>>>> = {
  composerDraft: { put: "draft saved", delete: "draft cleared" },
  lastProjectSelection: { put: "selection saved", delete: "selection cleared" },
  globalPreference: { put: "preference saved", delete: "preference cleared" },
};

/** What one app-state write means, and the project it is about when it names one. */
function appStateMutationCause(mutation: WorkbenchClientStateMutation) {
  const target = mutation.action === "put" ? mutation.record : mutation.identity;
  const subject = "projectId" in target && typeof target.projectId === "string" ? target.projectId.slice(0, 8) : null;
  return {
    cause: APP_STATE_CAUSES[target.kind]?.[mutation.action] ?? `${target.kind} ${mutation.action === "put" ? "saved" : "deleted"}`,
    subject,
  };
}

/** Workspace pushes past this name themselves in the log: the tripwire for snapshot resends. */
const WORKSPACE_PUSH_WARNING_BYTES = 32 * 1024;
const MAX_OUTBOUND_FRAME_BYTES = 100 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 2 * MAX_OUTBOUND_FRAME_BYTES;
// Match the daemon WebSocket's existing default now that app RPC carries files
// and image-bearing messages. Client-log admission has its own smaller limits.
const MAX_INBOUND_FRAME_BYTES = 100 * 1024 * 1024;
type Json = z.infer<ReturnType<typeof z.json>>;

export default class WorkbenchAppEventSocketController {
  // Remote and mobile browsers pay for every byte; JSON frames over 1KB compress several-fold.
  private readonly server = new WebSocketServer({
    noServer: true, maxPayload: MAX_INBOUND_FRAME_BYTES, perMessageDeflate: { threshold: 1_024 },
  });
  private readonly connections = new Map<WebSocket, () => void>();
  private readonly pendingRequests = new Set<Promise<void>>();
  private readonly traffic = new Map<string, { count: number; bytes: number }>();
  private readonly subjectTraffic = new Map<string, WebSocketSubjectWindow>();
  /** App-state writes by cause; their replies and the echo on the writing tab fold into the same line. */
  private readonly exchangeTraffic = new Map<string, WebSocketExchangeWindow>();
  private trafficTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly routine = new WebSocketRoutineTraffic();
  private routineTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private suspended = false;

  constructor(private readonly options: {
    logger: WorkbenchProcessLogger;
    network: Pick<WorkbenchNetworkController, "subscribe" | "getFacts">;
    routes: WorkbenchNetworkRoutes;
    presentation?: Pick<WorkbenchPresentationController, "subscribe" | "revision" | "read" | "mutate">;
    presentationImport?: Pick<WorkbenchPresentationImportController, "subscribe" | "snapshot">;
    mcpSignIn?: Pick<WorkbenchMcpSignInRoutes, "subscribe">;
    state?: Pick<WorkbenchBrowserStateRegistry,
      "readWorkspaceBrowser" | "mutateBrowser" | "subscribeBrowser">;
    userAvailability?: Pick<WorkbenchUserAvailability, "read" | "subscribe" | "setAway">;
    settings?: Pick<WorkbenchAppSettingsController, "read" | "update"> | null;
    port?: Pick<WorkbenchAppPortRoutes, "read">;
    runtime?: {
      read(): object;
      subscribe(listener: () => void): () => void;
      operations?: Pick<WorkbenchAppReloadOrchestrator, "read" | "subscribe" | "admitReloadAll" | "admitReloadScopes" | "admitPull">;
    };
    sources?: WorkbenchDaemonSources;
    workspace?: WorkbenchWorkspaceController;
    workspaceThreads?: WorkbenchWorkspaceThreads;
    threadPlacements?: WorkbenchThreadPlacementController;
    workspaceDrafts?: WorkbenchWorkspaceDrafts;
    attachmentTransfers?: Pick<import("../workspace/WorkbenchAttachmentTransfers").default, "deliverDraftAttachment">;
    gitPeers?: Pick<WorkbenchGitPeerSync, "observe" | "transfer" | "clone">;
    agentRelay?: Pick<import("../workspace/WorkbenchAgentRelay").default, "approve" | "revoke" | "reach">;
    /** Records every browser frame for `wb socket spy`. */
    traffic?: Pick<WebSocketTrafficBuffer, "record">;
  }) {}
  private nextConnection = 0;

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(request.url ?? "/", "http://workbench.local");
    if (this.closed || this.suspended || url.pathname !== WORKBENCH_APP_NETWORK_SOCKET_PATH || !this.options.routes.admitSocket(request)) {
      this.options.logger.log("app", { source: "WS", subject: "network upgrade", status: "rejected", detail: "route, origin or network grant unavailable" });
      socket.destroy();
      return;
    }
    this.server.handleUpgrade(request, socket, head, connection => this.accept(connection, request, url));
  }

  private accept(connection: WebSocket, request: IncomingMessage, url: URL) {
    if (this.closed || this.suspended) { connection.close(1012, "App routes reloading"); return; }
    let released = false;
    let stateOwner: string | null | undefined;
    const connectionName = `browser-${++this.nextConnection}`;
    /** App-state writes this tab sent, by request id, so their replies log with them; the latest also owns its echo. */
    const exchanges = new Map<number, string>();
    const inflight = new WorkbenchRpcInflight();
    let lastExchange: string | null = null;
    /** `method` names the request an RPC response answers. */
    const send = (
      frame: Frame | { id: number | null; result?: Json | object; error?: { code: number; message: string; data?: Json } },
      method = "invalid",
      /** The thread a frame is about when its own payload does not name one (single-thread observations). */
      aboutThread: string | null = null,
    ) => {
      const kind = "kind" in frame ? frame.kind : "rpc";
      if (connection.readyState !== WebSocket.OPEN) return;
      if (!this.options.routes.admitSocket(request)) {
        this.options.logger.log("app", { source: "WS", subject: `network ${connectionName}`, status: "closed", detail: "network grant revoked" });
        connection.close(1008, "Network grant revoked");
        return;
      }
      let payload: string;
      try { payload = JSON.stringify(frame); }
      catch (error) {
        const message = error instanceof Error ? boundedSocketError(error) : "Unknown serialization failure.";
        this.options.logger.log("app", { source: "WS", subject: `app ${kind} serialization`, status: "failed", error: message });
        connection.close(1011, "Invalid app response");
        return;
      }
      const payloadBytes = Buffer.byteLength(payload);
      if (payloadBytes > MAX_OUTBOUND_FRAME_BYTES
        || connection.bufferedAmount + payloadBytes > MAX_BUFFERED_BYTES) {
        this.options.logger.log("app", { source: "WS", subject: `app ${kind} delivery`, status: "oversized", detail: "exceeded its byte budget; connection closed" });
        connection.close(1013, "Delivery backlog");
        return;
      }
      connection.send(payload, error => {
        if (error) this.options.logger.log("app", { source: "WS", subject: `network ${kind}`, status: "send-error", error: boundedSocketError(error) });
      });
      const label = "kind" in frame ? describeFrame(frame) : `rpc ${method}`;
      this.options.traffic?.record({ direction: "out", connection: connectionName, label: `app:${label}`, payload, bytes: payloadBytes });
      if (kind === "workspaceDelta" && payloadBytes > WORKSPACE_PUSH_WARNING_BYTES) {
        this.options.logger.log("app", { source: "WS", subject: `push ${label}`, status: "oversized", detail: formatWebSocketBytes(payloadBytes) });
      }
      if (!("kind" in frame) && frame.id !== null && this.recordExchangeBytes(exchanges.get(frame.id), "replyBytes", payloadBytes)) {
        exchanges.delete(frame.id);
        return;
      }
      const subject = "kind" in frame ? frameSubject(frame, aboutThread) : null;
      if (subject?.heartbeat) return;
      if ("kind" in frame && frame.kind === "workspaceDelta" && frame.delta.kind === "appState" && subject?.cause
        && this.recordExchangeBytes(lastExchange, "echoBytes", payloadBytes)) return;
      if (subject?.subjects.length) this.recordSubjectTraffic("out", subject, connectionName, payloadBytes);
      else this.recordTraffic("out", label, payloadBytes);
    };
    const bindState = (browserStateId: string | null) => {
      if (stateOwner !== undefined && stateOwner !== browserStateId) throw new Error("App state request changed browser owner.");
      stateOwner = browserStateId;
    };
    const workspace = this.options.workspace && this.options.sources && this.options.workspaceThreads
      && this.options.threadPlacements && this.options.presentation && this.options.runtime && this.options.state
      && this.options.userAvailability
      ? new WorkbenchWorkspaceRequestController({
        workspace: this.options.workspace, sources: this.options.sources, threads: this.options.workspaceThreads,
        placements: this.options.threadPlacements,
        presentation: this.options.presentation, launches: this.options.workspaceDrafts,
        network: {
          read: () => ({ kind: "network", phase: this.options.network.getFacts().phase,
            failure: this.options.network.getFacts().failure, data: this.options.routes.snapshotFor(request, url) }),
          subscribe: listener => this.options.network.subscribe(listener),
        },
        runtime: {
          read: () => WorkbenchAppRuntimeResponseSchema.parse(this.options.runtime!.read()),
          subscribe: listener => this.options.runtime!.subscribe(listener),
        },
        reloadOperation: this.options.runtime.operations,
        userAvailability: this.options.userAvailability,
        gitPeers: this.options.gitPeers,
        ...(this.options.agentRelay ? { reach: () => this.options.agentRelay!.reach() } : {}),
        appState: {
          read: browserStateId => {
            bindState(browserStateId);
            return this.options.state!.readWorkspaceBrowser(browserStateId ?? undefined,
              this.options.workspace!.getBindings());
          },
          subscribe: (browserStateId, listener) => {
            bindState(browserStateId);
            return this.options.state!.subscribeBrowser(browserStateId ?? undefined, listener);
          },
        },
        publishDelta: (delta, thread) => send({ kind: "workspaceDelta", delta }, "invalid", thread),
        publishVoice: event => send({ kind: "voice", event }),
        publishThreadEvent: (notification, harness, daemonId) => send({ kind: "threadEvent", notification, harness, daemonId }),
        publishTranscript: event => send(event),
        log: entry => this.options.logger.log("app", entry),
      }) : null;
    const sendImport = (status: ReturnType<WorkbenchPresentationImportController["snapshot"]>) =>
      send({ kind: "presentation-import", status });
    const unsubscribeImport = this.options.presentationImport?.subscribe(sendImport);
    const unsubscribeMcpSignIn = this.options.mcpSignIn?.subscribe(event => send({ kind: "mcp-sign-in", ...event }));
    const unsubscribeAdmission = this.options.network.subscribe(() => {
      if (!this.options.routes.admitSocket(request)) {
        this.options.logger.log("app", { source: "WS", subject: `network ${connectionName}`, status: "closed", detail: "network grant revoked" });
        connection.close(1008, "Network grant revoked");
      }
    });
    const release = () => {
      if (released) return;
      released = true;
      unsubscribeImport?.();
      unsubscribeMcpSignIn?.();
      unsubscribeAdmission();
      workspace?.dispose();
      this.connections.delete(connection);
      this.options.logger.log("app", { source: "WS", subject: `network ${connectionName}`, status: "disconnected", detail: `${this.connections.size} active` });
    };
    this.connections.set(connection, release);
    this.options.logger.log("app", { source: "WS", subject: `network ${connectionName}`, status: "connected", detail: `${this.connections.size} active` });
    connection.once("close", release);
    connection.on("error", error => this.options.logger.log("app", {
      source: "WS", subject: `network ${connectionName}`, status: "error", error: boundedSocketError(error),
    }));
    connection.on("message", bytes => {
      if (this.suspended || released) return;
      let value: unknown;
      const raw = bytes.toString();
      const receivedBytes = Buffer.byteLength(raw);
      try { value = JSON.parse(raw); }
      catch {
        this.recordTraffic("in", "rpc invalid", receivedBytes);
        send({ id: null, error: { code: -32700, message: "Invalid app request." } });
        return;
      }
      const cancel = WorkbenchRpcCancelSchema.safeParse(value);
      if (cancel.success) {
        this.recordTraffic("in", `rpc cancel #${cancel.data.params.id}`, receivedBytes);
        inflight.cancel(cancel.data);
        return;
      }
      const parsed = WorkbenchAppRpcRequestSchema.safeParse(value);
      if (parsed.success && parsed.data.method === "app/state/mutate") {
        lastExchange = this.recordExchange(appStateMutationCause(parsed.data.params.mutation), receivedBytes);
        exchanges.set(parsed.data.id, lastExchange);
      } else this.recordTraffic("in", parsed.success ? `rpc ${parsed.data.method}` : "rpc invalid", receivedBytes);
      this.options.traffic?.record({ direction: "in", connection: connectionName,
        label: `app:${parsed.success ? `rpc ${parsed.data.method} #${parsed.data.id}` : "rpc invalid"}`, payload: raw, bytes: receivedBytes });
      if (!parsed.success) {
        const id = value && typeof value === "object" && "id" in value
          && typeof value.id === "number" && Number.isSafeInteger(value.id) && value.id > 0
          ? value.id : null;
        send({ id, error: { code: -32600, message: "Invalid app request." } });
        return;
      }
      const input = parsed.data;
      if (receivedBytes > MAX_INBOUND_FRAME_BYTES) {
        send({ id: input.id, error: { code: -32000, message: "App request exceeds its size limit." } }, input.method);
        return;
      }
      let cancelled = false;
      const subject = describeAppRpc(input);
      const timing = startPendingLog({ source: "WS", subject, log: entry => this.options.logger.log("app", entry) });
      const operation = inflight.run(input.id, async signal => {
        signal.addEventListener("abort", () => { cancelled = true; }, { once: true });
        if (!this.options.routes.admitSocket(request)) throw new Error("App network grant was revoked.");
        if (input.method === "app/reload/all" || input.method === "app/reload/scopes" || input.method === "app/update/pull") {
          const operations = this.options.runtime?.operations;
          if (!operations) throw new Error("App reload controls are unavailable.");
          const admission = input.method === "app/reload/all" ? operations.admitReloadAll(input.params.daemonId)
            : input.method === "app/reload/scopes" ? operations.admitReloadScopes(input.params.daemonId, input.params.scopes)
              : operations.admitPull(input.params.daemonId, input.params.reload);
          // Do not retain this in pendingRequests: HTTP quiescence is part of the
          // reload being admitted, so awaiting its execution here would deadlock.
          setImmediate(() => {
            void admission.start().catch(error => this.options.logger.log("app", { source: "RELOAD", subject: "admission", status: "failed", error }));
          });
          return { admitted: true };
        }
        if (input.method === "workspace/thread/action") {
          if (!workspace) throw new Error("Workspace actions are unavailable.");
          return workspace.threadAction(input.params);
        }
        if (input.method === "workspace/layout") {
          if (!workspace) throw new Error("Workspace layouts are unavailable.");
          return workspace.layout(input.params);
        }
        if (input.method === "workspace/thread/mutate") {
          if (!workspace) throw new Error("Workspace thread mutations are unavailable.");
          return workspace.mutateThread(input.params);
        }
        if (input.method === "workspace/transcript") {
          if (!workspace) throw new Error("Workspace transcripts are unavailable.");
          return workspace.transcript(input.params);
        }
        if (input.method === "workspace/command") {
          if (!workspace) throw new Error("Workspace commands are unavailable.");
          return workspace.command(input.params, signal);
        }
        if (input.method === "workspace/observe") {
          if (!workspace) throw new Error("Workspace queries are unavailable.");
          return workspace.observe(input.params);
        }
        if (input.method === "workspace/release") {
          if (!workspace) throw new Error("Workspace queries are unavailable.");
          return workspace.release(input.params);
        }
        if (input.method === "workspace/retarget") {
          if (!workspace) throw new Error("Workspace queries are unavailable.");
          return workspace.retarget(input.params);
        }
        if (input.method === "workspace/draft/launch") {
          if (!this.options.workspaceDrafts) throw new Error("Draft launch service is unavailable.");
          return await this.options.workspaceDrafts.launch(input.params.draftId, input.params.expectedRevision, {
            ...input.params.context, additionalWritableRoots: input.params.additionalWritableRoots,
          });
        }
        if (input.method === "workspace/attachment/deliver") {
          if (!this.options.attachmentTransfers) throw new Error("File delivery is unavailable.");
          return await this.options.attachmentTransfers.deliverDraftAttachment(input.params, signal);
        }
        if (input.method === "workspace/git/peer") {
          if (!this.options.gitPeers) throw new Error("Peer sync is unavailable.");
          return await this.options.gitPeers.transfer(input.params);
        }
        if (input.method === "workspace/git/clone") {
          if (!this.options.gitPeers) throw new Error("Peer sync is unavailable.");
          return await this.options.gitPeers.clone(input.params);
        }
        if (input.method === "workspace/network/approve") {
          if (!this.options.agentRelay) throw new Error("Agent networking is unavailable.");
          return await this.options.agentRelay.approve(input.params.threadId, input.params.requestKey);
        }
        if (input.method === "workspace/network/revoke") {
          if (!this.options.agentRelay) throw new Error("Agent networking is unavailable.");
          return await this.options.agentRelay.revoke(input.params);
        }
        if (input.method === "app/network/action") {
          if (!workbenchNetworkActionKeepsAppConnection(input.params.action)) {
            throw new Error("This network action requires HTTP connection handoff.");
          }
          return await this.options.routes.actionFor(request, input.params.action);
        }
        if (input.method === "app/presentation/mutate") {
          if (!this.options.presentation) throw new Error("App presentation is unavailable.");
          return this.options.presentation.mutate(input.params.mutation);
        }
        if (input.method === "app/settings/read") {
          if (!this.options.settings) throw new Error("App settings are unavailable.");
          return this.options.settings.read();
        }
        if (input.method === "app/settings/update") {
          if (!this.options.settings) throw new Error("App settings are unavailable.");
          if (!this.options.routes.canManageApp(request)) throw new Error("This device cannot change app settings.");
          return await this.options.settings.update(input.params);
        }
        if (input.method === "app/availability/set") {
          if (!this.options.userAvailability) throw new Error("User availability is unavailable.");
          return await this.options.userAvailability.setAway(input.params.away);
        }
        if (input.method === "app/port/read") {
          if (!this.options.port) throw new Error("App port is unavailable.");
          return this.options.port.read(request);
        }
        if (!this.options.state) throw new Error("App state is unavailable.");
        const browserStateId = input.params.browserStateId;
        bindState(browserStateId);
        return await this.options.state.mutateBrowser(browserStateId ?? undefined,
          input.params.mutation, true);
      }).then(result => {
        timing.finish("ok");
        send({ id: input.id, result }, input.method);
      }, error => {
        timing.finish("failed");
        const message = error instanceof Error ? boundedSocketError(error) : "Unknown app request failure.";
        // The browser asked for this; it is not a failure worth logging.
        if (!cancelled) this.options.logger.log("app", { source: "WS", subject, status: "failed", error: message });
        send({ id: input.id, error: { ...readAppRpcFailure(error), message } }, input.method);
      });
      this.pendingRequests.add(operation);
      void operation.then(() => { this.pendingRequests.delete(operation); });
    });
    if (this.options.presentationImport) sendImport(this.options.presentationImport.snapshot());
  }

  private recordTraffic(direction: "in" | "out", kind: string, bytes: number) {
    const key = `${direction}:${kind}`;
    const window = this.traffic.get(key) ?? { count: 0, bytes: 0 };
    window.count++;
    window.bytes += bytes;
    this.traffic.set(key, window);
    this.scheduleTraffic();
  }

  /** Returns the exchange key, so the request's reply and echo can join its line. */
  private recordExchange({ cause, subject }: { cause: string; subject: string | null }, bytes: number) {
    const key = `${cause}:${subject ?? ""}`;
    const window = this.exchangeTraffic.get(key)
      ?? { cause, subjects: new Set<string>(), count: 0, inBytes: 0, replyBytes: 0, echoBytes: 0 };
    if (subject) window.subjects.add(subject);
    window.count++;
    window.inBytes += bytes;
    this.exchangeTraffic.set(key, window);
    this.scheduleTraffic();
    return key;
  }

  /** False once the exchange's window has flushed: late replies and echoes then log on their own. */
  private recordExchangeBytes(key: string | null | undefined, field: "replyBytes" | "echoBytes", bytes: number) {
    const window = key === null || key === undefined ? undefined : this.exchangeTraffic.get(key);
    if (!window) return false;
    window[field] += bytes;
    return true;
  }

  /** Related subject frames roll into one line per window, whichever views and tabs they went to. */
  private recordSubjectTraffic(direction: "in" | "out", subject: FrameSubject, connection: string, bytes: number) {
    const key = webSocketSubjectKey(direction, subject.subjects, subject.group, subject.cause);
    const window = this.subjectTraffic.get(key) ?? {
      direction, subjects: new Set<string>(), kinds: new Set<string>(), fields: new Set<string>(),
      connections: new Set<string>(), count: 0, bytes: 0, ...subject.cause ? { cause: subject.cause } : {},
    };
    for (const named of subject.subjects) window.subjects.add(named);
    window.kinds.add(subject.kind);
    for (const field of subject.fields) window.fields.add(field);
    window.connections.add(connection);
    window.count++;
    window.bytes += bytes;
    this.subjectTraffic.set(key, window);
    this.scheduleTraffic();
  }

  private scheduleTraffic() {
    if (this.trafficTimer !== null) return;
    this.trafficTimer = setTimeout(() => {
      this.trafficTimer = null;
      this.flushTraffic();
    }, 2_000);
  }

  private flushTraffic() {
    for (const [key, { count, bytes }] of this.traffic) {
      const separator = key.indexOf(":");
      const direction = key.slice(0, separator) === "in" ? "in" : "out";
      const label = `app:${key.slice(separator + 1)}`;
      this.logWindow(direction, label, count, bytes, () => formatWebSocketEventSummary(direction, label, count, bytes));
    }
    this.traffic.clear();
    for (const window of this.exchangeTraffic.values()) {
      const subjects = [...window.subjects].slice(0, 3).join(", ");
      this.logWindow("in", subjects ? `${window.cause} ${subjects}` : window.cause, window.count,
        window.inBytes + window.replyBytes + window.echoBytes, () => formatWebSocketExchangeSummary(window));
    }
    this.exchangeTraffic.clear();
    for (const window of this.subjectTraffic.values()) {
      const [kind] = window.kinds;
      this.logWindow(window.direction, `${[...window.subjects].slice(0, 3).join(", ")}: ${window.cause ?? kind ?? "traffic"}`,
        window.count, window.bytes, () => formatWebSocketSubjectSummary(window));
    }
    this.subjectTraffic.clear();
    this.scheduleRoutine();
  }

  /** Windows under the routine size join one line a minute; heavier ones still name themselves. */
  private logWindow(direction: "in" | "out", label: string, count: number, bytes: number, line: () => string) {
    if (bytes < ROUTINE_WEBSOCKET_WINDOW_BYTES) this.routine.add(direction, label, count, bytes, Date.now());
    else this.options.logger.line("app", line());
  }

  private scheduleRoutine() {
    const deadline = this.routine.deadline;
    if (deadline === null || this.routineTimer !== null) return;
    this.routineTimer = setTimeout(() => {
      this.routineTimer = null;
      this.flushRoutine();
    }, Math.max(0, deadline - Date.now()));
    this.routineTimer.unref();
  }

  private flushRoutine() {
    const line = this.routine.take(Date.now());
    if (line) this.options.logger.line("app", line);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.suspended = true;
    if (this.trafficTimer !== null) clearTimeout(this.trafficTimer);
    this.trafficTimer = null;
    this.flushTraffic();
    if (this.routineTimer !== null) clearTimeout(this.routineTimer);
    this.routineTimer = null;
    this.flushRoutine();
    this.options.logger.log("app", { source: "WS", subject: "network routes", status: "retired", detail: `reloading; ${this.connections.size} connections closed` });
    this.retireConnections();
    this.server.close();
  }

  async quiesce() {
    if (this.closed) return;
    this.suspended = true;
    this.retireConnections();
    await Promise.all(this.pendingRequests);
  }

  resume() {
    if (!this.closed) this.suspended = false;
  }

  private retireConnections() {
    for (const [connection, release] of this.connections) {
      release();
      connection.terminate();
    }
  }
}
