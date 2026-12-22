/*
 * Exports:
 * - WorkbenchDaemonSourceDescriptor: verified endpoint, publication and access facts for one durable daemon.
 * - WorkbenchDaemonObservationFact: received data with connection-aware freshness.
 * - WorkbenchDaemonTranscriptEvent: source-owned transcript baseline, stream and freshness delivery.
 * - default WorkbenchDaemonSource: own one daemon connection, shared read interests kept warm briefly after release
 *   and retargeted by summary-id patch, thread views dropped for daemons that reject them, operation retention, relay standby and presence, socket spy, CPU profile and reload ownership answers and the daemon's
 *   agent relay requests.
 */
import { randomUUID } from "node:crypto";
import { z } from "workbench-shared/schema";
import type { DaemonId } from "workbench-shared/workbench/identity";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import WorkbenchSocketClient from "workbench-shared/workbench/WorkbenchSocketClient";
import { WorkbenchRpcRequestInterruptedError } from "workbench-shared/workbench/WorkbenchRpcSocketClient";
import WorkbenchDaemonClient, { WorkbenchDaemonRequestError } from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import reportClientSchemaError from "workbench-shared/workbench/report-client-schema-error";
import {
  WEBSOCKET_SPY_QUERY_METHOD, WEBSOCKET_SPY_RESULT_METHOD, WebSocketSpyQueryNotificationSchema,
  type WebSocketTrafficQuery, type WebSocketTrafficResult,
} from "workbench-shared/process/WebSocketTrafficBuffer";
import {
  CPU_PROFILE_QUERY_METHOD, CPU_PROFILE_RESULT_METHOD, CpuProfileQueryNotificationSchema, type CapturedCpuProfile,
} from "workbench-shared/process/cpu-profile-exchange";
import {
  RELOAD_OWNERSHIP_QUERY_METHOD, RELOAD_OWNERSHIP_RESULT_METHOD, ReloadOwnershipQueryNotificationSchema,
  type ReloadOwnershipAnswer, type ReloadOwnershipQuery,
} from "workbench-shared/process/reload-ownership-exchange";
import {
  DaemonWorkspaceQuerySchema, diffThreadSummaryIds, type ThreadSummariesPatch, type WorkspaceObservationDelta,
  WORKSPACE_DELTA_METHOD, WORKSPACE_OBSERVE_METHOD, WORKSPACE_RELEASE_METHOD, WORKSPACE_RETARGET_METHOD, WORKSPACE_UPDATED_METHOD,
  type DaemonWorkspaceQuery, type DaemonWorkspaceObservation,
  type WorkspaceDaemonFact, type WorkspaceSourcePhase, type WorkspaceTranscriptState,
} from "workbench-shared/workbench/workspace/workspace-observation";
import {
  applyDaemonWorkspaceObservationDelta, conformDaemonWorkspaceObservation, conformWorkspaceObservationDelta, describeObservationRepairs,
  type HeldDaemonWorkspaceObservation,
} from "workbench-shared/workbench/workspace/workspace-observation-conformance";
import { observationWire } from "workbench-shared/workbench/workspace/observation-patch";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import {
  RELAY_PRESENCE_METHOD, RELAY_REQUEST_METHOD, RELAY_RESULT_METHOD, RelayRequestNotificationSchema,
  type RelayOutcome, type RelayPresence, type RelayRequest,
} from "workbench-shared/workbench/network/network-relay-contracts";
import {
  conformWorkbenchTranscriptUpdated, conformWorkbenchTranscriptStreamed, workbenchTranscriptOperations,
  type WorkbenchTranscriptPrefetchRequest, type WorkbenchTranscriptPrefetchResult,
  type WorkbenchTranscriptSubscribeParams, type WorkbenchTranscriptUpdatedParams, type WorkbenchTranscriptStreamedParams,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import type WorkbenchTranscriptReservoir from "./WorkbenchTranscriptReservoir";
import { splitWorkbenchTranscriptSnapshot } from "workbench-shared/workbench/transcript/workbench-transcript-envelope";
import type { WorkbenchTranscriptSnapshot } from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";

export type WorkbenchDaemonTranscriptEvent =
  | { kind: "transcriptSnapshot"; data: WorkbenchTranscriptUpdatedParams }
  | { kind: "transcriptStream"; data: WorkbenchTranscriptStreamedParams }
  | { kind: "transcriptState"; data: WorkspaceTranscriptState };

interface TranscriptInterest {
  id: string;
  request: Omit<WorkbenchTranscriptSubscribeParams, "subscriptionId">;
  cancellation: AbortController;
  work: Promise<void> | null;
  baseline: number;
  failure: string | null;
  listeners: Map<object, {
    publish(event: WorkbenchDaemonTranscriptEvent): void;
    generation: number | null;
    state: WorkspaceTranscriptState | null;
  }>;
}

export interface WorkbenchDaemonSourceDescriptor {
  daemonId: DaemonId;
  hostname: string;
  state: "sleeping" | "starting" | "ready" | "failed";
  endpoint: string | null;
  /** False once authoritative discovery drops the daemon; its facts withdraw when the socket closes. */
  published: boolean;
  access: boolean;
  failure: string | null;
}

export interface WorkbenchDaemonObservationFact {
  phase: WorkspaceSourcePhase;
  failure: string | null;
  value: DaemonWorkspaceObservation | null;
}

interface Interest {
  cancellation: AbortController;
  subscriptionId: string;
  query: DaemonWorkspaceQuery;
  listeners: Map<object, () => void>;
  /** Exactly what the daemon holds and its conformed reading; deltas apply only onto this revision. */
  held: HeldDaemonWorkspaceObservation | null;
  /** The held view with lean rows and pending data retained, as observers read it. */
  value: DaemonWorkspaceObservation | null;
  /** Deltas that arrived before the first value they build on. */
  early: WorkspaceObservationDelta[];
  failure: string | null;
  /** Cancels the grace that keeps an observer-less interest warm; null while observed. */
  cancelLinger: (() => void) | null;
}

/** How long a released observation stays subscribed, so a reloading page re-attaches without a daemon round trip. */
const WARM_OBSERVATION_GRACE_MS = 30_000;

function lingerFor(expire: () => void) {
  const timer = setTimeout(expire, WARM_OBSERVATION_GRACE_MS);
  timer.unref();
  return () => clearTimeout(timer);
}

const rpcError = z.object({ code: z.number().int(), message: z.string(), data: z.json().optional() });
const MAX_EARLY_DELTAS = 32;

const observationAddress = z.object({ subscriptionId: z.uuid(), generation: z.number().int().nonnegative() });
function bounded(error: unknown) {
  return (error instanceof Error ? error.message : "Daemon request failed.")
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, 512);
}

