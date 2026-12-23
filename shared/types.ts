/*
 * Exports:
 * - WorkbenchHarness: stored provider identity, independent of installation.
 * - DaemonReloadScope: reloadable daemon subsystem identity.
 * - DaemonReloadState: daemon reload lifecycle state.
 * - DaemonReloadRequest: daemon reload request contract.
 * - DaemonReloadResponse: daemon reload response contract.
 * - WorkbenchReloadDirtScope/WorkbenchReloadDirtSnapshot: shared app and daemon reload dirt.
 * - WorkbenchFrontendGeneration: JavaScript and stylesheet identities for one browser build snapshot.
 * - WorkbenchAppRuntimeSnapshot/WorkbenchAppRuntimeStore: browser-facing app reload and tab-freshness observation port.
 * - WorkbenchDaemonRuntimeStore: browser-facing daemon reload observation and command port.
 * - WorkbenchLocalCapabilitySettings: local capability settings contract.
 * - WorkbenchLocalCapabilitySettingsResponse: local capability read response.
 * - WorkbenchLocalCapabilitySettingsUpdateRequest: local capability update request.
 * - WorkbenchBrowseCommandRequest: Browse command request contract.
 * - WorkbenchBrowseCommandResponse: Browse command response contract.
 * - WorkbenchBrowseSessionMode: Browse headed/headless mode.
 * - WorkbenchBrowseSessionLifecycleState: Browse session lifecycle state.
 * - WorkbenchBrowseSessionSource: Browse session ownership source.
 * - WorkbenchBrowseSessionSummary: Browse session summary contract.
 * - WorkbenchBrowseSessionListRequest: Browse session list request.
 * - WorkbenchBrowseSessionListResponse: Browse session list response.
 * - WorkbenchBrowseSessionControlRequest: Browse session control request.
 * - WorkbenchBrowseSessionControlResponse: Browse session control response.
 * - WorkbenchBrowseAgentWaitState: Browse navigation wait state.
 * - WorkbenchBrowseAgentWaitSelectorState: Browse selector wait state.
 * - WorkbenchBrowseAgentAction: Browse action union.
 * - WorkbenchBrowseAgentBaseRequest: common Browse agent request fields.
 * - WorkbenchBrowseAgentActionName: Browse action name union.
 * - WorkbenchBrowseAgentSessionRequest: Browse session request fields.
 * - WorkbenchBrowseAgentBrowserRequest: active-browser request fields.
 * - WorkbenchBrowseAgentDoctorRequest: Browse doctor request.
 * - WorkbenchBrowseAgentStatusRequest: Browse status request.
 * - WorkbenchBrowseAgentOpenRequest: Browse open request.
 * - WorkbenchBrowseAgentSnapshotRequest: Browse snapshot request.
 * - WorkbenchBrowseAgentClickRequest: Browse click request.
 * - WorkbenchBrowseAgentFillRequest: Browse fill request.
 * - WorkbenchBrowseAgentEvalRequest: Browse evaluation request.
 * - WorkbenchBrowseAgentInitScriptRequest: Browse pre-navigation script request.
 * - WorkbenchBrowseAgentHelpRequest: Browse command-help request.
 * - WorkbenchBrowseDevicePreset: Browse device-emulation preset.
 * - WorkbenchBrowseNetworkPreset: Browse network-throttling preset.
 * - WorkbenchBrowseColorScheme: Browse prefers-color-scheme override.
 * - WorkbenchBrowseAgentEmulateDeviceRequest: Browse device-emulation request.
 * - WorkbenchBrowseAgentEmulateColorSchemeRequest: Browse color-scheme emulation request.
 * - WorkbenchBrowseAgentThrottleCpuRequest: Browse CPU-throttling request.
 * - WorkbenchBrowseAgentThrottleNetworkRequest: Browse network-throttling request.
 * - WorkbenchBrowseAgentTraceRequest: Browse trace-lifecycle request.
 * - WorkbenchBrowseAgentHeapUsageRequest/WorkbenchBrowseAgentHeapGcRequest: Browse JS heap read and forced-collection requests.
 * - WorkbenchBrowseAgentHeapSnapshotRequest: Browse heap-snapshot summary request.
 * - WorkbenchBrowseAgentHeapSampleRequest: Browse allocation-sampling lifecycle request.
 * - WorkbenchBrowseAgentProfileRequest: Browse CPU-profile lifecycle request.
 * - WorkbenchBrowseAgentGetRequest: Browse property-read request.
 * - WorkbenchBrowseAgentHighlightRequest: Browse highlight request.
 * - WorkbenchBrowseAgentIsRequest: Browse predicate request.
 * - WorkbenchBrowseAgentTypeRequest: Browse type request.
 * - WorkbenchBrowseAgentKeyRequest: Browse key request.
 * - WorkbenchBrowseAgentMouseClickRequest: Browse mouse-click request.
 * - WorkbenchBrowseAgentMouseHoverRequest: Browse mouse-hover request.
 * - WorkbenchBrowseAgentMouseDragRequest: Browse mouse-drag request.
 * - WorkbenchBrowseAgentMouseScrollRequest: Browse mouse-scroll request.
 * - WorkbenchBrowseAgentTouchScrollRequest: Browse touch-scroll request.
 * - WorkbenchBrowseAgentCursorRequest: Browse cursor request.
 * - WorkbenchBrowseAgentSelectRequest: Browse select request.
 * - WorkbenchBrowseAgentSessionsRequest: Browse sessions request.
 * - WorkbenchBrowseAgentWaitRequest: Browse wait request.
 * - WorkbenchBrowseAgentNavigationRequest: common Browse navigation request.
 * - WorkbenchBrowseAgentBackRequest: Browse back request.
 * - WorkbenchBrowseAgentForwardRequest: Browse forward request.
 * - WorkbenchBrowseAgentForgetRequest: Browse profile-forget request.
 * - WorkbenchBrowseAgentReloadRequest: Browse reload request.
 * - WorkbenchBrowseAgentScreenshotRequest: Browse screenshot request.
 * - WorkbenchBrowseAgentRefsRequest: Browse refs request.
 * - WorkbenchBrowseAgentViewportRequest: Browse viewport request.
 * - WorkbenchBrowseAgentStopRequest: Browse stop request.
 * - WorkbenchBrowseAgentCleanupRequest: Browse cleanup request.
 * - WorkbenchBrowseAgentSequenceRequest: Browse action-sequence request.
 * - WorkbenchBrowseAgentScriptRequest: Browse script request union.
 * - WorkbenchBrowseAgentScriptBaseRequest: common Browse script fields.
 * - WorkbenchBrowseAgentScriptInlineRequest: inline Browse script request.
 * - WorkbenchBrowseAgentScriptFileRequest: file Browse script request.
 * - WorkbenchBrowseAgentScriptCommandsRequest: indexed Browse command-array request.
 * - WorkbenchBrowseAgentResponse: Browse agent response contract.
 * - WorkbenchBrowseAgentSequenceResponse: Browse sequence response.
 * - WorkbenchBrowseAgentSequenceProgressEvent: Browse sequence progress union.
 * - WorkbenchBrowseResultEntryState: Browse result lifecycle state.
 * - WorkbenchBrowseResultEntryDetailKind: Browse result detail kind.
 * - WorkbenchBrowseResultEntry: persisted Browse result contract.
 * - WorkbenchAgentOption: selectable agent option.
 * - WorkbenchAgentDefinition: resolved agent definition.
 * - WorkbenchSkillSummary: selectable skill summary.
 * - WorkbenchSkillDefinition: resolved skill definition.
 * - WorkbenchProjectIcon: selected project icon asset descriptor.
 * - WorkbenchProjectOption: selectable project option.
 * - WorkbenchLogicalProject/WorkbenchLogicalProjectLocation: display identity, observed display sources, and registered execution locations.
 * - WorkbenchLogicalProjectSummary/WorkbenchLogicalThreadRow: source-qualified status and sidebar projections.
 * - WorkbenchProjectRoot: project-root contract.
 * - WorkbenchProjectsPayload: project-list payload.
 * - WorkbenchProjectAlias: retained address for a canonical project.
 * - WorkbenchModelOption: selectable model option.
 * - WorkbenchModelContextCapability: supported model context bounds.
 * - WorkbenchComposerSettings: composer settings contract.
 * - WorkbenchComposerProfile: stored composer profile.
 * - WorkbenchComposerProfileMutation: composer profile mutation union.
 * - WorkbenchComposerProfileChanges: editable named-profile fields.
 * - WorkbenchComposerProfileStorePayload: composer profile store payload.
 * - WorkbenchSubagentRelationship: subagent relationship contract.
 * - WorkbenchSubagentActivityFacts: a child's stored live facts, read only for an unsettled list.
 * - WorkbenchSubagentActivity: a child's live facts, or why its own daemon could not report them.
 * - WorkbenchSubagentSummary: relationship, lifecycle, claim-wait and live activity summary.
 * - WorkbenchSubagentPage: paginated subagent response.
 * - WorkbenchComposerProfileSlot: composer profile slot identity.
 * - WorkbenchComposerProfileSelection/WorkbenchComposerProfileTargetSelection: unloaded browser selection and exact durable target selection.
 * - WorkbenchApprovalMode: daemon-project outside-sandbox policy carried beside a target selection.
 * - WorkbenchThreadCreationProfile: target or captured snapshot used to create a thread.
 * - WorkbenchListModelsOptions: model-list options.
 * - ChangeSummary: file-change summary.
 * - ThreadSummary: thread-list summary.
 * - ThreadPayload: full rendered thread payload with draft identity discrimination.
 * - ThreadPayloadData: thread details preserving the source identity type.
 * - WorkbenchThreadTitleRequest: provider-backed thread title mutation request.
 * - WorkbenchThreadDocumentSnapshot: thread document-store snapshot.
 * - WorkbenchThreadTurnLoadState: turn hydration state.
 * - WorkbenchThreadTurnHistoryEntry: turn history metadata.
 * - WorkbenchThreadContextEntryScope: identifies which turn-owned context entries a thread read returned.
 * - WorkbenchReadThreadOptions: thread-read options.
 * - WorkbenchSendThreadMessageOptions: thread-send options.
 * - WorkbenchThreadComposerAttachmentDraft: draft attachment contract.
 * - WorkbenchComposerInputDraft: ephemeral composer input contract used by rich editors and durable-draft bindings.
 * - WorkbenchQuestionnaireDraft: questionnaire draft state.
 * - WorkbenchUserInputOption: questionnaire answer option.
 * - WorkbenchUserInputQuestion: questionnaire question contract.
 * - WorkbenchApprovalCommandContext: approval command context.
 * - WorkbenchApprovalFilesContext: every path a file write or machine claim approval grants.
 * - WorkbenchApprovalReviewContext: the auto-approve reviewer's verdict or failure that left a request for the person.
 * - WorkbenchUserInputApprovalContext: approval request context.
 * - WorkbenchUserInputRequest: questionnaire request contract.
 * - WorkbenchUserInputAnswer: questionnaire answer contract.
 * - WorkbenchUserInputResponse: questionnaire response contract.
 * - WorkbenchSubmitUserInputRequestOptions: questionnaire submission options.
 * - WorkbenchPendingUserInputRequest: pending questionnaire state.
 * - WorkbenchQuestionnaireHistoryEntry: questionnaire history entry.
 * - WorkbenchSteerHistoryStatus: steer delivery lifecycle state.
 * - WorkbenchSteerHistoryEntry: correlated steer history entry.
 * - WORKBENCH_THREAD_RECALL_MAX_RESPONSE_CHARACTERS: recall response size limit.
 * - WORKBENCH_THREAD_RECALL_KINDS/WorkbenchThreadRecallKind: user-visible narrative record kinds.
 * - WorkbenchThreadRecallSearchRequest: recall search request.
 * - FileNode: project-tree file node.
 * - DirectoryNode: project-tree directory node.
 * - TreeNode: project-tree node union.
 * - ProjectSnapshot: project snapshot contract.
 * - ExplorerSnapshot: explorer snapshot contract.
 * - WorkbenchThreadListing: the combined thread list's placement, members, rows, folders and load status.
 * - WorkbenchThreadListingSlot/WorkbenchThreadListingStructure: the combined list's placement and member identities, unchanged by activity.
 * - WorkbenchThreadSidebarStore: read-only live sidebar store contract.
 * - WorkbenchThreadRuntimeSnapshot/WorkbenchThreadRuntimeStore: provider-facing thread state and subscription boundary.
 * - WorkbenchRouteLoadResult: route-load result.
 * - WorkbenchControls: top-level Workbench command surface.
 * - WorkbenchBindings: Workbench UI bindings contract.
 * - FilePayload: file-read payload.
 * - DeleteFileRequest: file deletion request.
 * - DeleteFileConfirmationRequired: file deletion confirmation response.
 * - DeleteFilePayload: completed file deletion payload.
 * - DeleteFileResponse: file deletion response union.
 * - SaveFilePayload: saved file payload.
 * - SaveConflictPayload: save conflict payload.
 * - WorkbenchFileOpenTarget: editor-open target.
 * - OpenFileInEditorRequest: editor-open request.
 * - OpenFileInEditorResponse: editor-open response.
 * - RevealProjectEntryRequest: explorer reveal request.
 * - RevealProjectEntryResponse: explorer reveal response.
 * - ResolveExternalFileLinkRootsRequest: external-link root request.
 * - ExternalFileLinkRoot: resolved external-link root.
 * - ResolveExternalFileLinkRootsResponse: external-link root response.
 */

