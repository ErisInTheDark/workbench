/*
 * Exports:
 * - DaemonReloadableModules: reloadable helper modules the process shell reads through the core node.
 * - DaemonProviderNotification: provider event routed into the core node.
 * - DaemonCodexAppServerRuntime: persistent Codex app-server registration.
 * - DaemonBrowseExecution: warm Browse execution registration.
 * - DaemonDatabaseRegistration: mandatory SQLite lifecycle and typed statement registration.
 * - DaemonTranscriptRegistration: SQLite transcript recording and recovery registration.
 * - DaemonRuntimeObjects: centralized live object registry contract populated by reloadable nodes.
 */
import type CodexThreadOperations from "./providers/codex/CodexThreadOperations";
import type WorkbenchDaemonSleepController from "./WorkbenchDaemonSleepController";
import type CodexConfigurationController from "./providers/codex/CodexConfigurationController";
import * as workbenchPromptFiles from "./lib/workbench/instructions/WorkbenchPromptFiles";
import type { WorkbenchTranscriptSnapshot } from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import type { TranscriptStreamUpdate, TranscriptLiveUpdate } from "workbench-shared/workbench/transcript/thread-transcript-stream";
import type {
  WorkbenchTranscriptObservation,
  WorkbenchTranscriptRecordingContext,
} from "./database/transcript/workbench-transcript-types";
import type WorkbenchDatabaseController from "./database/WorkbenchDatabaseController";
import type { WorkbenchDatabaseRequestMethods } from "./database/workbench-database-requests";
import type { WorkbenchHarness } from "workbench-shared/types";
import type { ThreadContextUsageSnapshot } from "workbench-shared/workbench/thread/thread-context-usage";
import type BrowseSessionCleanupSupervisor from "./browse/BrowseSessionCleanupSupervisor";
import type CodexAppServer from "./providers/codex/CodexAppServer";
import type CodexStdioBridge from "./providers/codex/CodexStdioBridge";
import type { CodexStdioBridgeReloadState } from "./providers/codex/CodexStdioBridge";
import type CodexLifecycleController from "./providers/codex/CodexLifecycleController";
import type WorkbenchCodexSandboxNetworkController from "./providers/codex/WorkbenchCodexSandboxNetworkController";
import type WorkbenchCommandApprovalController from "./interactions/WorkbenchCommandApprovalController";
import type WorkbenchAgentCommandController from "./agent/WorkbenchAgentCommandController";
import type WorkbenchAgentMcpController from "./agent/WorkbenchAgentMcpController";
import type WorkbenchToolRevisionController from "./agent/WorkbenchToolRevisionController";
import type WorkbenchCodexInstructionAdapter from "./providers/codex/WorkbenchCodexInstructionAdapter";
import type WorkbenchDaemonRequestController from "./transport/WorkbenchDaemonRequestController";
import type WorkbenchInstallationUpdateController from "./runtime/WorkbenchInstallationUpdateController";
import type WorkbenchThreadActionController from "./thread/WorkbenchThreadActionController";
import type WorkbenchBrowseController from "./browse/WorkbenchBrowseController";
import type WorkbenchGitArcFeature from "./git/WorkbenchGitArcFeature";
import type WorkbenchHarnessController from "./providers/WorkbenchHarnessController";
import type WorkbenchDaemonHttpRouter from "./transport/WorkbenchDaemonHttpRouter";
import type WorkbenchDaemonReloadController from "./WorkbenchDaemonReloadController";
import type WorkbenchReloadDirtController from "./runtime/WorkbenchReloadDirtController";
import type WorkbenchProjectCatalogController from "./project/WorkbenchProjectCatalogController";
import type WorkbenchProjectSnapshotController from "./project/WorkbenchProjectSnapshotController";
import type WorkbenchQuestionnaireController from "./interactions/WorkbenchQuestionnaireController";
import type WorkbenchSubagentFeature from "./subagents/WorkbenchSubagentFeature";
import type WorkbenchThreadGitFeature from "./thread/WorkbenchThreadGitFeature";
import type WorkbenchThreadStateFeature from "./thread/WorkbenchThreadStateFeature";
import type WorkbenchThreadIdentityController from "./thread/WorkbenchThreadIdentityController";
import type WorkbenchTranscriptIdentityController from "./transcript/WorkbenchTranscriptIdentityController";
import type WorkbenchTurnRecoveryController from "./WorkbenchTurnRecoveryController";
import type WorkbenchWebSocketRequestController from "./WorkbenchWebSocketRequestController";
import type WorkbenchStatsController from "./stats/WorkbenchStatsController";
import type WorkbenchProvider from "./providers/WorkbenchProvider";