export default class WorkbenchDaemonSource {
  readonly socket: WorkbenchSocketClient;
  readonly daemon: WorkbenchDaemonClient;
  private readonly interests = new Map<string, Interest>();
  private readonly transcripts = new Map<string, TranscriptInterest>();
  private readonly leases = new Set<object>();
  /** Relay standby holders; they keep an awake daemon connected without counting as demand that wakes it. */
  private readonly standbys = new Set<object>();
  private presentedStandby: boolean | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly endpointListeners = new Set<() => void>();
  private readonly unsubscribe: Array<() => void>;
  private releaseTranscriptReservoir: (() => void) | null = null;
  /** The socket generation whose daemon rejected a summary-id patch; it gets whole queries instead. */
  private patchlessGeneration: number | null = null;
  /** The socket generation whose daemon rejected a thread view; its thread queries list every subagent instead. */
  private viewlessGeneration: number | null = null;
  private disposed = false;

  constructor(
    private descriptor: WorkbenchDaemonSourceDescriptor,
    private readonly options: {
      log: ProcessLogPort;
      createSocket?: (url: string) => WebSocket;
      /** Answers `wb socket spy` for this daemon; null withholds browser traffic (e.g. from peer daemons). */
      answerSpy?: (query: WebSocketTrafficQuery) => WebSocketTrafficResult | null;
      /** Answers `wb debug cpu --process app` for this daemon by sampling this process; null leaves the query to the app it concerns. */
      answerCpuProfile?: (seconds: number) => Promise<CapturedCpuProfile> | null;
      /** Answers `wb dirt` for this app's own scopes; null leaves the query to the app it concerns. */
      answerReloadOwnership?: (query: ReloadOwnershipQuery) => Promise<ReloadOwnershipAnswer> | null;
      /** Answers this daemon's agents' relay requests and describes the app's reach to it. */
      relay?: {
        answer(source: WorkbenchDaemonSource, request: RelayRequest, accept: () => void): Promise<RelayOutcome>;
        presence(source: WorkbenchDaemonSource, standby: boolean): RelayPresence;
      };
      transcriptReservoir?: WorkbenchTranscriptReservoir;
      /** Schedules a released observation's upstream release and returns its cancel; defaults to a 30s unref'd timer. */
      linger?: (expire: () => void) => () => void;
    },
  ) {
    this.socket = new WorkbenchSocketClient({
      resolveUrl: signal => this.resolveEndpoint(signal),
      createSocket: options.createSocket,
    });
    this.socket.setSuspended(true);
    this.daemon = new WorkbenchDaemonClient({
      request: (method, params) => this.request(method, params),
      onNotification: listener => this.socket.onWorkbenchNotification(listener),
      onReconnect: listener => this.socket.onReconnect(listener),
      onDisconnect: listener => this.socket.onConnectionClose(listener),
    });
    this.unsubscribe = [
      this.socket.subscribeConnection(() => {
        this.publish();
        for (const interest of this.interests.values()) this.publishInterest(interest);
      }),
      this.socket.onConnectionOpen(() => {
        this.registerTranscriptReservoir();
        for (const interest of this.interests.values()) this.openInterest(interest);
        for (const interest of this.transcripts.values()) {
          interest.failure = null;
          this.openTranscript(interest);
        }
      }),
      this.socket.onConnectionClose(() => {
        this.releaseTranscriptReservoir?.();
        this.releaseTranscriptReservoir = null;
      }),
      this.socket.onWorkbenchNotification(notification => {
        if (notification.method === WORKSPACE_DELTA_METHOD) this.receiveDelta(notification.params);
      }),
      this.socket.onWorkbenchNotification(notification => {
        if (notification.method !== WEBSOCKET_SPY_QUERY_METHOD) return;
        const query = WebSocketSpyQueryNotificationSchema.safeParse(notification);
        if (!query.success) {
          reportClientSchemaError("Rejected daemon socket spy query", query.error);
          return;
        }
        const result = this.options.answerSpy?.(query.data.params.query);
        if (result) this.socket.send({ method: WEBSOCKET_SPY_RESULT_METHOD, params: { requestId: query.data.params.requestId, result } });
      }),
      this.socket.onWorkbenchNotification(notification => {
        if (notification.method !== CPU_PROFILE_QUERY_METHOD) return;
        const query = CpuProfileQueryNotificationSchema.safeParse(notification);
        if (!query.success) {
          reportClientSchemaError("Rejected daemon CPU profile query", query.error);
          return;
        }
        const { requestId, seconds } = query.data.params;
        const capture = this.options.answerCpuProfile?.(seconds);
        if (!capture) return;
        void capture
          .catch((error: unknown) => ({ failure: (error instanceof Error ? error.message : String(error)).slice(0, 300) }))
          .then(result => this.socket.send({ method: CPU_PROFILE_RESULT_METHOD, params: { requestId, result } }));
      }),
      this.socket.onWorkbenchNotification(notification => {
        if (notification.method !== RELOAD_OWNERSHIP_QUERY_METHOD) return;
        const query = ReloadOwnershipQueryNotificationSchema.safeParse(notification);
        if (!query.success) {
          reportClientSchemaError("Rejected daemon reload ownership query", query.error);
          return;
        }
        const { requestId } = query.data.params;
        const answer = this.options.answerReloadOwnership?.(query.data.params.query);
        if (!answer) return;
        void answer
          .catch((error: unknown) => ({ failure: (error instanceof Error ? error.message : String(error)).slice(0, 300) }))
          .then(result => this.socket.send({ method: RELOAD_OWNERSHIP_RESULT_METHOD, params: { requestId, result } }));
      }),
      this.socket.onWorkbenchNotification(notification => {
        if (notification.method === RELAY_REQUEST_METHOD) this.answerRelay(notification);
      }),
      this.socket.onConnectionOpen(() => this.sendPresence()),
      this.socket.onWorkbenchNotification(notification => {
        if (notification.method === "workbench/transcript/updated" || notification.method === "workbench/transcript/streamed") {
          this.receiveTranscript(notification);
          return;
        }
        if (notification.method !== WORKSPACE_UPDATED_METHOD) return;
        const parsed = conformDaemonWorkspaceObservation(notification.params);
        if (parsed.repairedPaths.length) {
          this.options.log({
            source: "WS", subject: `daemon ${parsed.success ? parsed.data.kind : "observation"}`, status: "repaired",
            detail: describeObservationRepairs(parsed.repairedPaths),
          });
        }
        if (!parsed.success) {
          this.options.log({ source: "WS", subject: "daemon observation", status: "invalid", detail: "did not match its contract" });
          const address = conformToZodSchema(observationAddress, notification.params);
          const interest = address.success ? this.interests.get(address.data.subscriptionId) : null;
          if (interest && address.success && address.data.generation === this.socket.getSnapshot().generation) {
            interest.failure = "The daemon published invalid observation data.";
            this.publishInterest(interest);
          }
          return;
        }
        this.accept({ wire: observationWire(notification.params), view: parsed.data });
      }),
    ];
  }

