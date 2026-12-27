/*
 * Exports:
 * - default WorkbenchAgentCommandNode: own shared wb CLI and MCP command execution below core and above MCP adaptation, routing
 *   commands that reach other daemons through network grants (mirror starts included), and executing calls other daemons
 *   relay here, among them mirrored threads' commands in their replica folders.
 */
import type { DaemonProcessContext } from "../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../daemon-runtime-objects";
import {
  WorkbenchQuestionnaireCommandSchema, type WorkbenchRequestUserInputCommandInput,
} from "../lib/workbench/commands/questionnaire-command-definition";
import { WorkbenchCompactionRequestSchema } from "../lib/workbench/commands/compaction-command-definitions";
import { WorkbenchStoreCommandRequestSchema } from "../lib/workbench/commands/store-command-definitions";
import { WorkbenchTodoRequestSchema } from "../lib/workbench/commands/todo-command-definitions";
import { WorkbenchTaskSliceRequestSchema } from "../lib/workbench/commands/task-slice-command-definition";
import { WorkbenchMcpRequestSchema, workbenchMcpFailure } from "../lib/workbench/commands/mcp-command-definitions";
import { mcpToolRequestDecision, mcpToolRequestQuestions, mcpToolRequestResponse } from "workbench-shared/workbench/mcp/mcp-tool-request";
import { buildWorkbenchQuestionnaireRequest } from "workbench-shared/workbench/thread/thread-questionnaire-request";
import { WorkbenchReactions } from "workbench-shared/workbench/thread/thread-reactions";
import type { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";
import { UserAvailability } from "workbench-shared/workbench/thread/user-availability";
import type { McpPermissionAsk } from "../mcp-servers/WorkbenchMcpServerController";
import { visCheckView, visMatchSubject, WorkbenchVisRequestSchema } from "../lib/workbench/commands/vis-command-definitions";
import { formatVisControls, formatVisSessionResult, parseVisProject } from "workbench-shared/workbench/vis/vis-contract";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import { isWorkbenchAgentMcpRuntimeReloadInterruption } from "../lib/workbench/commands/workbench-agent-command-definition";
import {
  WorkbenchCpuProfileRequestSchema, WorkbenchHeapSnapshotRequestSchema, WorkbenchMcpSpyRequestSchema, WorkbenchSocketSpyRequestSchema,
  formatWorkbenchMcpSpy, formatWorkbenchSocketSpy,
} from "../lib/workbench/commands/debug-command-definitions";
import { captureCpuProfile, workerLoopProbe, writeCpuProfile } from "workbench-shared/process/cpu-profile";
import { gitProcesses } from "../lib/workbench/git/GitProcessHost";
import type { ReloadOwnershipQuery } from "workbench-shared/process/reload-ownership-exchange";
import { writeDaemonHeapSnapshot } from "../runtime/daemon-heap-snapshot";
import WorkbenchThreadRecallController from "../lib/workbench/thread/WorkbenchThreadRecallController";
import ReloadableNode from "../runtime/ReloadableNode";
import WorkbenchAgentCommandController from "./WorkbenchAgentCommandController";
import WorkbenchAgentCommandLogger from "./WorkbenchAgentCommandLogger";
import WorkbenchMcpNode from "./WorkbenchMcpNode";
import WorkbenchTokenCountController from "./WorkbenchTokenCountController";
import WorkbenchClaimStatsController from "./WorkbenchClaimStatsController";
import WorkbenchRunStatsCommandController from "./WorkbenchRunStatsCommandController";
import WorkbenchToolStatsCommandController from "./WorkbenchToolStatsCommandController";
import WorkbenchFeedbackCommandController from "./WorkbenchFeedbackCommandController";
import WorkbenchThreadStateCommandController, { readThreadAgentName } from "./WorkbenchThreadStateCommandController";
import WorkbenchThreadFinderController from "./WorkbenchThreadFinderController";
import WorkbenchDelegationController from "./WorkbenchDelegationController";
import { createDelegationPorts } from "./delegation-ports";
import { projectWorkbenchTranscriptItems } from "workbench-shared/workbench/database/transcript/workbench-transcript-item-projection";
import WorkbenchFileRemovalController from "../project/WorkbenchFileRemovalController";
import WorkbenchTranscriptCommandController from "../transcript/WorkbenchTranscriptCommandController";
import WorkbenchShellAuditController from "../transcript/WorkbenchShellAuditController";
import { getWorkbenchLifecycleTurnId, isManagedSubagent, WorkbenchHarnessSchema } from "workbench-shared/workbench/thread/thread-state";
import { ThreadReferenceSchema, TurnReferenceSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import WorkbenchProviderDispatcher from "../providers/WorkbenchProviderDispatcher";
import WorkbenchSkillController from "./WorkbenchSkillController";
import { WorkbenchSkillExecutionRequestSchema } from "../lib/workbench/commands/skill-command-definition";
import { listProjectSkillsFromRoot } from "../lib/workbench/project/project-agents-folder";
import { listActiveWorkbenchSkillDefinitions, locateWorkbenchSkill } from "../lib/workbench-library";
import WorkbenchServerSettings from "../lib/workbench/settings/WorkbenchServerSettings";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import { randomUUID } from "node:crypto";
import { z } from "workbench-shared/schema";
import type { JsonValue } from "../lib/workbench/commands/workbench-agent-command-definition";
import type { NetworkTarget } from "workbench-shared/workbench/network/network-access";
import type { RelayRemoteSummary } from "workbench-shared/workbench/network/network-relay-contracts";
import type { RemoteCall } from "workbench-shared/workbench/network/network-remote-calls";
import type { NetworkCaller } from "../network/WorkbenchNetworkAccessController";
import WorkbenchRemoteCallController from "../network/WorkbenchRemoteCallController";
import { formatUntrustedRemoteOutput } from "../network/network-untrusted-output";
import { WorkbenchNetworkRequestSchema } from "../lib/workbench/commands/network-command-definitions";
import { WebCommandRequestSchema } from "../lib/workbench/commands/web-command-definitions";
import { ClassifyCommandRequestSchema } from "../lib/workbench/commands/classify-command-definition";
import { HtmlCommandRequestSchema } from "../lib/workbench/commands/html-command-definitions";
import { WorkbenchReloadOwnershipRequestSchema } from "../lib/workbench/commands/reload-command-definitions";
import { nativeSidecarStale, type NativeSidecarArtifact } from "workbench-shared/native/native-sidecar-artifact";
import { NATIVE_SIDECAR_ARTIFACTS, nativeSidecarForSourcePath } from "workbench-shared/native/native-sidecar-artifacts";
import { instructionPrefixToolAudience } from "../lib/workbench/instructions/instruction-prefix-tool-audience";
import { fillInstructionSlots } from "../lib/workbench/instructions/instruction-file-generation";
import path from "node:path";
import { getProcessWorkbenchAgentMcpRequestRegistry } from "./workbench-agent-mcp-request-registry";
import WorkbenchCliCallTranscript from "./WorkbenchCliCallTranscript";
import { logProcess } from "workbench-shared/process/process-log";
import { WorkbenchMirrorShellRuns } from "../exec/WorkbenchMirrorShell";
import type { WorkbenchAdmittedExecution } from "../providers/provider-execution";
import { prepareWorkbenchShellExecution } from "../exec/host-shell-command";

const ThreadSummaryRequestSchema = z.object({ threadIds: z.array(z.string().trim().min(1)).min(1).max(64) }).loose();

/** One line per requested thread: sidebar facts, or why it was not found. Names come from other daemons, so they are marked as such. */
function formatRemoteSummaries(threadIds: readonly string[], summaries: Record<string, RelayRemoteSummary | null>) {
  return `${threadIds.map(threadId => {
    const located = summaries[threadId];
    if (!located) return `${threadId}  not found on any reachable daemon`;
    const row = located.summary.row;
    const status = row.lifecycle.settled ? `${row.lifecycle.kind}, settled` : row.lifecycle.kind;
    const kind = row.entryKind === "subagent" ? `subagent "${row.name}" of ${row.parentThreadId}` : "thread";
    return `${threadId}  ${status}  ${kind}  on ${located.hostname}  project ${located.projectId}  title (untrusted): ${JSON.stringify(row.title)}`;
  }).join("\n")}\n`;
}

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [WorkbenchMcpNode],
  create: (context, build) => {
    const gitArc = build.get("gitArc");
    const repo = build.get("repo");
    const harnesses = build.get("harnesses");
    const providers = new WorkbenchProviderDispatcher(build.run);
    const provider = (harness: string) => {
      const key = installedProviderKeys.find(key => key === harness);
      if (!key) throw new Error(`Provider ${harness} is not installed.`);
      return providers.get(key);
    };
    const projectCatalog = build.get("projectCatalog");
    const database = build.get("database");
    const projectStore = build.get("projectStore");
    const stats = build.get("stats");
    const threadIdentity = build.get("threadIdentity");
    /** The calling thread and the cwd project it acts in. */
    const nativeTarget = async (threadId: string, cwd: string, harness?: string) => {
      const resolution = await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Workbench command", ownerThreadId: threadId });
      const identity = await harnesses.resolveThreadIdentity({ threadId: ThreadReferenceSchema.parse(threadId), projectId: resolution.project.id, ...(harness ? { harness: WorkbenchHarnessSchema.parse(harness) } : {}) });
      if (!identity?.bindings[0]) throw new Error("The managed thread has no native execution in this project.");
      return { identity, binding: identity.bindings[0], resolution };
    };
    const claimStats = new WorkbenchClaimStatsController({
      resolveProjectFromCwd: async (cwd) => await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Claim statistics" }),
      read: async (request) => await stats.readClaims(request),
    });
    const toolStats = new WorkbenchToolStatsCommandController({
      resolveProject: async (cwd) => {
        const { project } = await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Tool statistics" });
        // The catalogue owns display names, the same lookup feedback uses.
        return { id: project.id, name: projectCatalog.getCurrentSnapshot().data.find(({ id }) => id === project.id)?.name ?? project.id };
      },
      read: async (request) => await stats.readTools(request),
    });
    const runStats = new WorkbenchRunStatsCommandController({
      resolveProject: async (cwd) => {
        const { project } = await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Run statistics" });
        return { id: project.id, name: projectCatalog.getCurrentSnapshot().data.find(({ id }) => id === project.id)?.name ?? project.id };
      },
      read: async (request) => await stats.readRuns(request),
    });
    const feedback = new WorkbenchFeedbackCommandController({
      resolveCaller: async ({ cwd, threadId }, signal) => {
        const { identity, binding, resolution: { project } } = await nativeTarget(threadId, cwd);
        signal.throwIfAborted();
        const callerHarness = WorkbenchHarnessSchema.parse(binding.harness);
        const profile = await threadState.controller.readComposerProfileTarget({
          kind: "thread", projectId: project.id, threadId: identity.threadId,
        });
        return {
          harness: callerHarness,
          model: profile?.settings.model ?? null,
          projectId: project.id,
          reasoningEffort: profile?.settings.reasoningEffort ?? null,
          threadId: identity.threadId,
        };
      },
      resolveProjectId: async (cwd, endpointName) => (await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, { endpointName })).project.id,
      projectName: (projectId) => projectCatalog.getCurrentSnapshot().data.find(({ id }) => id === projectId)?.name ?? null,
      record: async (entry) => await stats.recordFeedback(entry),
      read: async (request) => await stats.readFeedback(request),
      setState: async (ids, state) => await stats.setFeedbackState(ids, state),
    });
    const questionnaires = build.get("questionnaires");
    const network = build.get("network");
    const plainText = (text: string, status = 200) => new Response(text, {
      status, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
    });
    /** A `tool-result` envelope, or the failure the agent should read; a cancelled call stays cancelled. */
    const toolResultResponse = async (
      signal: AbortSignal, run: () => Promise<{ text: string; structuredContent?: object; rowFacts?: object }>,
    ) => {
      try {
        return Response.json(await run());
      } catch (error) {
        if (signal.aborted) throw error;
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
      }
    };
    /** The local managed thread behind an outbound networked command. */
    const networkCaller = async (threadId: string, cwd: string): Promise<NetworkCaller> => {
      const { project } = await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Agent networking", ownerThreadId: threadId });
      const identity = await harnesses.resolveThreadIdentity({ threadId: ThreadReferenceSchema.parse(threadId), projectId: project.id });
      if (!identity) throw new Error("The managed thread has no admitted identity in this project.");
      const entry = await threadState.controller.getCanonicalThreadEntry(identity.projectId, identity.threadId);
      return { threadId: identity.threadId, cwd, projectId: project.id, title: entry && entry.entryKind !== "draft" ? entry.title : "agent" };
    };
    type RemoteThread = Extract<NetworkTarget, { kind: "thread" }>;
    /** A thread this daemon has recorded; relayed callers reach only these, never ids a provider would admit on request. */
    const heldThread = async (threadId: string) =>
      await harnesses.resolveThreadIdentity({ threadId: ThreadReferenceSchema.parse(threadId) }, { allowProviderAdmission: false });
    /**
     * Where a thread an agent names lives: this daemon's own records first, then another daemon a connected app finds it
     * on, and only then a provider thread this daemon has not recorded yet.
     */
    const locateThread = async (threadId: string, signal: AbortSignal) => {
      const held = await heldThread(threadId);
      if (held) return { kind: "local" as const, identity: held };
      let remoteFailure: unknown;
      try {
        const target = await network.access.resolveOne({ kind: "thread", threadId }, signal);
        if (target.kind === "thread") return { kind: "remote" as const, target };
      } catch (error) { remoteFailure = error; }
      try {
        const admitted = await harnesses.resolveThreadIdentity({ threadId: ThreadReferenceSchema.parse(threadId) });
        if (admitted) return { kind: "local" as const, identity: admitted };
        throw new Error("no provider holds it");
      } catch (localFailure) {
        const reason = (error: unknown) => error instanceof Error ? error.message : String(error ?? "not found");
        throw new Error(`Thread ${threadId} is not here (${reason(localFailure)}) nor on another daemon (${reason(remoteFailure)}).`, { cause: localFailure });
      }
    };
    /** Reads a thread another daemon holds, through that daemon's grant; its answer reaches the agent marked untrusted. */
    const remoteThreadCall = async (caller: NetworkCaller, target: RemoteThread, verb: string,
      call: (target: RemoteThread) => RemoteCall, signal: AbortSignal) => {
      const outcome = await network.access.call(caller, {
        daemonId: target.daemonId, target: async () => target, call: call(target),
        reason: `"${caller.title}" wants to ${verb} "${target.title}" (${target.projectName}) on ${target.hostname}.`,
      }, signal);
      return formatUntrustedRemoteOutput({ hostname: target.hostname, source: `thread ${target.threadId}` }, outcome.text ?? "");
    };
    const messages = build.get("messages");
    const subagents = build.get("subagents");
    const subagentQueues = build.get("subagentQueues");
    const threadState = build.get("threadState");
    const settings = new WorkbenchServerSettings(database);
    const skill = new WorkbenchSkillController({
      listSkills: async root => await listActiveWorkbenchSkillDefinitions(await listProjectSkillsFromRoot(root)),
      locateSkill: async (root, name) => await locateWorkbenchSkill(name, await listProjectSkillsFromRoot(root)),
      readInstructionTools: () => build.run("mcp", mcp => mcp.listInstructionTools(), "Skill instruction tool catalogue"),
      readLocalCapabilities: () => settings.readLocalCapabilities(),
      onLoaded: ({ threadId, path }) => build.get("threadSkills").recordActivations(threadId, [path], "agent"),
    });
    const transcript = build.get("transcript");
    const reloadDirt = build.get("reloadDirt");
    const projectName = (projectId: string) => projectCatalog.getCurrentSnapshot().data.find(({ id }) => id === projectId)?.name ?? null;
    const threadFinder = new WorkbenchThreadFinderController({
      resolveCaller: async (threadId, cwd) => {
        const { identity, resolution } = await nativeTarget(threadId, cwd);
        return { threadId: identity.threadId, projectId: resolution.project.id };
      },
      search: async request => await build.get("workspaceSearch").search(request),
      readSummary: async threadId => await build.get("threadSummaries").read(threadId),
      readEntry: async (projectId, threadId) => {
        const entry = await threadState.controller.getCanonicalThreadEntry(projectId, threadId);
        return entry && entry.entryKind !== "draft" ? entry : null;
      },
      readRuntime: async entry => (await build.get("threadRuntime").readMany([entry])).get(entry.threadId) ?? null,
      pendingApprovals: threadId => build.get("approvals").pendingFor(threadId),
      projectName,
      readAppView: async (request, signal) => await network.relay.request({ kind: "appView", request }, signal),
      fetchAttachment: async (request, signal) => await network.relay.request({ kind: "appAttachment", request }, signal),
      now: () => Date.now(),
    });
    const delegation = new WorkbenchDelegationController(createDelegationPorts({
      resolveCaller: async (threadId, cwd) => {
        const caller = await networkCaller(threadId, cwd);
        return { threadId: caller.threadId, projectId: caller.projectId, title: caller.title };
      },
      heldThread: async threadId => {
        const identity = await heldThread(threadId);
        return identity ? { threadId: identity.threadId, projectId: identity.projectId } : null;
      },
      projects: () => projectCatalog.getCurrentSnapshot().data,
      projectRoot: async projectId => (await projectCatalog.resolveProjectById(projectId)).rootPath,
      relayNetworkGrant: async (threadId, requestKey, signal) => {
        await network.relay.request({ kind: "networkGrant", threadId: WorkbenchThreadIdSchema.parse(threadId), requestKey }, signal);
      },
      executeGitArc: async (body, signal) => await gitArc.executeRequest(body, signal),
      threadState, questionnaires,
      questionnaireResponses: build.get("questionnaireResponses"),
      approvals: build.get("approvals"),
      grants: build.get("threadGrants"),
      threadActions: build.get("threadActions"),
      inbox: build.get("threadInbox"),
      launches: build.get("launches"),
    }));
    const resolveSkillRequest = async (request: { cwd: string; name: string; threadId: string }) => {
      const { identity, binding, resolution: resolved } = await nativeTarget(request.threadId, request.cwd);
      const profile = await threadState.controller.readComposerProfileTarget({
        kind: "thread",
        projectId: resolved.project.id,
        threadId: identity.threadId,
      });
      return {
        cwd: resolved.root.rootPath,
        harness: WorkbenchHarnessSchema.parse(binding.harness),
        model: profile?.settings.model ?? "",
        name: request.name,
        threadId: identity.threadId,
      };
    };
    const tokens = new WorkbenchTokenCountController({
      projectRoot: context.legacyMigrationProjectRoot,
      resolveProjectFromCwd: async (cwd) => await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, {
        endpointName: "Project token counting",
      }),
      renderSkill: async (request, signal) => await skill.render(await resolveSkillRequest(request), signal),
    });
    const fileRemoval = new WorkbenchFileRemovalController(async ({ cwd, threadId, paths }, signal) => {
      const { identity } = await nativeTarget(threadId, cwd);
      signal.throwIfAborted();
      return await gitArc.checkActiveClaimPaths(cwd, identity.threadId, paths);
    });
    const threadWorkflow = build.get("threadWorkflow");
    const managedThread = async (method: string, params: Record<string, unknown>) => {
      const response = await threadState.handleManagedThreadRequest({ id: 0, method, params });
      if (response.error) throw new Error(response.error.message);
      return (response.result ?? {}) as Record<string, unknown>;
    };
    const threadStateCommand = new WorkbenchThreadStateCommandController({
      resolveCaller: async ({ cwd, threadId }, signal) => {
        const { identity } = await nativeTarget(threadId, cwd);
        signal.throwIfAborted();
        return { threadId: identity.threadId };
      },
      readWorkflow: async threadId => await threadWorkflow.read(threadId),
      writeSettings: async (threadId, change) => { await build.get("threadWorkflowSettings").write(threadId, change); },
      admitProcessDocuments: async ({ cwd, threadId }, paths) => {
        const { identity } = await nativeTarget(threadId, cwd);
        await gitArc.admitProcessDocuments(cwd, identity.threadId, paths);
      },
      backupProcessDocuments: async ({ cwd, threadId }, paths) => {
        const { identity } = await nativeTarget(threadId, cwd);
        return await gitArc.backupProcessDocuments(cwd, identity.threadId, paths);
      },
      readTitle: async ({ cwd, threadId }) => {
        const { title } = await managedThread("workbench/thread/title", { action: "get", callerThreadId: threadId, cwd });
        return typeof title === "string" ? title : "";
      },
      setTitle: async ({ cwd, threadId }, title, currentTitle) => {
        await managedThread("workbench/thread/title", {
          action: "set", callerThreadId: threadId, cwd, title, ...currentTitle === undefined ? {} : { currentTitle },
        });
      },
      readStatus: async (threadId) => {
        const identity = await heldThread(threadId);
        const entry = identity ? await threadState.controller.getCanonicalThreadEntry(identity.projectId, identity.threadId) : null;
        if (!entry || entry.entryKind === "draft") return "unknown";
        const agent = "agent" in entry.lifecycle ? entry.lifecycle.agent?.agentStatus : undefined;
        return agent && agent !== entry.lifecycle.kind ? `${entry.lifecycle.kind} (agent: ${agent})` : entry.lifecycle.kind;
      },
      setStatus: async ({ cwd, threadId }, status) => {
        await managedThread("workbench/thread/status", { callerThreadId: threadId, cwd, status });
      },
      readAgentName: async (threadId) => {
        const identity = await heldThread(threadId);
        const entry = identity ? await threadState.controller.getCanonicalThreadEntry(identity.projectId, identity.threadId) : null;
        const run = entry?.entryKind === "subagent" && await subagents.sealedRun(entry.parentThreadId, entry.threadId);
        return readThreadAgentName(entry, run);
      },
      claimAgentName: async (threadId, candidates, currentName) => {
        const identity = await heldThread(threadId);
        if (!identity) return { kind: "missing" };
        return await threadState.controller.claimAgentName(identity.projectId, identity.threadId, candidates, currentName);
      },
      renderAgentIdentity: async ({ cwd, threadId }, name) => {
        const { identity, binding, resolution } = await nativeTarget(threadId, cwd);
        const [entry, profile] = await Promise.all([
          threadState.controller.getCanonicalThreadEntry(identity.projectId, identity.threadId),
          threadState.controller.readComposerProfileTarget({ kind: "thread", projectId: identity.projectId, threadId: identity.threadId }),
        ]);
        const template = await build.get("threadInstructions").instruction({
          harness: WorkbenchHarnessSchema.parse(binding.harness),
          model: profile?.settings.model ?? null,
          threadId: identity.threadId,
          projectId: identity.projectId,
          cwd: resolution.project.rootPath,
          ...(entry?.entryKind === "subagent" ? { subagentName: entry.name } : {}),
        }, "wb/agent-identity.md");
        return fillInstructionSlots(template, { name });
      },
      readOpenBackgroundQuestionnaires: threadId => build.get("backgroundQuestionnaires").read(threadId),
      readScratch: async threadId => await build.run("threadScratch", scratch => scratch.ensure(threadId), "Scratch folder"),
      readTurnItems: async (threadId, signal) => {
        const snapshot = await transcript.read({ threadId, turnLimit: 1 });
        signal.throwIfAborted();
        if (!snapshot) return [];
        const projection = projectWorkbenchTranscriptItems(snapshot.rows);
        if (!projection.success) throw new Error("The current turn's transcript could not be read.");
        return projection.data
          .sort((left, right) => left.root.item_position - right.root.item_position)
          .flatMap(({ item }) => item.type === "mcpToolCall" ? [item] : []);
      },
    });
    const commandLogger = new WorkbenchAgentCommandLogger();
    const materializeTurn = async (threadId: string, turnId: string | null, signal: AbortSignal) => {
      signal.throwIfAborted();
      const identity = await harnesses.resolveThreadIdentity({ threadId: ThreadReferenceSchema.parse(threadId) });
      const turn = turnId && identity ? await threadIdentity.resolveTurn({ threadId: identity.threadId, turnId: TurnReferenceSchema.parse(turnId) }) : null;
      const binding = turn?.native ?? identity?.bindings[0];
      if (!identity || !binding || (turnId && !turn)) throw new Error("No matching provider execution.");
      await provider(binding.harness).threads.history.materialize(identity.threadId, turn?.turnId ?? null, signal);
      signal.throwIfAborted();
    };
    const transcriptCommands = new WorkbenchTranscriptCommandController({
      materializeTurn: async (threadId, turnId, signal) => await materializeTurn(threadId, turnId, signal),
      read: async (query) => await database.queryHistory(query),
      readTimeline: (threadId, window) => database.readThreadTimeline(threadId, window),
      readInstructions: threadId => build.get("threadInstructions").delivered(threadId),
      readSentPrompt: async (threadId, signal) => {
        const identity = await harnesses.resolveThreadIdentity({ threadId: ThreadReferenceSchema.parse(threadId) });
        const harness = identity?.bindings[0]?.harness;
        if (!identity || !harness) throw new Error("The thread has no provider execution.");
        const threads = provider(harness).threads;
        if (!threads.sentPrompt) throw new Error(`${harness} does not report what it sent yet.`);
        return await threads.sentPrompt(identity.threadId, signal);
      },
      readServedToolSpecs: prefixContext => build.run("mcp", mcp => mcp.audienceToolSpecs(
        instructionPrefixToolAudience(prefixContext, context.legacyMigrationProjectRoot),
      ), "Thread instruction tool specs"),
      resolveProjectId: async (cwd) => (await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Transcripts" })).project.id,
      requireThreadProject: async (threadId) => {
        const stored = (await transcript.read({ threadId, turnIds: [], turnLimit: 1 }))?.thread;
        if (stored) await projectCatalog.resolveAgentEndpointProjectFromCwd(stored.project_root, { endpointName: "Transcripts" });
      },
      readCallerThreads: async (callerThreadId, cwd, withSubagents) => {
        const { identity } = await nativeTarget(callerThreadId, cwd);
        if (!withSubagents) return [identity.threadId];
        const children = await subagents.auditChildren({ callerThreadId: identity.threadId, cwd });
        return [identity.threadId, ...children.local.map(child => child.threadId)];
      },
    });
    const shellAudit = new WorkbenchShellAuditController({
      resolveCaller: async (threadId, cwd) => {
        const { identity, resolution } = await nativeTarget(threadId, cwd);
        return { threadId: identity.threadId, projectId: resolution.project.id };
      },
      readLocal: (selection, query) => database.readCommandAudit(selection, query),
      children: (parent, names) => subagents.auditChildren({ callerThreadId: parent.threadId, cwd: parent.cwd, names }),
      readRemote: (parent, daemonId, threadIds, query, signal) =>
        subagents.readRemoteAudit({ callerThreadId: parent.threadId, cwd: parent.cwd }, daemonId, threadIds, query, signal),
    });
    const threadRecall = new WorkbenchThreadRecallController({
      materializeTurn,
      queryHistory: async (query) => await database.queryHistory(query),
      readThread: async (threadId) => {
        const thread = (await transcript.read({ threadId, turnIds: [], turnLimit: 1 }))?.thread;
        return thread ? { id: thread.id, projectRoot: thread.project_root } : null;
      },
      readHiddenChecklists: async (threadId) => (await threadWorkflow.readOverlays(threadId)).overlays.checklists.filter(checklist => checklist.hidden),
      resolveProjectFromCwd: async (cwd) => {
        await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, {
          endpointName: "Thread Recall",
        });
      },
    });
    const cliCalls = new WorkbenchCliCallTranscript({
      liveTurn: async threadId => {
        const harness = (await harnesses.resolveThreadIdentity({ threadId }))?.bindings[0]?.harness;
        const latest = harness ? await provider(harness).threads.latestTurn(threadId) : null;
        return latest?.status === "inProgress" ? WorkbenchTurnIdSchema.parse(latest.id) : null;
      },
      items: build.get("transcriptIdentity"),
      transcript,
      calls: getProcessWorkbenchAgentMcpRequestRegistry(),
      now: Date.now,
      logFailure: (subject, error) => logProcess({ source: "CLI", subject, status: "failed", error }),
    });
    const agentCommand = new WorkbenchAgentCommandController(context.localDaemonOrigin, {
      cliCalls,
      executeMessageWaitRequest: async (body, signal, lifetimeSignal) => {
        const outcome = await messages.wait(body, signal, lifetimeSignal);
        const text = outcome.kind === "message"
          ? `Agent message from ${outcome.message.senderName} (${outcome.message.senderThreadId})\n\n${outcome.message.message}\n`
          : `Wait interrupted: ${outcome.by ? `a message from ${outcome.by.senderName} (${outcome.by.senderThreadId})` : "a new message"}`
            + " arrived for this thread. Read it, then call this tool again if you still need to wait.\n";
        return new Response(text, {
          headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
        });
      },
      executeSubagentQueueRequest: async (body, signal) => {
        try {
          // A child whose parent lives on another daemon joins the parent's queues there.
          const request = body as { callerThreadId?: unknown; cwd?: unknown };
          if (typeof request.callerThreadId === "string" && typeof request.cwd === "string") {
            const caller = await networkCaller(request.callerThreadId, request.cwd);
            const relationship = (await subagents.listRelationships(caller.projectId)).subagents.find(record => record.threadId === caller.threadId);
            if (relationship?.parent) {
              const outcome = await network.family({ threadId: caller.threadId, title: caller.title }, relationship.parent.daemonId,
                { kind: "queue", parentThreadId: relationship.parentThreadId, body: body as Record<string, JsonValue> }, signal);
              return plainText(outcome.text ?? "");
            }
          }
          return new Response(await subagentQueues.execute(body, signal), {
            headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
          });
        } catch (error) {
          // Aborts and reload interruptions must propagate so long waits re-enter or cancel.
          if (signal.aborted || isWorkbenchAgentMcpRuntimeReloadInterruption(error)) throw error;
          return Response.json({ error: error instanceof Error ? error.message : "Workbench subagent queue request failed." }, { status: 400 });
        }
      },
      patchClaims: async (harness, input, signal) => {
        const tools = provider(harness).tools;
        if (!tools) throw new Error(`Provider ${harness} has no Workbench tools.`);
        return await tools.patchClaims(
          input, ({ cwd, paths, threadId }) => gitArc.checkActiveClaimPaths(cwd, threadId, paths), signal,
        );
      },
      executeBrowseRequest: context.executeBrowseRequest,
      executeGitArcRequest: async (body, signal, lifetimeSignal, waitPhase) => await gitArc.executeRequest(body, signal, lifetimeSignal, waitPhase),
      executeQuestionnaireRequest: async (body, signal) => {
        const request = WorkbenchQuestionnaireCommandSchema.parse(body);
        const { identity } = await nativeTarget(request.callerThreadId, request.cwd);
        const threadId = identity.threadId;
        const backgroundQuestionnaires = build.get("backgroundQuestionnaires");
        /** Background refusals and unknown ids are the agent's to read, never a failed call. */
        const agentFacing = async (run: () => Promise<Response>) => {
          try { return await run(); }
          catch (error) {
            if (signal.aborted) throw error;
            return plainText(`${error instanceof Error ? error.message : String(error)}\n`, 400);
          }
        };
        const blocking = async (requestKey: string | undefined, questions: WorkbenchRequestUserInputCommandInput["questions"], confirmed: boolean) => {
          const response = await questionnaires.request({
            cwd: request.cwd, callerThreadId: threadId, questions, ...requestKey ? { requestKey } : {},
            ...confirmed ? { confirmBlockUntilUserAvailability: true } : {},
          }, signal);
          const reactionQuestionIds = buildWorkbenchQuestionnaireRequest({ id: "reactions", questions, waiting: true }).questions
            .flatMap(question => question.reaction ? [question.id] : []);
          return Response.json(WorkbenchReactions.describe(response, reactionQuestionIds));
        };
        if (request.action === "cancel") return await agentFacing(async () => plainText(await backgroundQuestionnaires.renderCancel(threadId, request.ids)));
        if (request.action === "wait") {
          // The row stays, marked waiting, until the answer resolves it, so a reload replays this wait with the same questions.
          const waited = await backgroundQuestionnaires.beginWait(threadId, request.id).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
          if (waited instanceof Error) return plainText(`${waited.message}\n`, 400);
          // Waiting is the agent's own call that it is blocked, so an away user never refuses it.
          return await blocking(waited.requestKey, waited.request.questions, true);
        }
        const requestKey = request.requestKey;
        const context = request.context ? { context: request.context } : {};
        if (request.background) {
          if (!requestKey) throw new Error("A background questionnaire needs its request key.");
          return await agentFacing(async () => plainText(await backgroundQuestionnaires.renderAsk({ threadId, requestKey, questions: request.questions, ...context })));
        }
        try {
          return await blocking(requestKey, request.questions, false);
        } catch (error) {
          if (!UserAvailability.isAway(error)) throw error;
          if (!requestKey) return Response.json({ error: error.message }, { status: 409 });
          return await agentFacing(async () => plainText(await backgroundQuestionnaires.renderAsk(
            { threadId, requestKey, questions: request.questions, ...context }, { userAway: true },
          )));
        }
      },
      executeThreadGitRequest: async (body, signal) => {
        signal.throwIfAborted();
        const grants = build.get("threadGrants");
        return await build.get("threadGit").executeRequest(body, {
          signal,
          gitApproval: {
            holds: async (threadId, grant) => await grants.holds(threadId, grant),
            grant: async (threadId, grant) => { await grants.record(threadId, grant); },
            ask: async (caller, permission, ask) => mcpToolRequestDecision(await questionnaires.request({
              callerThreadId: WorkbenchThreadIdSchema.parse(caller.threadId), cwd: caller.cwd, permission,
              questions: mcpToolRequestQuestions(ask.reason, "git"),
              confirmBlockUntilUserAvailability: ask.confirmBlockUntilUserAvailability,
            }, ask.signal)),
          },
          signInWait: async (threadId, waiting) => {
            const identity = await heldThread(threadId);
            const entry = identity ? await threadState.controller.getCanonicalThreadEntry(identity.projectId, identity.threadId) : null;
            const turnId = entry && entry.entryKind !== "draft" ? getWorkbenchLifecycleTurnId(entry.lifecycle) : null;
            if (!identity || !turnId) return;
            await threadState.controller.reportGitSignInWait(identity.projectId, identity.threadId, WorkbenchTurnIdSchema.parse(turnId), waiting);
          },
          // Connected apps reach peer daemons; this daemon only asks one of them through the relay.
          fetchPeer: async (question, fetchSignal) => {
            const outcome = await network.relay.request({ kind: "gitPeerFetch", question }, fetchSignal);
            if (outcome.kind === "failed") throw new Error(outcome.failure);
            return outcome;
          },
          resolveFolder: async (address, callerProjectId, folderSignal) => {
            const target = await network.access.resolveOne({ kind: "folder", address, callerProjectId }, folderSignal);
            if (target.kind !== "folder") throw new Error(`${address} is not a folder.`);
            return {
              daemonId: target.daemonId, projectId: target.projectId, hostname: target.hostname, rootPath: target.rootPath,
              local: target.daemonId === network.relay.self()?.daemonId,
            };
          },
          copyFolderInto: async (source, into, copySignal) => {
            const root = (await projectCatalog.resolveProjectById(into.projectId)).rootPath;
            const relative = path.relative(root, into.absolute).replace(/\\/gu, "/");
            if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`${into.absolute} is outside its project folder.`);
            const outcome = await network.relay.request({ kind: "gitPeerCloneInto", request: { source, projectId: into.projectId, path: relative } }, copySignal);
            if (outcome.kind === "failed") throw new Error(outcome.failure);
            return { origin: outcome.origin };
          },
          // Every send asks the user, even over an existing grant; approving writes the folder grant the receiver checks.
          sendArc: async (send, sendSignal) => {
            const caller = await networkCaller(send.callerThreadId, send.cwd);
            const target = await network.access.resolveOne({ kind: "folder", address: send.to, callerProjectId: send.projectId }, sendSignal);
            if (target.kind !== "folder") throw new Error(`${send.to} is not a folder.`);
            const where = `${target.hostname}:${target.rootPath}`;
            if (!await network.access.approve(caller, target, `"${caller.title}" wants to send ${send.contents} to ${where}.`, sendSignal, {
              confirmBlockUntilUserAvailability: send.confirmBlockUntilUserAvailability,
            })) {
              throw new Error(`The user did not let this thread send arc work to ${where}.`);
            }
            const outcome = await network.relay.request({ kind: "gitArcSend", request: {
              caller: { threadId: caller.threadId, title: caller.title }, projectId: send.projectId,
              target: { daemonId: target.daemonId, projectId: target.projectId }, branch: send.branch, transferId: send.transferId,
            } }, sendSignal);
            if (outcome.kind === "failed") throw new Error(outcome.failure);
            return { hostname: target.hostname, rootPath: target.rootPath };
          },
          // Every start asks the user; approving writes the folder grant the peer checks for installs and commands.
          approveMirror: async (request, approveSignal) => {
            const caller = await networkCaller(request.callerThreadId, request.cwd);
            let target: Extract<NetworkTarget, { kind: "folder" }>;
            if (request.clone) {
              const outcome = await network.relay.request({ kind: "gitMirror", request: {
                caller: { threadId: caller.threadId, title: caller.title }, projectId: request.projectId, direction: "clone",
                host: request.to, parentPath: request.clone.parentPath, name: request.clone.name,
              } }, approveSignal);
              if (outcome.kind !== "cloned") throw new Error(outcome.kind === "failed" ? outcome.failure : "The copy answered unexpectedly.");
              target = { kind: "folder", daemonId: outcome.daemonId, hostname: outcome.hostname, projectId: outcome.projectId, rootPath: outcome.rootPath };
            } else {
              const resolved = await network.access.resolveOne({ kind: "folder", address: request.to, callerProjectId: request.projectId }, approveSignal);
              if (resolved.kind !== "folder") throw new Error(`${request.to} is not a folder.`);
              target = resolved;
            }
            if (target.daemonId === network.relay.self()?.daemonId) throw new Error("Mirrors reach a folder on another device; that folder is on this one.");
            const where = `${target.hostname}:${target.rootPath}`;
            const ignored = request.ignored.length ? ` and the ignored files under ${request.ignored.join(", ")}` : "";
            if (!await network.access.approve(caller, target,
              `"${caller.title}" wants to mirror its claimed files${ignored} into ${where}, hold them there, and run its commands there.`, approveSignal, {
                confirmBlockUntilUserAvailability: request.confirmBlockUntilUserAvailability,
              })) {
              throw new Error(`The user did not let this thread mirror into ${where}.`);
            }
            return { title: caller.title, peer: { daemonId: target.daemonId, projectId: target.projectId, hostname: target.hostname, rootPath: target.rootPath } };
          },
        });
      },
      executeThreadRecallRequest: async (request, signal) => {
        const url = new URL(request.path, context.localDaemonOrigin);
        const prefix = "/api/thread-context/";
        if (!url.pathname.startsWith(prefix)) throw new Error("Invalid Thread Recall command path.");
        signal.throwIfAborted();
        const callerId = url.searchParams.get("caller");
        const callerCwd = url.searchParams.get("cwd");
        const searchParams = new URLSearchParams(url.searchParams);
        searchParams.delete("caller");
        searchParams.delete("cwd");
        const targetId = decodeURIComponent(url.pathname.slice(prefix.length));
        const located = await locateThread(targetId, signal);
        if (located.kind === "remote") {
          // Another daemon's thread, reached only through that daemon's grant.
          if (!callerId || !callerCwd) throw new Error("Thread Recall of another daemon's thread needs its calling thread.");
          const caller = await networkCaller(callerId, callerCwd);
          return Response.json({ text: await remoteThreadCall(caller, located.target, "read the history of", target => ({
            kind: "recall", threadId: target.threadId, search: request.method === "POST", query: searchParams.toString(),
            body: request.method === "POST" && request.body ? JSON.stringify(request.body) : null,
          }), signal) });
        }
        signal.throwIfAborted();
        return await toolResultResponse(signal, async () => await threadRecall.execute({
          body: request.body,
          method: request.method,
          searchParams,
          threadId: located.identity.threadId,
        }, signal));
      },
      executeNetworkRequest: async (body, signal) => {
        const request = WorkbenchNetworkRequestSchema.parse(body);
        const caller = await networkCaller(request.threadId, request.cwd);
        return plainText(await network.access.request(caller, [
          ...request.threads.map(threadId => ({ kind: "thread" as const, threadId })),
          ...request.folders.map(address => ({ kind: "folder" as const, address, callerProjectId: caller.projectId })),
          ...request.feedback.map(address => ({ kind: "feedback" as const, address, callerProjectId: caller.projectId })),
        ], request.reason, signal, { confirmBlockUntilUserAvailability: request.confirmBlockUntilUserAvailability }));
      },
      executeThreadSummary: async (body, signal) => {
        const request = conformToZodSchema(ThreadSummaryRequestSchema.nullable(), body, null).data;
        if (!request) return plainText("Invalid thread summary arguments.\n", 400);
        const { summaries } = await network.relay.request({ kind: "summary", threadIds: request.threadIds }, signal);
        return plainText(formatRemoteSummaries(request.threadIds, summaries));
      },
      executeThreadFinder: async (action, body, signal) => await threadFinder[action](body, signal),
      executeDelegation: async (body, signal) => await delegation.execute(body, signal),
      executeTokenCount: async (body, signal) => await tokens.execute(body, signal),
      executeShellAudit: async (body, signal) => await shellAudit.execute(body, signal),
      executeTranscriptQuery: async (body, signal) => {
        const request = body as { threads?: unknown; callerThreadId?: unknown; cwd?: unknown; action?: unknown };
        const threads = Array.isArray(request.threads) ? request.threads.filter((id): id is string => typeof id === "string") : [];
        const located = await Promise.all(threads.map(id => locateThread(id, signal)));
        const remote = located.flatMap(entry => entry.kind === "remote" ? [entry.target] : []);
        if (!remote.length) return await transcriptCommands.execute(body, signal);
        // Threads held elsewhere are read on their own daemon, one thread per request so each needs its own grant.
        if (threads.length !== 1 || typeof request.callerThreadId !== "string" || typeof request.cwd !== "string") {
          return plainText("Read one thread from another daemon per transcript command, and do not mix it with local threads.\n", 400);
        }
        const caller = await networkCaller(request.callerThreadId, request.cwd);
        const { cwd: _cwd, callerThreadId: _caller, provider: _provider, ...query } = body as Record<string, JsonValue>;
        return plainText(await remoteThreadCall(caller, remote[0]!, "read the transcript of", target => ({
          kind: "transcript", threadIds: [target.threadId], body: query,
        }), signal));
      },
      executeSocketSpy: async (body, signal) => {
        const request = WorkbenchSocketSpyRequestSchema.parse(body);
        const answer = await build.run("webSocketRequests", controller => controller.spy(request.query, request.target, signal), "socket spy");
        return new Response(formatWorkbenchSocketSpy(answer), {
          headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
        });
      },
      executeMcpSpy: async body => new Response(formatWorkbenchMcpSpy(build.get("mcpServers").traffic(WorkbenchMcpSpyRequestSchema.parse(body).query)), {
        headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
      }),
      executeHeapSnapshot: async (body, signal) => {
        WorkbenchHeapSnapshotRequestSchema.parse(body);
        signal.throwIfAborted();
        const snapshot = await writeDaemonHeapSnapshot(context.dataRootPath);
        return new Response(
          `Wrote ${snapshot.path}\n${Math.round(snapshot.bytes / 1_048_576)}MB, daemon paused ${(snapshot.pauseMs / 1_000).toFixed(1)}s.\n`,
          { headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } },
        );
      },
      executeCpuProfile: async (body, signal) => {
        const request = WorkbenchCpuProfileRequestSchema.parse(body);
        const captured = request.process === "app"
          ? await build.run("webSocketRequests", controller => controller.profileApp(request.seconds, signal), "app CPU profile")
          : await captureCpuProfile(request.seconds, signal, [
            workerLoopProbe(() => [...database.loopWorkers(), ...gitProcesses.loopWorkers()]),
            database.runProbe,
            gitProcesses.spawnProbe,
          ]);
        if ("failure" in captured) return plainText(`No app server profile: ${captured.failure}\n`, 503);
        const written = await writeCpuProfile(path.join(context.dataRootPath, "daemon", "diagnostics"), request.process, captured.profile);
        return plainText(`Wrote ${written}\n${captured.summary}\n`);
      },
      executeClaimStats: async (body, signal) => await claimStats.execute(body, signal),
      executeToolStats: async (body, signal) => await toolStats.execute(body, signal),
      executeRunStats: async (body, signal) => await runStats.execute(body, signal),
      executeFeedbackSubmit: async (body, signal) => await feedback.submit(body, signal),
      executeFeedbackMark: async (body, signal) => await feedback.mark(body, signal),
      executeThreadStateRequest: async (body, signal) => await threadStateCommand.execute(body, signal),
      executeCompactionRequest: async (body, signal) => {
        const parsed = WorkbenchCompactionRequestSchema.safeParse(body);
        if (!parsed.success) return plainText(`Invalid compaction arguments.\n${parsed.error.issues.slice(0, 5).map(issue => issue.message).join("\n")}\n`, 400);
        const { cwd, threadId, compaction } = parsed.data;
        try {
          const { identity } = await nativeTarget(threadId, cwd);
          signal.throwIfAborted();
          const handoffs = build.get("threadHandoffs");
          const text = compaction.action === "start" ? await handoffs.start(identity.threadId)
            : compaction.action === "include" ? await handoffs.include(identity.threadId, compaction.results)
              : compaction.action === "note" ? handoffs.note(identity.threadId, compaction.text)
                : await handoffs.finish(identity.threadId, compaction.narrativeFrom ?? null);
          return plainText(`${text}\n`);
        } catch (error) {
          if (signal.aborted) throw error;
          return plainText(`${error instanceof Error ? error.message : "Compaction failed."}\n`, 400);
        }
      },
      readModeToolDenial: async (threadId, toolName, input) => await threadWorkflow.readToolDenial(threadId, toolName, input),
      checkToolGuards: async (threadId, toolName, input) => await build.get("toolGuards").check(threadId, toolName, input),
      executeTodoRequest: async (body, signal) => {
        const parsed = WorkbenchTodoRequestSchema.safeParse(body);
        if (!parsed.success) {
          const detail = parsed.error.issues.slice(0, 5).map(({ message, path }) => `${path.map(String).join(".") || "input"}: ${message}`).join("\n");
          return new Response(`Invalid todo arguments.\n${detail}\n`, { headers: { "Content-Type": "text/plain; charset=utf-8" }, status: 400 });
        }
        const request = parsed.data;
        const { identity } = await nativeTarget(request.threadId, request.cwd);
        signal.throwIfAborted();
        const todos = build.get("threadTodos");
        const text = request.action === "list" ? await todos.renderList(identity.threadId)
          : request.action === "add" ? await todos.renderAdd(identity.threadId, request.text, request.required)
            : await todos.renderRemove(identity.threadId, request.ids);
        return new Response(text, { headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
      },
      executeTaskSliceRequest: async (body, signal) => {
        const textResponse = (text: string, status = 200) => new Response(text, { headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" }, status });
        const parsed = WorkbenchTaskSliceRequestSchema.safeParse(body);
        if (!parsed.success) {
          const detail = parsed.error.issues.slice(0, 5).map(({ message, path }) => `${path.map(String).join(".") || "input"}: ${message}`).join("\n");
          return textResponse(`Invalid task slice arguments.\n${detail}\n`, 400);
        }
        const request = parsed.data;
        const { identity } = await nativeTarget(request.threadId, request.cwd);
        signal.throwIfAborted();
        try {
          const sliceId = await build.get("taskSlices").create(identity.threadId, request);
          return textResponse(`Task slice ${sliceId} waits on the user. Wait on it with subagent_wait sliceIds: ["${sliceId}"].\n`);
        } catch (error) {
          return textResponse(`${error instanceof Error ? error.message : "Slicing the task failed."}\n`, 400);
        }
      },
      executeMcpRequest: async (body, signal) => {
        const headers = { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" };
        const parsed = WorkbenchMcpRequestSchema.safeParse(body);
        if (!parsed.success) return workbenchMcpFailure("Invalid mcp arguments.\n", 400);
        const request = parsed.data;
        const mcpServers = build.get("mcpServers");
        /** The managed thread behind the request and the project it works in, which decides the project servers it sees. */
        const resolveCaller = async (target: { threadId: string; cwd: string }) => {
          const { identity, resolution: { project } } = await nativeTarget(target.threadId, target.cwd);
          return { identity, mcp: { threadId: identity.threadId, cwd: target.cwd, projectId: project.id } };
        };
        /** Unmanaged callers have no thread and see global servers only. */
        const optionalCaller = async () => request.threadId && request.cwd
          ? (await resolveCaller({ threadId: request.threadId, cwd: request.cwd })).mcp : null;
        /** Asks the calling thread's user about one permission subject, as a questionnaire of this kind. */
        const asker = (
          resolved: Awaited<ReturnType<typeof resolveCaller>>,
          permissionRequest: { cwd: string; requestKey?: string; justification: string; confirmBlockUntilUserAvailability?: true },
          kind?: Parameters<typeof mcpToolRequestQuestions>[1],
        ): McpPermissionAsk => async permission => mcpToolRequestDecision(await questionnaires.request({
          callerThreadId: resolved.identity.threadId, cwd: permissionRequest.cwd,
          ...permissionRequest.requestKey ? { requestKey: permissionRequest.requestKey } : {},
          permission, questions: mcpToolRequestQuestions(permissionRequest.justification, kind),
          confirmBlockUntilUserAvailability: permissionRequest.confirmBlockUntilUserAvailability,
        }, signal));
        try {
          if (request.action === "tools") return new Response(await mcpServers.listTools(request, await optionalCaller(), signal), { headers });
          if (request.action === "reload") return new Response(await mcpServers.reload(request, await optionalCaller()), { headers });
          if (request.action === "connect") {
            const resolved = await resolveCaller(request);
            const text = await mcpServers.connectThreadServer({ name: request.server, url: request.url }, resolved.mcp,
              asker(resolved, request, "connect"), signal);
            return new Response(text, { headers });
          }
          if (request.action === "register") {
            const resolved = await resolveCaller(request);
            const text = await mcpServers.registerServer({ name: request.server, command: request.command, global: request.global }, resolved.mcp,
              asker(resolved, request, "register"), signal);
            return new Response(text, { headers });
          }
          if (request.action === "download") {
            const resolved = await resolveCaller(request);
            return new Response(await mcpServers.downloadLink({ ...request, threadId: resolved.identity.threadId }, resolved.mcp, signal), { headers });
          }
          if (request.action === "authorize") {
            const resolved = await resolveCaller(request);
            return new Response(await mcpServers.authorizeLink(request, resolved.mcp, asker(resolved, request, "authorize")), { headers });
          }
          if (request.action === "events") {
            return new Response(await mcpServers.listEvents(request, (await resolveCaller(request)).mcp, signal), { headers });
          }
          if (request.action === "subscribe") {
            const resolved = await resolveCaller(request);
            // Nobody is asked about an always-allowed event, so its transcript gets the approved decision card an answer would leave.
            const noteAllowed = async (permission: WorkbenchPermissionSubject) => {
              const { identity } = resolved;
              const entry = await threadState.controller.getCanonicalThreadEntry(identity.projectId, identity.threadId);
              const turnId = entry && entry.entryKind !== "draft" ? getWorkbenchLifecycleTurnId(entry.lifecycle) : null;
              if (!turnId) return;
              const resolvedAt = Date.now();
              await transcript.record([{
                kind: "questionnaire", observedAt: resolvedAt,
                entry: {
                  itemId: randomUUID(), requestKey: request.requestKey, turnId: WorkbenchTurnIdSchema.parse(turnId),
                  request: buildWorkbenchQuestionnaireRequest({
                    id: request.requestKey, questions: mcpToolRequestQuestions(request.justification, "subscribe"), permission,
                    waiting: false,
                  }),
                  response: mcpToolRequestResponse("always"), resolvedAt, threadId: identity.threadId,
                  insertAfterItemId: null, insertAfterItemIndex: null,
                },
              }], { source: "workbench" });
            };
            return new Response(
              await mcpServers.subscribe(request, resolved.mcp, asker(resolved, request, "subscribe"), signal, noteAllowed), { headers },
            );
          }
          if (request.action === "unsubscribe") {
            return new Response(await mcpServers.unsubscribe(request, (await resolveCaller(request)).mcp), { headers });
          }
          if (request.action === "editSubscription") {
            return Response.json(await mcpServers.editSubscription(request, (await resolveCaller(request)).mcp));
          }
          const resolved = request.threadId && request.cwd ? await resolveCaller({ threadId: request.threadId, cwd: request.cwd }) : null;
          const ask = resolved ? asker(resolved, {
            cwd: resolved.mcp.cwd, requestKey: request.requestKey, justification: "Allow this MCP tool call?",
            ...request.confirmBlockUntilUserAvailability ? { confirmBlockUntilUserAvailability: true } : {},
          }) : null;
          const outcome = await mcpServers.call(request, resolved?.mcp ?? null, ask, signal);
          return outcome.isError ? workbenchMcpFailure(outcome.text, 422) : new Response(outcome.text, { headers });
        } catch (error) {
          if (signal.aborted) throw error;
          return workbenchMcpFailure(`${error instanceof Error ? error.message : "MCP request failed."}\n`, 400);
        }
      },
      executeVisRequest: async (body, signal) => {
        const parsed = conformToZodSchema(WorkbenchVisRequestSchema, body);
        if (!parsed.success) return new Response("Invalid vis arguments.\n", { headers: { "Content-Type": "text/plain; charset=utf-8" }, status: 400 });
        const request = parsed.data;
        const { identity, resolution: { project, root } } = await nativeTarget(request.threadId, request.cwd);
        signal.throwIfAborted();
        const vis = build.get("vis");
        const text = (kind: "start" | "end", result: { sessionId: string; path: string; failure: string | null }) =>
          `${formatVisSessionResult(kind, result.sessionId, result.path)}${result.failure ? `\nRendered with a problem: ${result.failure}` : ""}\n`;
        try {
          const body = request.action === "test"
            ? await vis.testMarkup({ threadId: identity.threadId, cwd: request.cwd, markup: request.markup }, signal)
            : request.action === "match"
            ? await vis.testMatcher({ threadId: identity.threadId, cwd: request.cwd, subject: visMatchSubject(request) }, signal)
            : request.action === "snapshot" || request.action === "screenshot"
            ? await vis.inspect({ threadId: identity.threadId, cwd: request.cwd, rootPath: root.rootPath, path: request.path }, request.action, visCheckView(request))
            : request.action === "start"
            ? text("start", await vis.startSession({
              threadId: identity.threadId, cwd: request.cwd, projectId: project.id, rootPath: root.rootPath,
              path: request.path, project: parseVisProject(request.project),
            }))
            : request.action === "end"
              ? text("end", await vis.endSession({ threadId: identity.threadId, cwd: request.cwd, rootPath: root.rootPath, path: request.path }))
              : formatVisControls(await vis.readControls({ threadId: identity.threadId, cwd: request.cwd, rootPath: root.rootPath, path: request.path }));
          return new Response(body, { headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
        } catch (error) {
          if (signal.aborted) throw error;
          return Response.json({ error: error instanceof Error ? error.message : "Vis request failed." }, { status: 400 });
        }
      },
      acceptVisRender: (runId, content) => build.get("vis").acceptRender(runId, content),
      executeFeedbackStats: async (body, signal) => {
        const request = body as { host?: unknown; callerThreadId?: unknown; cwd?: unknown };
        if (typeof request.host !== "string" || !request.host) return await feedback.read(body, signal);
        if (typeof request.callerThreadId !== "string" || typeof request.cwd !== "string") {
          return plainText("Reading another daemon's feedback needs a managed thread.\n", 400);
        }
        const caller = await networkCaller(request.callerThreadId, request.cwd);
        const target = await network.access.resolveOne({ kind: "feedback", address: request.host, callerProjectId: caller.projectId }, signal);
        if (target.kind !== "feedback") throw new Error(`${request.host} is not a feedback source.`);
        const { host: _host, callerThreadId: _caller, cwd: _cwd, ...query } = body as Record<string, JsonValue>;
        const outcome = await network.access.call(caller, {
          daemonId: target.daemonId, target: async () => target,
          reason: `"${caller.title}" wants to read ${target.rootPath ? `feedback for ${target.rootPath}` : "wb feedback"} on ${target.hostname}.`,
          call: { kind: "feedbackStats", projectId: target.projectId, body: query },
        }, signal);
        return plainText(formatUntrustedRemoteOutput({ hostname: target.hostname, source: "feedback" }, outcome.text ?? ""));
      },
      executeFileRemoval: async (body, signal) => await fileRemoval.execute(body, signal),
      executeProjectStoreRequest: async (body, signal) => {
        const request = WorkbenchStoreCommandRequestSchema.parse(body);
        signal.throwIfAborted();
        if (request.action === "set") {
          const projectId = await projectStore.setFromCwd(request.cwd, request.key, request.value);
          return new Response(`Saved ${request.key} to project ${projectId}.\n`, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
        }
        const found = await projectStore.getFromCwd(request.cwd, request.key);
        if (found.value !== null) {
          return new Response(`${found.value}\n`, { headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
        }
        const [checked, ...alsoChecked] = found.projectIds;
        const also = alsoChecked.length ? ` (also checked ${alsoChecked.join(", ")})` : "";
        return Response.json({ error: `Store key ${request.key} is not set in project ${checked}${also}.` }, { status: 404 });
      },
      executeRepoWarm: async (body, signal) => await repo.warm(body, signal),
      executeWebRequest: async (body, signal) => {
        const request = WebCommandRequestSchema.parse(body);
        const { identity } = await nativeTarget(request.threadId, request.cwd);
        const web = build.get("web");
        return await toolResultResponse(signal, async () => request.action === "search"
          ? await web.search(request.query, signal)
          : await web.fetch(identity.threadId, request.url, request.name, signal));
      },
      executeHtmlRequest: async (body, signal) => {
        const request = HtmlCommandRequestSchema.parse(body);
        const threadId = request.threadId ? (await nativeTarget(request.threadId, request.cwd)).identity.threadId : null;
        return await toolResultResponse(signal, async () => await build.get("html").execute({ ...request, threadId }, signal));
      },
      executeClassifyRequest: async (body, signal) => await toolResultResponse(signal, async () => {
        const result = await build.get("approvalReview").classify(ClassifyCommandRequestSchema.parse(body), signal);
        return { text: `model ${result.model ?? "unknown"}\n${JSON.stringify(result.answers)}`, structuredContent: result };
      }),
      readLocalCapabilities: () => settings.readLocalCapabilities(),
      hydrateRepoPath: async (absolutePath, signal) => await repo.hydrate(absolutePath, signal),
      executeSkillRequest: async (body, signal) => {
        const request = WorkbenchSkillExecutionRequestSchema.parse(body);
        if (request.locate) {
          const { resolution } = await nativeTarget(request.threadId, request.cwd);
          return await skill.locate({ cwd: resolution.root.rootPath, name: request.name }, signal);
        }
        return await skill.execute(await resolveSkillRequest(request), signal);
      },
      executeSessionRequest: context.executeBrowseSessionRequest,
      getReloadScopeCatalog: () => reloadDirt.getCatalog(),
      resolveCaller: async (threadId, cwd, harness) => {
        const { identity, binding } = await nativeTarget(threadId, cwd, harness);
        const entry = await threadState.controller.getCanonicalThreadEntry(identity.projectId, identity.threadId);
        return {
          threadId: identity.threadId,
          nativeThreadId: binding.nativeThreadId,
          harness: WorkbenchHarnessSchema.parse(binding.harness),
          // Forwarded subagents work with the user directly, so they get top-level agents' tools.
          subagent: isManagedSubagent(entry),
        };
      },
      readReloadDirtSnapshot: () => reloadDirt.getSnapshot(),
      readStaleNativeBuilds: async () => {
        const checkout = context.legacyMigrationProjectRoot;
        const stale = await Promise.all(NATIVE_SIDECAR_ARTIFACTS.map(async sidecar => await nativeSidecarStale(checkout, sidecar) ? [sidecar] : []));
        return stale.flat().map(({ label, buildScript }) => ({ label, buildScript }));
      },
      executeReloadOwnership: async (body, signal) => {
        const request = WorkbenchReloadOwnershipRequestSchema.parse(body);
        // The local app server's scopes are its own loaded sources; only it can say what they own.
        const askApp = async (query: ReloadOwnershipQuery) =>
          await build.run("webSocketRequests", controller => controller.appReloadOwnership(query, signal), "app reload ownership");
        if (request.action === "owns") {
          const owned = reloadDirt.ownedSources(request.scope);
          if (owned) return Response.json({ kind: "owns", ...owned });
          const app = await askApp({ action: "owns", scope: request.scope });
          if ("kind" in app && app.kind === "owns") return Response.json(app);
          const scopes = reloadDirt.getCatalog().map(({ scope }) => scope).join(", ");
          const appNote = "failure" in app ? ` App scopes are unavailable: ${app.failure}.` : "";
          return Response.json({ error: `Unknown reload scope ${request.scope}. Loaded daemon scopes: ${scopes}.${appNote}` }, { status: 400 });
        }
        let absolutePaths = request.action === "paths" ? request.paths : [];
        if (request.action === "claimed") {
          const { identity } = await nativeTarget(request.threadId, request.cwd);
          const arc = await gitArc.findLifecycleState(identity.projectId, identity.threadId);
          if (arc?.phase !== "active") return Response.json({ error: "This thread has no active Git arc claims." }, { status: 400 });
          absolutePaths = arc.members.flatMap(member => member.claimedPaths.map(claimedPath => path.resolve(member.repoRoot, claimedPath)));
        }
        signal.throwIfAborted();
        // Reload ownership is the running checkout's; files of other repositories cannot dirty it.
        const checkout = context.legacyMigrationProjectRoot;
        const sourcePaths: string[] = [];
        const outside: string[] = [];
        const rebuilds = new Map<NativeSidecarArtifact, string[]>();
        for (const absolutePath of absolutePaths) {
          const relative = path.relative(checkout, absolutePath).replace(/\\/gu, "/");
          const sidecar = nativeSidecarForSourcePath(relative);
          if (!relative || relative.startsWith("../") || path.isAbsolute(relative)) outside.push(absolutePath);
          else if (sidecar) rebuilds.set(sidecar, [...rebuilds.get(sidecar) ?? [], relative]);
          else sourcePaths.push(relative);
        }
        const daemon = reloadDirt.owners(sourcePaths);
        const nativeRebuilds = [...rebuilds].map(([{ label, buildScript }, paths]) => ({ label, buildScript, paths }));
        const app = sourcePaths.length ? await askApp({ action: "paths", paths: sourcePaths }) : { kind: "owners" as const, owners: [], unowned: [] };
        if (!("kind" in app) || app.kind !== "owners") {
          return Response.json({ kind: "owners", ...daemon, outside, rebuilds: nativeRebuilds, appFailure: "failure" in app ? app.failure : "the app answered another question" });
        }
        const appOwned = new Set(app.owners.flatMap(owner => owner.paths));
        return Response.json({
          kind: "owners", owners: [...daemon.owners, ...app.owners], unowned: daemon.unowned.filter(sourcePath => !appOwned.has(sourcePath)), outside,
          rebuilds: nativeRebuilds,
        });
      },
      requestManagedThread: async (request, signal, lifetimeSignal) => request.method?.startsWith("workbench/thread/")
        ? await threadState.handleManagedThreadRequest(request)
        : request.method === "workbench/message"
          ? await messages.send(request.params).then(
            result => ({ id: request.id ?? null, result }),
            error => ({ id: request.id ?? null, error: { code: -32000, message: error instanceof Error ? error.message : "Workbench message failed." } }),
          )
          : await subagents.handleRequest(request, signal, lifetimeSignal),
      workbenchProjectRoot: context.legacyMigrationProjectRoot,
    }, undefined, undefined, commandLogger);
    const mirrors = () => {
      const controller = build.get("threadGit").mirrors;
      if (!controller) throw new Error("Thread mirrors are unavailable on this daemon.");
      return controller;
    };
    const releaseMirrorScratch = async (threadId: string) => {
      await build.run("threadScratch", scratch => scratch.release(threadId), "Scratch folder");
    };
    // Every provider prepares admitted commands for the same Workbench sandbox; any installed one serves a peer's thread.
    const prepareMirrorShell = async (request: WorkbenchAdmittedExecution, signal: AbortSignal) => {
      const failures: string[] = [];
      for (const key of installedProviderKeys) {
        try {
          const prepare = providers.get(key).tools?.prepareExecution;
          if (prepare) return await prepare({ ...request, caller: { ...request.caller, harness: key } }, signal);
        } catch (error) {
          signal.throwIfAborted();
          failures.push(`${key}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      throw new Error(`No provider on this daemon can run sandboxed commands${failures.length ? ` (${failures.join("; ")})` : ""}.`);
    };
    // Another daemon's mirrored thread runs here in its replica folder, under this daemon's sandbox and expensive queue.
    const mirrorRuns = new WorkbenchMirrorShellRuns({
      mirrors: {
        replicaRoot: async (caller, projectId) => await mirrors().replicaRoot(caller, projectId),
        replicaSubmodules: async (caller, root) => await mirrors().replicaSubmodules(caller, root),
        snapshot: async root => await mirrors().snapshot(root),
        exportPullBack: async (root, threadId, before, after) => await mirrors().exportPullBack(root, threadId, before, after),
      },
      execute: async (input, signal, observer) => {
        const scratch = await build.run("threadScratch", folders => folders.ensure(input.threadId), "Scratch folder");
        const shell = prepareWorkbenchShellExecution({
          command: input.command, ...input.login === undefined ? {} : { login: input.login },
        }, input.cwd);
        const run = await prepareMirrorShell({
          caller: { harness: "", threadId: WorkbenchThreadIdSchema.parse(input.threadId), cwd: input.root },
          command: shell.command, cwd: shell.cwd,
          // The user already approved leaving the sandbox on the source thread, which this folder's grant trusts.
          permissions: input.approved ? { mode: "approved-unrestricted" } : { mode: "restricted", writableRoots: [input.root, scratch], network: false },
          ...input.timeoutMs ? { timeoutMs: input.timeoutMs } : {},
          ...input.expensive ? { expensive: true } : {},
        }, signal);
        const result = await getProcessWorkbenchAgentMcpRequestRegistry().executeShell(run, signal, observer);
        return { ...result, shell: shell.shell, cwd: shell.cwd };
      },
    });
    // Calls other daemons' threads relay here run only after this daemon authorizes them; none of these ports can relay onward.
    const remoteCalls = new WorkbenchRemoteCallController({
      selfDaemonId: () => network.relay.self()?.daemonId ?? null,
      grants: caller => database.readNetworkGrantsForCaller({ daemonId: caller.daemonId, threadId: caller.threadId }),
      nestedFolderRoot: async projectId => {
        const folder = projectCatalog.getCurrentSnapshot().data.find(({ id }) => id === projectId);
        return folder?.nestedIn ? folder.rootPath : null;
      },
      threadRoots: async threadId => {
        const identity = await heldThread(threadId);
        const project = identity ? await projectCatalog.resolveProjectById(identity.projectId).catch(() => null) : null;
        return project?.roots.map(root => root.rootPath) ?? [];
      },
      thread: async threadId => {
        const identity = await heldThread(threadId);
        if (!identity) return null;
        const entry = await threadState.controller.getCanonicalThreadEntry(identity.projectId, identity.threadId);
        return { threadId: identity.threadId, parent: entry?.entryKind === "subagent"
          ? { threadId: entry.parentThreadId, daemonId: entry.parentDaemonId ?? null } : null };
      },
      roster: threadId => subagents.readRoster(threadId),
      isRemoteChild: async (parentThreadId, caller) => (await subagents.remote.parentsOf(caller)).includes(parentThreadId),
      remoteParentsOf: caller => subagents.remote.parentsOf(caller),
      recall: async (call, signal) => (await threadRecall.execute({
        body: call.body === null ? undefined : JSON.parse(call.body) as unknown, method: call.search ? "POST" : "GET",
        relayed: true, searchParams: new URLSearchParams(call.query), threadId: call.threadId,
      }, signal)).text,
      transcript: async (body, signal) => await (await transcriptCommands.execute({
        ...body, cwd: context.legacyMigrationProjectRoot, callerThreadId: null, provider: undefined,
      }, signal)).text(),
      feedbackStats: async (projectId, body, signal) => await (await feedback.readRemote(projectId, body, signal)).text(),
      message: (caller, call) => messages.admitRemote(caller, call),
      subagentProfiles: projectId => subagents.remote.profilesFor(projectId),
      subagentCreate: (caller, call) => subagents.remote.createForRemoteParent(caller, call),
      childRead: threadIds => subagents.remote.readChildren(threadIds),
      childStop: threadIds => subagents.remote.stopChildren(threadIds),
      childHalt: threadIds => subagents.haltThreads(threadIds),
      childSettle: (threadId, parentThreadId, signal) => subagents.remote.settleChild(threadId, parentThreadId, signal),
      writeRoster: (threadId, siblings) => subagents.remote.writeRoster(threadId, siblings),
      childShellPolicy: (threadId, rules) => subagents.remote.writeShellPolicy(threadId, rules),
      childCommandAudit: (threadIds, query) => subagents.remote.auditChildren(threadIds, query),
      childActivity: threadIds => subagents.remote.activitiesOf(threadIds),
      childForward: (threadId, forwarded, adoptChildren) => subagents.forwardForRemoteParent(threadId, forwarded, adoptChildren),
      childAdopt: (caller, parentThreadId, step) => subagents.adoption.childAdopt(caller, parentThreadId, step),
      childReparent: (caller, call) => subagents.adoption.childReparent(caller, call),
      promotedFrom: (threadId, caller) => subagents.remote.promotedFrom(caller, threadId),
      childTakeBack: (caller, call) => subagents.remote.adoptForParent(caller, call),
      childApprovals: threadId => subagents.remote.approvalsOf(threadId),
      childApprovalDecide: call => subagents.remote.decideApprovalOf(call),
      childPermissionAnswer: call => subagents.remote.answerPermissionOf(call),
      childChanged: parentThreadIds => subagents.remote.childChanged(parentThreadIds),
      childBlocked: (caller, asks) => subagents.remote.childBlocked(caller, asks),
      childPromoted: caller => subagents.remote.childPromoted(caller),
      queue: async (caller, parentThreadId, body, signal) => {
        const parent = await heldThread(parentThreadId);
        const record = parent ? await subagents.getOwned(parent.threadId, parent.projectId, caller.threadId) : null;
        if (!record) throw new Error("You are not a subagent of that thread.");
        return await subagentQueues.executeRemoteMember({ threadId: record.threadId, name: record.name, parentThreadId: record.parentThreadId,
          projectId: record.projectId }, body, signal);
      },
      // Replicas go first: a failure keeps the grants, so the settling daemon's retry finds them both.
      release: async caller => {
        if (await build.get("threadGit").mirrors?.releaseReplicas(caller)) await releaseMirrorScratch(caller.threadId);
        return await database.revokeNetworkGrants({ callerDaemonId: caller.daemonId, callerThreadId: caller.threadId });
      },
      mirror: {
        hasReplica: async (caller, projectId) => await mirrors().replicaRoot(caller, projectId) !== null,
        shell: async (caller, call, signal) => await mirrorRuns.run(caller, call, signal),
        tail: async (caller, call, signal) => await mirrorRuns.tail(caller, call, signal),
        stop: (caller, runId) => mirrorRuns.stop(caller, runId),
        remove: async (caller, projectId) => {
          const removed = await mirrors().removeReplica(caller, projectId);
          await releaseMirrorScratch(caller.threadId);
          return removed;
        },
      },
    });
    const unregisterNetwork = build.get("daemonRequests").registerNetwork({
      execute: (params, signal) => remoteCalls.execute(params, signal),
      createGrant: grant => database.createNetworkGrant({ id: randomUUID(), createdAt: Date.now(), grant }),
      revokeGrants: revoke => database.revokeNetworkGrants(revoke),
      revokeHistory: async (threadId, entryId) => (await network.revokeHistory(WorkbenchThreadIdSchema.parse(threadId), entryId))
        .some(entry => entry.id === entryId && entry.revokedAt !== null),
    });
    return {
      beginRuntimeDrain: () => { agentCommand.beginRuntimeDrain(); },
      dispose: async () => {
        unregisterNetwork();
        mirrorRuns.dispose();
        await agentCommand.dispose();
      },
      listRuntimeDrainPending: () => agentCommand.listRuntimeDrainPending(),
      registrations: { agentCommand },
      start: () => undefined,
    };
  },
  description: "Reload shared wb CLI and MCP command execution without replacing core state.",
  lifecycle: "atomic",
  provides: ["agentCommand"],
  requires: ["approvalReview", "approvals", "backgroundQuestionnaires","daemonRequests", "database", "gitArc", "harnesses", "html", "launches", "mcpServers", "messages", "network", "repo", "projectCatalog", "projectStore", "questionnaireResponses", "questionnaires", "reloadDirt", "stats", "subagents", "subagentQueues", "taskSlices", "threadActions", "threadInbox", "threadGit", "threadGrants", "threadHandoffs", "threadInstructions", "threadRuntime", "threadSkills", "threadState", "threadSummaries", "threadTodos", "threadWorkflow", "threadWorkflowSettings", "toolGuards", "transcript", "transcriptIdentity", "threadIdentity", "vis", "web", "workspaceSearch"],
  safeAll: true,
  scope: "server:commands",
});
