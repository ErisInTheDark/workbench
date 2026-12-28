/*
 * Exports:
 * - default WorkbenchCoreNode: own the core generation's lifecycle (start, drain, reload handoff, dispose order) and registrations, wiring the
 *   feature clusters under ./core with the provider dispatcher (including per-recipient agent message rendering), thread state, thread summaries, the thread busy lease, thread files and scratch folders, thread actions, launches, daemon requests,
 *   MCP servers, browse cleanup and the MCP registry's undelivered-message read, project-merge absorption into thread identity and
 *   state, plus supervisor registrations and direct child declarations (including provider runtime installs).
 * Local helpers: construct reloadable modules and the core feature lifecycle.
 */
import path from "node:path";
import { ProjectIdSchema, ThreadReferenceSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import { instructionPrefixToolAudience } from "../lib/workbench/instructions/instruction-prefix-tool-audience";
import * as workbenchPromptFiles from "../lib/workbench/instructions/WorkbenchPromptFiles";
import type { WorkbenchProjectStartup } from "../database/project/workbench-project-persistence";
import BrowseSessionCleanupSupervisor from "../browse/BrowseSessionCleanupSupervisor";
import CodexBridgeNode from "../providers/codex/CodexBridgeNode";
import WorkbenchCodexInstructionNode from "../providers/codex/WorkbenchCodexInstructionNode";
import OpenCodeBridgeNode from "../providers/opencode/OpenCodeBridgeNode";
import ClaudeBridgeNode from "../providers/claude/ClaudeBridgeNode";
import AntigravityBridgeNode from "../providers/antigravity/AntigravityBridgeNode";
import ProviderRuntimeNode from "../providers/ProviderRuntimeNode";
import type { DaemonProcessContext } from "../daemon-process-context";
import type {
  DaemonDatabaseRegistration,
  DaemonReloadableModules,
  DaemonRuntimeObjects,
} from "../daemon-runtime-objects";
import ReloadableNode, { type ReloadableNodeBuild, type ReloadableNodeLease } from "../runtime/ReloadableNode";
import WorkbenchAgentCommandNode from "../agent/WorkbenchAgentCommandNode";
import WorkbenchInstructionsNode from "../agent/WorkbenchInstructionsNode";
import WorkbenchBrowseNode from "../browse/WorkbenchBrowseNode";
import WorkbenchComposerProfileStore from "../store/WorkbenchComposerProfileStore";
import WorkbenchModelUsageStore from "../store/WorkbenchModelUsageStore";
import VoiceSettingsStore from "../voice/VoiceSettingsStore";
import WorkbenchProviderDispatcher from "../providers/WorkbenchProviderDispatcher";
import WorkbenchCoreFeature, { WORKBENCH_CORE_FEATURE_KEYS } from "./WorkbenchCoreFeature";
import WorkbenchCoreNetworkFeature from "./WorkbenchCoreNetworkFeature";
import createWorkbenchCoreTaskSlices from "./WorkbenchCoreTaskSlices";
import type WorkbenchTaskSliceController from "../thread/WorkbenchTaskSliceController";
import WorkbenchProjectCreationController from "../project/WorkbenchProjectCreationController";
import { getManagedSubagentName, isManagedSubagent, WorkbenchHarnessSchema } from "workbench-shared/workbench/thread/thread-state";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import { WorkbenchThreadEventHold } from "workbench-shared/workbench/thread/thread-event-hold";
import WorkbenchHarnessController from "../providers/WorkbenchHarnessController";
import WorkbenchDaemonRequestController from "../transport/WorkbenchDaemonRequestController";
import WorkbenchThreadActionController from "../thread/WorkbenchThreadActionController";
import WorkbenchThreadInbox from "../thread/WorkbenchThreadInbox";
import WorkbenchThreadBusyTracker from "../thread/WorkbenchThreadBusyTracker";
import WorkbenchThreadSummaryIndex from "../thread/WorkbenchThreadSummaryIndex";
import WorkbenchMcpNode from "../agent/WorkbenchMcpNode";
import { getProcessWorkbenchAgentMcpRequestRegistry } from "../agent/workbench-agent-mcp-request-registry";
import { readDeviceIdentity } from "../store/device-identity";
import type { WorkbenchApprovalHandoff } from "../interactions/WorkbenchApprovalController";
import WorkbenchMcpServerController from "../mcp-servers/WorkbenchMcpServerController";
import ThreadToolFileStore from "../thread-files/ThreadToolFileStore";
import ThreadScratchFolders from "../thread-files/ThreadScratchFolders";
import WorkbenchWebNode from "../lib/workbench/web/WorkbenchWebNode";
import McpPackageInstaller from "../mcp-servers/McpPackageInstaller";
import McpProjectServerLifetime from "../mcp-servers/McpProjectServerLifetime";
import createMcpEventFilter from "../mcp-servers/mcp-event-filter";
import WorkbenchEventSources from "../mcp-servers/workbench-events/WorkbenchEventSources";
import createWorkbenchEventEnvironment from "../mcp-servers/workbench-events/workbench-event-environment";
import { runThreadShellCommand } from "../exec/thread-sandbox-runner";
import createThreadJsonScriptRunner from "../exec/thread-json-script";
import WorkbenchToolGuards from "../agent/WorkbenchToolGuards";
import { spillText } from "../agent/workbench-tool-output-spill";
import { logProcess } from "workbench-shared/process/process-log";
import WorkbenchNativeFileController from "../project/WorkbenchNativeFileController";
import type { WorkbenchMessageWaitHandoff } from "../agent/WorkbenchMessageWaitController";
import type { WorkbenchAgentContextHeld } from "../agent/WorkbenchAgentContextController";
import type { WorkbenchSubagentQueueHandoff } from "../subagents/WorkbenchSubagentQueueController";
import WorkbenchThreadLaunchController from "../thread/WorkbenchThreadLaunchController";
import WorkbenchThreadStateFeature from "../thread/WorkbenchThreadStateFeature";
import WorkbenchTopologyNode from "../runtime/WorkbenchTopologyNode";
import type WorkbenchReloadDirtController from "../runtime/WorkbenchReloadDirtController";
import WorkbenchWebSocketNode from "../transport/WorkbenchWebSocketNode";
import WorkbenchVoiceNode from "../voice/WorkbenchVoiceNode";
import WorkbenchLanguageNode from "../language/WorkbenchLanguageNode";
import WorkbenchInstallationUpdateNode from "../runtime/WorkbenchInstallationUpdateNode";
import { createWorktreeGitTransitions } from "../git/worktree-git-transitions";
import { isNestedGitSubmoduleRoot, listNestedGitRoots } from "../git/nested-git-roots";
import GitArcStorageLayout from "../lib/workbench/git/GitArcStorageLayout";
import GitWorktreeWriteStamps from "../git/GitWorktreeWriteStamps";
import { startGitObjectMaintenance } from "../lib/workbench/git/git-object-maintenance";
import WorkbenchCoreGitFeature from "./WorkbenchCoreGitFeature";
import WorkbenchCoreProjectsFeature from "./WorkbenchCoreProjectsFeature";
import WorkbenchCoreStatsFeature from "./WorkbenchCoreStatsFeature";
import WorkbenchCoreSubagentsFeature from "./WorkbenchCoreSubagentsFeature";
import WorkbenchCoreThreadLookup from "./WorkbenchCoreThreadLookup";
import WorkbenchInteractionsFeature from "./WorkbenchInteractionsFeature";
import WorkbenchThreadFactsFeature from "./WorkbenchThreadFactsFeature";
import WorkbenchThreadWorkflowReader from "../thread/WorkbenchThreadWorkflowReader";
import WorkbenchThreadWorkflowSettings from "../thread/WorkbenchThreadWorkflowSettings";
import WorkbenchThreadInstructionPins from "../thread/WorkbenchThreadInstructionPins";
import WorkbenchToolReveals from "../agent/WorkbenchToolReveals";
import { describeWorkbenchTools } from "../agent/workbench-tool-spec";
import WorkbenchThreadInstructionBuilder from "../thread/WorkbenchThreadInstructionBuilder";
import { hasWorkbenchToolReferences } from "../lib/workbench/instructions/tool-reference-markup";
import WorkbenchTurnRuntimeFeature, { type WorkbenchCoreTranscript } from "./WorkbenchTurnRuntimeFeature";
import createWorkbenchHandoffParts from "./workbench-handoff-parts";

const startupDiagnostics = process.env.WORKBENCH_STARTUP_DIAGNOSTICS === "1";

/** What one core generation hands its successor. */
interface WorkbenchCoreReloadState {
  projectStartup: WorkbenchProjectStartup;
  approvals: WorkbenchApprovalHandoff;
  messageWaits: WorkbenchMessageWaitHandoff;
  /** Absent when the previous generation predates subagent queues. */
  subagentQueues?: WorkbenchSubagentQueueHandoff;
  /** Absent when the previous generation predates held agent context. */
  heldAgentContext?: WorkbenchAgentContextHeld;
}

function createModules(): DaemonReloadableModules {
  return { workbenchPromptFiles };
}

function createWorkbenchCoreFeature(
  context: DaemonProcessContext,
  run: ReloadableNodeBuild<DaemonRuntimeObjects>["run"],
  lease: ReloadableNodeLease,
  reloadDirt: WorkbenchReloadDirtController,
  database: DaemonDatabaseRegistration,
  commandApprovals: DaemonRuntimeObjects["commandApprovals"],
  transcript: WorkbenchCoreTranscript,
  threadIdentity: DaemonRuntimeObjects["threadIdentity"],
  transcriptIdentity: DaemonRuntimeObjects["transcriptIdentity"],
  turnRecovery: DaemonRuntimeObjects["turnRecovery"],
  threadTransitions: DaemonRuntimeObjects["threadTransitions"],
  /** A fresh daemon process: no turn a previous process left running is owned here unless its provider says so. */
  coldStart: boolean,
  initialCatalog?: WorkbenchProjectStartup,
  approvalHandoff?: WorkbenchApprovalHandoff,
  messageWaitHandoff?: WorkbenchMessageWaitHandoff,
  subagentQueueHandoff?: WorkbenchSubagentQueueHandoff,
  heldAgentContext?: WorkbenchAgentContextHeld,
) {
  /** Compaction holds attempted before this generation existed belong to no queue it will deliver. */
  const generationStartedAt = Date.now();
  const modules = createModules();
  const projects = new WorkbenchCoreProjectsFeature({ context, database, initialCatalog });
  const { catalog: projectCatalog, settings } = projects;
  // The Git arc feature resolves owners at repository boundaries; it exists before any gated transition runs.
  const arcStorage = new GitArcStorageLayout(async input => await git.gitArc.resolveLegacyOwner(input));
  const writeStamps = new GitWorktreeWriteStamps(path.join(context.dataRootPath, "daemon", "git-write-stamps"), logProcess);
  const worktreeGitTransitions = createWorktreeGitTransitions(threadTransitions, process.platform, {
    beforeWrite: worktreePath => writeStamps.bump(worktreePath),
    afterWrite: worktreePath => void startGitObjectMaintenance(worktreePath),
    prepare: async (worktreePath, exclusive) => await arcStorage.ensure(worktreePath, exclusive),
  });
  let threadState: WorkbenchThreadStateFeature | null = null;
  /** Turn runtime and thread facts are wired before thread state exists; their facts reach the index once it does. */
  let threadSummaries: WorkbenchThreadSummaryIndex | null = null;
  let threadBusy: WorkbenchThreadBusyTracker | null = null;
  let coreStats: WorkbenchCoreStatsFeature | null = null;
  const setSummaryFacts = (threadId: string, facts: Parameters<WorkbenchThreadSummaryIndex["setFacts"]>[1]) => {
    threadSummaries?.setFacts(threadId, facts);
    if (facts.compacting !== undefined) threadBusy?.setCompacting(threadId, facts.compacting);
  };
  const lookup = new WorkbenchCoreThreadLookup({ identities: threadIdentity, providers: () => providers, threadState: () => threadState });
  const threadInstructionPins = new WorkbenchThreadInstructionPins({
    execute: async command => await database.executeThreadInstructionOverlays(command),
    readToolFingerprint: async prefixContext => await run("mcp", mcp => mcp.toolFingerprint(
      instructionPrefixToolAudience(prefixContext, context.legacyMigrationProjectRoot),
    ), "Thread prefix tool fingerprint"),
    rebuildPrefixHash: async prefixContext => await threadInstructions.prefixHash(prefixContext),
  });
  const toolReveals = new WorkbenchToolReveals({
    readRevealed: threadId => threadInstructionPins.readRevealedTools(threadId),
    noteRevealed: (threadId, toolIds) => threadInstructionPins.noteRevealedTools(threadId, toolIds),
    describe: describeWorkbenchTools,
  });
  const threadInstructions = new WorkbenchThreadInstructionBuilder({
    readThreadRequest: async threadId => {
      const [identity, entry] = await Promise.all([lookup.identity(threadId), lookup.entry(threadId)]);
      const harness = installedProviderKeys.find(key => key === identity?.bindings[0]?.harness);
      if (!identity || !harness) throw new Error("The thread has no installed provider.");
      return {
        harness, threadId: identity.threadId, projectId: identity.projectId, cwd: identity.projectRoot,
        model: entry?.profile?.settings.model ?? null,
        ...(isManagedSubagent(entry) ? { subagentName: entry.name } : {}),
      };
    },
    readRoots: async projectId => {
      const project = await projectCatalog.resolveProjectById(projectId);
      const nested = (await listNestedGitRoots(project.roots, [])).filter(isNestedGitSubmoduleRoot);
      return {
        roots: project.roots.map(root => ({
          id: root.id, name: root.name, relativePath: root.relativePath ?? ".",
          rootPath: root.rootPath, isPrimary: root.rootPath === project.rootPath,
        })),
        nestedRoots: nested.map(root => {
          const containing = project.roots.find(candidate => candidate.id === root.nested.containingRootId)!;
          const patch = root.nested.mode === "patch"
            ? path.relative(containing.root, path.resolve(root.nested.registeredBy, root.nested.patch)).replace(/\\/gu, "/") : null;
          return { id: root.id, rootPath: root.rootPath, patch };
        }),
      };
    },
    // Facts are built after the builder they use, so they are read at call time.
    readWorkflowIds: async threadId => (await facts.instructionSelection.readSelection(WorkbenchThreadIdSchema.parse(threadId))).workflowIds,
    readInstructionTools: () => run("mcp", mcp => mcp.listInstructionTools(), "Thread instruction tool catalogue"),
    readLocalCapabilities: () => settings.readLocalCapabilities(),
    workbenchOrigin: context.localDaemonOrigin,
    pins: threadInstructionPins,
  });
  /** Built once its owners exist; earlier owners read it at call time. */
  let inboxBuilt: WorkbenchThreadInbox | null = null;
  const readInbox = () => {
    if (!inboxBuilt) throw new Error("The thread inbox is not ready yet.");
    return inboxBuilt;
  };
  const turns = new WorkbenchTurnRuntimeFeature({
    database, transcript, turnRecovery, identities: threadIdentity, lookup, settings, projectCatalog, run, lease,
    providers: () => providers,
    accountLimits: () => accountLimits,
    inbox: () => readInbox(),
    setSummaryFacts,
    readPendingApproval: threadId => interactions.readPendingApproval(threadId),
    readEventSubscriptions: async threadId => await mcpServers.threadSubscriptions(threadId),
    shells: getProcessWorkbenchAgentMcpRequestRegistry(),
    prefixes: threadInstructionPins,
    handoffParts: () => handoffParts,
    toolReveals,
    observeFreshSession: threadId => facts.observeFreshSession(threadId),
    log: logProcess,
  });
  let stopShellObservation: (() => void) | null = null;
  /** Built once subagents, Git arcs and thread state exist; earlier owners read it at call time. */
  let taskSlicesBuilt: WorkbenchTaskSliceController | null = null;
  const undeliveredMessagesOwner = {};
  const {
    admission, autoCompact, autoResume, compaction, handoffs: threadHandoffs, heldTurnEnds, continuations, turnLiveness, turnSettlement,
  } = turns;
  const { transcriptReader, transcriptReconciliation } = turns;
  const facts = new WorkbenchThreadFactsFeature({
    context, database, lookup, projectCatalog, settings, run, lease,
    providers: () => providers,
    harnesses: () => harnesses,
    keptResults: () => threadFiles,
    eventRemovals: () => mcpServers.eventsContextSource,
    publishRuntime: (threadId, change) => turns.publish(threadId, change),
    setSummaryFacts,
    threadInstructions,
    instructionPins: threadInstructionPins,
    heldAgentContext,
  });
  const { agentContext, skillCatalog, vis } = facts;
  const threadWorkflowSettings = new WorkbenchThreadWorkflowSettings({
    store: async command => await database.executeThreadWorkflowSettings(command),
    readLegacy: async threadId => await database.readLegacyWorkflowSettings(threadId),
    readKnownToolIds: async () => new Set((await run("mcp", mcp => mcp.listInstructionTools(), "Guard tool ids")).map(tool => tool.id)),
    notify: async (threadId, text) => {
      const thread = WorkbenchThreadIdSchema.parse(threadId);
      const harness = threadIdentity.provider(thread);
      if (harness) await agentContext.publish({ harness, threadId: thread }, text);
    },
    log: logProcess,
  });
  const threadWorkflow = new WorkbenchThreadWorkflowReader({
    isCompacting: threadId => threadHandoffs.isCompacting(WorkbenchThreadIdSchema.parse(threadId)),
    readSelection: async threadId => await facts.instructionSelection.readSelection(WorkbenchThreadIdSchema.parse(threadId)),
    readSkills: async threadId => await facts.skills.read(threadId),
    readProjectRoot: async threadId => (await lookup.identity(threadId))?.projectRoot ?? null,
    readLedger: async threadId => await database.readWorkflowLedger(threadId),
    settings: threadWorkflowSettings,
    readPins: async threadId => await threadInstructionPins.read(threadId),
  });
  const handoffParts = createWorkbenchHandoffParts({ database, transcript, lookup, threadWorkflow, threadInstructions, agentContext });
  const providers = new WorkbenchProviderDispatcher(run, {
    nativeLocations: {
      pending: threadId => threadIdentity.pendingRelocation(ThreadReferenceSchema.parse(threadId)),
      settle: async (threadId, location) => { await threadIdentity.settleRelocation(ThreadReferenceSchema.parse(threadId), location); },
    },
    instructionSelection: facts.instructionSelection,
    admits: (threadId, ticket) => admission.admits(threadId, ticket),
    trackAgentMessage: async (threadId, message) => {
      const admission = await run("messages", owner => owner.admitting(threadId, message), "agent message admission start");
      // Settles on the current generation's owner, so waits attached after a reload still wake.
      return { settle: steered => run("messages", owner => { owner.admitted(admission, steered); }, "agent message admission") };
    },
    renderAgentMessage: async (harness, threadId, { template, ...message }, messageContext) => {
      if (template) {
        const [identity, entry] = await Promise.all([lookup.identity(threadId), lookup.entry(threadId)]);
        const subagentName = messageContext?.subagentName ?? getManagedSubagentName(entry);
        return {
          ...message,
          message: await threadInstructions.renderAgentTemplate(message.message, {
            harness, threadId, projectId: identity?.projectId ?? null, cwd: identity?.projectRoot ?? null,
            model: entry?.profile?.settings.model ?? null, ...(subagentName ? { subagentName } : {}),
          }),
        };
      }
      if (!hasWorkbenchToolReferences(message.message)) return message;
      const subagent = Boolean(messageContext?.subagentName) || isManagedSubagent(await lookup.entry(threadId));
      return { ...message, message: await threadInstructions.renderAgentText(message.message, { harness, subagent }) };
    },
    withHeldAgentMessages: (threadId, input, admit) => threadActions.withHeldAgentMessages(threadId, input, admit),
    withHeldUsageLimitSteers: (threadId, input, admit) => threadActions.withHeldUsageLimitSteers(threadId, input, admit),
    onMessageAdmitted: async admitted => {
      const identity = await threadIdentity.resolve({
        harness: admitted.harness,
        threadId: WorkbenchThreadIdSchema.parse(admitted.threadId),
      });
      if (!identity) throw new Error("Accepted message has no canonical Workbench thread identity.");
      await lookup.requireThreadState().controller.acceptAdmission(
        identity.projectId,
        identity.threadId,
        { kind: admitted.kind, turnId: WorkbenchTurnIdSchema.parse(admitted.turnId) },
        admitted.firstMessagePreview,
      );
    },
  });
  const harnesses = new WorkbenchHarnessController({
    providers,
    identities: threadIdentity,
  });
  const profileStore = new WorkbenchComposerProfileStore(database);
  const modelUsage = new WorkbenchModelUsageStore(database);
  const voiceSettings = new VoiceSettingsStore(database);
  const projectCreation = new WorkbenchProjectCreationController({ catalog: projectCatalog });
  const git = new WorkbenchCoreGitFeature({
    database, transcript, identities: threadIdentity, projectCatalog, projectCreation, transitions: worktreeGitTransitions, writeStamps, agentContext, threadWorkflow,
    // Git arc ingress is live before task slices are built; nothing fences until then.
    taskSlices: () => taskSlicesBuilt,
    scratchFolder: threadId => threadScratch.path(threadId),
    threadState: () => threadState,
    publishThreadState: operation => run("threadState", operation, "Git arc publication"),
    subagents: () => collaboration.subagents,
    stats: () => coreStats?.stats ?? null,
    approvals: () => interactions.approvals,
    activeTurn: async (threadId, harness) => {
      const turn = await lookup.provider(harness).threads.latestTurn(threadId);
      return turn?.status === "inProgress" ? WorkbenchTurnIdSchema.parse(turn.id) : null;
    },
    log: logProcess,
  });
  const { gitArc, threadGit, workingTree, gitPeer, branchPositions, gitCheckout, gitRuntime, mirrors } = git;
  coreStats = new WorkbenchCoreStatsFeature({
    context, database, providers, projectCatalog, run, log: logProcess,
  });
  const { stats, accountLimits } = coreStats;
  const threadStateFeature = threadState = new WorkbenchThreadStateFeature({
    agentContext,
    providers,
    identities: { threads: threadIdentity, items: transcriptIdentity },
    itemActivity: transcript,
    readComposerProfiles: () => profileStore.read(),
    recordComposerProfileUsage: (profileId, at) => profileStore.recordUsage(profileId, at),
    recordComposerModelUsage: (harness, modelId, at) => modelUsage.record(harness, modelId, at),
    database,
    getProjectCatalog: () => projectCatalog.getCurrentSnapshot(),
    gitArcs: gitArc,
    settlementHold: async threadId => await facts.settlementHold(threadId)
      ?? (await taskSlicesBuilt?.holdsSettlement(threadId) ? "taskSlices" : null),
    isCompactionTurn: (threadId, turnId) => threadHandoffs.isCompactionTurn(threadId, turnId),
    keepsAppliedProfile: threadId => threadHandoffs.keepsAppliedProfile(threadId),
    refreshThread: (harness, target) => continuations.refresh(harness, target),
    listSubagents: (projectId) => collaboration.subagents.listRelationships(projectId),
    adoptChildren: (projectId, threadId) => collaboration.subagents.adoption.adoptChildren(projectId, threadId),
    log: logProcess,
    resolveProjectById: (projectId) => projectCatalog.resolveProjectById(projectId),
    resolveProjectFromCwd: (cwd, options) => projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, options),
    transitions: worktreeGitTransitions,
    locks: threadTransitions,
    pruneThreadVis: threadIds => vis.prune(threadIds),
  });
  const threadStateController = threadStateFeature.controller;
  projectCatalog.subscribeMerges(merges => {
    void (async () => {
      for (const merge of merges) {
        await threadIdentity.refreshThreads(merge.threadIds.map(threadId => WorkbenchThreadIdSchema.parse(threadId)));
        await threadStateController.absorbMergedProject(merge.sourceId, merge.targetId);
      }
    })().catch(error => logProcess({ source: "PROJECT", subject: "merge absorption", status: "failed", error }));
  });
  threadSummaries = new WorkbenchThreadSummaryIndex({
    resolveProject: async threadId => (await lookup.identity(threadId))?.projectId ?? null,
    peekProject: projectId => threadStateController.peekProject(projectId),
    readProject: projectId => threadStateController.readProject(projectId),
    subscribeProjects: listener => threadStateController.subscribeProjects(listener),
    seedFacts: () => database.readThreadSummaryFactSeeds(),
    log: logProcess,
  });
  const summaries = threadSummaries;
  const busyThreads = threadBusy = new WorkbenchThreadBusyTracker({
    readWorkingThreadIds: async () => (await database.readThreadStateRecords({ selection: "working" })).map(record => record.threadId),
    subscribe: listener => threadStateController.subscribe((_projectId, entry) => {
      if (entry.entryKind !== "draft") listener(entry.threadId, entry.lifecycle.kind === "working");
    }),
    hold: reason => context.busy.hold("threads", reason),
    log: logProcess,
  });
  facts.endVisOnSettlement(listener => threadStateController.subscribe(listener));
  facts.clearBackgroundQuestionnairesOnSettle(listener => threadStateController.subscribe(listener));
  const network = new WorkbenchCoreNetworkFeature({
    database,
    questionnaires: () => interactions.questionnaires,
    history: facts.networkHistory,
    log: logProcess,
  });
  network.releaseOnSettlement(listener => threadStateController.subscribe(listener));
  const collaboration = new WorkbenchCoreSubagentsFeature({
    network, workbenchOrigin: context.localDaemonOrigin,
    database, transcript, identities: threadIdentity, lookup, projectCatalog, profileStore, threadState: threadStateFeature, facts, gitArc,
    accountLimits, threadInstructions, setSummaryFacts,
    compaction: {
      isCompacting: async threadId => (await summaries.read(threadId))?.summary.facts.compacting === true,
      subscribe: listener => summaries.subscribe(listener),
    },
    approvals: () => interactions.approvals,
    questionnaires: () => interactions.questionnaires,
    questionnaireResponses: () => interactions.questionnaireResponses,
    threadActions: () => threadActions,
    inbox: readInbox,
    messageWaitHandoff,
    subagentQueueHandoff,
    taskSlices: () => taskSlicesBuilt,
  });
  const { subagents, messages, queues } = collaboration;
  const taskSlices = createWorkbenchCoreTaskSlices({
    database, lookup, gitArc, subagents, threadState: threadStateController,
    // Only the user's recall of a run stops it.
    stopThread: threadId => threadActions.stopThread(threadId, "userStopped"),
    publishRuntime: (threadId, change) => turns.publish(threadId, change),
    setSummaryFacts,
  });
  taskSlicesBuilt = taskSlices;
  const interactions = new WorkbenchInteractionsFeature({
    context, database, transcript, identities: threadIdentity, transcriptIdentity, commandApprovals, approvalHandoff, lookup,
    projectCatalog, threadState: threadStateFeature, agentContext, facts, harnesses, providers, turnLiveness, transcriptReader,
    publishRuntime: (threadId, change) => turns.publish(threadId, change),
    gitArc,
    threadInstructions,
    compactionSettled: threadId => compaction.settled(threadId),
    inbox: readInbox,
    log: logProcess,
  });
  const { approvalReview, approvals, questionnaires, questionnaireSteers, questionnaireResponses, admissions: inputAdmissions } = interactions;
  const threadFiles = new ThreadToolFileStore({
    directory: path.join(context.dataRootPath, ".cache", "mcp-downloads"),
    database,
    threads: {
      onSettled: listener => threadStateController.subscribe((_projectId, entry) => {
        if (entry.entryKind !== "draft" && entry.lifecycle.settled) listener(entry.threadId);
      }),
      // A launch's new thread reads as idle, hence settled, until its first message, which may carry files delivered meanwhile.
      settled: async threadId => {
        const entry = await lookup.entry(threadId);
        if (!entry) return null;
        return entry.lifecycle.settled && !await database.threadAwaitsLaunchInput(threadId);
      },
    },
    onError: error => logProcess({ source: "MCP", subject: "download cleanup", status: "failed", error }),
  });
  const threadScratch = new ThreadScratchFolders({
    directory: path.join(context.dataRootPath, "daemon", "scratch"),
    threads: {
      onClosed: listener => threadStateController.subscribe((_projectId, entry) => {
        if (entry.entryKind !== "draft" && ThreadScratchFolders.closes(entry)) listener(entry.threadId);
      }),
      closed: async threadId => {
        const entry = await lookup.entry(threadId);
        return entry ? ThreadScratchFolders.closes(entry) : null;
      },
    },
    onError: error => logProcess({ source: "THREAD", subject: "scratch folder cleanup", status: "failed", error }),
  });
  const mcpPackages = new McpPackageInstaller({
    root: path.join(context.dataRootPath, "daemon", "mcp-servers", "packages"),
    log: logProcess,
  });
  /** The thread and the folder its agent works in, where its event filters and scripts run; null once it is gone. */
  const threadFolder = async (threadId: string) => {
    const [identity, entry] = await Promise.all([lookup.identity(threadId), lookup.entry(threadId)]);
    if (!identity || !entry) return null;
    return { threadId: identity.threadId, projectId: identity.projectId, entry, cwd: entry.entryKind === "subagent" ? entry.cwd : identity.projectRoot };
  };
  const toolGuards = new WorkbenchToolGuards({
    readGuards: async (threadId, toolName) => await threadWorkflow.readToolGuards(threadId, toolName),
    run: createThreadJsonScriptRunner({
      scratchDirectory: path.join(context.dataRootPath, "daemon", "tool-guards"),
      thread: threadFolder,
      run: facts.runAsThread,
    }),
  });
  const workbenchEvents = new WorkbenchEventSources(createWorkbenchEventEnvironment({
    thread: async threadId => await threadFolder(threadId),
    subscribe: listener => threadStateController.subscribe(listener),
    projectEntries: async projectId => (await threadStateController.getSnapshot(ProjectIdSchema.parse(projectId))).entries,
    readUntriagedFeedback: request => stats.readUntriagedFeedback(request),
    readFiledFeedback: request => stats.readFiledFeedback(request),
    onFeedbackChanged: listener => stats.onFeedbackChanged(listener),
    daemonId: () => network.relay.self()?.daemonId ?? null,
    runScript: async (threadId, command, signal) => {
      const thread = await threadFolder(threadId);
      if (!thread) throw new Error("The subscribing thread is gone.");
      return await runThreadShellCommand(facts.runAsThread, thread, command, {}, signal);
    },
  }));
  const mcpServers = new WorkbenchMcpServerController({
    database, readDeviceIdentity, downloads: threadFiles, packages: mcpPackages, workbenchEvents, grants: facts.grants,
    resolveProject: async projectId => {
      const project = await projectCatalog.resolveProjectById(projectId);
      const location = projectCatalog.getFacts().locations?.data.find(entry => entry.project.id === project.id);
      return { id: project.id, rootPath: project.rootPath, identityKey: location?.identityKey ?? null };
    },
    events: {
      deliver: async (threadId, input) => await messages.sendEvents({ threadId: WorkbenchThreadIdSchema.parse(threadId), ...input }),
      present: async (threadId, text) => await spillText(text, { save: async body => await threadFiles.spill(threadId, body) }),
      isLive: async threadId => (await lookup.entry(threadId))?.lifecycle.settled === false,
      held: async threadId => WorkbenchThreadEventHold.of((await lookup.entry(threadId))?.lifecycle ?? null) !== null,
      filter: createMcpEventFilter({
        scratchDirectory: path.join(context.dataRootPath, "daemon", "event-filters"),
        thread: threadFolder,
        run: facts.runAsThread,
      }),
      changed: threadIds => {
        void Promise.all(threadIds.map(async threadId => {
          const eventSubscriptions = await mcpServers.threadSubscriptions(threadId);
          turns.publish(threadId, { eventSubscriptions });
          // Paused subscriptions start no turns, so they leave a thread waiting on nothing.
          threadStateController.setThreadListening(WorkbenchThreadIdSchema.parse(threadId), eventSubscriptions.some(subscription => !subscription.paused));
        })).catch((error: unknown) => logProcess({ source: "MCP", subject: "event subscription publication", status: "failed", error }));
      },
    },
  });
  const stopFollowingSubscribedThreads = threadStateController.subscribe((_projectId, entry) => {
    if (entry.entryKind === "draft") return;
    if (!entry.lifecycle.settled) {
      if (!WorkbenchThreadEventHold.of(entry.lifecycle)) mcpServers.releaseHeldEvents(entry.threadId);
      return;
    }
    void mcpServers.forgetThread(entry.threadId).catch((error: unknown) =>
      logProcess({ source: "MCP", subject: "settled thread event subscriptions", status: "failed", error }));
  });
  const readWorkingThreads = async () => {
    const records = await database.readThreadStateRecords({ selection: "working" });
    const identities = await Promise.all(records.map(record => lookup.identity(record.threadId)));
    return identities.flatMap(identity => identity ? [{ projectId: identity.projectId, threadId: identity.threadId }] : []);
  };
  const mcpProjectServers = new McpProjectServerLifetime({
    readWorking: readWorkingThreads,
    subscribe: listener => threadStateController.subscribe((projectId, entry) => {
      if (entry.entryKind !== "draft") listener(projectId, entry.threadId, entry.lifecycle.kind === "working");
    }),
    active: projectId => mcpServers.noteFolderActive(projectId),
    release: projectId => {
      void mcpServers.releaseProject(projectId).catch((error: unknown) =>
        logProcess({ source: "MCP", subject: "project servers release", status: "failed", error }));
    },
    log: logProcess,
  });
  const inbox = new WorkbenchThreadInbox({
    identities: threadIdentity, providers, transcript, admissions: inputAdmissions, admission, questionnaireSteers, autoCompact,
    holds: {
      usageLimited: threadId => threadActions.usageLimited(threadId),
      awaitsResume: threadId => threadActions.awaitsResume(threadId),
      holdAgentMessage: (threadId, message) => threadActions.holdAgentMessage(threadId, message),
      recordUsageLimitHold: (threadId, message) => threadActions.recordUsageLimitHoldFor(threadId, message),
      recordReactionHold: (threadId, input, heldItemId) => threadActions.recordReactionHold(threadId, input, heldItemId),
    },
    questionnaires: questionnaireResponses,
    readSkills: threadId => facts.readThreadSkills(threadId),
    log: logProcess,
  });
  inboxBuilt = inbox;
  const threadActions = new WorkbenchThreadActionController({
    questionnaireSteers,
    inbox,
    admission,
    questionnaireAnswers: questionnaireResponses,
    usageLimits: { limitedProvider: threadId => database.readUsageLimitedProvider(threadId, Date.now()) },
    autoCompact,
    compaction,
    approvals,
    reconciliation: transcriptReconciliation,
    transcripts: transcriptReader,
    transcript,
    shells: getProcessWorkbenchAgentMcpRequestRegistry(),
    settlement: turnSettlement,
    continuations,
    handoffs: threadHandoffs,
    providers, projects: projectCatalog, identities: threadIdentity,
    profiles: threadStateFeature, state: threadStateController,
    skills: facts.skills, components: facts.components, goals: facts.goals, todos: facts.todos, addressedFeedback: facts.addressedFeedback, vis,
    backgroundQuestionnaires: facts.backgroundQuestionnaires,
    taskSlices, subagents, readSkills: threadId => facts.readThreadSkills(threadId),
    log: logProcess,
  });
  // A new turn retires the dead turns beneath it, then takes the agent messages they stranded.
  const unsubscribeTurnStarted = transcript.subscribeTurnStarted(async ({ threadId, turnId }) => {
    if (!lease.isCurrent()) return;
    // A newly live turn means any questionnaire its steers waited on was answered or dropped.
    if (await turnLiveness.turnStarted(threadId)) {
      void questionnaireSteers.release(threadId).catch(error => logProcess({
        source: "THREAD", subject: `${threadId} virtual steer release`, status: "failed", error,
      }));
    }
    await turnSettlement.settleSuperseded(threadId, turnId);
    // A hidden compaction turn's session is about to be replaced, so agent messages wait for the turn that follows.
    if (threadHandoffs.isCompactionTurn(WorkbenchThreadIdSchema.parse(threadId), WorkbenchTurnIdSchema.parse(turnId))) return;
    if (lease.isCurrent()) await threadActions.resendUndeliveredAgentMessages(threadId, turnId);
  });
  // Message waits keep admitted mail until its recipient's model sees it.
  const unsubscribeAgentMessageDelivery = transcript.subscribeAgentMessageDelivery?.(({ threadId, message }) => {
    if (lease.isCurrent()) messages.delivered(threadId, message);
  }) ?? (() => undefined);
  // The commit delivering an answer recorded its questionnaire and dropped it from the thread's list; observers learn it here.
  const unsubscribeAnsweredQuestionnaires = transcript.subscribeAnsweredQuestionnaires?.(async threadId => {
    if (lease.isCurrent()) await facts.backgroundQuestionnaires.publish(threadId);
  }) ?? (() => undefined);
  const unsubscribeAutoCompactSettled = transcript.subscribeSettled(threadIds => {
    if (!lease.isCurrent()) return;
    void autoCompact.refreshObserved(threadIds);
    void turnLiveness.settled(threadIds);
  });
  // Held steers live outside the transcript stream, so open views learn about them from this push.
  const unsubscribeHeldSteers = transcript.subscribeHeldSteers(async ({ threadId, turnId }) => {
    if (!lease.isCurrent()) return;
    const heldAgentMessageCount = await database.readTranscriptHeldAgentMessageCount(threadId);
    if (lease.isCurrent()) setSummaryFacts(threadId, { heldAgentMessageCount });
    const harness = (await lookup.identity(threadId))?.bindings[0]?.harness;
    if (harness && lease.isCurrent()) {
      context.broadcastProviderNotification(WorkbenchHarnessSchema.parse(harness), {
        method: "steer/history/changed", params: { threadId, turnId },
      });
    }
  });
  const launches = new WorkbenchThreadLaunchController({
    readProjectSkills: projectId => skillCatalog.readActivatableSkills(projectId),
    database, projects: projectCatalog, actions: threadActions, threadState: threadStateFeature,
    addressedFeedback: facts.addressedFeedback,
    files: threadFiles,
    log: logProcess,
  });
  const { snapshot: projectSnapshot, search, store: projectStore, files: projectFiles } = projects;
  const daemonRequests = new WorkbenchDaemonRequestController({
    autoCompact,
    autoResume,
    commandApprovals,
    approvalReview,
    mcpServers,
    projectStore,
    workingTree,
    branchPositions,
    gitCheckout,
    gitRuntime,
    providers,
    threadActions,
    launches,
    presentationExport: threadStateController,
    agents: skillCatalog,
    files: projectFiles,
    gitArc,
    nativeFiles: new WorkbenchNativeFileController(projectCatalog),
    profiles: profileStore,
    modelUsage,
    profileTargets: {
      readComposerProfileTarget: async (slot) => await threadStateController.readComposerProfileTarget(slot),
      setComposerProfileTarget: async (slot, selection) => await threadStateController.setComposerProfileTarget(slot, selection),
    },
    projects: projectCatalog,
    projectCreation,
    projectSnapshot,
    questionnaireResponses,
    threadGrants: facts.grants,
    search,
    settings,
    stats,
    accountLimits,
    threadIdentity: { resolve: (input, options) => harnesses.resolveThreadIdentity(input, options) },
  });
  const browseSessionCleanup = new BrowseSessionCleanupSupervisor({
    threads: {
      onSettled: listener => threadStateController.subscribe((_projectId, entry) => {
        if (entry.entryKind !== "draft" && entry.lifecycle.settled) listener(entry.threadId);
      }),
      settled: async threadId => (await lookup.entry(threadId))?.lifecycle.settled ?? null,
    },
    stopThreadSessions: async threadId => {
      if (!lease.isCurrent()) return;
      await run("browseExecution", execution => execution.stopThreadSessions(threadId), "Browse settled-thread cleanup");
    },
    stopSettledThreadSessions: async settled => {
      if (!lease.isCurrent()) return;
      await run("browseExecution", execution => execution.stopSettledThreadSessions(settled), "Browse settled-thread sweep");
    },
  });
  /** Apply one provider observation to thread lifecycle and its owners; a held turn end replays here once nothing carries its work. */
  const settleObservation = async (...[harness, observed]: Parameters<DaemonRuntimeObjects["providerObservations"]["observe"]>) => {
    const observation = await threadStateFeature.observeProviderNotification(harness, observed);
    if (!lease.isCurrent()) return null;
    const lifecycle = observation?.lifecycle ?? null;
    // Yielded calls and connected thread MCP servers belong to their turn, and to the turn continuing its work.
    if (observed.lifecycle?.event?.kind === "turnCompleted") {
      const threadId = observed.lifecycle.threadId;
      getProcessWorkbenchAgentMcpRequestRegistry().stopBackgroundCalls(threadId);
      void mcpServers.endTurn(threadId).catch((error: unknown) =>
        logProcess({ source: "MCP", subject: "finished turn thread servers release", status: "failed", error }));
    }
    continuations.observe(harness, observed, lifecycle);
    autoResume.observe(observed);
    if (observed.accountChanged) autoResume.accountChanged(harness);
    return lifecycle;
  };
  const registrations: Pick<DaemonRuntimeObjects, typeof WORKBENCH_CORE_FEATURE_KEYS[number]> = {
    agentContext,
    approvals,
    approvalReview,
    voiceSettings,
    browseSessionCleanup, daemonRequests, gitArc, gitPeer, branchPositions, harnesses, mcpServers, messages, modules, network, projectCatalog, projectSnapshot, projectStore, questionnaires, stats, subagents, subagentQueues: queues, threadGit, threadState: threadStateFeature, threadActions, threadInbox: inbox, threadSkills: facts.skills, threadTodos: facts.todos, backgroundQuestionnaires: facts.backgroundQuestionnaires, taskSlices, threadWorkflow, threadWorkflowSettings, threadInstructions, transcriptReader, transcriptReconciliation,
    vis,
    threadHandoffs,
    toolGuards,
    toolReveals,
    workingTree,
    gitRuntime,
    accountLimits,
    threadRuntime: turns.threadRuntime,
    threadSummaries: summaries,
    workspaceSearch: search,
    threadFiles,
    threadScratch,
    questionnaireResponses,
    threadGrants: facts.grants,
    launches,
    projectFiles,
    providerObservations: {
      observe: async (harness, observed) => {
        if (!lease.isCurrent()) return null;
        stats.observeProviderNotification(harness, observed);
        accountLimits.noteActivity(harness);
        const ended = observed.lifecycle?.event?.kind === "turnCompleted"
          ? { threadId: observed.lifecycle.threadId, turnId: observed.lifecycle.event.turnId, state: observed.lifecycle.event.status }
          : null;
        // Some providers' transcripts already read the turn ended before its end is recorded; their own end report is final.
        if (ended) void threadHandoffs.observeTurnSettled(ended);
        // A turn compaction or refresh stopped to continue its work ends only if no turn carries that work.
        if (ended && heldTurnEnds.hold(ended.threadId, ended.turnId, () => settleObservation(harness, observed))) return null;
        return await settleObservation(harness, observed);
      },
    },
  };
  return new WorkbenchCoreFeature({
    hasPendingWork: () => admission.hasPendingWork() || inputAdmissions.hasPendingWork() || compaction.hasPendingWork()
      || autoCompact.hasPendingWork() || autoResume.hasPendingWork() || threadHandoffs.hasPendingWork()
      || launches.hasPendingWork() || stats.hasPendingWork() || transcriptReconciliation.hasPendingWork()
      // Subscriptions that asked to keep the daemon awake; others catch up on its next wake.
      || mcpServers.holdsDaemonAwake(),
    captureReloadState: (): WorkbenchCoreReloadState => ({
      projectStartup: projectCatalog.captureReloadState(),
      approvals: approvals.captureReloadState(),
      messageWaits: messages.captureReloadState(),
      subagentQueues: queues.captureReloadState(),
      heldAgentContext: agentContext.captureHeld(),
    }),
    afterCommit: () => {
      approvals.activate();
      stopShellObservation ??= turns.observeShells();
      // User steers wait in the transcript's held steers; agent messages in the message waits' undelivered mail.
      getProcessWorkbenchAgentMcpRequestRegistry().activateUndeliveredMessages(undeliveredMessagesOwner, async threadId => [
        ...await database.readTranscriptHasUndeliveredUserSteer(threadId) ? [{}] : [],
        ...messages.undeliveredSenders(threadId),
      ]);
      // Mail carried across a reload can outlive a delivery an earlier generation missed; the transcript is the truth.
      void (async () => {
        for (const threadId of messages.undeliveredThreadIds()) {
          for (const message of await database.readTranscriptDeliveredAgentMessages(threadId)) {
            if (lease.isCurrent()) messages.delivered(threadId, message);
          }
        }
      })().catch(error => logProcess({ source: "THREAD", subject: "undelivered agent mail reconciliation", status: "failed", error }));
      const startAutoResume = () => autoResume.start().catch((error: unknown) => logProcess({
        source: "THREAD", subject: "auto resume armed threads", status: "failed", error,
      }));
      void startAutoResume();
      // The sweep settles turns a previous daemon left running without passing through provider observation.
      if (coldStart) void turnSettlement.startColdSweep().finally(() => { void startAutoResume(); });
      void compaction.retireStrandedBefore(generationStartedAt);
      void busyThreads.start();
      gitRuntime.start();
      void mcpProjectServers.start();
      void readWorkingThreads()
        .then(working => mcpServers.sweepThreadServers(new Set(working.map(thread => thread.threadId))))
        .catch((error: unknown) => logProcess({ source: "MCP", subject: "thread server sweep", status: "failed", error }));
      void mcpServers.startEvents()
        .catch((error: unknown) => logProcess({ source: "MCP", subject: "event subscriptions resume", status: "failed", error }));
      if (!initialCatalog) return;
      browseSessionCleanup.start();
      void vis.start();
      for (const [phase, start] of [
        ["composer profiles", () => profileStore.start()],
        ["project discovery", () => projectCatalog.readCatalog()],
      ] as const) {
        void start().catch((error: unknown) => {
          logProcess({ source: "DAEMON", subject: `background ${phase}`, status: "failed", error });
        });
      }
    },
    beginRuntimeDrain: () => {
      compaction.beginRuntimeDrain();
      admission.beginRuntimeDrain();
      autoCompact.beginRuntimeDrain();
      launches.beginRuntimeDrain();
      messages.beginRuntimeDrain();
      subagents.beginRuntimeDrain();
    },
    dispose: async (reportPhase = () => undefined) => {
      stopShellObservation?.();
      stopShellObservation = null;
      getProcessWorkbenchAgentMcpRequestRegistry().releaseUndeliveredMessages(undeliveredMessagesOwner);
      facts.stopObserving();
      turns.stopObserving();
      network.stopObserving();
      unsubscribeAutoCompactSettled();
      unsubscribeTurnStarted();
      unsubscribeHeldSteers();
      unsubscribeAgentMessageDelivery();
      unsubscribeAnsweredQuestionnaires();
      busyThreads.dispose();
      mcpProjectServers.dispose();
      stopFollowingSubscribedThreads();
      collaboration.forwarding.dispose();
      summaries.dispose();
      facts.disposeVis();
      continuations.dispose();
      autoResume.dispose();
      await threadHandoffs.dispose();
      await autoCompact.dispose();
      await admission.dispose();
      reportPhase("orphaned turn sweep disposal");
      await turnSettlement.dispose();
      reportPhase("transcript reconciliation disposal");
      await transcriptReconciliation.dispose();
      reportPhase("working-tree disposal");
      await workingTree.dispose();
      branchPositions.dispose();
      mirrors.dispose();
      gitRuntime.dispose();
      accountLimits.dispose();
      reportPhase("browse session cleanup disposal");
      browseSessionCleanup.dispose();
      reportPhase("subagent queue disposal");
      queues.dispose();
      reportPhase("subagent disposal");
      await subagents.dispose();
      reportPhase("thread-message disposal");
      await messages.dispose();
      reportPhase("thread launch disposal");
      await launches.dispose();
      reportPhase("Git arc disposal");
      gitArc.dispose();
      reportPhase("MCP server disposal");
      await mcpPackages.dispose();
      await mcpServers.dispose();
      await threadFiles.dispose();
      await threadScratch.dispose();
      reportPhase("stats disposal");
      await stats.dispose();
      reportPhase("questionnaire disposal");
      await questionnaires.dispose();
      approvals.dispose();
      reportPhase("thread-state disposal");
      await threadStateFeature.dispose();
      reportPhase("composer profile disposal");
      await voiceSettings.dispose();
      await profileStore.dispose();
      await modelUsage.dispose();
      reportPhase("search disposal");
      await search.dispose();
      reportPhase("project snapshot disposal");
      projectFiles.dispose();
      projectSnapshot.dispose();
      reportPhase("project catalog disposal");
      await projectCatalog.dispose();
    },
    registrations,
    start: async (reportPhase) => {
      const startedAt = performance.now();
      const ready = (subject: string) => {
        if (startupDiagnostics) logProcess({ source: "DAEMON", subject, status: "ready", elapsedMs: performance.now() - startedAt });
      };
      if (initialCatalog) {
        reportPhase("validate retained project catalog");
        await projectCatalog.start();
        ready("project catalogue");
        threadFiles.start();
        threadScratch.start();
        ready("core");
        return;
      }
      reportPhase("prepared project catalog");
      await projectCatalog.start();
      ready("project catalogue");
      // Settlement lookups resolve threads through the catalog, so cleanup waits for it.
      threadFiles.start();
      threadScratch.start();
      reportPhase("composer profile startup");
      await profileStore.start();
      reportPhase("browse session cleanup startup");
      browseSessionCleanup.start();
      void vis.start();
      ready("core");
    },
  });
}

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, import("../daemon-runtime-objects").DaemonProviderNotification>()({
  access: "agent",
  children: [WorkbenchTopologyNode, WorkbenchWebNode, WorkbenchAgentCommandNode, WorkbenchMcpNode, WorkbenchInstructionsNode, WorkbenchCodexInstructionNode, CodexBridgeNode, OpenCodeBridgeNode, ClaudeBridgeNode, AntigravityBridgeNode, ProviderRuntimeNode, WorkbenchBrowseNode, WorkbenchVoiceNode, WorkbenchLanguageNode, WorkbenchInstallationUpdateNode, WorkbenchWebSocketNode],
  create: (context, { get, run, lease, handoffState, isReplacing, mode }) => {
    const reloadState = handoffState as WorkbenchCoreReloadState | undefined;
    return createWorkbenchCoreFeature(
      context,
      run,
      lease,
      get("reloadDirt"),
      get("database"),
      get("commandApprovals"),
      get("transcript"),
      get("threadIdentity"),
      get("transcriptIdentity"),
      get("turnRecovery"),
      get("threadTransitions"),
      mode === "initial",
      isReplacing("server:database") ? undefined : reloadState?.projectStartup,
      reloadState?.approvals,
      reloadState?.messageWaits,
      reloadState?.subagentQueues,
      reloadState?.heldAgentContext,
    );
  },
  description: "Reload core Workbench state, Git, project, harness, and supervisor code.",
  // Workers load as bundles of these entries rather than through this graph, so their sources are listed for reload dirt.
  entries: [
    path.join(__dirname, "..", "lib", "workbench", "git", "git-process-worker.ts"),
    path.join(__dirname, "..", "lib", "workbench", "git", "git-arc-edit-worker.ts"),
    path.join(__dirname, "..", "lib", "workbench", "ripgrep", "ripgrep-worker.ts"),
    path.join(__dirname, "..", "lib", "workbench", "commands", "gpt-5-token-worker.ts"),
    path.join(__dirname, "..", "..", "..", "scripts", "skill-component-build.mts"),
    path.join(__dirname, "..", "..", "..", "scripts", "vis-build.mts"),
  ],
  lifecycle: "atomic",
  provides: WORKBENCH_CORE_FEATURE_KEYS,
  requires: [
    "database", "commandApprovals", "reloadDirt", "transcript", "threadIdentity", "transcriptIdentity", "turnRecovery", "threadTransitions",
  ],
  safeAll: true,
  scope: "server:core",
});