  get id() { return this.descriptor.daemonId; }
  get available() { return this.descriptor.access && this.socket.isOpen && !this.disposed; }
  private get withdrawn() { return !this.descriptor.published && !this.socket.isOpen; }
  get hasDemand() { return this.interests.size > 0 || this.transcripts.size > 0 || this.leases.size > 0 || this.standbys.size > 0; }
  private get hasActiveDemand() {
    return this.leases.size > 0 || this.transcripts.size > 0 || [...this.interests.values()].some(interest =>
      interest.listeners.size > 0 && interest.query.kind !== "catalogue" && interest.query.kind !== "summaries"
      && interest.query.kind !== "runtime" && interest.query.kind !== "update" && interest.query.kind !== "branchPosition");
  }
  get httpOrigin() {
    if (!this.available || !this.socket.url) return null;
    const url = new URL(this.socket.url);
    url.protocol = url.protocol === "wss:" ? "https:" : "http:";
    return url.origin;
  }

  getSnapshot = (): WorkspaceDaemonFact => {
    const connection = this.socket.getSnapshot();
    const unpublished = !this.available && this.hasDemand && this.descriptor.access
      && this.descriptor.state === "ready" && this.descriptor.endpoint === null;
    return {
      daemonId: this.id,
      hostname: this.descriptor.hostname,
      generation: connection.generation,
      connection: !this.descriptor.access ? "revoked"
        : this.available ? "current"
        : this.descriptor.state === "sleeping" ? "sleeping"
        : this.descriptor.state === "failed" ? "failed"
        : !this.hasDemand ? "idle"
        : connection.phase === "reconnecting" ? "reconnecting" : "connecting",
      failure: this.descriptor.failure
        ?? (unpublished ? "This daemon has not published a reachable endpoint yet." : connection.failure),
    };
  };

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  update(descriptor: WorkbenchDaemonSourceDescriptor) {
    if (descriptor.daemonId !== this.id) throw new Error("A daemon source cannot change identity.");
    if (this.disposed || areDeeplyEqual(this.descriptor, descriptor)) return;
    const changedEndpoint = descriptor.endpoint !== null && this.socket.url !== null
      && new URL(descriptor.endpoint).href !== new URL(this.socket.url).href;
    this.descriptor = descriptor;
    if (!descriptor.access) {
      for (const interest of this.interests.values()) {
        interest.held = null;
        interest.value = null;
        interest.failure = "This app no longer has access to the daemon.";
      }
    }
    if (changedEndpoint) this.socket.setSuspended(true);
    for (const listener of [...this.endpointListeners]) listener();
    this.updateDemand();
    this.publish();
    for (const interest of this.interests.values()) this.publishInterest(interest);
  }