import type { WorkbenchRateLimitSnapshot as RateLimitSnapshot } from "./workbench/provider/provider-account.ts";
import type { WorkbenchModelOption } from "./workbench/provider/provider-model.ts";
import type { ThreadAutoCompactCause } from "./workbench/settings/thread-auto-compact.ts";
import type { DaemonId, DraftId, FolderId, LogicalProjectId, ProjectId, ThreadDisplayKey, WorkbenchThreadId } from "./workbench/identity.ts";
import type { ProjectLocationReference } from "./workbench/project/project-location.ts";
import type {
  WorkbenchPinnedThreadSummaryEntry, WorkbenchProjectThreadSummaryCounts,
  WorkbenchProjectThreadSummaryEntry,
} from "./workbench/thread/thread-state.ts";
import type { CommandAction } from "./workbench/thread/workbench-thread-items.ts";
import type { ThreadTokenUsage } from "./workbench/thread/thread-context-usage.ts";
import type { Turn } from "./workbench/thread/workbench-thread-turn.ts";
import type { UserInput } from "./workbench/thread/workbench-thread-items.ts";
import type { WorkbenchRoute } from "./workbench/navigation/workbench-route.ts";
import type WorkbenchDaemonClient from "./workbench/daemon/WorkbenchDaemonClient.ts";
import type { DaemonReloadResponse, DaemonReloadScope } from "./workbench/daemon-reload.ts";
import type { WorkbenchReloadResponse, WorkbenchReloadScope } from "./reload/workbench-reload.ts";
import type { ProjectTreeFileCandidate } from "./workbench/project/ProjectTreeFileIndex.ts";
import type { WorkbenchThreadItemTimelineEntry } from "./workbench/thread/thread-item-timeline.ts";
import type { WorkbenchHomeThreadDisplayOrderSnapshot, WorkbenchProjectThreadSidebars, WorkbenchProjectThreadSummaries, WorkbenchThreadSidebarEntry, WorkbenchThreadSidebarSnapshot, WorkbenchThreadStateRequest } from "./workbench/thread/thread-state.ts";
import type {
  WorkbenchProjectThreadRowSidebars, WorkbenchThreadSidebarRow, WorkbenchThreadSidebarRowSnapshot,
} from "./workbench/thread/thread-sidebar-row.ts";
import type { WorkbenchFrontendGeneration } from "./frontend-generation.ts";
import type { PresentationDraftReference } from "./state/workbench-presentation-state.ts";

