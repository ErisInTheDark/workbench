/*
 * Exports:
 * - default ServiceAppRecoveryNode: own relaunching a vanished app's tray, outside the host's crash unit.
 */
import path from "node:path";
import ReloadableNode from "../../../shared/reload/ReloadableNode.ts";
import NativeArtifactStage from "../../../shared/process/NativeArtifactStage.ts";
import { readServiceEndpoint, verifyServiceEndpoint } from "../../../shared/process/workbench-service-endpoint.ts";
import { isRepairPending, readJournal } from "../../../scripts/installation/update-journal.mjs";
import WorkbenchDesktopLauncher from "../../../app/server/WorkbenchDesktopLauncher.ts";
import WorkbenchAppRecovery from "../WorkbenchAppRecovery.ts";
import WindowsTrayTask from "../WindowsTrayTask.ts";
import { runServiceStartupCommand } from "../WorkbenchServiceStartup.ts";
import type { ServiceProcessContext } from "./service-process-context.ts";
import type { ServiceRuntimeObjects } from "./service-runtime-objects.ts";

export default ReloadableNode.define<ServiceProcessContext, ServiceRuntimeObjects, never>()({
  scope: "host:app-recovery", access: "operator", lifecycle: "atomic", safeAll: false,
  description: "Reload the owner that relaunches the tray after the app vanishes.",
  requires: [], provides: ["appRecovery"], children: [],
  create(context) {
    const tray = process.platform === "win32" ? new WindowsTrayTask({
      root: context.root, dataRoot: context.dataRoot, run: runServiceStartupCommand,
      stage: () => new WorkbenchDesktopLauncher({
        repositoryRootPath: context.root, stage: new NativeArtifactStage({ runtimeRoot: context.dataRoot, log: context.log }),
      }).stage(),
    }) : null;
    const appRecovery = new WorkbenchAppRecovery({
      readPublication: () => readServiceEndpoint(path.join(context.dataRoot, "app", "runtime.json")),
      verify: (endpoint, signal) => verifyServiceEndpoint(endpoint, signal, (_input, init) =>
        fetch(`${endpoint.origin}/_workbench-control/health`, init)),
      repairPending: async () => isRepairPending(await readJournal(context.dataRoot)),
      launch: tray ? () => tray.launch() : null,
      log: context.log,
    });
    return {
      registrations: { appRecovery },
      start: () => {},
      dispose: () => appRecovery.close(),
    };
  },
});
