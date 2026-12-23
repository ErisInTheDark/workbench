/*
 * Exports:
 * - default WorkbenchAgentCommandController: parse native-shell wb argv, telling Workbench-run callers from agents by run token, and execute
 *   structured commands while preserving direct-port lifecycles; an agent's matched commands are recorded as its turn's `wb` tool items.
 */
import { defaultProviderKey } from "workbench-shared/workbench/provider/provider-registrations";
import type http from "node:http";
import { requestDisconnectAbort } from "workbench-shared/http/request-disconnect-abort";
import type { NativeThreadId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { SUBAGENT_IDENTITIES_KEY } from "workbench-shared/workbench/thread/subagent-identity";
import { createUserFileMessageResult } from "workbench-shared/workbench/thread/user-file-message";
import { WORKBENCH_USER_FILE_MESSAGE_PATH } from "../lib/workbench/commands/message-command-definitions";

import {
  parseWorkbenchAgentCliCommand,
  type WorkbenchAgentCliRequest,
} from "../lib/workbench/cli/workbench-agent-cli-commands";
import {
  adaptWorkbenchAgentCliResponse, failedWorkbenchToolCallResult, toWorkbenchToolCallResult, type WorkbenchToolCallResult,
} from "../lib/workbench/cli/workbench-agent-cli-responses";
import type WorkbenchCliCallTranscript from "./WorkbenchCliCallTranscript";
import type { WorkbenchCliCallRecording } from "./WorkbenchCliCallTranscript";
import { formatWorkbenchCliTool } from "../lib/workbench/commands/workbench-agent-command-registry";
import type { WorkbenchHarness, WorkbenchLocalCapabilitySettings, WorkbenchReloadDirtSnapshot } from "workbench-shared/types";
import type { DaemonReloadScopeDescriptor } from "workbench-shared/workbench/daemon-reload";
import type { JsonRpcRequest, JsonRpcResponse } from "../bridge-types";
import WorkbenchAgentCommandLogger, { type WorkbenchAgentCommandFailureReader } from "./WorkbenchAgentCommandLogger";
import WorkbenchMarkdownTocController from "./WorkbenchMarkdownTocController";
import WorkbenchRipgrepController from "../project/WorkbenchRipgrepController";
import WorkbenchAgentCommandLiveScenarioController from "./WorkbenchAgentCommandControllerLiveScenario";
import { isWorkbenchRunToken, WORKBENCH_RUN_TOKEN_FORM_FIELD } from "../exec/workbench-run-tokens";

const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;
const MAX_VIS_RENDER_BODY_BYTES = 24 * 1024 * 1024;
const RELOAD_POLL_INTERVAL_MS = 250;
type ThreadFinderAction = "list" | "show" | "attachment";
const THREAD_FINDER_ROUTES: Readonly<Record<string, ThreadFinderAction | undefined>> = {
  "/api/thread-list": "list", "/api/thread-show": "show", "/api/thread-attachment": "attachment",
};
interface WorkbenchAgentDirectPort {
  executeMessageWaitRequest?: (body: object, signal: AbortSignal, lifetimeSignal?: AbortSignal) => Promise<Response>;
  executeSubagentQueueRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeSkillRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  resolveCaller?: (threadId: string, cwd: string, harness: string) => Promise<{
    threadId: WorkbenchThreadId;
    nativeThreadId: NativeThreadId;
    harness: WorkbenchHarness;
    subagent?: boolean;
  }>;
  patchClaims?: (harness: string, input: { raw: string; callerThreadId: string | null }, signal: AbortSignal) => Promise<string>;
  executeBrowseRequest(body: Buffer, signal: AbortSignal): Promise<Response>;
  /** `lifetimeSignal` is the original invocation a reload replays; approvals it opens belong to it. */
  executeGitArcRequest?: (body: object, signal: AbortSignal, lifetimeSignal?: AbortSignal, waitPhase?: (waiting: boolean) => void) => Promise<Response>;
  executeQuestionnaireRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeThreadGitRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeThreadRecallRequest?: (request: WorkbenchAgentCliRequest, signal: AbortSignal) => Promise<Response>;
  executeThreadSummary?: (body: object, signal: AbortSignal) => Promise<Response>;
  /** `thread list`, `thread show` and `thread attachment`. */
  executeThreadFinder?: (action: ThreadFinderAction, body: object, signal: AbortSignal) => Promise<Response>;
  /** `act` calls: a personal agent acting for the user. */
  executeDelegation?: (body: object, signal: AbortSignal) => Promise<Response>;
  /** `wb network request`: a long wait on the user's network prompts. */
  executeNetworkRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeTokenCount?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeTranscriptQuery?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeShellAudit?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeSocketSpy?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeMcpSpy?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeHeapSnapshot?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeCpuProfile?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeClaimStats?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeToolStats?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeRunStats?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeFeedbackSubmit?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeFeedbackMark?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeTodoRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeTaskSliceRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeThreadStateRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeCompactionRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  /** Why the caller's current workflow mode denies a tool, or null. */
  readModeToolDenial?: (threadId: string, toolName: string, input?: unknown) => Promise<string | null>;
  /** The caller's tool guards on one call's rendered input: null lets it through, otherwise the refusal. */
  checkToolGuards?: (threadId: string, toolName: string, input: object) => Promise<string | null>;
  /** Records an agent's matched commands as `wb` tool items of its live turn. */
  cliCalls?: Pick<WorkbenchCliCallTranscript, "begin">;
  executeMcpRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeVisRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  /** Hands piped project-command output to the vis run waiting on `runId`; false when no run waits. */
  acceptVisRender?: (runId: string, content: string) => boolean;
  executeFeedbackStats?: (body: object, signal: AbortSignal) => Promise<Response>;
  executeFileRemoval?: (body: object, signal: AbortSignal) => Promise<Response>;
  /** Command parsing admits human access and explicitly opted-in managed reads. */
  executeProjectStoreRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  /** Warms a virtual repository; the owner refuses while its runtime is unavailable. */
  executeRepoWarm?: (body: object, signal: AbortSignal) => Promise<Response>;
  /** `wb web` searches and page fetches. */
  executeWebRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  /** `wb html` outlines, text searches and section reads. */
  executeHtmlRequest?: (body: object, signal: AbortSignal) => Promise<Response>;
  /** Live local capability settings deciding which capability-gated commands the CLI offers. */
  readLocalCapabilities?: () => Promise<WorkbenchLocalCapabilitySettings>;
  /** Bulk-fetches a virtual repository subtree before wb rg walks it; other paths are ignored. */
  hydrateRepoPath?: (absolutePath: string, signal: AbortSignal) => Promise<void>;
  executeSessionRequest(request: { body: Buffer; method: string; url: string }, signal: AbortSignal): Promise<Response>;
  getReloadScopeCatalog?: () => readonly DaemonReloadScopeDescriptor[];
  readReloadDirtSnapshot?: () => WorkbenchReloadDirtSnapshot;
  /** Go sidecars whose bundled executable is missing or older than their sources; `wb dirt` lists their build scripts. */
  readStaleNativeBuilds?: () => Promise<Array<{ label: string; buildScript: string }>>;
  /** `wb dirt` ownership queries: which scopes claimed or given files need, or what one scope owns. */
  executeReloadOwnership?: (body: object, signal: AbortSignal) => Promise<Response>;
  /** `signal` is the caller's; a subagent wait ends as soon as it aborts. */
  requestManagedThread?: (message: JsonRpcRequest, signal?: AbortSignal, lifetimeSignal?: AbortSignal) => Promise<JsonRpcResponse>;
  workbenchProjectRoot?: string;
}

interface WorkbenchAgentCommandActiveRequest {
  completion: Promise<void>;
  controller: AbortController;
  label: string;
  startedAt: number;
}

const UNCONFIGURED_DIRECT_PORT: WorkbenchAgentDirectPort = {
  executeBrowseRequest: async () => { throw new Error("Direct Browse dispatch is not configured."); },
  executeSessionRequest: async () => { throw new Error("Direct Browse session dispatch is not configured."); },
};

const SUBAGENT_ACTION_METHODS = {
  create: "workbench/subagent/create",
  list: "workbench/subagent/list",
  profiles: "workbench/subagent/profiles",
  settle: "workbench/subagent/settle",
  stop: "workbench/subagent/stop",
} as const;

/** Actions that answer in text and may wait, so they follow the caller's cancellation. */
const SUBAGENT_TEXT_ACTION_METHODS = {
  approval: "workbench/subagent/approval",
  forward: "workbench/subagent/forward",
  shellPolicy: "workbench/subagent/shell-policy",
  wait: "workbench/subagent/wait",
} as const;

async function readBody(request: http.IncomingMessage, limit = MAX_REQUEST_BODY_BYTES) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > limit) throw new Error("Workbench agent command request is too large.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendText(response: http.ServerResponse, status: number, text: string) {
  if (response.destroyed || response.writableEnded) return;
  response.statusCode = status;
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "text/plain; charset=utf-8");
  response.end(text);
}