export type { ProviderKey as WorkbenchHarness } from "./workbench/provider/provider-key.ts";
import type { ProviderKey as WorkbenchHarness } from "./workbench/provider/provider-key.ts";
export type {
  DaemonReloadRequest,
  DaemonReloadResponse,
  DaemonReloadScope,
  DaemonReloadState,
} from "./workbench/daemon-reload.ts";

/** Dirty scopes as browsers see them, migrations included. */
export type WorkbenchReloadDirtScope = import("./reload/reload-dirt-scope.ts").ReloadDirtScope;
export type WorkbenchReloadDirtSnapshot = import("./reload/reload-dirt-scope.ts").ReloadDirtSnapshot;

export interface WorkbenchAppRuntimeSnapshot extends WorkbenchReloadDirtSnapshot {
  tabOutOfDate: boolean;
  /** Client and host scopes the attached daemon's pending update would dirty; null while unknown. */
  updateScopes: WorkbenchReloadDirtScope[] | null;
}

export interface WorkbenchAppRuntimeStore {
  getSnapshot(): WorkbenchAppRuntimeSnapshot;
  subscribe(listener: () => void): () => void;
  /** The app's in-flight reload-all / pull sequence. */
  getOperation(): import("./reload/device-reload-operation.ts").DeviceReloadOperation;
  subscribeOperation(listener: () => void): () => void;
  /** `daemonId` targets another device's daemon alone; omitted reloads this device's app, host and daemon. */
  reloadAll(options?: { daemonId?: import("./workbench/identity.ts").DaemonId }): Promise<void>;
  /** Reload exactly these scopes in reload-all's order; `daemonId` targets another device's daemon, which keeps only server scopes. */
  reloadScopes(options: { scopes: readonly WorkbenchReloadScope[]; daemonId?: import("./workbench/identity.ts").DaemonId }): Promise<void>;
  pull(options: { reload: boolean; daemonId?: import("./workbench/identity.ts").DaemonId }): Promise<void>;
}

export type { WorkbenchFrontendGeneration };

export interface WorkbenchDaemonRuntimeStore {
  getSnapshot(): WorkbenchReloadDirtSnapshot;
  subscribe(listener: () => void): () => void;
  getUpdate(): import("./workbench/installation-update-prediction.ts").PredictedInstallationUpdate | null;
  subscribeUpdate(listener: () => void): () => void;
  dismissUpdateFailure(): Promise<void>;
}

export interface WorkbenchLocalCapabilitySettings {
  browseRawCommandsEnabled: boolean;
}

export interface WorkbenchLocalCapabilitySettingsResponse {
  localCapabilities: WorkbenchLocalCapabilitySettings;
}

export interface WorkbenchLocalCapabilitySettingsUpdateRequest {
  localCapabilities: Partial<WorkbenchLocalCapabilitySettings>;
}

export interface WorkbenchBrowseCommandRequest {
  args: string[];
  cwd?: string | null;
  projectId?: string | null;
  stdin?: string | null;
  threadId: string;
  timeoutMs?: number | null;
}

export interface WorkbenchBrowseCommandResponse {
  assetUrl?: string;
  disabled?: boolean;
  durationMs: number;
  error?: string;
  exitCode: number | null;
  ok: boolean;
  stderr: string;
  steered?: boolean;
  steerTurnId?: string;
  injected?: boolean;
  injectionAcceptedAt?: number;
  injectionTurnId?: string;
  stdout: string;
  timedOut?: boolean;
}

export type WorkbenchBrowseSessionMode = "headed" | "headless";

export type WorkbenchBrowseSessionLifecycleState =
  | "orphan"
  | "running"
  | "stale"
  | "stopped"
  | "unknown";

export type WorkbenchBrowseSessionSource =
  | "registry"
  | "registry-and-runtime"
  | "runtime";

export interface WorkbenchBrowseSessionSummary {
  browserConnected: boolean | null;
  cwd: string | null;
  inactiveSince: string | null;
  initialized: boolean | null;
  lastActionAt: string | null;
  mode: WorkbenchBrowseSessionMode | null;
  name: string;
  pid: number | null;
  projectId: string | null;
  projectRootPath: string | null;
  source: WorkbenchBrowseSessionSource;
  state: WorkbenchBrowseSessionLifecycleState;
  statusError: string | null;
  threadId: string | null;
}

export interface WorkbenchBrowseSessionListRequest {
  cwd?: string | null;
  includeRuntime?: boolean | null;
  projectId?: string | null;
  threadId?: string | null;
  timeoutMs?: number | null;
}

export interface WorkbenchBrowseSessionListResponse {
  generatedAt: string;
  projectId: string | null;
  sessions: WorkbenchBrowseSessionSummary[];
}

export interface WorkbenchBrowseSessionControlRequest {
  action: "forget" | "stop";
  cwd?: string | null;
  force?: boolean | null;
  projectId?: string | null;
  session: string;
  threadId?: string | null;
  timeoutMs?: number | null;
}

export interface WorkbenchBrowseSessionControlResponse {
  result: WorkbenchBrowseCommandResponse | null;
  session: WorkbenchBrowseSessionSummary | null;
  stopped: boolean;
}

export type WorkbenchBrowseAgentWaitState = "commit" | "domcontentloaded" | "load" | "networkidle";

export type WorkbenchBrowseAgentWaitSelectorState = "attached" | "detached" | "hidden" | "visible";

export type WorkbenchBrowseAgentAction =
  | WorkbenchBrowseAgentBackRequest
  | WorkbenchBrowseAgentClickRequest
  | WorkbenchBrowseAgentCleanupRequest
  | WorkbenchBrowseAgentCursorRequest
  | WorkbenchBrowseAgentDoctorRequest
  | WorkbenchBrowseAgentEmulateColorSchemeRequest
  | WorkbenchBrowseAgentEmulateDeviceRequest
  | WorkbenchBrowseAgentEvalRequest
  | WorkbenchBrowseAgentFillRequest
  | WorkbenchBrowseAgentForgetRequest
  | WorkbenchBrowseAgentForwardRequest
  | WorkbenchBrowseAgentGetRequest
  | WorkbenchBrowseAgentHeapGcRequest
  | WorkbenchBrowseAgentHeapSampleRequest
  | WorkbenchBrowseAgentHeapSnapshotRequest
  | WorkbenchBrowseAgentHeapUsageRequest
  | WorkbenchBrowseAgentHelpRequest
  | WorkbenchBrowseAgentHighlightRequest
  | WorkbenchBrowseAgentInitScriptRequest
  | WorkbenchBrowseAgentIsRequest
  | WorkbenchBrowseAgentKeyRequest
  | WorkbenchBrowseAgentMouseClickRequest
  | WorkbenchBrowseAgentMouseDragRequest
  | WorkbenchBrowseAgentMouseHoverRequest
  | WorkbenchBrowseAgentMouseScrollRequest
  | WorkbenchBrowseAgentOpenRequest
  | WorkbenchBrowseAgentProfileRequest
  | WorkbenchBrowseAgentRefsRequest
  | WorkbenchBrowseAgentReloadRequest
  | WorkbenchBrowseAgentScreenshotRequest
  | WorkbenchBrowseAgentSelectRequest
  | WorkbenchBrowseAgentSessionsRequest
  | WorkbenchBrowseAgentSnapshotRequest
  | WorkbenchBrowseAgentStatusRequest
  | WorkbenchBrowseAgentStopRequest
  | WorkbenchBrowseAgentThrottleCpuRequest
  | WorkbenchBrowseAgentThrottleNetworkRequest
  | WorkbenchBrowseAgentTouchScrollRequest
  | WorkbenchBrowseAgentTraceRequest
  | WorkbenchBrowseAgentTypeRequest
  | WorkbenchBrowseAgentViewportRequest
  | WorkbenchBrowseAgentWaitRequest;

export interface WorkbenchBrowseAgentBaseRequest {
  action: WorkbenchBrowseAgentActionName;
  cwd?: string | null;
  projectId?: string | null;
  threadId: string;
  timeoutMs?: number | null;
}