  observe(input: DaemonWorkspaceQuery, listener: () => void) {
    if (this.disposed) throw new Error("Daemon source is closed.");
    const parsed = DaemonWorkspaceQuerySchema.parse(input);
    const query: DaemonWorkspaceQuery = parsed.kind === "projectThreads"
      ? { ...parsed, projectIds: [...new Set(parsed.projectIds)].sort() } : parsed;
    let interest = this.findInterest(query);
    const created = !interest;
    if (!interest) {
      interest = { subscriptionId: randomUUID(), query, listeners: new Map(), held: null, value: null, early: [], failure: null,
        cancellation: new AbortController(), cancelLinger: null };
      this.interests.set(interest.subscriptionId, interest);
    }
    const owner = {};
    this.attach(interest, owner, listener);
    let retained = interest;
    this.updateDemand();
    if (created && this.available) this.openInterest(retained);
    return {
      getSnapshot: () => this.readInterest(retained),
      /**
       * Swaps a sole owner's batch arguments in place; the daemon answers with a delta against the current value.
       * An interest already holding the new arguments is adopted instead, and the old one lingers.
       * A daemon without retargeting gets a fresh subscription for the new arguments instead.
       */
      retarget: (next: DaemonWorkspaceQuery) => {
        const target = DaemonWorkspaceQuerySchema.parse(next);
        // Observers sharing a batch keep it when they ask for what it already holds.
        if (areDeeplyEqual(target, retained.query)) return;
        if (retained.listeners.size !== 1 || !retained.listeners.has(owner)) throw new Error("Only a sole observer can retarget a daemon observation.");
        const held = this.findInterest(target);
        if (held) {
          this.attach(held, owner, listener);
          this.detach(retained, owner);
          retained = held;
          return;
        }
        const moved = retained;
        const previous = moved.query;
        moved.query = target;
        if (!this.available) return;
        const generation = this.socket.getSnapshot().generation;
        const patch = previous.kind === "threadSummaries" && target.kind === "threadSummaries" && this.patchlessGeneration !== generation
          ? diffThreadSummaryIds(previous.threadIds, target.threadIds) : null;
        this.sendRetarget(moved, generation, patch);
      },
      release: () => this.detach(retained, owner),
    };
  }

  /**
   * A summary batch sends only its gained and lost ids. A rejected patch (an older daemon, or a batch that diverged)
   * is answered by the whole query, which resynchronises it, and this connection stops patching; a daemon that
   * rejects the whole query too gets a fresh subscription.
   */
  private sendRetarget(interest: Interest, generation: number, patch: ThreadSummariesPatch | null) {
    const params = patch ? { subscriptionId: interest.subscriptionId, generation, patch }
      : { subscriptionId: interest.subscriptionId, generation, query: this.wireQuery(interest.query, generation) };
    void this.request(WORKSPACE_RETARGET_METHOD, params, {}, { signal: interest.cancellation.signal }).catch(error => {
      if (error instanceof WorkbenchRpcRequestInterruptedError || this.interests.get(interest.subscriptionId) !== interest
        || generation !== this.socket.getSnapshot().generation) return;
      if (!(error instanceof WorkbenchDaemonRequestError)) {
        interest.failure = bounded(error);
        this.options.log({ source: "WS", subject: `daemon ${interest.query.kind} retarget`, status: "failed", error });
        this.publishInterest(interest);
        return;
      }
      if (patch) {
        this.patchlessGeneration = generation;
        this.sendRetarget(interest, generation, null);
        return;
      }
      this.resubscribe(interest);
    });
  }

  /** Observed or lingering, an interest for the same query is shared rather than subscribed twice. */
  private findInterest(query: DaemonWorkspaceQuery) {
    return [...this.interests.values()].find(current => areDeeplyEqual(current.query, query));
  }

  private attach(interest: Interest, owner: object, listener: () => void) {
    interest.cancelLinger?.();
    interest.cancelLinger = null;
    interest.listeners.set(owner, listener);
  }

  /** The last observer leaving starts a grace; only its expiry releases the daemon subscription. */
  private detach(interest: Interest, owner: object) {
    if (!interest.listeners.delete(owner) || interest.listeners.size) return;
    interest.cancelLinger = (this.options.linger ?? lingerFor)(() => this.closeInterest(interest));
    this.updateDemand();
  }

  private closeInterest(interest: Interest) {
    if (interest.listeners.size || this.interests.get(interest.subscriptionId) !== interest) return;
    interest.cancelLinger = null;
    this.interests.delete(interest.subscriptionId);
    interest.cancellation.abort();
    if (this.hasDemand && this.available) {
      void this.request(WORKSPACE_RELEASE_METHOD, {
        subscriptionId: interest.subscriptionId, generation: this.socket.getSnapshot().generation,
      }).catch(error => {
        if (!(error instanceof WorkbenchRpcRequestInterruptedError)) {
          this.options.log({ source: "WS", subject: "daemon observation release", status: "failed", error });
        }
      });
    }
    this.updateDemand();
  }

  retain() {
    if (this.disposed) throw new Error("Daemon source is closed.");
    const lease = {};
    this.leases.add(lease);
    this.updateDemand();
    return () => {
      if (!this.leases.delete(lease)) return;
      this.updateDemand();
    };
  }

  observeTranscript(input: Omit<WorkbenchTranscriptSubscribeParams, "subscriptionId">,
    publish: (event: WorkbenchDaemonTranscriptEvent) => void) {
    if (this.disposed) throw new Error("Daemon source is closed.");
    const request = { ...input, protocolVersion: input.protocolVersion === 2 ? 2 as const
      : input.protocolVersion === 5 ? 5 as const : 4 as const,
      toolPatchPreviews: input.toolPatchPreviews === true,
      moments: true,
      ...(input.turnIds ? { turnIds: [...new Set(input.turnIds)].sort() } : {}) };
    let interest = [...this.transcripts.values()].find(item => areDeeplyEqual(item.request, request));
    if (!interest) {
      interest = { id: randomUUID(), request, cancellation: new AbortController(),
        work: null, baseline: 0, failure: null, listeners: new Map() };
      this.transcripts.set(interest.id, interest);
    }
    const token = {};
    const listener = { publish, generation: null, state: null };
    interest.listeners.set(token, listener);
    const retained = interest;
    this.publishTranscriptState(retained);
    this.updateDemand();
    if (this.available) {
      retained.failure = null;
      this.openTranscript(retained);
    }
    return { release: () => {
      if (!retained.listeners.delete(token) || retained.listeners.size) return;
      this.transcripts.delete(retained.id);
      retained.cancellation.abort();
      if (this.available) void this.request(workbenchTranscriptOperations.unsubscribe.method, {
        subscriptionId: retained.id,
      }).catch(error => {
        if (!(error instanceof WorkbenchRpcRequestInterruptedError)) this.options.log({ source: "TRANSCRIPT", subject: "daemon release", status: "failed", error });
      });
      this.updateDemand();
    } };
  }

