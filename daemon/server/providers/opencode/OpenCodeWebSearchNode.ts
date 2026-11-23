/*
 * Exports:
 * - default OpenCodeWebSearchNode: offer the OpenCode service's websearch as the daemon's web search backend, reloadable without
 *   restarting the service.
 */
import ReloadableNode from "../../runtime/ReloadableNode";
import type { DaemonProcessContext } from "../../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../../daemon-runtime-objects";
import OpenCodeWebSearchBackend from "./OpenCodeWebSearchBackend";

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [],
  create: (_context, build) => ({
    registrations: { webSearchBackend: new OpenCodeWebSearchBackend(build.get("openCodeService")) },
    start: () => undefined,
    dispose: () => undefined,
  }),
  description: "Reload the OpenCode-backed web search agents use.",
  lifecycle: "atomic",
  provides: ["webSearchBackend"],
  requires: ["openCodeService"],
  safeAll: true,
  scope: "server:opencode/web-search",
});
