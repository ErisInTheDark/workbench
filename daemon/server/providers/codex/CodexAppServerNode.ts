/*
 * Exports:
 * - default CodexAppServerNode: own the stable Codex app-server process and declare its bridge child.
 */
import CodexBridgeNode from "./CodexBridgeNode";
import CodexAppServerRuntime from "./CodexAppServerRuntime";
import type { DaemonProcessContext } from "../../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../../daemon-runtime-objects";
import ReloadableNode from "../../runtime/ReloadableNode";
import type CodexAppServer from "./CodexAppServer";
import { logProcess } from "workbench-shared/process/process-log";

interface CodexServerHandoff {
  appServer: CodexAppServer;
}

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "cli",
  children: [CodexBridgeNode],
  create: (context, build) => {
    const previous = build.handoffState as CodexServerHandoff | undefined;
    const lifecycle = build.get("codexLifecycle");
    const codex = build.get("codexRuntime");
    const runtime = new CodexAppServerRuntime({
      appServer: { log: logProcess, projectRoot: context.daemonPackageRoot, resolveExecutable: () => codex.executable() },
      onFatalExit: (reason, { retry }) => retry ? lifecycle.requestRecovery(reason) : lifecycle.stopRecovery(reason),
    }, { previousAppServer: previous?.appServer });
    const reportRetirement = (error: unknown) => {
      logProcess({ source: "CODEX", subject: "previous app-server retirement", status: "failed", error });
    };
    return {
      afterCommit: () => {
        void runtime.retirePrevious().catch(reportRetirement);
      },
      beginHandoff: () => ({
        waitForIdle: async () => {},
        expire: () => {},
        detach: () => ({ appServer: runtime.appServer } satisfies CodexServerHandoff),
        resume: () => {},
        commit: () => runtime.stop(),
      }),
      dispose: () => runtime.stop(),
      shutdown: () => runtime.stop(),
      registrations: { codexAppServer: runtime },
      start: () => undefined,
    };
  },
  description: "Restart the Codex app-server process and rebuild its bridge.",
  lifecycle: "handoff",
  provides: ["codexAppServer"],
  requires: ["codexLifecycle", "codexRuntime"],
  safeAll: false,
  destructive: true,
  scope: "harness:codex",
});
