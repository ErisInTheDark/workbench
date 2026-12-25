/*
 * Exports:
 * - ReloadableNodeModuleLoader: load fresh parent-owned graph definitions.
 * - ReloadableNodeHostOptions: process-owned deadline, clock, logging, and swap ports.
 * - default ReloadableNodeHost: validate and lease dependency graphs, replace closures with owner-local recovery, diagnose stalled startup and retained generations.
 */
import { createGitignoreMatcher, type GitignoreMatcher } from "../source-pattern-matcher.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ProcessLogPort } from "../process/process-log.ts";
import type { ReloadDirtSourceState } from "./ReloadDirtController.ts";
import type {
  WorkbenchReloadScope as DaemonReloadScope,
  WorkbenchReloadScopeDescriptor as DaemonReloadScopeDescriptor,
} from "./workbench-reload.ts";
import type ReloadableNode from "./ReloadableNode.ts";
import ReloadableNodeTransition, { type ReloadableNodeTransitionDeadline } from "./ReloadableNodeTransition.ts";
import ReloadRetentionTracker from "./ReloadRetentionTracker.ts";
import type {
  ReloadableNodeBuild,
  ReloadableNodeGraph,
  ReloadableNodeHandoff,
  ReloadableNodeInstance,
  ReloadableNodeLifecycle,
} from "./ReloadableNode.ts";

interface DaemonFeatureNodeDefinition<TContext, TFeatures extends object, TNotification> {
  access: ReloadableNode<TContext, TFeatures, TNotification>["access"];
  destructive: boolean;
  create(context: TContext, build: ReloadableNodeBuild<TFeatures>): ReloadableNodeInstance<TFeatures, TNotification>;
  dependencies: readonly string[];
  description: string;
  featureKeys: readonly (keyof TFeatures)[];
  id: string;
  lifecycle: ReloadableNodeLifecycle;
  matcher: GitignoreMatcher;
  requires: readonly (keyof TFeatures)[];
  safeAll: boolean;
  scope: DaemonReloadScope;
  sourcePaths: readonly string[];
  sourcePatterns: readonly string[];
}

export interface ReloadableNodeModuleLoader<TContext, TFeatures extends object, TNotification> {
  load(): ReloadableNodeGraph<TContext, TFeatures, TNotification>;
  reload(): ReloadableNodeGraph<TContext, TFeatures, TNotification>;
}

export interface ReloadableNodeHostOptions {
  sourceExclusions?: readonly string[];
  createRuntimeDrainDeadline?: (timeoutMs: number) => ReloadableNodeTransitionDeadline;
  log?: ProcessLogPort;
  now?: () => number;
  onSwap?: (nodeIds: readonly string[]) => Promise<void> | void;
  processScopes?: readonly {
    descriptor: DaemonReloadScopeDescriptor;
    /** Non-module process inputs and entries above the process module; imports are discovered. */
    assets: string;
    sources?: "process" | "assets";
    /** Its work replaces nothing else in the process, such as a live dependency install. */
    standalone?: boolean;
  }[];
  requiredRegistrations?: readonly PropertyKey[];
  requiredScopes?: readonly DaemonReloadScope[];
  retentionLastMajorCollectionAt?: () => number;
  runtimeDrainTimeoutMs?: number;
  topologyScope?: DaemonReloadScope;
}

interface ActiveOperation {
  label: string;
  owner: string;
  startedAt: number;
}

interface DrainBatch<TContext, TFeatures extends object, TNotification> {
  nodes: readonly ActiveNode<TContext, TFeatures, TNotification>[];
  draining: boolean;
  /**
   * Operations running when the gates closed and not finished yet. Only their nested work may enter the batch, so
   * work they leave behind cannot relay admission onward and hold the drain open.
   */
  roots: Set<symbol>;
  rootWaiters: Array<() => void>;
}

interface ActiveNode<TContext, TFeatures extends object, TNotification> {
  activeOperations: Map<symbol, ActiveOperation>;
  definition: DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>;
  disposalPhase: string | null;
  drainWaiters: Array<() => void>;
  gate: {
    promise: Promise<void>;
    release(): void;
    drainBatch: DrainBatch<TContext, TFeatures, TNotification> | null;
  } | null;
  instance: ReloadableNodeInstance<TFeatures, TNotification>;
  runtimeDrainStartedAt: number | null;
  token: symbol;
  startController: AbortController;
  drainExpired: boolean;
}

interface PendingRollback {
  handoff: ReloadableNodeHandoff;
  error: Error;
}

interface Retirement<TContext, TFeatures extends object, TNotification> {
  nodes: readonly ActiveNode<TContext, TFeatures, TNotification>[];
  promise: Promise<void>;
}