  async request<Result>(
    method: string, params: object = {}, fields: object = {}, options: { signal?: AbortSignal } = {},
  ): Promise<Result> {
    if (!this.available) throw new WorkbenchRpcRequestInterruptedError("The daemon is not connected; request was not sent.", false);
    // Observation plumbing never creates demand of its own; only observers and leases do.
    const release = method === WORKSPACE_OBSERVE_METHOD || method === WORKSPACE_RELEASE_METHOD || method === WORKSPACE_RETARGET_METHOD
      ? () => {} : this.retain();
    try {
      const response = await this.socket.sendRequest<Result>({ ...fields, method, params }, {
        requireOpen: true, signal: options.signal,
      });
      if ("error" in response) {
        const parsed = rpcError.safeParse(response.error);
        if (!parsed.success) {
          reportClientSchemaError("Rejected daemon RPC failure", parsed.error);
          throw new Error("The daemon returned an invalid failure.");
        }
        const data = parsed.data.data;
        throw new WorkbenchDaemonRequestError(bounded(new Error(parsed.data.message)), parsed.data.code,
          data && typeof data === "object" && !Array.isArray(data) ? data : null);
      }
      return response.result;
    } finally { release(); }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseTranscriptReservoir?.();
    this.releaseTranscriptReservoir = null;
    this.socket.dispose();
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    for (const interest of this.interests.values()) {
      interest.cancelLinger?.();
      interest.cancelLinger = null;
      interest.cancellation.abort();
      interest.listeners.clear();
    }
    this.interests.clear();
    for (const interest of this.transcripts.values()) {
      interest.cancellation.abort();
      interest.listeners.clear();
    }
    this.transcripts.clear();
    this.leases.clear();
    this.listeners.clear();
    this.endpointListeners.clear();
  }

  private registerTranscriptReservoir() {
    const reservoir = this.options.transcriptReservoir;
    if (!reservoir) return;
    this.releaseTranscriptReservoir?.();
    const generation = this.socket.getSnapshot().generation;
    this.releaseTranscriptReservoir = reservoir.registerSource({
      daemonId: this.id,
      generation,
      prefetch: (request, signal) => this.prefetchTranscript(request, signal),
    });
  }

  /** One bounded, body-deferred item read from the daemon: the reservoir's refills, and island reads that bypass it. */
  async prefetchTranscript(request: WorkbenchTranscriptPrefetchRequest, signal?: AbortSignal): Promise<WorkbenchTranscriptPrefetchResult> {
    const result = await this.request(workbenchTranscriptOperations.prefetch.method, request, {}, signal ? { signal } : {});
    const conformed = workbenchTranscriptOperations.prefetch.conformResult(result);
    if (!conformed.success) {
      reportClientSchemaError("Rejected daemon transcript prefetch", new z.ZodError(
        conformed.issues.map(issue => ({
          code: "custom",
          input: undefined,
          message: issue.code,
          path: [...issue.path],
        })),
      ));
      throw new Error("The daemon returned invalid transcript prefetch data.");
    }
    if (conformed.repairedPaths.length) {
      this.options.log({ source: "TRANSCRIPT", subject: "daemon prefetch", status: "repaired", detail: `${conformed.repairedPaths.length} schema repairs` });
    }
    return conformed.data;
  }

  private readInterest(interest: Interest): WorkbenchDaemonObservationFact {
    if (this.descriptor.access && this.withdrawn) return { phase: "unavailable", failure: null, value: null };
    const current = this.available && interest.value?.generation === this.socket.getSnapshot().generation;
    return {
      phase: !this.descriptor.access ? "unavailable"
        : interest.failure ? interest.value ? "stale" : "failed"
        : !current ? interest.value ? "stale" : "pending"
        : interest.value!.phase,
      failure: !this.descriptor.access ? "This app no longer has access to the daemon."
        : interest.failure ?? (this.descriptor.state === "failed" ? this.descriptor.failure
          : current ? interest.value?.failure ?? null : null),
      value: this.descriptor.access ? interest.value : null,
    };
  }

  private openTranscript(interest: TranscriptInterest) {
    if (interest.work || !this.available || this.transcripts.get(interest.id) !== interest) return;
    const generation = this.socket.getSnapshot().generation;
    const baseline = interest.baseline;
    const work = this.request(workbenchTranscriptOperations.subscribe.method, {
      ...interest.request, subscriptionId: interest.id,
    }, {}, { signal: interest.cancellation.signal }).then(result => {
      if (this.transcripts.get(interest.id) !== interest || generation !== this.socket.getSnapshot().generation) return;
      const decoded = workbenchTranscriptOperations.subscribe.conformResult(result);
      if (!decoded.success) throw new Error("The daemon returned an invalid transcript subscription acknowledgement.");
      if (interest.baseline === baseline) {
        throw new Error("The daemon acknowledged a transcript subscription without its baseline.");
      }
    }).catch(error => {
      if (this.disposed || this.transcripts.get(interest.id) !== interest
        || generation !== this.socket.getSnapshot().generation) return;
      if (!(error instanceof WorkbenchRpcRequestInterruptedError)) {
        interest.failure = bounded(error);
        this.options.log({ source: "TRANSCRIPT", subject: `daemon observation ${interest.request.threadId}`, status: "failed", error });
      }
      this.publishTranscriptState(interest);
    });
    interest.work = work;
    void work.then(() => {
      if (interest.work === work) interest.work = null;
      if (!interest.failure && this.available && this.transcripts.get(interest.id) === interest
        && [...interest.listeners.values()].some(listener => listener.generation !== this.socket.getSnapshot().generation)) {
        this.openTranscript(interest);
      }
    });
  }

