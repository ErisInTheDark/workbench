/*
 * Exports:
 * - WORKBENCH_SANDBOX_SHELL_REQUIRES: graph registrations a node needs before it can prepare sandboxed shells.
 * - createWorkbenchShellController: the Codex-sandboxed shell controller every provider's admitted commands share; a daemon
 *   started with `WORKBENCH_CONTAINED=1` runs them unsandboxed inside its outer sandbox.
 * - default createWorkbenchSandboxShell: the provider-facing admitted shell preparation; Codex's sandbox implements it for
 *   every provider.
 */
import type { ReloadableNodeBuild } from "workbench-shared/reload/ReloadableNode";
import type { DaemonProcessContext } from "../daemon-process-context";
import type { DaemonRuntimeObjects } from "../daemon-runtime-objects";
import CodexShellController from "../providers/codex/CodexShellController";
import { requireWorkbenchPowerShellExecutable } from "../runtime/windows-powershell-runtime";

export const WORKBENCH_SANDBOX_SHELL_REQUIRES = ["codexExecutor", "codexSandboxAcl", "codexWindowsSandbox"] as const;

type SandboxShellBuild = Pick<ReloadableNodeBuild<DaemonRuntimeObjects, typeof WORKBENCH_SANDBOX_SHELL_REQUIRES[number]>, "get">;

/** Set by whoever starts this daemon inside an outer sandbox, such as an offline scenario; never inferred. */
const CONTAINED_ENV = "WORKBENCH_CONTAINED";

export function createWorkbenchShellController(context: Pick<DaemonProcessContext, "dataRootPath">, { get }: SandboxShellBuild) {
  return new CodexShellController({
    executor: get("codexExecutor"),
    sandboxAcl: get("codexSandboxAcl"),
    windowsSandbox: get("codexWindowsSandbox"),
    contained: process.env[CONTAINED_ENV] === "1",
    powerShellExecutable: () => requireWorkbenchPowerShellExecutable(context.dataRootPath),
  });
}

export default function createWorkbenchSandboxShell(context: Pick<DaemonProcessContext, "dataRootPath">, build: SandboxShellBuild) {
  const shell = createWorkbenchShellController(context, build);
  return shell.prepareAdmitted.bind(shell);
}