export type WorkbenchBrowseAgentActionName =
  | "back"
  | "cleanup"
  | "click"
  | "doctor"
  | "cursor"
  | "eval"
  | "emulateColorScheme"
  | "emulateDevice"
  | "fill"
  | "forget"
  | "forward"
  | "get"
  | "heapGc"
  | "heapSample"
  | "heapSnapshot"
  | "heapUsage"
  | "help"
  | "highlight"
  | "initScript"
  | "is"
  | "key"
  | "mouseClick"
  | "mouseDrag"
  | "mouseHover"
  | "mouseScroll"
  | "open"
  | "profile"
  | "refs"
  | "reload"
  | "screenshot"
  | "select"
  | "sessions"
  | "snapshot"
  | "status"
  | "stop"
  | "throttleCpu"
  | "throttleNetwork"
  | "touchScroll"
  | "trace"
  | "type"
  | "viewport"
  | "wait";

export interface WorkbenchBrowseAgentSessionRequest extends WorkbenchBrowseAgentBaseRequest {
  session?: string | null;
}

export interface WorkbenchBrowseAgentBrowserRequest extends WorkbenchBrowseAgentSessionRequest {
  local?: boolean | null;
  mode?: WorkbenchBrowseSessionMode | null;
  persistent?: boolean | null;
}

export interface WorkbenchBrowseAgentDoctorRequest extends WorkbenchBrowseAgentSessionRequest {
  action: "doctor";
  json?: boolean | null;
}

export interface WorkbenchBrowseAgentStatusRequest extends WorkbenchBrowseAgentSessionRequest {
  action: "status";
}

export interface WorkbenchBrowseAgentOpenRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "open";
  url: string;
  wait?: WorkbenchBrowseAgentWaitState | null;
}

export interface WorkbenchBrowseAgentSnapshotRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "snapshot";
  compact?: boolean | null;
  filter?: string | null;
  maxDepth?: number | null;
  ref?: string | null;
  selector?: string | null;
}

export interface WorkbenchBrowseAgentClickRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "click";
  ref?: string | null;
  selector?: string | null;
}

export interface WorkbenchBrowseAgentFillRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "fill";
  pressEnter?: boolean | null;
  ref?: string | null;
  selector?: string | null;
  value: string;
}

export interface WorkbenchBrowseAgentEvalRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "eval";
  expression: string;
}

export interface WorkbenchBrowseAgentInitScriptRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "initScript";
  expression: string;
}

export interface WorkbenchBrowseAgentHelpRequest extends WorkbenchBrowseAgentBaseRequest {
  action: "help";
  topic?: string | null;
}

export type WorkbenchBrowseDevicePreset = "clear" | "iphone-14" | "pixel-7";
export type WorkbenchBrowseNetworkPreset = "clear" | "fast-3g" | "offline" | "slow-3g";
export type WorkbenchBrowseColorScheme = "clear" | "dark" | "light";

export interface WorkbenchBrowseAgentEmulateDeviceRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "emulateDevice";
  preset: WorkbenchBrowseDevicePreset;
}

export interface WorkbenchBrowseAgentEmulateColorSchemeRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "emulateColorScheme";
  scheme: WorkbenchBrowseColorScheme;
}

export interface WorkbenchBrowseAgentThrottleCpuRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "throttleCpu";
  rate: number | null;
}

export interface WorkbenchBrowseAgentThrottleNetworkRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "throttleNetwork";
  preset: WorkbenchBrowseNetworkPreset;
}

export interface WorkbenchBrowseAgentTraceRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "trace";
  operation: "start" | "stop";
}

export interface WorkbenchBrowseAgentHeapUsageRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "heapUsage";
}

export interface WorkbenchBrowseAgentHeapGcRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "heapGc";
}

export interface WorkbenchBrowseAgentHeapSnapshotRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "heapSnapshot";
  /** Workspace-relative file for the raw `.heapsnapshot`. */
  outputPath?: string | null;
}

export interface WorkbenchBrowseAgentHeapSampleRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "heapSample";
  /** Start only: also count allocations collected before stop, not just survivors. */
  garbage?: boolean | null;
  operation: "start" | "stop";
  /** Stop only: workspace-relative file for the raw `.heapprofile`. */
  outputPath?: string | null;
}

export interface WorkbenchBrowseAgentProfileRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "profile";
  operation: "start" | "stop";
  /** Stop only: workspace-relative file for the raw `.cpuprofile`. */
  outputPath?: string | null;
}

export interface WorkbenchBrowseAgentGetRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "get";
  ref?: string | null;
  selector?: string | null;
  what: "box" | "checked" | "html" | "markdown" | "text" | "title" | "url" | "value" | "visible";
}

export interface WorkbenchBrowseAgentHighlightRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "highlight";
  durationMs?: number | null;
  ref?: string | null;
  selector?: string | null;
}

export interface WorkbenchBrowseAgentIsRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "is";
  check: "checked" | "visible";
  ref?: string | null;
  selector?: string | null;
}

export interface WorkbenchBrowseAgentTypeRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "type";
  delayMs?: number | null;
  mistakes?: boolean | null;
  /** Focus this element and type into it; otherwise text goes to the current focus. */
  ref?: string | null;
  selector?: string | null;
  text: string;
}

export interface WorkbenchBrowseAgentKeyRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "key";
  key: string;
}

export interface WorkbenchBrowseAgentMouseClickRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "mouseClick";
  button?: "left" | "middle" | "right" | null;
  clickCount?: number | null;
  returnXPath?: boolean | null;
  x: number;
  y: number;
}

export interface WorkbenchBrowseAgentMouseHoverRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "mouseHover";
  returnXPath?: boolean | null;
  x: number;
  y: number;
}

export interface WorkbenchBrowseAgentMouseDragRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "mouseDrag";
  button?: "left" | "middle" | "right" | null;
  delayMs?: number | null;
  fromX: number;
  fromY: number;
  returnXPath?: boolean | null;
  steps?: number | null;
  toX: number;
  toY: number;
}

export interface WorkbenchBrowseAgentMouseScrollRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "mouseScroll";
  deltaX: number;
  deltaY: number;
  intervalMs?: number | null;
  park?: boolean | null;
  repeat?: number | null;
  returnXPath?: boolean | null;
  x: number;
  y: number;
}

export interface WorkbenchBrowseAgentTouchScrollRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "touchScroll";
  deltaX: number;
  deltaY: number;
  fling?: boolean | null;
  intervalMs?: number | null;
  repeat?: number | null;
  speed?: number | null;
  x: number;
  y: number;
}

export interface WorkbenchBrowseAgentCursorRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "cursor";
}

export interface WorkbenchBrowseAgentSelectRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "select";
  ref?: string | null;
  selector?: string | null;
  value: string;
}

export interface WorkbenchBrowseAgentSessionsRequest extends WorkbenchBrowseAgentBaseRequest {
  action: "sessions";
  includeRuntime?: boolean | null;
}

export interface WorkbenchBrowseAgentWaitRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "wait";
  argument?: string | null;
  ms?: number | null;
  state?: WorkbenchBrowseAgentWaitSelectorState | null;
  type: "load" | "selector" | "timeout";
}

export interface WorkbenchBrowseAgentNavigationRequest extends WorkbenchBrowseAgentBrowserRequest {
  wait?: WorkbenchBrowseAgentWaitState | null;
}

export interface WorkbenchBrowseAgentBackRequest extends WorkbenchBrowseAgentNavigationRequest {
  action: "back";
}

export interface WorkbenchBrowseAgentForwardRequest extends WorkbenchBrowseAgentNavigationRequest {
  action: "forward";
}

export interface WorkbenchBrowseAgentForgetRequest extends WorkbenchBrowseAgentSessionRequest {
  action: "forget";
}

export interface WorkbenchBrowseAgentReloadRequest extends WorkbenchBrowseAgentNavigationRequest {
  action: "reload";
}

export interface WorkbenchBrowseAgentScreenshotRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "screenshot";
  animations?: "allow" | "disabled" | null;
  fullPage?: boolean | null;
  /** Capture only this main-frame element. */
  ref?: string | null;
  selector?: string | null;
  type?: "jpeg" | "png" | null;
}

export interface WorkbenchBrowseAgentRefsRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "refs";
}

export interface WorkbenchBrowseAgentViewportRequest extends WorkbenchBrowseAgentBrowserRequest {
  action: "viewport";
  height: number;
  scale?: number | null;
  width: number;
}

