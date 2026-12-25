/*
 * Exports:
 * - ProcessViewControlsSnapshot/ProcessViewControls: live host, daemon and app availability, connect state, the app's reload/update summary, plus lifecycle, connect, reload-all and pull intent.
 * - ProcessViewHostIntent: host requests the view may send.
 * - ProcessViewHostClient/ProcessViewAppClient: minimal seams each owner must satisfy.
 * - WorkbenchProcessViewControlsOptions: data, launch and test seams.
 * - default createWorkbenchProcessViewControls: compose host service and launcher, app control, connect, desktop start and browser-open owners.
 */
import path from "node:path";
import WorkbenchDesktopLauncher from "../app/server/WorkbenchDesktopLauncher.ts";
import WorkbenchServiceLauncher from "../daemon/host/WorkbenchServiceLauncher.ts";
import WorkbenchServiceStartup from "../daemon/host/WorkbenchServiceStartup.ts";
import setWorkbenchConnect from "../daemon/host/set-workbench-connect.ts";
import type { WorkbenchServiceResponse } from "../shared/http/workbench-service.ts";
import WorkbenchServiceClient from "../shared/process/WorkbenchServiceClient.ts";
import { plainProcessLog, type ProcessLogPort } from "../shared/process/process-log.ts";
import { openUrl } from "../shared/process/spawn-detached.ts";
import WorkbenchAppControlClient from "./WorkbenchAppControlClient.ts";
import type { WorkbenchAppControlRuntime } from "../shared/http/workbench-app-control.ts";

export interface ProcessViewControlsSnapshot {
  host: boolean;
  daemon: boolean;
  app: boolean;
  /** Whether `wb connect` is enabled; null until the host is ready. */
  wake: boolean | null;
  /** The ready app's reload/update summary; null while the app is down or before its first event. */
  runtime: WorkbenchAppControlRuntime | null;
}

export type ProcessViewHostIntent =
  | { method: "service/process/read" }
  | { method: "service/daemon/restart"; instanceId: string }
  | { method: "service/stop"; instanceId: string }
  | { method: "service/emergency/stop"; instanceId: string }
  | { method: "service/wake/enable"; enabled: boolean };

type ProcessViewHostResponse = Exclude<WorkbenchServiceResponse, { kind: "snapshot" }>;

export interface ProcessViewHostClient {
  start(): Promise<void>;
  close(): Promise<void>;
  subscribe(listener: () => void): () => void;
  getSnapshot(): {
    phase: "idle" | "connecting" | "ready" | "failed" | "closed";
    snapshot: { identity: { state: "sleeping" | "starting" | "ready" | "failed"; wakeEnabled: boolean } } | null;
  };
  request(intent: ProcessViewHostIntent, signal?: AbortSignal): Promise<ProcessViewHostResponse>;
}

export interface ProcessViewAppClient {
  start(): Promise<void>;
  close(): Promise<void>;
  subscribe(listener: () => void): () => void;
  getSnapshot(): { ready: boolean; instanceId: string | null; runtime: WorkbenchAppControlRuntime | null };
  launchUrl(): Promise<string>;
  quit(): Promise<void>;
  reloadAll(): Promise<void>;
  pull(reload: boolean): Promise<void>;
}

export interface ProcessViewControls {
  snapshot(): ProcessViewControlsSnapshot;
  subscribe(listener: () => void): () => void;
  killDaemon(signal?: AbortSignal): Promise<void>;
  /** Stops the host; nothing here restarts it, though a running app relaunches it. */
  killHost(): Promise<void>;
  startHost(signal?: AbortSignal): Promise<void>;
  forceStopHost(): Promise<void>;
  killApp(): Promise<void>;
  startApp(): Promise<void>;
  openApp(): Promise<void>;
  /** Same effect as `wb connect`/`wb disconnect`; needs a running host. */
  setConnect(enabled: boolean, signal?: AbortSignal): Promise<void>;
  /** Admit the app's reload-all sequence. */
  reloadAll(): Promise<void>;
  /** Admit a pull of the running checkout without reloading. */
  pullChanges(): Promise<void>;
  close(): Promise<void>;
}

export interface WorkbenchProcessViewControlsOptions {
  dataRoot: string;
  repositoryRoot: string;
  warn: (message: string) => void;
  createHostClient?: (options: { endpointPath: string; log: ProcessLogPort }) => ProcessViewHostClient;
  createAppClient?: (options: { endpointPath: string; warn(message: string): void }) => ProcessViewAppClient;
  startApp?: () => Promise<void>;
  /** Start the host and wait for its verified endpoint. */
  ensureHost?: (signal?: AbortSignal) => Promise<unknown>;
  openUrl?: (url: string) => Promise<void>;
  setStartupEnabled?: (enabled: boolean) => Promise<void>;
}