  private receiveTranscript(notification: { method: string; params: unknown }) {
    const address = conformToZodSchema(z.object({ subscriptionId: z.uuid() }), notification.params);
    if (!address.success) {
      this.options.log({ source: "TRANSCRIPT", subject: "daemon notification", status: "invalid", detail: "subscription address" });
      return;
    }
    const interest = address.success ? this.transcripts.get(address.data.subscriptionId) : null;
    if (!interest || !this.available) return;
    let event: WorkbenchDaemonTranscriptEvent;
    let baseline: boolean;
    if (notification.method === "workbench/transcript/updated") {
      const parsed = conformWorkbenchTranscriptUpdated(notification.params);
      if (!parsed.success) {
        this.failTranscript(interest, "The daemon published an invalid transcript snapshot.");
        return;
      }
      if (parsed.repairedPaths.length) this.options.log({ source: "TRANSCRIPT", subject: "daemon snapshot", status: "repaired", detail: `${parsed.repairedPaths.length} schema repairs` });
      event = { kind: "transcriptSnapshot", data: parsed.data };
      baseline = true;
      if (parsed.data.snapshot) this.seedTranscriptReservoir(interest, parsed.data.snapshot);
    } else {
      const parsed = conformWorkbenchTranscriptStreamed(notification.params);
      if (!parsed.success) {
        this.failTranscript(interest, "The daemon published an invalid transcript stream.");
        return;
      }
      if (parsed.repairedPaths.length) this.options.log({ source: "TRANSCRIPT", subject: "daemon stream", status: "repaired", detail: `${parsed.repairedPaths.length} schema repairs` });
      event = { kind: "transcriptStream", data: parsed.data };
      baseline = parsed.data.update.kind === "absent"
        || parsed.data.update.kind === "structure" && parsed.data.update.reset;
      if (parsed.data.update.kind === "structure" && parsed.data.update.reset) {
        this.seedTranscriptReservoir(interest, parsed.data.update.snapshot);
      } else if (parsed.data.update.kind === "structure" && interest.request.protocolVersion === 5
        && (parsed.data.update.snapshot.rows.threadItems.length || parsed.data.update.removedItemIds.length)) {
        this.options.transcriptReservoir?.invalidate({
          daemonId: this.id, generation: this.socket.getSnapshot().generation, threadId: interest.request.threadId,
        });
      }
    }
    const generation = this.socket.getSnapshot().generation;
    if (baseline) {
      interest.baseline++;
      interest.failure = null;
      for (const listener of interest.listeners.values()) listener.generation = generation;
      this.publishTranscriptState(interest);
    }
    if (interest.failure) return;
    for (const listener of interest.listeners.values()) {
      if (listener.generation === generation) this.deliver(() => listener.publish(event));
    }
  }

  /** Every live baseline refreshes the reservoir's newest end, so item delivery never starts from a stale cache. */
  private seedTranscriptReservoir(interest: TranscriptInterest, snapshot: WorkbenchTranscriptSnapshot) {
    if (interest.request.protocolVersion !== 5 || !this.options.transcriptReservoir) return;
    const partition = splitWorkbenchTranscriptSnapshot(snapshot);
    // A row window may start inside its oldest turn; only turns it holds whole replace their cached items.
    const partialTurnId = snapshot.hasPreviousTurns ? snapshot.loadedTurnIds[0] : undefined;
    this.options.transcriptReservoir.seed({
      daemonId: this.id,
      generation: this.socket.getSnapshot().generation,
      replaceTurnIds: snapshot.loadedTurnIds.filter(turnId => turnId !== partialTurnId),
      result: {
        catalog: partition.catalog,
        envelopes: partition.envelopes,
        hasMore: snapshot.hasPreviousTurns,
        retainedBytes: partition.envelopes.reduce((sum, envelope) => sum + envelope.retainedBytes, 0),
      },
      threadId: interest.request.threadId,
    });
  }

  private failTranscript(interest: TranscriptInterest, message: string) {
    if (interest.failure !== message) this.options.log({ source: "TRANSCRIPT", subject: `daemon observation ${interest.request.threadId}`, status: "failed", error: message });
    interest.failure = message;
    this.publishTranscriptState(interest);
  }

  private publishTranscriptState(interest: TranscriptInterest) {
    for (const listener of interest.listeners.values()) {
      const current = this.available && listener.generation === this.socket.getSnapshot().generation;
      const state: WorkspaceTranscriptState = {
        subscriptionId: interest.id,
        phase: !this.descriptor.access || this.withdrawn ? "unavailable"
          : interest.failure ? "failed" : current ? "current" : listener.generation === null ? "pending" : "stale",
        failure: !this.descriptor.access ? "This app no longer has access to the daemon."
          : this.withdrawn ? null
          : interest.failure ?? (this.descriptor.state === "failed" ? this.descriptor.failure : null),
      };
      if (areDeeplyEqual(listener.state, state)) continue;
      listener.state = state;
      this.deliver(() => listener.publish({ kind: "transcriptState", data: state }));
    }
  }

  /** Replaces an interest's daemon subscription with a fresh one for its current arguments. */
  private resubscribe(interest: Interest) {
    const previous = interest.subscriptionId;
    void this.request(WORKSPACE_RELEASE_METHOD, { subscriptionId: previous, generation: this.socket.getSnapshot().generation })
      .catch(error => {
        if (!(error instanceof WorkbenchRpcRequestInterruptedError)) this.options.log({ source: "WS", subject: "daemon observation release", status: "failed", error });
      });
    this.interests.delete(previous);
    interest.subscriptionId = randomUUID();
    interest.held = null;
    interest.early = [];
    this.interests.set(interest.subscriptionId, interest);
    this.openInterest(interest);
  }