export interface WorkbenchBrowseAgentStopRequest extends WorkbenchBrowseAgentSessionRequest {
  action: "stop";
  force?: boolean | null;
}

export interface WorkbenchBrowseAgentCleanupRequest extends WorkbenchBrowseAgentBaseRequest {
  action: "cleanup";
  force?: boolean | null;
  sessions?: string[] | null;
}

export interface WorkbenchBrowseAgentSequenceRequest {
  actions: WorkbenchBrowseAgentAction[];
  streamProgress?: boolean | null;
  summary?: string | null;
  stopOnError?: boolean | null;
}

export type WorkbenchBrowseAgentScriptRequest =
  | WorkbenchBrowseAgentScriptCommandsRequest
  | WorkbenchBrowseAgentScriptFileRequest
  | WorkbenchBrowseAgentScriptInlineRequest;

export interface WorkbenchBrowseAgentScriptBaseRequest {
  cwd: string;
  /** Internal: screenshots reach the model without a transcript image card (vis self-checks). */
  hiddenScreenshots?: boolean;
  mode?: WorkbenchBrowseSessionMode | null;
  session?: string | null;
  streamProgress?: boolean | null;
  summary?: string | null;
  stopOnError?: boolean | null;
  threadId: string;
  timeoutMs?: number | null;
  vars?: Record<string, string> | null;
}

export interface WorkbenchBrowseAgentScriptInlineRequest extends WorkbenchBrowseAgentScriptBaseRequest {
  commands?: never;
  script: string;
  scriptPath?: never;
}

export interface WorkbenchBrowseAgentScriptFileRequest extends WorkbenchBrowseAgentScriptBaseRequest {
  commands?: never;
  script?: never;
  scriptPath: string;
}

export interface WorkbenchBrowseAgentScriptCommandsRequest extends WorkbenchBrowseAgentScriptBaseRequest {
  commands: string[];
  script?: never;
  scriptPath?: never;
}

export interface WorkbenchBrowseAgentResponse extends WorkbenchBrowseCommandResponse {
  action?: WorkbenchBrowseAgentActionName;
  args?: string[];
  cleanupResults?: WorkbenchBrowseCommandResponse[];
  session?: string;
}

export interface WorkbenchBrowseAgentSequenceResponse {
  durationMs: number;
  error?: string;
  ok: boolean;
  results: WorkbenchBrowseAgentResponse[];
  stoppedAtIndex: number | null;
}

export type WorkbenchBrowseAgentSequenceProgressEvent =
  | {
      durationMs: number;
      ok: boolean;
      results: WorkbenchBrowseAgentResponse[];
      stoppedAtIndex: number | null;
      type: "browse-sequence-complete";
    }
  | {
      startedAt: number;
      summary?: string | null;
      totalActions: number;
      type: "browse-sequence-start";
    }
  | {
      action: WorkbenchBrowseAgentActionName;
      index: number;
      result: WorkbenchBrowseAgentResponse;
      type: "browse-action-complete";
    }
  | {
      action: WorkbenchBrowseAgentActionName;
      index: number;
      session?: string | null;
      startedAt: number;
      type: "browse-action-start";
    };

export type WorkbenchBrowseResultEntryState = "completed" | "failed" | "inProgress" | "queued";

export type WorkbenchBrowseResultEntryDetailKind = "error" | "result" | "text";

export interface WorkbenchBrowseResultEntry {
  action: WorkbenchBrowseAgentActionName | string;
  actionIndex: number;
  assetUrl: string | null;
  commandItemId: string | null;
  detailKind?: WorkbenchBrowseResultEntryDetailKind | null;
  detailLabel?: string | null;
  detailText?: string | null;
  durationMs: number | null;
  entryKey: string;
  recordedAt: number;
  session: string | null;
  state: WorkbenchBrowseResultEntryState;
  threadId: string;
  turnId: string;
}

export interface WorkbenchAgentOption {
  name: string;
  description: string;
  path: string;
}

export interface WorkbenchAgentDefinition extends WorkbenchAgentOption {
  prompt: string;
}

export interface WorkbenchSkillSummary {
  name: string;
  description: string;
  path: string;
  relativePath: string;
}

export interface WorkbenchSkillDefinition extends WorkbenchSkillSummary {
  content: string;
}

export interface WorkbenchProjectIcon {
  path: string;
  rootId: string;
}

export interface WorkbenchProjectOption {
  id: ProjectId;
  icon?: WorkbenchProjectIcon;
  kind: "git" | "workspace" | "workbench-library" | "daemon";
  lastCommitTimeMs: number | null;
  name: string;
  rootPath: string;
  roots: WorkbenchProjectRoot[];
  relativePath: string;
  workspacePath?: string;
}

export interface WorkbenchLogicalProjectLocation {
  target: ProjectLocationReference;
  daemonId: DaemonId;
  hostname: string;
  name: string;
  rootPath: string;
  displayPath?: string;
  project: WorkbenchProjectOption | null;
}

export interface WorkbenchLogicalProject {
  id: LogicalProjectId;
  matchKey: string;
  label: string;
  storedLabel?: string;
  displayName?: string;
  displayPath?: string | null;
  locations: WorkbenchLogicalProjectLocation[];
  observedLocations?: Array<{
    daemonId: DaemonId;
    projectId: ProjectId;
    hostname: string;
    rootPath: string;
    project: WorkbenchProjectOption;
  }>;
  /** Folders this app hides; absent from `locations` and `observedLocations`. */
  hiddenLocations?: Array<{ daemonId: DaemonId; projectId: ProjectId; hostname: string; rootPath: string }>;
}

export interface WorkbenchLogicalProjectSummary {
  counts: WorkbenchProjectThreadSummaryCounts;
  lastThreadUpdateAt: number | null;
  pinnedThreads: Array<{ location: ProjectLocationReference; entry: WorkbenchPinnedThreadSummaryEntry }>;
  unsettledThreads: Array<{ location: ProjectLocationReference; entry: WorkbenchProjectThreadSummaryEntry }>;
}

export interface WorkbenchLogicalThreadRow {
  logicalProjectId: LogicalProjectId;
  location: ProjectLocationReference;
  hostname: string;
  rootPath: string;
  /** Lean row; per-thread detail rides the thread observation. */
  entry: WorkbenchThreadSidebarRow;
  observedOnly?: boolean;
}

export interface WorkbenchProjectRoot {
  id: string;
  isPrimary: boolean;
  name: string;
  relativePath: string;
  rootPath: string;
}

export interface WorkbenchProjectAlias {
  alias: string;
  projectId: ProjectId;
}

export interface WorkbenchProjectsPayload {
  data: WorkbenchProjectOption[];
  aliases?: WorkbenchProjectAlias[];
  rootPath: string;
}

export type { WorkbenchModelOption } from "./workbench/provider/provider-model.ts";

export interface WorkbenchComposerSettings {
  contextWindowTokens?: number | null;
  agentPath: string | null;
  harness: WorkbenchHarness;
  model: string;
  reasoningEffort: string | null;
  serviceTier: "fast" | null;
}

export interface WorkbenchModelContextCapability {
  model: string;
  defaultTokens: number;
  /** Smallest selectable window; absent means the default is also the floor. */
  minimumTokens?: number;
  maximumTokens: number;
}

export interface WorkbenchComposerProfile extends WorkbenchComposerSettings {
  createdAt: number;
  lastUsedAt?: number | null;
  description?: string;
  id: string;
  name: string;
  updatedAt: number;
}

export type WorkbenchComposerProfileChanges = Partial<Omit<WorkbenchComposerProfile, "id" | "createdAt" | "updatedAt" | "lastUsedAt">>;

export type WorkbenchComposerProfileMutation =
  | { kind: "delete"; profileId: string }
  | { kind: "upsert"; profile: WorkbenchComposerProfile; changes?: WorkbenchComposerProfileChanges };

export interface WorkbenchComposerProfileStorePayload {
  profiles: WorkbenchComposerProfile[];
}

