/*
 * Exports:
 * - claudePrompt: build one SDK user message from text or content blocks with an optional delivery uuid.
 * - ClaudeLiveTurnSnapshot: plain turn state a reloading bridge hands to its replacement.
 * - ClaudeLiveTurnCollaborators: bridge-generation collaborators one live turn needs.
 * - ClaudeLiveTurnOptions: identity, launch usage, and collaborators for a new turn.
 * - default ClaudeLiveTurn: drive one Claude session from start to its single settlement, owning its commentary nudge, including steer (refused once the turn is ending), context delivery and context usage; it pauses and restores across bridge reloads, signals when billing usage changed, reports a rejected rate limit or a transient API error with its failure, and reports settlement before observing it.
 */
import type { SDKAssistantMessageError, SDKResultMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { logProcess } from "workbench-shared/process/process-log";
import type { ProjectId, WorkbenchThreadId, WorkbenchTurnId } from "workbench-shared/workbench/identity";
import type { WorkbenchSteerHistoryEntry } from "workbench-shared/types";
import type { ThreadTokenUsage } from "workbench-shared/workbench/thread/thread-context-usage";
import { normalizeWorkbenchTimestampMs } from "workbench-shared/workbench/thread/thread-state";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import type {
  WorkbenchProviderObservation, WorkbenchTranscriptNotification,
} from "workbench-shared/workbench/provider/provider-observation";
import type ClaudeTranscriptAdapter from "./ClaudeTranscriptAdapter";
import { claudeTokenBreakdown } from "./ClaudeTranscriptAdapter";
import { prefixClaudePrompt, type ClaudePromptContent } from "./claude-prompt-content";
import type { ClaudeSession } from "./ClaudeSessionHost";
import ClaudeCommentaryNudge, { type ClaudeCommentaryNudgeState } from "./ClaudeCommentaryNudge";

type Breakdown = ThreadTokenUsage["total"];
type Settlement = "completed" | "failed" | "interrupted";

/** Claude labels lost connections, unreachable hosts and server-side failures `server_error`, and capacity `overloaded`. */
const TRANSIENT_API_ERRORS: ReadonlySet<SDKAssistantMessageError> = new Set<SDKAssistantMessageError>(["server_error", "overloaded"]);

export function claudePrompt(
  content: ClaudePromptContent, options: { synthetic?: boolean; uuid?: string } = {},
): SDKUserMessage {
  return {
    type: "user", message: { role: "user", content },
    parent_tool_use_id: null, uuid: (options.uuid ?? randomUUID()) as SDKUserMessage["uuid"] & string,
    ...(options.synthetic ? { isSynthetic: true } : {}),
  };
}

const EMPTY: Breakdown = {
  cacheWriteInputTokens: 0, cachedInputTokens: 0, inputTokens: 0,
  outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0,
};

function addBreakdowns(left: Breakdown, right: Breakdown): Breakdown {
  return {
    cacheWriteInputTokens: left.cacheWriteInputTokens + right.cacheWriteInputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningOutputTokens: left.reasoningOutputTokens + right.reasoningOutputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };
}

/** The main model carries the conversation context; helper models only add side calls. */
function mainContextWindow(result: SDKResultMessage) {
  const [usage] = Object.values(result.modelUsage ?? {}).sort((left, right) =>
    (right.inputTokens + right.cacheReadInputTokens + right.cacheCreationInputTokens)
    - (left.inputTokens + left.cacheReadInputTokens + left.cacheCreationInputTokens));
  return usage && usage.contextWindow > 0 ? usage.contextWindow : null;
}

interface ClaudeLiveTurnIdentity {
  scope: string;
  cwd: string;
  /** Lifecycle observations name their project so they apply even before thread state loads it. */
  projectId: ProjectId;
  threadId: WorkbenchThreadId;
  turnId: WorkbenchTurnId;
}

export interface ClaudeLiveTurnSnapshot extends ClaudeLiveTurnIdentity {
  launchedContextWindow: number | null;
  commentary: ClaudeCommentaryNudgeState;
  undelivered: WorkbenchSteerHistoryEntry[];
  total: Breakdown;
  last: Breakdown | null;
  contextWindow: number | null;
}

export interface ClaudeLiveTurnCollaborators {
  session: ClaudeSession;
  transcript: Pick<ClaudeTranscriptAdapter,
    "recordStreamEvent" | "recordAssistant" | "recordNativeToolResults" | "recordContextUsage" | "recordSteer" | "settleTurn">;
  /** Claude's session log gained billed calls; billing usage is derived from that log, not from this turn. */
  usageChanged(): void;
  observe(facts: WorkbenchProviderObservation): Promise<unknown>;
  broadcast(notification: WorkbenchTranscriptNotification): void;
  readTurn(): Promise<Turn | null>;
  /** Detach from the live registry after the process is released and before settlement is published. */
  release(): Promise<void>;
}

export interface ClaudeLiveTurnOptions extends ClaudeLiveTurnIdentity, ClaudeLiveTurnCollaborators {
  usage: ThreadTokenUsage | null;
  /** The window Workbench launched Claude with; it outranks windows Claude reports. Null keeps the reported window. */
  contextWindow: number | null;
}

export default class ClaudeLiveTurn {
  /** Rebuild a paused turn from its snapshot over the same live session; call continue() to resume reading. */
  static restore(snapshot: ClaudeLiveTurnSnapshot, collaborators: ClaudeLiveTurnCollaborators) {
    return new ClaudeLiveTurn({
      scope: snapshot.scope, cwd: snapshot.cwd, projectId: snapshot.projectId, threadId: snapshot.threadId,
      turnId: snapshot.turnId,
      ...collaborators, usage: null, contextWindow: snapshot.launchedContextWindow,
    }, snapshot);
  }

  readonly scope: string;
  readonly cwd: string;
  readonly threadId: WorkbenchThreadId;
  readonly turnId: WorkbenchTurnId;
  /** Decides the hints this turn's session hooks give; it outlives bridge reloads with the turn. */
  readonly commentary: ClaudeCommentaryNudge;
  private readonly undelivered = new Map<string, WorkbenchSteerHistoryEntry>();
  /** Input that arrives while start() publishes acceptance; null once the first prompt is admitted. */
  private beforePrompt: { context: string[]; steers: SDKUserMessage[] } | null = { context: [], steers: [] };
  private stopped = false;
  /** Set the moment reading decides the turn is over, before close() can mark it closing. */
  private ending = false;
  private settled = false;
  private failure: string | null = null;
  private usageLimit: { resumeAt: number | null } | null = null;
  /** The latest main-thread API error Claude reported after its own retries; a turn failing on one of these was transient. */
  private apiError: SDKAssistantMessageError | null = null;
  private closing: Promise<void> | null = null;
  private task: Promise<void> = Promise.resolve();
  /** True while run() reads the session; false before start, after a pause, and after settlement. */
  private running = false;
  private pausing = new AbortController();
  private total: Breakdown;
  private last: Breakdown | null;
  private contextWindow: number | null;

  constructor(private readonly options: ClaudeLiveTurnOptions, restored?: ClaudeLiveTurnSnapshot) {
    this.scope = options.scope;
    this.cwd = options.cwd;
    this.threadId = options.threadId;
    this.turnId = options.turnId;
    this.commentary = new ClaudeCommentaryNudge(restored?.commentary);
    this.total = restored?.total ?? options.usage?.total ?? EMPTY;
    this.last = restored ? restored.last : options.usage?.last ?? null;
    this.contextWindow = options.contextWindow
      ?? (restored ? restored.contextWindow : options.usage?.modelContextWindow ?? null);
    if (restored) {
      this.beforePrompt = null;
      for (const entry of restored.undelivered) this.undelivered.set(entry.itemId!, entry);
    }
  }

  /** Plain state for the next bridge generation; null once settlement has begun. */
  snapshot(): ClaudeLiveTurnSnapshot | null {
    if (this.settled || this.closing) return null;
    return {
      scope: this.scope, cwd: this.cwd, projectId: this.options.projectId, threadId: this.threadId,
      turnId: this.turnId,
      launchedContextWindow: this.options.contextWindow,
      commentary: this.commentary.snapshot(),
      undelivered: [...this.undelivered.values()],
      total: this.total, last: this.last, contextWindow: this.contextWindow,
    };
  }

  /** Stop reading at a message boundary, leaving unread output buffered in the session. */
  async pause() {
    this.pausing.abort();
    await this.task.catch(() => undefined);
  }

  /** Resume reading after pause() or restore(); a settled or closing turn has nothing to resume. */
  continue() {
    if (this.settled || this.closing || this.running) return this.task;
    this.pausing = new AbortController();
    this.task = this.run();
    return this.task;
  }

  /**
   * Accept the turn's lifecycle, then admit its first prompt. Acceptance must precede the prompt: Claude can
   * request questionnaires within one model round, and those bind to the accepted turn. Context that
   * acceptance injects meanwhile, such as a working-status notice, prefixes the prompt; steers follow it.
   * The returned task settles exactly once.
   */
  async start(content: ClaudePromptContent) {
    const deferred = this.beforePrompt;
    if (!deferred) throw new Error("This Claude turn already sent its first prompt.");
    let warning: string | null = null;
    try {
      await this.options.observe({
        projectId: this.options.projectId,
        turnStarted: { threadId: this.threadId, startedAt: Date.now() },
        lifecycle: { threadId: this.threadId, event: { kind: "acceptedIntent", turnId: this.turnId } },
        displayLabel: null,
      });
      this.options.broadcast({ method: "thread/status/changed", params: { threadId: this.threadId, status: { type: "active", activeFlags: [] } } });
      const turn = await this.options.readTurn();
      if (turn) this.options.broadcast({ method: "turn/started", params: { threadId: this.threadId, turn } });
    } catch (error) {
      warning = `Turn started, but its working state could not be published: ${
        error instanceof Error ? error.message.slice(0, 300) : "unknown failure"}`;
      logProcess({ source: "CLAUDE", subject: `turn ${this.turnId.slice(0, 8)} prompt`, status: "warning", detail: warning });
    }
    this.beforePrompt = null;
    this.options.session.push(claudePrompt(deferred.context.length
      ? prefixClaudePrompt(deferred.context.join("\n\n"), content) : content));
    for (const steer of deferred.steers) this.options.session.push(steer);
    return { task: this.continue(), warning };
  }

  /** False once the turn is ending; later messages belong to a new turn. */
  get acceptingInput() {
    return this.closing === null && !this.stopped && !this.ending;
  }

  /** Resolve after this turn released its process and published its settlement. */
  whenSettled() {
    return this.task.then(() => undefined, () => undefined);
  }

  /**
   * Queue a steer; it is recorded only when Claude acknowledges folding it into the conversation.
   * False when the turn is ending: nothing is queued or held, and the caller delivers it to a later turn.
   */
  steer(entry: WorkbenchSteerHistoryEntry, content: ClaudePromptContent) {
    if (!entry.itemId) throw new Error("Claude steer has no item identity.");
    if (!this.acceptingInput) return false;
    const message = claudePrompt(content, { uuid: entry.itemId });
    if (this.beforePrompt) this.beforePrompt.steers.push(message);
    else this.options.session.push(message);
    this.undelivered.set(entry.itemId, entry);
    return true;
  }

  inject(text: string) {
    if (this.beforePrompt) this.beforePrompt.context.push(text);
    else this.options.session.push(claudePrompt(text, { synthetic: true }));
  }

  /** Inject non-text context, such as a screenshot, as its own synthetic message; it follows the prompt if accepted early. */
  injectContent(content: ClaudePromptContent) {
    if (!this.acceptingInput) throw new Error("Claude turn is closing and cannot accept more context.");
    const message = claudePrompt(content, { synthetic: true });
    if (this.beforePrompt) this.beforePrompt.steers.push(message);
    else this.options.session.push(message);
  }

  async interrupt() {
    this.stopped = true;
    try {
      await this.options.session.interrupt();
    } finally {
      const closing = this.close();
      await this.task;
      await closing;
      await this.finish("interrupted");
    }
  }

  private async run() {
    this.running = true;
    let status: Exclude<Settlement, "interrupted"> | "paused" = "failed";
    try {
      status = await this.consume();
    } catch (error) {
      this.ending = true;
      if (!this.stopped) {
        this.failure = error instanceof Error ? error.message.slice(0, 500) : "unknown failure";
        logProcess({
          source: "CLAUDE", subject: `turn ${this.turnId.slice(0, 8)} query`, status: "failed", error: this.failure,
          trace: this.options.session.stderr().slice(-1000),
        });
      }
    } finally {
      this.running = false;
    }
    if (status === "paused") return;
    await this.close();
    if (!this.stopped) await this.finish(status);
  }

  private async consume(): Promise<Exclude<Settlement, "interrupted"> | "paused"> {
    const { transcript } = this.options;
    for (;;) {
      const read = await this.options.session.read(this.pausing.signal);
      if (read.kind === "paused") return "paused";
      if (read.kind === "end") {
        this.ending = true;
        return "failed";
      }
      const { message } = read;
      if (message.type === "stream_event") {
        await transcript.recordStreamEvent(this.threadId, this.turnId, message);
      } else if (message.type === "assistant") {
        await transcript.recordAssistant(this.threadId, this.turnId, message);
        if (!message.parent_tool_use_id) this.apiError = message.error ?? null;
        if (!message.parent_tool_use_id && message.message.usage) {
          this.last = claudeTokenBreakdown(message.message.usage);
          await this.recordUsage();
        }
      } else if (message.type === "rate_limit_event") {
        const { status, resetsAt } = message.rate_limit_info;
        this.usageLimit = status === "rejected"
          ? { resumeAt: resetsAt === undefined ? null : normalizeWorkbenchTimestampMs(resetsAt) } : null;
      } else if (message.type === "user") {
        if ("isReplay" in message && message.isReplay) await this.deliver(message.uuid);
        else await transcript.recordNativeToolResults(this.threadId, message);
      } else if (message.type === "result") {
        for (const uuid of message.user_message_uuids ?? []) await this.deliver(uuid);
        this.total = addBreakdowns(this.total, claudeTokenBreakdown(message.usage));
        this.contextWindow = this.options.contextWindow ?? mainContextWindow(message) ?? this.contextWindow;
        await this.recordUsage();
        this.options.usageChanged();
        // Steers Claude has not consumed yet run as follow-up results inside this Workbench turn. Other queued
        // context, such as a late working-status notice, does not earn another model turn.
        if (!this.stopped && this.undelivered.size > 0) continue;
        this.ending = true;
        if (message.subtype === "success" && !message.is_error) return "completed";
        this.failure = (message.subtype === "success" ? message.result : message.errors.join("\n")).trim() || message.subtype;
        return "failed";
      }
    }
  }

  private async deliver(uuid: string) {
    const entry = this.undelivered.get(uuid);
    if (!entry) return;
    this.undelivered.delete(uuid);
    await this.options.transcript.recordSteer({
      ...entry, status: "sent", resolvedAt: Date.now(), canonicalItemId: entry.itemId ?? null,
    });
  }

  /** Persist for later reads and publish live; clients only learn current usage from the notification. */
  private async recordUsage() {
    if (!this.last) return;
    const tokenUsage = { last: this.last, total: this.total, modelContextWindow: this.contextWindow };
    await this.options.transcript.recordContextUsage(this.threadId, tokenUsage);
    this.options.broadcast({
      method: "thread/tokenUsage/updated", params: { threadId: this.threadId, turnId: this.turnId, tokenUsage },
    });
  }

  private close() {
    this.closing ??= (async () => {
      await this.options.session.close();
      await this.options.release();
    })();
    return this.closing;
  }

  /** The only settlement path: leftover steers, the transcript turn, thread lifecycle, and live notifications. */
  private async finish(status: Settlement) {
    if (this.settled) return;
    this.settled = true;
    const now = Date.now();
    for (const entry of this.undelivered.values()) {
      await this.options.transcript.recordSteer({
        ...entry, resolvedAt: now,
        status: status === "failed" ? "failed" : "interrupted",
        error: status === "failed" ? "The Claude turn failed before this steer was delivered."
          : status === "completed" ? "The Claude turn ended before this steer was delivered." : null,
      });
    }
    this.undelivered.clear();
    await this.options.transcript.settleTurn(this.turnId, status);
    // Interrupted and failed turns never reach a result but may still have billed calls.
    this.options.usageChanged();
    await this.options.observe({
      projectId: this.options.projectId, turnStarted: null, displayLabel: null,
      lifecycle: { threadId: this.threadId, event: {
        kind: "turnCompleted", turnId: this.turnId, status, ...(status === "failed" && this.failure ? { error: this.failure } : {}),
        ...(status === "failed" && this.usageLimit ? { usageLimit: this.usageLimit } : {}),
        ...(status === "failed" && this.apiError && TRANSIENT_API_ERRORS.has(this.apiError) ? { transient: true as const } : {}),
      } },
    });
    const turn = await this.options.readTurn();
    if (turn) this.options.broadcast({ method: "turn/completed", params: { threadId: this.threadId, turn } });
    this.options.broadcast({ method: "thread/status/changed", params: { threadId: this.threadId, status: { type: "idle" } } });
  }
}
