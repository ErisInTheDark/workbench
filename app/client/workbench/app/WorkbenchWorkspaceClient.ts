/*
 * Exports:
 * - WorkspaceQuerySnapshot: stable received facts and app-connection-aware freshness.
 * - WorkspaceQueryHandle: caller-owned typed observation, retarget and release boundary.
 * - default WorkbenchWorkspaceClient: share typed query interests over the tab's single app connection, kept warm
 *   briefly after release, retargeting summary batches by id patch and anchoring re-keyed thread views onto warm ones;
 *   approve network prompts and revoke approved network targets.
 */
import {
  WorkspaceQuerySchema, diffThreadSummaryIds,
  type ThreadSummariesPatch, type WorkspaceQuery, type WorkspaceObservation, type WorkspaceObservationDelta,
  type WorkspaceSourcePhase, type WorkspaceTranscriptState,
} from "workbench-shared/workbench/workspace/workspace-observation";
import {
  applyWorkspaceObservationDelta, conformWorkspaceObservation, describeObservationRepairs, type HeldWorkspaceObservation,
} from "workbench-shared/workbench/workspace/workspace-observation-conformance";
import { observationWire, type ObservationConformance } from "workbench-shared/workbench/workspace/observation-patch";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import reportClientSchemaError from "workbench-shared/workbench/report-client-schema-error";
import { WorkbenchRpcRequestInterruptedError } from "workbench-shared/workbench/WorkbenchRpcSocketClient";
import type WorkbenchAppRpcClient from "./WorkbenchAppRpcClient";
import WorkbenchDaemonClient, { WorkbenchDaemonRequestError } from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import {
  WorkspaceCommandSchema, WorkspaceTranscriptRequestSchema, WorkspaceThreadMutationSchema, workspaceCommandRoutes,
  WorkspaceNetworkApproveResultSchema, WorkspaceNetworkRevokeResultSchema,
  type WorkspaceCommandMethod, type WorkspaceNetworkRevoke,
} from "workbench-shared/workbench/workspace/workspace-commands";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import type { DaemonId } from "workbench-shared/workbench/identity";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { z } from "workbench-shared/schema";
import {
  workbenchTranscriptOperations, WORKBENCH_TRANSCRIPT_PROTOCOL_VERSION,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import type WorkbenchSocketClient from "workbench-shared/workbench/WorkbenchSocketClient";
import type { WorkbenchClientNotification } from "workbench-shared/workbench/WorkbenchSocketClient";
import type { WorkbenchHarness, WorkbenchSendThreadMessageOptions } from "workbench-shared/types";
import {
  WorkbenchHarnessSchema, type WorkbenchThreadObservationSnapshot, type WorkbenchThreadRouteTarget,
} from "workbench-shared/workbench/thread/thread-state";
import { ThreadReferenceSchema, type ThreadReference } from "workbench-shared/workbench/identity";
import { defaultProviderKey } from "workbench-shared/workbench/provider/provider-registrations";

type JsonRecord = { [key: string]: z.infer<ReturnType<typeof z.json>> };
const isJsonRecord = (value: unknown): value is JsonRecord => typeof value === "object" && value !== null && !Array.isArray(value);
const CANONICAL_DISPLAY_THREAD_KEY = /(?:^|\/)thread(?::|%3A)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;
const canonicalDisplayThreadId = (key: string) => CANONICAL_DISPLAY_THREAD_KEY.exec(key)?.[1] ?? null;

/** Transcript calls the browser addresses to the daemon, routed through the app's typed transcript owner. */
const transcriptRequestKinds = new Map<string, z.infer<typeof WorkspaceTranscriptRequestSchema>["kind"]>([
  [workbenchTranscriptOperations.read.method, "read"],
  [workbenchTranscriptOperations.subscribe.method, "subscribe"],
  [workbenchTranscriptOperations.unsubscribe.method, "unsubscribe"],
  [workbenchTranscriptOperations.reportConformance.method, "report"],
  ["workbench/transcript/demand", "demand"],
  ["workbench/transcript/bodies", "bodies"],
]);

type WorkspaceScope = { kind: "folder"; location: ProjectLocationReference }
  | { kind: "installation"; daemonId?: DaemonId } | { kind: "thread"; threadId: string };
type Notification = Parameters<Parameters<WorkbenchSocketClient["onWorkbenchNotification"]>[0]>[0]
  | { method: "workspace/transcript/state"; params: WorkspaceTranscriptState };

export interface WorkspaceQuerySnapshot<Kind extends WorkspaceQuery["kind"] = WorkspaceQuery["kind"]> {
  phase: WorkspaceSourcePhase;
  failure: string | null;
  value: Extract<WorkspaceObservation, { kind: Kind }> | null;
}

export interface WorkspaceQueryHandle<Kind extends WorkspaceQuery["kind"]> {
  getSnapshot(): WorkspaceQuerySnapshot<Kind>;
  /** Sole observers of a batch query swap its arguments in place; the change arrives as a delta. */
  retarget(query: Extract<WorkspaceQuery, { kind: Kind }>): void;
  readonly signal: AbortSignal;
  subscribe(listener: () => void): () => void;
  release(): void;
}

interface Interest {
  id: string;
  query: WorkspaceQuery;
  cancellation: AbortController;
  listeners: Map<object, { callbacks: Set<() => void>; cancellation: AbortController }>;
  /** Exactly what the app holds and its conformed reading; deltas apply only onto this revision. */
  held: HeldWorkspaceObservation | null;
  /** Deltas that arrived before the first value they build on. */
  early: WorkspaceObservationDelta[];
  snapshot: WorkspaceQuerySnapshot;
  /** Cancels the grace that keeps an observer-less interest warm; null while observed. */
  cancelLinger: (() => void) | null;
}
const MAX_EARLY_DELTAS = 32;

function threadViewQuery(threadId: string, view?: { settledSince: number; focusThreadId?: string }): Extract<WorkspaceQuery, { kind: "thread" }> {
  return {
    kind: "thread", threadId: ThreadReferenceSchema.parse(threadId),
    ...(view ? { settledSince: view.settledSince } : {}),
    ...(view?.focusThreadId ? { focusThreadId: ThreadReferenceSchema.parse(view.focusThreadId) } : {}),
  };
}
/** How long a released query stays subscribed, so re-keyed views and quick returns re-attach to the held value. */
const RELEASED_QUERY_GRACE_MS = 5_000;

function warnConformance(kind: WorkspaceObservation["kind"], { repairedPaths, discardedPaths }: ObservationConformance) {
  if (repairedPaths.length) console.warn(`Workspace ${kind} delta repaired: ${describeObservationRepairs(repairedPaths)}`);
  if (discardedPaths.length) console.warn(`Workspace ${kind} delta left out unreadable data: ${describeObservationRepairs(discardedPaths)}`);
}

function lingerFor(expire: () => void) {
  const timer = setTimeout(expire, RELEASED_QUERY_GRACE_MS);
  return () => clearTimeout(timer);
}

export default class WorkbenchWorkspaceClient {
  private readonly interests = new Map<string, Interest>();
  private readonly legacyProviders = new Map<string, Promise<WorkbenchHarness>>();
  private readonly unsubscribe: Array<() => void>;
  private disposed = false;
  private readonly cancellation = new AbortController();
  private readonly notificationListeners = new Set<(notification: Notification) => void>();
  private readonly threadObservations = new Map<string, WorkspaceQueryHandle<"thread"> & { threadId: string }>();
  private readonly facades = new Map<string, WorkbenchDaemonClient>();
  /** The connection generation whose app rejected a summary-id patch; it gets whole queries instead. */
  private patchlessGeneration: number | null = null;

  constructor(readonly rpc: WorkbenchAppRpcClient, private readonly options: {
    /** Schedules a released query's upstream release and returns its cancel; defaults to a 5s timer. */
    linger?: (expire: () => void) => () => void;
  } = {}) {
    this.unsubscribe = [
      rpc.onEvent(event => { if (event.kind === "workspaceDelta") this.acceptDelta(event.delta); }),
      rpc.onInvalidObservation(address => this.rejectObservation(address.subscriptionId, address.generation)),
      rpc.onOpen(() => {
        this.notify({ method: "workbench/transcript/capabilities", params: { protocolVersion: WORKBENCH_TRANSCRIPT_PROTOCOL_VERSION } });
        for (const interest of this.interests.values()) this.open(interest);
      }),
      rpc.subscribe(() => {
        const connection = rpc.getSnapshot();
        if (connection.phase === "current") return;
        for (const interest of this.interests.values()) this.publish(interest, {
          ...interest.snapshot, phase: interest.snapshot.value ? "stale" : "pending", failure: null,
        });
      }),
    ];
    this.unsubscribe.push(rpc.onEvent(event => {
      if (event.kind === "voice") this.notify({ method: "voice/event", params: event.event });
      else if (event.kind === "transcriptSnapshot") this.notify({ method: "workbench/transcript/updated", params: event.data });
      else if (event.kind === "transcriptStream") this.notify({ method: "workbench/transcript/streamed", params: event.data });
      else if (event.kind === "transcriptState") this.notify({ method: "workspace/transcript/state", params: event.data });
    }));
  }

  daemon(scope?: WorkspaceScope) {
    const key = scope?.kind === "folder" ? `folder/${scope.location.daemonId}/${scope.location.projectId}`
      : scope?.kind === "thread" ? `thread/${scope.threadId}` : `installation/${scope?.daemonId ?? ""}`;
    const existing = this.facades.get(key);
    if (existing) return existing;
    const facade = new WorkbenchDaemonClient({
      request: <Result>(method: string, params: object, options?: { signal?: AbortSignal }) => this.request<Result>(method, params, scope, options),
      onNotification: listener => this.onWorkbenchNotification(listener),
      onReconnect: listener => this.rpc.onReconnect(listener),
      onDisconnect: listener => this.onDisconnect(listener),
    });
    this.facades.set(key, facade);
    return facade;
  }

  async releaseThread(subscriptionId: string) {
    this.threadObservations.get(subscriptionId)?.release();
    this.threadObservations.delete(subscriptionId);
  }

  /**
   * Where a new view of a thread family starts listing settled subagents. A view still in its release grace hands
   * over its anchor, so a re-keyed or remounted view re-attaches to that subscription instead of opening its own;
   * live views keep theirs, since only a sole observer may retarget.
   */
  threadViewAnchor(threadId: string) {
    const root = ThreadReferenceSchema.parse(threadId);
    const lingering = [...this.interests.values()].flatMap(({ query, cancelLinger }) => cancelLinger
      && query.kind === "thread" && query.threadId === root && query.settledSince !== undefined ? [query.settledSince] : []);
    return lingering.length ? Math.min(...lingering) : Date.now();
  }

  /** Lists only the settled subagents the view admits, once the observation is open. */
  retargetThread(subscriptionId: string, view: { settledSince: number; focusThreadId?: string }) {
    const observation = this.threadObservations.get(subscriptionId);
    if (!observation) return;
    observation.retarget(threadViewQuery(observation.threadId, view));
  }

  /** Resolves the family's first snapshot; `update` receives each later one. Snapshots are already conformed. */
  async observeThread(request: {
    projectId: string; subscriptionId: string;
    target: Exclude<WorkbenchThreadRouteTarget, { kind: "new" | "draft" }>;
  }, view: { settledSince: number; focusThreadId?: string } | undefined,
  update: (snapshot: WorkbenchThreadObservationSnapshot) => void): Promise<WorkbenchThreadObservationSnapshot> {
    this.threadObservations.get(request.subscriptionId)?.release();
    const threadId = request.target.kind === "subagent" ? request.target.parentThreadId : request.target.threadId;
    // Translate replacement query generations into the renderer's retained revision space.
    let revision = 0;
    const projected = (): WorkbenchThreadObservationSnapshot | null => {
      const fact = observation.getSnapshot();
      const data = fact.value?.data;
      return data ? { ...data, runtime: fact.value?.runtime ?? {}, subscriptionId: request.subscriptionId, revision,
        freshness: fact.phase === "current" ? data.freshness : "loading",
        error: fact.failure?.slice(0, 500) ?? data.error } : null;
    };
    const changed = () => {
      revision++;
      const value = projected();
      if (value) update(value);
    };
    const observation = Object.assign(this.observe(threadViewQuery(threadId, view), changed), { threadId });
    this.threadObservations.set(request.subscriptionId, observation);
    try {
      await this.waitFor(observation);
      const value = projected();
      if (!value) throw new Error(observation.getSnapshot().failure ?? "Thread observation is unavailable.");
      return value;
    } catch (error) {
      if (this.threadObservations.get(request.subscriptionId) === observation) {
        this.threadObservations.delete(request.subscriptionId);
        observation.release();
      }
      throw error;
    }
  }

  /**
   * Daemon requests are never sent while the app connection is down; they wait for it instead of failing unsent.
   * Aborting a daemon command's signal cancels it upstream.
   */
  async request<Result>(method: string, params: object, scope?: WorkspaceScope, options: { signal?: AbortSignal } = {}): Promise<Result> {
        await this.connect();
        if (method === "thread/identity/resolve") {
          const target = z.object({ threadId: ThreadReferenceSchema }).parse(params);
          return { data: await this.resolveThreadOwner(target.threadId) } as Result;
        }
        if (method.startsWith("workbench/thread-state/")) {
          const { threadId, ...mutation } = WorkspaceThreadMutationSchema.parse({ ...params, method });
          const harness = await this.legacyThreadProvider(threadId);
          return await this.rpc.requestRaw({
            method: "workspace/thread/mutate", params: { ...mutation, identity: { harness, threadId } },
          }) as Result;
        }
        const transcriptKind = transcriptRequestKinds.get(method);
        if (transcriptKind) {
          const input = WorkspaceTranscriptRequestSchema.parse({ kind: transcriptKind, params });
          return await this.rpc.requestRaw({ method: "workspace/transcript", params: input }) as Result;
        }
        if (!(method in workspaceCommandRoutes)) throw new Error("This daemon operation is not a workspace command.");
        const route = workspaceCommandRoutes[method as WorkspaceCommandMethod];
        const fields = z.record(z.string(), z.json()).parse(JSON.parse(JSON.stringify(params)));
        if ((route === "thread" || route === "threadCwd") && scope?.kind === "thread" && typeof fields.threadId !== "string") {
          fields.threadId = scope.threadId;
        }
        const destination = route === "folder" ? scope?.kind === "folder" || scope?.kind === "thread" ? scope : undefined
          : route === "installation" ? scope?.kind === "folder"
            ? { kind: "installation" as const, daemonId: scope.location.daemonId }
            : scope?.kind === "installation" || scope?.kind === "thread" ? scope : undefined
          : undefined;
        await this.addLegacyProviders(method, fields);
        const command = WorkspaceCommandSchema.parse({ method, params: fields, scope: destination });
        // The semantic daemon facade validates each result with its domain schema.
        return await this.rpc.requestRaw({ method: "workspace/command", params: command }, options) as Result;
  }

  private async resolveThreadOwner(threadId: ThreadReference) {
    const observation = this.observe({ kind: "threadOwner", threadId });
    try {
      const result = await this.waitFor(observation);
      if (result.data.phase === "conflict") throw new Error(result.data.failure ?? "Conflicting thread ownership.");
      return result.data.phase === "current" ? result.data.identity : null;
    } finally { observation.release(); }
  }

  /*
   * Daemons that predate thread-keyed identity still need a thread's provider on thread-addressed requests;
   * current daemons ignore it. Drop with them.
   */
  private async legacyThreadProvider(threadId: string) {
    let provider = this.legacyProviders.get(threadId);
    if (!provider) {
      provider = this.resolveThreadOwner(ThreadReferenceSchema.parse(threadId)).then(owner => owner?.provider ?? defaultProviderKey);
      this.legacyProviders.set(threadId, provider);
      provider.catch(() => this.legacyProviders.delete(threadId));
    }
    return await provider;
  }

  /** Rewrites an outgoing layout request's `thread:<id>` display keys to the provider-keyed form older app servers match. */
  async withLegacyDisplayKeys<Value>(value: Value): Promise<Value> {
    const threadIds = new Set<string>();
    const visit = (node: unknown, rewrite: (key: string) => string): unknown => {
      if (typeof node === "string") return rewrite(node);
      if (Array.isArray(node)) return node.map(item => visit(item, rewrite));
      if (!isJsonRecord(node)) return node;
      return Object.fromEntries(Object.entries(node).map(([key, item]) => [rewrite(key), visit(item, rewrite)]));
    };
    visit(value, key => { const threadId = canonicalDisplayThreadId(key); if (threadId) threadIds.add(threadId); return key; });
    const providers = new Map(await Promise.all([...threadIds].map(async threadId => [threadId, await this.legacyThreadProvider(threadId)] as const)));
    return visit(value, key => {
      const threadId = canonicalDisplayThreadId(key);
      const provider = threadId ? providers.get(threadId) : undefined;
      return provider ? key.replace(`thread:${threadId}`, `${provider}:${threadId}`).replace(`thread%3A${threadId}`, `${provider}%3A${threadId}`) : key;
    }) as Value;
  }

  private async addLegacyProviders(method: string, fields: Record<string, z.infer<ReturnType<typeof z.json>>>) {
    if (method.startsWith("git/arc/") && typeof fields.threadId === "string") {
      fields.harness = await this.legacyThreadProvider(fields.threadId);
    }
  }

  onWorkbenchNotification(listener: (notification: Notification) => void) {
    this.notificationListeners.add(listener);
    listener({ method: "workbench/transcript/capabilities", params: { protocolVersion: WORKBENCH_TRANSCRIPT_PROTOCOL_VERSION } });
    return () => { this.notificationListeners.delete(listener); };
  }

  onThreadEvent(listener: (notification: WorkbenchClientNotification, harness: WorkbenchHarness, daemonId: DaemonId) => void) {
    return this.rpc.onEvent(event => {
      if (event.kind === "threadEvent") listener(event.notification, event.harness, event.daemonId);
    });
  }

  onDisconnect(listener: () => void) {
    let connected = this.rpc.connected;
    return this.rpc.subscribe(() => {
      const next = this.rpc.connected;
      if (connected && !next) listener();
      connected = next;
    });
  }

  async connect(signal = this.cancellation.signal) {
    signal.throwIfAborted();
    if (this.rpc.connected) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { unsubscribe(); signal.removeEventListener("abort", abort); };
      const abort = () => { cleanup(); reject(signal.reason); };
      const unsubscribe = this.rpc.subscribe(() => {
        if (!this.rpc.connected) return;
        cleanup();
        resolve();
      });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      else if (this.rpc.connected) { cleanup(); resolve(); }
    });
  }

  async waitFor<Kind extends WorkspaceQuery["kind"]>(observation: {
    getSnapshot(): WorkspaceQuerySnapshot<Kind>;
    subscribe(listener: () => void): () => void;
    signal?: AbortSignal;
  }): Promise<Extract<WorkspaceObservation, { kind: Kind }>> {
    const signal = observation.signal ?? this.cancellation.signal;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      let unsubscribe = () => {};
      const cleanup = () => { unsubscribe(); signal.removeEventListener("abort", abort); };
      const abort = () => { cleanup(); reject(signal.reason); };
      const changed = () => {
        const fact = observation.getSnapshot();
        const value: WorkspaceObservation | null = fact.value;
        if (value?.kind === "threadOwner" && value.data.phase !== "pending") {
          cleanup();
          resolve(fact.value!);
        } else if (fact.phase === "failed" || fact.phase === "unavailable") {
          cleanup();
          reject(new Error(fact.failure ?? "Workspace query is unavailable."));
        } else if (fact.value && fact.phase === "current") {
          cleanup();
          resolve(fact.value);
        }
      };
      unsubscribe = observation.subscribe(changed);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      else changed();
    });
  }

  observe<Query extends WorkspaceQuery>(
    query: Query,
    listener: () => void = () => {},
  ): WorkspaceQueryHandle<Query["kind"]> {
    if (this.disposed) throw new Error("Workspace client is closed.");
    const parsed: WorkspaceQuery = WorkspaceQuerySchema.parse(query);
    let interest = [...this.interests.values()].find(item => areDeeplyEqual(item.query, parsed));
    const created = !interest;
    if (!interest) {
      interest = { id: crypto.randomUUID(), query: parsed, cancellation: new AbortController(),
        listeners: new Map(), held: null, early: [], snapshot: { phase: "pending", failure: null, value: null }, cancelLinger: null };
      this.interests.set(interest.id, interest);
    }
    interest.cancelLinger?.();
    interest.cancelLinger = null;
    const token = {};
    const retained = interest;
    const listeners = new Set([listener]);
    const cancellation = new AbortController();
    retained.listeners.set(token, { callbacks: listeners, cancellation });
    if (created && this.rpc.connected) this.open(retained);
    return {
      getSnapshot: () => retained.snapshot as WorkspaceQuerySnapshot<Query["kind"]>,
      retarget: (next: Extract<WorkspaceQuery, { kind: Query["kind"] }>) => this.retarget(retained, token, next),
      signal: cancellation.signal,
      subscribe: (notify: () => void) => {
        listeners.add(notify);
        return () => { listeners.delete(notify); };
      },
      release: () => {
        if (!retained.listeners.delete(token)) return;
        cancellation.abort(new Error("Workspace query released."));
        if (retained.listeners.size) return;
        retained.cancelLinger = (this.options.linger ?? lingerFor)(() => this.close(retained));
      },
    };
  }

  /** Only the grace's expiry releases the app subscription; a returning observer cancels it first. */
  private close(interest: Interest) {
    if (interest.listeners.size || !this.active(interest)) return;
    interest.cancelLinger = null;
    this.interests.delete(interest.id);
    interest.cancellation.abort();
    if (!this.rpc.connected) return;
    void this.rpc.requestRaw({ method: "workspace/release", params: {
      subscriptionId: interest.id, generation: this.rpc.getSnapshot().generation,
    } }).catch(error => {
      if (!(error instanceof WorkbenchRpcRequestInterruptedError)) this.warn("Workspace release failed", error);
    });
  }

  async launchDraft(draftId: string, expectedRevision: number, options: WorkbenchSendThreadMessageOptions = {}) {
    const result = await this.rpc.requestRaw({ method: "workspace/draft/launch", params: {
      draftId, expectedRevision, additionalWritableRoots: options.additionalWritableRoots,
      context: { instructionInjections: options.instructionInjections,
        workflowIds: options.workflowIds, activatedSkillPaths: options.activatedSkillPaths },
    } });
    // The harness is additive: an older app server omits the applied identity's provider.
    const parsed = z.object({ threadId: z.uuid(), harness: WorkbenchHarnessSchema.optional() }).safeParse(result);
    if (!parsed.success) {
      reportClientSchemaError("Rejected workspace draft launch response", parsed.error);
      throw new Error("Draft launch response was invalid.");
    }
    return { threadId: parsed.data.threadId, harness: parsed.data.harness ?? null };
  }

  /** Approves a pending network prompt; the app writes the grant onto the target daemon before answering it. */
  async approveNetwork(threadId: string, requestKey: string) {
    const parsed = WorkspaceNetworkApproveResultSchema.safeParse(
      await this.rpc.requestRaw({ method: "workspace/network/approve", params: { threadId, requestKey } }));
    if (!parsed.success) throw new Error("The app returned an invalid network approval.");
  }

  /** Revokes one approved target from a thread's network pill; the app removes the target daemon's grant and marks the history entry. */
  async revokeNetworkTarget(request: WorkspaceNetworkRevoke) {
    const parsed = WorkspaceNetworkRevokeResultSchema.safeParse(
      await this.rpc.requestRaw({ method: "workspace/network/revoke", params: request }));
    if (!parsed.success) throw new Error("The app returned an invalid network revocation.");
    return parsed.data.revoked;
  }

  dispose() {
    this.facades.clear();
    if (this.disposed) return;
    this.disposed = true;
    this.cancellation.abort(new Error("Workspace client closed."));
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    for (const observation of this.threadObservations.values()) observation.release();
    this.threadObservations.clear();
    for (const interest of this.interests.values()) {
      interest.cancelLinger?.();
      interest.cancelLinger = null;
      interest.cancellation.abort();
      for (const owner of interest.listeners.values()) owner.cancellation.abort(new Error("Workspace client closed."));
    }
    this.interests.clear();
    this.notificationListeners.clear();
  }

  /**
   * Swaps a sole owner's batch arguments in place; the app answers with a delta against the current value.
   * An app server without retargeting gets a fresh subscription for the new arguments instead.
   */
  private retarget(interest: Interest, token: object, query: WorkspaceQuery) {
    if (interest.listeners.size !== 1 || !interest.listeners.has(token)) throw new Error("Only a sole observer can retarget a workspace query.");
    const next = WorkspaceQuerySchema.parse(query);
    const previous = interest.query;
    if (areDeeplyEqual(next, previous)) return;
    interest.query = next;
    if (!this.rpc.connected || !this.active(interest)) return;
    const generation = this.rpc.getSnapshot().generation;
    const patch = previous.kind === "threadSummaries" && next.kind === "threadSummaries" && this.patchlessGeneration !== generation
      ? diffThreadSummaryIds(previous.threadIds, next.threadIds) : null;
    this.sendRetarget(interest, generation, patch);
  }

  /**
   * A summary batch sends only its gained and lost ids. A rejected patch (an older app, or a stored batch that
   * diverged) is answered by the whole query, which resynchronises it, and this connection stops patching.
   * `interest.query` is what this tab wants; any other unanswered retarget on a live connection leaves what the app
   * holds unknown, so it reopens rather than trusting either side.
   */
  private sendRetarget(interest: Interest, generation: number, patch: ThreadSummariesPatch | null) {
    const params = patch ? { subscriptionId: interest.id, generation, patch }
      : { subscriptionId: interest.id, generation, query: interest.query };
    void this.rpc.requestRaw({ method: "workspace/retarget", params }, { signal: interest.cancellation.signal }).catch(error => {
      // A dropped connection reopens every interest with its desired query once it is back.
      if (!this.active(interest) || !this.rpc.connected || generation !== this.rpc.getSnapshot().generation) return;
      if (patch && error instanceof WorkbenchDaemonRequestError) {
        this.patchlessGeneration = generation;
        this.sendRetarget(interest, generation, null);
        return;
      }
      this.warn("Workspace query retarget failed", error);
      this.reopen(interest);
    });
  }

  /** Abandons the interest's subscription for a fresh one, so nothing the app held under the old id can be mistaken for it. */
  private reopen(interest: Interest) {
    const generation = this.rpc.getSnapshot().generation;
    void this.rpc.requestRaw({ method: "workspace/release", params: { subscriptionId: interest.id, generation } })
      .catch(release => { if (!(release instanceof WorkbenchRpcRequestInterruptedError)) this.warn("Workspace release failed", release); });
    this.interests.delete(interest.id);
    interest.id = crypto.randomUUID();
    interest.held = null;
    interest.early = [];
    this.interests.set(interest.id, interest);
    this.open(interest);
  }

  private open(interest: Interest) {
    const generation = this.rpc.getSnapshot().generation;
    void this.rpc.requestRaw({
      method: "workspace/observe", params: { subscriptionId: interest.id, generation, query: interest.query },
    }, { signal: interest.cancellation.signal }).then(result => {
      if (!this.active(interest) || !this.rpc.connected || generation !== this.rpc.getSnapshot().generation) return;
      const parsed = conformWorkspaceObservation(result);
      if (parsed.repairedPaths.length) {
        console.warn(`Workspace ${interest.query.kind} response repaired: ${describeObservationRepairs(parsed.repairedPaths)}`);
      }
      if (!parsed.success) {
        throw new Error("Workspace query response was invalid.");
      }
      this.accept({ wire: observationWire(result), view: parsed.data });
    }, error => {
      if (!this.active(interest) || generation !== this.rpc.getSnapshot().generation) return;
      if (error instanceof WorkbenchRpcRequestInterruptedError) return;
      this.warn("Workspace query failed", error);
      this.publish(interest, { ...interest.snapshot, phase: interest.snapshot.value ? "stale" : "failed",
        failure: error instanceof Error ? error.message.slice(0, 512) : "Workspace query failed." });
    }).catch(error => {
      if (!this.active(interest) || !this.rpc.connected || generation !== this.rpc.getSnapshot().generation) return;
      this.warn("Workspace query decoding failed", error);
      this.publish(interest, { ...interest.snapshot, phase: "failed", failure: "Workspace query response was invalid." });
    });
  }

  private accept(held: HeldWorkspaceObservation) {
    let value = held.view;
    const interest = this.interests.get(value.subscriptionId);
    if (!interest || !this.rpc.connected || value.generation !== this.rpc.getSnapshot().generation) return;
    if (value.kind !== interest.query.kind) {
      this.warn("Workspace query kind mismatch", new Error("The server returned a different query kind."));
      this.rejectObservation(value.subscriptionId, value.generation);
      return;
    }
    const current = interest.held?.view;
    if (current?.generation === value.generation && current.revision >= value.revision) return;
    interest.held = held;
    const previous = interest.snapshot.value;
    if (previous?.kind === value.kind && value.phase !== "current") {
      if (value.kind === "thread" && previous.kind === "thread" && !value.data) value = { ...value, data: previous.data };
      else if (value.kind === "projectTree" && previous.kind === "projectTree" && !value.data) value = { ...value, data: previous.data };
      else if (value.kind === "projectFile" && previous.kind === "projectFile" && !value.data) value = { ...value, data: previous.data };
      else if (value.kind === "presentation" && previous.kind === "presentation" && !value.data) value = { ...value, data: previous.data };
      else if (value.kind === "appState" && previous.kind === "appState" && !value.data) value = { ...value, data: previous.data };
      else if (value.kind === "runtime" && previous.kind === "runtime" && !value.data) value = { ...value, data: previous.data };
      else if (value.kind === "daemonRuntime" && previous.kind === "daemonRuntime" && !value.data) value = { ...value, data: previous.data };
      else if (value.kind === "network" && previous.kind === "network" && !value.data) value = { ...value, data: previous.data };
    }
    for (const delta of interest.early.splice(0)) this.applyDelta(interest, delta);
    // A replayed delta already published its newer value through `accept`.
    if (interest.held === held || !interest.held) this.publish(interest, { phase: value.phase, failure: value.failure, value });
  }

  private acceptDelta(delta: WorkspaceObservationDelta) {
    const interest = this.interests.get(delta.subscriptionId);
    if (!interest || !this.rpc.connected || delta.generation !== this.rpc.getSnapshot().generation) return;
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
    let applied: HeldWorkspaceObservation;
    try {
      applied = applyWorkspaceObservationDelta(held, delta.delta, report => warnConformance(base.kind, report));
    } catch (error) {
      this.resync(interest, error instanceof Error ? error.message.slice(0, 300) : "invalid delta");
      return;
    }
    this.accept({ wire: { ...applied.wire, revision: delta.revision }, view: { ...applied.view, revision: delta.revision } });
  }

  /** A delta that does not fit means this copy diverged; a fresh subscription returns the app's current full value. */
  private resync(interest: Interest, reason: string) {
    console.warn(`Workspace ${interest.query.kind} observation resync: ${reason}`);
    if (interest.snapshot.value) this.publish(interest, { ...interest.snapshot, phase: "stale" });
    if (this.rpc.connected) this.reopen(interest);
    else interest.held = null;
  }

  private active(interest: Interest) { return !this.disposed && this.interests.get(interest.id) === interest; }

  private rejectObservation(subscriptionId: string, generation: number) {
    const interest = this.interests.get(subscriptionId);
    if (!interest || !this.rpc.connected || generation !== this.rpc.getSnapshot().generation) return;
    this.publish(interest, { ...interest.snapshot, phase: interest.snapshot.value ? "stale" : "failed",
      failure: "Workspace query update was invalid." });
    this.resync(interest, "the app published an invalid delta");
  }

  private publish(interest: Interest, snapshot: WorkspaceQuerySnapshot) {
    if (!this.active(interest) || areDeeplyEqual(interest.snapshot, snapshot)) return;
    interest.snapshot = snapshot;
    for (const listener of [...interest.listeners.values()].flatMap(owner => [...owner.callbacks])) {
      try { listener(); }
      catch (error) { this.warn("Workspace query listener failed", error); }
    }
  }

  private warn(message: string, error: unknown) {
    console.warn(message, (error instanceof Error ? error.message : "Unexpected failure.")
      .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, 512));
  }

  private notify(notification: Notification) {
    for (const listener of this.notificationListeners) {
      try { listener(notification); }
      catch (error) { this.warn("Workspace notification listener failed", error); }
    }
  }
}
