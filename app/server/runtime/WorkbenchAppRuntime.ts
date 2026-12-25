/*
 * Exports:
 * - WorkbenchAppRuntimeOptions: process-owned compiler, database, logging, and port configuration.
 * - default WorkbenchAppRuntime: own the stable graph host, runtime facts, the relayed launch URL and mode, reload operation wiring and its busy reason,
 *   and the process-lifetime vis origin listener.
 */
import { createRequire } from "node:module";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";

import HttpServer, { type HttpServerAddress } from "workbench-shared/http/HttpServer";
import ReloadableNodeHost from "workbench-shared/reload/ReloadableNodeHost";
import { createReloadableNodeModuleLoader } from "workbench-shared/reload/reloadable-node-loader";
import type WorkbenchProcessLogger from "workbench-shared/process/WorkbenchProcessLogger";
import resolveWorkbenchDataRoot from "workbench-shared/workbench-data-root";
import type { WorkbenchReloadDirtSnapshot } from "workbench-shared/reload/workbench-reload";

import type { WorkbenchAppPortControl } from "../WorkbenchApp.ts";
import type WorkbenchFrontendCompiler from "../WorkbenchFrontendCompiler.ts";
import type WorkbenchAppStateRepository from "../state/WorkbenchAppStateRepository.ts";
import type { AppProcessContext } from "./app-process-context.ts";
import type { AppRuntimeObjects } from "./app-runtime-objects.ts";
import { projectWorkbenchAppRuntimeSnapshot } from "./workbench-app-runtime-snapshot.ts";
import type WorkbenchDaemonSource from "../workspace/WorkbenchDaemonSource";
import type { WorkbenchNetworkLaunch } from "../network/WorkbenchNetworkController.ts";

const requiredRegistrations = [
  "compiler", "database", "http", "logger", "network", "reloadController", "reloadDirt", "reloadOrchestrator", "state", "topology",
] as const satisfies readonly (keyof AppRuntimeObjects)[];

export interface WorkbenchAppRuntimeOptions {
  appPort: WorkbenchAppPortControl;
  /** The app process's busy lease; omitted runtimes publish none. */
  busy?: AppProcessContext["busy"];
  createCompiler?: (logger: WorkbenchProcessLogger, readReactDevelopmentMode: () => boolean) => WorkbenchFrontendCompiler;
  createDatabase: (Repository: typeof WorkbenchAppStateRepository) => WorkbenchAppStateRepository;
  createNetwork?: AppProcessContext["createNetwork"];
  daemonEndpointPath?: string;
  logger: WorkbenchProcessLogger;
  outputDirectoryPath: string;
  repositoryRootPath: string;
  requestProcessRestart?: () => Promise<void> | void;
}

export default class WorkbenchAppRuntime {
  private appliedReactDevelopmentMode: boolean | null = null;
  private readonly host: ReloadableNodeHost<AppProcessContext, AppRuntimeObjects, never>;
  private readonly runtimeListeners = new Set<() => void>();
  private runtimeSourceUnsubscribers: Array<() => void> = [];
  private lastHostDirt: WorkbenchReloadDirtSnapshot | null = null;
  private lastRequestedReactDevelopmentMode = false;
  private runtimeSourcesReady = false;
  private readonly controlListeners = new Set<() => void>();
  private readonly launchListeners = new Set<() => void>();
  /** Last resolved launch; graph swaps and still-starting networking keep it rather than falling back to unknown. */
  private launch: WorkbenchNetworkLaunch | null = null;
  private controlSourceUnsubscribers: Array<() => void> = [];
  private controlDaemonId: string | null = null;
  private controlObservations: {
    runtime: ReturnType<WorkbenchDaemonSource["observe"]>;
    update: ReturnType<WorkbenchDaemonSource["observe"]>;
  } | null = null;

  /**
   * The vis origin's listener lives with the process, not a reload generation: its port is part of every open frame's
   * origin, so a reload must not move it. Each request still runs in the current generation's router.
   */
  private readonly visServer: HttpServer;
  private visAddress: HttpServerAddress | null = null;

