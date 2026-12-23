/*
 * Exports:
 * - OpenCodeEventControllerOptions: provider-local event, transcript, and lifecycle ports.
 * - default OpenCodeEventController: translate OpenCode events (commentary-tool input as exact commentary; synthetic hint deliveries as no user intent; step boundaries as live model response timing) into direct live facts and one terminal canonical settlement with usage-limit or transient failure causes; apply per-session activity baselines; mark turns OpenCode resumed itself after a restart, never adopting one in a session its thread left.
 */
import { logProcess } from "workbench-shared/process/process-log";
import type { OpenCodeEvent, SessionInfo, SessionStructuredError, SessionToolFailed, SessionToolSuccess } from "@opencode/client";
import type { WorkbenchProviderObservation, WorkbenchTranscriptNotification } from "workbench-shared/workbench/provider/provider-observation";
import type { JsonValue, ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { ThreadStatus, Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import {
  type WorkbenchThreadId, type WorkbenchTurnId, WorkbenchTurnIdSchema,
} from "workbench-shared/workbench/identity";
import { openCodeToolContentItems } from "./OpenCodeTranscriptAdapter";
import type OpenCodeTranscriptAdapter from "./OpenCodeTranscriptAdapter";
import { openCodeContentSource, openCodeItemSource } from "./open-code-source-id";
import type { OpenCodePatchObservation } from "./opencode-workbench-rpc";
import { describeErrorCauseChain } from "workbench-shared/process/error-cause-chain";
import { openCodeToolKind } from "./open-code-tool-kind";
import type OpenCodeThreadOperations from "./OpenCodeThreadOperations";
import type { OpenCodeNativeActivity } from "./OpenCodeThreadOperations";
import type { WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";

type ActiveTurn = { threadId: WorkbenchThreadId; turnId: WorkbenchTurnId };

/** OpenCode's own classification of a lost connection, a timeout or a temporary provider failure. */
const TRANSIENT_ERROR_TYPES: ReadonlySet<string> = new Set(["provider.transport", "provider.timeout", "provider.internal"]);
const SERVER_ERROR_STATUS = 500;

function isTransientOpenCodeError(error: SessionStructuredError) {
  return TRANSIENT_ERROR_TYPES.has(error.type) || (error.status !== undefined && error.status >= SERVER_ERROR_STATUS);
}

export interface OpenCodeEventControllerOptions {
  broadcast?(notification: WorkbenchTranscriptNotification): void;
  invalidateModelCatalogs?(): void;
  observe(facts: WorkbenchProviderObservation): Promise<WorkbenchThreadLifecycle | null | void>;
  threads: {
    consumeRequestedInterrupt?(nativeThreadId: string): boolean;
    currentTurn(nativeThreadId: string): ActiveTurn | null;
    markExecutionSettled(nativeThreadId: string): void;
    markExecutionStarted(nativeThreadId: string): void;
    promptCancelled?(nativeThreadId: string, inboxID: string): void;
    promptDelivered?(nativeThreadId: string, inboxID: string): void;
    recordUsage(nativeThreadId: string, tokens: SessionInfo["tokens"], observedAt: number): ReturnType<OpenCodeThreadOperations["recordUsage"]>;
    refreshUsage(threadId: string): void;
    syncNative(nativeThreadId: string): Promise<{
      threadId: WorkbenchThreadId;
      turn?: Turn | null;
      latestTurnId?: WorkbenchTurnId | null;
      hasPendingSteers?: boolean;
      maintenance?: boolean;
    }>;
    syncCreatedNative?(nativeThreadId: string): Promise<{ threadId: WorkbenchThreadId } | null>;
    reconcileActivity?(
      signal: AbortSignal, wasTouched: (sessionID: string) => boolean, sessionID?: string,
    ): ReturnType<OpenCodeThreadOperations["reconcileActivity"]>;
    restartResumption?(sessionID: string): ReturnType<OpenCodeThreadOperations["restartResumption"]>;
  } & Pick<OpenCodeThreadOperations, "acceptExecutionEvent">;
  transcript: Pick<OpenCodeTranscriptAdapter, "appendText" | "recordItem" | "recordTurnState">
    & Partial<Pick<OpenCodeTranscriptAdapter, "previewToolPatch" | "recordModelResponse">>;
}

interface ToolState {
  input: JsonValue;
  name: string;
  startedAt: number;
  active?: ActiveTurn;
  itemId?: string;
  metadata?: JsonValue;
  /** The assistant message that issued this call; one message is one model response. */
  assistantMessageID?: string;
}
type DynamicToolItem = Extract<ThreadItem, { type: "dynamicToolCall" }>;

/** Direct wb tools reach Workbench through MCP, which records them; their native part would duplicate that item. */
function isWorkbenchRecorded(tool: ToolState | undefined) {
  return tool !== undefined && openCodeToolKind(tool.name) === "workbench";
}

/** Commentary tool input is the agent's exact user-visible message, not a tool call. */
function commentaryText(tool: ToolState | undefined) {
  if (!tool || openCodeToolKind(tool.name) !== "commentary") return null;
  const input = tool.input;
  const text = input && typeof input === "object" && !Array.isArray(input) ? input.text : undefined;
  return typeof text === "string" ? text : "";
}

function parseToolInput(text: string): JsonValue {
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return text;
  }
}

export default class OpenCodeEventController {
  private readonly tools = new Map<string, Map<string, ToolState>>();
  /** Queued synthetic inbox items: Workbench's own hidden hints, whose delivery is no user intent. */
  private readonly syntheticInbox = new Set<string>();
  private readonly previews = new Map<string, {
    requestID: string;
    calls: Map<string, Extract<OpenCodePatchObservation, { kind: "preview" }>>;
  }>();

  constructor(private readonly options: OpenCodeEventControllerOptions) {}

  acceptPatchPreview(observation: OpenCodePatchObservation) {
    const previous = this.previews.get(observation.sessionID);
    if (observation.kind === "request") {
      this.clearPreviews(observation.sessionID);
      this.previews.set(observation.sessionID, { requestID: observation.requestID, calls: new Map() });
      return;
    }
    if (!previous || previous.requestID !== observation.requestID) return;
    if (observation.kind === "withdraw") {
      this.clearPreviews(observation.sessionID);
      return;
    }
    previous.calls.set(observation.callID, observation);
    this.publishPreview(observation.sessionID, observation.callID);
  }

  dispose() {
    for (const sessionID of this.previews.keys()) this.clearPreviews(sessionID);
    this.tools.clear();
    this.syntheticInbox.clear();
  }

  /** Baseline every session after connecting, or one `sessionID` after its event failed; one session's failure never stops another's. */
  async reconcileConnection(signal: AbortSignal, wasTouched: (sessionID: string) => boolean, sessionID?: string) {
    if (!this.options.threads.reconcileActivity) throw new Error("OpenCode activity reconciliation is unavailable.");
    if (!sessionID) this.announceModelCatalogChange();
    for (const fact of await this.options.threads.reconcileActivity(signal, wasTouched, sessionID)) {
      signal.throwIfAborted();
      try {
        await this.applyActivity(fact, wasTouched);
      } catch (error) {
        if (signal.aborted) throw error;
        logProcess({ source: "OPENCODE", subject: `session ${fact.sessionID} activity reconciliation`, status: "failed", error });
      }
    }
  }

  private async applyActivity(
    fact: OpenCodeNativeActivity,
    wasTouched: (sessionID: string) => boolean,
  ) {
    if (wasTouched(fact.sessionID) || fact.maintenance || !fact.turn) return;
    const turnId = WorkbenchTurnIdSchema.parse(fact.turn.id);
    if (fact.active) {
      this.options.threads.markExecutionStarted(fact.sessionID);
      await this.options.observe({
        projectId: fact.projectId, turnStarted: null, displayLabel: null,
        lifecycle: { threadId: fact.threadId, event: { kind: "acceptedIntent", turnId } },
        ...fact.resumedAfterRestart ? { resumedAfterRestart: { threadId: fact.threadId, turnId } } : {},
      });
      this.broadcastThreadStatus(fact.threadId, { activeFlags: [], type: "active" });
      this.broadcastTurn("turn/started", fact.threadId, fact.turn);
      return;
    }
    this.options.threads.refreshUsage(fact.threadId);
    const status = fact.outcome === "succeeded" ? "completed"
      : fact.outcome === "failed" ? "failed"
        : fact.outcome === "interrupted" ? "interrupted"
          : fact.turn.status === "inProgress" ? "interrupted" : fact.turn.status;
    if (fact.turn.status === "inProgress") {
      await this.options.transcript.recordTurnState({
        threadId: fact.threadId, turnId, state: status, observedAt: fact.idleAt ?? Date.now(),
      });
    }
    if (wasTouched(fact.sessionID)) return;
    this.options.threads.markExecutionSettled(fact.sessionID);
    await this.options.observe({
      projectId: fact.projectId, turnStarted: null, displayLabel: null,
      lifecycle: { threadId: fact.threadId, event: { kind: "turnCompleted", turnId, status } },
    });
    this.broadcastTurn("turn/completed", fact.threadId, { ...fact.turn, status });
    this.broadcastThreadStatus(fact.threadId, { type: "idle" });
  }

  async accept(event: OpenCodeEvent) {
    if (event.type === "model.updated" || event.type === "provider.updated") {
      this.announceModelCatalogChange();
      return;
    }
    const sessionID = "data" in event && event.data && "sessionID" in event.data
      ? event.data.sessionID as string
      : null;
    if (!sessionID) return;

    switch (event.type) {
      case "session.created":
      case "session.renamed":
        if (this.options.threads.syncCreatedNative) await this.options.threads.syncCreatedNative(sessionID);
        else await this.options.threads.syncNative(sessionID);
        return;
      case "session.usage.updated": {
        const usage = await this.options.threads.recordUsage(sessionID, event.data.tokens, event.created);
        if (usage) {
          const { contextTokens, ...notification } = usage;
          this.options.broadcast?.({
            method: "thread/tokenUsage/updated",
            params: notification,
          });
        }
        return;
      }
      case "session.inbox.enqueued":
        if (event.data.item.type === "synthetic") this.syntheticInbox.add(event.data.inboxID);
        return;
      case "session.inbox.cancelled":
        this.syntheticInbox.delete(event.data.inboxID);
        this.options.threads.promptCancelled?.(sessionID, event.data.inboxID);
        return;
      case "session.inbox.delivered": {
        // A delivered hint would replace the agent's task status with fresh working intent.
        if (this.syntheticInbox.delete(event.data.inboxID)) return;
        this.options.threads.promptDelivered?.(sessionID, event.data.inboxID);
        const identity = await this.options.threads.syncNative(sessionID);
        if (identity.maintenance) return;
        const turn = identity.turn;
        if (!turn) return;
        await this.options.observe({
          turnStarted: null,
          lifecycle: {
            threadId: identity.threadId,
            event: { kind: "acceptedIntent", turnId: WorkbenchTurnIdSchema.parse(turn.id) },
          },
          displayLabel: null,
        });
        this.broadcastThreadStatus(identity.threadId, { activeFlags: [], type: "active" });
        this.broadcastTurn("turn/started", identity.threadId, turn);
        return;
      }
      case "session.execution.started": {
        if (!this.options.threads.acceptExecutionEvent(sessionID, event.durable.seq)) return;
        // OpenCode resumes claimed turns by itself when its service boots, sometimes only after Workbench reconnects.
        const resumption = await this.options.threads.restartResumption?.(sessionID) ?? null;
        if (resumption === "interrupted") return;
        this.options.threads.markExecutionStarted(sessionID);
        const identity = await this.options.threads.syncNative(sessionID);
        if (identity.maintenance) return;
        const active = await this.active(sessionID);
        await this.options.transcript.recordTurnState({
          ...active,
          state: "inProgress",
          observedAt: event.created,
        });
        await this.options.observe({
          turnStarted: { threadId: active.threadId, startedAt: event.created },
          lifecycle: {
            threadId: active.threadId,
            event: { kind: "acceptedIntent", turnId: active.turnId },
          },
          displayLabel: null,
          ...resumption === "resumed" ? { resumedAfterRestart: active } : {},
        });
        this.broadcastThreadStatus(active.threadId, { activeFlags: [], type: "active" });
        return;
      }
      case "session.step.started":
      case "session.step.streamed":
      case "session.step.ended":
      case "session.step.failed": {
        if (!this.options.transcript.recordModelResponse) return;
        const active = await this.active(sessionID);
        await this.options.transcript.recordModelResponse({
          ...active,
          modelResponse: event.data.assistantMessageID,
          requestedAt: event.type === "session.step.started" ? event.data.started : null,
          firstOutputAt: event.type === "session.step.streamed" ? event.created : null,
          completedAt: event.type === "session.step.ended" || event.type === "session.step.failed" ? event.created : null,
        });
        return;
      }
      case "session.text.started": {
        const active = await this.active(sessionID);
        await this.options.transcript.recordItem({
          ...active,
          source: openCodeContentSource(event.data.assistantMessageID, "text", event.data.ordinal),
          item: this.agentMessage(""),
          lifecycle: "streaming",
          observedAt: event.created,
        });
        return;
      }
      case "session.text.delta": {
        const active = await this.active(sessionID);
        this.options.transcript.appendText({
          ...active,
          source: openCodeContentSource(event.data.assistantMessageID, "text", event.data.ordinal),
          field: "agentMessageText",
          index: null,
          text: event.data.delta,
        });
        return;
      }
      case "session.text.ended": {
        const active = await this.active(sessionID);
        await this.options.transcript.recordItem({
          ...active,
          source: openCodeContentSource(event.data.assistantMessageID, "text", event.data.ordinal),
          item: this.agentMessage(event.data.text),
          lifecycle: "completed",
          observedAt: event.created,
        });
        return;
      }
      case "session.reasoning.started": {
        const active = await this.active(sessionID);
        await this.options.transcript.recordItem({
          ...active,
          source: openCodeContentSource(event.data.assistantMessageID, "reasoning", event.data.ordinal),
          item: this.reasoning(""),
          lifecycle: "streaming",
          observedAt: event.created,
        });
        return;
      }
      case "session.reasoning.delta": {
        const active = await this.active(sessionID);
        this.options.transcript.appendText({
          ...active,
          source: openCodeContentSource(event.data.assistantMessageID, "reasoning", event.data.ordinal),
          field: "reasoningSummary",
          index: 0,
          text: event.data.delta,
        });
        return;
      }
      case "session.reasoning.ended": {
        const active = await this.active(sessionID);
        await this.options.transcript.recordItem({
          ...active,
          source: openCodeContentSource(event.data.assistantMessageID, "reasoning", event.data.ordinal),
          item: this.reasoning(event.data.text),
          lifecycle: "completed",
          observedAt: event.created,
        });
        return;
      }
      case "session.tool.input.started": {
        const active = await this.active(sessionID);
        this.setTool(sessionID, event.data.id, {
          active, input: "", name: event.data.name, startedAt: event.created,
          assistantMessageID: event.data.assistantMessageID,
        });
        if (openCodeToolKind(event.data.name) !== "tool") return;
        await this.recordTool(sessionID, event.data.id, "inProgress", event.created);
        return;
      }
      case "session.tool.input.ended": {
        const previous = this.getTool(sessionID, event.data.id);
        this.setTool(sessionID, event.data.id, {
          ...previous,
          input: parseToolInput(event.data.text),
          name: previous?.name ?? "unknown",
          startedAt: previous?.startedAt ?? event.created,
          assistantMessageID: previous?.assistantMessageID ?? event.data.assistantMessageID,
        });
        await this.recordInput(sessionID, event.data.id, event.created);
        return;
      }
      case "session.tool.called": {
        const previous = this.getTool(sessionID, event.data.id);
        this.setTool(sessionID, event.data.id, {
          ...previous,
          input: event.data.input,
          name: previous?.name ?? "unknown",
          startedAt: previous?.startedAt ?? event.created,
          assistantMessageID: previous?.assistantMessageID ?? event.data.assistantMessageID,
        });
        await this.recordInput(sessionID, event.data.id, event.created);
        return;
      }
      case "session.tool.progress": {
        const previous = this.getTool(sessionID, event.data.id);
        if (previous) {
          previous.metadata = event.data.metadata;
          if (!isWorkbenchRecorded(previous) && commentaryText(previous) === null) {
            await this.recordTool(sessionID, event.data.id, "inProgress", event.created);
          }
        }
        return;
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const previous = this.getTool(sessionID, event.data.id);
        const active = previous?.active ?? await this.active(sessionID);
        const metadata = event.data.metadata ?? previous?.metadata;
        const succeeded = event.type === "session.tool.success"
          && !(metadata && typeof metadata === "object" && !Array.isArray(metadata) && metadata.error === true);
        if (isWorkbenchRecorded(previous) || commentaryText(previous) !== null) {
          this.deleteTool(sessionID, event.data.id);
          return;
        }
        const assistantMessageID = previous?.assistantMessageID ?? event.data.assistantMessageID;
        await this.options.transcript.recordItem({
          ...active,
          source: openCodeItemSource(event.data.id),
          item: {
            ...this.toolItem(event.data.id, previous, succeeded ? "completed" : "failed"),
            ...(metadata !== undefined ? { metadata } : {}),
            contentItems: openCodeToolContentItems(
              event.data.content,
              event.type === "session.tool.failed" ? event.data.error : undefined,
            ),
            success: succeeded,
            durationMs: previous ? Math.max(0, event.created - previous.startedAt) : null,
          },
          lifecycle: "completed",
          observedAt: event.created,
          ...(assistantMessageID ? { modelResponse: assistantMessageID } : {}),
        });
        this.previews.get(sessionID)?.calls.delete(event.data.id);
        this.deleteTool(sessionID, event.data.id);
        return;
      }
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        if (!this.options.threads.acceptExecutionEvent(sessionID, event.durable.seq)) return;
        const startingTurn = this.options.threads.currentTurn(sessionID);
        this.clearPreviews(sessionID);
        const requestedInterrupt = this.options.threads.consumeRequestedInterrupt?.(sessionID) ?? false;
        const status = requestedInterrupt ? "interrupted"
          : event.type === "session.execution.succeeded" ? "completed"
          : event.type === "session.execution.interrupted" ? "interrupted" : "failed";
        const identity = await this.options.threads.syncNative(sessionID);
        // Every ended execution billed tokens, including ones the settlement below declines to own.
        this.options.threads.refreshUsage(identity.threadId);
        if (event.type === "session.execution.succeeded" && identity.hasPendingSteers) return;
        if (startingTurn && this.options.threads.currentTurn(sessionID)?.turnId !== startingTurn.turnId) return;
        if (identity.latestTurnId && identity.latestTurnId !== this.options.threads.currentTurn(sessionID)?.turnId) return;
        if (identity.maintenance) {
          this.options.threads.markExecutionSettled(sessionID);
          return;
        }
        const turn = identity.turn;
        if (!turn) return;
        if (startingTurn && (turn.id !== startingTurn.turnId
          || this.options.threads.currentTurn(sessionID)?.turnId !== startingTurn.turnId)) return;
        this.options.threads.markExecutionSettled(sessionID);
        if (status !== "completed" || turn.status === "inProgress") {
          await this.options.transcript.recordTurnState({
            threadId: identity.threadId,
            turnId: WorkbenchTurnIdSchema.parse(turn.id),
            state: status,
            observedAt: event.created,
          });
        }
        await this.options.observe({
          turnStarted: null,
          lifecycle: {
            threadId: identity.threadId,
            event: {
              kind: "turnCompleted",
              turnId: WorkbenchTurnIdSchema.parse(turn.id),
              status,
              ...(status === "failed" && event.type === "session.execution.failed" ? {
                error: event.data.error.message,
                ...(event.data.error.status === 429 ? { usageLimit: {
                  resumeAt: event.data.error.retryAfterMs === undefined ? null : event.created + event.data.error.retryAfterMs,
                } } : {}),
                ...(isTransientOpenCodeError(event.data.error) ? { transient: true as const } : {}),
              } : {}),
            },
          },
          displayLabel: null,
        });
        this.broadcastTurn("turn/completed", identity.threadId, { ...turn, status });
        this.broadcastThreadStatus(identity.threadId, { type: "idle" });
      }
    }
  }

  private announceModelCatalogChange() {
    this.options.invalidateModelCatalogs?.();
    this.options.broadcast?.({ method: "models/updated", params: {} });
  }

  private broadcastThreadStatus(threadId: WorkbenchThreadId, status: ThreadStatus) {
    this.options.broadcast?.({ method: "thread/status/changed", params: { threadId, status } });
  }

  private broadcastTurn(method: "turn/started" | "turn/completed", threadId: WorkbenchThreadId, turn: Turn) {
    this.options.broadcast?.({ method, params: { threadId, turn } });
  }

  private async active(sessionID: string): Promise<ActiveTurn> {
    const current = this.options.threads.currentTurn(sessionID);
    if (current) return current;
    await this.options.threads.syncNative(sessionID);
    const recovered = this.options.threads.currentTurn(sessionID);
    if (!recovered) throw new Error("OpenCode event has no admitted Workbench turn.");
    return recovered;
  }

  /** Complete tool input becomes exact commentary for the commentary tool, otherwise an in-progress tool item. */
  private async recordInput(sessionID: string, id: string, observedAt: number) {
    const state = this.getTool(sessionID, id);
    if (isWorkbenchRecorded(state)) return;
    const text = commentaryText(state);
    if (text === null) {
      await this.recordTool(sessionID, id, "inProgress", observedAt);
      return;
    }
    await this.options.transcript.recordItem({
      ...(state?.active ?? await this.active(sessionID)),
      source: openCodeItemSource(id),
      item: this.agentMessage(text, "commentary"),
      lifecycle: "completed",
      observedAt,
    });
  }

  private async recordTool(sessionID: string, id: string, status: "inProgress", observedAt: number) {
    const state = this.getTool(sessionID, id);
    const active = state?.active ?? await this.active(sessionID);
    const itemId = await this.options.transcript.recordItem({
      ...active,
      source: openCodeItemSource(id),
      item: this.toolItem(id, this.getTool(sessionID, id), status),
      lifecycle: "streaming",
      observedAt,
      ...(state?.assistantMessageID ? { modelResponse: state.assistantMessageID } : {}),
    });
    if (state) {
      state.active = active;
      state.itemId = itemId;
    }
    this.publishPreview(sessionID, id);
  }

  private publishPreview(sessionID: string, id: string) {
    const preview = this.previews.get(sessionID)?.calls.get(id);
    const tool = this.getTool(sessionID, id);
    if (!preview || !tool?.active || !tool.itemId || preview.tool !== tool.name) return;
    this.options.transcript.previewToolPatch?.({ ...tool.active, itemId: tool.itemId, files: preview.files });
  }

  private clearPreviews(sessionID: string) {
    const previous = this.previews.get(sessionID);
    for (const id of previous?.calls.keys() ?? []) {
      const tool = this.getTool(sessionID, id);
      if (tool?.active && tool.itemId) {
        this.options.transcript.previewToolPatch?.({ ...tool.active, itemId: tool.itemId, files: [] });
      }
    }
    this.previews.delete(sessionID);
  }

  private getTool(sessionID: string, id: string) {
    return this.tools.get(sessionID)?.get(id);
  }

  private setTool(sessionID: string, id: string, state: ToolState) {
    const sessionTools = this.tools.get(sessionID) ?? new Map<string, ToolState>();
    sessionTools.set(id, state);
    this.tools.set(sessionID, sessionTools);
  }

  private deleteTool(sessionID: string, id: string) {
    const sessionTools = this.tools.get(sessionID);
    if (!sessionTools) return;
    sessionTools.delete(id);
    if (!sessionTools.size) this.tools.delete(sessionID);
  }

  private toolItem(id: string, state: ToolState | undefined, status: "inProgress" | "completed" | "failed"): DynamicToolItem {
    return {
      type: "dynamicToolCall",
      id,
      namespace: "opencode",
      tool: state?.name ?? "unknown",
      arguments: state?.input ?? {},
      status,
      contentItems: null,
      success: status === "completed" ? true : status === "failed" ? false : null,
      durationMs: null,
      ...(state?.metadata !== undefined ? { metadata: state.metadata } : {}),
      ...(state?.name === "execute" ? { toolCallGroupId: id } : {}),
    };
  }

  private agentMessage(text: string, phase: "commentary" | null = null): ThreadItem {
    return {
      type: "agentMessage",
      id: "pending",
      text,
      phase,
      memoryCitation: null,
      delivery: null,
      questions: null,
    };
  }

  private reasoning(text: string): ThreadItem {
    return { type: "reasoning", id: "pending", summary: [text], content: [] };
  }

}
