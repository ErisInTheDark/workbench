/*
 * Exports:
 * - default WorkbenchDaemonFaultNode: subscribe to process faults in a reloadable boundary; uncaught exceptions shut the
 *   daemon down through the process shell, unhandled rejections are logged and the daemon keeps running.
 */
import { logProcess } from "workbench-shared/process/process-log";
import type { DaemonProcessContext } from "../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../daemon-runtime-objects";
import ReloadableNode from "./ReloadableNode";

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [],
  create: (context, build) => {
    // A replacement subscribes before its predecessor unsubscribes; only the current generation routes each fault.
    // Hard shutdown retires every lease, yet its faults must still reach the shell's shutdown log.
    const routes = () => build.lease.isCurrent() || context.isShuttingDown();
    const uncaught = (error: Error) => {
      if (routes()) context.shutdownAfterFault(error);
    };
    const rejected = (reason: unknown) => {
      if (routes()) logProcess({ source: "DAEMON", subject: "unhandled rejection", status: "error", error: reason });
    };
    return {
      dispose: () => {
        process.off("uncaughtException", uncaught);
        process.off("unhandledRejection", rejected);
      },
      registrations: {},
      start: () => {
        process.on("uncaughtException", uncaught);
        process.on("unhandledRejection", rejected);
      },
    };
  },
  description: "Reload how process faults are handled without restarting the daemon.",
  lifecycle: "atomic",
  provides: [],
  requires: [],
  safeAll: true,
  scope: "server:faults",
});
