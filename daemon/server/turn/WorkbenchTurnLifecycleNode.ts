/*
 * Exports:
 * - default WorkbenchTurnLifecycleNode: own shared recovery and tool catalogue revision above their dependants.
 */
import { logProcess } from "workbench-shared/process/process-log";
import type { DaemonProcessContext } from "../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../daemon-runtime-objects";
import ReloadableNode from "../runtime/ReloadableNode";
import CodexBridgeNode from "../providers/codex/CodexBridgeNode";
import WorkbenchToolRevisionController, { type WorkbenchToolRevisionState } from "../agent/WorkbenchToolRevisionController";
import WorkbenchCoreNode from "../core/WorkbenchCoreNode";
import WorkbenchAgentCommandNode from "../agent/WorkbenchAgentCommandNode";
import WorkbenchMcpNode from "../agent/WorkbenchMcpNode";
import WorkbenchRepoNode from "../git/WorkbenchRepoNode";
import WorkbenchWebSocketNode from "../transport/WorkbenchWebSocketNode";
import WorkbenchInstallationUpdateNode from "../runtime/WorkbenchInstallationUpdateNode";
import WorkbenchDaemonReloadController, { type WorkbenchDaemonReloadControllerState } from "../WorkbenchDaemonReloadController";
import WorkbenchReloadDirtController, { type WorkbenchReloadDirtControllerState } from "../runtime/WorkbenchReloadDirtController";
import WorkbenchTurnRecoveryController from "../WorkbenchTurnRecoveryController";
import OpenCodeBridgeNode from "../providers/opencode/OpenCodeBridgeNode";
import ClaudeBridgeNode from "../providers/claude/ClaudeBridgeNode";
import AntigravityBridgeNode from "../providers/antigravity/AntigravityBridgeNode";
import WorkbenchDaemonSleepController from "../WorkbenchDaemonSleepController";
import { loadedPackageDirectories } from "../../../shared/process/loaded-packages.mjs";

interface WorkbenchTurnLifecycleState {
  reloadController?: WorkbenchDaemonReloadControllerState;
  reloadDirt?: WorkbenchReloadDirtControllerState;
  toolRevision?: WorkbenchToolRevisionState;
  mcpGeneration?: WorkbenchToolRevisionState;
}

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [WorkbenchCoreNode, WorkbenchRepoNode, WorkbenchAgentCommandNode, WorkbenchMcpNode, CodexBridgeNode, OpenCodeBridgeNode, ClaudeBridgeNode, AntigravityBridgeNode, WorkbenchWebSocketNode, WorkbenchInstallationUpdateNode],
  create: (context, build) => {
    const state = build.handoffState as WorkbenchTurnLifecycleState | undefined;
    const daemonSleep = new WorkbenchDaemonSleepController(context.sleep);
    const toolRevision = new WorkbenchToolRevisionController(state?.toolRevision ?? state?.mcpGeneration);
    const reloadDirt = new WorkbenchReloadDirtController({
      dependencySources: [
        { kind: "loaded", scope: "server:process", loadedPackages: loadedPackageDirectories },
        { kind: "package", scope: "server:codex/runtime", importer: "daemon", name: "@openai/codex" },
      ],
      getSourceState: build.getSourceState,
      repoRoot: context.legacyMigrationProjectRoot,
      schemaManifests: [{ path: "shared/workbench/database/schema/releases.ts", label: "database" }],
    }, state?.reloadDirt);
    const reloadController = new WorkbenchDaemonReloadController({
      dirt: reloadDirt,
      executeBatch: context.executeReloadScopes,
      hardReload: context.hardReload,
      initialState: state?.reloadController,
    });
    let turnRecovery!: WorkbenchTurnRecoveryController;
    turnRecovery = new WorkbenchTurnRecoveryController(
      context.logTurnRecovery,
      async (label, task) => await context.runTurnRecoveryTask(turnRecovery, label, task),
    );
    let detached = false;
    const drain = async () => {
      turnRecovery.beginRuntimeDrain();
      await turnRecovery.waitForIdle();
      return {
        toolRevision: toolRevision.detachForReload(),
        reloadController: reloadController.detachForReload(),
        reloadDirt: reloadDirt.detachForReload(),
      } satisfies WorkbenchTurnLifecycleState;
    };
    return {
      beginHandoff: () => ({
        waitForIdle: async () => {
          await daemonSleep.suspend();
          turnRecovery.beginRuntimeDrain();
          await turnRecovery.waitForIdle();
        },
        expire: () => { turnRecovery.expireRuntimeDrain(); },
        detach: async () => {
          const nextState = await drain();
          detached = true;
          return nextState;
        },
        resume: () => {
          daemonSleep.resume();
          reloadDirt.resumeAfterFailedReload();
          reloadController.resumeAfterFailedReload();
          turnRecovery.resumeAfterFailedReload();
          detached = false;
        },
        commit: () => { turnRecovery.expireRuntimeDrain(); },
      }),
      beginRuntimeDrain: () => { turnRecovery.beginRuntimeDrain(); },
      expireRuntimeDrain: () => { turnRecovery.expireRuntimeDrain(); },
      detachForReload: async () => {
        const nextState = await drain();
        detached = true;
        return nextState;
      },
      dispose: async () => { await daemonSleep.dispose(); if (!detached) await drain(); },
      listRuntimeDrainPending: () => turnRecovery.listRuntimeDrainPending(),
      registrations: { toolRevision, reloadController, reloadDirt, turnRecovery, daemonSleep },
      start: async () => {
        const startedAt = performance.now();
        context.reportDiagnostic({
          source: "startup", operation: "reloadSourceBaseline", phase: "pending", elapsedMs: null,
        });
        await reloadDirt.start();
        context.reportDiagnostic({
          source: "startup", operation: "reloadSourceBaseline", phase: "completed",
          elapsedMs: performance.now() - startedAt,
        });
        if (process.env.WORKBENCH_STARTUP_DIAGNOSTICS === "1") {
          logProcess({ source: "RELOAD", subject: "reload-source baseline", status: "ready", elapsedMs: performance.now() - startedAt });
        }
        daemonSleep.refresh();
      },
    };
  },
  description: "Reload managed turn recovery and tool catalogue revision with their dependants.",
  lifecycle: "handoff",
  provides: ["toolRevision", "reloadController", "reloadDirt", "turnRecovery", "daemonSleep"],
  requires: [],
  safeAll: true,
  scope: "server:turns",
});
