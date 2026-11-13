/*
 * Exports:
 * - default WorkbenchInstallationUpdateNode: reload running-checkout update observation, scheduling and leased pull requests.
 */
import path from "node:path";
import { logProcess } from "workbench-shared/process/process-log";
import type { DaemonProcessContext } from "../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../daemon-runtime-objects";
import { projectRoot } from "../lib/project-root";
import ReloadableNode from "./ReloadableNode";
import WorkbenchInstallationUpdateController from "./WorkbenchInstallationUpdateController";
import WorkbenchWebSocketNode from "../transport/WorkbenchWebSocketNode";
import { createWorktreeGitTransitions } from "../git/worktree-git-transitions";
import GitArcStorageLayout from "../lib/workbench/git/GitArcStorageLayout";

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent", children: [WorkbenchWebSocketNode], lifecycle: "atomic",
  scope: "server:update", safeAll: true,
  description: "Reload installation update prediction, observation and pull admission.",
  provides: ["installationUpdate"],
  requires: ["gitArc", "projectCatalog", "projectSnapshot", "daemonRequests", "reloadDirt", "threadTransitions"],
  create(context, { get, run }) {
    const catalog = get("projectCatalog");
    const snapshots = get("projectSnapshot");
    const dirt = get("reloadDirt");
    const gitArc = get("gitArc");
    const projectId = async () => (await catalog.readCatalog()).data
      .find(project => path.relative(projectRoot, path.resolve(project.rootPath)) === "")?.id ?? null;
    // Pulls rewrite arc history, so the checkout's arc storage converts before the first one, as it does for core Git work.
    const arcStorage = new GitArcStorageLayout(async input => await gitArc.resolveLegacyOwner(input));
    const controller = new WorkbenchInstallationUpdateController({
      repoRoot: projectRoot, dataRoot: context.dataRootPath,
      transitions: createWorktreeGitTransitions(get("threadTransitions"), process.platform, {
        prepare: async (worktreePath, exclusive) => await arcStorage.ensure(worktreePath, exclusive),
      }),
      projectId,
      observe: async changed => {
        const id = await projectId();
        if (!id) throw new Error("The running checkout is not catalogued.");
        return snapshots.observe(id, changed, error => logProcess({ source: "UPDATE", subject: `project ${id} observation`, status: "failed", error }));
      },
      predict: (incomingPaths, target, signal) => dirt.predict(incomingPaths, target, signal),
      log: logProcess,
    });
    const unregister = get("daemonRequests").registerInstallationUpdate({
      pull: request => run("installationUpdate", async update => {
        const result = await update.pull(request);
        await dirt.refresh();
        return result;
      }, "installation pull"),
      dismissFailure: () => run("installationUpdate", update => update.dismissFailure(), "installation failure dismissal"),
    });
    return {
      registrations: { installationUpdate: controller },
      start: () => controller.start(),
      dispose: async () => { unregister(); await controller.dispose(); },
    };
  },
});
