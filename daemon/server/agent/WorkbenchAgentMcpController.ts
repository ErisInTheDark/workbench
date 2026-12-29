/*
 * Exports:
 * - WorkbenchAgentMcpControllerOptions: inject trusted identity resolution, the caller's thread entry (its managed-subagent role is the audience), cancellation, wait deadlines, hosted-shell approval, mirrored-shell routing, subagent shell policy caps, compaction state, and command execution ports.
 * - default WorkbenchAgentMcpController: one MCP generation's short steps (list, call, finish) for typed wb tools, served through the thin ingress, including any Workbench tool found and run at its current schema on server `wb` of `mcp_tools`/`mcp_call`, with its result kept on request, per-caller audience gates, the thread's mode and guards on calls served here (shells and
 *   server `wb` search), wait timeouts with non-error timed-out results, where calls yield the short default deadlines of shells, `shell_wait`
 *   and user-server `mcp_call` given no time, and their yield windows (from the start with `yield_ms`, otherwise once running a while), short time caps on a compacting thread's tools and shells, the transcript-free user-message acknowledgement for providers that host it, text-only results for providers whose model reads structured content, oversized results spilled, and the spill noted on the recorded call, except where a code-mode script reads them whole (its shell results naming their structured streams instead of repeating them), plus each audience's served tool specs for prompt-cost accounting and their content fingerprint for prefix staleness.
 */
import { createHash } from "node:crypto";
import type http from "node:http";