export type DaemonReloadableModules = {
  workbenchPromptFiles: Pick<typeof workbenchPromptFiles, "buildWorkbenchPromptInstructions" | "buildWorkbenchThreadUtilityDeveloperInstructions" | "filterWorkbenchInstructionContent" | "listWorkbenchInstructionMechanics" | "ensureWorkbenchPromptFiles">;
};

export interface DaemonProviderNotification {
  harness: WorkbenchHarness;
  observation: import("workbench-shared/workbench/provider/provider-observation").WorkbenchProviderObservation;
}

export interface DaemonCodexAppServerRuntime {
  appServer: CodexAppServer;
  attachBridge(bridge: CodexStdioBridge, options?: { publish?: boolean }): void;
  deactivateBridge(bridge: CodexStdioBridge): void;
  beginBridgeHandoff(bridge: CodexStdioBridge, options?: Parameters<CodexStdioBridge["detachForReload"]>[0]): import("../../shared/reload/ReloadableNode").ReloadableNodeHandoff;
  detachBridge(bridge: CodexStdioBridge, options?: Parameters<CodexStdioBridge["detachForReload"]>[0]): Promise<CodexStdioBridgeReloadState>;
  isAvailable(): boolean;
  isTransitioning(): boolean;
  waitUntilReady(): Promise<void>;
}

export interface DaemonBrowseExecution {
  stopThreadSessions(threadId: string): Promise<void>;
  stopSettledThreadSessions(settled: (threadId: string) => Promise<boolean | null>): Promise<void>;
  executeBrowseRequest(body: Buffer, signal: AbortSignal): Promise<Response>;
  executeSessionRequest(request: { body: Buffer; method: string; url: string }, signal: AbortSignal): Promise<Response>;
  handleBrowseHttpRequest: WorkbenchBrowseController["handleBrowseHttpRequest"];
  handleSessionsHttpRequest: WorkbenchBrowseController["handleSessionsHttpRequest"];
  initialize(): Promise<void>;
}

/** Every registered database request plus the lifecycle and hand-written reads the daemon uses. */
export interface DaemonDatabaseRegistration extends WorkbenchDatabaseRequestMethods, Pick<WorkbenchDatabaseController,
  "assertReady" | "close" | "failure" | "loopWorkers" | "runProbe" | "query" | "queryHistory" | "readInitialProjectCatalog" | "readStats" | "start" | "state"> {}

