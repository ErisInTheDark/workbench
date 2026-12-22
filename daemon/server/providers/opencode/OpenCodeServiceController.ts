/*
 * Exports:
 * - WorkbenchOpenCodeClient: typed client for the user's companion-capable shared OpenCode service.
 * - OpenCodeWorkbenchConfig: where the service loads Workbench's generated provider config from, or why it can't.
 * - OpenCodeServiceControllerOptions: injectable service discovery, client construction and stop settle window.
 * - default OpenCodeServiceController: own reload-safe companion service startup, suspension until rollback, replacement of
 *   an unreachable service, stops that end running sessions first so OpenCode never resumes them itself, config reloads of
 *   a live service (it runs without OpenCode's crashing file watcher), and model warming.
 */
import { logProcess, type ProcessLogPort } from "workbench-shared/process/process-log";
import type { OpenCodeClient } from "@opencode/client";
import type { Endpoint, EnsureOptions, StopOptions } from "@opencode/client/service";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import resolveWorkbenchDataRoot from "workbench-shared/workbench-data-root";
import type { WorkbenchListModelsOptions } from "workbench-shared/types";

export type WorkbenchOpenCodeClient = OpenCodeClient;
/** Workbench's generated provider config file, or why the service can't load one. */
export type OpenCodeWorkbenchConfig = { file: string } | { blocked: string };
type OpenCodeModelCatalog = {
  defaultModel: Awaited<ReturnType<WorkbenchOpenCodeClient["model"]["default"]>>["data"];
  models: Awaited<ReturnType<WorkbenchOpenCodeClient["model"]["list"]>>["data"];
};
type OpenCodeModelCatalogEntry =
  | { kind: "loading"; reading: Promise<OpenCodeModelCatalog> }
  | { kind: "ready"; catalog: OpenCodeModelCatalog };

export interface OpenCodeServiceControllerOptions {
  ensureService?: (options?: EnsureOptions) => Promise<Endpoint>;
  stopService?: (options?: StopOptions) => Promise<void>;
  prepareServiceDirectory?: (directory: string) => Promise<void>;
  createClient?: (endpoint: Endpoint) => WorkbenchOpenCodeClient;
  environment?: NodeJS.ProcessEnv;
  /** Workbench-installed OpenCode executable and version; throws when it isn't installed. */
  resolveRuntime: (dataRoot: string) => { executable: string; version: string };
  pluginSource?: string;
  log?: ProcessLogPort;
  /** Bounds how long a stop waits for its running sessions to settle; defaults to `OPENCODE_STOP_SETTLE_MS`. */
  createStopSettleSignal?: () => AbortSignal;
}

/** A wedged service must not block its own replacement; sessions still running past this resume once it boots again. */
const OPENCODE_STOP_SETTLE_MS = 10_000;

function serviceEnvironment(
  environment: NodeJS.ProcessEnv,
  pluginSource: string,
  serviceStateHome: string,
  workbenchConfig: OpenCodeWorkbenchConfig,
): Record<string, string> {
  const existing = environment.OPENCODE_CONFIG_CONTENT?.trim();
  let config: Record<string, unknown> = {};
  if (existing) {
    const parsed: unknown = JSON.parse(existing);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("OPENCODE_CONFIG_CONTENT must contain a JSON object.");
    }
    config = { ...parsed as Record<string, unknown> };
  }
  const configured = Array.isArray(config.plugins) ? config.plugins : [];
  config.$schema = typeof config.$schema === "string" ? config.$schema : "https://opencode.ai/config.json";
  config.plugins = [...configured.filter(entry => entry !== pluginSource), pluginSource];
  // Workbench spills oversized wb output itself, keeping both ends; OpenCode's whole-line cut is only a crash guard.
  config.tool_output ??= { max_bytes: 200 * 1024, max_lines: 20_000 };
  // Workbench owns compaction: it hands the thread to a fresh session before the window fills.
  config.compaction = { ...(config.compaction && typeof config.compaction === "object" ? config.compaction : {}), auto: false };
  // Workbench owns history through git arcs; OpenCode's per-step worktree snapshot serialises every session behind one git queue.
  config.snapshots = false;
  return {
    ...(environment.OPENCODE_CONFIG_DIR ? { OPENCODE_CONFIG_DIR: environment.OPENCODE_CONFIG_DIR } : {}),
    ...(environment.OPENCODE_DB ? { OPENCODE_DB: environment.OPENCODE_DB } : {}),
    // @parcel/watcher's Windows thread segfaults the service; config Workbench writes reaches it through `reloadConfiguration`.
    OPENCODE_DISABLE_FILEWATCHER: environment.OPENCODE_DISABLE_FILEWATCHER ?? "1",
    // A crashing background service must not pop Bun's visible crash-upload console.
    DO_NOT_TRACK: environment.DO_NOT_TRACK ?? "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    ...("file" in workbenchConfig ? { OPENCODE_CONFIG: workbenchConfig.file } : {}),
    WORKBENCH_DATA_ROOT: resolveWorkbenchDataRoot({ environment }),
    XDG_STATE_HOME: serviceStateHome,
  };
}