import { getParseErrorMessage, normalizeObjectSchema, safeParseAsync, type AnySchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { listedJsonSchema, toolJsonSchema, workbenchCommandToolSpec } from "./workbench-tool-spec";
import { createGitArcFailureFromError, formatGitArcFailureReceipt } from "workbench-shared/workbench/git/git-arc-failures";
import {
  ProviderToolMetadataSchema, ProviderToolResultSchema,
  type ProviderToolRequestContext, type WorkbenchPreparedShell, type WorkbenchShellRunResult,
  type WorkbenchToolTranscriptReference, type WorkbenchProviderTools,
} from "../providers/provider-execution";
import { ErrorCode, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";

import { z } from "workbench-shared/schema";
import type { WorkbenchHarness } from "workbench-shared/types";
import { readWorkbenchDeferredCall, WORKBENCH_MCP_SERVER_NAME } from "workbench-shared/workbench/mcp/mcp-server-settings";
import { ConfirmBlockUntilUserAvailabilityField } from "workbench-shared/workbench/thread/user-availability";
import { isManagedSubagent } from "workbench-shared/workbench/thread/thread-state";
import { spillToolResult } from "./workbench-tool-output-spill";
import {
  BATCH_TURN_INTERRUPTION_TEXT, QUEUED_SHELL_STEER_INTERRUPTION_TEXT, SKIPPED_AFTER_FAILURE_TEXT,
} from "workbench-shared/workbench/thread/tool-batch-turn-results";
import { readWorkbenchMcpEndpointUrl } from "workbench-shared/workbench/mcp/workbench-mcp-endpoint";
import { adaptWorkbenchAgentCliResponse, toWorkbenchToolCallResult } from "../lib/workbench/cli/workbench-agent-cli-responses";
import { withToolRowFacts } from "workbench-shared/workbench/thread/tool-row-facts";
import type { DaemonReloadScopeDescriptor } from "workbench-shared/workbench/daemon-reload";
import { WORKBENCH_MCP_COMMANDS } from "../lib/workbench/commands/mcp-command-definitions";
import { WORKBENCH_COMPACTION_COMMANDS } from "../lib/workbench/commands/compaction-command-definitions";
import {
  COMPACTION_TOOL_STOP_TEXT, COMPACTION_TOOL_TIMEOUT_MS, compactionShellTimeoutMs,
} from "workbench-shared/workbench/thread/thread-compaction-handoff";
import { THREAD_STATE_TOOL } from "workbench-shared/workbench/thread/workflow-modes";
import { listWorkbenchAgentCommands } from "../lib/workbench/commands/workbench-agent-command-registry";
import { formatWorkbenchToolSection } from "../mcp-servers/mcp-tool-search";
import { formatMcpInputSchema } from "../mcp-servers/mcp-input-schema-text";
import {
  getWorkbenchAgentCommandToolName,
  isWorkbenchAgentCommandOnMcp,
  type WorkbenchAgentCommandDefinition,
  type WorkbenchAgentCommandRequest,
} from "../lib/workbench/commands/workbench-agent-command-definition";
import {
  formatWorkbenchToolReference, listWorkbenchInstructionTools, type WorkbenchInstructionTool,
} from "../lib/workbench/instructions/instruction-tool-reference";
import { WORKBENCH_CODE_MODE_TOOL_META as CODE_MODE_META } from "workbench-shared/workbench/commands/workbench-tool-audience";
import {
  describeWorkbenchCommandRefusal,
  refuseWorkbenchCommand,
  refuseWorkbenchCommandCaller,
} from "../lib/workbench/commands/workbench-command-audience";
import { DEFAULT_WORKBENCH_LOCAL_CAPABILITY_SETTINGS } from "../lib/workbench/settings/WorkbenchServerSettings";
import type { WorkbenchLocalCapabilitySettings } from "workbench-shared/types";
import type { WorkbenchProviderCaller } from "../providers/provider-execution";
import type WorkbenchMirrorShell from "../exec/WorkbenchMirrorShell";
import {
  getWorkbenchShellAggregatedOutput,
  WORKBENCH_SHELL_MCP_TOOL_NAME,
  WORKBENCH_SHELL_STOP_MCP_TOOL_NAME,
  WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME,
  WORKBENCH_TOOL_DEFAULT_TIMEOUT_MS,
  WORKBENCH_TOOL_WAKE_AFTER_MS,
  WorkbenchShellCallResultSchema,
  WorkbenchShellResultSchema,
  WorkbenchYieldedShellInputSchema,
  type WorkbenchShellInput,
} from "workbench-shared/workbench/commands/workbench-shell-command";
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { logProcess, type ProcessLogPort } from "workbench-shared/process/process-log";
import WorkbenchToolAdmissionController, { type WorkbenchToolAdmissionOptions } from "./WorkbenchToolAdmissionController";
import { readWorkbenchShellPartialOutput } from "../exec/workbench-shell-partial-output";
import {
  getProcessWorkbenchAgentMcpRequestRegistry,
  isWorkbenchAgentMcpSteerInterruption,
  isWorkbenchAgentMcpCallStop,
  readWorkbenchAgentMcpSteerSource,
  type WorkbenchAgentMcpRequestRegistry,
  type WorkbenchAgentMcpShellLimit,
  type WorkbenchAgentMcpSteerSource,
} from "./workbench-agent-mcp-request-registry";
import {
  linkWorkbenchMcpCallSignal,
  sanitizeWorkbenchMcpError as sanitizeError,
  sendWorkbenchMcpJsonRpcError as sendJsonRpcError,
  serveWorkbenchMcpHttpRequest,
  type WorkbenchMcpCallOutcome,
  type WorkbenchMcpDetachedCall,
  type WorkbenchMcpIngressCapabilities,
  type WorkbenchMcpProgressScheduler,
  type WorkbenchMcpScope,
  type WorkbenchMcpToolCall,
  type WorkbenchMcpToolGeneration,
  type WorkbenchMcpToolStep,
} from "./workbench-mcp-ingress";
import {
  createWorkbenchMcpWaitDeadline,
  getWorkbenchMcpCommandInputSchema,
  getWorkbenchMcpShellInputSchema,
  getWorkbenchMcpShellOutputSchema,
  getWorkbenchMcpShellWaitInputSchema,
  isWorkbenchMcpWaitTimeout,
  readWorkbenchMcpInputShape,
  resolveWorkbenchMcpWorkdir,
  splitWorkbenchMcpWaitTimeout,
  splitWorkbenchMcpYield,
  type WorkbenchMcpInputShape,
} from "./workbench-mcp-tool-inputs";
import {
  WORKBENCH_USER_MESSAGE_DELIVERED, WORKBENCH_USER_MESSAGE_TEXT_DESCRIPTION,
  WORKBENCH_USER_MESSAGE_TOOL_DESCRIPTION, WORKBENCH_USER_MESSAGE_TOOL_NAME,
} from "./workbench-user-message-tool";

const LEGACY_MCP_CLIENT_SCOPE = "legacy";
const MCP_CLIENT_SCOPE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
type WorkbenchAgentMcpRequestId = number | string;
/** The thread a call waits for, or null where none is known yet. */
type WaitingThread = () => Promise<string | null>;
type WorkbenchAgentMcpRegisteredCommand = {
  registration: ReturnType<WorkbenchAgentMcpRequestRegistry["register"]>;
  signal: AbortSignal;
};
/** A user-server call that may yield: its own `yield_ms`, if any, and the `server/tool` its waits name it by. */
type YieldingCall = { yieldMs: number | null; callLabel: string };

/** A `yield_ms` window opens at once; without one, a call gains its window once it has run a while. */
function yieldWindow(yieldMs: number | null) {
  return { opensAfterMs: yieldMs === null ? WORKBENCH_TOOL_WAKE_AFTER_MS : 0 };
}

/** The provider's name for this call within its tool batch, when calls can wait their batch turn. */
function readToolUseKey(description: { toolUseIdMeta?: string }, shape: WorkbenchMcpInputShape, call: WorkbenchMcpToolCall) {
  if (!shape.parallelShells) return null;
  const key = call.meta?.[description.toolUseIdMeta!];
  return typeof key === "string" && key ? key : null;
}

function waitTimeoutText(toolName: string) {
  return `Wait timed out with nothing ready. Do other work, then call ${toolName} again to keep waiting.`;
}

/** Capping the compaction's own tools could cut off its handoff; thread_state must stay able to leave a mode. */
const COMPACTION_UNCAPPED_TOOLS: ReadonlySet<string> = new Set([
  ...WORKBENCH_COMPACTION_COMMANDS.map(getWorkbenchAgentCommandToolName), THREAD_STATE_TOOL,
]);

export interface WorkbenchAgentMcpControllerOptions {
  /** The caller's thread entry, whose managed-subagent role gates parent-only tools; null for threads without one. */
  readCallerEntry?: (caller: WorkbenchProviderCaller) => Promise<{ entryKind: string; forwarded?: boolean } | null>;
  /** Why the caller's current workflow mode denies a tool, or null. */
  readModeToolDenial?: (threadId: string, toolName: string, input?: unknown) => Promise<string | null>;
  /** The caller's tool guards on one call's rendered input: null lets it through, otherwise the refusal. */
  checkToolGuards?: (threadId: string, toolName: string, input: object) => Promise<string | null>;
  /** The parent's shell policy cap on a subagent's command, or null for every other thread and command. */
  readShellLimit?: (threadId: WorkbenchThreadId, command: string) => Promise<WorkbenchAgentMcpShellLimit | null>;
  /** The thread is compacting now, so its tools and shells run on a short clock. */
  isCompacting?: (threadId: WorkbenchThreadId) => boolean;
  /** Saves a Workbench tool's result for the thread, for `mcp_call` with `keep` on server `wb`. */
  keepToolResult?: (threadId: string, input: { keep: string; keepOnly?: boolean | undefined }, result: CallToolResult) => Promise<CallToolResult>;
  /** Saves the full text of an oversized tool result to a file the thread owns. */
  spillToolOutput?: (threadId: string, text: string) => Promise<{ path: string }>;
  /** Full specs of the tools the thread's current context has not yet been shown; empty when it has seen them all. */
  revealTools?: (threadId: string, toolIds: readonly string[]) => Promise<string>;
  /** Live local capability settings; capability-gated deferred tools are found and run only while enabled. */
  readLocalCapabilities?: () => Promise<WorkbenchLocalCapabilitySettings>;
  /** Whether the caller works at the Workbench repository root, the only audience of root-only commands. */
  isWorkbenchRootCaller?: (caller: WorkbenchProviderCaller) => boolean;
  /** Whether the caller works on this machine's daemon project, which may also read across projects. */
  isDaemonCaller?: (caller: WorkbenchProviderCaller) => boolean;
  tools: (provider: string) => WorkbenchProviderTools;
  /** Workbench approval for outside-sandbox commands on the Workbench-hosted shell. */
  approveHostedShell?: WorkbenchToolAdmissionOptions["approve"];
  /** The thread's scratch folder, created on demand; hosted shells may write it. Absent leaves only the cwd writable. */
  ensureScratch?: (threadId: string) => Promise<string>;
  /** Routes a mirrored thread's shell calls to its peer folder; absent runs every shell here. */
  mirrorShell?: Pick<WorkbenchMirrorShell, "route">;
  /** Defaults to the registry's generation-reentrant executor; tests inject their own. */
  executeCommand?: (request: WorkbenchAgentCommandRequest, signal: AbortSignal) => Promise<Response>;
  /** Defaults to the registry's exec-node shell runner; tests inject their own. */
  executeShell?: WorkbenchMcpDetachedCall["executeShell"];
  getReloadScopeCatalog?: () => readonly DaemonReloadScopeDescriptor[];
  log?: ProcessLogPort;
  /** True once the daemon has begun shutting down; failures it causes (stopped shells, refused transcript writes) are not logged. */
  isShuttingDown?: () => boolean;
  daemonOrigin: string;
  requestRegistry?: WorkbenchAgentMcpRequestRegistry;
  scheduleProgress?: WorkbenchMcpProgressScheduler;
  /** Defaults to a platform timeout signal; tests inject their own. */
  createWaitDeadline?: (timeoutMs: number) => AbortSignal;
  /** What the waiting thread's agent reads when a message interrupts its wait on `toolName`; absent keeps the interruption's plain message. */
  renderWaitInterruption?: (threadId: string, toolName: string, source: WorkbenchAgentMcpSteerSource) => Promise<string>;
}

function isLoopbackAddress(address: string | undefined) {
  if (!address) return false;
  const normalized = address.toLowerCase().split("%")[0];
  return normalized === "::1" || normalized === "127.0.0.1" || normalized.startsWith("127.") || normalized.startsWith("::ffff:127.");
}

/** McpServer's tool error shape: tool failures, unknown tools and invalid input all answer as error results. */
function toolError(error: unknown): CallToolResult {
  return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
}

/** A code-mode script gets the shell's streams as structured content, so its text says where they are instead of repeating them. */
function withoutRepeatedShellOutput(result: CallToolResult): CallToolResult {
  const structured = result.structuredContent as { exitCode?: unknown; stdout?: unknown } | undefined;
  if (typeof structured?.stdout !== "string" || result.isError) return result;
  return { ...result, content: [{ type: "text", text: `Exit code: ${String(structured.exitCode)}. Output is in structuredContent stdout and stderr.` }] };
}

function textResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

/** What a call is recorded as: the tool the agent named, even when `mcp_call` runs a deferred command. */
type ToolTranscriptIdentity = { tool: string; input: object };
/** A finished call's result and the transcript reference it was recorded under, if any. */
type TranscribedResult = { result: CallToolResult; transcript: WorkbenchToolTranscriptReference | null };

const [MCP_TOOLS_COMMAND, MCP_CALL_COMMAND] = WORKBENCH_MCP_COMMANDS;
const isMcpHostingCommand = (definition: WorkbenchAgentCommandDefinition) =>
  definition === MCP_TOOLS_COMMAND || definition === MCP_CALL_COMMAND;
/** The `mcp_*` fields that decide whether a call targets Workbench's own deferred tools. */
const McpRoutingFieldsSchema = z.object({
  arguments: z.record(z.string(), z.unknown()).optional(),
  keep: z.string().optional(),
  keepOnly: z.boolean().optional(),
  query: z.string().optional(),
  server: z.string().optional(),
  tool: z.string().optional(),
  timeout_ms: z.number().optional(),
  yield_ms: z.number().optional(),
  ...ConfirmBlockUntilUserAvailabilityField,
});
const CONFIRM_FIELD = "confirm_block_until_user_availability" satisfies keyof typeof ConfirmBlockUntilUserAvailabilityField;

/** A thread's preloaded tool list froze with its prefix, so a rejection may only mean its schema is older than this daemon. */
const staleToolListHint = (toolName: string) => `Your tool list may predate this daemon. mcp_tools on server ${WORKBENCH_MCP_SERVER_NAME} with query "${toolName}" shows its current schema; mcp_call runs it.\n`;

/** McpServer's input validation, reproduced for hand-served tools. A hint leads, since typed Git rejections read the message's tail. */
async function validateToolInput(schema: AnySchema, args: unknown, toolName: string, hint = "") {
  const parsed = await safeParseAsync(normalizeObjectSchema(schema) ?? schema, args);
  if (!parsed.success) {
    throw new McpError(ErrorCode.InvalidParams,
      `${hint}Input validation error: Invalid arguments for tool ${toolName}: ${getParseErrorMessage("error" in parsed ? parsed.error : "Unknown error")}`);
  }
  return parsed.data;
}

/** McpServer's output validation for tools that declare an output schema. */
async function validateToolOutput(schema: AnySchema, result: CallToolResult, toolName: string) {
  if (result.isError) return;
  if (!result.structuredContent) {
    throw new McpError(ErrorCode.InvalidParams, `Output validation error: Tool ${toolName} has an output schema but no structured content was provided`);
  }
  const parsed = await safeParseAsync(normalizeObjectSchema(schema)!, result.structuredContent);
  if (!parsed.success) {
    throw new McpError(ErrorCode.InvalidParams,
      `Output validation error: Invalid structured content for tool ${toolName}: ${getParseErrorMessage("error" in parsed ? parsed.error : "Unknown error")}`);
  }
}

const SHELL_SCHEMA_OWNER = {};

const UserMessageInputSchema = z.object({ text: z.string().describe(WORKBENCH_USER_MESSAGE_TEXT_DESCRIPTION) }).strict();
const USER_MESSAGE_TOOL: Tool = {
  name: WORKBENCH_USER_MESSAGE_TOOL_NAME,
  description: WORKBENCH_USER_MESSAGE_TOOL_DESCRIPTION,
  inputSchema: toolJsonSchema(UserMessageInputSchema, "input") as Tool["inputSchema"],
  annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false, readOnlyHint: true },
};

const SHELL_WAIT_TOOL: Tool = {
  name: WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME,
  description: "Wait for a shell that yield_ms backgrounded, then return its result. Workbench Long Wait; user steers and MCP events interrupt it.",
  inputSchema: toolJsonSchema(getWorkbenchMcpShellWaitInputSchema(), "input") as Tool["inputSchema"],
  annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false, readOnlyHint: true },
  _meta: CODE_MODE_META,
};

const SHELL_STOP_TOOL: Tool = {
  name: WORKBENCH_SHELL_STOP_MCP_TOOL_NAME,
  description: "Stop a shell that yield_ms backgrounded, then return its final result like shell_wait.",
  inputSchema: toolJsonSchema(WorkbenchYieldedShellInputSchema, "input") as Tool["inputSchema"],
  annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false, readOnlyHint: false },
  _meta: CODE_MODE_META,
};

const CODE_MODE_SHELL_TOOLS: ReadonlySet<string> = new Set([WORKBENCH_SHELL_MCP_TOOL_NAME, SHELL_WAIT_TOOL.name, SHELL_STOP_TOOL.name]);

function readClientScope(value: string | null) {
  if (!value) return LEGACY_MCP_CLIENT_SCOPE;
  if (!MCP_CLIENT_SCOPE_PATTERN.test(value)) throw new Error("Workbench MCP client scope is invalid.");
  return value.toLowerCase();
}