export interface DaemonTranscriptRegistration {
  isThreadObserved(threadId: string): boolean;
  acceptLiveUpdate?(update: TranscriptLiveUpdate): void;
  acceptApprovalOutcome(entry: import("workbench-shared/workbench/provider/provider-approval").WorkbenchApprovalOutcomeEntry): void;
  assertReady(): void;
  captureProviderGap(threadId: string, error: unknown): Promise<Error>;
  dispose(): void;
  readonly failure: Error | null;
  readonly pendingRecoveryThreadIds: Promise<readonly string[]>;
  prefetch(
    request: import("workbench-shared/workbench/database/transcript/workbench-transcript-contract").WorkbenchTranscriptPrefetchRequest,
  ): Promise<import("workbench-shared/workbench/database/transcript/workbench-transcript-contract").WorkbenchTranscriptPrefetchResult>;
  readBodies(
    request: import("workbench-shared/workbench/database/transcript/workbench-transcript-contract").WorkbenchTranscriptBodiesRequest,
  ): Promise<WorkbenchTranscriptSnapshot>;
  readRecoveryGaps(threadId: import("workbench-shared/workbench/identity").WorkbenchThreadId): Promise<import("./database/transcript/WorkbenchTranscriptCaptureGapController").WorkbenchTranscriptCaptureGapEntry[]>;
  read(request: { threadId: string; beforeTurnIndex?: number; turnIds?: string[]; turnLimit: number }): Promise<WorkbenchTranscriptSnapshot | null>;
  readContextUsage(threadId: string): Promise<ThreadContextUsageSnapshot | null>;
  readMaterializedTurnIds(threadId: string, turnIds: readonly string[]): Promise<string[]>;
  readAbandonedHoldThreadIds(before: number, scope?: "compactionQueue"): Promise<string[]>;
  record(
    observations: readonly WorkbenchTranscriptObservation[],
    context: WorkbenchTranscriptRecordingContext,
  ): Promise<import("./database/transcript/workbench-transcript-types").WorkbenchTranscriptSettlement>;
  /** Optional: transcript generations from before thread moments lack it. */
  recordThreadStop?(threadId: string, turnId: string): Promise<void>;
  start(): Promise<void>;
  subscribeItemActivity(
    listener: (activity: import("./database/transcript/WorkbenchTranscriptController").WorkbenchTranscriptItemActivity) => Promise<void> | void,
  ): () => void;
  subscribeTurnStarted(
    listener: (event: import("./database/transcript/WorkbenchTranscriptController").WorkbenchTranscriptTurnEvent) => Promise<void> | void,
  ): () => void;
  /** Optional: transcript generations from before compaction handoffs lack it. */
  subscribeTurnSettled?(
    listener: (event: import("./database/transcript/workbench-transcript-types").WorkbenchTranscriptTurnSettlement) => Promise<void> | void,
  ): () => void;
  /** Optional: transcript generations from before compaction handoffs lack it. */
  subscribeContextUsage?(
    listener: (event: import("./database/transcript/WorkbenchTranscriptController").WorkbenchTranscriptContextUsage) => Promise<void> | void,
  ): () => void;
  /** Optional: transcript generations from before agent-message delivery publication lack it. */
  subscribeAgentMessageDelivery?(
    listener: (event: import("./database/transcript/WorkbenchTranscriptController").WorkbenchTranscriptAgentMessageDelivery) => Promise<void> | void,
  ): () => void;
  /** Optional: transcript generations from before background answers were recorded at delivery lack it. */
  subscribeAnsweredQuestionnaires?(listener: (threadId: string) => Promise<void> | void): () => void;
  subscribeHeldSteers(
    listener: (event: import("./database/transcript/WorkbenchTranscriptController").WorkbenchTranscriptTurnEvent) => Promise<void> | void,
  ): () => void;
  subscribeSettled(listener: (threadIds: readonly string[]) => void): () => void;
  subscribe(subscription: {
    id: string;
    request: { threadId: string; turnIds?: string[]; turnLimit: number };
    publish: (snapshot: WorkbenchTranscriptSnapshot | null) => void | Promise<void>;
    publishStream?(update: TranscriptStreamUpdate): void;
    moments?: boolean;
  }): Promise<void>;
  unsubscribe(id: string): void;
}


