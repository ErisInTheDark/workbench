/*
 * Exports:
 * - AntigravityLiveTurnSnapshot: plain turn state a reloading bridge hands to its replacement.
 * - AntigravityLiveTurnCollaborators: bridge-generation collaborators one live turn needs.
 * - default AntigravityLiveTurn: drive one Workbench turn over an `agy acp` session from its first prompt to its single
 *   settlement: steers as further prompts (pending until agy's next step reads them), session updates into the transcript and context usage (a collapse marking agy's own
 *   compaction, timed by agy's pause before that step), permission requests through
 *   Workbench approvals (wb calls allowed outright, file edits answered by the thread's claims), a quota notice ending its reply settling it as a usage-limit failure, and Stop as cancel then process restart.
 */
import { logProcess } from "workbench-shared/process/process-log";
import type { ProjectId, WorkbenchThreadId, WorkbenchTurnId } from "workbench-shared/workbench/identity";
import type { WorkbenchSteerHistoryEntry } from "workbench-shared/types";
import type { ThreadTokenUsage } from "workbench-shared/workbench/thread/thread-context-usage";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import type { WorkbenchProviderObservation, WorkbenchTranscriptNotification } from "workbench-shared/workbench/provider/provider-observation";
import type { WorkbenchApprovalDecision, WorkbenchApprovalSubject } from "workbench-shared/workbench/provider/provider-approval";
import type WorkbenchApprovalController from "../../interactions/WorkbenchApprovalController";
import type AcpClient from "./acp-protocol";
import {
  AcpPermissionRequestSchema, AcpPromptResponseSchema,
  type AcpPermissionRequest, type AcpPromptBlock, type AcpSessionUpdate,
} from "./acp-protocol";
import { AcpRequestError } from "./acp-wire";
import { ANTIGRAVITY_SIGNED_OUT } from "./antigravity-process";
import { antigravityClaimDenial, antigravityFileTargets } from "./antigravity-file-claims";
import { antigravityQuotaNotice } from "./antigravity-quota-notice";
import { antigravityStepTiming, antigravityStepTimingStart } from "./antigravity-step-timing";
import { antigravitySteerBoundary, antigravitySteerQueued, type AntigravitySteerState } from "./antigravity-steers";
import { antigravitySelfCompacted } from "./antigravity-usage";
import type { WorkbenchPatchClaimCheck } from "../provider-execution";
import type AntigravityTranscriptAdapter from "./AntigravityTranscriptAdapter";
import { isAntigravityWorkbenchCall } from "./AntigravityTranscriptAdapter";

type Settlement = "completed" | "failed" | "interrupted";
/** t3code waits for the cancelled prompt to answer before restarting agy; past this the process is ended anyway. */
const CANCEL_WAIT_MS = 10_000;
/** agy answers prompts it cannot run for want of a sign-in with this code (t3code antigravityAuthSupport.ts#L189). */
const SIGN_IN_REQUIRED = -32000;
/** Enough of a reply's end to hold agy's quota notice line. */
const REPLY_TAIL_CHARS = 2_000;

interface Identity {
  /** The process scope, which names it in the harness and in MCP requests. */
  scope: string;
  sessionId: string;
  cwd: string;
  projectId: ProjectId;
  threadId: WorkbenchThreadId;
  turnId: WorkbenchTurnId;
  /** Workbench's own `/compact` turn, whose compaction its handoff controller records. */
  compaction?: true;
}

export interface AntigravityLiveTurnSnapshot extends Identity {
  prompts: number[];
  stopReasons: string[];
  /** Shown approvals, so a decision made after the reload still answers agy. */
  permissions: [string, { id: number | string; request: AcpPermissionRequest }][];
  contextWindow: number | null;
  /** The context agy last reported, against which a collapse reads as its own compaction. */
  contextUsed?: number | null;
  /** Steers agy has not read yet. */
  steers?: AntigravitySteerState<WorkbenchSteerHistoryEntry>;
  replyText?: string;
}