export default class WorkbenchAgentMcpController implements WorkbenchMcpToolGeneration {
  private readonly executeCommand: NonNullable<WorkbenchAgentMcpControllerOptions["executeCommand"]>;
  /** Injected executor only; detached waits otherwise re-enter the registry without capturing this generation. */
  private readonly injectedExecuteCommand: WorkbenchAgentMcpControllerOptions["executeCommand"];
  private readonly getReloadScopeCatalog: NonNullable<WorkbenchAgentMcpControllerOptions["getReloadScopeCatalog"]>;
  private readonly log: ProcessLogPort;
  private readonly isShuttingDown: NonNullable<WorkbenchAgentMcpControllerOptions["isShuttingDown"]>;
  private readonly daemonOrigin: string;
  private readonly requestRegistry: WorkbenchAgentMcpRequestRegistry;
  private readonly injectedScheduleProgress: WorkbenchAgentMcpControllerOptions["scheduleProgress"];
  private readonly tools: WorkbenchAgentMcpControllerOptions["tools"];
  private readonly approveHostedShell: WorkbenchAgentMcpControllerOptions["approveHostedShell"];
  private readonly ensureScratch: WorkbenchAgentMcpControllerOptions["ensureScratch"];
  /** Injected runner only; detached shells otherwise run through the registry's exec-node runner. */
  private readonly injectedExecuteShell: WorkbenchAgentMcpControllerOptions["executeShell"];
  private readonly mirrorShell: WorkbenchAgentMcpControllerOptions["mirrorShell"];
  private readonly runtimeOwner = {};
  private readonly readCallerEntry: NonNullable<WorkbenchAgentMcpControllerOptions["readCallerEntry"]>;
  private readonly isWorkbenchRootCaller: NonNullable<WorkbenchAgentMcpControllerOptions["isWorkbenchRootCaller"]>;
  private readonly isDaemonCaller: NonNullable<WorkbenchAgentMcpControllerOptions["isDaemonCaller"]>;
  private readonly readLocalCapabilities: NonNullable<WorkbenchAgentMcpControllerOptions["readLocalCapabilities"]>;
  private readonly readModeToolDenial: NonNullable<WorkbenchAgentMcpControllerOptions["readModeToolDenial"]>;
  private readonly checkToolGuards: NonNullable<WorkbenchAgentMcpControllerOptions["checkToolGuards"]>;
  private readonly readShellLimit: NonNullable<WorkbenchAgentMcpControllerOptions["readShellLimit"]>;
  private readonly isCompacting: NonNullable<WorkbenchAgentMcpControllerOptions["isCompacting"]>;
  private readonly keepToolResult: NonNullable<WorkbenchAgentMcpControllerOptions["keepToolResult"]>;
  private readonly spillToolOutput: NonNullable<WorkbenchAgentMcpControllerOptions["spillToolOutput"]>;
  private readonly revealTools: NonNullable<WorkbenchAgentMcpControllerOptions["revealTools"]>;
  private readonly createWaitDeadline: NonNullable<WorkbenchAgentMcpControllerOptions["createWaitDeadline"]>;
  private readonly renderWaitInterruption: WorkbenchAgentMcpControllerOptions["renderWaitInterruption"];

  constructor({
    executeCommand,
    executeShell,
    getReloadScopeCatalog = () => [],
    log = logProcess,
    isShuttingDown = () => false,
    daemonOrigin,
    tools,
    approveHostedShell,
    ensureScratch,
    mirrorShell,
    requestRegistry = getProcessWorkbenchAgentMcpRequestRegistry(),
    scheduleProgress,
    readCallerEntry = async () => null,
    isWorkbenchRootCaller = () => false,
    isDaemonCaller = () => false,
    readLocalCapabilities = async () => DEFAULT_WORKBENCH_LOCAL_CAPABILITY_SETTINGS,
    readModeToolDenial = async () => null,
    checkToolGuards = async () => null,
    readShellLimit = async () => null,
    isCompacting = () => false,
    keepToolResult = async () => { throw new Error("Kept results are not available here."); },
    spillToolOutput = async () => { throw new Error("Saved output is not available here."); },
    revealTools = async () => "",
    createWaitDeadline = createWorkbenchMcpWaitDeadline,
    renderWaitInterruption,
  }: WorkbenchAgentMcpControllerOptions) {
    this.renderWaitInterruption = renderWaitInterruption;
    this.readModeToolDenial = readModeToolDenial;
    this.checkToolGuards = checkToolGuards;
    this.revealTools = revealTools;
    this.readShellLimit = readShellLimit;
    this.isCompacting = isCompacting;
    this.keepToolResult = keepToolResult;
    this.spillToolOutput = spillToolOutput;
    this.createWaitDeadline = createWaitDeadline;
    this.injectedExecuteCommand = executeCommand;
    this.executeCommand = executeCommand ?? (async (request, signal) => await requestRegistry.executeCommand(request, signal));
    this.getReloadScopeCatalog = getReloadScopeCatalog;
    this.log = log;
    this.isShuttingDown = isShuttingDown;
    this.daemonOrigin = daemonOrigin;
    this.requestRegistry = requestRegistry;
    this.injectedScheduleProgress = scheduleProgress;
    this.tools = tools;
    this.approveHostedShell = approveHostedShell;
    this.ensureScratch = ensureScratch;
    this.injectedExecuteShell = executeShell;
    this.mirrorShell = mirrorShell;
    this.readCallerEntry = readCallerEntry;
    this.isWorkbenchRootCaller = isWorkbenchRootCaller;
    this.isDaemonCaller = isDaemonCaller;
    this.readLocalCapabilities = readLocalCapabilities;
  }

  beginRuntimeDrain() {
    return this.requestRegistry.beginRuntimeDrain(
      this.runtimeOwner,
      "immediate",
      "Workbench MCP tool call was cancelled because its runtime generation is reloading.",
    );
  }

  expireRuntimeDrain() {
    return this.requestRegistry.beginRuntimeDrain(
      this.runtimeOwner,
      "deadline",
      "Workbench MCP tool call exceeded the runtime-drain deadline.",
    );
  }

  listRuntimeDrainPending() {
    return this.requestRegistry.listRuntimeDrainPending(this.runtimeOwner);
  }

  releaseRuntimeOwner() {
    this.requestRegistry.releaseToolGeneration(this.runtimeOwner);
    this.requestRegistry.releaseRuntimeOwner(this.runtimeOwner);
  }

  /** Serve every MCP request step, including steps of waits that an earlier generation accepted. */
  activateToolGeneration() {
    this.requestRegistry.activateToolGeneration(this.runtimeOwner, this);
  }

  async handleHttpRequest(request: http.IncomingMessage, response: http.ServerResponse) {
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      sendJsonRpcError(response, 403, "Workbench MCP is available only over loopback.");
      return;
    }
    if (request.method !== "POST") {
      sendJsonRpcError(response, 405, "Method not allowed.");
      return;
    }

