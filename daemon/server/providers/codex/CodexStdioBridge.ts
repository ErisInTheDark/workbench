/*
 * Exports:
 * - CodexStdioBridgeOptions: app-server, browser, questionnaire, approval, instruction, transcript, and reload boundaries.
 * - CodexStdioBridgeReloadState: bridge state preserved across code-only reload.
 * - default CodexStdioBridge: own request translation, per-thread transcript capture lanes, transcript recovery, thread relocation, questionnaires, approval transport, and reload state around a stable app-server.
 */
import type { CodexThreadContextReadResponse, CodexThreadPageResponse } from "workbench-shared/codex/thread-context";
import { toThreadTurn, type CodexThreadSource, type CodexTurnSource } from "workbench-shared/codex/thread-adapter";
import { frameCodexAttachmentInput } from "workbench-shared/codex/attachment-input";
import { randomUUID } from "node:crypto";
import type { CodexApprovalPort } from "./CodexApprovalAdapter";
import type { WorkbenchApprovalDecision, WorkbenchApprovalSubject } from "workbench-shared/workbench/provider/provider-approval";
import { buildWorkbenchQuestionnaireRequest } from "workbench-shared/workbench/thread/thread-questionnaire-request";
import {
  NativeThreadIdSchema, NativeTurnIdSchema, ProjectIdSchema, ThreadReferenceSchema,
  WorkbenchItemIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema,
  type NativeThreadId, type NativeTurnId,
} from "workbench-shared/workbench/identity";
import { WorkbenchThreadLaunchReadSchema } from "workbench-shared/workbench/thread/thread-launch";
import type { WorkbenchContextTrigger } from "workbench-shared/workbench/provider/provider-context";

import type { ApplyPatchApprovalParams } from "workbench-shared/codex/generated/app-server/ApplyPatchApprovalParams";
import type { ExecCommandApprovalParams } from "workbench-shared/codex/generated/app-server/ExecCommandApprovalParams";
import type { ReviewDecision } from "workbench-shared/codex/generated/app-server/ReviewDecision";
import type { ServerRequest } from "workbench-shared/codex/generated/app-server/ServerRequest";
import type { ServerNotification } from "workbench-shared/codex/generated/app-server/ServerNotification";
import type { CommandExecutionApprovalDecision } from "workbench-shared/codex/generated/app-server/v2/CommandExecutionApprovalDecision";
import type { CommandExecutionRequestApprovalParams } from "workbench-shared/codex/generated/app-server/v2/CommandExecutionRequestApprovalParams";
import type { FileChangeApprovalDecision } from "workbench-shared/codex/generated/app-server/v2/FileChangeApprovalDecision";
import type { FileChangeRequestApprovalParams } from "workbench-shared/codex/generated/app-server/v2/FileChangeRequestApprovalParams";
import type { GrantedPermissionProfile } from "workbench-shared/codex/generated/app-server/v2/GrantedPermissionProfile";
import type { PermissionsRequestApprovalParams } from "workbench-shared/codex/generated/app-server/v2/PermissionsRequestApprovalParams";
import type { RequestPermissionProfile } from "workbench-shared/codex/generated/app-server/v2/RequestPermissionProfile";
import type { Thread } from "workbench-shared/codex/generated/app-server/v2/Thread";
import type { WorkbenchProviderObservation } from "workbench-shared/workbench/provider/provider-observation";
import CodexProviderObservations, {
  admitCodexTranscriptObservations as admitNativeTranscriptObservations,
  mapCodexTranscriptObservation as mapNativeTranscriptObservation,
} from "./CodexProviderObservations";

import type { Turn } from "workbench-shared/codex/generated/app-server/v2/Turn";
import { isSupportedWorkbenchTranscriptItem } from "workbench-shared/workbench/thread/thread-item-normalization";
import type { ThreadContextUsageSnapshot } from "workbench-shared/workbench/thread/thread-context-usage";
import { readCodexContextUsage } from "./codex-thread-context-usage";
import type { ThreadReadResponse } from "workbench-shared/codex/generated/app-server/v2/ThreadReadResponse";
import type { ThreadResumeResponse } from "workbench-shared/codex/generated/app-server/v2/ThreadResumeResponse";
import { getCurrentInProgressTurn, isThreadStatusActive } from "workbench-shared/workbench/thread/thread-runtime-state";
import type { ToolRequestUserInputParams } from "workbench-shared/codex/generated/app-server/v2/ToolRequestUserInputParams";
import type { ToolRequestUserInputResponse } from "workbench-shared/codex/generated/app-server/v2/ToolRequestUserInputResponse";
import type { TurnSteerResponse } from "workbench-shared/codex/generated/app-server/v2/TurnSteerResponse";
import type { UserInput } from "workbench-shared/codex/generated/app-server/v2/UserInput";
import type { WorkbenchThreadHydrationRequest } from "../../lib/codex/thread-hydration";
import type { WorkbenchQuestionnaireHistoryEntry, WorkbenchSteerHistoryEntry, WorkbenchThreadTurnHistoryEntry, WorkbenchUserInputRequest, WorkbenchUserInputResponse } from "workbench-shared/types";
import type { AgentEndpointProjectResolution, AgentEndpointProjectResolver } from "../../lib/workbench/project/agent-endpoint-project";
import {
  readWorkbenchFileChangeFailureMarker,
  type WorkbenchFileChangeFailureMarker,
  type WorkbenchFileChangeItem,
} from "workbench-shared/workbench/thread/workbench-file-change";
import {
  WORKBENCH_TOOL_CONTEXT_METHOD,
  readWorkbenchToolOutput,
  type WorkbenchToolOutput,
} from "workbench-shared/workbench/thread/thread-tool-output";
import CodexFileChangeController, { type CodexFileChangeState } from "./CodexFileChangeController";
import { readWorkbenchThreadPageNextCursor, WORKBENCH_THREAD_PAGE_READ_METHOD, WorkbenchThreadPageReadParamsSchema } from "workbench-shared/workbench/thread/workbench-thread-page";
import { WorkbenchQuestionnaireHistoryEntrySchema } from "workbench-shared/workbench/thread/thread-state";
import type { JsonRpcNotification, JsonRpcRequest, JsonRpcResponse } from "../../bridge-types";
import type { NativeTranscriptObservation, WorkbenchTranscriptObservation, WorkbenchTranscriptRecordingContext } from "../../database/transcript/workbench-transcript-types.ts";
import {
  createCodexTranscriptProviderDynamicToolObservation,
  createCodexTranscriptProviderItemObservation,
  createCodexTranscriptProviderItemLifecycleObservation,
  createCodexTranscriptProviderThreadScopeObservation,
  createCodexTranscriptProviderThreadObservation,
  createCodexTranscriptProviderThreadObservations,
  createCodexTranscriptProviderTurnScopeObservation,
  createCodexTranscriptProviderTurnObservation,
  createCodexTurnTokenUsageObservationFromNotification,
  createCodexTurnUsageContextObservation,
  createCodexModelRerouteObservation,
  readCodexUsageContext,
  type CodexTranscriptProviderContext,
} from "./codex-transcript-provider-observations.ts";
import {
  createSteerHistoryEntryFromRequest,
  readSteerHistoryRequest,
  getJsonRpcErrorMessage,
  updateMatchingPendingSteerEntriesForUserMessage,
  updateNativeSteerEntriesForInterruptedTurn,
  updateNativeSteerEntriesForUserMessage,
  updatePendingSteerEntriesForInterruptedTurn,
  updateSteerEntryStatus,
} from "./codex-transcript-steer-history.ts";
import { CODEX_TRANSCRIPT_DIAGNOSTIC_INTERVAL_MS, createCodexTranscriptDiagnostic } from "./codex-transcript-diagnostics";
import { shouldRecordDurableTranscriptNotification } from "./codex-transcript-event-routing";
import externalizeCodexTranscriptInlineImages from "../../transcript/codex-transcript-image-assets";
import {
  extractItem,
} from "./codex-transcript-normalizers";
import type CodexAppServer from "./CodexAppServer";
import type { WorkbenchCodexInstructionPort } from "./WorkbenchCodexInstructionAdapter";
import type { CodexQuestionnairePort } from "./CodexQuestionnaireAdapter";
import CodexThreadPageReadController from "./CodexThreadPageReadController";
import ProviderCompactionCompletionController from "../../turn/ProviderCompactionCompletionController";
import CodexThreadWindowLoader, { type CodexThreadWindowStore } from "./CodexThreadWindowLoader";
import {
  WorkbenchThreadCreationNotDispatchedError, type WorkbenchProviderTranscriptReconcile,
} from "workbench-shared/workbench/provider/provider-thread";
import type CodexStoredTranscriptAdapter from "./CodexStoredTranscriptAdapter";
import { createInitializeCapabilities, createInitializeRequest } from "workbench-shared/codex/protocol";
import type { WorkbenchThreadPageReadParams } from "workbench-shared/workbench/thread/workbench-thread-page";
import { logProcess } from "workbench-shared/process/process-log";
import { WORKBENCH_PROMPT_CONTEXT_FIELD } from "../workbench-prompt-context";
import { admitProviderNotifications, admitProviderThreads, mapProviderNotification, mapProviderThread } from "./CodexProviderIdentity";
import type { TranscriptTextField, TranscriptLiveUpdate } from "workbench-shared/workbench/transcript/thread-transcript-stream";
import {
  type NativeTranscriptIdentityOwners,
} from "../../transcript/thread-identity-transcript-mapping";

/** A Codex bridge step failed with an already-sanitized reason. */
function codexFailure(subject: string, reason: string) {
  logProcess({ source: "CODEX", subject, status: "failed", error: reason });
}

class CodexTranscriptSqliteRecordingFailure extends Error {
  constructor(cause: unknown) {
    super("SQLite transcript recording failed.", { cause });
    this.name = "CodexTranscriptSqliteRecordingFailure";
  }
}

type CreationLocation = {
  id: import("workbench-shared/workbench/identity").ProjectId;
  rootPath: string;
  launchId?: string;
};

type PendingResponse = {
  method: string | null;
  reject: (reason?: unknown) => void;
  requestSource: WorkbenchRequestSource;
  resolve: (value: JsonRpcResponse) => void;
  threadHydration: WorkbenchThreadHydrationRequest | null;
  upstreamRequest: JsonRpcRequest;
  creationLocation?: CreationLocation;
  earlyStarted?: JsonRpcNotification[];
  settling?: boolean;
  toolContext?: {
    sent?: boolean;
    threadId: string;
    turnId: string;
    item: WorkbenchToolOutput;
    approvalId?: number | string | null;
    approvalRequestKey?: string;
    patch?: { itemId: string; approvalId?: number | string | null };
  };
};

export type CodexStdioBridgeOptions = {
  approvals?: CodexApprovalPort;
  prepareInputContext?: (
    threadId: NativeThreadId,
    trigger: WorkbenchContextTrigger,
    inject: (text: string) => Promise<void>,
    signal: AbortSignal,
  ) => Promise<void>;
  appServer: CodexAppServer;
  /** Resolves once the app-server's predecessor process retired; initialization waits instead of racing it. */
  waitForAppServer?: () => Promise<void>;
  handleWorkbenchRequest: (request: JsonRpcRequest) => Promise<JsonRpcResponse>;
  initialState?: CodexStdioBridgeReloadState;
  instructions?: WorkbenchCodexInstructionPort;
  identities?: NativeTranscriptIdentityOwners;
  onNotification: (notification: JsonRpcNotification, observation: WorkbenchProviderObservation) => void;
  providerObservations?: CodexProviderObservations;
  onTranscriptLiveUpdate?: (update: TranscriptLiveUpdate) => void;
  onInitialized?: () => void;
  createThread?: (request: JsonRpcRequest, create: (request: JsonRpcRequest) => Promise<JsonRpcResponse>, signal: AbortSignal) => Promise<JsonRpcResponse>;
  prepareThreadConfiguration?: <T extends { resumeRequest: JsonRpcRequest; startRequest?: JsonRpcRequest }>(
    thread: Thread,
    requests: T,
    signal: AbortSignal,
  ) => Promise<T>;
  withThreadAdmission?: (
    thread: Thread,
    requests: { resumeRequest: JsonRpcRequest; startRequest: JsonRpcRequest },
    admit: (requests: { resumeRequest: JsonRpcRequest; startRequest: JsonRpcRequest }) => Promise<{ accepted: boolean; result: JsonRpcResponse }>,
    signal: AbortSignal,
    fresh: boolean,
  ) => Promise<JsonRpcResponse>;
  prepareTurnStart?: (
    message: JsonRpcRequest,
    requestProvider: (request: JsonRpcRequest) => Promise<JsonRpcResponse>,
    signal: AbortSignal,
  ) => Promise<void>;
  questionnaires?: CodexQuestionnairePort;
  recordSqliteTranscript?: (
    observations: readonly WorkbenchTranscriptObservation[],
    context: WorkbenchTranscriptRecordingContext,
  ) => Promise<void>;
  readSqliteTranscriptMaterializedTurnIds?: (
    threadId: string,
    turnIds: readonly string[],
  ) => Promise<readonly string[]>;
  readSqliteContextUsage?: (threadId: string) => Promise<ThreadContextUsageSnapshot | null>;
  restartingAppServer?: boolean;
  /** Null when the cwd belongs to no catalogued project; callers then work without project roots. */
  resolveProjectFromCwd: (...args: Parameters<AgentEndpointProjectResolver>) => Promise<AgentEndpointProjectResolution | null>;
  transcriptAssets?: Pick<import("../../database/WorkbenchDatabaseController").default, "writeTranscriptAsset" | "readTranscriptAsset">;
  sqliteReader?: CodexStoredTranscriptAdapter;
  readSqliteProviderCursor?: (threadId: string, turnId: string) => Promise<string | null | undefined>;
  readSqliteCompactionExecution?: (input: {
    nativeLocation: string; nativeThreadId: string; nativeTurnId: string;
  }) => Promise<{
    itemId: import("workbench-shared/workbench/identity").WorkbenchItemId;
    threadId: import("workbench-shared/workbench/identity").WorkbenchThreadId;
    turnId: import("workbench-shared/workbench/identity").WorkbenchTurnId;
  } | null>;
};

const UNCONFIGURED_CODEX_INSTRUCTIONS: WorkbenchCodexInstructionPort = {
  augment: async (message) => {
    if (message[WORKBENCH_PROMPT_CONTEXT_FIELD] !== undefined) {
      throw new Error("Codex instruction adaptation is not configured.");
    }
    return message;
  },
  createThreadResume: () => { throw new Error("Codex instruction adaptation is not configured."); },
};

const UNCONFIGURED_WORKBENCH_QUESTIONNAIRES: CodexQuestionnairePort = {
  list: () => ({ data: [] }),
  respond: async () => null,
};

const TRANSCRIPT_TEXT_NOTIFICATIONS: Readonly<Record<string, { field: TranscriptTextField; index?: string }>> = {
  "item/agentMessage/delta": { field: "agentMessageText" },
  "item/commandExecution/outputDelta": { field: "commandExecutionOutput" },
  "item/reasoning/textDelta": { field: "reasoningContent", index: "contentIndex" },
  "item/reasoning/summaryTextDelta": { field: "reasoningSummary", index: "summaryIndex" },
};

function isUnsupportedNativePlanNotification(message: JsonRpcNotification) {
  if (message.method === "item/plan/delta" || message.method === "turn/plan/updated") return true;
  return (message.method === "item/started" || message.method === "item/completed")
    && extractItem(message)?.type === "plan";
}

type RequestIdAllocator = {
  next: number;
};

export type CodexStdioBridgeReloadState = {
  fileChanges?: CodexFileChangeState;
  fileChangeFailureMarkers?: Map<string, WorkbenchFileChangeFailureMarker>;
  fileChangeTurnCursors?: Map<string, string>;
  unmaterializedThreadIds?: Set<string>;
  pendingResponses: Map<number, PendingResponse>;
  retiringResponses?: Map<number, PendingResponse>;
  pendingUserInputRequests: Map<string, RetainedCodexUserInputRequest>;
  pendingApprovals?: Map<string, PendingCodexApproval>;
  requestIdAllocator: RequestIdAllocator;
  transcriptActiveTurns?: Map<string, string>;
  transcriptSteers?: Map<string, WorkbenchSteerHistoryEntry>;
  transcriptThreadContexts?: Map<string, CodexTranscriptThreadContext>;
  upstreamInitialized: boolean;
};

type CodexTranscriptThreadContext = CodexTranscriptProviderContext & {
  usageContext?: ReturnType<typeof readCodexUsageContext>;
};

type CodexSqliteTranscriptObservation = NativeTranscriptObservation;

function nativeTranscriptEntry<Entry extends { threadId: string; turnId: string }>(entry: Entry): Omit<Entry, "threadId" | "turnId"> & { threadId: NativeThreadId; turnId: NativeTurnId } {
  return { ...entry, threadId: NativeThreadIdSchema.parse(entry.threadId), turnId: NativeTurnIdSchema.parse(entry.turnId) };
}

function threadPageReadKey(message: JsonRpcRequest) {
  const params = WorkbenchThreadPageReadParamsSchema.parse(message.params);
  const fields = [params.threadId, params.cursor ?? "", params.cwd ?? "", params.readScope ?? ""];
  return fields.map((field) => `${field.length}:${field}`).join("|");
}

function transcriptSteerKey(threadId: string, entryKey: string) {
  return `${threadId}\0${entryKey}`;
}

type CodexStdioBridgeReloadOptions = {
  idleTimeoutMs?: number;
  restartingAppServer?: boolean;
};

type PendingCodexUpstreamRequestBase = {
  itemId: string | null;
  requestKey: string;
  threadId: string;
  turnId: string | null;
  upstreamRequestId: number | string;
};

type PendingCodexQuestionnaire = PendingCodexUpstreamRequestBase & {
  kind: "questionnaire";
  request: WorkbenchUserInputRequest;
};

/** Transport state only: the Workbench approval owner holds presentation and pending UI. */
type PendingCodexApproval = PendingCodexUpstreamRequestBase & (
  | { kind: "commandExecutionApproval"; params: CommandExecutionRequestApprovalParams }
  | { kind: "fileChangeApproval"; params: FileChangeRequestApprovalParams }
  | { kind: "permissionsApproval"; params: PermissionsRequestApprovalParams }
  | { kind: "applyPatchApproval"; params: ApplyPatchApprovalParams }
  | { kind: "execCommandApproval"; params: ExecCommandApprovalParams }
) & {
  /** An automatic refusal is waiting on its model-visible feedback before declining upstream. */
  feedback?: true;
};

/** Older bridges kept approvals here with presentation fields; reload state may still carry them. */
type RetainedCodexUserInputRequest = PendingCodexQuestionnaire | (PendingCodexApproval & { approvalState?: "checking" | "feedback" });

type ApprovalDecisionChoice = "allow-once" | "allow-session" | "decline";

const UNCONFIGURED_WORKBENCH_APPROVALS: CodexApprovalPort = {
  open: async () => { throw new Error("Workbench approvals are not configured."); },
  close: () => undefined,
};

const WORKBENCH_REQUEST_SOURCE_FIELD = "workbenchRequestSource";
const WORKBENCH_THREAD_HYDRATION_FIELD = "workbenchThreadHydration";
const WORKBENCH_THREAD_CONTEXT_ENTRIES_FIELD = "workbenchThreadContextEntries";
const WORKBENCH_COMPACTION_SCOPE_FIELD = "workbenchCompactionScope";
type WorkbenchRequestSource = "autoRefresh" | "internal" | "sqliteRecovery" | "user";

function isJsonRpcResponse(message: unknown): message is JsonRpcResponse {
  return !!message
    && typeof message === "object"
    && "id" in message
    && ("result" in message || "error" in message);
}

function isJsonRpcNotification(message: unknown): message is JsonRpcNotification {
  return !!message
    && typeof message === "object"
    && "method" in message
    && "params" in message
    && !("id" in message);
}

function isJsonRpcServerRequest(message: unknown): message is ServerRequest {
  return !!message
    && typeof message === "object"
    && "id" in message
    && "method" in message
    && "params" in message
    && !("result" in message)
    && !("error" in message);
}