export interface AntigravityLiveTurnCollaborators {
  client: AcpClient;
  transcript: Pick<AntigravityTranscriptAdapter, "apply" | "recordContextUsage" | "recordSelfCompaction" | "recordSteer" | "settleTurn" | "recordNativeDenial">;
  approvals: () => Pick<WorkbenchApprovalController, "open" | "close">;
  /** The thread's claims, which are agy's write permission as every provider's. */
  checkFileClaims: WorkbenchPatchClaimCheck;
  observe(facts: WorkbenchProviderObservation): Promise<unknown>;
  broadcast(notification: WorkbenchTranscriptNotification): void;
  readTurn(): Promise<Turn | null>;
  /** Mark the process busy or idle for idle retirement. */
  busy(value: boolean): void;
  /** End the process; the next turn resumes its session in a fresh one. */
  restart(): Promise<void>;
  /** Detach from the live registry before settlement is published. */
  release(): Promise<void>;
}

function permissionSubject(request: AcpPermissionRequest, cwd: string): WorkbenchApprovalSubject {
  const call = request.toolCall;
  const input = call.rawInput && typeof call.rawInput === "object" ? call.rawInput as Record<string, unknown> : {};
  const reason = call.title?.trim() || null;
  if (call.kind === "execute" || typeof input.CommandLine === "string") {
    return {
      kind: "command", command: typeof input.CommandLine === "string" ? input.CommandLine : reason ?? "command", cwd,
      commandActions: [], justification: reason, networkTarget: null, rememberable: false,
    };
  }
  return { kind: "permissions", cwd, reason, permissions: call.kind ?? null };
}