    const endpoint = readWorkbenchMcpEndpointUrl(new URL(request.url ?? "/", "http://localhost"));
    let scope: WorkbenchMcpScope;
    try {
      const clientScope = readClientScope(endpoint.client);
      const { provider } = endpoint;
      if (!provider) throw new Error("Workbench MCP requires a provider selector.");
      this.tools(provider);
      scope = { clientScope, provider, projectLocal: endpoint.projectLocal, subagent: endpoint.subagent };
    } catch (error) {
      sendJsonRpcError(response, 400, sanitizeError(error) || "Workbench MCP client scope is invalid.");
      return;
    }
    // The ingress owns the accepted request and resolves the current generation for each of its steps.
    serveWorkbenchMcpHttpRequest(request, response, {
      log: this.log, registry: this.requestRegistry, scope,
      ...(this.injectedScheduleProgress ? { scheduleProgress: this.injectedScheduleProgress } : {}),
    });
  }

  /**
   * Commands one audience may use, in catalogue order: preloaded tools, and deferred ones found and run through
   * `mcp_tools`/`mcp_call` on server `wb`. Deferred search mirrors CLI help, so root-help-hidden commands stay out.
   * Duplicate names are a catalogue defect. Null capabilities leave capability gates to call admission; only deferred
   * commands carry them, so preloaded lists never depend on settings.
   */
  private visibleCommands(scope: WorkbenchMcpScope, capabilities: WorkbenchLocalCapabilitySettings | null = null) {
    const names = new Set<string>([
      WORKBENCH_SHELL_MCP_TOOL_NAME, WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME, WORKBENCH_SHELL_STOP_MCP_TOOL_NAME, WORKBENCH_USER_MESSAGE_TOOL_NAME,
    ]);
    const direct = new Map<string, WorkbenchAgentCommandDefinition>();
    const deferred = new Map<string, WorkbenchAgentCommandDefinition>();
    const audience = { harness: scope.provider, subagent: scope.subagent, workbenchRoot: scope.projectLocal, capabilities };
    for (const definition of this.listCommands()) {
      const name = getWorkbenchAgentCommandToolName(definition);
      if (refuseWorkbenchCommand(definition, audience)) continue;
      if (!isWorkbenchAgentCommandOnMcp(definition)) continue;
      if (names.has(name)) throw new Error(`Duplicate Workbench MCP tool name: ${name}`);
      names.add(name);
      (definition.mcpDeferred ? deferred : direct).set(name, definition);
    }
    return { deferred, direct };
  }

  /** The preloaded audience: a connection serving many threads lists every thread's tools and gates each caller. */
  private listingScope(scope: WorkbenchMcpScope, description: { connectionSpansThreads?: boolean }): WorkbenchMcpScope {
    return description.connectionSpansThreads ? { ...scope, projectLocal: true } : scope;
  }

  /**
   * Commands the resolved caller may find, whatever audience its connection declared. A search also finds preloaded tools, so a
   * thread can read schemas newer than its frozen list; the plain listing stays deferred-only to stay short.
   */
  private async callerSearchableCommands(scope: WorkbenchMcpScope, call: WorkbenchMcpToolCall, tools: WorkbenchProviderTools, query: string | undefined) {
    const caller = await tools.caller(ProviderToolMetadataSchema.parse(call.meta ?? {}), call.signal, { clientScope: scope.clientScope });
    // The live role, not the one the session started with: forwarding changes it mid-session.
    const { deferred, direct } = this.visibleCommands({
      ...scope,
      projectLocal: this.isWorkbenchRootCaller(caller),
      subagent: await this.isManagedSubagentCaller(caller),
    }, await this.readLocalCapabilities());
    return query ? new Map([...deferred, ...[...direct].filter(([, definition]) => !isMcpHostingCommand(definition))]) : deferred;
  }

  private async isManagedSubagentCaller(caller: WorkbenchProviderCaller) {
    return isManagedSubagent(await this.readCallerEntry(caller));
  }

  private toolSpec(name: string, definition: WorkbenchAgentCommandDefinition, shape: WorkbenchMcpInputShape) {
    return workbenchCommandToolSpec(name, definition, shape);
  }

  async describe(scope: WorkbenchMcpScope, signal: AbortSignal, ingress?: WorkbenchMcpIngressCapabilities) {
    const description = await this.tools(scope.provider).describe();
    signal.throwIfAborted();
    const shape = readWorkbenchMcpInputShape(description, ingress ?? {});
    const tools: Tool[] = [{
      name: WORKBENCH_SHELL_MCP_TOOL_NAME,
      description: description.shellDescription,
      inputSchema: listedJsonSchema(SHELL_SCHEMA_OWNER, shape, "input", () => getWorkbenchMcpShellInputSchema(shape)) as Tool["inputSchema"],
      // Clients overlap only read-only tools; ordered shell turns keep unmarked shells serial regardless.
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false, readOnlyHint: shape.parallelShells },
      outputSchema: listedJsonSchema(SHELL_SCHEMA_OWNER, shape, "output", () => getWorkbenchMcpShellOutputSchema(shape)) as Tool["outputSchema"],
      _meta: CODE_MODE_META,
    }];
    if (shape.shellYields) tools.push(SHELL_WAIT_TOOL, SHELL_STOP_TOOL);
    if (description.hostsUserMessage) tools.push(USER_MESSAGE_TOOL);
    for (const [name, definition] of this.visibleCommands(this.listingScope(scope, description)).direct) {
      tools.push(this.toolSpec(name, definition, shape));
    }
    const meta = description.toolMeta;
    return { tools: meta ? tools.map(tool => ({ ...tool, _meta: { ...tool._meta, ...meta } })) : tools };
  }

  async call(scope: WorkbenchMcpScope, call: WorkbenchMcpToolCall): Promise<WorkbenchMcpToolStep> {
    const step = await this.step(scope, call);
    if (step.kind !== "result") return step;
    const toolName = readWorkbenchDeferredCall(call.name, call.arguments)?.tool ?? call.name;
    const threadId = async () => (await this.tools(scope.provider).caller(
      ProviderToolMetadataSchema.parse(call.meta ?? {}), call.signal, { clientScope: scope.clientScope },
    )).threadId;
    const transcript = (step.transcript ?? null) as WorkbenchToolTranscriptReference | null;
    return { kind: "result", result: await this.wireResult(scope, call.name, toolName, step.result, { threadId, transcript }, call.signal) };
  }

  private servedInCodeMode(name: string) {
    return CODE_MODE_SHELL_TOOLS.has(name)
      || this.listCommands().some(candidate => candidate.mcpCodeModeEligible && getWorkbenchAgentCommandToolName(candidate) === name);
  }

  /**
   * What the caller receives, after the transcript recorded the whole result. Oversized results spill, unless the tool's text is the
   * point or a code-mode script, not the model, reads it; a spill is noted on the recorded call, so readers know what the model got.
   * Providers whose model reads structured content instead of text get only the text, which carries every agent-facing line; the
   * shell declares an output schema, so its structured result stays.
   */
  private async wireResult(
    scope: WorkbenchMcpScope, calledName: string, toolName: string, whole: CallToolResult,
    caller: { threadId: () => Promise<string>; transcript: WorkbenchToolTranscriptReference | null }, signal: AbortSignal,
  ): Promise<CallToolResult> {
    const tools = this.tools(scope.provider);
    const description = await tools.describe();
    const scripted = Boolean(description.nestsCodeModeTools) && this.servedInCodeMode(calledName);
    const fullOutput = scripted
      || this.listCommands().some(candidate => candidate.mcpFullOutput && getWorkbenchAgentCommandToolName(candidate) === toolName);
    const { result, spill } = fullOutput ? { result: whole, spill: null } : await spillToolResult(whole, {
      save: async text => await this.spillToolOutput(caller.transcript?.threadId ?? await caller.threadId(), text),
      signal,
    });
    if (spill && caller.transcript && tools.transcript) {
      // A lost note only leaves the recorded result looking delivered whole; the call still answers.
      await tools.transcript.spilled(caller.transcript, spill).catch((error: unknown) => this.logTranscriptFailure("transcript spill note", error));
    }
    if (scripted && CODE_MODE_SHELL_TOOLS.has(toolName)) return withoutRepeatedShellOutput(result);
    if (toolName === WORKBENCH_SHELL_MCP_TOOL_NAME || result.structuredContent === undefined) return result;
    if (!description.modelReadsStructuredContent) return result;
    const { structuredContent: _transcriptOnly, ...text } = result;
    return text;
  }

  private async step(scope: WorkbenchMcpScope, call: WorkbenchMcpToolCall): Promise<WorkbenchMcpToolStep> {
    const tools = this.tools(scope.provider);
    try {
      const description = await tools.describe();
      const shape = readWorkbenchMcpInputShape(description, call);
      if (call.name === WORKBENCH_SHELL_MCP_TOOL_NAME) {
        const toolUseKey = readToolUseKey(description, shape, call);
        const shellInputSchema = getWorkbenchMcpShellInputSchema(shape);
        const input: WorkbenchShellInput & { parallel?: boolean; yield_ms?: number } = shellInputSchema.parse(
          await validateToolInput(shellInputSchema, call.arguments, call.name),
        );
        // A serial shell waits for its batch's earlier calls before anything about it is recorded or approved.
        if (toolUseKey && input.parallel !== true) {
          const turn = await this.batchTurn(scope, call, tools, toolUseKey, call.name, input);
          if (turn) return turn;
        }
        return await this.callShell(scope, call, input, tools, toolUseKey, shape.shellYields);
      }
      if (call.name === WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME && shape.shellYields) return await this.collectShell(scope, call, tools, false);
      if (call.name === WORKBENCH_SHELL_STOP_MCP_TOOL_NAME && shape.shellYields) return await this.collectShell(scope, call, tools, true);
      if (call.name === WORKBENCH_USER_MESSAGE_TOOL_NAME && description.hostsUserMessage) {
        await validateToolInput(UserMessageInputSchema, call.arguments, call.name);
        return { kind: "result", result: { content: [{ type: "text", text: WORKBENCH_USER_MESSAGE_DELIVERED }] } };
      }
      const { direct } = this.visibleCommands(this.listingScope(scope, description));
      // `mcp_call` reaches root-only, parent-only and capability-gated commands from any connection; `prepareCommand` gates each caller.
      const { deferred, direct: reachableDirect } = this.visibleCommands({ ...scope, projectLocal: true, subagent: false });
      const definition = direct.get(call.name);
      if (!definition) throw new McpError(ErrorCode.InvalidParams, `Tool ${call.name} not found`);
      const input = await validateToolInput(getWorkbenchMcpCommandInputSchema(definition, shape), call.arguments, call.name, staleToolListHint(call.name)) as object;
      const routing = McpRoutingFieldsSchema.parse(input);
      const workbenchServer = routing.server === WORKBENCH_MCP_SERVER_NAME;
      const transcript = { tool: call.name, input };
      if (definition === MCP_TOOLS_COMMAND && (workbenchServer || (!routing.server && deferred.size))) {
        const findable = await this.callerSearchableCommands(scope, call, tools, routing.query);
        const section = formatWorkbenchToolSection([...findable].map(([name, tool]) => this.toolSpec(name, tool, shape)), routing.query);
        const answered = workbenchServer
          ? await this.serveByHand(scope, call, tools, input, async () => textResult(section))
          : await this.callTool(definition, input, call.meta, scope.clientScope, call.requestId, call.signal, tools, {
            decorate: listed => ({ ...listed, content: [...listed.content, { type: "text", text: section }] }),
          });
        return { kind: "result", ...answered };
      }
      const target = definition === MCP_CALL_COMMAND && workbenchServer
        ? await this.workbenchTarget(new Map([...deferred, ...reachableDirect]), routing, shape)
        : { definition, input };
      const keep = definition === MCP_CALL_COMMAND && workbenchServer && routing.keep ? { keep: routing.keep, keepOnly: routing.keepOnly } : null;
      if (definition === MCP_CALL_COMMAND && workbenchServer && routing.keepOnly && !keep) throw new McpError(ErrorCode.InvalidParams, "keepOnly needs keep.");
      if (definition === MCP_CALL_COMMAND && workbenchServer && (routing.yield_ms !== undefined || routing.timeout_ms !== undefined)) {
        throw new McpError(ErrorCode.InvalidParams,
          "yield_ms and timeout_ms are for user-added servers' tools; give a Workbench tool its own fields in arguments.");
      }
      // The provider's call id orders this call in its tool batch; the provider reports each call's result there.
      const toolUseKey = call.batchTurns && !target.definition.effects.readOnly ? readToolUseKey(description, shape, call) : null;
      if (toolUseKey) {
        const turn = await this.batchTurn(scope, call, tools, toolUseKey, getWorkbenchAgentCommandToolName(target.definition), input);
        if (turn) return turn;
      }
      const { input: waitInput, timeoutMs } = splitWorkbenchMcpWaitTimeout(target.definition, shape, target.input);
      const { input: commandInput, yieldMs } = splitWorkbenchMcpYield(target.definition, shape, waitInput);
      if (target.definition.mcpRuntimeDrainPolicy === "preserve-across-reload") {
        if (keep) throw new McpError(ErrorCode.InvalidParams, `${getWorkbenchAgentCommandToolName(target.definition)} is a long wait, so its result cannot be kept.`);
        // Where calls yield, a user-server call given neither yield_ms nor timeout_ms is held to a short deadline.
        const yielding: YieldingCall | null = target.definition.mcpYields && shape.shellYields
          ? { yieldMs, callLabel: `${routing.server ?? ""}/${routing.tool ?? ""}` } : null;
        const bounded = yielding && yieldMs === null && routing.timeout_ms === undefined
          ? { ...commandInput, timeout_ms: WORKBENCH_TOOL_DEFAULT_TIMEOUT_MS } : commandInput;
        return await this.detachTool(target.definition, bounded, timeoutMs, call, scope.clientScope, tools, transcript, yielding);
      }
      const reveals = target.definition.mcpRevealsTools ?? [];
      const decorate = reveals.length || keep ? async (result: CallToolResult) => {
        const kept = keep ? await this.keepResult(scope, call, tools, keep, result) : result;
        return reveals.length ? await this.revealResult(scope, call, tools, reveals, kept) : kept;
      } : null;
      return {
        kind: "result",
        ...await this.callTool(target.definition, commandInput, call.meta, scope.clientScope, call.requestId, call.signal, tools, {
          transcript,
          ...decorate ? { decorate } : {},
        }),
      };
    } catch (error) {
      return { kind: "result", result: toolError(error) };
    }
  }

  /** Null once the call's batch turn is ready; otherwise the wait step, or the skipped or interrupted result. */
  private async batchTurn(
    scope: WorkbenchMcpScope, call: WorkbenchMcpToolCall, tools: WorkbenchProviderTools, key: string, toolName: string, input: object,
  ): Promise<WorkbenchMcpToolStep | null> {
    if (!call.batchTurn) return { kind: "batchTurn", key, toolName };
    if (call.batchTurn === "ready") return null;
    const text = call.batchTurn === "skipped" ? SKIPPED_AFTER_FAILURE_TEXT : BATCH_TURN_INTERRUPTION_TEXT;
    return {
      kind: "result",
      ...await this.observeTool(call.name, input, call.meta, scope.clientScope, call.signal, tools,
        async () => ({ content: [{ type: "text", text }], isError: true })),
    };
  }

  /** A successful call that means the agent needs other tools next carries their specs, once per agent context. */
  private async revealResult(
    scope: WorkbenchMcpScope, call: WorkbenchMcpToolCall, tools: WorkbenchProviderTools, toolIds: readonly string[], result: CallToolResult,
  ): Promise<CallToolResult> {
    if (result.isError) return result;
    const caller = await tools.caller(ProviderToolMetadataSchema.parse(call.meta ?? {}), call.signal, { clientScope: scope.clientScope });
    const text = await this.revealTools(caller.threadId, toolIds);
    return text ? { ...result, content: [...result.content, { type: "text", text }] } : result;
  }

  /** The caller's own thread keeps the result, so a connection serving many threads never crosses them. */
  private async keepResult(
    scope: WorkbenchMcpScope, call: WorkbenchMcpToolCall, tools: WorkbenchProviderTools,
    keep: { keep: string; keepOnly?: boolean | undefined }, result: CallToolResult,
  ) {
    const caller = await tools.caller(ProviderToolMetadataSchema.parse(call.meta ?? {}), call.signal, { clientScope: scope.clientScope });
    return await this.keepToolResult(caller.threadId, keep, result);
  }

  /** Any Workbench tool but the three that host this search, so a live thread reaches tools newer than its frozen list. */
  private async workbenchTarget(
    commands: ReadonlyMap<string, WorkbenchAgentCommandDefinition>, routing: z.infer<typeof McpRoutingFieldsSchema>,
    shape: WorkbenchMcpInputShape,
  ) {
    const name = routing.tool ?? "";
    const definition = commands.get(name);
    if (!definition || isMcpHostingCommand(definition)) {
      throw new McpError(ErrorCode.InvalidParams,
        `${WORKBENCH_MCP_SERVER_NAME}/${name} cannot run through mcp_call. Find Workbench tools with mcp_tools on server ${WORKBENCH_MCP_SERVER_NAME}.`);
    }
    // Deferred tools are often called without reading their schema, so a rejection shows it for one corrected retry.
    const expected = `${WORKBENCH_MCP_SERVER_NAME}/${name} ${formatMcpInputSchema(this.toolSpec(name, definition, shape).inputSchema)}\n`;
    // mcp_call's own away confirmation stands for the tool it runs, when that tool can ask the user.
    const schema = definition.inputSchema;
    const asksUser = schema instanceof z.ZodObject && CONFIRM_FIELD in schema.shape;
    const confirm = routing.confirm_block_until_user_availability && asksUser ? { [CONFIRM_FIELD]: true } : {};
    const input = await validateToolInput(
      getWorkbenchMcpCommandInputSchema(definition, shape), { ...routing.arguments ?? {}, ...confirm }, `${WORKBENCH_MCP_SERVER_NAME}/${name}`, expected,
    ) as object;
    return { definition, input };
  }

  /**
   * Long waits only prepare here; the ingress awaits them outside this generation, and whichever generation is
   * current when they end formats and records the outcome.
   */
  private async detachTool(
    definition: WorkbenchAgentCommandDefinition, input: object, timeoutMs: number | null, call: WorkbenchMcpToolCall,
    clientScope: string, tools: WorkbenchProviderTools, transcript: ToolTranscriptIdentity, yielding: YieldingCall | null = null,
  ): Promise<WorkbenchMcpToolStep> {
    const toolName = getWorkbenchAgentCommandToolName(definition);
    // A yielding call's command must outlive the call once it answers early.
    const caller = yielding ? linkWorkbenchMcpCallSignal(call.signal) : null;
    let registered: WorkbenchAgentMcpRegisteredCommand;
    try {
      registered = this.registerCommand(definition, input, clientScope, call.requestId, caller?.signal ?? call.signal, timeoutMs, yielding);
    } catch (error) {
      return { kind: "result", result: await this.commandFailure(definition, error, call.signal) };
    }
    const started = await this.startTranscript(transcript.tool, transcript.input, call.meta, clientScope, registered.signal, tools);
    if (started.kind === "failed") {
      registered.registration.unregister();
      return { kind: "result", result: started.result };
    }
    const threadId = this.waitingThread(tools, call.meta, clientScope, registered.signal);
    try {
      if (started.reference) registered.registration.setWorkbenchThreadId(started.reference.threadId);
    } catch (error) {
      registered.registration.unregister();
      return await this.finishedStep(tools, started.reference, await this.commandFailure(definition, error, registered.signal, threadId));
    }
    if (registered.signal.aborted) {
      registered.registration.unregister();
      return await this.finishedStep(
        tools, started.reference, await this.commandFailure(definition, registered.signal.reason, registered.signal, threadId),
      );
    }
    const prepared = await this.prepareCommand(
      definition, input, call.meta, clientScope, call.requestId, registered.signal, tools, registered, started.reference,
    );
    if (prepared.kind === "result") {
      prepared.unregister?.();
      return await this.finishedStep(tools, started.reference, prepared.result);
    }
    return {
      kind: "detached",
      call: {
        ...(this.injectedExecuteCommand ? { execute: this.injectedExecuteCommand } : {}),
        request: prepared.request,
        signal: prepared.signal,
        calledName: call.name,
        toolName,
        transcript: started.reference,
        ...(call.meta ? { meta: call.meta } : {}),
        unregister: prepared.unregister,
        ...(caller && yielding
          ? { yieldSignal: this.yieldSignal(yielding.yieldMs, registered.registration.earlyYield), unlinkCaller: caller.unlink }
          : {}),
      },
    };
  }

  /** Answers at the call's own `yield_ms`, if any, or once a steer ends its window. */
  private yieldSignal(yieldMs: number | null, earlyYield: AbortSignal | undefined) {
    return AbortSignal.any([...yieldMs === null ? [] : [this.createWaitDeadline(yieldMs)], ...earlyYield ? [earlyYield] : []]);
  }

  private registerCommand(
    definition: WorkbenchAgentCommandDefinition,
    input: object,
    clientScope: string,
    requestId: WorkbenchAgentMcpRequestId,
    signal: AbortSignal,
    timeoutMs: number | null = null,
    yielding: YieldingCall | null = null,
  ): WorkbenchAgentMcpRegisteredCommand {
    const registration = this.requestRegistry.register(clientScope, requestId, {
      owner: this.runtimeOwner,
      policy: definition.mcpRuntimeDrainPolicy,
      steerInterruptible: definition.mcpSteerInterruptible === true,
      waitsFor: definition.mcpWaitsFor?.(input),
      toolName: getWorkbenchAgentCommandToolName(definition),
      ...yielding ? { yields: yieldWindow(yielding.yieldMs), callLabel: yielding.callLabel } : {},
    });
    // The ingress keeps this signal across reloads, so the deadline runs from the original call.
    const deadline = timeoutMs === null ? [] : [this.createWaitDeadline(timeoutMs)];
    return { registration, signal: AbortSignal.any([signal, registration.signal, ...deadline]) };
  }

  async finish(scope: WorkbenchMcpScope, call: WorkbenchMcpDetachedCall, outcome: WorkbenchMcpCallOutcome, yieldedShellId?: string) {
    const tools = this.tools(scope.provider);
    // Providers that record their own calls (Codex) leave no reference, so the call's metadata names its thread instead.
    const threadId = async () => call.collect?.threadId
      ?? (await tools.caller(ProviderToolMetadataSchema.parse(call.meta ?? {}), call.signal, { clientScope: scope.clientScope })).threadId;
    let result: CallToolResult;
    if (call.shell) {
      result = "shellResult" in outcome
        ? await this.shellResult(call.shell, outcome.shellResult)
        : this.shellFailure("error" in outcome ? outcome.error : new Error("The shell finished without a result."), call.signal);
    } else if (call.collect) {
      result = "collected" in outcome
        ? outcome.collected
        : await this.shellWaitFailure(
          call.toolName, "error" in outcome ? outcome.error : new Error("The wait finished without a result."), call.signal, threadId,
        );
    } else {
      const definition = this.listCommands().find(candidate => getWorkbenchAgentCommandToolName(candidate) === call.toolName);
      result = "response" in outcome
        ? await this.commandResult(call.request, outcome.response, scope.provider)
        : await this.commandFailure(
          definition, "error" in outcome ? outcome.error : new Error("The command finished without a response."), call.signal, threadId,
        );
    }
    // Only rows learn these: a row that it yielded, which the transcript cannot record itself, and a wait row
    // which shell command or call it waits on, since that call's own row may be out of view.
    const recorded = withToolRowFacts(result, {
      ...(yieldedShellId ? { shellId: yieldedShellId } : {}),
      ...call.collect?.name ?? {},
    });
    const reference = call.transcript as WorkbenchToolTranscriptReference | null;
    const finished = await this.finishTranscript(tools, reference, recorded);
    return await this.wireResult(scope, call.calledName, call.toolName, finished, { threadId, transcript: reference }, call.signal);
  }

  /** The row stays running; only the call answers, with any output so far and the id `shell_wait` collects. */
  async yielded(_scope: WorkbenchMcpScope, call: WorkbenchMcpDetachedCall, shellId: string, outputTail: string): Promise<CallToolResult> {
    if (!call.shell) {
      return {
        content: [{
          type: "text",
          text: `Still running as call ${shellId}. Call ${WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME} with this shellId to collect the result, `
            + `or ${WORKBENCH_SHELL_STOP_MCP_TOOL_NAME} to stop it. It stops when your turn ends.`,
        }],
        isError: false,
      };
    }
    const result: CallToolResult = {
      content: [{
        type: "text",
        text: `Still running as shell ${shellId}. Output so far:\n${outputTail}\n`
          + `Call ${WORKBENCH_SHELL_WAIT_MCP_TOOL_NAME} with this shellId to collect the result. It stops when your turn ends.`,
      }],
      isError: false,
      structuredContent: { cwd: call.shell.cwd, exitCode: null, shell: call.shell.shell, shellId, stderr: "", stdout: outputTail },
    };
    try {
      await validateToolOutput(WorkbenchShellCallResultSchema, result, WORKBENCH_SHELL_MCP_TOOL_NAME);
      return result;
    } catch (error) {
      return toolError(error);
    }
  }

  /**
   * `shell_wait` and `shell_stop` are long waits: user steers interrupt them, `shell_wait`'s `timeoutMs` (short by default) ends it,
   * and they outlive reloads. Only the caller's own thread can stop or collect a yielded shell or call, so the caller resolves before
   * the wait detaches; `shell_stop` stops it first, then collects its stopped (or already finished) result.
   */
  private async collectShell(
    scope: WorkbenchMcpScope, call: WorkbenchMcpToolCall, tools: WorkbenchProviderTools, stop: boolean,
  ): Promise<WorkbenchMcpToolStep> {
    const schema = stop ? WorkbenchYieldedShellInputSchema : getWorkbenchMcpShellWaitInputSchema();
    const input: { shellId: string; timeoutMs?: number } = schema.parse(await validateToolInput(schema, call.arguments, call.name));
    const started = await this.startTranscript(call.name, input, call.meta, scope.clientScope, call.signal, tools);
    if (started.kind === "failed") return { kind: "result", result: started.result };
    let registration: ReturnType<WorkbenchAgentMcpRequestRegistry["register"]>;
    try {
      registration = this.requestRegistry.register(scope.clientScope, call.requestId, {
        owner: this.runtimeOwner, policy: "preserve-across-reload", steerInterruptible: true, ownWork: true, toolName: call.name,
      });
    } catch (error) {
      return await this.finishedStep(tools, started.reference, await this.shellWaitFailure(call.name, error, call.signal));
    }
    const timeoutMs = input.timeoutMs ?? (stop ? null : WORKBENCH_TOOL_DEFAULT_TIMEOUT_MS);
    const deadline = timeoutMs === null ? [] : [this.createWaitDeadline(timeoutMs)];
    const signal = AbortSignal.any([call.signal, registration.signal, ...deadline]);
    let threadId: WorkbenchThreadId;
    try {
      threadId = (await tools.caller(ProviderToolMetadataSchema.parse(call.meta ?? {}), signal, { clientScope: scope.clientScope })).threadId;
      registration.setWorkbenchThreadId(threadId);
    } catch (error) {
      registration.unregister();
      return await this.finishedStep(tools, started.reference, await this.shellWaitFailure(call.name, error, signal));
    }
    const denial = await this.refuseHandServedCall(threadId, call.name, input);
    if (denial) {
      registration.unregister();
      return await this.finishedStep(tools, started.reference, { isError: true, content: [{ type: "text", text: denial }] });
    }
    if (stop) this.requestRegistry.stopYieldedCall(threadId, input.shellId);
    registration.markDrainIndependent();
    return {
      kind: "detached",
      call: {
        collect: { shellId: input.shellId, threadId, name: this.requestRegistry.readBackgroundCallName(input.shellId) },
        signal, calledName: call.name, toolName: call.name, transcript: started.reference,
        unregister: registration.unregister,
      },
    };
  }

  /** Calls served here instead of by their command definition apply the mode and the thread's guards here. */
  private async refuseHandServedCall(threadId: string, toolName: string, input: object) {
    return await this.readModeToolDenial(threadId, toolName, input) ?? await this.checkToolGuards(threadId, toolName, input);
  }

  /** Answers a hand-served call with `answer` unless its mode or guards refuse it; either way the call is recorded. */
  private async serveByHand(
    scope: WorkbenchMcpScope, call: WorkbenchMcpToolCall, tools: WorkbenchProviderTools, input: object, answer: () => Promise<CallToolResult>,
  ) {
    return await this.observeTool(call.name, input, call.meta, scope.clientScope, call.signal, tools, async () => {
      let denial: string | null;
      try {
        const { threadId } = await tools.caller(ProviderToolMetadataSchema.parse(call.meta ?? {}), call.signal, { clientScope: scope.clientScope });
        denial = await this.refuseHandServedCall(threadId, call.name, input);
      } catch (error) {
        return toolError(error);
      }
      return denial ? { isError: true, content: [{ type: "text", text: denial }] } : await answer();
    });
  }

  /** A missing or foreign shell id is the agent's mistake, not a Workbench failure, so it is not logged. */
  private async shellWaitFailure(
    toolName: string, error: unknown, signal: AbortSignal, threadId: WaitingThread = async () => null,
  ): Promise<CallToolResult> {
    return await this.expectedWaitEnd(toolName, error, signal, threadId)
      ?? { content: [{ type: "text", text: sanitizeError(error) || "Workbench shell wait failed." }], isError: true };
  }

  /** A steer or the caller's own `timeoutMs` ending a wait is expected, not a failure. */
  private async expectedWaitEnd(toolName: string, error: unknown, signal: AbortSignal, threadId: WaitingThread): Promise<CallToolResult | null> {
    if (isWorkbenchAgentMcpSteerInterruption(error)) {
      // Expected, not a failure: an empty error result reaches agents as an opaque "Unknown error".
      const text = await this.waitInterruptionText(toolName, error, threadId);
      return withToolRowFacts<CallToolResult>({ content: [{ type: "text" as const, text }], isError: false }, {
        kind: "interruptedBySteer", version: 1,
      });
    }
    if (signal.aborted && error === signal.reason && isWorkbenchMcpWaitTimeout(error)) {
      return withToolRowFacts<CallToolResult>({ content: [{ type: "text" as const, text: waitTimeoutText(toolName) }], isError: false }, {
        kind: "timedOut", version: 1,
      });
    }
    return null;
  }

  /** The waiting thread's own rendering; an interruption from an older generation, or a failed render, keeps its plain message. */
  private async waitInterruptionText(toolName: string, error: Error, threadId: WaitingThread) {
    const source = readWorkbenchAgentMcpSteerSource(error);
    const render = this.renderWaitInterruption;
    if (!source || !render) return error.message;
    try {
      const thread = await threadId();
      return thread ? await render(thread, toolName, source) : error.message;
    } catch (failure) {
      this.log({ source: "MCP", subject: `${toolName} interruption text`, status: "failed", error: failure });
      return error.message;
    }
  }

  /** The thread a call belongs to, resolved only once something needs it. */
  private waitingThread(tools: WorkbenchProviderTools, meta: Record<string, unknown> | undefined, clientScope: string, signal: AbortSignal): WaitingThread {
    return async () => (await tools.caller(ProviderToolMetadataSchema.parse(meta ?? {}), signal, { clientScope })).threadId;
  }

  /**
   * Shells only prepare here: the ingress runs the command through the exec node, so neither an approval wait nor a
   * running command holds this generation or any provider generation. An older ingress gets the same steps inline.
   */
  private async callShell(
    scope: WorkbenchMcpScope, call: WorkbenchMcpToolCall, requested: WorkbenchShellInput & { yield_ms?: number },
    tools: WorkbenchProviderTools, toolUseKey: string | null, shellYields: boolean,
  ): Promise<WorkbenchMcpToolStep> {
    const started = await this.startTranscript("shell", requested, call.meta, scope.clientScope, call.signal, tools);
    if (started.kind === "failed") return { kind: "result", result: started.result };
    // Where shells yield, a command given neither yield_ms nor timeout_ms is held to a short deadline.
    const bounded = shellYields && requested.yield_ms === undefined && requested.timeout_ms === undefined
      ? { ...requested, timeout_ms: WORKBENCH_TOOL_DEFAULT_TIMEOUT_MS } : requested;
    const input = started.reference && this.isCompacting(started.reference.threadId)
      ? { ...bounded, timeout_ms: compactionShellTimeoutMs(bounded.timeout_ms) } : bounded;
    const finishFailure = async (error: unknown, signal: AbortSignal) =>
      await this.finishedStep(tools, started.reference, this.shellFailure(error, signal));
    // The recorded call already names its Workbench thread; unrecorded shells have no thread to restrict.
    const denial = started.reference ? await this.refuseHandServedCall(started.reference.threadId, WORKBENCH_SHELL_MCP_TOOL_NAME, input) : null;
    if (denial) return await this.finishedStep(tools, started.reference, { isError: true, content: [{ type: "text", text: denial }] });
    let limit: WorkbenchAgentMcpShellLimit | null;
    try {
      limit = started.reference ? await this.readShellLimit(started.reference.threadId, input.command) : null;
    } catch (error) {
      return await finishFailure(error, call.signal);
    }
    let registration: ReturnType<WorkbenchAgentMcpRequestRegistry["register"]>;
    const shellItemReferences = this.itemReferences(started.reference, call.meta);
    // Only an ingress that backgrounds shells may let the command stop following its call.
    const yields = shellYields && call.detachableShell === true;
    try {
      registration = this.requestRegistry.register(scope.clientScope, call.requestId, {
        owner: this.runtimeOwner, steerInterruptible: false, toolName: "shell",
        ...yields ? { yields: yieldWindow(input.yield_ms ?? null) } : {},
        ...(toolUseKey ? { toolUseKey } : {}),
        shellItem: {
          references: shellItemReferences, command: input.command,
          ...(started.reference ? { threadId: started.reference.threadId } : {}),
          ...(limit ? { limit } : {}),
        },
      });
    } catch (error) {
      return await finishFailure(error, call.signal);
    }
    registration.markDrainIndependent();
    const caller = yields ? linkWorkbenchMcpCallSignal(call.signal) : null;
    const signal = AbortSignal.any([caller?.signal ?? call.signal, registration.signal]);
    let prepared: WorkbenchPreparedShell;
    let executeShell = this.injectedExecuteShell;
    try {
      const context = {
        clientScope: scope.clientScope,
        ...(started.reference ? { itemId: started.reference.itemId, turnId: started.reference.turnId } : {}),
      };
      // A mirrored thread's commands run in its peer's folder; the call's own executor runs them there.
      const mirrored = await this.routeMirrorShell(input, call.meta, context, signal, tools);
      if (mirrored) {
        executeShell = async (_run, runSignal) => await mirrored.execute(runSignal, registration.shellQueue);
        prepared = mirrored.prepared;
      } else {
        prepared = await this.prepareShell(input, call.meta, context, signal, tools);
      }
    } catch (error) {
      caller?.unlink();
      registration.unregister();
      return await finishFailure(error, signal);
    }
    const detached: WorkbenchMcpDetachedCall = {
      ...(executeShell ? { executeShell } : {}),
      shell: prepared, signal, calledName: call.name, toolName: "shell", transcript: started.reference,
      ...(call.meta ? { meta: call.meta } : {}),
      unregister: registration.unregister,
      ...(registration.shellQueue ? { shellQueue: registration.shellQueue } : {}),
      // The yield clock starts once the command is admitted, so an approval wait never counts against it; a steer yields at once.
      ...(caller ? { yieldSignal: this.yieldSignal(input.yield_ms ?? null, registration.earlyYield), unlinkCaller: caller.unlink } : {}),
    };
    if (call.detachableShell) return { kind: "detached", call: detached };
    let outcome: WorkbenchMcpCallOutcome;
    try {
      const shellResult = executeShell
        ? await executeShell(prepared.run, signal, registration.shellQueue)
        : await this.requestRegistry.executeShell(prepared.run, signal, registration.shellQueue);
      outcome = signal.aborted ? { error: signal.reason } : { shellResult };
    } catch (error) {
      outcome = { error };
    } finally {
      registration.unregister();
    }
    return { kind: "result", result: await this.finish(scope, detached, outcome) };
  }

  /** The peer route of a mirrored caller's shell, or null to run it here; leaving the peer's sandbox still asks here. */
  private async routeMirrorShell(
    input: WorkbenchShellInput, meta: Record<string, unknown> | undefined, context: ProviderToolRequestContext,
    signal: AbortSignal, tools: WorkbenchProviderTools,
  ) {
    if (!this.mirrorShell) return null;
    const caller = await tools.caller(ProviderToolMetadataSchema.parse(meta ?? {}), signal, context);
    return await this.mirrorShell.route(caller, input, async cwd => {
      if (!this.approveHostedShell) throw new Error("Workbench approval is unavailable for outside-sandbox commands.");
      const decision = await this.approveHostedShell({
        caller,
        subject: {
          kind: "command", command: input.command, cwd, commandActions: [],
          justification: input.justification?.trim() || null, networkTarget: null, rememberable: false,
        },
        itemId: context.itemId ?? null,
        turnId: context.turnId ?? null,
        ...input.confirm_block_until_user_availability ? { confirmBlockUntilUserAvailability: true as const } : {},
      }, signal);
      if (decision.kind === "decline") throw new Error(decision.feedback ?? "Outside-sandbox execution was declined.");
    });
  }

  /** Every shell call goes through Workbench admission; only leaving the sandbox needs the approval port. */
  private async prepareShell(
    input: WorkbenchShellInput, meta: Record<string, unknown> | undefined, context: ProviderToolRequestContext,
    signal: AbortSignal, tools: WorkbenchProviderTools,
  ) {
    const metadata = ProviderToolMetadataSchema.parse(meta ?? {});
    const approve = this.approveHostedShell ?? (async () => {
      throw new Error("Workbench approval is unavailable for outside-sandbox commands.");
    });
    return await WorkbenchToolAdmissionController.prepareShell({
      tools, approve, ...this.ensureScratch ? { scratch: this.ensureScratch } : {},
    }, input, metadata, signal, context);
  }

  private async shellResult(shell: WorkbenchPreparedShell, run: WorkbenchShellRunResult): Promise<CallToolResult> {
    const structured = { ...run, cwd: shell.cwd, shell: shell.shell };
    const result: CallToolResult = {
      content: [{ type: "text", text: `Exit code: ${structured.exitCode}\nOutput:\n${getWorkbenchShellAggregatedOutput(structured)}` }],
      isError: false,
      structuredContent: structured,
    };
    try {
      await validateToolOutput(WorkbenchShellResultSchema, result, WORKBENCH_SHELL_MCP_TOOL_NAME);
      return result;
    } catch (error) {
      return toolError(error);
    }
  }

  /** Every reference naming a call's transcript item: Workbench-recorded items by item id; Codex records its own, named by the call id it sends. */
  private itemReferences(reference: WorkbenchToolTranscriptReference | null | undefined, meta: Record<string, unknown> | undefined) {
    const nativeCallId = typeof meta?.callId === "string" && meta.callId ? meta.callId : null;
    return [reference?.itemId, nativeCallId].filter((value): value is string => Boolean(value));
  }

  /** A command that ran before it failed or was stopped keeps what it printed, for its agent and its row alike. */
  private shellFailure(error: unknown, signal: AbortSignal): CallToolResult {
    const printed = readWorkbenchShellPartialOutput(error);
    const failed = (text: string): CallToolResult => ({
      content: [{ type: "text", text: printed ? `${text}\nOutput:\n${getWorkbenchShellAggregatedOutput(printed)}` : text }],
      isError: true,
    });
    // Expected, not a failure: a stop by the user, the agent, the turn ending or a shell policy already names what happened.
    if (signal.aborted && isWorkbenchAgentMcpCallStop(signal.reason)) return failed((signal.reason as Error).message);
    if (isWorkbenchAgentMcpCallStop(error)) return failed((error as Error).message);
    // Only a queued shell is steer-interruptible, so the command never ran; an error keeps it a readable failed command.
    if (signal.aborted && isWorkbenchAgentMcpSteerInterruption(signal.reason)) return failed(QUEUED_SHELL_STEER_INTERRUPTION_TEXT);
    const message = sanitizeError(error) || "Workbench shell tool call failed.";
    // `wb shell` keeps out of the CLI log, so its failures are logged here.
    if ((!signal.aborted || error !== signal.reason) && !this.isShuttingDown()) this.log({ source: "MCP", subject: "wb shell", status: "failed", error: message });
    return failed(`Workbench shell failed: ${message}`);
  }

  private async callTool(
    definition: WorkbenchAgentCommandDefinition,
    input: object,
    meta: Record<string, unknown> | undefined,
    clientScope: string,
    requestId: WorkbenchAgentMcpRequestId,
    signal: AbortSignal,
    tools: WorkbenchProviderTools,
    {
      decorate = result => result,
      transcript = { tool: getWorkbenchAgentCommandToolName(definition), input },
    }: { decorate?: (result: CallToolResult) => CallToolResult | Promise<CallToolResult>; transcript?: ToolTranscriptIdentity } = {},
  ): Promise<TranscribedResult> {
    const execute = async (reference: WorkbenchToolTranscriptReference | null) =>
      await decorate(await this.executeTool(definition, input, meta, clientScope, requestId, signal, tools, reference));
    if (definition.hideMcpTranscript) {
      return this.observeTool(transcript.tool, {}, meta, clientScope, signal, tools, execute,
        result => ({ content: [], isError: result.isError === true }));
    }
    return this.observeTool(transcript.tool, transcript.input, meta, clientScope, signal, tools, execute);
  }

  private listCommands() {
    return listWorkbenchAgentCommands(this.getReloadScopeCatalog(), "agent");
  }

  /** The exact tool list a root Workbench-project thread on this provider is served, for prompt-cost accounting. */
  async listToolSpecs(provider: string, signal: AbortSignal = new AbortController().signal) {
    return await this.audienceToolSpecs({ provider, subagent: false, projectLocal: true }, signal);
  }

  /** Hash of the tool specs one audience is served; equal across restarts and reloads unless a served spec changed. */
  async toolFingerprint(audience: Omit<WorkbenchMcpScope, "clientScope">) {
    return createHash("sha256").update(JSON.stringify(await this.audienceToolSpecs(audience))).digest("hex");
  }

  /** The tool specs one audience's sessions preload. */
  async audienceToolSpecs(audience: Omit<WorkbenchMcpScope, "clientScope">, signal: AbortSignal = new AbortController().signal) {
    return (await this.describe({ clientScope: LEGACY_MCP_CLIENT_SCOPE, ...audience }, signal, { batchTurns: true, shellYields: true })).tools;
  }

  listInstructionTools(): WorkbenchInstructionTool[] {
    return listWorkbenchInstructionTools(this.listCommands());
  }

  private async observeTool(
    tool: string, input: object, meta: Record<string, unknown> | undefined, clientScope: string, signal: AbortSignal,
    tools: WorkbenchProviderTools, execute: (reference: WorkbenchToolTranscriptReference | null) => Promise<CallToolResult>,
    capture: (result: CallToolResult) => CallToolResult = result => result,
  ): Promise<TranscribedResult> {
    const started = await this.startTranscript(tool, input, meta, clientScope, signal, tools);
    if (started.kind === "failed") return { result: started.result, transcript: null };
    const result = await execute(started.reference);
    return { result: await this.finishTranscript(tools, started.reference, capture(result), result), transcript: started.reference };
  }

  private async startTranscript(
    tool: string, input: object, meta: Record<string, unknown> | undefined, clientScope: string, signal: AbortSignal,
    tools: WorkbenchProviderTools,
  ): Promise<{ kind: "started"; reference: WorkbenchToolTranscriptReference | null } | { kind: "failed"; result: CallToolResult }> {
    try {
      return {
        kind: "started",
        reference: tools.transcript ? await tools.transcript.start({
          tool, arguments: ProviderToolMetadataSchema.parse(input), metadata: ProviderToolMetadataSchema.parse(meta ?? {}),
        }, signal, { clientScope }) : null,
      };
    } catch (error) {
      this.logTranscriptFailure(`${tool} transcript admission`, error);
      return { kind: "failed", result: { content: [{ type: "text", text: "Tool was not executed because transcript admission failed." }], isError: true } };
    }
  }

  private async finishedStep(
    tools: WorkbenchProviderTools, reference: WorkbenchToolTranscriptReference | null, result: CallToolResult,
  ): Promise<WorkbenchMcpToolStep> {
    return { kind: "result", result: await this.finishTranscript(tools, reference, result), transcript: reference };
  }

  private logTranscriptFailure(subject: string, error: unknown) {
    if (this.isShuttingDown()) return;
    this.log({ source: "MCP", subject, status: "failed", error: sanitizeError(error) });
  }

  private async finishTranscript(
    tools: WorkbenchProviderTools,
    reference: WorkbenchToolTranscriptReference | null,
    capturedResult: CallToolResult,
    returnedResult: CallToolResult = capturedResult,
  ): Promise<CallToolResult> {
    if (!reference || !tools.transcript) return returnedResult;
    try {
      await tools.transcript.finish(reference, ProviderToolResultSchema.parse(capturedResult));
      return returnedResult;
    } catch (error) {
      this.logTranscriptFailure("transcript finish", error);
      return {
        ...returnedResult, isError: true,
        content: [...returnedResult.content, {
          type: "text",
          text: "Operation finished, but transcript recording failed. The original result is retained above. Do not retry the operation.",
        }],
      };
    }
  }

  private async executeTool(
    definition: WorkbenchAgentCommandDefinition,
    input: object,
    meta: Record<string, unknown> | undefined,
    clientScope: string,
    requestId: WorkbenchAgentMcpRequestId,
    signal: AbortSignal,
    tools: WorkbenchProviderTools,
    transcript: WorkbenchToolTranscriptReference | null,
  ): Promise<CallToolResult> {
    const prepared = await this.prepareCommand(definition, input, meta, clientScope, requestId, signal, tools, undefined, transcript);
    if (prepared.kind === "result") {
      prepared.unregister?.();
      return prepared.result;
    }
    try {
      const upstream = await this.executeCommand(prepared.request, prepared.signal);
      if (prepared.signal.aborted) throw prepared.signal.reason;
      return await this.commandResult(prepared.request, upstream, prepared.harness);
    } catch (error) {
      return await this.commandFailure(definition, error, prepared.signal, this.waitingThread(tools, meta, clientScope, prepared.signal));
    } finally {
      prepared.unregister();
    }
  }

  /** Register, resolve the caller and build the command; failures come back as finished results. */
  private async prepareCommand(
    definition: WorkbenchAgentCommandDefinition,
    input: object,
    meta: Record<string, unknown> | undefined,
    clientScope: string,
    requestId: WorkbenchAgentMcpRequestId,
    signal: AbortSignal,
    tools: WorkbenchProviderTools,
    registered?: WorkbenchAgentMcpRegisteredCommand,
    /** The call's transcript item, which the user stops the command by. */
    transcript: WorkbenchToolTranscriptReference | null = null,
  ): Promise<
    | { kind: "ready"; harness: WorkbenchHarness; request: WorkbenchAgentCommandRequest; signal: AbortSignal; unregister: () => void }
    | { kind: "result"; result: CallToolResult; unregister?: () => void }
  > {
    let unregister: (() => void) | undefined;
    try {
      const toolName = getWorkbenchAgentCommandToolName(definition);
      const { registration, signal: registeredSignal } = registered
        ?? this.registerCommand(definition, input, clientScope, requestId, signal);
      unregister = registration.unregister;
      signal = registeredSignal;
      const caller = await tools.caller(ProviderToolMetadataSchema.parse(meta ?? {}), signal, { clientScope });
      if (signal.aborted) throw signal.reason;
      registration.setWorkbenchThreadId(caller.threadId);
      registration.setStopReferences(this.itemReferences(transcript, meta));
      // Root status follows the thread's own cwd, never a `workdir`.
      const workbenchRoot = this.isWorkbenchRootCaller(caller);
      const refusal = await refuseWorkbenchCommandCaller(
        definition,
        { harness: caller.harness, workbenchRoot },
        { isSubagent: async () => await this.isManagedSubagentCaller(caller), readCapabilities: this.readLocalCapabilities },
      );
      const denial = refusal ? describeWorkbenchCommandRefusal(refusal, toolName, caller.harness) : await this.readModeToolDenial(caller.threadId, toolName, input);
      if (denial) return { kind: "result", unregister, result: { isError: true, content: [{ type: "text" as const, text: denial }] } };
      if (!COMPACTION_UNCAPPED_TOOLS.has(toolName) && this.isCompacting(caller.threadId)) {
        registration.capWhileCompacting(COMPACTION_TOOL_TIMEOUT_MS.default, COMPACTION_TOOL_STOP_TEXT);
      }
      const { input: commandInput, cwd } = await resolveWorkbenchMcpWorkdir(definition, input, caller.cwd);
      if (definition.mcpShellPolicyCommand) {
        const command = definition.mcpShellPolicyCommand(commandInput);
        const limit = await this.readShellLimit(caller.threadId, command);
        if (limit) registration.capByShellPolicy(limit, command);
      }
      if (signal.aborted) throw signal.reason;
      const request = await definition.buildRequestFromJson(commandInput, {
        callerHarness: caller.harness,
        callerThreadId: caller.threadId,
        cwd,
        knownToolIds: new Set(this.listInstructionTools().map(tool => tool.id)),
        workbenchRoot,
        ...this.isDaemonCaller(caller) ? { machineScope: true as const } : {},
        workbenchOrigin: this.daemonOrigin,
        checkGuards: async (guardedTool, guardedInput) => await this.checkToolGuards(caller.threadId, guardedTool, guardedInput),
      });
      if (definition.mcpSteerInterruptible === "while-waiting") {
        Object.defineProperty(request, "waitPhase", { configurable: true, enumerable: false, value: registration.waitPhase });
      }
      if (
        request.waitForReload
        || definition.mcpRuntimeDrainPolicy === "preserve-across-reload"
      ) {
        registration.markDrainIndependent();
      }
      return { kind: "ready", harness: caller.harness, request, signal, unregister };
    } catch (error) {
      return {
        kind: "result", unregister, result: await this.commandFailure(definition, error, signal, this.waitingThread(tools, meta, clientScope, signal)),
      };
    }
  }

  private async commandResult(request: WorkbenchAgentCommandRequest, upstream: Response, harness: WorkbenchHarness): Promise<CallToolResult> {
    const text = await upstream.text();
    const tools = this.listInstructionTools();
    const formatTool = (id: string) => formatWorkbenchToolReference(id, null, harness, tools) ?? `\`${id}\``;
    return toWorkbenchToolCallResult(adaptWorkbenchAgentCliResponse({ formatTool, httpOk: upstream.ok, request, text }));
  }

  /** `definition` is absent only when a reload dropped the command between a wait's start and its end. */
  private async commandFailure(
    definition: WorkbenchAgentCommandDefinition | undefined, error: unknown, signal: AbortSignal, threadId: WaitingThread = async () => null,
  ): Promise<CallToolResult> {
    const ended = await this.expectedWaitEnd(definition ? getWorkbenchAgentCommandToolName(definition) : "the same tool", error, signal, threadId);
    if (ended) return ended;
    // Expected, not a failure: the user stopped the call from its row, and the stop names what happened.
    if (signal.aborted && isWorkbenchAgentMcpCallStop(signal.reason)) {
      return { content: [{ type: "text" as const, text: (signal.reason as Error).message }], isError: true };
    }
    const message = sanitizeError(error) || "Workbench MCP tool call failed.";
    if (definition?.words[0] === "git" && (definition.words[1] === "arc" || definition.words[1] === "plan")) {
      const failure = createGitArcFailureFromError("unknown", error);
      return {
        content: [{ type: "text" as const, text: formatGitArcFailureReceipt(failure) }],
        isError: true,
        structuredContent: { kind: "failure", version: 1, failure },
      };
    }
    return { content: [{ type: "text" as const, text: `Workbench tool call failed: ${message}` }], isError: true };
  }
}