export interface DaemonRuntimeObjects {
  agentContext: import("./agent/WorkbenchAgentContextController").default;
  threadSkills: import("./thread/WorkbenchThreadSkillsController").default;
  threadWorkflow: import("./thread/WorkbenchThreadWorkflowReader").default;
  threadWorkflowSettings: import("./thread/WorkbenchThreadWorkflowSettings").default;
  toolGuards: import("./agent/WorkbenchToolGuards").default;
  threadInstructions: import("./thread/WorkbenchThreadInstructionBuilder").default;
  threadTodos: import("./thread/WorkbenchThreadTodoController").default;
  backgroundQuestionnaires: import("./thread/WorkbenchThreadBackgroundQuestionnaireController").default;
  taskSlices: import("./thread/WorkbenchTaskSliceController").default;
  mcpServers: import("./mcp-servers/WorkbenchMcpServerController").default;
  vis: import("./vis/WorkbenchVisController").default;
  daemonSleep: WorkbenchDaemonSleepController;
  transcriptReader: import("./transcript/WorkbenchTranscriptReader").default;
  transcriptReconciliation: import("./transcript/WorkbenchTranscriptReconciliationController").default;
  voiceSettings: import("./voice/VoiceSettingsStore").default;
  voice: {
    controller: import("./voice/WorkbenchVoiceController").default;
    settings: import("./voice/VoiceSettingsStore").default;
    agents(): Promise<import("workbench-shared/types").WorkbenchAgentOption[]>;
  };
  providerObservations: {
    observe(
      harness: WorkbenchHarness,
      facts: import("workbench-shared/workbench/provider/provider-observation").WorkbenchProviderObservation,
    ): Promise<import("workbench-shared/workbench/thread/thread-state").WorkbenchThreadLifecycle | null>;
  };
  codexRuntime: import("./providers/codex/CodexRuntimeNode").CodexRuntime;
  codexLifecycle: CodexLifecycleController;
  codexConfiguration: WorkbenchProvider["configuration"]["modelContext"] & {
    containsGlobalGuidance(sections: string[]): Promise<boolean[]>;
  };
  codexThreadOperations: CodexThreadOperations;
  codexNativeConfiguration: CodexConfigurationController;
  codexWindowsSandbox: import("./providers/codex/CodexWindowsSandbox").default;
  codexTools: import("./providers/codex/CodexToolsController").default;
  codexExecutor: import("./providers/codex/CodexExecServer").default;
  codexSandboxAcl: import("./providers/codex/CodexSandboxAclController").default;
  commandCapacity: import("./exec/WorkbenchCommandCapacity").default;
  shellRunner: import("./exec/WorkbenchShellRunner").default;
  codexProvider: WorkbenchProvider;
  openCodeService: import("./providers/opencode/OpenCodeServiceController").default;
  openCodeModelCatalog: {
    read: import("./providers/opencode/OpenCodeServiceController").default["readModelCatalog"];
  };
  openCodeThreadOperations: import("./providers/opencode/OpenCodeThreadOperations").default;
  openCodeCustomModels: import("./providers/opencode/OpenCodeCustomModelsController").default;
  openCodeProvider: WorkbenchProvider;
  claudeSessions: import("./providers/claude/ClaudeSessionHost").default;
  claudeThreadOperations: import("./providers/claude/ClaudeThreadOperations").default;
  claudeTranscriptAdapter: import("./providers/claude/ClaudeTranscriptAdapter").default;
  claudeConfiguration: import("./providers/claude/ClaudeConfigurationController").default;
  claudeProvider: WorkbenchProvider;
  antigravitySessions: import("./providers/antigravity/AntigravitySessionHost").default;
  antigravityThreadOperations: import("./providers/antigravity/AntigravityThreadOperations").default;
  antigravityTranscriptAdapter: import("./providers/antigravity/AntigravityTranscriptAdapter").default;
  antigravityConfiguration: import("./providers/antigravity/AntigravityConfigurationController").default;
  antigravitySignIn: import("./providers/antigravity/AntigravitySignInController").default;
  antigravityProvider: WorkbenchProvider;
  agentCommand: WorkbenchAgentCommandController;
  browseExecution: DaemonBrowseExecution;
  browseSessionCleanup: BrowseSessionCleanupSupervisor;
  codexAppServer: DaemonCodexAppServerRuntime;
  codexBridge: CodexStdioBridge;
  toolRevision: WorkbenchToolRevisionController;
  repo: import("./git/WorkbenchRepoController").default;
  /** A thread's tool files: downloads, fetched pages, kept results and spilled output. */
  threadFiles: import("./thread-files/ThreadToolFileStore").default;
  /** Each thread's scratch folder, writable in its sandbox until the thread closes. */
  threadScratch: import("./thread-files/ThreadScratchFolders").default;
  webSearchBackend: import("./lib/workbench/web/web-search-backend").WebSearchBackend;
  web: import("./lib/workbench/web/WorkbenchWebController").default;
  html: import("./lib/workbench/html/WorkbenchHtmlController").default;
  codexSandboxNetwork: WorkbenchCodexSandboxNetworkController;
  codexInstructions: WorkbenchCodexInstructionAdapter;
  database: DaemonDatabaseRegistration;
  commandApprovals: WorkbenchCommandApprovalController;
  daemonRequests: WorkbenchDaemonRequestController;
  installationUpdate: WorkbenchInstallationUpdateController;
  threadActions: WorkbenchThreadActionController;
  threadInbox: import("./thread/WorkbenchThreadInbox").default;
  threadHandoffs: import("./turn/WorkbenchThreadHandoffController").default;
  toolReveals: import("./agent/WorkbenchToolReveals").default;
  gitArc: WorkbenchGitArcFeature;
  gitPeer: import("./git/WorkbenchGitPeerController").default;
  branchPositions: import("./git/WorkbenchBranchPositionController").default;
  harnesses: WorkbenchHarnessController;
  mcp: WorkbenchAgentMcpController;
  modules: DaemonReloadableModules;
  daemonHttp: WorkbenchDaemonHttpRouter;
  projectCatalog: WorkbenchProjectCatalogController;
  projectSnapshot: WorkbenchProjectSnapshotController;
  projectFiles: import("./project/WorkbenchProjectFileController").default;
  /** Each project folder's language session and the shared document drafts it sees. */
  projectLanguage: {
    sessions: import("./language/WorkbenchProjectLanguageController").default;
    documents: import("./language/WorkbenchProjectDocumentController").default;
  };
  workingTree: import("./git/WorkbenchWorkingTreeController").default;
  gitRuntime: import("./git/WorkbenchGitRuntimeController").default;
  accountLimits: import("./providers/WorkbenchAccountLimitsController").default;
  /** Per-thread live provider facts for thread observations. */
  threadRuntime: {
    /** Runtime for many observed thread entries from one batched read; entries it could not read are absent. */
    readMany(entries: readonly Exclude<import("workbench-shared/workbench/thread/thread-state").WorkbenchThreadSidebarEntry, { entryKind: "draft" }>[]): Promise<ReadonlyMap<string, import("workbench-shared/workbench/thread/thread-state").ThreadRuntime>>;
    readTokenUsage(threadId: string): Promise<import("workbench-shared/workbench/thread/thread-state").ThreadRuntime["tokenUsage"]>;
    /** `change` carries pushed values; null means token usage may have changed and must be reread. */
    subscribe(listener: (threadId: string, change: Partial<import("workbench-shared/workbench/thread/thread-state").ThreadRuntime> | null) => void): () => void;
  };
  /** Every observed thread's canonical summary: lean row plus live facts. */
  threadSummaries: import("./thread/WorkbenchThreadSummaryIndex").default;
  /** Workspace search: the app's search box and agents' thread finding share it. */
  workspaceSearch: Pick<import("./project/WorkbenchSearchController").default, "search">;
  projectStore: import("./store/WorkbenchProjectStore").default;
  questionnaires: WorkbenchQuestionnaireController;
  /** Routes the user's answers to questionnaires, approvals and permission asks; personal agents answer through it too. */
  questionnaireResponses: import("./interactions/WorkbenchQuestionnaireResponseController").default;
  approvals: import("./interactions/WorkbenchApprovalController").default;
  /** The auto-approve reviewer settings, whose Jev credentials also serve `wb classify`. */
  approvalReview: Pick<import("./approval-review/WorkbenchApprovalReviewController").default, "classify">;
  /** Standing permissions each thread holds from the user's Always answers. */
  threadGrants: import("./core/WorkbenchThreadFactsFeature").default["grants"];
  /** Durable create-and-first-message launches of new threads. */
  launches: import("./thread/WorkbenchThreadLaunchController").default;
  reloadController: WorkbenchDaemonReloadController;
  reloadDirt: WorkbenchReloadDirtController;
  messages: import("./thread/WorkbenchThreadMessageController").default;
  /** Outbound agent networking: target resolution, prompts on refusal, and relayed calls. */
  network: import("./core/WorkbenchCoreNetworkFeature").default;
  subagents: WorkbenchSubagentFeature;
  subagentQueues: import("./subagents/WorkbenchSubagentQueueController").default;
  stats: WorkbenchStatsController;
  threadGit: WorkbenchThreadGitFeature;
  threadIdentity: WorkbenchThreadIdentityController;
  /** Git transition and thread-state lock manager; its live table survives reloads through handoff. */
  threadTransitions: import("./turn/WorkbenchThreadTransitionCoordinator").default;
  transcriptIdentity: WorkbenchTranscriptIdentityController;
  threadState: WorkbenchThreadStateFeature;
  transcript: DaemonTranscriptRegistration;
  turnRecovery: WorkbenchTurnRecoveryController;
  webSocketRequests: WorkbenchWebSocketRequestController;
}