export interface WorkbenchSubagentRelationship {
  createdAt: number;
  cwd: string;
  directSubagentIndex: number;
  /** Parent's view: set when the child lives in another folder or on another daemon; `cwd` is that folder's root. */
  location?: { daemonId: DaemonId; hostname: string; projectId: ProjectId; settledAt: number | null } | undefined;
  /** Child's view: set when the parent lives on another daemon. */
  parent?: { daemonId: DaemonId; hostname: string } | undefined;
  name: string;
  parentThreadId: WorkbenchThreadId;
  profileId: string;
  profileName: string;
  projectId: ProjectId;
  threadId: WorkbenchThreadId;
  title: string;
  updatedAt: number;
}

/** What a subagent thread is doing now, derived from its stored transcript. */
export interface WorkbenchSubagentActivityFacts {
  lastEditAt: number | null;
  /** The mode it last entered and since when (epoch ms); null before any, absent from daemons that predate it. */
  mode?: { name: string; since: number } | null;
  /** Epoch ms of its newest message to its parent; null when none, absent from daemons that predate it. */
  lastParentMessageAt?: number | null;
  /** Unfinished calls of the child's live turns, oldest first; `since` is epoch ms, `itemId` its transcript item. */
  runningCalls: Array<{ itemId: string; kind: "shell" | "tool"; label: string; since: number }>;
  /**
   * Since when (epoch ms) a live turn's newest model request has had no output; null when not waiting, absent from daemons
   * or providers that predate it.
   */
  modelWait?: { since: number } | null;
}

/** A child's live facts, or why its own daemon could not report them. */
export type WorkbenchSubagentActivity =
  | ({ kind: "reported" } & WorkbenchSubagentActivityFacts)
  | { kind: "unavailable"; hostname: string };

export interface WorkbenchSubagentSummary extends WorkbenchSubagentRelationship {
  claimWait?: import("./workbench/git/git-arc-wait").GitArcWait | null;
  activityStatus: "active" | "inactive" | "unknown";
  lastActivityAt: number;
  /** List-only live facts; absent elsewhere, including every wait read. */
  activity?: WorkbenchSubagentActivity;
  lifecycle?: import("./workbench/thread/thread-state.ts").WorkbenchThreadLifecycle;
  pinned?: boolean;
}

export interface WorkbenchSubagentPage {
  nextCursor: string | null;
  subagents: WorkbenchSubagentSummary[];
}

export type WorkbenchComposerProfileSlot =
  | { draftId: DraftId; kind: "draft"; projectId: ProjectId }
  | { kind: "new-thread"; projectId: ProjectId }
  /** The profile the project's task slice cards start on; each start saves the pick. */
  | { kind: "task-slice"; projectId: ProjectId }
  | { kind: "thread"; projectId: ProjectId; threadId: WorkbenchThreadId };

/** Outside-sandbox policy for daemon-project threads; absent means approvals on. */
export type WorkbenchApprovalMode = "approvals" | "skip" | "auto";

export type WorkbenchComposerProfileSelection =
  | { kind: "custom"; settings?: WorkbenchComposerSettings; approvalMode?: WorkbenchApprovalMode }
  | { kind: "profile"; profileId: string; settings: WorkbenchComposerSettings; approvalMode?: WorkbenchApprovalMode };

export type WorkbenchComposerProfileTargetSelection =
  | { kind: "custom"; settings: WorkbenchComposerSettings; approvalMode?: WorkbenchApprovalMode }
  | { kind: "profile"; profileId: string; settings: WorkbenchComposerSettings; approvalMode?: WorkbenchApprovalMode };

export type WorkbenchThreadCreationProfile =
  | { kind: "target"; slot: WorkbenchComposerProfileSlot }
  | { kind: "snapshot"; selection: WorkbenchComposerProfileTargetSelection };

export interface WorkbenchListModelsOptions {
  forceRefresh?: boolean;
}

export interface ChangeSummary {
  additions: number;
  deletions: number;
}

export interface ThreadSummary<Id extends string = WorkbenchThreadId> {
  id: Id;
  harness: WorkbenchHarness;
  name: string | null;
  preview: string;
  createdAt: number;
  updatedAt: number;
  status: string;
  cwd: string;
  source: string;
  path: string | null;
  agentNickname: string | null;
  agentRole: string | null;
}

export type ThreadPayload<Id extends string = WorkbenchThreadId | DraftId> =
  | (ThreadPayloadData<Exclude<Id, DraftId>> & { isDraft: false })
  | (ThreadPayloadData<Extract<Id, DraftId>> & { isDraft: true });

export interface ThreadPayloadData<Id extends string> extends ThreadSummary<Id> {
  recencyAt?: number | null;
  browseResultEntries?: WorkbenchBrowseResultEntry[];
  contextWindowTokens?: number | null;
  autoCompactCause?: ThreadAutoCompactCause | null;
  model: string | null;
  reasoningEffort: string | null;
  serviceTier: string | null;
  agentPath: string | null;
  nextPageCursor?: string | null;
  tokenUsage: ThreadTokenUsage | null;
  turnHistory: WorkbenchThreadTurnHistoryEntry[];
  turns: Turn[];
}

export interface WorkbenchThreadTitleRequest {
  projectId?: string;
  threadId: string;
  title: string;
}

export interface WorkbenchThreadDocumentSnapshot {
  documentsByKey: Record<string, ThreadPayload | undefined>;
  keysByThreadId: Record<string, string | undefined>;
  selectedThreadKey: string;
}

export type WorkbenchThreadTurnLoadState = "loaded" | "missing" | "unloaded";

export interface WorkbenchThreadTurnHistoryEntry {
  completedAt: number | null;
  durationMs: number | null;
  itemCount: number;
  itemIds?: string[];
  itemTimeline?: WorkbenchThreadItemTimelineEntry[];
  loadState: WorkbenchThreadTurnLoadState;
  startedAt: number | null;
  status: Turn["status"] | null;
  turnId: string;
}

export interface WorkbenchReadThreadOptions {
  cursor?: string | null;
  cwd?: string;
  readScope?: "subagentBackground";
}

export interface WorkbenchSendThreadMessageOptions {
  activatedSkillPaths?: string[];
  additionalWritableRoots?: string[];
  composerProfileSlot?: WorkbenchComposerProfileSlot;
  instructionInjections?: Record<string, string>;
  onThreadLaunched?: (thread: Pick<ThreadPayload, "id" | "harness">) => void;
  onTurnAdmitted?: (turnId: string) => void;
  selectThread?: boolean;
  stayInCreate?: boolean;
  skipAutoCompact?: boolean;
  /** Whether the composer showed that sending compacts first; a mismatch bounces the send back unsent. */
  expectAutoCompact?: boolean;
  startNewTurn?: boolean;
  workflowIds?: string[];
}

/** No `kind` is an image (older records); `url` addresses saved or still-pending content, a project file is only a pointer. */
export type WorkbenchThreadComposerAttachmentDraft =
  | { id: string; kind?: "image"; url: string }
  | { id: string; kind: "file"; url: string; name: string; bytes: number; mediaType: string }
  | { id: string; kind: "projectFile"; name: string; path: string; bytes: number };

export interface WorkbenchComposerInputDraft {
  attachments: WorkbenchThreadComposerAttachmentDraft[];
  /** Feedback and update-issue references; only new-thread drafts keep them. */
  references?: PresentationDraftReference[];
  text: string;
  updatedAt: number;
}

export interface WorkbenchQuestionnaireDraft {
  attachments: WorkbenchThreadComposerAttachmentDraft[];
  customValues: Record<string, string>;
  selectedValues: Record<string, string[]>;
  /** The questions a status-row questionnaire's draft answers; absent from every other draft. */
  source?: import("./state/workbench-client-state.ts").WorkbenchQuestionnaireDraftSource | null;
  updatedAt: number;
}

export interface WorkbenchUserInputOption {
  label: string;
  description: string;
}

export interface WorkbenchUserInputQuestion {
  id: string;
  header: string;
  question: string;
  allowOther: boolean;
  isSecret: boolean;
  options: WorkbenchUserInputOption[];
  /** Answered with the fixed reaction set as its options, plus an optional note. */
  reaction?: true;
}