async function awaitWhileActive<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return await promise;
  signal.throwIfAborted();
  return await new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(
      value => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      error => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

function companionFailure(
  plugins: Awaited<ReturnType<WorkbenchOpenCodeClient["plugin"]["list"]>>["data"],
  configured: boolean | null,
) {
  const states = [...plugins].sort((left, right) => {
    const priority = (plugin: typeof left) => plugin.id === "workbench"
      ? 0 : plugin.state.status === "failed" ? 1 : 2;
    return priority(left) - priority(right);
  }).slice(0, 10).map(plugin => {
    const id = plugin.id?.slice(0, 80) ?? "unnamed";
    const state = plugin.state.status === "failed"
      ? `failed:${plugin.state.error.slice(0, 160)}` : plugin.state.status;
    return `${id}=${state}`;
  }).join(", ");
  return new Error(
    `OpenCode Workbench companion did not load in its dedicated service `
    + `(configured: ${configured === null ? "unknown" : configured}; plugins: ${states || "none"}).`,
  );
}

async function waitForCompanion(
  client: WorkbenchOpenCodeClient,
  pluginSource: string,
  signal: AbortSignal,
  log: ProcessLogPort,
) {
  const read = async () => {
    signal.throwIfAborted();
    const plugins = await client.plugin.list({}, { signal });
    const companion = plugins.data.find(plugin => plugin.id === "workbench");
    if (companion?.state.status === "active") return true;
    if (companion?.state.status === "failed") throw companionFailure(plugins.data, true);
    return false;
  };
  if (await read()) return;
  const configured = await client.config.get({}, { signal }).then(entries => entries.some(entry =>
    entry.type === "document" && entry.info.plugins?.some(plugin =>
      typeof plugin === "string" ? plugin === pluginSource : plugin.package === pluginSource,
    ),
  )).catch(error => {
    log({ source: "OPENCODE", subject: "companion configuration inspection", status: "failed", error: (error instanceof Error ? error.message : "unknown failure").slice(0, 200) });
    return null;
  });
  if (configured === false) throw companionFailure([], false);
  const events = client.event.subscribe({ signal });
  if (await read()) return;
  for await (const event of events) {
    signal.throwIfAborted();
    if (event.type === "plugin.updated" && await read()) return;
  }
  throw companionFailure((await client.plugin.list()).data, configured);
}

export default class OpenCodeServiceController {
  private client: WorkbenchOpenCodeClient | null = null;
  private acquiring: Promise<WorkbenchOpenCodeClient> | null = null;
  private active = false;
  private stopService: ((options?: StopOptions) => Promise<void>) | null = null;
  private stopping: Promise<void> | null = null;
  private lifetime = new AbortController();
  private disposed = false;
  /** Between a reload's detach and its rollback; the shared service then belongs to the replacement. */
  private suspended = false;
  private readonly dataRoot: string;
  private readonly serviceStateHome: string;
  private readonly serviceFile: string;
  readonly workbenchConfig: OpenCodeWorkbenchConfig;
  private readonly modelCatalogs = new Map<string, OpenCodeModelCatalogEntry>();

  constructor(private readonly options: OpenCodeServiceControllerOptions) {
    const dataRoot = this.dataRoot = resolveWorkbenchDataRoot({ environment: options.environment ?? process.env });
    this.serviceStateHome = path.join(dataRoot, "daemon", "providers", "opencode", "state");
    this.serviceFile = path.join(this.serviceStateHome, "opencode", "service.json");
    // OpenCode loads one explicit config file; a user's own choice keeps it and Workbench's layer steps aside.
    const userFile = (options.environment ?? process.env).OPENCODE_CONFIG;
    this.workbenchConfig = userFile
      ? { blocked: `OpenCode already loads OPENCODE_CONFIG=${userFile}, so Workbench can't add its own provider config.` }
      : { file: path.join(dataRoot, "daemon", "providers", "opencode", "workbench-opencode.json") };
  }

  async acquire(signal?: AbortSignal): Promise<WorkbenchOpenCodeClient> {
    if (this.disposed) throw new Error("OpenCode service client has been disposed.");
    // Acquiring would adopt the replacement's service, which this generation's disposal then stops.
    if (this.suspended) throw new Error("OpenCode service is suspended for replacement.");
    if (this.client) return this.client;
    const acquiring = this.acquiring ??= this.create().finally(() => {
      this.acquiring = null;
    });
    return await awaitWhileActive(acquiring, signal);
  }

  async readModelCatalog(directory?: string, options?: WorkbenchListModelsOptions) {
    const client = await this.acquire();
    const key = directory ?? "";
    const read = (forceRefresh = false) => {
      const entry = this.modelCatalogs.get(key);
      if (entry?.kind === "loading") return entry.reading;
      if (entry?.kind === "ready" && !forceRefresh) return entry.catalog;
      return this.startModelCatalogRead(client, key, this.lifetime.signal, directory);
    };
    const catalog = await read(options?.forceRefresh);
    if (catalog.models.length) return catalog;
    return await read();
  }

  private startModelCatalogRead(
    client: WorkbenchOpenCodeClient,
    key: string,
    signal: AbortSignal,
    directory?: string,
  ) {
    const location = directory ? { location: { directory } } : undefined;
    const reading = Promise.resolve().then(async () => {
      const [models, defaultModel] = await Promise.all([
        client.model.list(location, { signal }),
        client.model.default(location, { signal }),
      ]);
      return { models: models.data, defaultModel: defaultModel.data };
    }).then(catalog => {
      if (this.modelCatalogs.get(key) === loading) {
        if (catalog.models.length) this.modelCatalogs.set(key, { kind: "ready", catalog });
        else this.modelCatalogs.delete(key);
      }
      return catalog;
    }).catch(error => {
      if (this.modelCatalogs.get(key) === loading) this.modelCatalogs.delete(key);
      throw error;
    });
    const loading: OpenCodeModelCatalogEntry = { kind: "loading", reading };
    this.modelCatalogs.set(key, loading);
    return reading;
  }

  invalidateModelCatalogs() {
    this.modelCatalogs.clear();
  }

  async suspend() {
    if (this.disposed) return false;
    this.suspended = true;
    return await this.retireGeneration(
      new Error("OpenCode service controller suspended for replacement."),
      { drain: true, renew: true },
    );
  }

  /** A rolled-back reload hands the shared service back to this generation. */
  resume() {
    this.suspended = false;
  }

  /** The client's service stopped answering; the next acquisition ensures a live one. Reports about older clients are ignored. */
  markUnreachable(client: WorkbenchOpenCodeClient) {
    if (this.client !== client) return;
    (this.options.log ?? logProcess)({ source: "OPENCODE", subject: "service", status: "lost" });
    this.client = null;
    this.modelCatalogs.clear();
  }

  /** The service runs without OpenCode's file watcher, so config Workbench writes reaches a live service only through this. */
  async reloadConfiguration() {
    if (this.client) await this.client.location.reload();
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    await this.retireGeneration(
      new Error("OpenCode service controller disposed."),
      { drain: false, renew: false },
    );
  }

  private async create() {
    const lifetime = this.lifetime;
    // Fails before any service work when the runtime isn't installed, so the user sees the Settings pointer.
    const runtime = this.options.resolveRuntime(this.dataRoot);
    const [{ OpenCode }, { Service }] = await Promise.all([
      import("@opencode/client"),
      import("@opencode/client/service"),
    ]);
    const pluginSource = this.options.pluginSource
      ?? fileURLToPath(new URL("./workbench-plugin", import.meta.url));
    this.stopService = this.options.stopService ?? Service.stop;
    await (this.options.prepareServiceDirectory ?? (directory => mkdir(directory, { recursive: true })))(
      path.dirname(this.serviceFile),
    );
    try {
      const endpoint = await (this.options.ensureService ?? Service.ensure)({
        command: [runtime.executable, "serve", "--service", "--port", "0"],
        env: serviceEnvironment(this.options.environment ?? process.env, pluginSource, this.serviceStateHome, this.workbenchConfig),
        file: this.serviceFile,
        onStart: () => {
          this.active = true;
        },
        // A service started by another OpenCode build is replaced by the pinned one.
        version: version => version === runtime.version,
      });
      this.active = true;
      const createClient = this.options.createClient ?? ((value: Endpoint) => OpenCode.make({
        baseUrl: value.url,
        headers: Service.headers(value),
      }));
      const client = createClient(endpoint);
      await waitForCompanion(
        client,
        pluginSource,
        lifetime.signal,
        this.options.log ?? logProcess,
      );
      if (this.disposed) throw new Error("OpenCode service client was disposed during acquisition.");
      this.client = client;
      void this.startModelCatalogRead(client, "", lifetime.signal).catch(error => {
        if (this.disposed || this.lifetime !== lifetime) return;
        const name = error instanceof Error ? error.name : "unknown failure";
        (this.options.log ?? logProcess)({ source: "OPENCODE", subject: "model catalogue warmup", status: "failed", detail: name.slice(0, 80) });
      });
      return client;
    } catch (error) {
      try {
        await this.stopOwnedService();
      } catch (stopError) {
        throw new AggregateError([error, stopError], "OpenCode service acquisition and cleanup both failed.");
      }
      throw error;
    }
  }

  /** `client` reaches the service being stopped, so its running sessions end before it does. */
  private async stopOwnedService(client: WorkbenchOpenCodeClient | null = null) {
    if (!this.active) return;
    this.stopping ??= Promise.resolve().then(async () => {
      if (client) await this.interruptRunningSessions(client);
      await this.stopService?.({ file: this.serviceFile, pty: "handoff" });
      this.active = false;
    }).finally(() => { this.stopping = null; });
    await this.stopping;
  }

  /**
   * OpenCode keeps a stopped service's running sessions claimed and resumes them itself on its next boot, telling the agent only
   * to continue. Interrupting first ends them as ordinary turns, so Workbench continues them instead.
   */
  private async interruptRunningSessions(client: WorkbenchOpenCodeClient) {
    const signal = this.options.createStopSettleSignal?.() ?? AbortSignal.timeout(OPENCODE_STOP_SETTLE_MS);
    try {
      signal.throwIfAborted();
      const running = Object.keys(await client.session.active({ signal }));
      const settled = await Promise.allSettled(running.map(async sessionID => {
        await client.session.interrupt({ sessionID }, { signal });
        await client.session.wait({ sessionID }, { signal });
      }));
      const unsettled = settled.filter(result => result.status === "rejected").length;
      if (unsettled) throw new Error(`${unsettled} of ${running.length} session(s) did not settle; OpenCode resumes them when it next boots.`);
    } catch (error) {
      (this.options.log ?? logProcess)({ source: "OPENCODE", subject: "session interruption before stop", status: "failed", error });
    }
  }

  private async retireGeneration(reason: Error, options: { drain: boolean; renew: boolean }) {
    const shouldResume = this.active || this.client !== null || this.acquiring !== null;
    const acquiring = this.acquiring;
    const client = this.client;
    const catalogues = [...this.modelCatalogs.values()].flatMap(entry => entry.kind === "loading" ? [entry.reading] : []);
    this.lifetime.abort(reason);
    this.client = null;
    if (!options.drain) this.acquiring = null;
    this.modelCatalogs.clear();
    const acquired = options.drain && acquiring ? await acquiring.catch(() => null) : null;
    if (options.drain) await Promise.allSettled(catalogues);
    await this.stopOwnedService(client ?? acquired);
    if (options.renew) this.lifetime = new AbortController();
    return shouldResume;
  }
}
