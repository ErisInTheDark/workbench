/*
 * Exports:
 * - default AppCompilerNode: own reloadable esbuild and Tailwind watch lifecycles.
 */
import ReloadableNode from "workbench-shared/reload/ReloadableNode";
import type { WorkbenchFrontendGeneration } from "workbench-shared/frontend-generation";

import WorkbenchFrontendCompiler from "../WorkbenchFrontendCompiler.ts";
import type { AppProcessContext } from "./app-process-context.ts";
import type { AppRuntimeObjects } from "./app-runtime-objects.ts";

export default ReloadableNode.define<AppProcessContext, AppRuntimeObjects, never>()({
  access: "operator",
  children: [],
  create: (context, build) => {
    const logger = build.get("logger");
    const state = build.get("state");
    const readReactDevelopmentMode = () => context.captureReactDevelopmentMode(
      () => state.readGlobalPreference("reactDevelopmentMode") === true,
    );
    const compiler = context.createCompiler?.(logger, readReactDevelopmentMode)
      ?? new WorkbenchFrontendCompiler({
        logger,
        onDiagnostic: message => logger.log("app", { source: "APP", subject: "frontend compiler", status: "warning", detail: message }),
        outputDirectoryPath: context.outputDirectoryPath,
        readReactDevelopmentMode,
        repositoryRootPath: context.repositoryRootPath,
      });
    const previous = build.handoffState as { generation: WorkbenchFrontendGeneration | null } | undefined;
    if (previous) compiler.retainPublishedGeneration(previous.generation);
    const detach = async () => {
      await compiler.suspend();
      return { generation: compiler.getFrontendGeneration() };
    };
    return {
      afterCommit: () => {
        if (build.mode === "initial") return;
        void compiler.startWatching().catch((error: unknown) => {
          if (compiler.isRetirement(error)) return;
          logger.log("app", {
            source: "APP", subject: "replacement frontend build", status: "failed", detail: "the last successful frontend stays served", error,
          });
        });
      },
      beginHandoff: () => ({
        waitForIdle: () => compiler.suspend(),
        expire: () => {},
        detach,
        resume: () => compiler.resumeAfterFailedReload(),
        commit: () => compiler.close(),
      }),
      detachForReload: detach,
      dispose: () => compiler.close(),
      shutdown: () => compiler.shutdown(),
      registrations: { compiler },
      start: async () => { if (build.mode === "initial") await compiler.startWatching(); },
    };
  },
  description: "Reload esbuild and Tailwind compiler configuration and watch lifecycles.",
  lifecycle: "handoff",
  provides: ["compiler"],
  requires: ["logger", "state"],
  safeAll: false,
  scope: "client:compiler",
});