function waitForDelay(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const finish = (operation: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      operation();
    };
    const abort = () => finish(() => reject(signal.reason));
    const timer = setTimeout(() => finish(resolve), ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** Streams the answer through as it arrives; returns what it streamed, for the call's transcript row. */
async function writeNativeResponse(response: http.ServerResponse, upstream: Response, signal: AbortSignal) {
  response.statusCode = upstream.status;
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", upstream.headers.get("content-type") ?? "text/plain; charset=utf-8");
  if (!upstream.body) {
    response.end();
    return "";
  }
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let streamed = "";
  const abort = () => void reader.cancel(signal.reason).catch(() => undefined);
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done) break;
      response.write(Buffer.from(chunk.value));
      streamed += decoder.decode(chunk.value, { stream: true });
    }
    if (!response.destroyed && !response.writableEnded) response.end();
    return streamed + decoder.decode();
  } finally {
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

function isLoopbackAddress(address: string | undefined) {
  if (!address) return false;
  const normalized = address.toLowerCase().split("%")[0];
  return normalized === "::1"
    || normalized === "127.0.0.1"
    || normalized.startsWith("127.")
    || normalized.startsWith("::ffff:127.");
}

export default class WorkbenchAgentCommandController {
  private readonly activeRequests = new Set<WorkbenchAgentCommandActiveRequest>();
  private acceptingRequests = true;
  private readonly markdownToc = new WorkbenchMarkdownTocController();
  private readonly ripgrep: Pick<WorkbenchRipgrepController, "execute">;
  private readonly liveScenarios: WorkbenchAgentCommandLiveScenarioController | null;

  constructor(
    private readonly daemonOrigin: string,
    private readonly direct: WorkbenchAgentDirectPort = UNCONFIGURED_DIRECT_PORT,
    private readonly fetchRequest: typeof fetch = fetch,
    ripgrep?: Pick<WorkbenchRipgrepController, "execute">,
    private readonly commandLogger = new WorkbenchAgentCommandLogger(),
  ) {
    this.liveScenarios = direct.workbenchProjectRoot
      ? new WorkbenchAgentCommandLiveScenarioController(direct.workbenchProjectRoot)
      : null;
    this.ripgrep = ripgrep ?? new WorkbenchRipgrepController({ hydrate: direct.hydrateRepoPath });
  }

  async handleHttpRequest(request: http.IncomingMessage, response: http.ServerResponse) {
    if (!this.acceptingRequests) {
      sendText(response, 503, "Workbench agent commands are draining for reload.\n");
      return;
    }
    const controller = requestDisconnectAbort(request, response, "Workbench agent command client disconnected.");
    const active = {
      completion: Promise.resolve(),
      controller,
      label: "wb command admission",
      startedAt: Date.now(),
    };
    active.completion = this.completeHttpRequest(request, response, controller.signal, active)
      .finally(() => { this.activeRequests.delete(active); });
    this.activeRequests.add(active);
    void active.completion;
  }

  beginRuntimeDrain() {
    this.acceptingRequests = false;
    for (const active of this.activeRequests) {
      active.controller.abort(new Error("Workbench agent command was cancelled by a user-authorized reload."));
    }
  }

  async dispose() {
    this.beginRuntimeDrain();
    await Promise.allSettled([...this.activeRequests].map(({ completion }) => completion));
  }

  listRuntimeDrainPending() {
    const now = Date.now();
    return [...this.activeRequests].map(({ label, startedAt }) => ({
      ageMs: Math.max(0, now - startedAt),
      label,
    }));
  }

  private async completeHttpRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    requestSignal: AbortSignal,
    active: WorkbenchAgentCommandActiveRequest,
  ) {
    // A recorded call also stops from its transcript row.
    let signal = requestSignal;
    let recording: WorkbenchCliCallRecording | null = null;
    let result: WorkbenchToolCallResult | null = null;
    try {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        sendText(response, 403, "Workbench agent commands are available only over loopback.\n");
        return;
      }
      // Piped vis output may reach the vis document limit, URL-encoded; only that route admits it.
      const visRender = new URL(request.url ?? "/", "http://localhost").searchParams.get("input") === "vis-render";
      const form = new URLSearchParams(await readBody(request, visRender ? MAX_VIS_RENDER_BODY_BYTES : MAX_REQUEST_BODY_BYTES));
      const argv = form.getAll("arg");
      const cwd = form.get("cwd")?.trim() || "";
      const callerThreadId = form.get("callerThreadId")?.trim() || null;
      const callerHarness = form.get("callerHarness")?.trim() || defaultProviderKey;
      const workbenchOrigin = form.get("workbenchOrigin")?.trim() || this.daemonOrigin;
      active.label = `wb ${argv[0]?.trim() || "command"}`;
      if (!cwd || argv.length > 256 || argv.some((arg) => arg.length > 65_536 || arg.includes("\0"))) {
        sendText(response, 400, "A valid Workbench agent command request is required.\n");
        return;
      }
      if (visRender || (argv[0] === "vis" && argv[1] === "render")) {
        const runId = argv.length === 4 && argv[0] === "vis" && argv[1] === "render" && argv[2] === "--run" ? argv[3]! : null;
        if (!visRender || !runId || !this.direct.acceptVisRender) {
          sendText(response, 400, "wb vis render only accepts piped output: <command> | wb vis render --run <id>\n");
          return;
        }
        const accepted = this.direct.acceptVisRender(runId, form.get("stdin") ?? "");
        sendText(response, accepted ? 200 : 404, accepted ? "" : "This vis run is unknown or already finished.\n");
        return;
      }
      if (argv.length === 2 && argv[0] === "__hook"
        && (argv[1] === "apply-patch-claim" || argv[1] === "file-change-claim")) {
        await this.handleApplyPatchClaimHook(form, callerHarness, callerThreadId, response, signal);
        return;
      }
      const caller = callerThreadId && this.direct.resolveCaller ? await this.direct.resolveCaller(callerThreadId, cwd, callerHarness) : null;
      const threadId = caller?.threadId ?? callerThreadId;
      const workbenchRun = threadId !== null && isWorkbenchRunToken(form.get(WORKBENCH_RUN_TOKEN_FORM_FIELD), threadId);
      const parsed = await parseWorkbenchAgentCliCommand(argv, {
        allowStoreRead: form.get("dangerouslyAccessEnvVars") === "1",
        managedScript: form.get("managedScript") === "1",
        workbenchRun,
        callerHarness: caller?.harness ?? callerHarness,
        callerThreadId: threadId,
        cwd,
        reloadCatalog: this.direct.getReloadScopeCatalog?.() ?? [],
        projectRoot: this.direct.workbenchProjectRoot ?? null,
        subagent: caller?.subagent ?? false,
        ...(this.direct.readLocalCapabilities ? { readCapabilities: this.direct.readLocalCapabilities } : {}),
        ...(this.direct.readModeToolDenial ? { readModeToolDenial: this.direct.readModeToolDenial } : {}),
        ...(this.direct.checkToolGuards ? { checkToolGuards: this.direct.checkToolGuards } : {}),
        workbenchOrigin,
      });
      if (parsed.kind === "help") {
        sendText(response, 200, parsed.help);
        return;
      }
      // Workbench's own runs (guards, event filters) are not the agent's calls; a reload outlives this generation's recorder.
      if (caller && parsed.call && !workbenchRun && !(parsed.kind === "request" && parsed.request.waitForReload)) {
        recording = await this.direct.cliCalls?.begin({ threadId: caller.threadId, tool: parsed.call.tool, input: parsed.call.input, argv }) ?? null;
        if (recording) signal = AbortSignal.any([requestSignal, recording.signal]);
      }
      if (parsed.kind === "error") {
        result = failedWorkbenchToolCallResult(parsed.error);
        sendText(response, 400, `${parsed.error}\n`);
        return;
      }
      if (parsed.request.waitForReload) {
        this.activeRequests.delete(active);
        await this.admitReloadRequest(parsed.request, response, signal, this.executeStructuredRequest(parsed.request, signal));
        return;
      }
      result = await this.writeCliResponse(parsed.request, response, await this.executeStructuredRequest(parsed.request, signal), signal);
    } catch (error) {
      const text = signal.aborted
        ? signal.reason instanceof Error ? signal.reason.message : "Workbench agent command was cancelled."
        : error instanceof Error ? error.message : String(error);
      result = failedWorkbenchToolCallResult(text);
      sendText(response, signal.aborted ? 503 : 500, `${text}\n`);
    } finally {
      await recording?.finish(result ?? failedWorkbenchToolCallResult("The wb command ended without an answer."));
    }
  }

  async executeStructuredRequest(request: WorkbenchAgentCliRequest, signal: AbortSignal) {
    return await this.runLoggedCommand(
      `wb ${request.commandName?.trim() || "command"}`,
      signal,
      async () => await this.dispatchRequest(request, signal),
      async (response) => response.ok
        ? null
        : adaptWorkbenchAgentCliResponse({ formatTool: formatWorkbenchCliTool, httpOk: false, request, text: await response.clone().text() }).stderr,
    );
  }

  async runLoggedCommand<TValue>(
    label: string,
    signal: AbortSignal,
    operation: () => Promise<TValue>,
    readFailure?: WorkbenchAgentCommandFailureReader<TValue>,
  ) {
    return await this.commandLogger.run(label, signal, operation, readFailure);
  }

  private async handleApplyPatchClaimHook(
    form: URLSearchParams,
    callerHarness: string,
    callerThreadId: string | null,
    response: http.ServerResponse,
    signal: AbortSignal,
  ) {
    if (!this.direct.patchClaims) throw new Error("The provider patch claim hook is not configured.");
    const decision = await this.direct.patchClaims(callerHarness, { raw: form.get("hookInput") ?? "", callerThreadId }, signal);
    if (!response.destroyed && !response.writableEnded) {
      response.statusCode = 200;
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      response.end(`${decision}\n`);
    }
  }

  private buildRequestInit(request: WorkbenchAgentCliRequest, signal: AbortSignal): RequestInit {
    return {
      cache: "no-store",
      method: request.method,
      redirect: "error",
      signal,
      ...(request.body ? {
        body: JSON.stringify(request.body),
        headers: { "Content-Type": "application/json" },
      } : {}),
    };
  }

  private async dispatchRequest(request: WorkbenchAgentCliRequest, signal: AbortSignal) {
    if (request.path === "/api/daemon/reload" && request.body?.all === true) {
      if (!this.direct.readReloadDirtSnapshot) throw new Error("Reload dirt is not configured.");
      const dirt = this.direct.readReloadDirtSnapshot();
      const includeDestructive = request.body.unsafe === true;
      const scopes = [
        ...new Set([
          ...dirt.dirtyScopes.filter((entry) => !entry.destructive || includeDestructive).map(({ scope }) => scope),
          ...(Array.isArray(request.body.scopes) ? request.body.scopes.filter((scope): scope is string => typeof scope === "string") : []),
        ]),
      ];
      if (!scopes.length) {
        const now = Date.now();
        return Response.json({ appliedScopes: [], completedAt: now, error: null, ok: true, queuedScopes: [], requestedScopes: [], startedAt: now, state: "succeeded" });
      }
      request = { ...request, body: { scopes } };
    }
    const body = Buffer.from(request.body ? JSON.stringify(request.body) : "");
    if (request.path === "/api/subagents" && request.body) {
      return await this.dispatchSubagentRequest(request.body, signal, request.lifetimeSignal);
    }
    if (request.path === "/api/message/wait" && request.body && this.direct.executeMessageWaitRequest) {
      return await this.direct.executeMessageWaitRequest(request.body, signal, request.lifetimeSignal);
    }
    if (request.path === "/api/message" && request.body) {
      return await this.dispatchMessageRequest(request.body, signal);
    }
    if (request.path === WORKBENCH_USER_FILE_MESSAGE_PATH && typeof request.body?.markdown === "string") {
      return Response.json(createUserFileMessageResult(request.body.markdown));
    }
    if (request.path === "/api/subagent-queue" && request.body) {
      if (!this.direct.executeSubagentQueueRequest) throw new Error("Subagent queues are not configured.");
      return await this.direct.executeSubagentQueueRequest(request.body, signal);
    }
    if ((request.path === "/api/thread-status" || request.path === "/api/thread-title"
      || request.path === "/api/thread-resume") && request.body) {
      return await this.dispatchManagedThreadRequest(request.path, request.body, signal);
    }
    if (request.path === "/api/git-checkpoint" && request.body && this.direct.executeGitArcRequest) {
      return await this.direct.executeGitArcRequest(request.body, signal, request.lifetimeSignal, request.waitPhase);
    }
    if (request.path === "/api/request-user-input" && request.body && this.direct.executeQuestionnaireRequest) {
      return await this.direct.executeQuestionnaireRequest(request.body, signal);
    }
    if (request.path === "/api/git" && request.body && this.direct.executeThreadGitRequest) {
      return await this.direct.executeThreadGitRequest(request.body, signal);
    }
    if (request.path.startsWith("/api/thread-context/") && this.direct.executeThreadRecallRequest) {
      return await this.direct.executeThreadRecallRequest(request, signal);
    }
    if (request.path === "/api/thread-summary" && request.body) {
      if (!this.direct.executeThreadSummary) throw new Error("Thread summaries are not configured.");
      return await this.direct.executeThreadSummary(request.body, signal);
    }
    const finderAction = THREAD_FINDER_ROUTES[request.path];
    if (finderAction && request.body) {
      if (!this.direct.executeThreadFinder) throw new Error("Thread finding is not configured.");
      return await this.direct.executeThreadFinder(finderAction, request.body, signal);
    }
    if (request.path === "/api/act" && request.body) {
      if (!this.direct.executeDelegation) throw new Error("Acting for the user is not configured.");
      return await this.direct.executeDelegation(request.body, signal);
    }
    if (request.path === "/api/network" && request.body) {
      if (!this.direct.executeNetworkRequest) throw new Error("Agent networking is not configured.");
      return await this.direct.executeNetworkRequest(request.body, signal);
    }
    if (request.path === "/internal/thread-state" && request.body) {
      if (!this.direct.executeThreadStateRequest) throw new Error("Thread state is not configured.");
      return await this.direct.executeThreadStateRequest(request.body, signal);
    }
    if (request.path === "/internal/compaction" && request.body) {
      if (!this.direct.executeCompactionRequest) throw new Error("Compaction is not configured.");
      return await this.direct.executeCompactionRequest(request.body, signal);
    }
    if (request.path === "/api/toc" && request.body) {
      return await this.markdownToc.execute(request.body, signal);
    }
    if (request.path === "/api/skill" && request.body) {
      if (!this.direct.executeSkillRequest) throw new Error("Skill loading is not configured.");
      return await this.direct.executeSkillRequest(request.body, signal);
    }
    if (request.path === "/api/rg" && request.body) {
      return await this.ripgrep.execute(request.body, signal);
    }
    if (request.path === "/api/rm" && request.body) {
      if (!this.direct.executeFileRemoval) throw new Error("File removal is not configured.");
      return await this.direct.executeFileRemoval(request.body, signal);
    }
    if (request.path === "/internal/store" && request.body) {
      if (!this.direct.executeProjectStoreRequest) throw new Error("The project store is not configured.");
      return await this.direct.executeProjectStoreRequest(request.body, signal);
    }
    if (request.path === "/internal/repo/warm" && request.body) {
      if (!this.direct.executeRepoWarm) throw new Error("Virtual repositories are not configured.");
      return await this.direct.executeRepoWarm(request.body, signal);
    }
    if (request.path === "/internal/web" && request.body) {
      if (!this.direct.executeWebRequest) throw new Error("Web tools are not configured.");
      return await this.direct.executeWebRequest(request.body, signal);
    }
    if (request.path === "/internal/html" && request.body) {
      if (!this.direct.executeHtmlRequest) throw new Error("Html tools are not configured.");
      return await this.direct.executeHtmlRequest(request.body, signal);
    }
    if (request.path === "/internal/tokens" && request.body) {
      if (!this.direct.executeTokenCount) throw new Error("Token counting is not configured.");
      return await this.direct.executeTokenCount(request.body, signal);
    }
    if (request.path === "/internal/transcript" && request.body) {
      if (!this.direct.executeTranscriptQuery) throw new Error("Transcript queries are not configured.");
      return await this.direct.executeTranscriptQuery(request.body, signal);
    }
    if (request.path === "/internal/shell-audit" && request.body) {
      if (!this.direct.executeShellAudit) throw new Error("Shell audits are not configured.");
      return await this.direct.executeShellAudit(request.body, signal);
    }
    if (request.path === "/internal/debug/socket" && request.body) {
      if (!this.direct.executeSocketSpy) throw new Error("Socket spy is not configured.");
      return await this.direct.executeSocketSpy(request.body, signal);
    }
    if (request.path === "/internal/debug/mcp" && request.body) {
      if (!this.direct.executeMcpSpy) throw new Error("MCP traffic is not configured.");
      return await this.direct.executeMcpSpy(request.body, signal);
    }
    if (request.path === "/internal/debug/heap" && request.body) {
      if (!this.direct.executeHeapSnapshot) throw new Error("Heap snapshots are not configured.");
      return await this.direct.executeHeapSnapshot(request.body, signal);
    }
    if (request.path === "/internal/debug/cpu" && request.body) {
      if (!this.direct.executeCpuProfile) throw new Error("CPU profiles are not configured.");
      return await this.direct.executeCpuProfile(request.body, signal);
    }
    if (request.path === "/internal/stats/claims" && request.body) {
      if (!this.direct.executeClaimStats) throw new Error("Claim statistics are not configured.");
      return await this.direct.executeClaimStats(request.body, signal);
    }
    if (request.path === "/internal/stats/tools" && request.body) {
      if (!this.direct.executeToolStats) throw new Error("Tool statistics are not configured.");
      return await this.direct.executeToolStats(request.body, signal);
    }
    if (request.path === "/internal/stats/runs" && request.body) {
      if (!this.direct.executeRunStats) throw new Error("Run statistics are not configured.");
      return await this.direct.executeRunStats(request.body, signal);
    }
    if (request.path === "/internal/stats/feedback" && request.body) {
      if (!this.direct.executeFeedbackStats) throw new Error("Feedback statistics are not configured.");
      return await this.direct.executeFeedbackStats(request.body, signal);
    }
    if (request.path === "/internal/todo" && request.body) {
      if (!this.direct.executeTodoRequest) throw new Error("Thread todos are not configured.");
      return await this.direct.executeTodoRequest(request.body, signal);
    }
    if (request.path === "/internal/task-slice" && request.body) {
      if (!this.direct.executeTaskSliceRequest) throw new Error("Task slices are not configured.");
      return await this.direct.executeTaskSliceRequest(request.body, signal);
    }
    if (request.path === "/internal/mcp" && request.body) {
      if (!this.direct.executeMcpRequest) throw new Error("MCP servers are not configured.");
      return await this.direct.executeMcpRequest(request.body, signal);
    }
    if (request.path === "/internal/vis" && request.body) {
      if (!this.direct.executeVisRequest) throw new Error("Vis sessions are not configured.");
      return await this.direct.executeVisRequest(request.body, signal);
    }
    if (request.path === "/internal/feedback" && request.body) {
      if (!this.direct.executeFeedbackSubmit) throw new Error("Agent feedback is not configured.");
      return await this.direct.executeFeedbackSubmit(request.body, signal);
    }
    if (request.path === "/internal/feedback/mark" && request.body) {
      if (!this.direct.executeFeedbackMark) throw new Error("Agent feedback is not configured.");
      return await this.direct.executeFeedbackMark(request.body, signal);
    }
    if (request.path === "/internal/test/live-scenario" && request.body) {
      if (!this.liveScenarios) throw new Error("Live scenario testing is not configured.");
      return await this.liveScenarios.execute(request.body, signal);
    }
    if (request.path === "/internal/test/live-scenario/cancel") {
      if (!this.liveScenarios) throw new Error("Live scenario testing is not configured.");
      return Response.json({ cancelled: this.liveScenarios.cancel() });
    }
    if (request.path === "/api/daemon/dirt") {
      if (!this.direct.readReloadDirtSnapshot) throw new Error("Reload dirt is not configured.");
      const staleBuilds = await this.direct.readStaleNativeBuilds?.() ?? [];
      return Response.json({ ...this.direct.readReloadDirtSnapshot(), staleBuilds });
    }
    if (request.path === "/api/daemon/dirt/owners" && request.body) {
      if (!this.direct.executeReloadOwnership) throw new Error("Reload dirt is not configured.");
      return await this.direct.executeReloadOwnership(request.body, signal);
    }
    if (request.path === "/api/daemon/reload" && request.body) {
      const admission = await this.fetchRequest(this.resolveUrl(request.path), this.buildRequestInit(request, signal));
      const text = await admission.text();
      if (!admission.ok || readReloadState(text) !== "running") {
        return new Response(text, { headers: admission.headers, status: admission.status });
      }
      return await this.pollUnmanagedReload(request, signal, text);
    }
    if (request.path.startsWith("/api/browse/sessions")) {
      return await this.direct.executeSessionRequest({ body, method: request.method, url: request.path }, signal);
    }
    if (request.path.startsWith("/api/browse")) {
      return await this.direct.executeBrowseRequest(body, signal);
    }
    throw new Error(`Workbench command ${request.commandName?.trim() || request.path} has no direct daemon dispatch.`);
  }

  private async dispatchManagedThreadRequest(pathname: string, body: Record<string, unknown>, signal: AbortSignal) {
    if (!this.direct.requestManagedThread) throw new Error("Direct managed-thread dispatch is not configured.");
    if (signal.aborted) throw signal.reason;
    const response = await this.direct.requestManagedThread({
      id: 0,
      method: pathname === "/api/thread-status"
        ? "workbench/thread/status"
        : pathname === "/api/thread-resume"
          ? "workbench/thread/resume"
          : "workbench/thread/title",
      params: body,
    });
    if (response.error) return Response.json({ error: response.error.message }, { status: 400 });
    return Response.json(response.result ?? {});
  }

  private async dispatchMessageRequest(body: Record<string, unknown>, signal: AbortSignal) {
    if (!this.direct.requestManagedThread) throw new Error("Direct managed-thread dispatch is not configured.");
    if (signal.aborted) throw signal.reason;
    const response = await this.direct.requestManagedThread({
      id: 0,
      method: "workbench/message",
      params: body,
    });
    if (response.error) return Response.json({ error: response.error.message }, { status: 400 });
    return Response.json(response.result ?? {});
  }

  private async dispatchSubagentRequest(body: Record<string, unknown>, signal: AbortSignal, lifetimeSignal?: AbortSignal) {
    const requestManagedThread = this.direct.requestManagedThread;
    if (!requestManagedThread) {
      throw new Error("Direct subagent dispatch is not configured.");
    }
    if (signal.aborted) {
      throw signal.reason;
    }

    const action = typeof body.action === "string" ? body.action : "";
    const textMethod = SUBAGENT_TEXT_ACTION_METHODS[action as keyof typeof SUBAGENT_TEXT_ACTION_METHODS];
    if (!textMethod) {
      const method = SUBAGENT_ACTION_METHODS[action as keyof typeof SUBAGENT_ACTION_METHODS];
      if (!method) {
        return Response.json({ error: "Unsupported Workbench subagent action." }, { status: 400 });
      }
      const response = await requestManagedThread({ id: 0, method, params: body });
      if (response.error) {
        return Response.json({ error: response.error.message }, { status: 400 });
      }
      return Response.json(response.result ?? {});
    }

    const response = await requestManagedThread({ id: 0, method: textMethod, params: body }, signal, lifetimeSignal);
    if (response.error) {
      return Response.json({ error: response.error.message }, { status: 400 });
    }
    const result = response.result && typeof response.result === "object"
      ? response.result as { output?: unknown; [SUBAGENT_IDENTITIES_KEY]?: unknown }
      : null;
    if (typeof result?.output !== "string") {
      return Response.json({ error: `Workbench subagent ${action} returned no output.` }, { status: 400 });
    }
    // A text answer naming children travels with their identities; the CLI adapter prints only the text.
    if (Array.isArray(result[SUBAGENT_IDENTITIES_KEY])) {
      return Response.json({ text: result.output, [SUBAGENT_IDENTITIES_KEY]: result[SUBAGENT_IDENTITIES_KEY] });
    }
    return new Response(result.output, {
      headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  private resolveUrl(requestPath: string) {
    if (requestPath.startsWith("/api/daemon/reload")) {
      return new URL(requestPath.replace("/api/daemon/reload", "/daemon/reload"), this.daemonOrigin);
    }
    throw new Error(`Workbench command path is not an daemon reload endpoint: ${requestPath}`);
  }

  private async admitReloadRequest(
    request: WorkbenchAgentCliRequest,
    response: http.ServerResponse,
    signal: AbortSignal,
    completion: Promise<Response>,
  ) {
    // The stable reload coordinator owns the long wait after this feature-generation lease returns.
    void this.completeReloadResponse(request, response, signal, completion);
  }

  private async completeReloadResponse(
    request: WorkbenchAgentCliRequest,
    target: http.ServerResponse,
    signal: AbortSignal,
    completion: Promise<Response>,
  ) {
    try {
      await this.writeCliResponse(request, target, await completion, signal);
    } catch (error) {
      if (signal.aborted) return;
      sendText(target, 500, `${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  private async pollUnmanagedReload(request: WorkbenchAgentCliRequest, signal: AbortSignal, initialText: string) {
    let response: Response | null = null;
    let text = initialText;
    let state = readReloadState(text);
    while (state === "running") {
      await waitForDelay(RELOAD_POLL_INTERVAL_MS, signal);
      try {
        response = await this.fetchRequest(this.resolveUrl(request.path), { cache: "no-store", method: "GET", redirect: "error", signal });
      } catch (error) {
        if (signal.aborted) throw error;
        continue;
      }
      if (!response.ok) continue;
      text = await response.text();
      state = readReloadState(text);
    }
    return new Response(text, { headers: response?.headers, status: response?.status ?? 200 });
  }

  private async writeCliResponse(
    request: WorkbenchAgentCliRequest,
    response: http.ServerResponse,
    upstream: Response,
    signal: AbortSignal,
  ): Promise<WorkbenchToolCallResult> {
    const streamsNative = upstream.ok && (
      request.responseKind === "native"
      || upstream.headers.get("content-type")?.includes("application/x-ndjson")
    );
    if (streamsNative) {
      const streamed = await writeNativeResponse(response, upstream, signal);
      return { content: [{ type: "text", text: streamed }], isError: signal.aborted };
    }
    const text = await upstream.text();
    const adapted = adaptWorkbenchAgentCliResponse({ formatTool: formatWorkbenchCliTool, httpOk: upstream.ok, request, text });
    sendText(response, adapted.exitCode === 0 ? 200 : 400, adapted.exitCode === 0 ? adapted.stdout : adapted.stderr);
    return toWorkbenchToolCallResult(adapted);
  }
}

function readReloadState(text: string) {
  try {
    const parsed = JSON.parse(text) as { state?: string };
    return parsed.state === "running" || parsed.state === "succeeded" || parsed.state === "failed" ? parsed.state : null;
  } catch {
    return null;
  }
}

function parseRecord(text: string) {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function readRecordString(record: Record<string, unknown> | null, key: string) {
  const value = record?.[key];
  return typeof value === "string" ? value : "";
}