export interface WorkbenchApprovalCommandContext {
  command: string;
  commandActions: CommandAction[];
  cwd: string;
  justification?: string;
  networkTarget?: string;
}

/** Every path an approval grants: `claim` gives write permission for later edits, `write` writes now. */
export interface WorkbenchApprovalFilesContext {
  action: "claim" | "write";
  paths: string[];
}

/** Why the selected auto-approve reviewer left the request for the person. */
export type WorkbenchApprovalReviewContext =
  | { outcome: "manual"; assessment: string; rationale: string | null }
  | { outcome: "failed"; error: string };

export interface WorkbenchUserInputApprovalContext {
  command?: WorkbenchApprovalCommandContext;
  files?: WorkbenchApprovalFilesContext;
  review?: WorkbenchApprovalReviewContext;
  /** The subagent thread a forwarded approval is for. */
  requester?: string;
}

export interface WorkbenchUserInputRequest {
  id: string;
  title: string;
  summary: string;
  submitLabel: string;
  approval?: WorkbenchUserInputApprovalContext;
  /** What a permission questionnaire asks about; absent for ordinary questionnaires. */
  permission?: import("./workbench/thread/thread-permission-subject.ts").WorkbenchPermissionSubject | undefined;
  questions: WorkbenchUserInputQuestion[];
}

export interface WorkbenchUserInputAnswer {
  answers: string[];
}

export interface WorkbenchUserInputResponse {
  answers: Record<string, WorkbenchUserInputAnswer>;
}

export interface WorkbenchSubmitUserInputRequestOptions {
  activatedSkillPaths?: string[];
  /** A held answer that starts a turn skips due auto-compaction, like a shift-sent message. */
  skipAutoCompact?: boolean;
  /** Whether the form showed that answering compacts first; a mismatch bounces the answer back unsent. */
  expectAutoCompact?: boolean;
  turnId?: string | null;
  insertAfterItemId?: string | null;
  insertAfterItemIndex?: number | null;
  supplementalInput?: UserInput[];
}

export interface WorkbenchPendingUserInputRequest {
  harness: WorkbenchHarness;
  threadId: string;
  requestKey: string;
  turnId: string | null;
  itemId: string | null;
  request: WorkbenchUserInputRequest;
}

export interface WorkbenchQuestionnaireHistoryEntry {
  requestKey: string;
  threadId: string;
  turnId: string;
  itemId: string | null;
  insertAfterItemId: string | null;
  insertAfterItemIndex: number | null;
  request: WorkbenchUserInputRequest;
  response: WorkbenchUserInputResponse;
  resolvedAt: number;
  /** The personal agent thread that answered for the user; absent when the user answered. */
  delegate?: { threadId: string; title: string };
}

/** `dismissed` is the user's final word on an undelivered steer; dismissed steers are never rendered. */
export type WorkbenchSteerHistoryStatus = "pending" | "sent" | "interrupted" | "failed" | "dismissed";

export interface WorkbenchSteerHistoryEntry {
  itemId?: string;
  entryKey: string;
  threadId: string;
  turnId: string;
  input: UserInput[];
  status: WorkbenchSteerHistoryStatus;
  attemptedAt: number;
  resolvedAt: number | null;
  requestId: string | null;
  canonicalItemId: string | null;
  clientUserMessageId?: string | null;
  dispatchSequence?: number | null;
  error: string | null;
}

export interface WorkbenchThreadContextEntryScope {
  mode: "turns";
  turnIds: string[];
}

export const WORKBENCH_THREAD_RECALL_MAX_RESPONSE_CHARACTERS = 20_000;

export const WORKBENCH_THREAD_RECALL_KINDS = [
  "user-message", "user-steer", "agent-message", "commentary", "final-answer", "plan", "questionnaire", "proof-of-work",
] as const;

export type WorkbenchThreadRecallKind = typeof WORKBENCH_THREAD_RECALL_KINDS[number];

export interface WorkbenchThreadRecallSearchRequest {
  action: "search";
  query: string;
  kinds?: WorkbenchThreadRecallKind[];
  limit?: number;
  cursor?: string;
}

export interface FileNode {
  isIgnored?: boolean;
  /** Git does not track this file, so deleting it loses it for good. */
  isUntracked?: boolean;
  type: "file";
  name: string;
  path: string;
}

export interface DirectoryNode {
  type: "directory";
  name: string;
  path: string;
  children: TreeNode[];
}

export type TreeNode = DirectoryNode | FileNode;

export interface ProjectSnapshot {
  projectId: ProjectId;
  root: string;
  rootPath: string;
  roots: WorkbenchProjectRoot[];
  tree: TreeNode[];
  changes: Record<string, ChangeSummary>;
  workbenchStorageRootPath: string;
}

export interface ExplorerSnapshot {
  browseLocation?: ProjectLocationReference | null;
  configuredDiscoveryRootPath: string | null;
  currentProjectId: ProjectId | "";
  projects: WorkbenchProjectOption[];
  root: string;
  rootPath: string;
  roots: WorkbenchProjectRoot[];
  tree: TreeNode[];
  projectFileCandidates: readonly ProjectTreeFileCandidate[];
  projectFileIndexId: string;
  projectFileIndexKey: string;
  projectFilePaths: readonly string[];
  isProjectLoading: boolean;
  changes: Record<string, ChangeSummary>;
  currentPath: string;
  currentThreadId: string;
  expandedDirectories: string[];
  locallyModifiedPaths: string[];
  /** Unsaved new files in the browsed folder, which exist only as drafts until saved under a name. */
  newFileDraftPaths: string[];
  fontSize: number;
  workbenchStorageRootPath: string;
}

export interface WorkbenchThreadListing {
  /** The app server's combined placement with archived page members appended to `archived`; absent until rows land. */
  placement?: import("./workbench/workspace/workspace-observation").WorkspaceThreadPlacement;
  /** Every listed member by placement key, including those whose summary is still loading. */
  members: Readonly<Record<string, import("./workbench/workspace/workspace-observation").WorkspaceThreadMember>>;
  /** Listed rows whose detail is known: thread summaries that have landed, and presentation drafts. */
  rows: readonly WorkbenchLogicalThreadRow[];
  /** Archived threads in the selected projects, whether or not their rows are loaded. */
  archivedCount: number;
  /** `settled`: the current rows query has been complete at least once; a query change resets it. */
  status: { listed: boolean; loading: boolean; error: string; settled: boolean };
}

/** A listed member's identity, without the title and activity that change while it works. */
export type WorkbenchThreadListingSlot = Omit<import("./workbench/workspace/workspace-observation").WorkspaceThreadMember, "title" | "activityAt">;

/** What the combined list is made of: placement plus member identities, unchanged by thread activity. */
export interface WorkbenchThreadListingStructure {
  placement?: import("./workbench/workspace/workspace-observation").WorkspaceThreadPlacement;
  slots: Readonly<Record<string, WorkbenchThreadListingSlot>>;
}

export interface WorkbenchThreadSidebarStore {
  getListing?: () => WorkbenchThreadListing;
  getListingStructure?: () => WorkbenchThreadListingStructure;
  subscribeListing?: (listener: () => void) => () => void;
  getHomeThreadDisplayOrder?: () => WorkbenchHomeThreadDisplayOrderSnapshot;
  getLocationSnapshot?: (location: ProjectLocationReference) => WorkbenchThreadSidebarRowSnapshot | null;
  getHomeThreadDisplayOrderSupported?: () => boolean;
  getProjectSnapshot: (projectId: ProjectId) => WorkbenchThreadSidebarRowSnapshot | null;
  getProjectThreadSidebars?: () => WorkbenchProjectThreadRowSidebars;
  getProjectThreadSummaries?: () => WorkbenchProjectThreadSummaries;
  getSnapshot: () => WorkbenchThreadSidebarRowSnapshot | null;
  subscribe: (listener: () => void) => () => void;
  /** Hold listing placement against changes the user did not cause, for an active pointer or an open thread menu. */
  setHold?: (reason: "pointer" | "menu", active: boolean) => void;
}