  constructor(private readonly options: WorkbenchAppRuntimeOptions) {
    let host!: ReloadableNodeHost<AppProcessContext, AppRuntimeObjects, never>;
    const busy = options.busy ?? { hold: () => {} };
    this.visServer = new HttpServer({
      hostname: "127.0.0.1",
      handleRequest: async (request, response) => await host.run("http", router => router.handleVis(request, response),
        `app vis: ${request.method ?? "UNKNOWN"}`),
      onError: error => options.logger.log("app", { source: "VIS", subject: "http", status: "failed", error }),
    });
    const context: AppProcessContext = {
      visPort: () => this.visAddress?.port ?? null,
      visOrigin: () => this.visAddress?.url ?? null,
      busy,
      daemonEndpointPath: options.daemonEndpointPath ?? path.join(resolveWorkbenchDataRoot(), "daemon", "runtime.json"),
      appPort: options.appPort,
      captureReactDevelopmentMode: readRequested => {
        this.appliedReactDevelopmentMode ??= readRequested();
        return this.appliedReactDevelopmentMode;
      },
      createCompiler: options.createCompiler,
      createDatabase: options.createDatabase,
      createNetwork: options.createNetwork,
      executeReloadScopes: async (scopes) => {
        const previous = host.get("reloadController");
        const applied = host.getDependantClosure(scopes);
        busy.hold("reloading", "app reloading");
        try {
          await host.reload(scopes);
          const current = host.get("reloadController");
          if (current !== previous) current.completeTransferredBatchIfPresent(applied);
          return applied;
        } catch (error) {
          const current = host.get("reloadController");
          if (current !== previous) current.failTransferredBatch(error);
          throw error;
        } finally {
          busy.hold("reloading", null);
        }
      },
      runRuntimeObject: (key, operation) => host.run(key, operation, `app reload orchestration: ${String(key)}`),
      admitAppReload: (scopes, installOptions) => {
        if (!scopes.includes("client:process") && !scopes.includes("client:install")) host.validateReloadScopes(scopes);
        return host.get("reloadController").admit(scopes, options.requestProcessRestart, installOptions);
      },
      reloadOperations: {
        read: () => host.get("reloadOrchestrator").read(),
        subscribe: listener => host.get("reloadOrchestrator").subscribe(listener),
        admitReloadAll: daemonId => host.get("reloadOrchestrator").admitReloadAll(daemonId),
        admitReloadScopes: (daemonId, scopes) => host.get("reloadOrchestrator").admitReloadScopes(daemonId, scopes),
        admitPull: (daemonId, reload) => host.get("reloadOrchestrator").admitPull(daemonId, reload),
      },
      readControlDaemonFacts: () => {
        const observations = this.controlObservations;
        // A plain GET can reuse facts already held by browser observers. Streams
        // retain these interests until close and rebind them after graph swaps.
        const source = observations ? null : host.get("sources").attached;
        const runtime = observations?.runtime ?? source?.observe({ kind: "runtime" }, () => {});
        const update = observations?.update ?? source?.observe({ kind: "update" }, () => {});
        try {
          const runtimeValue = runtime?.getSnapshot().value;
          const updateValue = update?.getSnapshot().value;
          return {
            dirt: runtimeValue?.kind === "runtime" ? runtimeValue.data : null,
            update: updateValue?.kind === "update" ? updateValue.data : null,
          };
        } finally {
          if (!observations) { runtime?.release(); update?.release(); }
        }
      },
      isLocalDaemon: daemonId => host.get("sources").attached?.id === daemonId,
      outputDirectoryPath: options.outputDirectoryPath,
      processLogger: options.logger,
      readAppRuntimeSnapshot: () => this.readRuntimeSnapshot(),
      readAppliedReactDevelopmentMode: () => {
        if (this.appliedReactDevelopmentMode === null) {
          throw new Error("Workbench frontend mode is unavailable before compiler startup.");
        }
        return this.appliedReactDevelopmentMode;
      },
      repositoryRootPath: options.repositoryRootPath,
      supportsAppWebSockets: true,
      subscribeAppRuntimeChanges: listener => {
        this.runtimeListeners.add(listener);
        return () => { this.runtimeListeners.delete(listener); };
      },
    };
    const require = createRequire(import.meta.url);
    const loader = createReloadableNodeModuleLoader<AppProcessContext, AppRuntimeObjects, never>(
      require,
      "./app-root-node.ts",
      {
        repoRoot: options.repositoryRootPath,
        processModule: require.cache[require.resolve("../WorkbenchAppProcess.ts")],
      },
    );
    host = new ReloadableNodeHost(context, loader, {
      sourceExclusions: ["app/client/**"],
      log: entry => options.logger.log("app", entry),
      onSwap: (scopes) => {
        options.logger.log("app", { source: "RELOAD", subject: "app nodes", status: "reloaded", detail: scopes.join(", ") });
        if (this.runtimeSourcesReady) {
          this.bindRuntimeSources();
          this.publishRuntimeChange();
        }
      },
      processScopes: [{
        descriptor: {
          access: "operator",
          description: "Restart the Workbench app and tray. Host and daemon keep running.",
          destructive: true,
          safeAll: false,
          scope: "client:process",
        },
        assets: [
          "app/package.json",
          "app/tsconfig.json",
          "app/server/index.ts",
          "app/server/launch.mjs",
          "scripts/installation/update-repair.mjs",
          "scripts/installation/update-journal.mjs",
          "/package.json",
          "shared/package.json",
          "app/tray/**",
          "!app/tray/target/**",
        ].join("\n"),
      }, {
        descriptor: {
          access: "operator",
          description: "Install changed dependencies while Workbench runs; processes then reload what changed under them. A failed install escalates to stopping everything.",
          destructive: true,
          safeAll: false,
          scope: "client:install",
        },
        // Dirt comes from installed-versus-wanted lockfile drift, declared by AppRuntimeNode.
        assets: "",
        sources: "assets",
        standalone: true,
      }],
      requiredRegistrations,
      requiredScopes: ["client:topology"],
      topologyScope: "client:topology",
    });
    this.host = host;
  }