export default async function createWorkbenchProcessViewControls(
  options: WorkbenchProcessViewControlsOptions,
): Promise<ProcessViewControls> {
  const host = (options.createHostClient ?? (configuration => new WorkbenchServiceClient(configuration)))({
    endpointPath: path.join(options.dataRoot, "service", "runtime.json"),
    log: entry => options.warn(plainProcessLog(entry)),
  });
  const app = (options.createAppClient ?? (configuration => new WorkbenchAppControlClient(configuration)))({
    endpointPath: path.join(options.dataRoot, "app", "runtime.json"),
    warn: options.warn,
  });
  const startApp = options.startApp
    ?? (() => new WorkbenchDesktopLauncher({ repositoryRootPath: options.repositoryRoot }).start());
  const launcher = options.ensureHost ? null : new WorkbenchServiceLauncher({
    root: options.repositoryRoot, endpointPath: path.join(options.dataRoot, "service", "runtime.json"),
    log: entry => options.warn(plainProcessLog(entry)),
  });
  const ensureHost = options.ensureHost ?? ((signal?: AbortSignal) => launcher!.ensure(signal));
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  const unsubscribeHost = host.subscribe(notify);
  const unsubscribeApp = app.subscribe(notify);
  let closed = false;

  const snapshot = (): ProcessViewControlsSnapshot => {
    const current = host.getSnapshot();
    const identity = current.phase === "ready" ? current.snapshot?.identity : undefined;
    return {
      host: current.phase === "ready",
      daemon: identity?.state === "ready",
      wake: identity?.wakeEnabled ?? null,
      app: app.getSnapshot().ready,
      runtime: app.getSnapshot().ready ? app.getSnapshot().runtime : null,
    };
  };
  const requireApp = () => {
    if (!app.getSnapshot().ready) throw new Error("The Workbench app is not running, so that control is unavailable.");
  };

  const requireHost = async () => {
    if (host.getSnapshot().phase !== "ready") throw new Error("The Workbench host is not running, so that control is unavailable.");
    const info = await host.request({ method: "service/process/read" });
    if (info.kind !== "process") throw new Error("The Workbench host did not report its process identity.");
    return info.instanceId;
  };

  // A missing publication is an expected startup state that the host client already reported.
  const [, appStart] = await Promise.allSettled([host.start(), app.start()]);
  if (appStart.status === "rejected" && !closed) {
    options.warn(appStart.reason instanceof Error ? appStart.reason.message : String(appStart.reason));
  }

  return {
    snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async killDaemon(signal) {
      await host.request({ method: "service/daemon/restart", instanceId: await requireHost() }, signal);
    },
    async killHost() {
      await host.request({ method: "service/stop", instanceId: await requireHost() });
    },
    async startHost(signal) {
      if (host.getSnapshot().phase === "ready") throw new Error("The Workbench host is already running.");
      await ensureHost(signal);
    },
    async forceStopHost() {
      await host.request({ method: "service/emergency/stop", instanceId: await requireHost() });
    },
    async killApp() {
      if (!app.getSnapshot().ready) throw new Error("The Workbench app is not running, so that control is unavailable.");
      await app.quit();
    },
    async startApp() {
      if (app.getSnapshot().ready) throw new Error("The Workbench app is already running.");
      await startApp();
    },
    async openApp() {
      requireApp();
      await (options.openUrl ?? openUrl)(await app.launchUrl());
    },
    async setConnect(enabled, signal) {
      if (host.getSnapshot().phase !== "ready") throw new Error("The Workbench host is not running, so that control is unavailable.");
      await setWorkbenchConnect({
        enabled,
        setStartupEnabled: options.setStartupEnabled
          ?? (value => new WorkbenchServiceStartup({ root: options.repositoryRoot }).setEnabled(value)),
        request: (intent, requestSignal) => host.request(intent, requestSignal),
        signal,
      });
    },
    async reloadAll() {
      requireApp();
      await app.reloadAll();
    },
    async pullChanges() {
      requireApp();
      await app.pull(false);
    },
    async close() {
      if (closed) return;
      closed = true;
      unsubscribeHost();
      unsubscribeApp();
      listeners.clear();
      const results = await Promise.allSettled([host.close(), app.close(), launcher?.close()]);
      const failures = results.filter(result => result.status === "rejected").map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, "Process view controls cleanup failed.");
    },
  };
}
