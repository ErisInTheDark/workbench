/*
 * Exports:
 * - default reloadable node graph: declare only direct process roots; every parent owns its direct children.
 */
import type { DaemonProcessContext } from "./daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "./daemon-runtime-objects";
import { defineReloadableNodeGraph } from "./runtime/ReloadableNode";
import path from "node:path";
import {
  beginReloadSourceGeneration,
  cancelReloadSourceGeneration,
  completeReloadSourceGeneration,
} from "./lib/workbench/reload-source-observer";
import WorkbenchAgentCliNode from "./agent/WorkbenchAgentCliNode";
import WorkbenchDaemonFaultNode from "./runtime/WorkbenchDaemonFaultNode";
import OpenCodeServiceNode from "./providers/opencode/OpenCodeServiceNode";
import ClaudeSessionNode from "./providers/claude/ClaudeSessionNode";
import AntigravitySessionNode from "./providers/antigravity/AntigravitySessionNode";

const generation = beginReloadSourceGeneration();
const graph = (() => {
  try {
    const graph = defineReloadableNodeGraph<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>([
      WorkbenchDaemonFaultNode,
      WorkbenchAgentCliNode,
      // dxlint-ignore-start es-no-require-imports -- nodes load after generation starts
      require("./turn/WorkbenchTurnLifecycleNode").default,
      require("./runtime/WorkbenchTransitionLeaseNode").default,
      require("./database/WorkbenchDatabaseNode").default,
      require("./providers/codex/CodexLifecycleNode").default,
      require("./providers/codex/CodexRuntimeNode").default,
      // dxlint-ignore-end
      OpenCodeServiceNode,
      ClaudeSessionNode,
      AntigravitySessionNode,
    ]);
    const repoRoot = path.resolve(__dirname, "../..");
    const observations = completeReloadSourceGeneration(generation)
      .filter(filename => path.relative(repoRoot, filename).replace(/\\/gu, "/").startsWith("instructions/"))
      .map(filename => ({ scope: "server:instructions" as const, path: filename }));
    return { ...graph, sourceObservations: observations };
  } catch (error) {
    cancelReloadSourceGeneration(generation);
    throw error;
  }
})();

export default graph;
