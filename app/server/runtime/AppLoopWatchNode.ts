/*
 * Default export:
 * - AppLoopWatchNode: watch the app server's event loop, logging each block past 1s with its cause and the stack a
 *   watchdog caught holding it.
 */
import ReloadableNode from "workbench-shared/reload/ReloadableNode";
import startEventLoopWatch from "workbench-shared/process/event-loop-watch";

import type { AppProcessContext } from "./app-process-context.ts";
import type { AppRuntimeObjects } from "./app-runtime-objects.ts";

export default ReloadableNode.define<AppProcessContext, AppRuntimeObjects, never>()({
  access: "operator",
  children: [],
  create: (context) => {
    let watch: ReturnType<typeof startEventLoopWatch> | null = null;
    return {
      dispose: async () => {
        await watch?.stop();
        watch = null;
      },
      registrations: {},
      start: () => {
        watch = startEventLoopWatch({ processName: "app", warn: entry => context.processLogger.log("app", entry) });
      },
    };
  },
  description: "Reload the app server's event-loop watch.",
  lifecycle: "atomic",
  provides: [],
  requires: [],
  safeAll: false,
  scope: "client:loop-watch",
});