function asRecord(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asString(value: unknown) {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function truncateText(value: string, maxLength = 400) {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }

  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function sanitizeTranscriptErrorMessage(error: unknown) {
  const message = (error instanceof Error ? error.message : String(error))
    .replace(/\b[A-Za-z]:[\\/][^\s"'<>]*/gu, "[path]")
    .replace(/(^|\s)\/(?:Users|home|private|tmp|var|etc|opt|srv|mnt)\/[^\s"'<>]*/giu, "$1[path]")
    .replace(/\b(Bearer\s+)[^\s,;]+/giu, "$1[redacted]")
    .replace(/\b(api[_-]?key|authorization|secret|token)(\s*[:=]\s*)[^\s,;]+/giu, "$1$2[redacted]");
  return truncateText(message, 1000) || "turn/steer transport failed.";
}

function readNotificationStringParam(notification: JsonRpcNotification, key: string) {
  return asString(asRecord(notification.params)?.[key]);
}

function readNotificationNumberParam(notification: JsonRpcNotification, key: string) {
  return asNumber(asRecord(notification.params)?.[key]);
}

function readThreadHydration(message: JsonRpcRequest): WorkbenchThreadHydrationRequest | null {
  const value = asRecord(message[WORKBENCH_THREAD_HYDRATION_FIELD]);
  if (!value) {
    return null;
  }

  switch (value.mode) {
    case "latest":
      return { mode: "latest" };
    case "legacyFull":
      return { mode: "legacyFull" };
    case "previous":
      return typeof value.beforeTurnId === "string"
        ? { beforeTurnId: value.beforeTurnId, mode: "previous" }
        : null;
    default:
      return null;
  }
}

function requestsHydratedTurnContextEntries(message: JsonRpcRequest) {
  return asRecord(message[WORKBENCH_THREAD_CONTEXT_ENTRIES_FIELD])?.mode === "hydratedTurns";
}

function createUpstreamRequest(message: JsonRpcRequest, upstreamRequestId: number) {
  const upstreamMessage: JsonRpcRequest = {
    ...message,
    id: upstreamRequestId,
  };
  delete upstreamMessage[WORKBENCH_PROMPT_CONTEXT_FIELD];
  delete upstreamMessage[WORKBENCH_REQUEST_SOURCE_FIELD];
  delete upstreamMessage[WORKBENCH_THREAD_HYDRATION_FIELD];
  delete upstreamMessage[WORKBENCH_COMPACTION_SCOPE_FIELD];
  delete upstreamMessage.workbenchCreationLocation;
  return upstreamMessage;
}

function shouldCapturePollingTranscript(method: string | null, requestSource: WorkbenchRequestSource) {
  if (requestSource === "sqliteRecovery") return false;
  if (requestSource !== "autoRefresh" && requestSource !== "internal") {
    return true;
  }

  switch (method) {
    case "account/rateLimits/read":
    case "questionnaire/list":
    case "thread/list":
    case "thread/read":
    case "thread/turns/list":
      return false;
    default:
      return true;
  }
}

function normalizeQuestionnaireRequest(
  params: ToolRequestUserInputParams,
  requestKey: string,
): WorkbenchUserInputRequest {
  return buildWorkbenchQuestionnaireRequest({
    id: `codex:${params.threadId}:${requestKey}`,
    questions: params.questions.map((question) => ({
      allowOther: question.isOther,
      header: question.header,
      id: question.id,
      isSecret: question.isSecret,
      options: question.options ?? [],
      question: question.question,
    })),
  });
}

function normalizeFileSystemPath(
  value: string | NonNullable<NonNullable<RequestPermissionProfile["fileSystem"]>["entries"]>[number]["path"],
) {
  if (typeof value === "string") {
    return value;
  }

  switch (value.type) {
    case "path":
      return value.path;
    case "glob_pattern":
      return value.pattern;
    case "special":
      return `special:${value.value}`;
  }
}

function normalizeFileSystemPermissionPaths(permissions: RequestPermissionProfile["fileSystem"]) {
  if (!permissions) {
    return [];
  }

  const entryPaths = permissions.entries?.map((entry) => normalizeFileSystemPath(entry.path)).filter(Boolean) ?? [];
  return [
    ...entryPaths,
    ...(permissions.read ?? []),
    ...(permissions.write ?? []),
  ];
}

function describeRequestedPermissions(permissions: RequestPermissionProfile) {
  const sections: string[] = [];
  if (permissions.network?.enabled) {
    sections.push("Network access\nEnabled");
  }

  const fileSystemPaths = normalizeFileSystemPermissionPaths(permissions.fileSystem).map(path => path.trim()).filter(Boolean).join("\n");
  if (fileSystemPaths) {
    sections.push(`File system access\n${fileSystemPaths}`);
  }

  return sections.length ? sections.join("\n\n") : null;
}

/**
 * Adapt one native approval request into the Workbench subject; presentation belongs to the approval owner. File-change
 * requests carry no paths, so the observed patch item supplies them when it has been seen.
 */
function toApprovalSubject(
  pending: PendingCodexApproval, fileChanges: Pick<CodexFileChangeController, "changedPaths">,
): WorkbenchApprovalSubject {
  switch (pending.kind) {
    case "commandExecutionApproval": {
      const { params } = pending;
      return {
        kind: "command",
        command: params.command ?? "",
        cwd: params.cwd ?? "",
        commandActions: params.commandActions ?? [],
        justification: params.reason ?? null,
        networkTarget: params.networkApprovalContext
          ? `${params.networkApprovalContext.protocol}://${params.networkApprovalContext.host}` : null,
        // Saved rules decide only plain command runs Codex would accept as-is.
        rememberable: params.kind !== "writeStdin" && !params.additionalPermissions && !params.networkApprovalContext
          && !(params.availableDecisions && !params.availableDecisions.includes("accept")),
      };
    }
    case "execCommandApproval":
      return {
        kind: "command", command: pending.params.command.join(" "), cwd: pending.params.cwd, commandActions: [],
        justification: pending.params.reason ?? null, networkTarget: null, rememberable: false,
      };
    case "fileChangeApproval": {
      const { params } = pending;
      const paths = fileChanges.changedPaths(params.threadId, params.turnId, params.itemId);
      return paths.length
        ? { kind: "patch", reason: params.reason ?? null, grantRoot: params.grantRoot ?? null, paths }
        : { kind: "fileChange", reason: params.reason ?? null, grantRoot: params.grantRoot ?? null };
    }
    case "permissionsApproval":
      return {
        kind: "permissions", cwd: pending.params.cwd, reason: pending.params.reason ?? null,
        permissions: describeRequestedPermissions(pending.params.permissions),
      };
    case "applyPatchApproval":
      return {
        kind: "patch", reason: pending.params.reason ?? null, grantRoot: pending.params.grantRoot ?? null,
        paths: Object.keys(pending.params.fileChanges ?? {}),
      };
  }
}

function toToolRequestUserInputResponse(response: WorkbenchUserInputResponse): ToolRequestUserInputResponse {
  return {
    answers: Object.fromEntries(Object.entries(response.answers).map(([questionId, answer]) => [
      questionId,
      {
        answers: answer?.answers.filter((entry): entry is string => typeof entry === "string") ?? [],
      },
    ])),
  };
}

function toApprovalDecisionChoice(decision: WorkbenchApprovalDecision): ApprovalDecisionChoice {
  switch (decision.kind) {
    case "allowOnce": return "allow-once";
    case "allowSession": return "allow-session";
    case "decline": return "decline";
  }
}

function toGrantedPermissionProfile(permissions: RequestPermissionProfile): GrantedPermissionProfile {
  const grantedPermissions: GrantedPermissionProfile = {};
  if (permissions.fileSystem) {
    grantedPermissions.fileSystem = permissions.fileSystem;
  }
  if (permissions.network) {
    grantedPermissions.network = permissions.network;
  }
  return grantedPermissions;
}

function toLegacyApprovalDecision(choice: ApprovalDecisionChoice): ReviewDecision {
  switch (choice) {
    case "allow-once":
      return "approved";
    case "allow-session":
      return "approved_for_session";
    case "decline":
      return { denied: { rejection: "User declined the request." } };
  }
}

function toCommandExecutionApprovalDecision(choice: ApprovalDecisionChoice): CommandExecutionApprovalDecision {
  switch (choice) {
    case "allow-once":
      return "accept";
    case "allow-session":
      return "acceptForSession";
    case "decline":
      return "decline";
  }
}

function toFileChangeApprovalDecision(choice: ApprovalDecisionChoice): FileChangeApprovalDecision {
  switch (choice) {
    case "allow-once":
      return "accept";
    case "allow-session":
      return "acceptForSession";
    case "decline":
      return "decline";
  }
}

export default class CodexStdioBridge {
  private readonly compactionCompletion = new ProviderCompactionCompletionController();
  private readonly appServer: CodexAppServer;
  private readonly waitForAppServer: CodexStdioBridgeOptions["waitForAppServer"];
  private readonly fileChanges: CodexFileChangeController;
  private readonly publishNativeNotification: (notification: JsonRpcNotification) => void;
  private readonly prepareTurnStart: NonNullable<CodexStdioBridgeOptions["prepareTurnStart"]>;
  private readonly prepareInputContext: CodexStdioBridgeOptions["prepareInputContext"];
  private readonly prepareThreadConfiguration: CodexStdioBridgeOptions["prepareThreadConfiguration"];
  private readonly withThreadAdmission: CodexStdioBridgeOptions["withThreadAdmission"];
  private readonly createThread: CodexStdioBridgeOptions["createThread"];
  private readonly questionnaires: NonNullable<CodexStdioBridgeOptions["questionnaires"]>;
  private readonly sqliteTranscriptEnabled: boolean;
  private readonly transcriptAssets: CodexStdioBridgeOptions["transcriptAssets"];
  private readonly sqliteReader?: CodexStoredTranscriptAdapter;
  private readonly readSqliteProviderCursor?: CodexStdioBridgeOptions["readSqliteProviderCursor"];
  private readonly readSqliteCompactionExecution?: CodexStdioBridgeOptions["readSqliteCompactionExecution"];
  private readonly threadPageReads = new CodexThreadPageReadController();
  private readonly readSqliteContextUsage: CodexStdioBridgeOptions["readSqliteContextUsage"];
  private generation = new AbortController();
  private readonly transcriptPersistence = new Set<Promise<unknown>>();
  private threadPageReadsPreparedForReload = false;
  private acceptingWork = true;
  private commandQueue: Promise<unknown> | null = null;
  private readonly pendingUserInputRequests: Map<string, PendingCodexQuestionnaire>;
  private readonly pendingApprovals: Map<string, PendingCodexApproval>;
  private readonly pendingResponses: Map<number, PendingResponse>;
  private readonly retiringResponses: Map<number, PendingResponse>;
  private readonly requestIdAllocator: RequestIdAllocator;
  /**
   * Transcript capture chains keyed by native thread id ("" for thread-less facts). Persistence and live deltas stay
   * ordered within a thread without one thread's backlog delaying another's.
   */
  private readonly transcriptLanes = new Map<string, Promise<void>>();
  /** Failed-patch analyses: tracked for idle and reload drains, but never on the command queue. */
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly onTranscriptLiveUpdate?: (update: TranscriptLiveUpdate) => void;
  private readonly transcriptTasks = new Set<Promise<void>>();
  private readonly transcriptPendingTasks = new Map<number, { label: string; startedAt: number }>();
  private transcriptInstrumentationTimer: NodeJS.Timeout | null = null;
  private nextTranscriptTaskId = 1;
  private transcriptLastLogAt: number | null = null;
  private transcriptSqliteFailureReported = false;
  private readonly transcriptActiveTurns: Map<string, string>;
  private readonly transcriptThreadContexts: Map<string, CodexTranscriptThreadContext>;
  private readonly transcriptSteers: Map<string, WorkbenchSteerHistoryEntry>;
  private readonly unmaterializedThreadIds: Set<string>;
  private readonly recordTranscript: (
    observations: readonly NativeTranscriptObservation[],
    context: WorkbenchTranscriptRecordingContext,
  ) => Promise<void>;
  private readonly recordWorkbenchTranscript: (
    observations: readonly WorkbenchTranscriptObservation[],
    context: WorkbenchTranscriptRecordingContext,
  ) => Promise<void>;
  private readonly readSqliteTranscriptMaterializedTurnIds: NonNullable<
    CodexStdioBridgeOptions["readSqliteTranscriptMaterializedTurnIds"]
  >;
  private upstreamInitialized: boolean;
  private upstreamInitializePromise: Promise<void> | null = null;
  private readonly resolveProjectFromCwd: CodexStdioBridgeOptions["resolveProjectFromCwd"];
  private readonly handleWorkbenchRequest: CodexStdioBridgeOptions["handleWorkbenchRequest"];
  private readonly instructions: WorkbenchCodexInstructionPort;
  private readonly approvals: CodexApprovalPort;
  private readonly identities: CodexStdioBridgeOptions["identities"];
  private readonly onInitialized: () => void;

  constructor({ approvals = UNCONFIGURED_WORKBENCH_APPROVALS, appServer, waitForAppServer, handleWorkbenchRequest, initialState, instructions = UNCONFIGURED_CODEX_INSTRUCTIONS, identities, providerObservations: suppliedObservations, onInitialized = () => undefined, onNotification, onTranscriptLiveUpdate, createThread, prepareThreadConfiguration, withThreadAdmission, prepareTurnStart = async () => undefined, prepareInputContext, questionnaires = UNCONFIGURED_WORKBENCH_QUESTIONNAIRES, readSqliteTranscriptMaterializedTurnIds = async () => [], readSqliteContextUsage, recordSqliteTranscript, restartingAppServer = false, resolveProjectFromCwd, transcriptAssets, sqliteReader, readSqliteProviderCursor, readSqliteCompactionExecution }: CodexStdioBridgeOptions) {
    this.sqliteReader = sqliteReader;
    this.readSqliteProviderCursor = readSqliteProviderCursor;
    this.readSqliteCompactionExecution = readSqliteCompactionExecution;
    this.onTranscriptLiveUpdate = onTranscriptLiveUpdate;
    this.appServer = appServer;
    this.waitForAppServer = waitForAppServer;
    const providerObservations = suppliedObservations ?? (identities ? new CodexProviderObservations(identities) : null);
    this.publishNativeNotification = notification => {
      const publication = providerObservations?.native(notification);
      onNotification(publication?.notification ?? notification, publication?.observation ?? {
        lifecycle: null, turnStarted: null, displayLabel: null,
      });
    };
    this.onInitialized = onInitialized;
    this.prepareTurnStart = prepareTurnStart;
    this.prepareInputContext = prepareInputContext;
    this.prepareThreadConfiguration = prepareThreadConfiguration;
    this.withThreadAdmission = withThreadAdmission;
    this.createThread = createThread;
    this.questionnaires = questionnaires;
    this.sqliteTranscriptEnabled = Boolean(recordSqliteTranscript);
    this.readSqliteTranscriptMaterializedTurnIds = readSqliteTranscriptMaterializedTurnIds;
    this.readSqliteContextUsage = readSqliteContextUsage;
    this.resolveProjectFromCwd = resolveProjectFromCwd;
    this.approvals = approvals;
    this.handleWorkbenchRequest = handleWorkbenchRequest;
    this.instructions = instructions;
    this.identities = identities;
    this.transcriptAssets = transcriptAssets;
    this.fileChanges = new CodexFileChangeController(structuredClone(initialState?.fileChanges ?? {
      items: initialState?.fileChangeFailureMarkers ?? new Map(),
      turnCursors: initialState?.fileChangeTurnCursors ?? new Map(),
    }));
    this.pendingResponses = new Map([...initialState?.pendingResponses ?? []].map(([id, pending]) => [
      id,
      pending.toolContext
        ? { ...pending, toolContext: {
          ...structuredClone(pending.toolContext),
          approvalId: pending.toolContext.approvalId !== undefined ? pending.toolContext.approvalId : pending.toolContext.patch?.approvalId,
        } }
        : pending,
    ]));
    this.retiringResponses = new Map(initialState?.retiringResponses ?? (restartingAppServer ? initialState?.pendingResponses : undefined));
    this.pendingUserInputRequests = new Map();
    this.pendingApprovals = new Map(initialState?.pendingApprovals);
    for (const [key, retained] of initialState?.pendingUserInputRequests ?? []) {
      if (retained.kind === "questionnaire") {
        this.pendingUserInputRequests.set(key, retained);
        continue;
      }
      // Older bridges held approvals with their presentation; keep only the transport facts.
      const { approvalState, request: _request, savedChoices: _savedChoices, ...transport } = retained as RetainedCodexUserInputRequest
        & { kind: PendingCodexApproval["kind"]; request?: unknown; savedChoices?: unknown };
      this.pendingApprovals.set(key, { ...transport, ...(approvalState === "feedback" ? { feedback: true as const } : {}) } as PendingCodexApproval);
    }
    this.requestIdAllocator = initialState?.requestIdAllocator ?? { next: 1 };
    this.transcriptActiveTurns = new Map(initialState?.transcriptActiveTurns);
    this.transcriptThreadContexts = structuredClone(initialState?.transcriptThreadContexts ?? new Map());
    if (restartingAppServer) {
      for (const context of this.transcriptThreadContexts.values()) delete context.usageContext;
    }
    this.transcriptSteers = structuredClone(initialState?.transcriptSteers ?? new Map());
    this.unmaterializedThreadIds = new Set(initialState?.unmaterializedThreadIds);
    this.recordWorkbenchTranscript = async (observations, context) => {
      if (!observations.length || !recordSqliteTranscript) return;
      try {
        await recordSqliteTranscript(observations, context);
      } catch (cause) {
        throw new CodexTranscriptSqliteRecordingFailure(cause);
      }
    };
    this.recordTranscript = async (observations, context) => {
      if (!observations.length || !recordSqliteTranscript) return;
      try {
        if (!identities) throw new Error("SQLite transcript identity admission is unavailable.");
        await admitNativeTranscriptObservations(identities, observations);
        const mapped = observations.map((observation) => {
          const threadId = "entry" in observation ? observation.entry.threadId : observation.threadId;
          return mapNativeTranscriptObservation(
            identities, threadId === null ? null : identities.threads.knownNativeBinding("codex", threadId), observation,
          );
        });
        await recordSqliteTranscript(mapped, context);
      } catch (cause) {
        throw new CodexTranscriptSqliteRecordingFailure(cause);
      }
    };
    this.upstreamInitialized = initialState?.upstreamInitialized ?? false;
    if (restartingAppServer) {
      // A private candidate must not settle callbacks still owned by the retained bridge.
      this.pendingResponses.clear();
      this.pendingUserInputRequests.clear();
      // The restarted app-server forgets every outstanding approval request.
      for (const requestKey of this.pendingApprovals.keys()) this.approvals.close(requestKey);
      this.pendingApprovals.clear();
      this.transcriptActiveTurns.clear();
      this.unmaterializedThreadIds.clear();
      this.upstreamInitialized = false;
    }
    this.startTranscriptInstrumentation();
  }

  private startTranscriptInstrumentation() {
    if (this.transcriptInstrumentationTimer) return;
    this.transcriptInstrumentationTimer = setInterval(() => {
      this.logTranscriptInstrumentation();
    }, CODEX_TRANSCRIPT_DIAGNOSTIC_INTERVAL_MS);
    this.transcriptInstrumentationTimer.unref();
  }

  stop() {
    this.beginStopping();
    if (this.transcriptInstrumentationTimer) clearInterval(this.transcriptInstrumentationTimer);
    this.transcriptInstrumentationTimer = null;
    this.fileChanges.clear();
    this.transcriptSteers.clear();
  }

  beginStopping(reason = "Codex bridge stopped before the upstream response arrived.") {
    this.acceptingWork = false;
    this.threadPageReads.beginDrain();
    this.resetUpstreamState(reason);
  }

  async dispose() {
    await this.stopAfterFlushingTranscripts();
  }

  async stopAfterFlushingTranscripts() {
    this.threadPageReads.beginDrain();
    await this.threadPageReads.waitForIdle();
    await this.waitForIdle();
    this.stop();
    await this.waitForIdle();
  }

  async prepareForReload(_options: CodexStdioBridgeReloadOptions = {}) {
    if (this.threadPageReadsPreparedForReload) return;
    this.threadPageReads.beginDrain();
    try {
      await this.threadPageReads.waitForIdle();
      this.threadPageReadsPreparedForReload = true;
    } catch (error) {
      this.threadPageReads.resumeAfterFailedReload();
      throw error;
    }
  }

  resumeAfterReloadFailure() {
    const expired = this.generation.signal.aborted;
    if (expired) this.generation = new AbortController();
    this.acceptingWork = true;
    this.threadPageReadsPreparedForReload = false;
    this.threadPageReads.resumeAfterFailedReload();
    this.startTranscriptInstrumentation();
    if (expired) {
      this.resumePendingToolContexts();
      this.resumePendingApprovals();
    }
  }

  expireForReload() {
    this.acceptingWork = false;
    this.threadPageReads.expire();
    this.generation.abort(new Error("Codex bridge generation retired."));
    this.upstreamInitializePromise = null;
  }

  async detachForReload(options: CodexStdioBridgeReloadOptions = {}): Promise<CodexStdioBridgeReloadState> {
    await this.prepareForReload(options);
    await this.waitForIdle();
    this.acceptingWork = false;
    if (this.transcriptInstrumentationTimer) clearInterval(this.transcriptInstrumentationTimer);
    this.transcriptInstrumentationTimer = null;
    return {
      fileChanges: structuredClone(this.fileChanges.state),
      pendingResponses: options.restartingAppServer ? new Map() : new Map(this.pendingResponses),
      retiringResponses: options.restartingAppServer ? new Map(this.pendingResponses) : new Map(this.retiringResponses),
      pendingUserInputRequests: options.restartingAppServer ? new Map() : new Map(this.pendingUserInputRequests),
      // Always handed over: a restarting successor closes them with the approval owner.
      pendingApprovals: new Map(this.pendingApprovals),
      requestIdAllocator: this.requestIdAllocator,
      transcriptActiveTurns: options.restartingAppServer ? new Map() : new Map(this.transcriptActiveTurns),
      transcriptSteers: structuredClone(this.transcriptSteers),
      transcriptThreadContexts: structuredClone(this.transcriptThreadContexts),
      unmaterializedThreadIds: options.restartingAppServer ? new Set() : new Set(this.unmaterializedThreadIds),
      upstreamInitialized: options.restartingAppServer ? false : this.upstreamInitialized,
    };
  }

  private resetUpstreamState(reason: string) {
    this.pendingUserInputRequests.clear();
    for (const requestKey of this.pendingApprovals.keys()) this.approvals.close(requestKey);
    this.pendingApprovals.clear();
    this.transcriptActiveTurns.clear();
    this.unmaterializedThreadIds.clear();
    for (const pending of this.pendingResponses.values()) {
      if (pending.toolContext) {
        pending.toolContext.approvalId = null;
        void this.settleToolContext(pending, {
          id: pending.upstreamRequest.id ?? null, error: { code: -32000, message: reason },
        }).then(pending.resolve);
      } else pending.reject(new Error(reason));
    }
    this.pendingResponses.clear();
    this.upstreamInitialized = false;
    if (this.upstreamInitializePromise) this.upstreamInitializePromise.catch(() => undefined);
    this.upstreamInitializePromise = null;
  }

  async disposeImmediately() {
    this.threadPageReads.expire();
    this.stop();
    await this.threadPageReads.waitForIdle();
    await this.waitForIdle();
  }

  async ensureInitialized(initializeMessage: JsonRpcRequest) {
    this.assertAcceptingWork();
    if (this.upstreamInitialized) {
      return;
    }

    if (this.upstreamInitializePromise) {
      await this.upstreamInitializePromise;
      return;
    }

    const signal = this.generation.signal;
    const initialization = (async () => {
      if (this.waitForAppServer) await this.waitForAppServerUntil(signal);
      const dispatch = await this.dispatchRequest(initializeMessage, { signal });
      const response = await dispatch.response;
      signal.throwIfAborted();
      if (response.error) {
        throw new Error(response.error.message);
      }

      this.send({ method: "initialized" });
      this.upstreamInitialized = true;
      this.onInitialized();
    })();
    this.upstreamInitializePromise = initialization;

    try {
      await initialization;
    } finally {
      if (this.upstreamInitializePromise === initialization) this.upstreamInitializePromise = null;
    }
  }

  /** A replaced process must retire before its successor launches; retirement of this bridge abandons the wait. */
  private async waitForAppServerUntil(signal: AbortSignal) {
    signal.throwIfAborted();
    let onAbort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([this.waitForAppServer!(), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  async handleBridgeRequest(message: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (message.method === "thread/start" && this.createThread) {
      return this.createManagedThread(message);
    }
    if (message.method === WORKBENCH_TOOL_CONTEXT_METHOD) {
      this.assertAcceptingWork();
      const params = asRecord(message.params);
      const threadId = asString(params?.threadId)?.trim();
      const turnId = asString(params?.expectedTurnId)?.trim();
      const item = readWorkbenchToolOutput({
        ...asRecord(params?.toolOutput), id: randomUUID(), type: "functionCallOutput",
      });
      if (!threadId || !turnId || !item) {
        return { id: message.id ?? null, error: { code: -32602, message: "Passive context requires a thread, originating turn and supported tool output." } };
      }
      const response = await this.queueToolContext({ threadId, turnId, item });
      return { ...response, id: message.id ?? null };
    }
    if (message.method === "workbench/codex/message/admit") {
      return await this.enqueueCommand(() => this.handleManagedMessageAdmission(message));
    }
    if (message.method === "workbench/codex/thread/relocate") {
      return await this.enqueueCommand(() => this.relocateThread(message));
    }
    if (message.method?.startsWith("workbench/subagent/")) {
      this.assertAcceptingWork();
      return await this.handleWorkbenchRequest(message);
    }
    if (message.method === WORKBENCH_THREAD_PAGE_READ_METHOD) {
      return await this.handleThreadPageReadRequest(message);
    }
    if (message.method === "workbench/thread-recall/materialize") {
      return await this.handleThreadRecallMaterializeRequest(message);
    }
    if (message.method === "workbench/transcript/materialize") {
      return await this.handleTranscriptMaterializeRequest(message);
    }
    if (message.method === "thread/context/read") {
      return await this.handleThreadContextReadRequest(message);
    }
    if (message.method === "thread/resume" || message.method === "thread/unsubscribe") {
      return {
        id: message.id ?? null,
        error: { code: -32600, message: `${message.method} is owned by the Workbench turn-start lifecycle.` },
      };
    }

    return await this.enqueueCommand(() => this.handleBridgeRequestImmediately(message));
  }

  async probeAccount(signal: AbortSignal, timeoutMs: number): Promise<JsonRpcResponse> {
    return await this.handleServerRequest(
      { id: "codex-health", method: "account/read", params: {} },
      { signal, timeoutMs, healthProbe: true },
    );
  }

  async handleServerRequest(message: JsonRpcRequest, options: { signal?: AbortSignal; timeoutMs?: number; healthProbe?: boolean; waitForCompletion?: boolean } = {}): Promise<JsonRpcResponse> {
    const controller = options.timeoutMs === undefined && !options.signal ? null : new AbortController();
    const abortFromCaller = () => controller?.abort(options.signal?.reason);
    if (options.signal?.aborted) abortFromCaller();
    else options.signal?.addEventListener("abort", abortFromCaller, { once: true });
    const run = async () => {
      if (message.method === "thread/compact/start" && options.waitForCompletion) {
        const threadId = asString(asRecord(message.params)?.threadId)?.trim();
        if (!threadId) throw new Error("Compaction requires a thread id.");
        const rawScope = asRecord(message[WORKBENCH_COMPACTION_SCOPE_FIELD]);
        const scope = {
          itemId: WorkbenchItemIdSchema.parse(rawScope?.itemId),
          threadId: WorkbenchThreadIdSchema.parse(rawScope?.threadId),
          turnId: WorkbenchTurnIdSchema.parse(rawScope?.turnId),
        };
        const signal = controller
          ? AbortSignal.any([this.generation.signal, controller.signal]) : this.generation.signal;
        let response!: JsonRpcResponse;
        // Waiting outside the global command queue keeps Stop and other threads usable.
        await this.compactionCompletion.run(threadId, scope, signal, async () => {
          response = await this.enqueueCommand(() => this.compactThread(message, { signal }));
          if (response.error) throw new Error(response.error.message);
        });
        return response;
      }
      if (options.healthProbe) {
        if (message.method !== "account/read") throw new Error("Only account health may bypass the Codex command queue.");
        const dispatch = await this.dispatchRequest(message, { signal: controller?.signal });
        return await dispatch.response;
      }
      if (message.method === "turn/start") {
        return await this.enqueueCommand(async () => {
          if (controller?.signal.aborted) throw controller.signal.reason;
          this.assertAcceptingWork();
          const admission = await this.admitNativeCodexTurn({
            requestId: message.id ?? `workbench:internal-start:${Date.now()}`,
            startRequest: message,
          });
          return this.toNativeTurnStartResponse(admission, message.id ?? null);
        });
      }
      const bridgeResponse = await this.handleBridgeRequest(message);
      if (bridgeResponse) return bridgeResponse;
      const dispatch = await this.enqueueCommand(() => {
        if (controller?.signal.aborted) throw controller.signal.reason;
        this.assertAcceptingWork();
        return this.dispatchRequest(message, { signal: controller?.signal });
      });
      return await dispatch.response;
    };
    if (!controller || options.timeoutMs === undefined) {
      try {
        return await run();
      } finally {
        options.signal?.removeEventListener("abort", abortFromCaller);
      }
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`Codex internal request ${message.method} timed out after ${options.timeoutMs}ms.`);
        controller.abort(error);
        reject(error);
      }, options.timeoutMs);
      timer.unref();
    });
    try {
      return await Promise.race([run(), deadline]);
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", abortFromCaller);
    }
  }

  async readThreadForBrowse(threadId: string): Promise<Pick<CodexThreadContextReadResponse, "thread">> {
    this.assertAcceptingWork();
    const response = await this.readThreadContext({
      method: "thread/context/read",
      params: { includeTurns: false, threadId },
      workbenchThreadHydration: { mode: "latest" },
    });
    return { thread: response.thread };
  }

  async reconcileSqliteTranscriptWindow(input: WorkbenchProviderTranscriptReconcile, callerSignal: AbortSignal) {
    this.assertAcceptingWork();
    const signal = AbortSignal.any([callerSignal, this.generation.signal]);
    signal.throwIfAborted();
    await this.settledTranscriptLane(await this.transcriptLaneFor(input.threadId));
    signal.throwIfAborted();
    const reader = this.requireSqliteReader();
    const identity = await this.identities?.threads.resolve({ threadId: ThreadReferenceSchema.parse(input.threadId), harness: "codex" });
    const catalog = await reader.catalog(input.threadId);
    const requestedId = input.target.mode === "exact" ? input.target.turnId
      : input.target.mode === "previous" ? input.target.beforeTurnId : null;
    const boundary = requestedId === null ? null : catalog?.turns.find(turn => turn.id === requestedId || turn.native_turn_id === requestedId);
    if (requestedId !== null && (!boundary?.native_turn_id || boundary.harness_id !== "codex")) {
      throw new Error("Codex recovery has no matching recorded native turn.");
    }
    const nativeThreadId = boundary?.native_thread_id
      ?? identity?.bindings.find(binding => binding.harness === "codex")?.nativeThreadId ?? input.threadId;
    const response = await this.dispatchManagedProviderRequest({
      method: "thread/read", params: { threadId: nativeThreadId, includeTurns: false },
      [WORKBENCH_REQUEST_SOURCE_FIELD]: "sqliteRecovery",
    }, signal);
    if (response.error) throw new Error(response.error.message);
    const metadata = asRecord(response.result)?.thread as Thread | undefined;
    if (metadata?.id !== nativeThreadId) throw new Error("Codex recovery returned the wrong thread metadata.");
    const nativeTurns = catalog?.turns.filter(turn => turn.harness_id === "codex" && turn.native_thread_id === nativeThreadId) ?? [];
    const hydrated = Object.assign({ ...metadata, turns: [] }, {
      workbenchTurnHistory: nativeTurns.map(turn => ({
        turnId: turn.native_turn_id ?? turn.id, status: turn.state,
        startedAt: turn.started_at, completedAt: turn.ended_at, durationMs: turn.duration_ms,
        itemCount: 0, loadState: "unloaded" as const,
      })),
    });
    const store = this.createThreadWindowStore({ gapIds: input.gapIds, ...(input.explicit ? { explicit: true as const } : {}) });
    const loader = new CodexThreadWindowLoader(request => this.dispatchManagedProviderRequest({
      ...request, [WORKBENCH_REQUEST_SOURCE_FIELD]: "sqliteRecovery",
    }, signal), (threadId, turnId) => this.isCompactionExecution(threadId, turnId));
    const supportedMetadata = { ...metadata, turns: metadata.turns.map(turn => toThreadTurn(turn)) };
    const window = input.target.mode === "exact"
      ? await loader.reconcileExact(store, supportedMetadata, boundary!.native_turn_id!)
      : await loader.ensureWindow(store, supportedMetadata, hydrated,
        input.target.mode === "latest" ? { mode: "latest" }
          : { mode: "previous", beforeTurnId: boundary!.native_turn_id! },
        { reconcile: true });
    signal.throwIfAborted();
    if (window && input.target.mode !== "exact") await store.recordWindow(window.recording);
    signal.throwIfAborted();
    const updated = await reader.catalog(input.threadId);
    const nativeTurnId = window && window.recording.page?.turn.id;
    const turn = nativeTurnId ? updated?.turns.find(turn => turn.native_turn_id === nativeTurnId && turn.native_thread_id === nativeThreadId) : null;
    return {
      turnIds: turn ? [turn.id] : [],
      exhausted: window ? window.recording.page?.previousCursor === null : input.target.mode === "previous",
    };
  }

  get activeSqliteTranscriptThreadIds() {
    return [...new Set([...this.transcriptActiveTurns.values()].map((threadId) => (
      this.identities
        ? this.identities.threads.workbenchIdForNative(this.identities.threads.knownNativeBinding("codex", NativeThreadIdSchema.parse(threadId)))
        : threadId
    )))];
  }

  async baselineSqliteTranscriptThread(threadId: string, signal?: AbortSignal) {
    this.assertAcceptingWork();
    signal?.throwIfAborted();
    const identity = await this.identities?.threads.resolve({ threadId: ThreadReferenceSchema.parse(threadId), harness: "codex" });
    const bindings = identity?.bindings.filter((binding) => binding.harness === "codex") ?? [];
    if (this.identities && bindings.length !== 1) {
      throw new Error(`SQLite transcript recovery has no unique admitted Codex binding for thread ${threadId}.`);
    }
    const nativeThreadId = bindings[0]?.nativeThreadId ?? threadId;
    const response = await this.dispatchManagedProviderRequest({
      method: "thread/read",
      params: { includeTurns: false, threadId: nativeThreadId },
    }, signal);
    if (response.error) throw new Error(response.error.message);
    const thread = asRecord(response.result)?.thread as Thread | undefined;
    if (thread?.id !== nativeThreadId || !Array.isArray(thread.turns)) {
      throw new Error(`Codex SQLite transcript recovery returned the wrong thread for ${threadId}.`);
    }
    const context = await this.resolveTranscriptThreadContext(thread);
    const loader = new CodexThreadWindowLoader((request) => this.dispatchManagedProviderRequest({
      ...request, [WORKBENCH_REQUEST_SOURCE_FIELD]: "sqliteRecovery",
    }, signal), (threadId, turnId) => this.isCompactionExecution(threadId, turnId));
    const turns = await loader.recoverThread({ ...thread, turns: thread.turns.map(turn => toThreadTurn(turn)) }, async ({ turn, previousCursor }) => {
      signal?.throwIfAborted();
      await this.captureTranscript(nativeThreadId, `sqlite-recovery-page:${threadId}:${turn.id}`, async () => {
        const normalized = (await this.persistTranscript(() => externalizeCodexTranscriptInlineImages(toThreadTurn(turn), { assets: this.transcriptAssets, threadId: nativeThreadId }))).value;
        await this.persistTranscript(() => this.recordTranscript([
            createCodexTranscriptProviderThreadObservation(nativeThreadId, context),
            createCodexTranscriptProviderTurnScopeObservation({ context, threadId: nativeThreadId, turn: normalized }),
            { kind: "providerCursor", threadId: NativeThreadIdSchema.parse(nativeThreadId),
              turnId: NativeTurnIdSchema.parse(turn.id), previousCursor },
          ], { source: "provider" }));
      }, { requireSqlite: true });
    }, async (catalog) => {
      signal?.throwIfAborted();
      await this.captureTranscript(nativeThreadId, `sqlite-recovery-catalog:${threadId}`, async () => {
        const observations = this.createSqliteProviderWindowObservations({ ...thread, turns: catalog }, context);
        await this.persistTranscript(() => this.recordTranscript(observations, { source: "provider" }));
      }, { requireSqlite: true });
    });
    // All full pages have settled. Only compact catalogue metadata remains in memory.
    signal?.throwIfAborted();
    await this.captureTranscript(nativeThreadId, `sqlite-recovery-complete:${threadId}`, async () => {
      const catalog = { ...thread, turns };
      const scope = createCodexTranscriptProviderThreadScopeObservation(catalog, context);
      await this.persistTranscript(() => this.recordTranscript([{
        ...scope, completeTurnIds: turns.map(turn => NativeTurnIdSchema.parse(turn.id)),
      }], { source: "provider" }));
    }, { requireSqlite: true });
    logProcess({ source: "CODEX", subject: `thread ${threadId.slice(0, 8)} capture recovery`, status: "recovered", detail: `${turns.length} turns` });
  }

  async steerTurnForBrowse(threadId: string, expectedTurnId: string, input: UserInput[]) {
    this.assertAcceptingWork();
    const dispatch = await this.dispatchRequest({
      method: "turn/steer",
      params: { expectedTurnId, input, threadId },
    }, {});
    const response = await dispatch.response;
    if (response.error) {
      throw new Error(response.error.message);
    }
    const result = response.result as TurnSteerResponse | undefined;
    return result?.turnId ?? null;
  }

  private async handleThreadContextReadRequest(message: JsonRpcRequest): Promise<JsonRpcResponse> {
    const requestId = message.id ?? null;

    try {
      this.assertAcceptingWork();
      return {
        id: requestId,
        result: await this.readThreadContext(message),
      };
    } catch (error) {
      return {
        id: requestId,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : "Codex user-input bridge request failed.",
        },
      };
    }
  }

  private async isCompactionExecution(nativeThreadId: string, nativeTurnId: string) {
    if (!this.readSqliteCompactionExecution) return false;
    const nativeLocation = this.transcriptThreadContexts.get(nativeThreadId)?.nativeLocation;
    if (!nativeLocation) return false;
    return Boolean(await this.readSqliteCompactionExecution({
      nativeLocation,
      nativeThreadId,
      nativeTurnId,
    }));
  }

  private async handleThreadRecallMaterializeRequest(message: JsonRpcRequest): Promise<JsonRpcResponse> {
    const requestId = message.id ?? null;
    try {
      this.assertAcceptingWork();
      return {
        id: requestId,
        result: await this.materializeThreadRecallTurn(message.params),
      };
    } catch (error) {
      return {
        id: requestId,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : "Codex Thread Recall materialisation failed.",
        },
      };
    }
  }

  private async handleTranscriptMaterializeRequest(message: JsonRpcRequest): Promise<JsonRpcResponse> {
    const requestId = message.id ?? null;
    try {
      this.assertAcceptingWork();
      const record = asRecord(message.params);
      const threadId = asString(record?.threadId)?.trim() ?? "";
      const turnIdsValue = record?.turnIds;
      const turnIds = Array.isArray(turnIdsValue)
        ? turnIdsValue.map((value) => asString(value)?.trim() ?? "")
        : null;
      if (!threadId || !turnIds || turnIds.some((turnId) => !turnId)) {
        throw new Error("Transcript materialisation requires a thread id and exact turn ids.");
      }
      return {
        id: requestId,
        result: await this.materializeSqliteTranscriptWindow({
          threadId,
          turnIds: [...new Set(turnIds)],
        }),
      };
    } catch (error) {
      return {
        id: requestId,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : "Workbench transcript materialisation failed.",
        },
      };
    }
  }

  private async handleThreadPageReadRequest(message: JsonRpcRequest): Promise<JsonRpcResponse> {
    const requestId = message.id ?? null;

    try {
      this.assertAcceptingWork();
      return {
        id: requestId,
        result: await this.threadPageReads.run(
          signal => this.readThreadPage(message, signal),
          { key: threadPageReadKey(message) },
        ),
      };
    } catch (error) {
      return {
        id: requestId,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : "Codex thread-page read failed.",
        },
      };
    }
  }

  private async handleBridgeRequestImmediately(message: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const requestId = message.id ?? null;
    const method = typeof message.method === "string" ? message.method : null;
    if (!method) {
      return {
        id: requestId,
        error: {
          code: -32600,
          message: "Invalid JSON-RPC request.",
        },
      };
    }

    try {
      this.assertAcceptingWork();
      switch (method) {
        case "thread/compact/start":
          return await this.compactThread(message);
        case "questionnaire/list":
          return {
            id: requestId,
            result: await this.listPendingQuestionnaires(),
          };
        case "questionnaire/history/list":
          return {
            id: requestId,
            result: await this.listQuestionnaireHistory(message.params),
          };
        case "questionnaire/history/record":
          return {
            id: requestId,
            result: await this.recordQuestionnaireHistory(message.params),
          };
        case "steer/history/list":
          return {
            id: requestId,
            result: await this.listSteerHistory(message.params),
          };
        case "browse/result/list":
          return {
            id: requestId,
            result: await this.listBrowseResultEntries(message.params),
          };
        case "questionnaire/respond":
          return {
            id: requestId,
            result: await this.respondToQuestionnaire(message.params),
          };
        default:
          return null;
      }
    } catch (error) {
      return {
        id: requestId,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : "Codex user-input bridge request failed.",
        },
      };
    }
  }

  private nextUpstreamRequestId() {
    const requestId = this.requestIdAllocator.next;
    this.requestIdAllocator.next += 1;
    return requestId;
  }

  private assertAcceptingWork() {
    if (!this.acceptingWork) {
      throw new Error("Codex bridge is reloading.");
    }
  }

  private send(message: unknown) {
    this.assertAcceptingWork();
    this.appServer.send(message);
  }

  private queueToolContext(context: NonNullable<PendingResponse["toolContext"]>) {
    context.sent = false;
    const id = this.nextUpstreamRequestId();
    let pending!: PendingResponse;
    const response = new Promise<JsonRpcResponse>((resolve, reject) => {
      pending = {
        method: "thread/inject_items", requestSource: "internal",
        resolve, reject, threadHydration: null, toolContext: context,
        upstreamRequest: { id, method: "thread/inject_items", params: { threadId: context.threadId, items: [] } },
      };
      // Register before filesystem work: resolution can arrive while analysis is still preparing.
      this.pendingResponses.set(id, pending);
    });
    this.prepareQueuedToolContext(id, pending);
    return response;
  }

  private prepareQueuedToolContext(id: number, pending: PendingResponse) {
    const signal = this.generation.signal;
    void this.enqueueCommand(async () => {
      try {
        await this.prepareToolContext(pending);
        if (this.pendingResponses.get(id) === pending && pending.toolContext?.approvalId === null && !pending.toolContext.sent) {
          this.pendingResponses.delete(id);
          pending.resolve({ id, error: { code: -32000, message: "The originating approval ended before feedback was delivered." } });
        }
      } catch (error) {
        if (signal.aborted) return;
        if (this.pendingResponses.get(id) !== pending) return;
        this.pendingResponses.delete(id);
        pending.resolve(await this.settleToolContext(pending, {
          id, error: { code: -32000, message: sanitizeTranscriptErrorMessage(error) },
        }));
      }
    }).catch(error => {
      if (error !== signal.reason) codexFailure("tool context", sanitizeTranscriptErrorMessage(error));
    });
  }

  /** Hand every approval this bridge still holds to the (possibly replaced) Workbench approval owner. */
  resumePendingApprovals() {
    for (const pending of this.pendingApprovals.values()) {
      if (!pending.feedback) this.openApproval(pending);
    }
  }

  resumePendingToolContexts() {
    for (const [id, pending] of this.pendingResponses) {
      if (pending.toolContext?.sent === false) {
        this.prepareQueuedToolContext(id, pending);
      }
    }
  }

  private async prepareToolContext(pending: PendingResponse) {
    const signal = this.generation.signal;
    const context = pending.toolContext!;
    const { threadId, turnId, patch } = context;
    const read = await this.dispatchManagedProviderRequest({
      method: "thread/read", params: { threadId, includeTurns: false },
    }, signal);
    signal.throwIfAborted();
    if (read.error) throw new Error(getJsonRpcErrorMessage(read) ?? "Could not read the originating thread.");
    const thread = asRecord(read.result)?.thread as Thread | undefined;
    if (!thread || thread.id !== threadId) throw new Error("Passive context could not read its originating thread.");
    if (!patch && context.approvalId === null) return;
    if (patch) {
      const attempt = this.fileChanges.get(threadId, turnId, patch.itemId)?.item ?? {
        id: patch.itemId, type: "fileChange" as const, status: "failed" as const, changes: [],
      };
      const resolution = await this.resolveProjectFromCwd(thread.cwd, { endpointName: "Codex patch recovery" });
      signal.throwIfAborted();
      const findings = await this.fileChanges.analyse({
        cwd: thread.cwd, roots: resolution?.project.roots.map((root) => root.rootPath) ?? [],
        threadId, turnId, item: { ...attempt, status: "failed", workbenchPolicy: "automaticEscalation" },
      });
      signal.throwIfAborted();
      context.item = {
        ...context.item,
        output: findings.recoveryText + (attempt.changes.length ? "" : "\nAttempted changes were unavailable. Re-read all intended targets before repairing anything."),
      };
      await this.recordPatchFindings(threadId, turnId, findings.item);
    }
    if (!patch) {
      if (!isThreadStatusActive(thread.status)) throw new Error("Passive context requires an active originating turn; no turn was started.");
      const turns = await this.dispatchManagedProviderRequest({
        method: "thread/turns/list",
        params: { threadId, itemsView: "notLoaded", limit: 1, sortDirection: "desc" },
      }, signal);
      signal.throwIfAborted();
      if (turns.error) throw new Error(getJsonRpcErrorMessage(turns) ?? "Could not read the active turn.");
      const data = asRecord(turns.result)?.data;
      const active = Array.isArray(data) ? this.readManagedActiveTurn(thread, data as Turn[]) : null;
      if (active?.id !== turnId) throw new Error("The originating turn is no longer active; passive context was not sent.");
    }
    if (this.pendingResponses.get(Number(pending.upstreamRequest.id)) !== pending) return;
    if (!patch && context.approvalId === null) return;
    this.assertAcceptingWork();
    const { id, name, namespace, output } = context.item;
    pending.upstreamRequest = {
      ...pending.upstreamRequest,
      params: { threadId, items: [{ type: "function_call_output", id, name, namespace, output }] },
    };
    signal.throwIfAborted();
    this.send(pending.upstreamRequest);
    context.sent = true;
  }

  private async recordPatchFindings(threadId: string, turnId: string, item: WorkbenchFileChangeItem) {
    this.fileChanges.remember(threadId, turnId, item);
    this.publishNativeNotification({ method: "item/completed", params: { threadId, turnId, item } });
    await this.captureTranscript(threadId, "workbench:patch/findings", () => this.persistTranscript(() => this.recordTranscript([
      createCodexTranscriptProviderItemObservation({
        threadId, turnId, item, lifecycle: "completed", observedAt: Date.now(),
      })], { source: "workbench" })), { propagateFailure: true });
  }

  /** `recorded` settles once the failed item's own capture has landed. */
  private async analyseFailedPatch(threadId: string, turnId: string, item: WorkbenchFileChangeItem, recorded: Promise<void>) {
    const signal = this.generation.signal;
    try {
      await recorded;
      signal.throwIfAborted();
      const stored = await this.sqliteReader?.readFileChange(threadId, turnId, item.id);
      signal.throwIfAborted();
      if (stored?.workbenchFailureKind === "unclaimed") return;
      const response = await this.dispatchManagedProviderRequest({
        method: "thread/read", params: { threadId, includeTurns: false },
      }, signal);
      signal.throwIfAborted();
      const thread = asRecord(response.result)?.thread as Thread | undefined;
      if (response.error || thread?.id !== threadId) {
        throw new Error(getJsonRpcErrorMessage(response) ?? "Failed patch has no readable originating thread.");
      }
      const resolution = await this.resolveProjectFromCwd(thread.cwd, { endpointName: "Codex patch findings" });
      signal.throwIfAborted();
      const findings = await this.fileChanges.analyse({
        cwd: thread.cwd, roots: resolution?.project.roots.map((root) => root.rootPath) ?? [],
        threadId, turnId, item,
      });
      signal.throwIfAborted();
      await this.recordPatchFindings(threadId, turnId, findings.item);
    } catch (failure) {
      if (signal.aborted) return;
      const detail = sanitizeTranscriptErrorMessage(failure);
      codexFailure(`thread ${threadId.slice(0, 8)} patch findings`, detail);
      await this.recordPatchFindings(threadId, turnId, {
        ...item, changes: item.changes.map((change) => ({
          ...change,
          workbenchAnalysis: { outcome: "uncertain", detail, additions: 0, deletions: 0, hunks: [] },
        })),
      });
    }
  }

  private async settleToolContext(pending: PendingResponse, response: JsonRpcResponse): Promise<JsonRpcResponse> {
    const { threadId, turnId, item, patch } = pending.toolContext!;
    const acceptedAt = Date.now();
    const error = response.error
      ? sanitizeTranscriptErrorMessage(new Error(getJsonRpcErrorMessage(response) ?? "Passive context injection failed.")).slice(0, 500)
      : null;
    // Capture the patch before stop clears in-memory attempts. Persistence stays on the transcript queue.
    const attempt = patch ? this.fileChanges.get(threadId, turnId, patch.itemId)?.item : null;
    try {
      if (error) codexFailure(`thread ${threadId.slice(0, 8)} tool context injection`, error);
      const finding = patch ? {
        ...(attempt ?? { id: patch.itemId, type: "fileChange" as const, changes: [] }),
        status: "failed" as const, workbenchPolicy: "automaticEscalation" as const,
        workbenchRecovery: { state: error ? "failed" as const : "queued" as const, detail: error },
      } : null;
      // Queue synchronously so shutdown's transcript drain includes these facts.
      const patchRecording = finding ? this.recordPatchFindings(threadId, turnId, finding) : null;
      const contextRecording = this.captureTranscript(threadId, "upstream-response:thread/inject_items", async () => {
        if (error || patch) return;
        const accepted = (await this.persistTranscript(() => externalizeCodexTranscriptInlineImages({
          ...item, workbenchInjectionAcceptedAt: acceptedAt,
        }, { assets: this.transcriptAssets, threadId }))).value;
        await this.persistTranscript(() => this.recordTranscript([createCodexTranscriptProviderItemObservation({
            threadId, turnId, item: accepted, lifecycle: "completed", observedAt: acceptedAt,
          })], { source: "workbench" }));
        this.publishNativeNotification({ method: "item/completed", params: { threadId, turnId, item: accepted } });
      }, { propagateFailure: true });
      await Promise.all([patchRecording, contextRecording]);
      return error ? response : { id: response.id, result: { acceptedAt, itemId: item.id, turnId } };
    } catch (failure) {
      const detail = sanitizeTranscriptErrorMessage(failure);
      codexFailure(`thread ${threadId.slice(0, 8)} tool context settlement`, detail);
      if (patch) {
        const failed: WorkbenchFileChangeItem = {
          ...(attempt ?? { id: patch.itemId, type: "fileChange", changes: [] }),
          status: "failed", workbenchPolicy: "automaticEscalation",
          workbenchRecovery: { state: "failed", detail },
        };
        // The transcript boundary reports persistence failure; retain visible failure even if disk is unavailable.
        this.fileChanges.remember(threadId, turnId, failed);
        this.publishNativeNotification({ method: "item/completed", params: { threadId, turnId, item: failed } });
      }
      return { id: response.id, error: { code: -32000, message: detail } };
    } finally {
      const context = pending.toolContext!;
      if (context.approvalId !== null && context.approvalId !== undefined) {
        const approvalId = context.approvalId;
        context.approvalId = null;
        try {
          this.send({ id: approvalId, result: { decision: "decline" satisfies FileChangeApprovalDecision } });
          if (context.approvalRequestKey) this.pendingApprovals.delete(context.approvalRequestKey);
        } catch (failure) {
          codexFailure("patch approval", sanitizeTranscriptErrorMessage(failure));
        }
      }
    }
  }

  traceThreadCreation(requestId: JsonRpcRequest["id"], phase: string, upstreamId?: JsonRpcRequest["id"]) {
    const safeId = (value: JsonRpcRequest["id"]) => String(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, 120);
    const fields = [
      ...(requestId === undefined || requestId === null ? [] : [`request: ${safeId(requestId)}`]),
      `phase: ${phase}`,
      ...(upstreamId === undefined || upstreamId === null ? [] : [`upstream: ${safeId(upstreamId)}`]),
    ];
    logProcess({ source: "WS", subject: "codex:thread/start", status: "pending", detail: fields.join(", ") });
  }

  /** Until native `thread/start` is written, every failure is a definite non-dispatch; after it, the thread may exist. */
  private async createManagedThread(message: JsonRpcRequest) {
    this.traceThreadCreation(message.id, "queued");
    let written = false;
    const create = async (request: JsonRpcRequest) => {
      const dispatch = await this.dispatchRequest(request, { signal: this.generation.signal });
      written = dispatch.sent;
      return await dispatch.response;
    };
    try {
      return await this.enqueueCommand(async () => {
        this.traceThreadCreation(message.id, "dispatch");
        const response = await this.createThread!(message, create, this.generation.signal);
        this.traceThreadCreation(message.id, response.error ? "failed" : "completed");
        return response;
      });
    } catch (error) {
      this.traceThreadCreation(message.id, "failed");
      if (written) throw error;
      throw new WorkbenchThreadCreationNotDispatchedError(
        error instanceof Error ? error.message : "Codex thread creation was not dispatched.", { cause: error });
    }
  }

  async injectAgentContext(threadId: NativeThreadId, text: string, signal?: AbortSignal) {
    this.assertAcceptingWork();
    const response = await this.dispatchManagedProviderRequest({
      method: "thread/inject_items",
      params: {
        threadId,
        items: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }],
      },
    }, signal);
    if (response.error) throw new Error("Codex rejected passive agent context.");
  }

  private async collectInputContext(
    threadId: NativeThreadId,
    trigger: WorkbenchContextTrigger,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    try {
      await this.prepareInputContext?.(threadId, trigger, text => this.injectAgentContext(threadId, text, signal), signal);
    } catch {
      signal.throwIfAborted();
      logProcess({ source: "THREAD", subject: "agent context preparation", status: "failed", detail: "native input delivery continues" });
    }
    signal.throwIfAborted();
  }

  private async dispatchRequest(
    message: JsonRpcRequest,
    {
      signal: callerSignal,
    }: {
      signal?: AbortSignal;
    },
  ) {
    const signal = AbortSignal.any([this.generation.signal, ...(callerSignal ? [callerSignal] : [])]);
    signal.throwIfAborted();
    const callerRequestId = message.id ?? null;
    const upstreamRequestId = this.nextUpstreamRequestId();
    const requestSource: WorkbenchRequestSource = message[WORKBENCH_REQUEST_SOURCE_FIELD] === "autoRefresh"
      ? "autoRefresh"
      : message[WORKBENCH_REQUEST_SOURCE_FIELD] === "sqliteRecovery" ? "sqliteRecovery" : "internal";
    const method = typeof message.method === "string" ? message.method : null;
    const rawCreationLocation = asRecord(message.workbenchCreationLocation);
    const creationLocation = method === "thread/start" && rawCreationLocation
      ? {
        id: ProjectIdSchema.parse(rawCreationLocation.id),
        rootPath: typeof rawCreationLocation.rootPath === "string" ? rawCreationLocation.rootPath : "",
        ...(rawCreationLocation.launchId
          ? { launchId: WorkbenchThreadLaunchReadSchema.shape.launchId.parse(rawCreationLocation.launchId) } : {}),
      } : undefined;
    if (creationLocation && !creationLocation.rootPath) throw new Error("Captured creation location has no root.");
    if (method === "turn/start" || method === "turn/steer") {
      const threadId = asString(asRecord(message.params)?.threadId);
      if (threadId) await this.collectInputContext(NativeThreadIdSchema.parse(threadId), method === "turn/start" ? "start" : "steer", signal);
    }
    const threadHydration = readThreadHydration(message);
    if (method === "thread/start") this.traceThreadCreation(message.id, "instruction-augmentation", upstreamRequestId);
    const upstreamMessage = createUpstreamRequest(await this.instructions.augment(message, method), upstreamRequestId);
    signal.throwIfAborted();

    let rejectResponse!: (error: Error) => void;
    const responsePromise = new Promise<JsonRpcResponse>((resolve, reject) => {
      rejectResponse = reject;
      this.pendingResponses.set(upstreamRequestId, {
        method,
        reject,
        requestSource,
        resolve: response => resolve({ ...response, id: callerRequestId }),
        threadHydration,
        upstreamRequest: upstreamMessage,
        creationLocation,
      });
    });
    // Cancellation can settle this before transcript admission returns it to the caller.
    void responsePromise.catch(() => undefined);
    const abortPendingResponse = () => {
      if (!this.pendingResponses.delete(upstreamRequestId)) return;
      rejectResponse(signal?.reason instanceof Error ? signal.reason : new Error("Codex internal request was cancelled."));
    };
    signal?.addEventListener("abort", abortPendingResponse, { once: true });
    if (shouldCapturePollingTranscript(method, requestSource)) {
      const capture = this.captureTranscriptClientRequest(upstreamMessage, {
        propagateFailure: method === "turn/steer",
      });
      if (method === "turn/steer") await capture;
      else void capture;
    }
    let sent = false;
    try {
      signal.throwIfAborted();
      if (method === "thread/start") this.traceThreadCreation(message.id, "native-send", upstreamRequestId);
      const params = asRecord(upstreamMessage.params);
      const wireMessage = (method === "turn/start" || method === "turn/steer") && Array.isArray(params?.input)
        ? { ...upstreamMessage, params: { ...params, input: frameCodexAttachmentInput<unknown>(params.input) } }
        : upstreamMessage;
      this.send(wireMessage);
      sent = true;
    } catch (error) {
      this.pendingResponses.delete(upstreamRequestId);
      if (method === "turn/steer") {
        await this.captureTranscriptSteerFailure(upstreamMessage, sanitizeTranscriptErrorMessage(error));
      }
      rejectResponse(error instanceof Error ? error : new Error(String(error)));
    }
    return {
      response: signal
        ? responsePromise.finally(() => signal.removeEventListener("abort", abortPendingResponse))
        : responsePromise,
      sent,
    };
  }

  private toNativeTurnStartResponse(admission: JsonRpcResponse, requestId: number | string | null): JsonRpcResponse {
    if (admission.error) return { id: requestId, error: admission.error };
    const result = asRecord(admission.result);
    if (result?.kind === "started" && result.turn && typeof result.turn === "object") return { id: requestId, result: { turn: result.turn } };
    if (result?.kind === "steered" && typeof result.turnId === "string") return { id: requestId, result: { turnId: result.turnId } };
    return { id: requestId, error: { code: -32000, message: "Codex turn start was not admitted." } };
  }

  private async enqueueCommand<TValue>(task: () => TValue | Promise<TValue>) {
    const signal = this.generation.signal;
    signal.throwIfAborted();
    let onAbort!: () => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const work = (this.commandQueue ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => {
        signal.throwIfAborted();
        return task();
      }).catch((error: unknown) => {
        if (signal.aborted && error !== signal.reason) codexFailure("command", sanitizeTranscriptErrorMessage(error));
        throw error;
      });
    const nextCommand = Promise.race([work, cancellation]).finally(() => signal.removeEventListener("abort", onAbort));
    const tail = nextCommand.catch(() => undefined).finally(() => {
      if (this.commandQueue === tail) this.commandQueue = null;
    });
    this.commandQueue = tail;
    return await nextCommand;
  }

  async waitForIdle() {
    if (this.generation.signal.aborted) {
      await Promise.allSettled(Array.from(this.backgroundTasks));
      await this.settledTranscriptLane(null);
      await this.waitForTranscriptPersistence();
      return;
    }
    while (true) {
      const currentQueue = this.commandQueue;
      await currentQueue?.catch(() => undefined);
      if (this.commandQueue === currentQueue) {
        break;
      }
    }
    // Background analyses still queue their findings, so drain them before the transcript lanes.
    await Promise.allSettled(Array.from(this.backgroundTasks));
    await Promise.allSettled(Array.from(this.transcriptTasks));
    await this.settledTranscriptLane(null);
    await this.waitForTranscriptPersistence();
  }

  /** Facts already queued on one native thread's transcript lane, or on every lane when `lane` is null. */
  private settledTranscriptLane(lane: string | null): Promise<void> {
    if (lane !== null) return this.transcriptLanes.get(lane) ?? Promise.resolve();
    return Promise.all(this.transcriptLanes.values()).then(() => undefined);
  }

  /** The native lane for a Workbench or native thread id; null (every lane) when the binding is unknown. */
  private async transcriptLaneFor(threadId: string) {
    if (!this.identities) return threadId;
    const identity = await this.identities.threads.resolve({ threadId: ThreadReferenceSchema.parse(threadId), harness: "codex" });
    return identity?.bindings.find(binding => binding.harness === "codex")?.nativeThreadId ?? null;
  }

  private trackBackground(task: Promise<void>) {
    this.backgroundTasks.add(task);
    void task.finally(() => this.backgroundTasks.delete(task));
  }

  private async persistTranscript<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const persistence = operation();
    this.transcriptPersistence.add(persistence);
    try { return await persistence; }
    finally { this.transcriptPersistence.delete(persistence); }
  }

  private async waitForTranscriptPersistence() {
    while (this.transcriptPersistence.size) await Promise.allSettled([...this.transcriptPersistence]);
  }

  async handleUpstreamMessage(message: unknown) {
    if (isJsonRpcResponse(message)) {
      await this.handleUpstreamResponse(message);
      return;
    }

    await this.handleUpstreamNonResponseMessage(message);
  }

  private async handleUpstreamResponse(message: JsonRpcResponse) {
    const pending = this.pendingResponses.get(Number(message.id));
    if (!pending || pending.settling) {
      return;
    }

    pending.settling = true;
    if (pending.method === "thread/start") this.traceThreadCreation(undefined, "native-response", message.id);
    try {
      await this.settleUpstreamResponse(pending, message);
      if (pending.method === "thread/start") this.traceThreadCreation(undefined, "response-settled", message.id);
    } catch (error) {
      // Removing a pending response transfers settlement here. Identity failure
      // must reject that caller, never leave it waiting forever.
      codexFailure("response", sanitizeTranscriptErrorMessage(error));
      pending.reject(error);
    } finally {
      this.pendingResponses.delete(Number(message.id));
      if (pending.method === "thread/start" && pending.creationLocation && pending.earlyStarted?.length
        && ![...this.pendingResponses.values()].some(entry => entry.method === "thread/start" && entry.creationLocation)) {
        const unbound = pending.earlyStarted.some(started => {
          const thread = asRecord(asRecord(started.params)?.thread);
          const id = asString(thread?.id);
          const cwd = asString(thread?.cwd);
          if (!id || !cwd) return true;
          try {
            return !this.identities?.threads.findNativeThread({
              harness: "codex", nativeLocation: cwd, nativeThreadId: NativeThreadIdSchema.parse(id),
            });
          } catch { return true; }
        });
        if (unbound) logProcess({ source: "CODEX", subject: "early native start", status: "refused", detail: "its owner was uncorrelated" });
      }
    }
  }

  private async settleUpstreamResponse(pending: PendingResponse, message: JsonRpcResponse) {
    const signal = this.generation.signal;
    if (pending.toolContext) {
      const response = await this.settleToolContext(pending, message);
      pending.resolve(response);
      return;
    }
    if (!message.error && pending.method === "thread/start") {
      const threadId = asString(asRecord(asRecord(message.result)?.thread)?.id)?.trim();
      if (threadId) this.unmaterializedThreadIds.add(threadId);
    }
    if (!message.error && pending.method === "turn/start") {
      const threadId = asString(asRecord(pending.upstreamRequest.params)?.threadId)?.trim();
      if (threadId) this.unmaterializedThreadIds.delete(threadId);
    }
    const hydratedMessage = message;
    const shouldCaptureTranscript = shouldCapturePollingTranscript(pending.method, pending.requestSource);
    if (this.identities && !hydratedMessage.error) {
      const thread = asRecord(hydratedMessage.result)?.thread as Thread | undefined;
      if (thread?.id && (Array.isArray(thread.turns) || pending.creationLocation)) {
        await this.resolveTranscriptThreadContext(thread, true, signal, pending.creationLocation);
      }
      if (pending.method === "thread/list") {
        const data = asRecord(hydratedMessage.result)?.data;
        if (Array.isArray(data)) {
          const catalog = await Promise.all((data as Thread[]).map(async (entry) => {
            const context = await this.resolveTranscriptThreadContext(entry, false, signal);
            this.transcriptThreadContexts.set(entry.id, context);
            return { thread: entry, metadata: {
              ...context,
              native: { harness: "codex", nativeLocation: context.nativeLocation, nativeThreadId: NativeThreadIdSchema.parse(entry.id) },
            } };
          }));
          await this.persistTranscript(() => admitProviderThreads(this.identities!, catalog), signal);
        }
      }
      if (pending.method === "turn/start") {
        const threadId = asString(asRecord(pending.upstreamRequest.params)?.threadId);
        const turn = asRecord(hydratedMessage.result)?.turn as Turn | undefined;
        if (threadId && turn?.id) {
          await this.persistTranscript(() => admitNativeTranscriptObservations(this.identities!, this.createSqliteProviderStartedTurnObservations(threadId, turn)), signal);
        }
      }
      // SQL windows and recovery admit their chronological catalogue, not newest-first page arrival.
      if (pending.method === "thread/turns/list"
        && pending.requestSource !== "sqliteRecovery" && pending.requestSource !== "autoRefresh") {
        const params = asRecord(pending.upstreamRequest.params);
        const threadId = asString(params?.threadId);
        const data = asRecord(hydratedMessage.result)?.data as Turn[] | undefined;
        if (threadId && Array.isArray(data)) {
          const native = this.identities.threads.knownNativeBinding("codex", NativeThreadIdSchema.parse(threadId));
          const turns = params?.sortDirection === "asc" ? data : [...data].reverse();
          await this.persistTranscript(() => admitProviderNotifications(this.identities!, native, turns.map((turn) => ({
            method: "turn/started" as const, params: { threadId, turn },
          }))), signal);
        }
      }
    }
    signal.throwIfAborted();
    if (shouldCaptureTranscript) {
      const threadId = asString(asRecord(asRecord(message.result)?.thread)?.id)
        ?? asString(asRecord(pending.upstreamRequest.params)?.threadId);
      void this.captureTranscript(threadId, `upstream-response:${pending.upstreamRequest.method ?? "unknown"}`, async () => {
        const normalisedMessage = threadId
          ? (await this.persistTranscript(() => externalizeCodexTranscriptInlineImages(message, { assets: this.transcriptAssets, threadId }))).value
          : message;
        const providerObservations = await this.createSqliteProviderResponseObservations(
          pending.upstreamRequest,
          normalisedMessage,
          Boolean(pending.threadHydration),
        );
        const steerSettlements = this.settleTranscriptSteerResponse(pending.upstreamRequest, message);
        await this.persistTranscript(() => this.recordTranscript([
          ...providerObservations,
          ...steerSettlements.map((entry) => ({
              kind: "steer" as const,
              entry: nativeTranscriptEntry(entry),
              observedAt: entry.resolvedAt!,
            })),
        ], { source: steerSettlements.length ? "workbench" : "provider" }));
      }, {
        prepare: this.sqliteTranscriptEnabled && !this.identities && !hydratedMessage.error
          ? async signal => {
            const thread = asRecord(hydratedMessage.result)?.thread as Thread | undefined;
            if (thread?.id && Array.isArray(thread.turns)) await this.resolveTranscriptThreadContext(thread, true, signal);
          }
          : undefined,
      });
    }
    if (pending.earlyStarted?.length) {
      const returnedId = asString(asRecord(asRecord(hydratedMessage.result)?.thread)?.id);
      if (returnedId && !hydratedMessage.error) {
        for (let index = 0; index < pending.earlyStarted.length; index += 1) {
          const started = pending.earlyStarted[index]!;
          if (asString(asRecord(asRecord(started.params)?.thread)?.id) === returnedId) {
            await this.handleUpstreamNonResponseMessage(started, true);
          }
        }
      }
    }
    pending.resolve(hydratedMessage);
  }

  private async handleUpstreamNonResponseMessage(message: unknown, replayingEarlyStart = false) {
    const signal = this.generation.signal;
    if (isJsonRpcServerRequest(message)) {
      const observation = createCodexTranscriptProviderDynamicToolObservation(message, Date.now());
      if (observation && this.identities) await this.persistTranscript(() => admitNativeTranscriptObservations(this.identities!, [observation]), signal);
      signal.throwIfAborted();
      if (this.identities) {
        const params = asRecord(message.params);
        const threadId = asString(params?.threadId);
        const nativeTurnId = asString(params?.turnId);
        const itemId = asString(params?.itemId);
        if (threadId && nativeTurnId && itemId) {
          const native = this.identities.threads.knownNativeBinding("codex", NativeThreadIdSchema.parse(threadId));
          const canonicalThreadId = this.identities.threads.workbenchIdForNative(native);
          const turnId = this.identities.threads.workbenchTurnIdForNative({ ...native, nativeTurnId: NativeTurnIdSchema.parse(nativeTurnId) });
          await this.persistTranscript(() => this.identities!.items.admit([{
            threadId: canonicalThreadId,
            sources: [{
              turnId,
              kind: "stable",
              reference: itemId,
              component: { kind: "item", index: 0 },
            }],
          }]), signal);
        }
      }
      signal.throwIfAborted();
      void this.captureTranscript(asString(asRecord(message.params)?.threadId), `upstream-server-request:${message.method}`, async () => {
        await this.persistTranscript(() => this.recordTranscript(observation ? [observation] : [], { source: "provider" }));
      });
      switch (message.method) {
        case "item/tool/requestUserInput":
          this.handleUpstreamQuestionnaireRequest(message);
          return;
        case "item/commandExecution/requestApproval":
          this.handleUpstreamCommandExecutionApprovalRequest(message);
          return;
        case "item/fileChange/requestApproval":
          this.handleUpstreamFileChangeApprovalRequest(message);
          return;
        case "item/permissions/requestApproval":
          this.handleUpstreamPermissionsApprovalRequest(message);
          return;
        case "applyPatchApproval":
          this.handleUpstreamApplyPatchApprovalRequest(message);
          return;
        case "execCommandApproval":
          this.handleUpstreamExecCommandApprovalRequest(message);
          return;
      }
      return;
    }

    if (isJsonRpcNotification(message)) {
      if (isUnsupportedNativePlanNotification(message)) return;
      if (this.identities && message.method === "thread/started") {
        const thread = asRecord(message.params)?.thread as Thread | undefined;
        const creating = [...this.pendingResponses.values()].filter(pending =>
          pending.method === "thread/start" && pending.creationLocation);
        if (thread?.id && creating.length && !replayingEarlyStart) {
          for (const pending of creating) (pending.earlyStarted ??= []).push(message);
          return;
        }
        if (thread?.id) await this.resolveTranscriptThreadContext(thread, true, signal);
      }
      signal.throwIfAborted();
      const compactionParams = asRecord(message.params);
      const compactionThread = asString(compactionParams?.threadId);
      const compactionTurn = asRecord(compactionParams?.turn);
      const compactionTurnId = asString(compactionParams?.turnId) ?? asString(compactionTurn?.id);
      let compaction = compactionThread && compactionTurnId
        ? message.method === "turn/started"
          ? this.compactionCompletion.started(compactionThread, compactionTurnId)
          : this.compactionCompletion.scope(compactionThread, compactionTurnId)
        : null;
      if (!compaction && compactionThread && compactionTurnId && this.readSqliteCompactionExecution) {
        const nativeLocation = this.transcriptThreadContexts.get(compactionThread)?.nativeLocation;
        if (nativeLocation) {
          compaction = await this.readSqliteCompactionExecution({
            nativeLocation,
            nativeThreadId: compactionThread,
            nativeTurnId: compactionTurnId,
          });
        }
      }
      if (compaction && compactionThread && compactionTurnId) {
        if (message.method === "turn/started") {
          const nativeLocation = this.transcriptThreadContexts.get(compactionThread)?.nativeLocation;
          if (nativeLocation) {
            await this.persistTranscript(() => this.recordWorkbenchTranscript([{
              kind: "contextCompaction",
              itemId: compaction.itemId,
              threadId: compaction.threadId,
              turnId: compaction.turnId,
              phase: "started",
              observedAt: Date.now(),
              reference: null,
              execution: {
                harnessId: "codex",
                nativeLocation,
                nativeThreadId: NativeThreadIdSchema.parse(compactionThread),
                nativeTurnId: NativeTurnIdSchema.parse(compactionTurnId),
              },
            }], { source: "provider" }), signal);
          }
        } else if (message.method === "item/completed"
          && asRecord(compactionParams?.item)?.type === "contextCompaction") {
          await this.persistTranscript(() => this.recordWorkbenchTranscript([{
            kind: "contextCompaction",
            itemId: compaction.itemId,
            threadId: compaction.threadId,
            turnId: compaction.turnId,
            phase: "completed",
            observedAt: Date.now(),
            reference: null,
          }], { source: "provider" }), signal);
          this.compactionCompletion.completed(compactionThread, compactionTurnId);
        } else if (message.method === "turn/completed") {
          if (compactionTurn?.status === "completed") {
            this.compactionCompletion.settled(compactionThread, compactionTurnId);
          } else {
            this.compactionCompletion.failed(
              compactionThread,
              new Error("Native compaction was interrupted or failed."),
              compactionTurnId,
            );
          }
        }
        return;
      }
      let syntheticFileChangeNotification: Extract<ServerNotification, { method: "item/completed" }> | null = null;
      let failedPatch: { threadId: string; turnId: string; item: WorkbenchFileChangeItem } | null = null;
      // Analysis starts once this notification's own capture is queued, so it reads the recorded failure.
      const analyseFailedPatchAfterCapture = () => {
        if (!failedPatch) return;
        const { threadId, turnId, item } = failedPatch;
        this.trackBackground(this.analyseFailedPatch(threadId, turnId, item, this.settledTranscriptLane(threadId))
          .catch((failure) => codexFailure("patch findings", sanitizeTranscriptErrorMessage(failure))));
      };
      if (message.method === "turn/started") {
        const threadId = asString(asRecord(message.params)?.threadId)?.trim();
        const turnId = asString(asRecord(message.params)?.turnId)
          ?? asString(asRecord(asRecord(message.params)?.turn)?.id);
        if (threadId) this.unmaterializedThreadIds.delete(threadId);
        if (threadId && turnId) this.rememberTranscriptActiveTurn(threadId, turnId);
      }
      if (message.method === "item/started" || message.method === "item/completed") {
        this.fileChanges.recordTurnCursor(message.params);
        const params = asRecord(message.params);
        const item = params?.item as WorkbenchFileChangeItem | undefined;
        const threadId = asString(params?.threadId);
        const turnId = asString(params?.turnId);
        if (message.method === "item/completed" && item?.type === "fileChange" && item.status === "failed" && threadId && turnId) {
          const remembered = this.fileChanges.get(threadId, turnId, item.id)?.item ?? item;
          const recovering = [...this.pendingResponses.values()].some((pending) => (
            pending.toolContext?.threadId === threadId
            && pending.toolContext.turnId === turnId && pending.toolContext.patch?.itemId === item.id
          ));
          if (!recovering && !remembered.workbenchPolicy && !remembered.workbenchFailureKind
            && !remembered.changes.some((change) => change.workbenchAnalysis)) {
            failedPatch = { threadId, turnId, item: remembered };
          }
        }
      }
      if (message.method === "turn/completed") {
        const turnId = asString(asRecord(message.params)?.turnId)
          ?? asString(asRecord(asRecord(message.params)?.turn)?.id);
        if (turnId) this.transcriptActiveTurns.delete(turnId);
        const threadId = asString(asRecord(message.params)?.threadId);
        for (const [key, pending] of this.pendingApprovals) {
          // Shown approvals end through serverRequest/resolved; automatic refusals end with their turn.
          if (pending.feedback && pending.threadId === threadId && pending.turnId === turnId) this.pendingApprovals.delete(key);
        }
        for (const pending of this.pendingResponses.values()) {
          const context = pending.toolContext;
          if (context?.threadId === threadId && context.turnId === turnId && context.approvalId !== undefined) {
            context.approvalId = null;
          }
        }
        this.fileChanges.clearTurnCursor(message.params);
      }
      if (message.method === "serverRequest/resolved") {
        this.handleServerRequestResolved(message.params);
      }
      if (message.method === "hook/completed") {
        const marker = readWorkbenchFileChangeFailureMarker(message.params);
        if (marker && this.fileChanges.recordFailure(marker)) {
          syntheticFileChangeNotification = {
            method: "item/completed",
            params: {
              completedAtMs: Date.now(),
              item: marker.item,
              threadId: marker.threadId,
              turnId: marker.turnId,
            },
          };
        }
      }
      if (this.identities) {
        const params = asRecord(message.params);
        const threadId = asString(params?.threadId);
        if (threadId && typeof params?.turnId === "string") {
          const native = this.identities.threads.knownNativeBinding("codex", NativeThreadIdSchema.parse(threadId));
          await this.persistTranscript(() => admitProviderNotifications(this.identities!, native, [message as ServerNotification]), signal);
        }
        if (syntheticFileChangeNotification) {
          const native = this.identities.threads.knownNativeBinding("codex", NativeThreadIdSchema.parse(syntheticFileChangeNotification.params.threadId));
          await this.persistTranscript(() => admitProviderNotifications(this.identities!, native, [syntheticFileChangeNotification!]), signal);
        }
      }
      if (this.identities && ["thread/started", "turn/started", "turn/completed", "item/started", "item/completed"].includes(message.method!)) {
        const observations = await this.createSqliteProviderNotificationObservations(message);
        await this.persistTranscript(() => admitNativeTranscriptObservations(this.identities!, observations), signal);
      }
      if (this.identities && syntheticFileChangeNotification) {
        const observations = await this.createSqliteProviderNotificationObservations(syntheticFileChangeNotification);
        await this.persistTranscript(() => admitNativeTranscriptObservations(this.identities!, observations), signal);
      }
      signal.throwIfAborted();
      if (compactionThread && message.method === "error" && compactionParams?.willRetry !== true) {
        this.compactionCompletion.failed(
          compactionThread,
          new Error("Native compaction failed."),
          compactionTurnId ?? undefined,
        );
      }
      this.publishNativeNotification(message);
      if (syntheticFileChangeNotification) this.publishNativeNotification(syntheticFileChangeNotification);
      const textField = TRANSCRIPT_TEXT_NOTIFICATIONS[message.method!];
      if ((textField || message.method === "item/fileChange/patchUpdated") && this.onTranscriptLiveUpdate) {
        const nativeThreadId = asString(asRecord(message.params)?.threadId);
        const mapped = this.identities && nativeThreadId
          ? mapProviderNotification(this.identities,
            this.identities.threads.knownNativeBinding("codex", NativeThreadIdSchema.parse(nativeThreadId)),
            message as ServerNotification)
          : message;
        const params = asRecord(mapped.params);
        const threadId = asString(params?.threadId);
        const turnId = asString(params?.turnId);
        const itemId = asString(params?.itemId);
        if (threadId && turnId && itemId) {
          if (mapped.method === "item/fileChange/patchUpdated") {
            const changes = (mapped as Extract<ServerNotification, { method: "item/fileChange/patchUpdated" }>).params.changes;
            const update: TranscriptLiveUpdate = { kind: "patch", threadId, turnId, itemId, changes };
            void this.captureTranscript(nativeThreadId, "live-patch", async () => { this.onTranscriptLiveUpdate?.(update); });
          } else if (textField) {
            const text = asString(params?.delta);
            const index = textField.index ? asNumber(params?.[textField.index]) : null;
            if (text !== null) {
              const update: TranscriptLiveUpdate = { kind: "text", threadId, turnId, itemId, text, index, field: textField.field, append: true };
              void this.captureTranscript(nativeThreadId, `live-text:${message.method}`, async () => { this.onTranscriptLiveUpdate?.(update); });
            }
          }
        }
      }
      if (!shouldRecordDurableTranscriptNotification(message.method)) {
        analyseFailedPatchAfterCapture();
        return;
      }

      const settingsThreadId = message.method === "thread/settings/updated"
        ? asString(asRecord(message.params)?.threadId) : null;
      // Completion may clear the live map before this event reaches the recording queue.
      const settingsTurnId = settingsThreadId
        ? [...this.transcriptActiveTurns].find(([, threadId]) => threadId === settingsThreadId)?.[0]
        : undefined;
      const threadId = asString(asRecord(message.params)?.threadId)
        ?? asString(asRecord(asRecord(message.params)?.thread)?.id);
      void this.captureTranscript(threadId, `upstream-notification:${message.method}`, async () => {
        const normalisedMessage = threadId
          ? (await this.persistTranscript(() => externalizeCodexTranscriptInlineImages(message, { assets: this.transcriptAssets, threadId }))).value
          : message;
        const providerObservations = await this.createSqliteProviderNotificationObservations(normalisedMessage, settingsTurnId);
        if (syntheticFileChangeNotification) {
          providerObservations.push(
            ...await this.createSqliteProviderNotificationObservations(syntheticFileChangeNotification),
          );
        }
        const steerSettlements = this.settleTranscriptSteerNotification(message);
        await this.persistTranscript(() => this.recordTranscript([
          ...providerObservations,
          ...steerSettlements.map((entry) => ({
              kind: "steer" as const,
              entry: nativeTranscriptEntry(entry),
              observedAt: entry.resolvedAt!,
            })),
        ], { source: steerSettlements.length ? "workbench" : "provider" }));
      }, {
        prepare: this.sqliteTranscriptEnabled && !this.identities && message.method === "thread/started"
          ? async signal => {
            const thread = asRecord(message.params)?.thread as Thread | undefined;
            if (thread?.id) await this.resolveTranscriptThreadContext(thread, true, signal);
          }
          : undefined,
      });
      analyseFailedPatchAfterCapture();
    }
  }

  private handleServerRequestResolved(params: unknown) {
    const record = asRecord(params);
    const threadId = asString(record?.threadId);
    const requestId = record?.requestId;
    if (!threadId || (typeof requestId !== "number" && typeof requestId !== "string")) {
      return;
    }

    const requestKey = String(requestId);
    for (const pending of this.pendingResponses.values()) {
      const context = pending.toolContext;
      if (context?.threadId === threadId && String(context.approvalId) === requestKey) {
        context.approvalId = null;
      }
    }
    const approval = this.pendingApprovals.get(requestKey);
    if (approval?.threadId === threadId) {
      this.pendingApprovals.delete(requestKey);
      this.approvals.close(requestKey);
      return;
    }
    const pendingRequest = this.pendingUserInputRequests.get(requestKey);
    if (pendingRequest?.threadId === threadId) this.pendingUserInputRequests.delete(requestKey);
  }

  private logTranscriptInstrumentation() {
    const timestamp = Date.now();
    const diagnostic = createCodexTranscriptDiagnostic({
      lastLoggedAt: this.transcriptLastLogAt,
      memory: () => process.memoryUsage(),
      now: timestamp,
      // Task ids only grow, so the first remaining entry is the oldest.
      pending: { count: this.transcriptPendingTasks.size, oldest: this.transcriptPendingTasks.values().next().value },
    });
    if (!diagnostic) return;
    this.transcriptLastLogAt = diagnostic.loggedAt;
    codexFailure("transcript", diagnostic.message);
  }

  private captureTranscriptClientRequest(
    request: JsonRpcRequest,
    options: { propagateFailure?: boolean } = {},
  ) {
    return this.captureTranscript(asString(asRecord(request.params)?.threadId), "client-request", async () => {
      const admittedSteer = createSteerHistoryEntryFromRequest(request);
      if (admittedSteer) {
        this.transcriptSteers.set(
          transcriptSteerKey(admittedSteer.threadId, admittedSteer.entryKey),
          admittedSteer,
        );
      }
      await this.persistTranscript(() => this.recordTranscript(admittedSteer
          ? [{ kind: "steer", entry: nativeTranscriptEntry(admittedSteer), observedAt: admittedSteer.attemptedAt }]
          : [], { source: "workbench" }));
    }, options);
  }

  private captureTranscriptSteerFailure(request: JsonRpcRequest, errorMessage: string) {
    return this.captureTranscript(asString(asRecord(request.params)?.threadId), "client-request-failure:turn/steer", async () => {
      const requestedSteer = readSteerHistoryRequest(request);
      const key = requestedSteer?.entryKey
        ? transcriptSteerKey(requestedSteer.threadId, requestedSteer.entryKey)
        : null;
      const admittedSteer = key ? this.transcriptSteers.get(key) : null;
      const settledSteer = admittedSteer
        ? updateSteerEntryStatus(admittedSteer, "failed", Date.now(), { error: errorMessage })
        : null;
      await this.persistTranscript(() => this.recordTranscript(settledSteer
          ? [{ kind: "steer", entry: nativeTranscriptEntry(settledSteer), observedAt: settledSteer.resolvedAt! }]
          : [], { source: "workbench" }));
      if (key && settledSteer) this.transcriptSteers.delete(key);
    });
  }

  /** Queue one capture on its native thread's lane (`null` for thread-less facts). */
  private async captureTranscript(
    threadId: string | null,
    label: string,
    task: () => Promise<unknown>,
    options: {
      propagateFailure?: boolean;
      requireSqlite?: boolean;
      prepare?: (signal: AbortSignal) => Promise<void>;
    } = {},
  ) {
    const signal = this.generation.signal;
    const taskId = this.nextTranscriptTaskId;
    this.nextTranscriptTaskId += 1;
    this.transcriptPendingTasks.set(taskId, { label, startedAt: Date.now() });
    const lane = threadId ?? "";
    const transcriptTask = (this.transcriptLanes.get(lane) ?? Promise.resolve())
      .then(async () => {
        try {
          if (options.prepare) {
            signal.throwIfAborted();
            let onAbort!: () => void;
            const cancelled = new Promise<never>((_resolve, reject) => {
              onAbort = () => reject(signal.reason);
              signal.addEventListener("abort", onAbort, { once: true });
            });
            try {
              await Promise.race([options.prepare(signal), cancelled]);
              signal.throwIfAborted();
            } finally {
              signal.removeEventListener("abort", onAbort);
            }
          }
          await this.persistTranscript(task);
        } catch (error) {
          if (options.prepare && error === signal.reason) {
            if (options.requireSqlite || options.propagateFailure) throw error;
            return;
          }
          const reportFailure = !(error instanceof CodexTranscriptSqliteRecordingFailure)
            || !this.transcriptSqliteFailureReported;
          if (error instanceof CodexTranscriptSqliteRecordingFailure) {
            this.transcriptSqliteFailureReported = true;
          }
          if (reportFailure) {
            let cause = error;
            for (let depth = 0; depth < 4 && cause instanceof Error && cause.cause instanceof Error; depth++) {
              cause = cause.cause;
            }
            codexFailure(`capture ${label.slice(0, 200)}`,
              `${sanitizeTranscriptErrorMessage(error).slice(0, 500)}${cause !== error ? `\ncause: ${sanitizeTranscriptErrorMessage(cause).slice(0, 500)}` : ""}`);
          }
          if (options.requireSqlite || (options.propagateFailure && !(error instanceof CodexTranscriptSqliteRecordingFailure))) {
            throw error;
          }
        }
      });
    const tail = transcriptTask.catch(() => undefined);
    this.transcriptLanes.set(lane, tail);
    // An idle lane drops out so finished threads leave nothing behind.
    void tail.then(() => { if (this.transcriptLanes.get(lane) === tail) this.transcriptLanes.delete(lane); });
    this.transcriptTasks.add(transcriptTask);
    this.logTranscriptInstrumentation();
    try {
      await transcriptTask;
    } finally {
      this.transcriptTasks.delete(transcriptTask);
      this.transcriptPendingTasks.delete(taskId);
    }
  }

  private handleUpstreamQuestionnaireRequest(
    request: Extract<ServerRequest, { method: "item/tool/requestUserInput" }>,
  ) {
    const requestKey = String(request.id);
    const normalizedRequest = normalizeQuestionnaireRequest(request.params, requestKey);
    this.pendingUserInputRequests.set(requestKey, {
      kind: "questionnaire",
      itemId: request.params.itemId?.trim() || null,
      request: normalizedRequest,
      requestKey,
      threadId: request.params.threadId,
      turnId: request.params.turnId,
      upstreamRequestId: request.id,
    });
    this.publishNativeNotification({
      method: "questionnaire/requested",
      params: {
        itemId: request.params.itemId?.trim() || null,
        request: normalizedRequest,
        requestKey,
        threadId: request.params.threadId,
        turnId: request.params.turnId,
      },
    });
  }

  private handleUpstreamCommandExecutionApprovalRequest(
    request: Extract<ServerRequest, { method: "item/commandExecution/requestApproval" }>,
  ) {
    this.acceptUpstreamApproval({
      kind: "commandExecutionApproval", params: request.params, itemId: request.params.itemId,
      requestKey: String(request.id), threadId: request.params.threadId, turnId: request.params.turnId,
      upstreamRequestId: request.id,
    });
  }

  private acceptUpstreamApproval(pending: PendingCodexApproval) {
    this.pendingApprovals.set(pending.requestKey, pending);
    this.openApproval(pending);
  }

  private openApproval(pending: PendingCodexApproval) {
    void this.approvals.open({
      threadId: NativeThreadIdSchema.parse(pending.threadId), turnId: pending.turnId, itemId: pending.itemId,
      requestKey: pending.requestKey, subject: toApprovalSubject(pending, this.fileChanges),
    }).then(result => {
      if (result.kind === "decided" && this.pendingApprovals.get(pending.requestKey) === pending) {
        this.applyApprovalDecision(pending, result.decision);
      }
    }, error => {
      if (this.pendingApprovals.get(pending.requestKey) !== pending) return;
      // Nobody can see this request, so fail closed rather than leaving the turn waiting forever.
      logProcess({ source: "CODEX", subject: "approval display", status: "failed", detail: "declining it", error: sanitizeTranscriptErrorMessage(error) });
      this.applyApprovalDecision(pending, { kind: "decline" });
    });
  }

  /** Carry the Workbench owner's decision to the upstream request; false when it is no longer pending. */
  deliverApproval(threadId: NativeThreadId, requestKey: string, decision: WorkbenchApprovalDecision) {
    const pending = this.pendingApprovals.get(requestKey);
    if (!pending || pending.threadId !== threadId || pending.feedback) return false;
    this.applyApprovalDecision(pending, decision);
    return true;
  }

  private applyApprovalDecision(pending: PendingCodexApproval, decision: WorkbenchApprovalDecision) {
    if (decision.kind === "decline" && decision.feedback && pending.kind === "commandExecutionApproval") {
      // The model sees why; the upstream approval declines once that feedback settles.
      pending.feedback = true;
      void this.queueToolContext({
        threadId: pending.threadId, turnId: pending.params.turnId,
        approvalId: pending.upstreamRequestId, approvalRequestKey: pending.requestKey,
        item: { id: randomUUID(), type: "functionCallOutput", name: "command_approval", namespace: "workbench", output: decision.feedback },
      }).catch(error => codexFailure("command approval", sanitizeTranscriptErrorMessage(error)));
      return;
    }
    this.pendingApprovals.delete(pending.requestKey);
    this.send({ id: pending.upstreamRequestId, result: this.buildApprovalResponse(pending, toApprovalDecisionChoice(decision)) });
  }

  private handleUpstreamFileChangeApprovalRequest(
    request: Extract<ServerRequest, { method: "item/fileChange/requestApproval" }>,
  ) {
    if (request.params.reason === "command failed; retry without sandbox?" && !request.params.grantRoot) {
      const { threadId, turnId, itemId } = request.params;
      void this.queueToolContext({
        threadId, turnId,
        item: { id: randomUUID(), type: "functionCallOutput", name: "patch_recovery", namespace: "workbench", output: "" },
        approvalId: request.id,
        patch: { itemId },
      });
      return;
    }
    this.acceptUpstreamApproval({
      kind: "fileChangeApproval", params: request.params, itemId: request.params.itemId,
      requestKey: String(request.id), threadId: request.params.threadId, turnId: request.params.turnId,
      upstreamRequestId: request.id,
    });
  }

  private handleUpstreamPermissionsApprovalRequest(
    request: Extract<ServerRequest, { method: "item/permissions/requestApproval" }>,
  ) {
    this.acceptUpstreamApproval({
      kind: "permissionsApproval", params: request.params, itemId: request.params.itemId,
      requestKey: String(request.id), threadId: request.params.threadId, turnId: request.params.turnId,
      upstreamRequestId: request.id,
    });
  }

  private handleUpstreamApplyPatchApprovalRequest(
    request: Extract<ServerRequest, { method: "applyPatchApproval" }>,
  ) {
    this.acceptUpstreamApproval({
      kind: "applyPatchApproval", params: request.params, itemId: request.params.callId,
      requestKey: String(request.id), threadId: request.params.conversationId, turnId: null,
      upstreamRequestId: request.id,
    });
  }

  private handleUpstreamExecCommandApprovalRequest(
    request: Extract<ServerRequest, { method: "execCommandApproval" }>,
  ) {
    this.acceptUpstreamApproval({
      kind: "execCommandApproval", params: request.params, itemId: request.params.callId,
      requestKey: String(request.id), threadId: request.params.conversationId, turnId: null,
      upstreamRequestId: request.id,
    });
  }

  private async listPendingQuestionnaires() {
    return {
      data: [
        ...Array.from(this.pendingUserInputRequests.values())
          .map((pendingRequest) => ({
          itemId: pendingRequest.itemId,
          request: pendingRequest.request,
          requestKey: pendingRequest.requestKey,
          threadId: pendingRequest.threadId,
          turnId: pendingRequest.turnId,
        })),
        ...(await this.questionnaires.list()).data,
      ],
    };
  }

  canDeliverQuestionnaire(threadId: NativeThreadId, requestKey: string) {
    const pending = this.pendingUserInputRequests.get(requestKey);
    return Boolean(pending && pending.threadId === threadId);
  }

  private async listQuestionnaireHistory(params: unknown) {
    const record = asRecord(params);
    const threadId = asString(record?.threadId)?.trim() ?? "";
    if (!threadId) {
      throw new Error("Missing questionnaire/history/list thread id.");
    }

    return {
      data: (await this.requireSqliteReader().history(threadId)).questionnaireEntries,
    };
  }

  private async recordQuestionnaireHistory(params: unknown) {
    const parsed = WorkbenchQuestionnaireHistoryEntrySchema.safeParse(params);
    if (!parsed.success) {
      throw new Error("Invalid questionnaire/history/record params.");
    }

    return await this.settleQuestionnaireHistoryEntry({
      ...parsed.data,
      insertAfterItemId: parsed.data.insertAfterItemId ?? null,
      insertAfterItemIndex: parsed.data.insertAfterItemIndex ?? null,
      itemId: parsed.data.itemId ?? null,
    });
  }

  private async settleQuestionnaireHistoryEntry(historyEntry: WorkbenchQuestionnaireHistoryEntry) {
    let warning: string | null = null;
    await this.captureTranscript(historyEntry.threadId, "workbench-questionnaire-settlement", async () => {
      try {
        await this.persistTranscript(() => this.recordTranscript([{
            kind: "questionnaire",
            entry: nativeTranscriptEntry(historyEntry),
            observedAt: historyEntry.resolvedAt,
          }], { source: "workbench" }));
      } catch (error) {
        if (error instanceof CodexTranscriptSqliteRecordingFailure) {
          warning = "Your response was sent, but Workbench could not save it to SQLite transcript history.";
        }
        throw error;
      }
    });
    return warning ? { ok: true, warning } : { ok: true };
  }

  private async listSteerHistory(params: unknown) {
    const record = asRecord(params);
    const threadId = asString(record?.threadId)?.trim() ?? "";
    if (!threadId) {
      throw new Error("Missing steer/history/list thread id.");
    }

    return {
      data: (await this.requireSqliteReader().history(threadId)).steerEntries,
    };
  }

  private async listBrowseResultEntries(params: unknown) {
    const record = asRecord(params);
    const threadId = asString(record?.threadId)?.trim() ?? "";
    if (!threadId) {
      throw new Error("Missing browse/result/list thread id.");
    }

    return {
      data: (await this.requireSqliteReader().history(threadId)).browseResultEntries,
    };
  }

  private async readThreadContext(message: JsonRpcRequest, signal = this.generation.signal): Promise<CodexThreadContextReadResponse> {
    signal.throwIfAborted();
    const record = asRecord(message.params);
    const threadId = asString(record?.threadId)?.trim() ?? "";
    if (!threadId) {
      throw new Error("Missing thread/context/read thread id.");
    }

    const hydration = readThreadHydration(message);
    const isSubagentBackgroundRead = record?.workbenchReadScope === "subagentBackground";
    const isThreadRecallRead = record?.workbenchReadScope === "threadRecall";
    const { workbenchReadScope: _workbenchReadScope, ...upstreamParams } = record ?? {};
    if (isThreadRecallRead) {
      const preflightRequest: JsonRpcRequest = {
        method: "thread/read",
        params: {
          ...upstreamParams,
          includeTurns: false,
          threadId,
        },
      };
      const preflightDispatch = await this.dispatchRequest(preflightRequest, { signal });
      const preflightResponse = await preflightDispatch.response;
      signal.throwIfAborted();
      if (preflightResponse.error) throw new Error(preflightResponse.error.message);
      const preflightThread = asRecord(asRecord(preflightResponse.result)?.thread);
      const threadCwd = asString(preflightThread?.cwd)?.trim() ?? "";
      if (!threadCwd) throw new Error("Thread Recall preflight did not receive a readable thread CWD.");
      await this.resolveProjectFromCwd(threadCwd, { endpointName: "Thread Recall" });
      signal.throwIfAborted();
    }
    const readParams = {
      ...upstreamParams,
      includeTurns: false,
      threadId,
    };
    const readRequest: JsonRpcRequest = {
      method: "thread/read",
      params: readParams,
      ...(readParams.includeTurns === false && hydration !== null
        ? { [WORKBENCH_REQUEST_SOURCE_FIELD]: "autoRefresh" as const }
        : {}),
    };
    const dispatch = await this.dispatchRequest(readRequest, { signal });
    const upstreamReadResponse = await dispatch.response;
    signal.throwIfAborted();
    if (upstreamReadResponse.error) throw new Error(upstreamReadResponse.error.message);
    const metadata = asRecord(upstreamReadResponse.result)?.thread as Thread | undefined;
    if (!metadata?.id) throw new Error("Codex metadata read returned no thread.");
    const context = await this.readSqliteThreadContext(metadata, hydration, signal, isSubagentBackgroundRead);
    if (isSubagentBackgroundRead || (requestsHydratedTurnContextEntries(message) && hydration?.mode !== "legacyFull")) return context;
    const { questionnaireEntries, steerEntries, browseResultEntries } = await this.requireSqliteReader().history(metadata.id);
    signal.throwIfAborted();
    return { thread: context.thread, questionnaireEntries, steerEntries, browseResultEntries };
  }

  private requireSqliteReader() {
    if (!this.sqliteReader) throw new Error("Codex SQLite transcript reader is not configured.");
    return this.sqliteReader;
  }

  private async readSqliteThreadContext(
    metadata: Thread,
    hydration: WorkbenchThreadHydrationRequest | null,
    signal: AbortSignal,
    background: boolean,
  ): Promise<CodexThreadContextReadResponse> {
    const reader = this.requireSqliteReader();
    const identityContext = await this.resolveTranscriptThreadContext(metadata, true, signal);
    await this.settledTranscriptLane(metadata.id);
    signal.throwIfAborted();
    const canonicalMetadata = this.identities
      ? mapProviderThread(this.identities, { harness: "codex", nativeLocation: identityContext.nativeLocation }, metadata)
      : metadata;
    let catalog = await reader.catalog(metadata.id);
    let context = await reader.read(canonicalMetadata, hydration);
    if (background && !context && catalog) context = reader.project(canonicalMetadata, catalog);
    if (hydration && hydration.mode !== "legacyFull") {
      const nativeId = (id: string) => catalog?.turns.find(turn => turn.id === id)?.native_turn_id ?? id;
      const projected = catalog ? reader.project(canonicalMetadata, catalog) : null;
      const history = (projected?.thread as (Thread & { workbenchTurnHistory?: WorkbenchThreadTurnHistoryEntry[] }) | undefined)?.workbenchTurnHistory ?? [];
      const hydrated = Object.assign({
        ...metadata,
        turns: context?.thread.turns.map(turn => ({ ...turn, id: nativeId(turn.id) })) ?? [],
      }, { workbenchTurnHistory: history.map(entry => ({ ...entry, turnId: nativeId(entry.turnId) })) });
      const store = this.createThreadWindowStore();
      const loader = new CodexThreadWindowLoader(request => this.dispatchManagedProviderRequest({
        ...request, [WORKBENCH_REQUEST_SOURCE_FIELD]: "autoRefresh",
      }, signal), (threadId, turnId) => this.isCompactionExecution(threadId, turnId));
      const window = await loader.ensureWindow(store, { ...metadata, turns: metadata.turns.map(turn => toThreadTurn(turn)) }, hydrated,
        hydration.mode === "previous" ? { ...hydration, beforeTurnId: nativeId(hydration.beforeTurnId) } : hydration,
        { recoveryOnly: background });
      signal.throwIfAborted();
      if (window) {
        await store.recordWindow(window.recording);
        context = await reader.read(canonicalMetadata, hydration);
      }
    } else if (!context) {
      await this.readSqliteThreadContext(metadata, { mode: "latest" }, signal, background);
      const completeCatalog = await reader.catalog(metadata.id);
      const turns = completeCatalog?.turns ?? [];
      const materialized = new Set(await this.readSqliteTranscriptMaterializedTurnIds(metadata.id, turns.map(turn => turn.id)));
      for (let index = turns.length - 2; index >= 0; index--) {
        if (materialized.has(turns[index]!.id)) continue;
        await this.readSqliteThreadContext(metadata, { mode: "previous", beforeTurnId: turns[index + 1]!.id }, signal, background);
      }
      context = await reader.read(canonicalMetadata, hydration);
    }
    signal.throwIfAborted();
    if (!context) throw new Error("The requested SQL transcript window is not available.");
    return background ? { thread: context.thread, questionnaireEntries: [], steerEntries: [], browseResultEntries: [] } : context;
  }

  private async materializeThreadRecallTurn(params: unknown) {
    const record = asRecord(params);
    const threadId = asString(record?.threadId)?.trim() ?? "";
    const turnIdValue = record?.turnId;
    const turnId = turnIdValue === null ? null : asString(turnIdValue)?.trim() ?? "";
    if (!threadId || (turnIdValue !== null && !turnId)) {
      throw new Error("Thread Recall materialisation requires a thread id and optional turn id.");
    }
    return await this.materializeSqliteTranscriptWindow({
      threadId,
      turnIds: turnId ? [turnId] : null,
    });
  }

  private async materializeSqliteTranscriptWindow({
    threadId,
    turnIds,
  }: {
    threadId: string;
    turnIds: readonly string[] | null;
  }) {
    // Settle transcript facts admitted before this request before classifying turns as historical gaps.
    await this.settledTranscriptLane(await this.transcriptLaneFor(threadId));
    const requestedTurnIds = turnIds ? [...new Set(turnIds)] : null;
    const materializedTurnIds = requestedTurnIds
      ? new Set(await this.readSqliteTranscriptMaterializedTurnIds(threadId, requestedTurnIds))
      : new Set<string>();
    const missingTurnIds = requestedTurnIds?.filter((turnId) => !materializedTurnIds.has(turnId)) ?? null;
    if (missingTurnIds?.length === 0) {
      return { materializedTurnIds: requestedTurnIds ?? [], threadId };
    }
    if (this.sqliteReader) {
      const signal = this.generation.signal;
      let catalog = await this.sqliteReader.catalog(threadId);
      if (requestedTurnIds === null && catalog) return { materializedTurnIds: [], threadId };
      const identity = await this.identities?.threads.resolve({ threadId: ThreadReferenceSchema.parse(threadId), harness: "codex" });
      const nativeThreadId = identity?.bindings.find(binding => binding.harness === "codex")?.nativeThreadId ?? threadId;
      const response = await this.dispatchManagedProviderRequest({
        method: "thread/read", params: { threadId: nativeThreadId, includeTurns: false },
        [WORKBENCH_REQUEST_SOURCE_FIELD]: "autoRefresh",
      }, signal);
      if (response.error) throw new Error(response.error.message);
      const metadata = asRecord(response.result)?.thread as Thread | undefined;
      if (!metadata?.id) throw new Error("Codex metadata read returned no thread.");
      if (!catalog || missingTurnIds?.some(id => !catalog!.turns.some(turn => turn.id === id || turn.native_turn_id === id))) {
        await this.readSqliteThreadContext(metadata, { mode: "latest" }, signal, false);
        catalog = await this.sqliteReader.catalog(threadId);
      }
      for (const turnId of missingTurnIds ?? []) {
        const index = catalog?.turns.findIndex(turn => turn.id === turnId || turn.native_turn_id === turnId) ?? -1;
        const next = index >= 0 ? catalog?.turns[index + 1] : undefined;
        await this.readSqliteThreadContext(metadata, next
          ? { mode: "previous", beforeTurnId: next.id }
          : { mode: "latest" }, signal, false);
      }
      return { materializedTurnIds: requestedTurnIds
        ? await this.readSqliteTranscriptMaterializedTurnIds(threadId, requestedTurnIds) : [], threadId };
    }
    throw new Error("Codex SQLite transcript reader is not configured.");
  }

  private async readThreadPage(message: JsonRpcRequest, signal: AbortSignal): Promise<CodexThreadPageResponse> {
    const params = WorkbenchThreadPageReadParamsSchema.parse(message.params);
    const hydration: WorkbenchThreadHydrationRequest = params.cursor === null
      ? { mode: "latest" }
      : { beforeTurnId: params.cursor, mode: "previous" };
    const context = await this.readThreadContext({
      method: "thread/context/read",
      params: {
        includeTurns: false,
        ...(params.readScope ? { workbenchReadScope: params.readScope } : {}),
        threadId: params.threadId,
      },
      [WORKBENCH_THREAD_CONTEXT_ENTRIES_FIELD]: { mode: "hydratedTurns" },
      [WORKBENCH_THREAD_HYDRATION_FIELD]: hydration,
    }, signal);
    signal.throwIfAborted();
    const usage = params.cursor === null && params.readScope !== "subagentBackground"
      ? await this.readThreadContextUsage(params.threadId, signal)
      : undefined;
    signal.throwIfAborted();

    return {
      ...context,
      thread: { ...context.thread, turns: context.thread.turns.map(turn => toThreadTurn(turn)) },
      ...(usage ? { tokenUsage: usage.tokenUsage } : {}),
      nextCursor: readWorkbenchThreadPageNextCursor(context.thread),
    };
  }

  async settleRestartedResponses() {
    const reason = "Codex app-server restarted before the upstream response arrived.";
    const settlements = [...this.retiringResponses].map(async ([id, pending]) => {
      this.retiringResponses.delete(id);
      const response: JsonRpcResponse = { id, error: { code: -32000, message: reason } };
      if (pending.toolContext) {
        const toolContext = structuredClone(pending.toolContext);
        toolContext.approvalId = null;
        pending.resolve(await this.settleToolContext({ ...pending, toolContext }, response));
      } else {
        pending.reject(new Error(reason));
      }
    });
    await Promise.all(settlements);
  }

  async retireAfterHandoff(_options: CodexStdioBridgeReloadOptions = {}) {
    this.acceptingWork = false;
    if (this.transcriptInstrumentationTimer) clearInterval(this.transcriptInstrumentationTimer);
    this.transcriptInstrumentationTimer = null;
    await this.waitForIdle();
    this.pendingResponses.clear();
    this.pendingUserInputRequests.clear();
    // The successor holds these now; closing them here would retract its re-opened approvals.
    this.pendingApprovals.clear();
  }

  private async readThreadContextUsage(threadId: string, signal = this.generation.signal): Promise<ThreadContextUsageSnapshot | undefined> {
    if (!this.readSqliteContextUsage) return undefined;
    try {
      const stored = await this.readSqliteContextUsage(threadId);
      signal.throwIfAborted();
      return stored ?? undefined;
    } catch {
      signal.throwIfAborted();
      logProcess({ source: "CODEX", subject: "context usage restore", status: "failed", detail: "thread content remains available" });
      return undefined;
    }
  }

  private readQuestionnaireResponse(params: unknown) {
    const record = asRecord(params);
    const threadId = asString(record?.threadId);
    const requestKey = asString(record?.requestKey) ?? asString(record?.toolCallId);
    const turnId = asString(record?.turnId)?.trim() ?? null;
    const insertAfterItemId = asString(record?.insertAfterItemId)?.trim() ?? null;
    const insertAfterItemIndex = asNumber(record?.insertAfterItemIndex);
    const responseRecord = asRecord(record?.response);
    const answersRecord = asRecord(responseRecord?.answers);
    if (!threadId || !requestKey || !answersRecord) {
      return null;
    }

    const response: WorkbenchUserInputResponse = {
      answers: Object.fromEntries(Object.entries(answersRecord).map(([questionId, answerValue]) => {
        const answerRecord = asRecord(answerValue);
        const answers = Array.isArray(answerRecord?.answers)
          ? answerRecord.answers.filter((entry): entry is string => typeof entry === "string")
          : [];
        return [questionId, { answers }];
      })),
    };

    return {
      insertAfterItemId,
      insertAfterItemIndex,
      requestKey,
      response,
      threadId,
      turnId,
    };
  }

  private buildApprovalResponse(pendingRequest: PendingCodexApproval, decision: ApprovalDecisionChoice) {
    switch (pendingRequest.kind) {
      case "commandExecutionApproval":
        return {
          decision: toCommandExecutionApprovalDecision(decision),
        };
      case "fileChangeApproval":
        return {
          decision: toFileChangeApprovalDecision(decision),
        };
      case "permissionsApproval":
        return decision === "decline"
          ? {
            permissions: {},
            scope: "turn",
          }
          : {
            permissions: toGrantedPermissionProfile(pendingRequest.params.permissions),
            scope: decision === "allow-session" ? "session" : "turn",
          };
      case "applyPatchApproval":
      case "execCommandApproval":
        return {
          decision: toLegacyApprovalDecision(decision),
        };
    }
  }

  private async respondToQuestionnaire(params: unknown) {
    const resolvedResponse = this.readQuestionnaireResponse(params);
    if (!resolvedResponse) {
      throw new Error("Missing questionnaire/respond params.");
    }

    const workbenchQuestionnaire = await this.questionnaires.respond({
      requestKey: resolvedResponse.requestKey,
      response: resolvedResponse.response,
      threadId: NativeThreadIdSchema.parse(resolvedResponse.threadId),
    });
    if (workbenchQuestionnaire) {
      return await this.settleQuestionnaireHistoryEntry({
        insertAfterItemId: resolvedResponse.insertAfterItemId,
        insertAfterItemIndex: resolvedResponse.insertAfterItemIndex,
        itemId: workbenchQuestionnaire.itemId,
        request: workbenchQuestionnaire.request,
        requestKey: workbenchQuestionnaire.requestKey,
        resolvedAt: Date.now(),
        response: workbenchQuestionnaire.response,
        threadId: workbenchQuestionnaire.threadId,
        turnId: resolvedResponse.turnId ?? workbenchQuestionnaire.turnId ?? "",
      });
    }

    const pendingRequest = this.pendingUserInputRequests.get(resolvedResponse.requestKey);
    if (!pendingRequest || pendingRequest.threadId !== resolvedResponse.threadId) {
      throw new Error("That questionnaire is no longer pending.");
    }

    const historyEntry: WorkbenchQuestionnaireHistoryEntry = {
      insertAfterItemId: resolvedResponse.insertAfterItemId ?? pendingRequest.itemId,
      insertAfterItemIndex: resolvedResponse.insertAfterItemIndex,
      itemId: pendingRequest.itemId,
      request: pendingRequest.request,
      requestKey: pendingRequest.requestKey,
      resolvedAt: Date.now(),
      response: resolvedResponse.response,
      threadId: pendingRequest.threadId,
      turnId: resolvedResponse.turnId ?? pendingRequest.turnId ?? "",
    };

    await this.collectInputContext(NativeThreadIdSchema.parse(pendingRequest.threadId), "answer", this.generation.signal);
    if (this.pendingUserInputRequests.get(pendingRequest.requestKey) !== pendingRequest) throw new Error("That questionnaire is no longer pending.");
    this.send({
      id: pendingRequest.upstreamRequestId,
      result: toToolRequestUserInputResponse(resolvedResponse.response),
    });

    this.pendingUserInputRequests.delete(pendingRequest.requestKey);
    this.publishNativeNotification({
      method: "questionnaire/resolved",
      params: {
        requestKey: pendingRequest.requestKey,
        threadId: pendingRequest.threadId,
        answered: true,
      },
    });

    return await this.settleQuestionnaireHistoryEntry(historyEntry);
  }

  private createThreadWindowStore(recovery?: WorkbenchTranscriptRecordingContext["recovery"]): CodexThreadWindowStore {
    return {
      readProviderPreviousCursor: (threadId, beforeTurnId) => (
        this.readSqliteProviderCursor?.(threadId, beforeTurnId) ?? Promise.resolve(undefined)
      ),
      recordWindow: (recording) => {
        let context: CodexTranscriptThreadContext | undefined;
        const labelTurnId = recording.page?.turn.id
          ?? recording.catalog?.turns.at(-1)?.id
          ?? recording.settlement?.turnId
          ?? "empty";
        return this.captureTranscript(recording.thread.id, `provider-turn-window:${recording.thread.id}:${labelTurnId}`, async () => {
          if (recording.source === "workbench") {
            const observations = await this.requireSqliteReader().storedTurnSettlement(
              recording.thread.id, recording.settlement.turnId, recording.settlement.completedAt,
            );
            await this.persistTranscript(() => this.recordWorkbenchTranscript(observations, { source: "workbench" }));
            return;
          }
          const providerThread = (await externalizeCodexTranscriptInlineImages({
            ...recording.thread,
            turns: recording.catalog?.turns ?? (recording.page ? [recording.page.turn] : []),
          }, { assets: this.transcriptAssets, threadId: recording.thread.id })).value;
          const observations = this.createSqliteProviderWindowObservations(providerThread, context);
          const boundary = recording.page
            ? { turnId: recording.page.turn.id, cursor: recording.page.previousCursor }
            : recording.catalog?.boundary;
          if (boundary) observations.push({
            kind: "providerCursor", threadId: NativeThreadIdSchema.parse(recording.thread.id),
            turnId: NativeTurnIdSchema.parse(boundary.turnId), previousCursor: boundary.cursor,
          });
          await this.persistTranscript(() => this.recordTranscript(observations, { source: "provider", recovery }));
        }, {
          requireSqlite: this.sqliteReader !== undefined,
          prepare: this.sqliteTranscriptEnabled && recording.source === "provider"
            ? async signal => { context = await this.resolveTranscriptThreadContext(recording.thread, true, signal); }
            : undefined,
        });
      },
    };
  }

  private async handleManagedMessageAdmission(message: JsonRpcRequest): Promise<JsonRpcResponse> {
    const params = asRecord(message.params);
    const threadId = asString(params?.threadId)?.trim();
    const resumeRequest = asRecord(params?.resumeRequest) as JsonRpcRequest | null;
    const startRequest = asRecord(params?.startRequest) as JsonRpcRequest | null;
    const steerRequest = params?.steerRequest === undefined
      ? null
      : asRecord(params.steerRequest) as JsonRpcRequest | null;
    if (
      !threadId
      || resumeRequest?.method !== "thread/resume"
      || startRequest?.method !== "turn/start"
      || (steerRequest !== null && steerRequest.method !== "turn/steer")
      || asString(asRecord(resumeRequest.params)?.threadId)?.trim() !== threadId
      || asString(asRecord(startRequest.params)?.threadId)?.trim() !== threadId
    ) {
      return { id: message.id ?? null, error: { code: -32602, message: "A valid managed Codex message admission is required." } };
    }

    return await this.admitCodexTurn({
      requestId: message.id ?? null,
      resumeRequest,
      startRequest,
      steerRequest,
    });
  }

  private async compactThread(message: JsonRpcRequest, options: { signal?: AbortSignal } = {}): Promise<JsonRpcResponse> {
    const signal = options.signal ? AbortSignal.any([this.generation.signal, options.signal]) : this.generation.signal;
    const requestId = message.id ?? null;
    const threadId = asString(asRecord(message.params)?.threadId)?.trim();
    if (!threadId) return { id: requestId, error: { code: -32602, message: "Compaction requires a thread id." } };
    this.assertAcceptingWork();
    const read = await this.dispatchManagedProviderRequest({
      method: "thread/read", params: { threadId, includeTurns: false },
    }, signal);
    signal.throwIfAborted();
    if (read.error) return { id: requestId, error: read.error };
    const thread = asRecord(read.result)?.thread as ThreadReadResponse["thread"] | undefined;
    if (!thread || thread.id !== threadId) return { id: requestId, error: { code: -32000, message: "Unable to read the thread for compaction." } };
    if (isThreadStatusActive(thread.status)) return {
      id: requestId, error: { code: -32000, message: "Wait for the active turn to finish before compacting." },
    };
    if (thread.status.type === "notLoaded") {
      let resumeRequest = this.instructions.createThreadResume(
        { threadId, excludeTurns: true },
        { kind: "cwd", cwd: thread.cwd },
      );
      if (this.prepareThreadConfiguration) {
        ({ resumeRequest } = await this.prepareThreadConfiguration(thread, { resumeRequest }, signal));
        signal.throwIfAborted();
      }
      const resumed = await this.dispatchManagedProviderRequest(resumeRequest, signal);
      signal.throwIfAborted();
      if (resumed.error) return { id: requestId, error: resumed.error };
      const resumedThread = asRecord(resumed.result)?.thread as ThreadReadResponse["thread"] | undefined;
      if (resumedThread && isThreadStatusActive(resumedThread.status)) return {
        id: requestId, error: { code: -32000, message: "The thread became active before compaction. Wait for that turn to finish." },
      };
    }
    return await this.dispatchManagedProviderRequest(message, signal);
  }

  /**
   * Makes `cwd` the thread's working directory for later turns. Resume stays bridge-owned: a thread that is not loaded loads
   * at `cwd` with that folder's instructions, so its first turn there never starts from the folder it left.
   */
  private async relocateThread(message: JsonRpcRequest): Promise<JsonRpcResponse> {
    const signal = this.generation.signal;
    const requestId = message.id ?? null;
    const params = asRecord(message.params);
    const threadId = asString(params?.threadId)?.trim();
    const cwd = asString(params?.cwd)?.trim();
    if (!threadId || !cwd) return { id: requestId, error: { code: -32602, message: "Relocation requires a thread id and cwd." } };
    this.assertAcceptingWork();
    const read = await this.dispatchManagedProviderRequest({
      method: "thread/read", params: { threadId, includeTurns: false },
    }, signal);
    signal.throwIfAborted();
    if (read.error) return { id: requestId, error: read.error };
    const thread = asRecord(read.result)?.thread as ThreadReadResponse["thread"] | undefined;
    if (!thread || thread.id !== threadId) return { id: requestId, error: { code: -32000, message: "Unable to read the thread to move it." } };
    if (isThreadStatusActive(thread.status)) return {
      id: requestId, error: { code: -32000, message: "Wait for the active turn to finish before moving the thread." },
    };
    if (thread.status.type === "notLoaded") {
      let resumeRequest = this.instructions.createThreadResume({ threadId, excludeTurns: true, cwd }, { kind: "cwd", cwd });
      if (this.prepareThreadConfiguration) {
        ({ resumeRequest } = await this.prepareThreadConfiguration({ ...thread, cwd }, { resumeRequest }, signal));
        signal.throwIfAborted();
      }
      const resumed = await this.dispatchManagedProviderRequest(resumeRequest, signal);
      signal.throwIfAborted();
      if (resumed.error) return { id: requestId, error: resumed.error };
    }
    return await this.dispatchManagedProviderRequest({ id: requestId, method: "thread/settings/update", params: { threadId, cwd } }, signal);
  }

  private async admitCodexTurn({
    requestId,
    resumeRequest,
    startRequest,
    steerRequest,
  }: {
    requestId: number | string | null;
    resumeRequest: JsonRpcRequest;
    startRequest: JsonRpcRequest;
    steerRequest: JsonRpcRequest | null;
  }): Promise<JsonRpcResponse> {
    const signal = this.generation.signal;
    const threadId = asString(asRecord(startRequest.params)?.threadId)?.trim();
    if (!threadId) {
      return { id: requestId, error: { code: -32602, message: "Codex turn start requires a thread id." } };
    }
    this.assertAcceptingWork();
    const readResponse = await this.dispatchManagedProviderRequest({
      id: `workbench:admission-read:${String(requestId ?? Date.now())}`,
      method: "thread/read",
      params: { includeTurns: false, threadId },
    }, signal);
    signal.throwIfAborted();
    if (readResponse.error) return { id: requestId, error: readResponse.error };
    const readThread = asRecord(readResponse.result)?.thread as ThreadReadResponse["thread"] | undefined;
    if (!readThread || readThread.id !== threadId) return { id: requestId, error: { code: -32000, message: "Codex admission could not read the requested thread." } };
    if (isThreadStatusActive(readThread.status)) {
      const startParams = asRecord(startRequest.params);
      if (asRecord(startParams?.toolOutput)) {
        // Collaboration mode settings require the thread's profile model, which inactive admission would otherwise supply.
        if (startParams?.collaborationMode && this.prepareThreadConfiguration) {
          ({ startRequest } = await this.prepareThreadConfiguration(readThread, { resumeRequest, startRequest }, signal));
          signal.throwIfAborted();
        }
        return await this.dispatchFoldedToolOutput(requestId, startRequest);
      }
      let activeTurnId = this.readTranscriptActiveTurnId(threadId);
      if (!activeTurnId) {
        const activeTurnResponse = await this.dispatchManagedProviderRequest({
          id: `workbench:admission-active-turn:${String(requestId ?? Date.now())}`,
          method: "thread/turns/list",
          params: {
            itemsView: "notLoaded",
            limit: 1,
            sortDirection: "desc",
            threadId,
          },
        });
        signal.throwIfAborted();
        if (activeTurnResponse.error) return { id: requestId, error: activeTurnResponse.error };
        const activeTurns = asRecord(activeTurnResponse.result)?.data;
        if (!Array.isArray(activeTurns)) {
          return { id: requestId, error: { code: -32000, message: "Codex admission could not read the active turn." } };
        }
        const activeTurn = getCurrentInProgressTurn({ turns: activeTurns as Turn[] });
        if (!activeTurn) throw new Error(`Active Codex thread ${threadId} has no current in-progress turn.`);
        activeTurnId = activeTurn.id;
      }
      const steerResponse = await this.dispatchManagedMessageSteer(
        requestId,
        threadId,
        activeTurnId,
        startRequest,
        steerRequest,
      );
      if (!steerResponse.error || !steerRequest) return steerResponse;
      if (!steerResponse.error.message.toLowerCase().includes("no active turn to steer")) {
        return steerResponse;
      }
      const recoveryRead = await this.dispatchManagedProviderRequest({
        id: `workbench:admission-recovery-read:${String(requestId ?? Date.now())}`,
        method: "thread/read",
        params: { includeTurns: false, threadId },
      }, signal);
      signal.throwIfAborted();
      if (recoveryRead.error) return steerResponse;
      const recoveryThread = asRecord(recoveryRead.result)?.thread as ThreadReadResponse["thread"] | undefined;
      if (
        !recoveryThread
        || recoveryThread.id !== threadId
        || isThreadStatusActive(recoveryThread.status)
        || (
          recoveryThread.status.type !== "idle"
          && recoveryThread.status.type !== "notLoaded"
          && recoveryThread.status.type !== "systemError"
        )
      ) {
        return steerResponse;
      }
      return await this.admitKnownInactiveCodexTurn(
        requestId,
        recoveryThread,
        resumeRequest,
        startRequest,
        steerRequest,
        signal,
      );
    }
    if (
      readThread.status.type !== "idle"
      && readThread.status.type !== "notLoaded"
      && readThread.status.type !== "systemError"
    ) {
      return { id: requestId, error: { code: -32000, message: `The Codex thread is ${readThread.status.type}, not inactive.` } };
    }

    return await this.admitKnownInactiveCodexTurn(
      requestId,
      readThread,
      resumeRequest,
      startRequest,
      steerRequest,
      signal,
    );
  }

  private async admitKnownInactiveCodexTurn(
    requestId: number | string | null,
    thread: Thread,
    resumeRequest: JsonRpcRequest,
    startRequest: JsonRpcRequest,
    steerRequest: JsonRpcRequest | null,
    signal: AbortSignal,
  ) {
    const threadId = thread.id;
    if (this.withThreadAdmission) {
      return this.withThreadAdmission(thread, { resumeRequest, startRequest }, (requests) => (
        this.admitInactiveCodexTurn(requestId, threadId, requests.resumeRequest, requests.startRequest, steerRequest, signal)
      ), signal, this.unmaterializedThreadIds.has(threadId));
    }
    if (this.prepareThreadConfiguration) {
      ({ resumeRequest, startRequest } = await this.prepareThreadConfiguration(thread, { resumeRequest, startRequest }, signal));
      signal.throwIfAborted();
      this.assertAcceptingWork();
    }
    return (await this.admitInactiveCodexTurn(requestId, threadId, resumeRequest, startRequest, steerRequest, signal)).result;
  }

  private async admitInactiveCodexTurn(
    requestId: number | string | null,
    threadId: string,
    resumeRequest: JsonRpcRequest,
    startRequest: JsonRpcRequest,
    steerRequest: JsonRpcRequest | null,
    signal: AbortSignal,
  ): Promise<{ accepted: boolean; result: JsonRpcResponse }> {
    signal.throwIfAborted();
    const start = async () => {
      const result = await this.dispatchPreparedTurnStart(requestId, startRequest);
      return { accepted: !result.error && Boolean(asRecord(result.result)?.turn), result };
    };
    // Fresh threads still need stored configuration, but have no rollout to resume.
    if (this.unmaterializedThreadIds.has(threadId)) {
      return start();
    }
    const unsubscribeResponse = await this.dispatchManagedProviderRequest({
      id: `workbench:admission-unsubscribe:${String(requestId ?? Date.now())}`,
      method: "thread/unsubscribe",
      params: { threadId },
    });
    signal.throwIfAborted();
    if (unsubscribeResponse.error) return { accepted: false, result: { id: requestId, error: unsubscribeResponse.error } };

    const resumeResponse = await this.dispatchManagedProviderRequest({
      ...resumeRequest,
      id: `workbench:admission-resume:${String(requestId ?? Date.now())}`,
    });
    signal.throwIfAborted();
    if (resumeResponse.error) {
      return { accepted: false, result: { id: requestId, error: resumeResponse.error } };
    } else {
      const resumeResult = asRecord(resumeResponse.result) as ThreadResumeResponse | null;
      const resumedThread = resumeResult?.thread;
      if (!resumedThread) {
        return { accepted: false, result: { id: requestId, error: { code: -32000, message: "Codex admission received no resumed thread." } } };
      }
      const resumedTurns = resumeResult.initialTurnsPage?.data ?? resumedThread.turns;
      const resumedActiveTurn = this.readManagedActiveTurn(resumedThread, resumedTurns);
      if (resumedActiveTurn) {
        if (asRecord(asRecord(startRequest.params)?.toolOutput)) {
          return { accepted: false, result: await this.dispatchFoldedToolOutput(requestId, startRequest) };
        }
        return { accepted: false, result: await this.dispatchManagedMessageSteer(requestId, threadId, resumedActiveTurn.id, startRequest, steerRequest) };
      }
      if (resumedThread.status.type !== "idle" && resumedThread.status.type !== "systemError") {
        return { accepted: false, result: { id: requestId, error: { code: -32000, message: `The resumed Codex thread is ${resumedThread.status.type}, not inactive.` } } };
      }
    }

    return start();
  }

  private async admitNativeCodexTurn({
    requestId,
    startRequest,
  }: {
    requestId: number | string | null;
    startRequest: JsonRpcRequest;
  }): Promise<JsonRpcResponse> {
    const threadId = asString(asRecord(startRequest.params)?.threadId)?.trim();
    if (!threadId) {
      return { id: requestId, error: { code: -32602, message: "Codex turn start requires a thread id." } };
    }
    return await this.admitCodexTurn({
      requestId,
      resumeRequest: this.instructions.createThreadResume({
        excludeTurns: true,
        threadId,
      }, { kind: "request", request: startRequest }),
      startRequest,
      steerRequest: null,
    });
  }

  private async dispatchPreparedTurnStart(
    requestId: number | string | null,
    startRequest: JsonRpcRequest,
  ): Promise<JsonRpcResponse> {
    const signal = this.generation.signal;
    await this.prepareTurnStart(
      startRequest,
      (request) => this.dispatchManagedProviderRequest(request, signal),
      signal,
    );
    signal.throwIfAborted();
    return await this.dispatchAdmittedTurnStart(requestId, startRequest);
  }

  private async dispatchAdmittedTurnStart(requestId: number | string | null, startRequest: JsonRpcRequest): Promise<JsonRpcResponse> {
    const response = await this.dispatchManagedProviderRequest(startRequest);
    if (response.error) return { id: requestId, error: response.error };
    const turn = asRecord(response.result)?.turn;
    return turn && typeof turn === "object"
      ? { id: requestId, result: { kind: "started", turn } }
      : { id: requestId, error: { code: -32000, message: "Managed Codex turn start returned no turn." } };
  }

  /** Codex folds tool output into the live turn; its model sees it only at a later input boundary, like a steer. */
  private async dispatchFoldedToolOutput(requestId: number | string | null, startRequest: JsonRpcRequest): Promise<JsonRpcResponse> {
    const response = await this.dispatchManagedProviderRequest(startRequest);
    if (response.error) return { id: requestId, error: response.error };
    const turnId = asString(asRecord(asRecord(response.result)?.turn)?.id)?.trim();
    return turnId
      ? { id: requestId, result: { kind: "steered", turnId } }
      : { id: requestId, error: { code: -32000, message: "Codex returned no live turn for the folded tool output." } };
  }

  private async dispatchManagedProviderRequest(request: JsonRpcRequest, signal?: AbortSignal) {
    const dispatch = await this.dispatchRequest(request, { signal });
    return await dispatch.response;
  }

  private readManagedActiveTurn(thread: Thread, turns: Turn[]) {
    if (!isThreadStatusActive(thread.status)) return null;
    const activeTurn = getCurrentInProgressTurn({ turns });
    if (!activeTurn) throw new Error(`Active Codex thread ${thread.id} has no current in-progress turn.`);
    return activeTurn;
  }

  hasPendingWork() {
    return this.compactionCompletion.hasPendingWork() || this.commandQueue !== null || this.transcriptActiveTurns.size > 0
      || this.pendingResponses.size > 0 || this.retiringResponses.size > 0
      || this.pendingUserInputRequests.size > 0 || this.pendingApprovals.size > 0 || this.transcriptTasks.size > 0
      || this.backgroundTasks.size > 0
      || this.transcriptPersistence.size > 0;
  }

  private rememberTranscriptActiveTurn(threadId: string, turnId: string) {
    for (const [knownTurnId, knownThreadId] of this.transcriptActiveTurns) {
      if (knownThreadId === threadId) this.transcriptActiveTurns.delete(knownTurnId);
    }
    this.transcriptActiveTurns.set(turnId, threadId);
  }

  private readTranscriptActiveTurnId(threadId: string) {
    let activeTurnId: string | null = null;
    for (const [knownTurnId, knownThreadId] of this.transcriptActiveTurns) {
      if (knownThreadId === threadId) activeTurnId = knownTurnId;
    }
    return activeTurnId;
  }

  private async dispatchManagedMessageSteer(
    requestId: number | string | null,
    threadId: string,
    activeTurnId: string,
    startRequest: JsonRpcRequest,
    steerRequest: JsonRpcRequest | null,
  ): Promise<JsonRpcResponse> {
    const startParams = asRecord(startRequest.params);
    const clientUserMessageId = asString(startParams?.clientUserMessageId)?.trim();
    if (!steerRequest) {
      return {
        id: requestId,
        error: {
          code: -32000,
          message: "The questionnaire response cannot start a new turn while the provider reports an active turn.",
        },
      };
    }
    if (!clientUserMessageId || !Array.isArray(startParams?.input)) {
      return { id: requestId, error: { code: -32602, message: "Managed Codex steer context and message input are required." } };
    }
    const response = await this.dispatchManagedProviderRequest({
      ...steerRequest,
      id: `workbench:admission-steer:${String(requestId ?? Date.now())}`,
      method: "turn/steer",
      params: {
        ...asRecord(steerRequest.params),
        clientUserMessageId,
        expectedTurnId: activeTurnId,
        input: startParams.input,
        threadId,
      },
    });
    if (response.error) return { id: requestId, error: response.error };
    const turnId = asString(asRecord(response.result)?.turnId)?.trim();
    if (!turnId) {
      return { id: requestId, error: { code: -32000, message: "Managed Codex steer returned no turn id." } };
    }
    return { id: requestId, result: { kind: "steered", turnId } };
  }

  private createSqliteProviderWindowObservations(
    thread: CodexThreadSource,
    context?: CodexTranscriptThreadContext,
  ): NativeTranscriptObservation[] {
    if (!this.sqliteTranscriptEnabled) return [];
    if (!context) throw new Error(`Codex transcript thread ${thread.id} has no admitted provider context.`);
    return [createCodexTranscriptProviderThreadScopeObservation(thread, context)];
  }

  private async createSqliteProviderResponseObservations(
    request: JsonRpcRequest,
    response: JsonRpcResponse,
    historicalHydration: boolean,
  ): Promise<NativeTranscriptObservation[]> {
    if (
      !this.sqliteTranscriptEnabled
      || response.error
      || (request.method === "thread/read" && historicalHydration)
    ) {
      return [];
    }
    if (request.method === "turn/start") {
      const params = asRecord(request.params);
      const threadId = asString(params?.threadId)?.trim();
      const turn = asRecord(response.result)?.turn as Turn | undefined;
      if (!threadId || !turn?.id) return [];
      const context = this.transcriptThreadContexts.get(threadId);
      const override = readCodexUsageContext(params);
      const usageContext = {
        model: override.model ?? context?.usageContext?.model ?? null,
        serviceTier: params?.serviceTier === null ? null : override.serviceTier ?? context?.usageContext?.serviceTier ?? null,
      };
      if (context) context.usageContext = usageContext;
      return [
        ...await this.createSqliteProviderStartedTurnObservations(threadId, turn),
        createCodexTurnUsageContextObservation({
          model: usageContext.model,
          observedAt: Math.round((turn.startedAt ?? Date.now() / 1_000) * 1_000),
          serviceTier: usageContext.serviceTier,
          threadId,
          turnId: turn.id,
        }),
      ];
    }
    if (!["thread/fork", "thread/read", "thread/resume", "thread/start"].includes(request.method ?? "")) {
      return [];
    }
    const thread = asRecord(response.result)?.thread as Thread | undefined;
    if (!thread?.id || !Array.isArray(thread.turns)) return [];
    const context = this.transcriptThreadContexts.get(thread.id);
    if (!context) throw new Error(`Codex transcript thread ${thread.id} has no admitted provider context.`);
    if (request.method === "thread/start" || request.method === "thread/resume" || request.method === "thread/fork") {
      context.usageContext = readCodexUsageContext(response.result);
    }
    if (request.method === "thread/resume") {
      return [createCodexTranscriptProviderThreadObservation(thread.id, context)];
    }
    return request.method === "thread/read" || request.method === "thread/fork"
      ? [createCodexTranscriptProviderThreadScopeObservation(thread, context)]
      : createCodexTranscriptProviderThreadObservations(thread, context);
  }

  private async createSqliteProviderNotificationObservations(
    notification: JsonRpcNotification,
    settingsTurnId?: string,
  ): Promise<NativeTranscriptObservation[]> {
    if (!this.sqliteTranscriptEnabled) return [];
    if (notification.method === "thread/settings/updated") {
      const params = asRecord(notification.params);
      const threadId = asString(params?.threadId);
      const context = threadId ? this.transcriptThreadContexts.get(threadId) : undefined;
      if (!threadId || !context) return [];
      const usageContext = readCodexUsageContext(params?.threadSettings);
      const previous = context.usageContext;
      context.usageContext = usageContext;
      return settingsTurnId && (usageContext.model !== previous?.model || usageContext.serviceTier !== previous?.serviceTier)
        ? [createCodexTurnUsageContextObservation({
          ...usageContext,
          modelChanged: Boolean(previous?.model && usageContext.model && previous.model !== usageContext.model),
          observedAt: Date.now(), threadId, turnId: settingsTurnId,
        })]
        : [];
    }
    const reroute = createCodexModelRerouteObservation(notification, Date.now());
    if (reroute) return [reroute];
    if (notification.method === "thread/started") {
      const thread = asRecord(notification.params)?.thread as Thread | undefined;
      if (!thread?.id) return [];
      const context = this.transcriptThreadContexts.get(thread.id);
      if (!context) throw new Error(`Codex transcript thread ${thread.id} has no admitted provider context.`);
      return createCodexTranscriptProviderThreadObservations(thread, context);
    }
    if (notification.method === "thread/tokenUsage/updated") {
      const observation = createCodexTurnTokenUsageObservationFromNotification(notification, Date.now());
      if (!observation) return [];
      try {
        return [observation, {
          kind: "threadContextUsage", threadId: observation.threadId,
          snapshot: { tokenUsage: readCodexContextUsage(observation.threadId, notification) }, initialise: false,
        }];
      } catch {
        logProcess({ source: "CODEX", subject: "context measurement", status: "rejected", detail: "malformed; the accounting observation is kept" });
        return [observation];
      }
    }
    if (!["turn/started", "turn/completed", "item/started", "item/completed"].includes(notification.method ?? "")) {
      return [];
    }
    const params = asRecord(notification.params);
    const threadId = asString(params?.threadId);
    const turnId = asString(params?.turnId) ?? asString(asRecord(params?.turn)?.id);
    if (!threadId || !turnId) return [];
    if (notification.method === "item/started" || notification.method === "item/completed") {
      const item = extractItem(notification);
      if (!item?.id || !isSupportedWorkbenchTranscriptItem(item)) return [];
      const providerObservedAt = notification.method === "item/started"
        ? readNotificationNumberParam(notification, "startedAtMs")
        : readNotificationNumberParam(notification, "completedAtMs");
      return [createCodexTranscriptProviderItemLifecycleObservation({
        item, method: notification.method, observedAt: providerObservedAt ?? Date.now(), threadId, turnId,
      })];
    }
    const sourceTurn = asRecord(params?.turn) as CodexTurnSource | null;
    const turn = sourceTurn ? toThreadTurn(sourceTurn) : null;
    if (!turn?.id) return [];
    if (notification.method === "turn/started") {
      return this.createSqliteProviderStartedTurnObservations(threadId, turn);
    }
    const context = this.transcriptThreadContexts.get(threadId);
    if (!context) {
      throw new Error(`Codex transcript thread ${threadId} has no provider context for live turn ${turn.id}`);
    }
    if (notification.method === "turn/completed" && turn.items.length > 0) {
      return [createCodexTranscriptProviderTurnScopeObservation({ context, threadId, turn })];
    }
    return [
      createCodexTranscriptProviderTurnObservation({ context, threadId, turn }),
      ...turn.items.filter(isSupportedWorkbenchTranscriptItem).map((item) => createCodexTranscriptProviderItemObservation({
        item,
        lifecycle: notification.method === "turn/completed" ? "completed" : "streaming",
        observedAt: Math.round(
          (turn.completedAt ?? turn.startedAt ?? Date.now() / 1_000) * 1_000,
        ),
        threadId,
        turnId: turn.id,
      })),
    ];
  }

  private createSqliteProviderStartedTurnObservations(
    threadId: string,
    sourceTurn: CodexTurnSource,
  ): NativeTranscriptObservation[] {
    const turn = toThreadTurn(sourceTurn);
    const context = this.transcriptThreadContexts.get(threadId);
    if (!context) {
      throw new Error(`Codex transcript thread ${threadId} has no provider context for live turn ${turn.id}`);
    }
    const observedAt = Math.round((turn.startedAt ?? Date.now() / 1_000) * 1_000);
    return [
      createCodexTranscriptProviderTurnObservation({ context, threadId, turn }),
      ...turn.items.filter(isSupportedWorkbenchTranscriptItem).map((item) => createCodexTranscriptProviderItemObservation({
        item,
        lifecycle: "streaming",
        observedAt,
        threadId,
        turnId: turn.id,
      })),
    ];
  }

  private async resolveTranscriptThreadContext(
    thread: CodexThreadSource,
    remember = true,
    signal = this.generation.signal,
    creationLocation?: CreationLocation,
  ): Promise<CodexTranscriptThreadContext> {
    signal.throwIfAborted();
    const retained = this.identities?.threads.findNativeThread({
      harness: "codex", nativeLocation: thread.cwd, nativeThreadId: NativeThreadIdSchema.parse(thread.id),
    });
    const prior = this.transcriptThreadContexts.get(thread.id);
    const owner = creationLocation
      ? { projectId: creationLocation.id, projectRoot: creationLocation.rootPath }
      : retained
        ? { projectId: retained.projectId, projectRoot: retained.projectRoot }
        : prior
          ? { projectId: prior.projectId, projectRoot: prior.projectRoot }
          : null;
    const resolution = owner ? null : await this.resolveProjectFromCwd(thread.cwd, { endpointName: "Codex transcript" });
    signal.throwIfAborted();
    const context: CodexTranscriptThreadContext = {
      ...(this.transcriptThreadContexts.get(thread.id)?.usageContext
        ? { usageContext: this.transcriptThreadContexts.get(thread.id)!.usageContext } : {}),
      activityAt: Math.round((thread.recencyAt ?? thread.updatedAt) * 1_000),
      createdAt: Math.round(thread.createdAt * 1_000),
      nativeLocation: thread.cwd,
      projectId: owner?.projectId ?? ProjectIdSchema.parse(resolution!.project.id),
      projectRoot: owner?.projectRoot ?? resolution!.root.rootPath,
      title: thread.name?.trim() || thread.preview.trim() || "Untitled thread",
      updatedAt: Math.round(thread.updatedAt * 1_000),
    };
    if (remember) this.transcriptThreadContexts.set(thread.id, context);
    if (this.identities && remember) {
      await this.persistTranscript(() => admitProviderThreads(this.identities!, [{ metadata: {
        ...context,
        ...(creationLocation?.launchId ? { launchId: creationLocation.launchId } : {}),
        native: { harness: "codex", nativeLocation: context.nativeLocation, nativeThreadId: NativeThreadIdSchema.parse(thread.id) },
      }, thread }]), signal);
    }
    signal.throwIfAborted();
    return context;
  }

  private settleTranscriptSteerResponse(
    request: JsonRpcRequest,
    response: JsonRpcResponse,
  ) {
    const requestedSteer = readSteerHistoryRequest(request);
    if (!requestedSteer?.entryKey) return [];
    const key = transcriptSteerKey(requestedSteer.threadId, requestedSteer.entryKey);
    const admittedSteer = this.transcriptSteers.get(key);
    if (!admittedSteer) return [];
    const errorMessage = getJsonRpcErrorMessage(response);
    const acknowledgedTurnId = asString(asRecord(response.result)?.turnId)?.trim() ?? "";
    if (errorMessage || !acknowledgedTurnId) {
      const settledSteer = updateSteerEntryStatus(admittedSteer, "failed", Date.now(), {
        error: errorMessage ?? "turn/steer returned an empty turn id.",
      });
      this.transcriptSteers.delete(key);
      return [settledSteer];
    }
    if (admittedSteer.turnId !== acknowledgedTurnId) {
      this.transcriptSteers.set(key, { ...admittedSteer, turnId: acknowledgedTurnId });
    }
    return [];
  }

  private settleTranscriptSteerNotification(
    notification: JsonRpcNotification,
  ) {
    const params = asRecord(notification.params);
    const threadId = asString(params?.threadId);
    const turn = asRecord(params?.turn) as Turn | null;
    const turnId = asString(params?.turnId) ?? turn?.id ?? null;
    if (!threadId || !turnId) return [];
    const admitted = [...this.transcriptSteers.values()].filter((entry) => (
      entry.threadId === threadId && entry.turnId === turnId
    ));
    if (!admitted.length) return [];

    let settled = admitted;
    const resolvedAt = Date.now();
    if (notification.method === "item/completed") {
      const item = extractItem(notification);
      if (!item || item.type !== "userMessage") return [];
      settled = updateNativeSteerEntriesForUserMessage(settled, turnId, item, resolvedAt);
      settled = updateMatchingPendingSteerEntriesForUserMessage(settled, item, resolvedAt);
    } else if (notification.method === "turn/completed" && turn) {
      for (const item of turn.items) {
        settled = updateNativeSteerEntriesForUserMessage(settled, turn.id, item, resolvedAt);
        settled = updateMatchingPendingSteerEntriesForUserMessage(settled, item, resolvedAt);
      }
      if (turn.status === "interrupted") {
        settled = updateNativeSteerEntriesForInterruptedTurn(settled, turn, resolvedAt);
        settled = updatePendingSteerEntriesForInterruptedTurn(settled, turn, resolvedAt);
      }
    } else {
      return [];
    }

    const terminal = settled.filter((entry) => entry.status !== "pending");
    for (const entry of terminal) {
      this.transcriptSteers.delete(transcriptSteerKey(entry.threadId, entry.entryKey));
    }
    return terminal;
  }

}
