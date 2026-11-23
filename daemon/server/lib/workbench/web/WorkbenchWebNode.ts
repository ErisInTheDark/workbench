/*
 * Exports:
 * - default WorkbenchWebNode: own agents' web search, page fetching and html reading, and the settings requests for the search
 *   provider; the search backend is resolved per call, so its provider reloading never reloads this node.
 */
import type { DaemonProcessContext } from "../../../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../../../daemon-runtime-objects";
import ReloadableNode from "../../../runtime/ReloadableNode";
import WorkbenchAgentCommandNode from "../../../agent/WorkbenchAgentCommandNode";
import WorkbenchServerSettings from "../settings/WorkbenchServerSettings";
import WorkbenchHtmlController from "../html/WorkbenchHtmlController";
import WorkbenchWebController from "./WorkbenchWebController";

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [WorkbenchAgentCommandNode],
  create: (_context, build) => {
    const files = build.get("threadFiles");
    const web = new WorkbenchWebController({
      settings: new WorkbenchServerSettings(build.get("database")),
      files,
      backend: async use => await build.run("webSearchBackend", use, "web search"),
    });
    const html = new WorkbenchHtmlController({ files, pages: web });
    const unregister = build.get("daemonRequests").registerWebSearch(web);
    return {
      registrations: { web, html },
      start: () => undefined,
      dispose: () => { unregister(); },
    };
  },
  description: "Reload agents' web search, page fetching and html reading.",
  lifecycle: "atomic",
  provides: ["web", "html"],
  requires: ["daemonRequests", "database", "threadFiles"],
  safeAll: true,
  scope: "server:web",
});
