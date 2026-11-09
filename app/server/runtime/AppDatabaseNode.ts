/*
 * Default export:
 * - AppDatabaseNode: own the reloadable SQLite connection and durable local registration.
 */
import path from "node:path";
import ReloadableNode from "workbench-shared/reload/ReloadableNode";

import WorkbenchAppStateRepository from "../state/WorkbenchAppStateRepository.ts";
import WorkbenchPresentationRepository from "../state/WorkbenchPresentationRepository.ts";
import type { AppProcessContext } from "./app-process-context.ts";
import type { AppRuntimeObjects } from "./app-runtime-objects.ts";
import AppStateNode from "./AppStateNode.ts";
import AppNetworkNode from "./AppNetworkNode.ts";
import AppWorkspaceNode from "./AppWorkspaceNode.ts";

interface AppDatabaseReloadState {
  checkpointPath: string | null;
  presentationCheckpointPath: string | null;
  releaseCandidate?(): Promise<void>;
}

export default ReloadableNode.define<AppProcessContext, AppRuntimeObjects, never>()({
  access: "operator",
  children: [AppStateNode, AppNetworkNode, AppWorkspaceNode],
  create: (context, build) => {
    const database = context.createDatabase(WorkbenchAppStateRepository);
    database.configureDiagnostics((level, message) => {
      if (level === "warn") context.processLogger.error("app", message.trimStart());
      else context.processLogger.line("app", message.trimStart());
    });
    const presentationDatabase = new WorkbenchPresentationRepository({
      databasePath: path.join(path.dirname(database.databasePath), "presentation-state.sqlite3"),
      onDiagnostic: message => context.processLogger.log("app", { source: "DB", subject: "presentation state", status: "warning", detail: message }),
    });
    const handoffState = build.handoffState as AppDatabaseReloadState | undefined;
    let detached = false;
    const close = async () => {
      const results = await Promise.allSettled([presentationDatabase.close(), database.close()]);
      const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "App databases could not both close.");
      detached = true;
    };
    if (handoffState) handoffState.releaseCandidate = close;
    return {
      beginHandoff: () => {
        const state: AppDatabaseReloadState = { checkpointPath: null, presentationCheckpointPath: null };
        return {
          waitForIdle: () => Promise.resolve(),
          expire: () => undefined,
          detach: async () => { await close(); return state; },
          resume: async () => {
            await state.releaseCandidate?.();
            await database.resume(state.checkpointPath ?? undefined);
            await presentationDatabase.resume(state.presentationCheckpointPath ?? undefined);
            detached = false;
          },
          commit: () => undefined,
        };
      },
      detachForReload: async () => {
        await close();
        return undefined;
      },
      dispose: async () => { if (!detached) await close(); },
      registrations: { database, presentationDatabase },
      start: async () => {
        await database.start(handoffState ? (backupPath) => { handoffState.checkpointPath = backupPath; } : undefined);
        await presentationDatabase.start(handoffState
          ? (backupPath) => { handoffState.presentationCheckpointPath = backupPath; } : undefined);
      },
    };
  },
  description: "Reload the app SQLite repository and schema boundary while preserving the durable database file.",
  lifecycle: "handoff",
  provides: ["database", "presentationDatabase"],
  requires: [],
  safeAll: false,
  scope: "client:database",
});