function chooseOption(request: AcpPermissionRequest, decision: WorkbenchApprovalDecision | null) {
  const order = decision === null ? []
    : decision.kind === "allowOnce" ? ["allow_once", "allow_always"]
      : decision.kind === "allowSession" ? ["allow_always", "allow_once"] : ["reject_once", "reject_always"];
  for (const kind of order) {
    const option = request.options.find(candidate => candidate.kind === kind);
    if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

export default class AntigravityLiveTurn {
  static restore(snapshot: AntigravityLiveTurnSnapshot, collaborators: AntigravityLiveTurnCollaborators) {
    return new AntigravityLiveTurn({ ...snapshot, ...collaborators, usage: null }, snapshot);
  }

  readonly scope: string;
  readonly threadId: WorkbenchThreadId;
  readonly turnId: WorkbenchTurnId;
  readonly cwd: string;
  private readonly prompts = new Set<number>();
  private readonly stopReasons: string[] = [];
  /** Shown approvals by request key, with the JSON-RPC id their answer echoes. */
  private readonly permissions = new Map<string, { id: number | string; request: AcpPermissionRequest }>();
  private started = false;
  private stopped = false;
  private ending = false;
  private settled = false;
  private failure: string | null = null;
  private contextWindow: number | null;
  private contextUsed: number | null;
  private steers: AntigravitySteerState<WorkbenchSteerHistoryEntry>;
  /** From construction, so a restored turn counts its first pause from the reload. */
  private stepTiming = antigravityStepTimingStart(Date.now());
  /** The reply's text since agy's last tool call, where a quota stop would be its final line. */
  private replyText: string;
  private usageLimit: { resumeAt: number | null } | null = null;
  private resolveSettled!: () => void;
  private readonly settledPromise = new Promise<void>(resolve => { this.resolveSettled = resolve; });

  constructor(private readonly options: Identity & AntigravityLiveTurnCollaborators & { usage: ThreadTokenUsage | null }, restored?: AntigravityLiveTurnSnapshot) {
    this.scope = options.scope;
    this.threadId = options.threadId;
    this.turnId = options.turnId;
    this.cwd = options.cwd;
    this.contextWindow = restored?.contextWindow ?? options.usage?.modelContextWindow ?? null;
    this.contextUsed = restored ? restored.contextUsed ?? null : options.usage?.last.totalTokens ?? null;
    this.steers = restored?.steers ?? { queued: [], replyOpen: false };
    this.replyText = restored?.replyText ?? "";
    if (restored) {
      this.started = true;
      for (const id of restored.prompts) this.prompts.add(id);
      this.stopReasons.push(...restored.stopReasons);
      for (const [key, pending] of restored.permissions) this.permissions.set(key, pending);
    }
  }

  get sessionId() { return this.options.sessionId; }

  snapshot(): AntigravityLiveTurnSnapshot | null {
    if (this.settled) return null;
    return {
      scope: this.scope, sessionId: this.options.sessionId, cwd: this.cwd, projectId: this.options.projectId,
      threadId: this.threadId, turnId: this.turnId, prompts: [...this.prompts], stopReasons: [...this.stopReasons],
      permissions: [...this.permissions].map(([key, pending]) => [key, { ...pending }]), contextWindow: this.contextWindow,
      contextUsed: this.contextUsed, steers: this.steers, replyText: this.replyText, ...this.options.compaction ? { compaction: true as const } : {},
    };
  }

  get acceptingInput() { return !this.stopped && !this.ending && !this.settled; }

  whenSettled() { return this.settledPromise; }

  /** Accept the turn's lifecycle, then send its first prompt; acceptance precedes it so approvals bind to the accepted turn. */
  async start(content: AcpPromptBlock[]) {
    let warning: string | null = null;
    try {
      await this.options.observe({
        projectId: this.options.projectId, turnStarted: { threadId: this.threadId, startedAt: Date.now() },
        lifecycle: { threadId: this.threadId, event: { kind: "acceptedIntent", turnId: this.turnId } }, displayLabel: null,
      });
      this.options.broadcast({ method: "thread/status/changed", params: { threadId: this.threadId, status: { type: "active", activeFlags: [] } } });
      const turn = await this.options.readTurn();
      if (turn) this.options.broadcast({ method: "turn/started", params: { threadId: this.threadId, turn } });
    } catch (error) {
      warning = `Turn started, but its working state could not be published: ${error instanceof Error ? error.message.slice(0, 300) : "unknown failure"}`;
      logProcess({ source: "ANTIGRAVITY", subject: `turn ${this.turnId.slice(0, 8)} prompt`, status: "warning", detail: warning });
    }
    this.options.busy(true);
    this.started = true;
    this.send(content);
    return { warning };
  }

  /**
   * A prompt sent while agy works steers that turn: it finishes its reply in flight, then answers the steer within the same turn
   * (t3code AntigravityProtocol.ts#L1534). It stays pending until agy's next step reads it. False once the turn is ending, so
   * the caller delivers it to a later turn.
   */
  steer(entry: WorkbenchSteerHistoryEntry, content: AcpPromptBlock[]) {
    if (!this.acceptingInput || !this.started) return false;
    this.send(content);
    this.steers = antigravitySteerQueued(this.steers, entry);
    return true;
  }

  private async landSteers(entries: readonly WorkbenchSteerHistoryEntry[], change: Pick<WorkbenchSteerHistoryEntry, "status" | "error">) {
    const resolvedAt = Date.now();
    for (const entry of entries) {
      await this.options.transcript.recordSteer({
        ...entry, ...change, resolvedAt, canonicalItemId: change.status === "sent" ? entry.itemId ?? null : entry.canonicalItemId,
      });
    }
  }

  private send(content: AcpPromptBlock[]) {
    this.prompts.add(this.options.client.prompt(this.options.sessionId, content));
  }

  async update(update: AcpSessionUpdate) {
    const boundary = antigravitySteerBoundary(this.steers, update);
    this.steers = boundary.state;
    await this.landSteers(boundary.delivered, { status: "sent", error: null });
    const timing = antigravityStepTiming(this.stepTiming, update, Date.now());
    this.stepTiming = timing.state;
    if (update.sessionUpdate === "tool_call") this.replyText = "";
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      this.replyText = (this.replyText + update.content.text).slice(-REPLY_TAIL_CHARS);
    }
    if (update.sessionUpdate === "usage_update") {
      this.contextWindow = update.size > 0 ? update.size : this.contextWindow;
      const compacted = !this.options.compaction && antigravitySelfCompacted(this.contextUsed, update.used);
      this.contextUsed = update.used;
      if (compacted && timing.window) await this.options.transcript.recordSelfCompaction(this.threadId, this.turnId, timing.window);
      const breakdown = {
        cacheWriteInputTokens: 0, cachedInputTokens: 0, inputTokens: update.used, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: update.used,
      };
      const tokenUsage = { last: breakdown, total: breakdown, modelContextWindow: this.contextWindow };
      await this.options.transcript.recordContextUsage(this.threadId, tokenUsage);
      this.options.broadcast({ method: "thread/tokenUsage/updated", params: { threadId: this.threadId, turnId: this.turnId, tokenUsage } });
      return;
    }
    await this.options.transcript.apply(this.turnId, update);
  }

  /** agy asks before a gated action; wb calls are Workbench's own server, so they run unasked as in t3code's auto modes. */
  async permission(id: number | string, params: unknown) {
    const parsed = AcpPermissionRequestSchema.safeParse(params);
    if (!parsed.success) {
      this.options.client.respond(id, { error: { code: -32602, message: "Workbench could not read this permission request." } });
      return;
    }
    const request = parsed.data;
    if (isAntigravityWorkbenchCall(request.toolCall)) {
      this.options.client.respond(id, { result: chooseOption(request, { kind: "allowOnce" }) });
      return;
    }
    // agy asks before every file edit, whatever its claim hook said, so claims answer here and the user is never asked.
    const targets = antigravityFileTargets(request.toolCall, this.cwd);
    if (targets) {
      const refusal = await this.fileClaimRefusal(targets);
      if (refusal?.unclaimed) this.options.transcript.recordNativeDenial(this.turnId, request.toolCall.toolCallId);
      this.options.client.respond(id, { result: chooseOption(request, { kind: refusal ? "decline" : "allowOnce" }) });
      return;
    }
    const requestKey = `${this.scope}:${String(id)}`;
    this.permissions.set(requestKey, { id, request });
    const opened = await this.options.approvals().open({
      harness: "antigravity", threadId: this.threadId, turnId: this.turnId, itemId: null, requestKey,
      subject: permissionSubject(request, this.cwd), allowSession: request.options.some(option => option.kind === "allow_always"),
    });
    if (opened.kind === "decided") this.deliver(requestKey, opened.decision);
    else if (opened.kind === "closed") this.deliver(requestKey, null);
  }

  /** Why the claims refuse writing these paths; a check that fails refuses too. */
  private async fileClaimRefusal(paths: string[]) {
    if (!paths.length) return { unclaimed: false };
    try {
      const result = await this.options.checkFileClaims({ cwd: this.cwd, paths, threadId: this.threadId });
      return antigravityClaimDenial(result) === null ? null : { unclaimed: result.uncoveredPaths.length > 0 };
    } catch (error) {
      logProcess({ source: "ANTIGRAVITY", subject: `thread ${this.threadId.slice(0, 8)} file claim check`, status: "failed", error });
      return { unclaimed: false };
    }
  }

  /** False when the request is no longer this turn's. */
  deliver(requestKey: string, decision: WorkbenchApprovalDecision | null) {
    const pending = this.permissions.get(requestKey);
    if (!pending) return false;
    this.permissions.delete(requestKey);
    this.options.client.respond(pending.id, { result: chooseOption(pending.request, decision) });
    return true;
  }

  /** One of this turn's prompts was answered; the turn ends once every prompt it sent is. */
  async answered(id: number) {
    if (!this.prompts.has(id)) return;
    this.prompts.delete(id);
    try {
      const answer = await this.options.client.answer(id, AcpPromptResponseSchema, new AbortController().signal);
      if (answer) this.stopReasons.push(answer.stopReason);
    } catch (error) {
      if (!this.stopped) {
        this.failure = error instanceof AcpRequestError && error.code === SIGN_IN_REQUIRED
          ? ANTIGRAVITY_SIGNED_OUT
          : (error instanceof Error ? error.message : String(error)).slice(0, 500);
      }
      this.stopReasons.push("error");
    }
    if (this.prompts.size || this.stopped) return;
    this.ending = true;
    const last = this.stopReasons.at(-1);
    const quota = last === "end_turn" && !this.failure ? antigravityQuotaNotice(this.replyText, Date.now()) : null;
    if (quota) {
      this.failure = quota.message;
      this.usageLimit = { resumeAt: quota.resumeAt };
    }
    if (last === "cancelled") await this.finish("interrupted");
    else if (last === "end_turn" && !this.failure) await this.finish("completed");
    else {
      this.failure ??= last === "refusal" ? "Antigravity refused this request." : `Antigravity stopped: ${last ?? "unknown"}.`;
      await this.finish("failed");
    }
  }

  /** The process ended under the turn. */
  async ended() {
    if (this.settled) return;
    this.ending = true;
    if (!this.stopped) this.failure ??= "Antigravity exited during the turn.";
    await this.finish(this.stopped ? "interrupted" : "failed");
  }

  /** Cancel, wait for agy to answer the cancelled prompts, then restart its process as t3code does after Stop. */
  async interrupt() {
    if (this.settled) return;
    this.stopped = true;
    try { this.options.client.cancel(this.options.sessionId); }
    catch (error) { logProcess({ source: "ANTIGRAVITY", subject: `turn ${this.turnId.slice(0, 8)} cancel`, status: "failed", error }); }
    const deadline = AbortSignal.timeout(CANCEL_WAIT_MS);
    await Promise.all([...this.prompts].map(id => this.options.client.answer(id, AcpPromptResponseSchema, deadline).catch(() => null)));
    this.prompts.clear();
    await this.options.restart();
    await this.finish("interrupted");
  }

  /** The only settlement path. */
  private async finish(status: Settlement) {
    if (this.settled) return;
    this.settled = true;
    for (const key of [...this.permissions.keys()]) {
      this.options.approvals().close("antigravity", key);
      this.deliver(key, null);
    }
    this.options.busy(false);
    try {
      await this.options.release();
      // agy answers every prompt of a turn before ending it, so a completed turn has read each steer.
      const leftover = this.steers.queued.map(queued => queued.steer);
      this.steers = { queued: [], replyOpen: false };
      await this.landSteers(leftover, status === "completed" ? { status: "sent", error: null }
        : status === "failed" ? { status: "failed", error: "The Antigravity turn failed before this steer was delivered." }
          : { status: "interrupted", error: null });
      await this.options.transcript.settleTurn(this.turnId, status);
      await this.options.observe({
        projectId: this.options.projectId, turnStarted: null, displayLabel: null,
        lifecycle: { threadId: this.threadId, event: {
          kind: "turnCompleted", turnId: this.turnId, status, ...(status === "failed" && this.failure ? { error: this.failure } : {}),
          ...(status === "failed" && this.usageLimit ? { usageLimit: this.usageLimit } : {}),
        } },
      });
      const turn = await this.options.readTurn();
      if (turn) this.options.broadcast({ method: "turn/completed", params: { threadId: this.threadId, turn } });
      this.options.broadcast({ method: "thread/status/changed", params: { threadId: this.threadId, status: { type: "idle" } } });
    } finally {
      this.resolveSettled();
    }
  }
}