  get outputDirectoryPath() {
    return this.options.outputDirectoryPath;
  }

  readControlRuntime() {
    if (!this.runtimeSourcesReady) return null;
    return this.host.get("reloadOrchestrator").readControlRuntime();
  }

  subscribeControlRuntime(listener: () => void) {
    this.controlListeners.add(listener);
    if (this.controlListeners.size === 1 && this.runtimeSourcesReady) this.bindControlSources();
    return () => {
      this.controlListeners.delete(listener);
      if (!this.controlListeners.size) this.releaseControlSources();
    };
  }

  readLaunch() {
    return this.launch;
  }

  subscribeLaunch(listener: () => void) {
    this.launchListeners.add(listener);
    return () => { this.launchListeners.delete(listener); };
  }

  private refreshLaunch() {
    const next = this.host.get("network").launch();
    if (next === null || areDeeplyEqual(next, this.launch)) return;
    this.launch = next;
    for (const listener of this.launchListeners) {
      try { listener(); }
      catch (error) {
        this.options.logger.log("app", { source: "APP", subject: "launch URL notice", status: "failed", error });
      }
    }
  }

  private releaseControlSources() {
    for (const unsubscribe of this.controlSourceUnsubscribers) unsubscribe();
    this.controlSourceUnsubscribers = [];
    this.controlDaemonId = null;
    this.controlObservations = null;
  }

  private bindControlSources() {
    this.releaseControlSources();
    if (!this.controlListeners.size || !this.runtimeSourcesReady) return;
    const source = this.host.get("sources").attached;
    this.controlDaemonId = source?.id ?? null;
    const changed = () => this.publishRuntimeChange();
    this.controlSourceUnsubscribers = [this.host.get("sources").subscribe(() => {
      if ((this.host.get("sources").attached?.id ?? null) !== this.controlDaemonId) this.bindControlSources();
      changed();
    })];
    if (source) {
      this.controlObservations = {
        runtime: source.observe({ kind: "runtime" }, changed),
        update: source.observe({ kind: "update" }, changed),
      };
      this.controlSourceUnsubscribers.push(this.controlObservations.runtime.release, this.controlObservations.update.release);
    }
  }

  admitReloadAll() {
    if (!this.runtimeSourcesReady) return null;
    return this.host.get("reloadOrchestrator").admitReloadAll();
  }

  admitPull(reload: boolean) {
    if (!this.runtimeSourcesReady) return null;
    return this.host.get("reloadOrchestrator").admitPull(undefined, reload);
  }