  /** The query as this connection's daemon accepts it: a daemon that rejected thread views gets the plain thread query. */
  private wireQuery(query: DaemonWorkspaceQuery, generation: number): DaemonWorkspaceQuery {
    if (query.kind !== "thread" || this.viewlessGeneration !== generation) return query;
    return { kind: "thread", projectId: query.projectId, threadId: query.threadId };
  }

  /**
   * A daemon rejecting a thread view (one older than settled-subagent views) is asked once more without it, and this
   * connection stops sending views, so the family opens with every subagent as that daemon always listed it.
   */
  private openInterest(interest: Interest) {
    const generation = this.socket.getSnapshot().generation;
    interest.failure = null;
    const query = this.wireQuery(interest.query, generation);
    void this.request<unknown>(WORKSPACE_OBSERVE_METHOD, {
      subscriptionId: interest.subscriptionId, generation, query,
    }, {}, { signal: interest.cancellation.signal }).then(value => {
      if (this.disposed || this.interests.get(interest.subscriptionId) !== interest
        || generation !== this.socket.getSnapshot().generation) return;
      const parsed = conformDaemonWorkspaceObservation(value);
      if (parsed.repairedPaths.length) {
        this.options.log({ source: "WS", subject: `daemon ${interest.query.kind} response`, status: "repaired", detail: describeObservationRepairs(parsed.repairedPaths) });
      }
      if (!parsed.success) {
        throw new Error("The daemon returned an invalid observation.");
      }
      this.accept({ wire: observationWire(value), view: parsed.data });
    }).catch(error => {
      if (this.disposed || this.interests.get(interest.subscriptionId) !== interest
        || generation !== this.socket.getSnapshot().generation) return;
      if (error instanceof WorkbenchRpcRequestInterruptedError) {
        this.publishInterest(interest);
        return;
      }
      if (error instanceof WorkbenchDaemonRequestError && query.kind === "thread"
        && (query.settledSince !== undefined || query.focusThreadId !== undefined)) {
        this.viewlessGeneration = generation;
        this.openInterest(interest);
        return;
      }
      interest.failure = bounded(error);
      this.options.log({ source: "WS", subject: `daemon ${interest.query.kind} observation`, status: "failed", error });
      this.publishInterest(interest);
    });
  }

  private accept(held: HeldDaemonWorkspaceObservation) {
    const value = held.view;
    const interest = this.interests.get(value.subscriptionId);
    if (!interest || !this.available || value.generation !== this.socket.getSnapshot().generation) return;
    if (value.kind !== interest.query.kind) {
      interest.failure = "The daemon returned a different observation kind.";
      this.options.log({ source: "WS", subject: `daemon ${interest.query.kind} observation`, status: "invalid", detail: interest.failure });
      this.publishInterest(interest);
      return;
    }
    const current = interest.held?.view;
    if (current?.generation === value.generation && current.revision >= value.revision) return;
    interest.held = held;
    interest.value = this.retainPendingData(interest.value, value);
    interest.failure = null;
    for (const delta of interest.early.splice(0)) this.applyDelta(interest, delta);
    // A replayed delta already published its newer value through `accept`.
    if (interest.held === held || !interest.held) this.publishInterest(interest);
  }

  private receiveDelta(params: unknown) {
    const parsed = conformWorkspaceObservationDelta(params);
    if (parsed.repairedPaths.length) {
      this.options.log({ source: "WS", subject: `daemon ${parsed.success ? parsed.data.kind : "delta"}`, status: "repaired", detail: describeObservationRepairs(parsed.repairedPaths) });
    }
    if (!parsed.success) {
      const address = conformToZodSchema(observationAddress, params);
      const interest = address.success ? this.interests.get(address.data.subscriptionId) : null;
      if (interest && address.success && this.available
        && address.data.generation === this.socket.getSnapshot().generation) {
        this.resync(interest, "the daemon published an invalid delta");
      }
      return;
    }
    const delta = parsed.data;
    const interest = this.interests.get(delta.subscriptionId);
    if (!interest || !this.available || delta.generation !== this.socket.getSnapshot().generation) return;
    this.applyDelta(interest, delta);
  }

  private applyDelta(interest: Interest, delta: WorkspaceObservationDelta) {
    const held = interest.held;
    // A delta can overtake the observe response that carries its base; hold a few until that value lands.
    if (!held) {
      if (interest.early.length < MAX_EARLY_DELTAS) interest.early.push(delta);
      else this.resync(interest, "too many deltas arrived before the first value");
      return;
    }
    const base = held.view;
    if (delta.generation === base.generation && delta.revision <= base.revision) return;
    if (base.generation !== delta.generation || base.kind !== delta.kind || base.revision !== delta.baseRevision) {
      this.resync(interest, `delta for revision ${delta.baseRevision} does not follow revision ${base.revision}`);
      return;
    }
    let applied: HeldDaemonWorkspaceObservation;
    try {
      applied = applyDaemonWorkspaceObservationDelta(held, delta.delta, ({ repairedPaths, discardedPaths }) => {
        const subject = `daemon ${base.kind} delta`;
        if (repairedPaths.length) this.options.log({ source: "WS", subject, status: "repaired", detail: describeObservationRepairs(repairedPaths) });
        if (discardedPaths.length) this.options.log({ source: "WS", subject, status: "invalid", detail: `left out ${describeObservationRepairs(discardedPaths)}` });
      });
    } catch (error) {
      this.resync(interest, bounded(error));
      return;
    }
    this.accept({ wire: { ...applied.wire, revision: delta.revision }, view: { ...applied.view, revision: delta.revision } });
  }

