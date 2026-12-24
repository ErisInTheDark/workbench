/*
 * Exports:
 * - default WorkbenchLanguageNode: reloadable language sessions and shared document drafts, on their own node so other
 *   reloads keep each project's dxlint (its workspace scan and hosted servers) running.
 */
import path from "node:path";
import { logProcess } from "workbench-shared/process/process-log";
import ReloadableNode from "../runtime/ReloadableNode";
import type { DaemonProcessContext } from "../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../daemon-runtime-objects";
import WorkbenchWebSocketNode from "../transport/WorkbenchWebSocketNode";
import WorkbenchProjectDocumentController, { createLanguageDocumentDisk } from "./WorkbenchProjectDocumentController";
import WorkbenchProjectLanguageController from "./WorkbenchProjectLanguageController";

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent", children: [WorkbenchWebSocketNode], lifecycle: "atomic",
  scope: "server:language", safeAll: true,
  description: "Reload language sessions (restarting each project's dxlint) and drop shared document drafts.",
  provides: ["projectLanguage"],
  requires: ["projectCatalog", "daemonRequests"],
  create(context, { get }) {
    const catalog = get("projectCatalog");
    const resolveProjectById = (projectId: string) => catalog.resolveProjectById(projectId);
    const documents = new WorkbenchProjectDocumentController(createLanguageDocumentDisk(resolveProjectById),
      (subject, error) => logProcess({ source: "PROJECT", subject: `language document ${subject}`, status: "failed", error }));
    const sessions = new WorkbenchProjectLanguageController({
      resolveProjectById, documents, log: logProcess, copiesRoot: path.join(context.dataRootPath, "daemon", "dxlint"),
    });
    let unregister: (() => void) | null = null;
    return {
      registrations: { projectLanguage: { sessions, documents } },
      afterCommit: () => { unregister = get("daemonRequests").registerLanguage({ sessions, documents }); },
      start() {},
      dispose: async () => {
        unregister?.();
        await sessions.dispose();
      },
    };
  },
});
