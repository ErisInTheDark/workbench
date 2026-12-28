/*
 * Exports:
 * - default AntigravitySessionNode: own live `agy acp` processes so only an explicit harness reload interrupts Antigravity turns.
 */
import ReloadableNode from "../../runtime/ReloadableNode";
import type { DaemonProcessContext } from "../../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../../daemon-runtime-objects";
import AntigravityBridgeNode from "./AntigravityBridgeNode";
import AntigravitySessionHost from "./AntigravitySessionHost";

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "cli",
  children: [AntigravityBridgeNode],
  create: () => {
    const sessions = new AntigravitySessionHost();
    return {
      registrations: { antigravitySessions: sessions },
      hasPendingWork: () => sessions.hasPendingWork(),
      start: () => undefined,
      dispose: () => sessions.dispose(),
    };
  },
  description: "Restart Antigravity sessions, interrupting active Antigravity turns, and rebuild its bridge.",
  lifecycle: "atomic",
  provides: ["antigravitySessions"],
  requires: [],
  safeAll: false,
  destructive: true,
  scope: "harness:antigravity",
});