  /** A delta that does not fit means this copy diverged; re-observing returns the daemon's current full value. */
  private resync(interest: Interest, reason: string) {
    this.options.log({ source: "WS", subject: `daemon ${interest.query.kind} observation`, status: "stale", detail: `resync: ${reason}` });
    interest.held = null;
    if (this.available) this.openInterest(interest);
  }

  private retainPendingData(previous: DaemonWorkspaceObservation | null, value: DaemonWorkspaceObservation): DaemonWorkspaceObservation {
    if (!previous || previous.kind !== value.kind || value.phase === "current") return value;
    if (value.kind === "catalogue" && previous.kind === "catalogue") {
      return { ...value, catalogue: value.catalogue ?? previous.catalogue, locations: value.locations ?? previous.locations };
    }
    if (value.kind === "projectTree" && previous.kind === "projectTree") return { ...value, project: value.project ?? previous.project };
    if (value.kind === "projectFile" && previous.kind === "projectFile") return { ...value, data: value.data ?? previous.data };
    if (value.kind === "threadIdentity" && previous.kind === "threadIdentity") return { ...value, identity: value.identity ?? previous.identity };
    if (value.kind === "thread" && previous.kind === "thread") return { ...value, data: value.data ?? previous.data };
    if (value.kind === "projectThreads" && previous.kind === "projectThreads") {
      return { ...value, projects: value.projects.map(project => {
        const sidebar = previous.projects.find(prior => prior.projectId === project.projectId)?.sidebar;
        return !project.sidebar && sidebar ? { ...project, phase: "stale" as const, sidebar } : project;
      }) };
    }
    if (value.kind === "summaries" && previous.kind === "summaries") {
      const current = new Set(value.projects.map(project => project.projectId));
      const pending = new Set(value.pendingProjectIds);
      return { ...value, projects: [...value.projects, ...previous.projects.filter(project =>
        !current.has(project.projectId) && pending.has(project.projectId))] };
    }
    return value;
  }

  private updateDemand() {
    const suspended = this.disposed || !this.hasDemand || !this.descriptor.access
      || this.descriptor.state === "sleeping" && !this.hasActiveDemand || this.descriptor.state === "failed";
    this.socket.setSuspended(suspended);
    if (this.standbyOnly !== this.presentedStandby && this.available) this.sendPresence();
  }

  /** Whether this connection exists only so agents on this daemon can relay through the app. */
  private get standbyOnly() {
    return this.standbys.size > 0 && !this.interests.size && !this.transcripts.size && !this.leases.size;
  }

  /**
   * Keeps the connection open while the daemon is awake so its agents can relay through this app; never wakes a sleeping
   * daemon, and the daemon does not count a standby-only connection as attendance.
   */
  standby() {
    if (this.disposed) throw new Error("Daemon source is closed.");
    const holder = {};
    this.standbys.add(holder);
    this.updateDemand();
    return () => {
      if (!this.standbys.delete(holder)) return;
      this.updateDemand();
    };
  }

  /** Tells the daemon who it is, what this app reaches and whether the connection is standby-only. */
  sendPresence() {
    const presence = this.available ? this.options.relay?.presence(this, this.standbyOnly) : null;
    if (!presence) return;
    this.presentedStandby = presence.standby;
    this.socket.send({ method: RELAY_PRESENCE_METHOD, params: presence });
  }

  private answerRelay(notification: unknown) {
    const request = RelayRequestNotificationSchema.safeParse(notification);
    if (!request.success) {
      reportClientSchemaError("Rejected daemon relay request", request.error);
      // A request this app cannot read ran nowhere; saying so spares the daemon waiting out its acceptance deadline.
      const requestId = (notification as { params?: { requestId?: unknown } } | null)?.params?.requestId;
      if (typeof requestId === "string") {
        this.socket.send({ method: RELAY_RESULT_METHOD, params: { requestId, outcome: {
          kind: "unreachable", failure: "This Workbench app could not read the relay request; it may be older than the daemon.",
        } satisfies RelayOutcome } });
      }
      return;
    }
    const { requestId, request: relayed } = request.data.params;
    const answer = (outcome: RelayOutcome) => this.socket.send({ method: RELAY_RESULT_METHOD, params: { requestId, outcome } });
    const relay = this.options.relay;
    if (!relay) {
      answer({ kind: "unreachable", failure: "This app does not relay agent requests." });
      return;
    }
    void relay.answer(this, relayed, () => answer({ kind: "accepted" }))
      .then(answer, error => answer({ kind: "failed", failure: bounded(error) }));
  }

  private resolveEndpoint(signal: AbortSignal): Promise<string> {
    const current = () => this.descriptor.access
      && (this.descriptor.state === "ready" || this.descriptor.state === "sleeping" && this.hasActiveDemand)
      ? this.descriptor.endpoint : null;
    signal.throwIfAborted();
    const endpoint = current();
    if (endpoint) return Promise.resolve(endpoint);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.endpointListeners.delete(changed);
        signal.removeEventListener("abort", cancelled);
      };
      const changed = () => {
        const endpoint = current();
        if (!endpoint) return;
        cleanup();
        resolve(endpoint);
      };
      const cancelled = () => { cleanup(); reject(signal.reason); };
      this.endpointListeners.add(changed);
      signal.addEventListener("abort", cancelled, { once: true });
      if (signal.aborted) cancelled();
      else changed();
    });
  }

  private publish() {
    for (const listener of this.listeners) this.deliver(listener);
    for (const interest of this.transcripts.values()) this.publishTranscriptState(interest);
  }

  private publishInterest(interest: Interest) {
    for (const listener of interest.listeners.values()) this.deliver(listener);
  }

  private deliver(listener: () => void) {
    try { listener(); }
    catch (error) { this.options.log({ source: "WS", subject: "daemon source observer", status: "failed", error }); }
  }
}
