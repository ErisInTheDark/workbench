/*
 * Exports:
 * - default WorkbenchMcpNode: own the wb MCP server, its caller-audience, local-capability, hosted-shell approval, mirrored-shell routing, scratch folder, wait interruption text and subagent shell policy ports, and HTTP router (including served vis pages) after core and topology parents are active.
 */
import type { DaemonProcessContext } from "../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../daemon-runtime-objects";
import ReloadableNode from "../runtime/ReloadableNode";
import WorkbenchAgentMcpController from "./WorkbenchAgentMcpController";
import WorkbenchDaemonHttpRouter from "../transport/WorkbenchDaemonHttpRouter";
import WorkbenchTranscriptAssetController from "../transcript/WorkbenchTranscriptAssetController";
import WorkbenchLocalImageController from "../transcript/WorkbenchLocalImageController";
import WorkbenchVisHttpController from "../vis/WorkbenchVisHttpController";
import ThreadFileUploadRoute from "../thread-files/ThreadFileUploadRoute";
import { getProcessWorkbenchAgentMcpRequestRegistry } from "./workbench-agent-mcp-request-registry";
import WorkbenchProviderDispatcher from "../providers/WorkbenchProviderDispatcher";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import { WorkbenchHarnessSchema } from "workbench-shared/workbench/thread/thread-state";
import { ThreadReferenceSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import WorkbenchMirrorShell from "../exec/WorkbenchMirrorShell";
import { getProcessNetworkRelay } from "../network/WorkbenchNetworkRelayController";
import { isSamePath } from "workbench-shared/same-path";
import { isDaemonWorkspacePath } from "../lib/daemon-workspace-paths";
import WorkbenchServerSettings from "../lib/workbench/settings/WorkbenchServerSettings";
import { matchSubagentShellRule, renderSubagentShellPolicyStopReason } from "../lib/workbench/subagent/subagent-shell-policy";

const REQUIRED_REGISTRATIONS = [
  "agentCommand",
  "mcpServers",
  "toolReveals",
  "threadWorkflow",
  "toolGuards",
  "approvals",
  "toolRevision",
  "database",
  "gitArc",
  "gitPeer",
  "harnesses",
  "projectCatalog",
  "projectFiles",
  "projectSnapshot",
  "reloadController",
  "threadGit",
  "threadHandoffs",
  "threadIdentity",
  "threadInstructions",
  "threadState",
] as const satisfies readonly (keyof DaemonRuntimeObjects)[];

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [],
  create: (context, build) => {
    const agentCommand = build.get("agentCommand");
    const providers = new WorkbenchProviderDispatcher(build.run);
    const toolRevision = build.get("toolRevision");
    const threadIdentity = build.get("threadIdentity");
    const threadState = build.get("threadState");
    const approvals = build.get("approvals");
    const settings = new WorkbenchServerSettings(build.get("database"));
    build.get("reloadController");
    const requestRegistry = getProcessWorkbenchAgentMcpRequestRegistry();
    const commandExecutorOwner = {};
    let commandExecutorActive = false;
    const activateCommandExecutor = () => {
      if (commandExecutorActive) return;
      requestRegistry.activateCommandExecutor(
        commandExecutorOwner,
        async (request, signal) => await agentCommand.executeStructuredRequest(request, signal),
      );
      commandExecutorActive = true;
    };
    let stopWaitObservation: (() => void) | null = null;
    const relay = getProcessNetworkRelay();
    const requireMirrors = () => {
      const mirrors = build.get("threadGit").mirrors;
      if (!mirrors) throw new Error("Thread mirrors are unavailable on this daemon.");
      return mirrors;
    };
    const mirrorShell = new WorkbenchMirrorShell({
      mirrors: {
        route: async (threadId, cwd) => await build.get("threadGit").mirrors?.route(threadId, cwd) ?? null,
        barrier: async (threadId, root) => await requireMirrors().barrier(threadId, root),
        pullBack: async (threadId, root, sendId) => await requireMirrors().pullBack(threadId, root, sendId),
      },
      call: async (caller, daemonId, call, signal) => {
        const outcome = await relay.request({
          kind: "execute", targetDaemonId: daemonId,
          caller: { threadId: WorkbenchThreadIdSchema.parse(caller.threadId), title: caller.title.slice(0, 512) }, call,
        }, signal);
        if (outcome.kind !== "ok") throw new Error(outcome.failure);
        return outcome.data;
      },
      title: async threadId => {
        const identity = threadIdentity.knownThread(ThreadReferenceSchema.parse(threadId));
        const entry = await threadState.controller.getCanonicalThreadEntry(identity.projectId, identity.threadId);
        return entry && entry.entryKind !== "draft" ? entry.title : "agent";
      },
    });
    const mcp = new WorkbenchAgentMcpController({
      isShuttingDown: () => context.isShuttingDown(),
      mirrorShell,
      tools: selector => {
        const key = installedProviderKeys.find(key => key === selector);
        if (!key) throw new Error(`Provider ${selector} is not installed.`);
        const tools = providers.get(key).tools;
        if (!tools) throw new Error(`Provider ${selector} does not support managed tools.`);
        return tools;
      },
      approveHostedShell: (request, signal) => approvals.request({
        harness: WorkbenchHarnessSchema.parse(request.caller.harness),
        threadId: request.caller.threadId, turnId: request.turnId, itemId: request.itemId, subject: request.subject,
        confirmBlockUntilUserAvailability: request.confirmBlockUntilUserAvailability,
      }, signal),
      readCallerEntry: async caller => {
        const project = await build.get("projectCatalog").resolveAgentEndpointProjectFromCwd(caller.cwd, { endpointName: "MCP tool audience", ownerThreadId: caller.threadId });
        const identity = threadIdentity.knownThread(caller.threadId);
        if (identity.projectId !== project.project.id) throw new Error("MCP caller ownership does not match its working directory.");
        return await threadState.controller.getCanonicalThreadEntry(project.project.id, caller.threadId);
      },
      isWorkbenchRootCaller: caller => isSamePath(caller.cwd, context.legacyMigrationProjectRoot),
      isDaemonCaller: caller => isDaemonWorkspacePath(caller.cwd),
      ensureScratch: async threadId => await build.run(
        "threadScratch", scratch => scratch.ensure(threadIdentity.knownThread(ThreadReferenceSchema.parse(threadId)).threadId), "Scratch folder"),
      readLocalCapabilities: () => settings.readLocalCapabilities(),
      readModeToolDenial: async (threadId, toolName, input) => await build.get("threadWorkflow").readToolDenial(threadId, toolName, input),
      checkToolGuards: async (threadId, toolName, input) => await build.get("toolGuards").check(threadId, toolName, input),
      isCompacting: threadId => build.get("threadHandoffs").isCompacting(threadId),
      readShellLimit: async (threadId, command) => {
        const rule = matchSubagentShellRule(await build.get("database").readSubagentShellLimitRules(threadId), command);
        return rule ? { limitMs: rule.limitMs, label: rule.label, reason: renderSubagentShellPolicyStopReason(rule) } : null;
      },
      keepToolResult: async (threadId, input, result) => await build.get("mcpServers").keepWorkbenchToolResult(threadId, input, result),
      spillToolOutput: async (threadId, text) => await build.get("mcpServers").spillToolOutput(threadId, text),
      revealTools: async (threadId, toolIds) => await build.get("toolReveals").reveal(threadId, toolIds),
      getReloadScopeCatalog: context.getReloadScopeCatalog,
      daemonOrigin: context.localDaemonOrigin,
      requestRegistry,
      renderWaitInterruption: async (threadId, tool, source) => await build.get("threadInstructions").threadInstruction(threadId, "wb/waits/interrupted.md", {
        tool,
        "sender.type": source.kind,
        "sender.id": source.kind === "agent" ? source.threadId : source.kind === "events" ? source.server : "",
      }),
    });
    const daemonHttp = new WorkbenchDaemonHttpRouter({
      agentCommand,
      gitArc: build.get("gitArc"),
      gitPeer: build.get("gitPeer"),
      localImages: new WorkbenchLocalImageController(),
      mcp,
      projectCatalog: build.get("projectCatalog"),
      projectFiles: build.get("projectFiles"),
      projectSnapshot: build.get("projectSnapshot"),
      threadGit: build.get("threadGit"),
      threadFileUploads: new ThreadFileUploadRoute((threadId, uploadId, name, body, signal) => build.run(
        "threadFiles", files => files.receive(threadId, uploadId, name, body, signal), "File upload")),
      transcriptAssets: new WorkbenchTranscriptAssetController(build.get("database")),
      vis: new WorkbenchVisHttpController({ serve: (sessionId, variant) => build.run("vis", vis => vis.serve(sessionId, variant), "Vis page") }),
    });
    return {
      afterCommit: () => {
        activateCommandExecutor();
        mcp.activateToolGeneration();
        stopWaitObservation ??= requestRegistry.subscribeThreadWaits(
          ({ threadId, waitingFor }) => threadState.controller.setThreadWaitState(threadIdentity.knownThread(threadId).threadId, waitingFor),
          nativeThreadId => {
            const binding = installedProviderKeys
              .map(key => threadIdentity.findNativeBinding(key, nativeThreadId))
              .find(binding => binding !== undefined);
            if (!binding) throw new Error("A retained MCP wait has no admitted provider binding.");
            return threadIdentity.workbenchIdForNative(binding);
          },
        );
        if (build.mode === "replacement") toolRevision.bump();
      },
      beginRuntimeDrain: () => { mcp.beginRuntimeDrain(); },
      dispose: () => {
        requestRegistry.releaseCommandExecutor(commandExecutorOwner);
        stopWaitObservation?.();
        stopWaitObservation = null;
        mcp.releaseRuntimeOwner();
      },
      expireRuntimeDrain: () => { mcp.expireRuntimeDrain(); },
      listRuntimeDrainPending: () => mcp.listRuntimeDrainPending().map(({ ageMs, policy, toolName }) => ({
        ageMs,
        label: `mcp ${toolName}${policy ? ` [${policy}]` : ""}`,
      })),
      registrations: { mcp, daemonHttp },
      start: async () => {
        if (build.mode === "replacement") await context.refreshWorkbenchPromptFiles();
      },
    };
  },
  description: "Reload the wb MCP server and daemon HTTP router.",
  lifecycle: "atomic",
  provides: ["mcp", "daemonHttp"],
  requires: REQUIRED_REGISTRATIONS,
  safeAll: true,
  scope: "server:mcp",
});