  getReloadScopeCatalog() {
    return this.host.getReloadScopeCatalog();
  }

  getReloadScopesForPaths(paths: readonly string[]) {
    return this.host.getReloadScopesForPaths(paths);
  }

  async start() {
    // Listening first lets the first network registration carry the vis origin.
    this.visAddress = await this.visServer.start();
    await this.host.start();
    this.runtimeSourcesReady = true;
    this.bindRuntimeSources();
  }

  async close() {
    this.runtimeSourcesReady = false;
    for (const unsubscribe of this.runtimeSourceUnsubscribers) unsubscribe();
    this.runtimeSourceUnsubscribers = [];
    this.runtimeListeners.clear();
    this.releaseControlSources();
    this.controlListeners.clear();
    this.launchListeners.clear();
    this.visAddress = null;
    await Promise.all([this.visServer.close({ force: true }), this.host.dispose()]);
  }

  private readRuntimeSnapshot() {
    return projectWorkbenchAppRuntimeSnapshot({
      allScopes: this.host.getReloadScopeCatalog().map(({ scope }) => scope),
      appliedReactDevelopmentMode: this.appliedReactDevelopmentMode,
      frontendGeneration: this.host.get("compiler").getFrontendGeneration(),
      hostDirt: this.host.get("network").hostReloadDirt(),
      reloadDirt: this.host.get("reloadDirt").getSnapshot(),
      requestedReactDevelopmentMode: this.host.get("state")
        .readGlobalPreference("reactDevelopmentMode") === true,
    });
  }

  private bindRuntimeSources() {
    for (const unsubscribe of this.runtimeSourceUnsubscribers) unsubscribe();
    const dirt = this.host.get("reloadDirt");
    const compiler = this.host.get("compiler");
    const network = this.host.get("network");
    const state = this.host.get("state");
    this.lastHostDirt = network.hostReloadDirt();
    this.lastRequestedReactDevelopmentMode = state.readGlobalPreference("reactDevelopmentMode") === true;
    this.runtimeSourceUnsubscribers = [
      this.host.get("reloadOrchestrator").subscribe(() => this.publishRuntimeChange()),
      dirt.subscribe(() => this.publishRuntimeChange()),
      compiler.subscribe(() => this.publishRuntimeChange()),
      state.subscribeBrowser(undefined, () => {
        const next = state.readGlobalPreference("reactDevelopmentMode") === true;
        if (next === this.lastRequestedReactDevelopmentMode) return;
        this.lastRequestedReactDevelopmentMode = next;
        this.publishRuntimeChange();
      }),
      network.subscribe(() => {
        this.refreshLaunch();
        const next = network.hostReloadDirt();
        if (areDeeplyEqual(next, this.lastHostDirt)) return;
        this.lastHostDirt = next;
        this.publishRuntimeChange();
      }),
      // The loopback launch URL carries the listener port, which moves without a network change.
      this.options.appPort.subscribe?.(async () => this.refreshLaunch()) ?? (() => {}),
    ];
    this.refreshLaunch();
    this.bindControlSources();
  }

  private publishRuntimeChange() {
    for (const listener of new Set([...this.runtimeListeners, ...this.controlListeners])) {
      try { listener(); }
      catch (error) {
        this.options.logger.log("app", { source: "APP", subject: "runtime notice", status: "failed", error });
      }
    }
  }

  async stopNetwork() {
    await this.host.get("network").suspend();
  }

  readAppPort() {
    return this.host.get("state").readGlobalPreference("appPort");
  }

  async writeAppPort(port: number) {
    await this.host.get("state").mutate({
      action: "put",
      record: {
        kind: "globalPreference",
        preference: { key: "appPort", value: port },
      },
    });
  }

  async handleRequest(request: IncomingMessage, response: ServerResponse) {
    if (!await this.host.get("http").admitHttp(request, response)) return;
    const url = new URL(request.url ?? "/", "http://workbench.local");
    await this.host.run(
      "http",
      async (router) => await router.handle(request, response),
      `app HTTP: ${request.method ?? "UNKNOWN"} ${url.pathname}`,
    );
  }

  async handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(request.url ?? "/", "http://workbench.local");
    await this.host.run("http", router => router.handleUpgrade(request, socket, head),
      `app WS: ${url.pathname}`);
  }
}