const DEFAULT_RUNTIME_DRAIN_TIMEOUT_MS = 30_000;
const STARTUP_STALL_REPORT_MS = 30_000;
function formatDuration(ms: number) {
  const seconds = Math.floor(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m${seconds % 60}s` : `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

const formatMilliseconds = (ms: number) => `${ms}ms`;

function boundedLabel(value: string) {
  const normalized = value.replace(/\s+/gu, " ").trim() || "unnamed operation";
  return normalized.length > 200 ? `${normalized.slice(0, 197).trimEnd()}...` : normalized;
}

function createRuntimeDrainDeadline(timeoutMs: number): ReloadableNodeTransitionDeadline {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  return {
    cancel: () => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
    },
    expired,
  };
}

function normalizeNodeId(value: string, label: string) {
  const normalized = value.trim();
  if (!normalized || normalized !== value) throw new Error(`${label} must be a canonical non-empty value.`);
  return normalized;
}

export default class ReloadableNodeHost<TContext, TFeatures extends object, TNotification> {
  private readonly operationContext = new AsyncLocalStorage<readonly symbol[]>();
  private readonly sourceExclusions: readonly string[];
  private readonly excludedSources: GitignoreMatcher;
  private processSourcePaths: readonly string[] = [];
  // Dirt readers can run during async activation; publish only committed graph ownership.
  private sourceState: ReloadDirtSourceState;
  private readonly createDeadline: NonNullable<ReloadableNodeHostOptions["createRuntimeDrainDeadline"]>;
  private definitions = new Map<string, DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>>();
  private featureOwners = new Map<keyof TFeatures, string>();
  private hardShutdownStarted = false;
  private hardShutdownPromise: Promise<void> | null = null;
  private readonly log: ProcessLogPort;
  private readonly now: NonNullable<ReloadableNodeHostOptions["now"]>;
  private readonly onSwap: NonNullable<ReloadableNodeHostOptions["onSwap"]>;
  private readonly processScopes: NonNullable<ReloadableNodeHostOptions["processScopes"]>;
  private processSourceMatchers = new Map<DaemonReloadScope, GitignoreMatcher>();
  private readonly requiredRegistrations: readonly PropertyKey[];
  private readonly requiredScopes: readonly DaemonReloadScope[];
  private nodes = new Map<string, ActiveNode<TContext, TFeatures, TNotification>>();
  private readonly candidates = new Map<string, ActiveNode<TContext, TFeatures, TNotification>>();
  private reloadTail: Promise<void> | null = null;
  private readonly pendingRollbacks = new Map<string, PendingRollback>();
  private readonly retirements = new Set<Retirement<TContext, TFeatures, TNotification>>();
  private readonly runtimeDrainTimeoutMs: number;
  private started = false;
  private starting: Promise<void> | null = null;
  private topology: readonly DaemonReloadScope[] = [];
  private readonly topologyScope: DaemonReloadScope;
  private readonly retention: ReloadRetentionTracker;
  /** Weak, so the retention diagnostic can name holders without becoming one. */
  private readonly retiredNodes = new Set<WeakRef<ActiveNode<TContext, TFeatures, TNotification>>>();
  private readonly retiredNodeCleanup = new FinalizationRegistry<WeakRef<ActiveNode<TContext, TFeatures, TNotification>>>(
    reference => { this.retiredNodes.delete(reference); },
  );
  private readonly definitionGenerations = new WeakMap<object, number>();
  private loadedGenerations = 0;

  constructor(
    private readonly context: TContext,
    private readonly loader: ReloadableNodeModuleLoader<TContext, TFeatures, TNotification>,
    options: ReloadableNodeHostOptions = {},
  ) {
    this.sourceExclusions = ["**/node_modules/**", "**/*.test.*", ...(options.sourceExclusions ?? [])];
    this.excludedSources = createGitignoreMatcher(this.sourceExclusions.join("\n"));
    this.createDeadline = options.createRuntimeDrainDeadline ?? createRuntimeDrainDeadline;
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? Date.now;
    this.onSwap = options.onSwap ?? (() => undefined);
    this.processScopes = options.processScopes ?? [];
    this.requiredRegistrations = options.requiredRegistrations ?? [];
    this.requiredScopes = options.requiredScopes ?? [];
    this.retention = new ReloadRetentionTracker(options.retentionLastMajorCollectionAt);
    this.runtimeDrainTimeoutMs = options.runtimeDrainTimeoutMs ?? DEFAULT_RUNTIME_DRAIN_TIMEOUT_MS;
    this.topologyScope = options.topologyScope
      ?? (() => { throw new Error("A reloadable graph topology scope is required."); })();
    const loaded = loader.load();
    const graph = this.validateGraph(this.flattenGraph(loaded));
    this.admitGeneration(loaded, graph.definitions);
    this.setProcessSources(loaded.sourceMetadata?.processPaths ?? []);
    this.definitions = graph.definitions;
    this.topology = graph.topology;
    this.nodes = this.createNodes(graph.definitions, graph.topology, new Map(), new Map(), new Set(), "initial");
    this.featureOwners = this.validateFeatureOwnership(this.nodes);
    this.sourceState = this.describeSourceState();
  }

  get<TKey extends keyof TFeatures>(key: TKey) {
    return this.requireFeature(this.nodes, this.featureOwners, key);
  }

  getReloadScopeCatalog(): readonly DaemonReloadScopeDescriptor[] {
    const graph = this.topology.map((scope) => {
      const definition = this.requireNode(scope).definition;
      return Object.freeze({
        access: definition.access,
        description: definition.description,
        safeAll: definition.safeAll,
        scope: definition.scope,
        ...(definition.destructive ? { destructive: true } : {}),
      });
    });
    const scopes = [...graph.map(({ scope }) => scope), ...this.processScopes.map(({ descriptor }) => descriptor.scope)];
    return [...graph, ...this.processScopes.map(({ descriptor, standalone }) => ({
      ...descriptor,
      dependantScopes: standalone ? [] : scopes.filter(scope => scope !== descriptor.scope
        && !this.processScopes.some(item => item.descriptor.scope === scope)),
    }))];
  }

  getSourceState(): ReloadDirtSourceState {
    return this.sourceState;
  }

  isIdle() {
    return this.started && !this.starting && !this.hardShutdownStarted && !this.reloadTail
      && this.candidates.size === 0 && this.retirements.size === 0 && this.pendingRollbacks.size === 0
      && [...this.nodes.values()].every(node => node.activeOperations.size === 0
        && !node.gate && !node.instance.hasPendingWork?.());
  }

  private describeSourceState(): ReloadDirtSourceState {
    const definitions = new Map([...this.nodes].map(([scope, node]) => [scope, node.definition]));
    const topology = this.topology;
    const descriptors: Array<ReloadDirtSourceState["descriptors"][number]> = this.topology.map(scope => {
      const definition = this.requireNode(scope).definition;
      return {
        access: definition.access,
        description: definition.description,
        ...(definition.destructive ? { destructive: true } : {}),
        safeAll: definition.safeAll,
        scope,
        paths: definition.sourcePaths,
        boundaryPatterns: definition.sourcePatterns,
      };
    });
    for (const processScope of this.processScopes) descriptors.push({
      ...processScope.descriptor,
      paths: processScope.sources === "assets" ? [] : this.processSourcePaths,
      boundaryPatterns: [
        ...processScope.assets.split(/\r?\n/u).filter(Boolean),
        ...this.sourceExclusions.map(source => `!${source}`),
      ],
    });
    return {
      descriptors,
      dependantClosure: scopes => {
        const standalone = this.processScopes
          .filter(({ descriptor, standalone }) => standalone && scopes.includes(descriptor.scope))
          .map(({ descriptor }) => descriptor.scope);
        const processScopes = this.processScopes.filter(({ descriptor, standalone }) => !standalone && scopes.includes(descriptor.scope));
        if (processScopes.length) return [...topology, ...processScopes.map(({ descriptor }) => descriptor.scope), ...standalone];
        const selected = this.selectDependants(scopes.filter(scope => definitions.has(scope)), definitions);
        return [...topology.filter(scope => selected.has(scope)), ...standalone];
      },
    };
  }

  private setProcessSources(paths: readonly string[]) {
    this.processSourcePaths = [...new Set(paths)].filter(source => !this.excludedSources.matches(source)).sort();
    this.processSourceMatchers = new Map(this.processScopes.map(processScope => [
      processScope.descriptor.scope,
      createGitignoreMatcher([
        ...(processScope.sources === "assets" ? [] : this.processSourcePaths),
        processScope.assets,
        ...this.sourceExclusions.map(source => `!${source}`),
      ].join("\n")),
    ]));
  }

  getReloadScopesForPaths(paths: readonly string[]): DaemonReloadScope[] {
    const admittedPaths = paths.filter(path => !this.excludedSources.matches(path));
    const scopes = this.topology.filter((scope) => {
      const matcher = this.requireNode(scope).definition.matcher;
      return admittedPaths.some((path) => matcher.matchesPathOrDescendant(path));
    });
    for (const [scope, matcher] of this.processSourceMatchers) {
      if (admittedPaths.some(path => matcher.matchesPathOrDescendant(path))) scopes.push(scope);
    }
    return scopes;
  }

  getDependantClosure(scopes: readonly DaemonReloadScope[]) {
    const selected = this.selectDependants(scopes, this.definitions);
    return this.topology.filter((scope) => selected.has(scope));
  }

  async run<TKey extends keyof TFeatures, TResult>(
    key: TKey,
    operation: (feature: TFeatures[TKey]) => Promise<TResult> | TResult,
    label = String(key),
  ) {
    this.assertAcceptingWork();
    while (true) {
      const ownerId = this.requireFeatureOwner(key);
      await this.waitForOpenDependencyChain(ownerId);
      this.assertAcceptingWork();
      if (this.requireFeatureOwner(key) !== ownerId) continue;
      const leased = this.dependencyClosure(ownerId).map((nodeId) => this.requireNode(nodeId));
      if (leased.some((node) => !this.canEnter(node))) continue;
      const owner = this.requireNode(ownerId);
      return await this.withOperation(leased, ownerId, label, () => operation(owner.instance.registrations[key] as TFeatures[TKey]));
    }
  }

  private async withOperation<TResult>(
    leased: readonly ActiveNode<TContext, TFeatures, TNotification>[],
    owner: string,
    label: string,
    operation: () => Promise<TResult> | TResult,
  ): Promise<TResult> {
    const token = Symbol("workbench-reloadable-operation");
    const activeOperation = { label: boundedLabel(label), owner, startedAt: this.now() };
    for (const node of leased) node.activeOperations.set(token, activeOperation);
    try {
      return await this.operationContext.run(
        [...(this.operationContext.getStore() ?? []), token],
        operation,
      );
    } finally {
      for (const node of leased) {
        node.activeOperations.delete(token);
        this.resolveDrain(node);
        const batch = node.gate?.drainBatch;
        if (batch?.roots.delete(token) && batch.roots.size === 0) {
          for (const resolve of batch.rootWaiters.splice(0)) resolve();
        }
      }
    }
  }

  start() {
    this.assertAcceptingWork();
    if (this.started) return Promise.resolve();
    if (this.starting) return this.starting;
    const starting = this.startGraph();
    this.starting = starting;
    void starting.then(
      () => { if (this.starting === starting) this.starting = null; },
      () => { if (this.starting === starting) this.starting = null; },
    );
    return starting;
  }

  private async startGraph() {
    const started: ActiveNode<TContext, TFeatures, TNotification>[] = [];
    try {
      for (const nodeId of this.topology) {
        this.assertAcceptingWork();
        const node = this.requireNode(nodeId);
        started.push(node);
        await this.reportSlowStartup(`${node.definition.id}: start`, reportPhase => node.instance.start(reportPhase, node.startController.signal));
        node.startController.signal.throwIfAborted();
      }
      for (const node of started) {
        this.assertAcceptingWork();
        await this.reportSlowStartup(`${node.definition.id}: activate`, () => node.instance.activate?.());
      }
      this.assertAcceptingWork();
      this.started = true;
      for (const node of started) node.instance.afterCommit?.();
    } catch (error) {
      await this.disposeNodesAfterFailure([...started].reverse(), error, "Feature graph startup and cleanup both failed.");
    }
  }

  /**
   * Startup has no deadline: late completion is still correct. A step still running after the report delay names
   * itself and its latest phase once, so a stalled process start says where it is stuck.
   */
  private async reportSlowStartup<T>(label: string, operation: (reportPhase: (phase: string) => void) => Promise<T> | T) {
    const startedAt = this.now();
    let phase: string | null = null;
    let finished = false;
    let reported = false;
    const deadline = this.createDeadline(STARTUP_STALL_REPORT_MS);
    void deadline.expired.then(() => {
      if (finished) return;
      reported = true;
      this.log({ source: "RELOAD", subject: `startup ${label}`, status: "waiting", elapsedMs: this.now() - startedAt, detail: phase });
    });
    try {
      return await operation((detail) => { phase = boundedLabel(detail); });
    } finally {
      finished = true;
      deadline.cancel();
      if (reported) this.log({ source: "RELOAD", subject: `startup ${label}`, status: "ok", elapsedMs: this.now() - startedAt });
    }
  }

  validateReloadScopes(scopes: readonly DaemonReloadScope[]) {
    this.selectDependants(scopes, this.definitions);
  }

  async reload(scopes: readonly DaemonReloadScope[]) {
    this.assertAcceptingWork();
    const operation = (this.reloadTail ?? Promise.resolve()).then(async () => {
      this.assertAcceptingWork();
      const transition = new ReloadableNodeTransition(
        this.createDeadline(this.runtimeDrainTimeoutMs),
        this.runtimeDrainTimeoutMs,
        () => this.describeNodes([
          ...this.nodes.values(),
          ...Array.from(this.retirements).flatMap((retirement) => retirement.nodes),
        ], "Old work still in flight"),
        this.log,
        this.now,
      );
      let failed = true;
      try {
        const fresh = await transition.step("load graph", () => {
          const loaded = this.loader.reload();
          const graph = this.validateGraph(this.flattenGraph(loaded));
          this.admitGeneration(loaded, graph.definitions);
          return { ...graph, processPaths: loaded.sourceMetadata?.processPaths ?? [] };
        });
        const topologyChanged = this.hasTopologyChanged(fresh.definitions, fresh.topology);
        if (topologyChanged && !scopes.includes(this.topologyScope)) {
          throw new Error(`Reloadable node topology changed outside a ${this.topologyScope} reload. The current runtime was not changed.`);
        }
        const selected = topologyChanged
          ? this.changedTopologyClosure(fresh.definitions, scopes)
          : this.selectDependants(scopes, fresh.definitions);
        await this.retryRollbacks(selected, fresh.definitions, transition);
        if (selected.size) await this.replaceGraph(fresh.definitions, fresh.topology, selected, transition, fresh.processPaths);
        failed = false;
      } finally {
        transition.finish({ failed });
        this.reportRetention();
      }
    });
    const tail = operation.catch(() => undefined).finally(() => {
      if (this.reloadTail === tail) this.reloadTail = null;
    });
    this.reloadTail = tail;
    return await operation;
  }

  private admitGeneration(
    loaded: ReloadableNodeGraph<TContext, TFeatures, TNotification>,
    definitions: ReadonlyMap<string, DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>>,
  ) {
    const generation = this.loadedGenerations++;
    this.retention.trackGeneration(generation, loaded.retentionMarker);
    for (const definition of definitions.values()) this.definitionGenerations.set(definition, generation);
  }

  private reportRetention() {
    const used = new Set<number>();
    const mark = (definition: object) => {
      const generation = this.definitionGenerations.get(definition);
      if (generation !== undefined) used.add(generation);
    };
    for (const definition of this.definitions.values()) mark(definition);
    for (const node of this.nodes.values()) mark(node.definition);
    for (const retirement of this.retirements) for (const node of retirement.nodes) mark(node.definition);
    this.retention.retireUnusedGenerations(used);
    const report = this.retention.completeReload(this.retiredOperationLabels());
    if (report) this.log({ source: "RELOAD", subject: "retired generations", status: "warning", detail: report });
  }

  /** Work still running on retired nodes: the usual reason a retired generation stays reachable. */
  private retiredOperationLabels() {
    const nodes = [...this.retiredNodes].flatMap(reference => reference.deref() ?? []);
    return this.describeOperations(nodes, formatDuration);
  }

  /** Each running operation once, named by its owner, however many nodes it leases. */
  private describeOperations(
    nodes: Iterable<ActiveNode<TContext, TFeatures, TNotification>>,
    formatAge: (ms: number) => string,
  ) {
    const now = this.now();
    const operations = new Map<symbol, ActiveOperation>();
    for (const node of nodes) for (const [token, operation] of node.activeOperations) operations.set(token, operation);
    return [...operations.values()].map(({ label, owner, startedAt }) => `${owner}: ${label} (${formatAge(Math.max(0, now - startedAt))})`);
  }

  async observeProviderNotification(notification: TNotification, label = "provider notification") {
    if (this.hardShutdownStarted) return;
    const observerIds = this.topology.filter((nodeId) => this.requireNode(nodeId).instance.observeProviderNotification);
    for (const nodeId of observerIds) {
      await this.waitForOpenDependencyChain(nodeId);
      if (this.hardShutdownStarted) return;
      const leased = this.dependencyClosure(nodeId).map((dependencyId) => this.requireNode(dependencyId));
      await this.withOperation(leased, nodeId, label, () => this.requireNode(nodeId).instance.observeProviderNotification?.(notification));
    }
  }

  dispose() {
    return this.beginHardShutdown();
  }

  beginHardShutdown() {
    if (this.hardShutdownPromise) return this.hardShutdownPromise;
    this.hardShutdownStarted = true;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    this.hardShutdownPromise = new Promise<void>((accept, fail) => { resolve = accept; reject = fail; });
    const reason = new Error("Reloadable graph is shutting down.");
    const notified = new Set<ActiveNode<TContext, TFeatures, TNotification>>();
    const shutdowns: Promise<void>[] = [];
    const notify = (node: ActiveNode<TContext, TFeatures, TNotification>) => {
      if (notified.has(node)) return;
      notified.add(node);
      node.startController.abort(reason);
      this.openGate(node);
      for (const operation of [
        () => this.beginDrain(node),
        () => node.instance.expireRuntimeDrain?.(),
        () => node.instance.shutdown?.(),
      ]) {
        try { shutdowns.push(Promise.resolve(operation())); }
        catch (error) { shutdowns.push(Promise.reject(error)); }
      }
    };
    for (const node of this.nodes.values()) notify(node);
    for (const node of this.candidates.values()) notify(node);
    for (const retirement of this.retirements) for (const node of retirement.nodes) notify(node);
    // Observe early failures immediately, while all owners receive their stop intent.
    const early = Promise.allSettled(shutdowns);
    const starting = this.starting;
    void (async () => {
      const errors: unknown[] = [];
      if (starting) {
        try { await starting; }
        catch (error) {
          if (error !== reason) this.reportLifecycleFailure("feature graph", "startup while closing", error);
        }
      }
      await this.reloadTail;
      const earlyResults = await early;
      const earlyCount = shutdowns.length;
      const nodes = [...this.topology].reverse().map((nodeId) => this.requireNode(nodeId));
      const retirements = [...this.retirements];
      for (const node of nodes) notify(node);
      for (const retirement of retirements) for (const node of retirement.nodes) notify(node);
      for (const result of [
        ...earlyResults,
        ...await Promise.allSettled(shutdowns.slice(earlyCount)),
        ...await Promise.allSettled(retirements.map(retirement => retirement.promise)),
      ]) if (result.status === "rejected") errors.push(result.reason);
      try { await this.disposeNodes(nodes); }
      catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, "Feature graph shutdown failed.");
    })().then(resolve, reject);
    return this.hardShutdownPromise;
  }

  private async replaceGraph(
    definitions: Map<string, DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>>,
    topology: readonly DaemonReloadScope[],
    selected: ReadonlySet<string>,
    transition: ReloadableNodeTransition,
    processPaths: readonly string[],
  ) {
    const previousProcessPaths = this.processSourcePaths;
    const previousGraph = this.nodes;
    const previousDefinitions = this.definitions;
    const previousTopology = this.topology;
    const previousOwners = this.featureOwners;
    const previous = previousTopology.filter((id) => selected.has(id)).map((id) => this.requireNode(id));
    const ordered = topology.filter((id) => selected.has(id));
    const retained = new Map(previousGraph);
    const handoffs = new Map<string, ReloadableNodeHandoff>();
    const states = new Map<string, unknown>();
    for (const node of previous) {
      const id = node.definition.id;
      retained.delete(id);
      if (node.definition.lifecycle === "handoff" && !node.instance.beginHandoff) {
        throw new Error(`Reloadable node ${id} does not support reversible handoff; the current branch was not changed.`);
      }
    }
    const candidates = this.candidates;
    const activated: ActiveNode<TContext, TFeatures, TNotification>[] = [];
    try {
      for (const node of previous) {
        const id = node.definition.id;
        node.drainExpired = false;
        const rollback = this.pendingRollbacks.get(id);
        if (this.started && !rollback) states.set(id, node.instance.captureReloadState?.());
        if (rollback) {
          handoffs.set(id, rollback.handoff);
        } else if (node.definition.lifecycle === "handoff") {
          handoffs.set(id, node.instance.beginHandoff!({ isReplacing: (scope) => selected.has(scope) }));
        }
      }
      if (handoffs.size) {
        const batch: DrainBatch<TContext, TFeatures, TNotification> = {
          nodes: previous, draining: true, rootWaiters: [],
          roots: new Set(previous.flatMap(node => [...node.activeOperations.keys()])),
        };
        for (const node of previous) this.closeGate(node, batch);
        const expire = () => {
          for (const node of previous) {
            const handoff = handoffs.get(node.definition.id);
            if (handoff) this.expireDrain(node, handoff);
          }
        };
        try {
          await transition.drain("feature graph: drain", async () => {
            await Promise.all([
              this.waitForRoots(batch),
              ...[...handoffs.values()].map((handoff) => handoff.waitForIdle()),
            ]);
            // Anything still leasing the batch was left behind by roots that never awaited it.
            const detached = this.describeOperations(previous, formatMilliseconds);
            if (!batch.draining || !detached.length) return;
            this.log({
              source: "RELOAD", subject: "drain", status: "retired", detail: `work its admitting operations left running: ${detached.join(", ")}`,
            });
            expire();
          }, expire);
        } finally {
          batch.draining = false;
        }
        for (const node of [...previous].reverse()) {
          const id = node.definition.id;
          const handoff = handoffs.get(id);
          if (handoff) {
            const repairing = this.pendingRollbacks.has(id);
            states.set(id, await transition.step(`${id}: ${repairing ? "retry detach" : "detach"}`, () =>
              repairing ? handoff.retryDetach!() : handoff.detach()));
          }
        }
      }
      this.assertAcceptingWork();
      this.createNodes(definitions, ordered, retained, states, selected, "replacement", candidates);
      if (this.started) {
        for (const id of ordered) {
          const node = candidates.get(id)!;
          await transition.step(`${id}: start`, (reportPhase) => node.instance.start(reportPhase, node.startController.signal));
          this.assertAcceptingWork();
        }
      }
      const nextGraph = new Map([...retained, ...candidates]);
      const nextOwners = this.validateFeatureOwnership(nextGraph);
      for (const node of candidates.values()) this.closeGate(node);
      this.nodes = nextGraph;
      this.definitions = definitions;
      this.topology = topology;
      this.featureOwners = nextOwners;
      this.setProcessSources([...this.processSourcePaths, ...processPaths]);
      for (const id of ordered) {
        const node = candidates.get(id)!;
        activated.push(node);
        await transition.step(`${id}: activate`, () => node.instance.activate?.());
        this.assertAcceptingWork();
      }
      this.sourceState = this.describeSourceState();
    } catch (error) {
      this.nodes = previousGraph;
      this.setProcessSources(previousProcessPaths);
      this.definitions = previousDefinitions;
      this.topology = previousTopology;
      this.featureOwners = previousOwners;
      for (const node of candidates.values()) node.startController.abort(error);
      const failures: unknown[] = [error];
      for (const node of activated.reverse()) {
        try { await transition.step(`${node.definition.id}: deactivate`, () => node.instance.deactivate?.()); }
        catch (failure) { failures.push(failure); }
      }
      for (const node of [...candidates.values()].reverse()) {
        try { await transition.step(`${node.definition.id}: discard`, (reportPhase) => node.instance.dispose(reportPhase)); }
        catch (failure) { failures.push(failure); }
        this.openGate(node);
      }
      for (const [id, handoff] of handoffs) {
        try {
          await transition.step(`${id}: resume`, () => handoff.resume());
          this.pendingRollbacks.delete(id);
        }
        catch (failure) {
          failures.push(failure);
          this.pendingRollbacks.set(id, {
            handoff,
            error: new Error(`Reloadable owner ${id} is unavailable after failed rollback.`, { cause: failure }),
          });
        }
      }
      const failure = failures.length === 1 ? error : new AggregateError(failures, "Branch replacement failed during rollback.");
      for (const node of previous) this.openGate(node);
      candidates.clear();
      throw failure;
    }
    for (const node of previous) this.pendingRollbacks.delete(node.definition.id);
    for (const node of [...previous, ...candidates.values()]) this.openGate(node);
    for (const node of candidates.values()) {
      try { node.instance.afterCommit?.(); }
      catch (error) { this.reportLifecycleFailure(node.definition.id, "post-commit startup", error); }
    }
    candidates.clear();
    try { await this.onSwap(ordered); }
    catch (error) { this.reportLifecycleFailure("feature graph", "swap notification", error); }
    await this.retireNodes([...previous].reverse(), handoffs, transition);
  }

  private async retryRollbacks(
    selected: ReadonlySet<string>,
    freshDefinitions: ReadonlyMap<string, DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>>,
    transition: ReloadableNodeTransition,
  ) {
    for (const id of selected) {
      const dependencies = new Set([
        ...this.dependencyClosure(id),
        ...this.dependencyClosure(id, new Set(), freshDefinitions),
      ]);
      for (const dependency of dependencies) {
        if (!selected.has(dependency) && this.pendingRollbacks.has(dependency)) {
          throw new Error(`Reload ${dependency} to recover its unavailable resources before reloading ${id}.`);
        }
      }
    }
    const failures: Error[] = [];
    for (const [id, rollback] of this.pendingRollbacks) {
      if (!selected.has(id) || rollback.handoff.retryDetach) continue;
      try {
        await transition.step(`${id}: retry rollback`, () => rollback.handoff.resume());
        this.pendingRollbacks.delete(id);
      } catch (error) {
        rollback.error = new Error(`Retained owner ${id} is still unavailable.`, { cause: error });
        failures.push(rollback.error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Retained branch resources are still unavailable.");
  }

  private reportLifecycleFailure(scope: string, phase: string, error: unknown) {
    this.log({ source: "RELOAD", subject: `${scope} ${phase}`, status: "failed", error });
  }

  private createNodes(
    definitions: ReadonlyMap<string, DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>>,
    ordered: readonly string[],
    dependencies: ReadonlyMap<string, ActiveNode<TContext, TFeatures, TNotification>>,
    handoffStates: ReadonlyMap<string, unknown>,
    selected: ReadonlySet<string>,
    mode: ReloadableNodeBuild<TFeatures>["mode"],
    created = new Map<string, ActiveNode<TContext, TFeatures, TNotification>>(),
  ) {
    for (const nodeId of ordered) {
      const definition = definitions.get(nodeId)!;
      const token = Symbol(`workbench-feature-node:${nodeId}`);
      const parents = this.parentView(nodeId, definition, created, dependencies);
      const instance = definition.create(this.context, this.createBuild(
        nodeId, definition, parents, token, handoffStates.get(nodeId), selected, mode,
      ));
      created.set(nodeId, {
        activeOperations: new Map(), definition, disposalPhase: null, drainWaiters: [], gate: null,
        instance, runtimeDrainStartedAt: null, token, startController: new AbortController(), drainExpired: false,
      });
      const actualKeys = Object.keys(instance.registrations) as (keyof TFeatures)[];
      if (actualKeys.length !== definition.featureKeys.length || actualKeys.some((key) => !definition.featureKeys.includes(key))) {
        throw new Error(`Feature node ${nodeId} did not create exactly its declared feature keys.`);
      }
    }
    return created;
  }

  /** A node may read only its direct parents, so its view holds nothing a sibling reload could leave behind. */
  private parentView(
    nodeId: string,
    definition: DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>,
    created: ReadonlyMap<string, ActiveNode<TContext, TFeatures, TNotification>>,
    retained: ReadonlyMap<string, ActiveNode<TContext, TFeatures, TNotification>>,
  ) {
    const parents = new Map<string, ActiveNode<TContext, TFeatures, TNotification>>();
    for (const parentId of definition.dependencies) {
      const parent = created.get(parentId) ?? retained.get(parentId);
      if (!parent) throw new Error(`Reloadable node ${nodeId} was created before its parent ${parentId}.`);
      parents.set(parentId, parent);
    }
    return parents;
  }

  /**
   * Build tools live as long as the node. Keeping them in their own scope means their closures can only
   * capture this node's parent view and identity, never graph-wide maps from the caller.
   */
  private createBuild(
    nodeId: string,
    definition: DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>,
    parents: ReadonlyMap<string, ActiveNode<TContext, TFeatures, TNotification>>,
    token: symbol,
    handoffState: unknown,
    selected: ReadonlySet<string>,
    mode: ReloadableNodeBuild<TFeatures>["mode"],
  ): ReloadableNodeBuild<TFeatures> {
    return {
      getSourceState: () => this.getSourceState(),
      get: <TKey extends keyof TFeatures>(key: TKey) => {
        if (!definition.requires.includes(key)) throw new Error(`Reloadable node ${nodeId} read undeclared parent registration ${String(key)}.`);
        return this.requireFeature(parents, this.validateFeatureOwnership(parents), key);
      },
      run: (key, operation, label) => this.run(key, operation, label),
      handoffState,
      isReplacing: (candidateId) => selected.has(candidateId),
      lease: { isCurrent: () => !this.hardShutdownStarted && this.nodes.get(nodeId)?.token === token
        && this.dependencyClosure(nodeId).every(id => !this.isUnavailable(id)) },
      mode,
    };
  }

  private flattenGraph(graph: ReloadableNodeGraph<TContext, TFeatures, TNotification>) {
    if (!graph.roots.length) throw new Error("At least one reloadable root node is required.");
    const nodes = new Map<string, ReloadableNode<TContext, TFeatures, TNotification>>();
    const parents = new Map<string, Set<string>>();
    const visit = (node: ReloadableNode<TContext, TFeatures, TNotification>, parentScope: string | null) => {
      const scope = normalizeNodeId(node.scope, "Reloadable node scope");
      const existing = nodes.get(scope);
      if (existing && existing !== node) {
        throw new Error(`Reloadable scope ${scope} is represented by different child node objects.`);
      }
      nodes.set(scope, node);
      if (parentScope) {
        const nodeParents = parents.get(scope) ?? new Set<string>();
        nodeParents.add(parentScope);
        parents.set(scope, nodeParents);
      }
      if (existing) return;
      for (const child of node.children) visit(child, scope);
    };
    for (const root of graph.roots) visit(root, null);
    return [...nodes.values()].map((node): DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification> => {
      const sourcePaths = [...new Set([
        ...(graph.sourceMetadata?.pathsByScope.get(node.scope) ?? []),
        ...(node.scope === this.topologyScope ? graph.sourceMetadata?.topologyPaths ?? [] : []),
      ])].filter(source => !this.excludedSources.matches(source)).sort();
      const sourcePatterns = [
        ...node.assets.split(/\r?\n/u).filter(Boolean),
        ...this.sourceExclusions.map(source => `!${source}`),
      ];
      return {
        access: node.access,
        destructive: node.destructive,
        create: node.create,
        dependencies: [...(parents.get(node.scope) ?? [])],
        description: node.description,
        featureKeys: node.provides,
        id: node.scope,
        lifecycle: node.lifecycle,
        matcher: createGitignoreMatcher([...sourcePaths, ...sourcePatterns].join("\n")),
        requires: node.requires,
        safeAll: node.safeAll,
        scope: node.scope,
        sourcePaths,
        sourcePatterns,
      };
    });
  }

  private validateGraph(definitions: readonly DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>[]) {
    if (!definitions.length) throw new Error("At least one reloadable feature node is required.");
    const byId = new Map<string, DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>>();
    for (const definition of definitions) {
      const id = normalizeNodeId(definition.id, "Feature node id");
      normalizeNodeId(definition.scope, `Feature node ${id} scope`);
      if (byId.has(id)) throw new Error(`Feature node ${id} is registered more than once.`);
      if (new Set(definition.dependencies).size !== definition.dependencies.length) throw new Error(`Feature node ${id} has duplicate dependencies.`);
      if (new Set(definition.featureKeys).size !== definition.featureKeys.length) throw new Error(`Feature node ${id} has duplicate feature keys.`);
      if (new Set(definition.requires).size !== definition.requires.length) throw new Error(`Feature node ${id} has duplicate required registrations.`);
      if (definition.safeAll && definition.access !== "agent") throw new Error(`Feature node ${id} cannot be included in safe all with ${definition.access} access.`);
      byId.set(id, definition);
    }
    for (const scope of this.requiredScopes) {
      if (!byId.has(scope)) throw new Error(`Reloadable topology is missing process-required scope ${scope}.`);
    }
    const providedKeys = new Map<keyof TFeatures, string>();
    for (const definition of byId.values()) {
      for (const key of definition.featureKeys) {
        const owner = providedKeys.get(key);
        if (owner) throw new Error(`Reloadable registration ${String(key)} is declared by both ${owner} and ${definition.id}.`);
        providedKeys.set(key, definition.id);
      }
    }
    for (const key of this.requiredRegistrations) {
      if (!providedKeys.has(key as keyof TFeatures)) throw new Error(`Reloadable topology is missing process-required registration ${String(key)}.`);
    }
    for (const definition of byId.values()) {
      for (const dependency of definition.dependencies) {
        if (!byId.has(dependency)) throw new Error(`Feature node ${definition.id} depends on unknown node ${dependency}.`);
        if (dependency === definition.id) throw new Error(`Feature node ${definition.id} cannot depend on itself.`);
      }
      const parentKeys = new Set(definition.dependencies.flatMap((dependency) => byId.get(dependency)!.featureKeys));
      for (const key of definition.requires) {
        if (!parentKeys.has(key)) throw new Error(`Feature node ${definition.id} requires ${String(key)} without a direct parent provider.`);
      }
    }
    const topology: DaemonReloadScope[] = [];
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (nodeId: string, path: readonly string[]) => {
      if (visiting.has(nodeId)) throw new Error(`Feature graph cycle: ${[...path, nodeId].join(" -> ")}.`);
      if (visited.has(nodeId)) return;
      visiting.add(nodeId);
      for (const dependency of byId.get(nodeId)!.dependencies) visit(dependency, [...path, nodeId]);
      visiting.delete(nodeId);
      visited.add(nodeId);
      topology.push(byId.get(nodeId)!.scope);
    };
    for (const nodeId of byId.keys()) visit(nodeId, []);
    return { definitions: byId, topology };
  }

  private hasTopologyChanged(
    definitions: ReadonlyMap<string, DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>>,
    topology: readonly DaemonReloadScope[],
  ) {
    if (topology.length !== this.topology.length || topology.some((scope) => !this.definitions.has(scope))) return true;
    return topology.some((scope) => this.nodeTopologySignature(this.definitions.get(scope)!) !== this.nodeTopologySignature(definitions.get(scope)!));
  }

  private changedTopologyClosure(
    definitions: ReadonlyMap<string, DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>>,
    scopes: readonly DaemonReloadScope[],
  ) {
    const selected = new Set<string>();
    const requested = new Set(scopes);
    for (const definition of [...this.definitions.values(), ...definitions.values()]) {
      if (requested.has(definition.scope)) selected.add(definition.scope);
    }
    for (const scope of new Set([...this.definitions.keys(), ...definitions.keys()])) {
      const previous = this.definitions.get(scope);
      const candidate = definitions.get(scope);
      if (!previous || !candidate || this.nodeTopologySignature(previous) !== this.nodeTopologySignature(candidate)) selected.add(scope);
    }
    const expand = (source: ReadonlyMap<string, DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>>) => {
      let changed = true;
      while (changed) {
        changed = false;
        for (const definition of source.values()) {
          if (!selected.has(definition.scope) && definition.dependencies.some((parent) => selected.has(parent))) {
            selected.add(definition.scope);
            changed = true;
          }
        }
      }
    };
    expand(this.definitions);
    expand(definitions);
    return selected;
  }

  private nodeTopologySignature(definition: DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>) {
    return [
      definition.scope,
      definition.lifecycle,
      definition.access,
      String(definition.safeAll),
      definition.dependencies.join("\0"),
      definition.featureKeys.map(String).join("\0"),
      definition.requires.map(String).join("\0"),
    ].join("\x01");
  }

  private selectDependants(
    scopes: readonly DaemonReloadScope[],
    definitions: ReadonlyMap<string, DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>>,
  ) {
    const requested = new Set(scopes);
    const selected = new Set<string>();
    for (const definition of definitions.values()) if (requested.delete(definition.scope)) selected.add(definition.id);
    const unknown = requested.values().next().value as string | undefined;
    if (unknown) throw new Error(`Unknown reloadable feature scope: ${unknown}.`);
    let changed = true;
    while (changed) {
      changed = false;
      for (const definition of definitions.values()) {
        if (!selected.has(definition.id) && definition.dependencies.some((dependency) => selected.has(dependency))) {
          selected.add(definition.id);
          changed = true;
        }
      }
    }
    return selected;
  }

  private validateFeatureOwnership(nodes: ReadonlyMap<string, ActiveNode<TContext, TFeatures, TNotification>>) {
    const owners = new Map<keyof TFeatures, string>();
    for (const [nodeId, node] of nodes) {
      for (const key of node.definition.featureKeys) {
        const owner = owners.get(key);
        if (owner) throw new Error(`Feature key ${String(key)} is owned by both ${owner} and ${nodeId}.`);
        owners.set(key, nodeId);
      }
    }
    return owners;
  }

  private dependencyClosure(
    nodeId: string,
    result = new Set<string>(),
    definitions: ReadonlyMap<string, DaemonFeatureNodeDefinition<TContext, TFeatures, TNotification>> = this.definitions,
  ) {
    if (result.has(nodeId)) return [...result];
    result.add(nodeId);
    for (const dependency of definitions.get(nodeId)?.dependencies ?? []) this.dependencyClosure(dependency, result, definitions);
    return [...result];
  }

  private requireNode(nodeId: string) {
    const node = this.nodes.get(nodeId);
    if (!node) throw new Error(`Feature node ${nodeId} is unavailable.`);
    return node;
  }

  private requireFeatureOwner(key: keyof TFeatures) {
    const owner = this.featureOwners.get(key);
    if (!owner) throw new Error(`Feature ${String(key)} has no registered owner.`);
    return owner;
  }

  private requireFeature<TKey extends keyof TFeatures>(
    nodes: ReadonlyMap<string, ActiveNode<TContext, TFeatures, TNotification>>,
    owners: ReadonlyMap<keyof TFeatures, string>,
    key: TKey,
  ) {
    const ownerId = owners.get(key);
    const value = ownerId ? nodes.get(ownerId)?.instance.registrations[key] : undefined;
    if (value === undefined) throw new Error(`Feature ${String(key)} is unavailable.`);
    return value as TFeatures[TKey];
  }

  private assertAcceptingWork() {
    if (this.hardShutdownStarted) throw new Error("The reloadable feature graph is hard shutting down; new work is unavailable.");
  }

  private isUnavailable(nodeId: string) {
    return this.pendingRollbacks.get(nodeId)?.error ?? null;
  }

  private async waitForOpenDependencyChain(nodeId: string) {
    for (const dependencyId of this.dependencyClosure(nodeId)) {
      const failure = this.isUnavailable(dependencyId);
      if (failure) throw failure;
      const node = this.nodes.get(dependencyId);
      // The caller must resolve the current owner/chain again after a topology swap.
      if (!node) return;
      const gate = node.gate;
      if (gate && !this.canEnter(node)) await gate.promise;
      const currentFailure = this.isUnavailable(dependencyId);
      if (currentFailure) throw currentFailure;
    }
  }

  private canEnter(node: ActiveNode<TContext, TFeatures, TNotification>) {
    if (!node.gate) return true;
    const batch = node.gate.drainBatch;
    if (!batch?.draining) return false;
    return this.operationContext.getStore()?.some(token => batch.roots.has(token)) ?? false;
  }

  private closeGate(
    node: ActiveNode<TContext, TFeatures, TNotification>,
    drainBatch: DrainBatch<TContext, TFeatures, TNotification> | null = null,
  ) {
    if (node.gate) return;
    let release!: () => void;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    node.gate = { promise, release, drainBatch };
  }

  private openGate(node: ActiveNode<TContext, TFeatures, TNotification>) {
    node.gate?.release();
    node.gate = null;
  }

  private resolveDrain(node: ActiveNode<TContext, TFeatures, TNotification>) {
    if (node.activeOperations.size !== 0) return;
    for (const resolve of node.drainWaiters.splice(0)) resolve();
  }

  private beginDrain(node: ActiveNode<TContext, TFeatures, TNotification>) {
    if (node.runtimeDrainStartedAt !== null) return;
    node.runtimeDrainStartedAt = this.now();
    node.instance.beginRuntimeDrain?.();
  }

  private async waitForRoots(batch: DrainBatch<TContext, TFeatures, TNotification>) {
    if (batch.roots.size === 0) return;
    await new Promise<void>((resolve) => batch.rootWaiters.push(resolve));
  }

  private async waitForDrain(node: ActiveNode<TContext, TFeatures, TNotification>) {
    if (node.activeOperations.size === 0) return;
    await new Promise<void>((resolve) => node.drainWaiters.push(resolve));
  }

  private expireDrain(node: ActiveNode<TContext, TFeatures, TNotification>, handoff?: ReloadableNodeHandoff) {
    if (node.drainExpired) return;
    if (handoff) handoff.expire();
    else node.instance.expireRuntimeDrain?.();
    node.drainExpired = true;
  }

  private async retireNodes(
    nodes: readonly ActiveNode<TContext, TFeatures, TNotification>[],
    handoffs: ReadonlyMap<string, ReloadableNodeHandoff>,
    transition: ReloadableNodeTransition,
  ) {
    for (const node of nodes) {
        node.startController.abort(new Error("Reloadable node was retired."));
        try { this.beginDrain(node); }
        catch (error) { this.reportLifecycleFailure(node.definition.id, "begin retirement", error); }
    }
    const expire = () => {
        for (const node of nodes) {
          try { this.expireDrain(node, handoffs.get(node.definition.id)); }
          catch (error) { this.reportLifecycleFailure(node.definition.id, "expire retirement", error); }
        }
    };
    try {
        await transition.drain("feature graph: drain", async () => {
          await Promise.all(nodes.map((node) => this.waitForDrain(node)));
        }, expire);
    } catch (error) {
        this.reportLifecycleFailure("feature graph", "retirement drain", error);
        expire();
    }
    const retirement: Retirement<TContext, TFeatures, TNotification> = { nodes, promise: Promise.resolve() };
    retirement.promise = (async () => {
      const errors: unknown[] = [];
      for (const node of nodes) {
        const id = node.definition.id;
        const handoff = handoffs.get(id);
        node.disposalPhase = "retirement";
        try {
          if (handoff) await handoff.commit();
          else await node.instance.dispose((phase) => {
              node.disposalPhase = boundedLabel(phase);
            });
        } catch (error) {
          this.reportLifecycleFailure(id, "retirement", error);
          errors.push(error);
        }
        finally { node.disposalPhase = null; }
      }
      if (errors.length) throw new AggregateError(errors, "Retired node cleanup failed.");
    })();
    this.retirements.add(retirement);
    // Cleanup runs node by node, so one stuck disposal silently keeps every later retired node alive.
    const stalled = this.createDeadline(this.runtimeDrainTimeoutMs);
    let settled = false;
    void stalled.expired.then(() => {
      if (!settled) {
        this.log({
          source: "RELOAD", subject: "retired node cleanup", status: "pending", elapsedMs: this.runtimeDrainTimeoutMs,
          detail: this.describeNodes(nodes, "Still running"),
        });
      }
    });
    void retirement.promise.finally(() => {
      settled = true;
      stalled.cancel();
    }).catch(() => undefined);
    void retirement.promise.then(
      () => {
        this.retirements.delete(retirement);
        for (const node of nodes) {
          this.retention.trackRetiredNode(node.definition.id, this.definitionGenerations.get(node.definition) ?? -1, node.instance);
          const reference = new WeakRef(node);
          this.retiredNodes.add(reference);
          this.retiredNodeCleanup.register(node, reference);
        }
      },
      () => { /* Failed owners stay retained for terminal shutdown and diagnostics. */ },
    );
  }

  private async disposeNodes(nodes: readonly ActiveNode<TContext, TFeatures, TNotification>[]) {
    const errors: unknown[] = [];
    for (const node of nodes) {
      node.startController.abort(new Error("Reloadable node was disposed."));
      node.disposalPhase = "feature node disposal";
      try {
        await node.instance.dispose((phase) => {
          node.disposalPhase = boundedLabel(phase);
        });
      } catch (error) {
        errors.push(error);
      } finally {
        node.disposalPhase = null;
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "Multiple feature nodes failed to dispose.");
  }

  private async disposeNodesAfterFailure(
    nodes: readonly ActiveNode<TContext, TFeatures, TNotification>[],
    failure: unknown,
    message: string,
  ): Promise<never> {
    try {
      await this.disposeNodes(nodes);
    } catch (disposeError) {
      throw new AggregateError([failure, disposeError], message, { cause: disposeError });
    }
    throw failure;
  }

  private describeNodes(nodes: readonly ActiveNode<TContext, TFeatures, TNotification>[], prefix: string) {
    const pending = this.describeOperations(nodes, formatMilliseconds);
    for (const node of nodes) {
      if (node.disposalPhase) pending.push(`${node.definition.id}: ${node.disposalPhase}`);
      for (const context of node.instance.listRuntimeDrainPending?.() ?? []) pending.push(`${node.definition.id}: ${boundedLabel(context.label)} (${Math.max(0, context.ageMs)}ms runtime context)`);
    }
    return `${prefix}: ${pending.length ? pending.join(", ") : "no details"}.`;
  }
}
