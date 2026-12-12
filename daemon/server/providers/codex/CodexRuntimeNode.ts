/*
 * Exports:
 * - CodexRuntime: the staged Codex binary every Codex process of this generation spawns.
 * - default CodexRuntimeNode: stage the checkout's pinned Codex above the app-server and sandbox executor that run it, so a
 *   new pin reloads them instead of restarting the daemon.
 */
import { logProcess } from "workbench-shared/process/process-log";
import type { DaemonProcessContext } from "../../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../../daemon-runtime-objects";
import ReloadableNode from "../../runtime/ReloadableNode";
import stageCodexRuntime from "../../codex-executable";
import CodexAppServerNode from "./CodexAppServerNode";
import CodexExecServerNode from "./CodexExecServerNode";
import CodexProvider from "./CodexProvider";

export interface CodexRuntime {
  /** Throws ENOENT-coded when Codex can't run. */
  executable(): string;
}

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "cli",
  // Every node that spawns Codex, so each requires the runtime from a direct parent and restarts on a new pin.
  children: [CodexAppServerNode, CodexExecServerNode, CodexProvider],
  create: (context) => {
    let resolve: () => string = () => { throw new Error("Codex is still being staged."); };
    const runtime: CodexRuntime = { executable: () => resolve() };
    return {
      registrations: { codexRuntime: runtime },
      start: async () => {
        resolve = await stageCodexRuntime({ dataRoot: context.dataRootPath, log: logProcess });
      },
      dispose: () => undefined,
    };
  },
  description: "Stage the installed Codex pin and restart the Codex app-server and sandbox executor on it.",
  lifecycle: "atomic",
  provides: ["codexRuntime"],
  requires: [],
  safeAll: false,
  destructive: true,
  scope: "server:codex/runtime",
});
