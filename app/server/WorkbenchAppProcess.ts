/*
 * Exports:
 * - default startWorkbenchAppProcess: configure the standalone app and forward process signals to its lifecycle owner.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import WorkbenchProcessLogger from "workbench-shared/process/WorkbenchProcessLogger";
import resolveWorkbenchDataRoot from "../../shared/workbench-data-root.ts";
import WorkbenchApp from "./WorkbenchApp.ts";
import WorkbenchAppControl from "./WorkbenchAppControl.ts";
import WorkbenchAppProcessProtocol from "./WorkbenchAppProcessProtocol.ts";
import WorkbenchFrontendServer from "./WorkbenchFrontendServer.ts";
import { readWorkbenchAppCommandLine } from "./app-command-line.ts";
import WorkbenchAppRuntime from "./runtime/WorkbenchAppRuntime.ts";
import resolveWorkbenchRuntimeRoot from "./workbench-runtime-root.ts";
import WorkbenchBusyLease from "../../shared/WorkbenchBusyLease.mjs";

const processLogger = new WorkbenchProcessLogger();

async function main() {
  const commandLine = readWorkbenchAppCommandLine();
  const configuredHostname = process.env.WORKBENCH_APP_HOST?.trim();
  const hostname = !configuredHostname || configuredHostname === "localhost" ? "127.0.0.1" : configuredHostname;
  if (hostname !== "127.0.0.1" && hostname !== "::1") {
    throw new Error("WORKBENCH_APP_HOST must be loopback; use Networking settings for tailnet access.");
  }
  const repositoryRootPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const desktopProtocolEnabled = process.env.WORKBENCH_DESKTOP_PROTOCOL === "1";
  const outputDirectoryPath = path.join(resolveWorkbenchRuntimeRoot(repositoryRootPath), "frontend");
  let protocol: WorkbenchAppProcessProtocol | null = null;
  let runtime: WorkbenchAppRuntime | null = null;
  /** A port whose messages each describe one problem with `subject`. */
  const warnAbout = (subject: string) => (message: string) =>
    processLogger.log("app", { source: "APP", subject, status: "warning", detail: message });
  const busy = new WorkbenchBusyLease({
    dataRoot: resolveWorkbenchDataRoot(), holder: "app", warn: warnAbout("busy lease"),
  });
  process.once("exit", () => busy.close());
  /** Tray readiness held until the first launch, whose network mode decides whether startup opens a tab. */
  let pendingReady: { origin: string; randomPort: boolean } | null = null;
  // The tray learns the chosen browser address after readiness and whenever networking changes it.
  const announceLaunch = () => {
    const launch = runtime?.readLaunch();
    if (!protocol || !launch) return;
    try {
      const ready = pendingReady;
      pendingReady = null;
      if (ready) {
        // Only a loopback launch carries the random port; tailnet modes have fixed addresses.
        const loopback = launch.mode === "localhost" || launch.mode === null;
        protocol.announceReady(ready.origin, ready.randomPort && loopback);
      }
      protocol.announceLaunchUrl(launch.url);
    } catch (error) { processLogger.log("app", { source: "APP", subject: "launch URL announcement", status: "failed", error }); }
  };
  const control = new WorkbenchAppControl({
    endpointPath: path.join(resolveWorkbenchDataRoot(), "app", "runtime.json"),
    root: repositoryRootPath,
    log: entry => processLogger.log("app", entry),
    readRuntime: () => runtime?.readControlRuntime() ?? null,
    subscribeRuntime: listener => runtime?.subscribeControlRuntime(listener) ?? (() => {}),
    reloadAll: () => runtime?.admitReloadAll() ?? null,
    pull: reload => runtime?.admitPull(reload) ?? null,
    readLaunchUrl: () => runtime?.readLaunch()?.url ?? null,
    quit: () => {
      if (desktopProtocolEnabled) {
        if (!protocol) throw new Error("Desktop Quit is not ready.");
        protocol.requestQuit();
      } else void close();
    },
  });
  const app = new WorkbenchApp({
    createRuntime: (appPort) => {
      const created = new WorkbenchAppRuntime({
        appPort,
        busy,
        createDatabase: (Repository) => new Repository(),
        logger: processLogger,
        outputDirectoryPath,
        repositoryRootPath,
        ...(desktopProtocolEnabled
          ? {
              requestProcessRestart: () => {
                if (!protocol) throw new Error("Full app restart requires the Workbench desktop tray.");
                protocol.requestRestart();
              },
            }
          : {}),
      });
      created.subscribeLaunch(announceLaunch);
      runtime = created;
      return created;
    },
    createServer: (runtime, port) => new WorkbenchFrontendServer({
      hostname,
      onDiagnostic: warnAbout("frontend server"),
      port,
      requests: {
        handleRequest: async (request, response) => {
          if (!control.handle(request, response)) await runtime.handleRequest(request, response);
        },
        handleUpgrade: async (request, socket, head) => await runtime.handleUpgrade(request, socket, head),
      },
    }),
    environmentPort: commandLine.port,
    onAddressChange: async address => {
      await control.publish(address.url);
      if (pendingReady) pendingReady.origin = address.url;
      else protocol?.announceReady(address.url, false);
    },
    onDiagnostic: warnAbout("listener"),
  });
  let closing: Promise<void> | null = null;
  const close = () => {
    closing ??= control.close().finally(() => app.close())
      .then(() => protocol?.dispose())
      .catch((error) => {
        processLogger.log("app", { source: "APP", subject: "shutdown", status: "failed", error });
        process.exitCode = 1;
      });
    return closing;
  };
  process.once("SIGINT", () => void close());
  process.once("SIGTERM", () => void close());
  const result = await app.start();
  if (result.kind === "already-running") {
    processLogger.log("app", { source: "APP", subject: "startup", status: "skipped", detail: "already running" });
    if (desktopProtocolEnabled) {
      new WorkbenchAppProcessProtocol({
        onQuit: async () => {},
      }).announceAlreadyRunning();
    }
    return;
  }
  processLogger.log("app", { source: "APP", subject: "startup", status: "ready", detail: `listening at ${result.address.url}` });

  if (desktopProtocolEnabled) {
    protocol = new WorkbenchAppProcessProtocol({
      onDiagnostic: warnAbout("desktop protocol"),
      onQuit: close,
    });
    protocol.start();
    pendingReady = { origin: result.address.url, randomPort: result.portSource === "random" };
    announceLaunch();
  }
  await control.publish(result.address.url);
}

export default function startWorkbenchAppProcess() {
  return main().catch((error) => {
    processLogger.log("app", { source: "APP", subject: "startup", status: "failed", error });
    process.exitCode = 1;
  });
}