export interface WorkbenchThreadRuntimeSnapshot {
  currentThread: ThreadPayload | null;
  currentThreadId: string;
  subagents: WorkbenchSubagentSummary[];
  threadDocuments: WorkbenchThreadDocumentSnapshot;
  threads: ThreadSummary[];
  threadsError: string;
}

export interface WorkbenchThreadRuntimeStore {
  getSnapshot: () => WorkbenchThreadRuntimeSnapshot;
  subscribe: (listener: () => void) => () => void;
}

export interface WorkbenchRouteLoadResult {
  canonicalRoute?: WorkbenchRoute;
  error?: string;
  ok: boolean;
  pending?: boolean;
}

export type WorkbenchThreadIntent =
  | { kind: "priority"; priority: "pinned" | "main" | "snoozed" }
  | { kind: "snoozeUntil"; targetThreadId: WorkbenchThreadId }
  | { kind: "pin"; pinned: boolean }
  | { kind: "snooze"; snoozed: boolean; requestKey?: string }
  | { kind: "archive"; archived: boolean }
  | { kind: "status"; status: "needsAttention" | "completed" | "stopped" }
  | { kind: "restore" | "settle" | "stop" };

export interface WorkbenchControls {
  daemon: WorkbenchDaemonClient;
  applyRoute: (route: WorkbenchRoute) => Promise<WorkbenchRouteLoadResult>;
  createThreadDraft: (harness: WorkbenchHarness, options?: { select?: boolean; threadId?: DraftId }) => ThreadPayload<DraftId>;
  createThreadDraftAt: (location: ProjectLocationReference, harness: WorkbenchHarness,
    options?: { select?: boolean; threadId?: DraftId }) => ThreadPayload<DraftId>;
  continueThreadCreation: (draftId: DraftId, nextDraftId: DraftId) => WorkbenchRoute | null;
  daemonRuntime: WorkbenchDaemonRuntimeStore;
  refreshProjectCatalog: () => Promise<void>;
  listModels: (harness: WorkbenchHarness, options?: WorkbenchListModelsOptions) => Promise<WorkbenchModelOption[]>;
  moveThreadDraft: (sourceProjectId: ProjectId, destinationProjectId: ProjectId, draftId: DraftId) => Promise<void>;
  /** Launch a draft's thread with its first message; existing threads send through their thread store. */
  sendThreadMessage: (
    thread: ThreadPayload,
    input: UserInput[],
    options?: WorkbenchSendThreadMessageOptions,
  ) => Promise<ThreadPayload | null>;
  threadAction: (threadId: WorkbenchThreadId, intent: WorkbenchThreadIntent) => Promise<boolean>;
  setThreadTitle: (request: WorkbenchThreadTitleRequest) => Promise<string>;
  /**
   * Archived rows load only while someone shows them: a positive limit observes the newest archived threads
   * of the selected projects (merged into `logicalThreads`); null releases them.
   */
  setArchivedThreadLimit: (limit: number | null) => void;
  /** Settled threads the sidebar shows; 0 while its section is closed, so their rows never load. */
  setSettledThreadLimit: (limit: number) => void;
  setEditorFontSize: (fontSize: number) => void;
  setCurrentThreadModel: (threadId: string, model: string) => void;
  setCurrentThreadAgent: (threadId: string, agentPath: string | null) => void;
  setCurrentThreadReasoningEffort: (threadId: string, effort: string | null) => void;
  setCurrentThreadServiceTier: (threadId: string, serviceTier: string | null) => void;
  setCurrentThreadComposerSettings: (threadId: string, settings: WorkbenchComposerSettings) => void;
  toggleDirectory: (path: string) => void;
  updateThreadState: (request: WorkbenchThreadStateRequest) => Promise<void>;
  updateThreadStateWithAcceptance: (request: WorkbenchThreadStateRequest) => Promise<boolean>;
  deleteFile: (filePath: string, options?: { confirmUntracked?: boolean }) => Promise<DeleteFileResponse>;
  deleteThreadDraft: (draftId: DraftId, projectId?: ProjectId) => Promise<void>;
  deletePresentationDraft: (draftId: DraftId) => Promise<void>;
  retargetPresentationDraft: (
    draftId: DraftId, location: ProjectLocationReference, logicalProjectId?: LogicalProjectId,
  ) => Promise<void>;
  setPresentationDraftPriority: (
    draftId: DraftId, priority: { pinned: boolean; snoozed: boolean },
  ) => Promise<void>;
  /** Resolves to the title the app accepted. */
  setPresentationDraftTitle: (draftId: DraftId, title: string) => Promise<string>;
  savePresentationProjectLayout: (
    logicalProjectId: LogicalProjectId,
    rows: readonly WorkbenchLogicalThreadRow[],
    displayOrder: import("./workbench/thread/thread-display-order.ts").WorkbenchThreadDisplayOrder,
  ) => Promise<void>;
  savePresentationHomeLayout: (
    rows: readonly WorkbenchLogicalThreadRow[],
    displayOrder: import("./workbench/thread/home-thread-display-order.ts").WorkbenchHomeThreadDisplayOrder,
  ) => Promise<void>;
  updatePresentationHomeLayout: (
    intent: import("./workbench/workspace/workspace-commands.ts").WorkspaceHomeLayoutIntent,
  ) => Promise<void>;
  updatePresentationHomeFolders: (
    intent: import("./workbench/workspace/workspace-commands.ts").WorkspaceHomeFolderIntent,
  ) => Promise<void>;
  savePresentationHomeAndProjectLayouts: (
    logicalProjectId: LogicalProjectId,
    rows: readonly WorkbenchLogicalThreadRow[],
    projectOrder: import("./workbench/thread/thread-display-order.ts").WorkbenchThreadDisplayOrder,
    homeOrder: import("./workbench/thread/home-thread-display-order.ts").WorkbenchHomeThreadDisplayOrder,
  ) => Promise<void>;
  updatePresentationProjectLayout: (
    logicalProjectId: LogicalProjectId,
    intent: { kind: "move"; section: import("./workbench/thread/thread-display-order.ts").WorkbenchThreadDisplaySection;
      sourceKey: ThreadDisplayKey; beforeKey: string | null },
  ) => Promise<void>;
}

export interface WorkbenchBindings {
  initialRoute?: WorkbenchRoute;
  onExplorerStateChange?: (snapshot: ExplorerSnapshot) => void;
}

export interface FilePayload {
  projectId: string;
  path: string;
  content: string;
  headContent: string | null;
  updatedAt: string;
  mtimeMs: number;
}

export interface DeleteFileRequest {
  confirmUntracked?: boolean;
  path: string;
  projectId: string;
}

export interface DeleteFileConfirmationRequired {
  confirmationRequired: true;
  path: string;
  projectId: string;
  tracked: false;
}

export interface DeleteFilePayload {
  confirmationRequired?: false;
  path: string;
  tracked: boolean;
}

export type DeleteFileResponse = DeleteFileConfirmationRequired | DeleteFilePayload;

export interface SaveFilePayload {
  projectId: string;
  path: string;
  updatedAt: string;
  mtimeMs: number;
  changes: Record<string, ChangeSummary>;
}

export interface SaveConflictPayload {
  error: string;
  path: string;
  expectedUpdatedAt: string;
  expectedMtimeMs: number;
  actualUpdatedAt: string;
  actualMtimeMs: number;
}

export interface WorkbenchFileOpenTarget {
  absolutePath?: string | null;
  columnNumber?: number | null;
  lineNumber?: number | null;
  path: string;
  projectId?: string | null;
}

export interface OpenFileInEditorRequest extends WorkbenchFileOpenTarget {}

export interface OpenFileInEditorResponse {
  ok: true;
  path: string;
  projectId: string | null;
  target: string;
}

export interface RevealProjectEntryRequest {
  path: string;
  projectId: string;
}

export interface RevealProjectEntryResponse {
  ok: true;
  path: string;
  projectId: string;
}

export interface ResolveExternalFileLinkRootsRequest {
  paths: string[];
}

export interface ExternalFileLinkRoot {
  id: string;
  openPathMode: "absolute";
  rootPath: string;
}

export interface ResolveExternalFileLinkRootsResponse {
  roots: ExternalFileLinkRoot[];
}
