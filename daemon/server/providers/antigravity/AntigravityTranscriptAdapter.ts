/*
 * Exports:
 * - isAntigravityWorkbenchCall: whether an agy tool call is a wb MCP call, which Workbench records itself.
 * - AntigravityTranscriptTurnState: plain in-flight transcript state of one live turn, handed across bridge reloads.
 * - default AntigravityTranscriptAdapter: admit Antigravity threads, turns, ACP session updates (streamed messages and thoughts,
 *   native tool calls with their file edit evidence and claim refusals, step checklist updates, compaction summaries), steers, questionnaires, wb calls and context usage into
 *   canonical history, and expose which turns this daemon still owns.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import {
  NativeThreadIdSchema, NativeTurnIdSchema, ProjectIdSchema, WorkbenchItemIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema,
  type WorkbenchThreadId, type WorkbenchTurnId,
} from "workbench-shared/workbench/identity";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchSteerHistoryEntry } from "workbench-shared/types";
import type { WorkbenchQuestionnaireHistoryEntryState } from "workbench-shared/workbench/thread/thread-state";
import type { ThreadTokenUsage } from "workbench-shared/workbench/thread/thread-context-usage";
import {
  AGENT_STEPS_TOOL, advanceAgentSteps, type AgentStep, type AgentStepsArguments, type AgentStepsState, type AgentStepStatus,
} from "workbench-shared/workbench/thread/agent-steps";
import {
  readAntigravityEdits, type NativeFileChangeMetadata,
} from "workbench-shared/workbench/provider/native-file-change-metadata";
import { WORKBENCH_UNCLAIMED_FILE_CHANGE_REASON_PREFIX } from "workbench-shared/workbench/thread/workbench-file-change";
import type WorkbenchThreadIdentityController from "../../thread/WorkbenchThreadIdentityController";
import type WorkbenchTranscriptIdentityController from "../../transcript/WorkbenchTranscriptIdentityController";
import type { DaemonTranscriptRegistration } from "../../daemon-runtime-objects";
import type { ToolResultSpill, WorkbenchTranscriptItemLifecycle } from "../../database/transcript/workbench-transcript-types";
import {
  ProviderToolMetadataSchema, type ProviderToolMetadata, type ProviderToolResult, type WorkbenchToolTranscriptReference,
} from "../provider-execution";
import type { AcpContentBlock, AcpSessionUpdate, AcpToolCallFields } from "./acp-protocol";

/** Eager wb tools run as `mcp_wb_<tool>`; lazy ones through `call_mcp_tool`, titled `MCP Tool <tool>` (t3code AntigravityAcpSupport.ts#L247). */
const EAGER_WB_TITLE = /^Run(?:ning)? mcp_wb_[A-Za-z0-9_]+\??$/u;
const LAZY_MCP_TITLE = /^MCP Tool [A-Za-z0-9_]+\??$/u;
/** agy reports its checklist only as `update_steps` tool calls, never as ACP plan updates (t3code AntigravityProtocol.ts makeAntigravityUpdateStepsPlans). */
const UPDATE_STEPS_TITLE = /^Run(?:ning)? update_steps$/u;

const STEP_STATUS: Readonly<Record<string, AgentStepStatus>> = {
  done: "completed", completed: "completed", in_progress: "inProgress", skipped: "skipped", failed: "failed",
};

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

export function isAntigravityWorkbenchCall(call: Pick<AcpToolCallFields, "title" | "rawInput"> & { name?: unknown }) {
  const title = call.title?.trim() ?? "";
  if (EAGER_WB_TITLE.test(title) || (typeof call.name === "string" && call.name.startsWith("mcp_wb_"))) return true;
  return LAZY_MCP_TITLE.test(title) && record(call.rawInput)?.ServerName === "wb";
}

interface TurnScope {
  threadId: WorkbenchThreadId;
  turnId: WorkbenchTurnId;
  nativeThreadId: ReturnType<typeof NativeThreadIdSchema.parse>;
  nativeTurnId: ReturnType<typeof NativeTurnIdSchema.parse>;
  nativeLocation: string;
  createdAt: number;
  startedAt: number;
  turnIndex: number;
}

type BlockKind = "text" | "thinking";
interface OpenBlock { kind: BlockKind; messageId: string | null; reference: string; itemId: string; text: string }
/** `stepsBefore`: for a steps update, the turn's checklist before it, so later input to the same call re-diffs from there. */
interface ToolState {
  reference: string; tool: string; arguments: ProviderToolMetadata; startedAt: number; workbench: boolean;
  stepsBefore?: AgentStepsState | null;
}

export interface AntigravityTranscriptTurnState {
  scope: TurnScope;
  open: OpenBlock | null;
  tools: [string, ToolState][];
  compaction: [string, string] | null;
  steps: AgentStepsState | null;
}

function normaliseStep(title: unknown, status: unknown): AgentStep | null {
  if (typeof title !== "string" || !title.trim()) return null;
  return { title: title.trim(), status: (typeof status === "string" && STEP_STATUS[status.toLowerCase()]) || "pending" };
}

function updateStepsInput(rawInput: unknown): AgentStep[] | null {
  const steps = record(rawInput)?.steps;
  if (!Array.isArray(steps)) return null;
  return steps.flatMap(step => normaliseStep(record(step)?.title, record(step)?.status) ?? []);
}

function stepsMetadata(args: AgentStepsArguments): ProviderToolMetadata {
  return { steps: args.steps, ...(args.previous ? { previous: args.previous } : {}), changedAt: args.changedAt };
}

function blockItem(kind: BlockKind, text: string): ThreadItem {
  return kind === "thinking"
    ? { type: "reasoning", id: "pending", summary: [], content: [text] }
    : { type: "agentMessage", id: "pending", text, phase: null, memoryCitation: null, delivery: null, questions: null };
}

function contentText(block: AcpContentBlock | undefined) {
  return block?.type === "text" && typeof block.text === "string" ? block.text : "";
}

function toolOutput(content: AcpToolCallFields["content"]) {
  return (content ?? []).map(entry => {
    if (entry.type === "content") return contentText(entry.content);
    if (entry.type === "diff" && entry.path) return `${entry.path}\n${entry.newText ?? ""}`;
    return "";
  }).filter(Boolean).join("\n\n");
}

function toolArguments(update: AcpToolCallFields): ProviderToolMetadata {
  const parsed = ProviderToolMetadataSchema.safeParse(update.rawInput ?? {});
  const args = parsed.success ? parsed.data : {};
  return update.title ? { title: update.title, ...args } : args;
}

/**
 * Evidence for a finished `edit_file`/`write_file`: the claim hook's denial, or where each edit's replacement now starts.
 * agy reports an edit's arguments but no hunk positions, so the edited file is read once to place them.
 */
async function fileChangeMetadata(tool: string, args: ProviderToolMetadata, completed: boolean, output: string, unclaimed: boolean) {
  if (tool !== "edit_file" && tool !== "write_file") return null;
  if (unclaimed || output.includes(WORKBENCH_UNCLAIMED_FILE_CHANGE_REASON_PREFIX)) {
    return { workbenchFailureKind: "unclaimed" } satisfies NativeFileChangeMetadata;
  }
  if (tool !== "edit_file" || !completed || typeof args.Path !== "string") return null;
  const edits = readAntigravityEdits(args);
  if (!edits.length) return null;
  let content: string;
  try { content = (await fs.readFile(args.Path, "utf8")).replaceAll("\r\n", "\n"); } catch { return null; }
  const editLineStarts = edits.map(({ replacement }) => {
    const index = replacement ? content.indexOf(replacement.replaceAll("\r\n", "\n")) : -1;
    return index < 0 ? null : content.slice(0, index).split("\n").length;
  });
  return { editLineStarts } satisfies NativeFileChangeMetadata;
}

export default class AntigravityTranscriptAdapter {
  private readonly turns = new Map<WorkbenchTurnId, TurnScope>();
  private readonly open = new Map<WorkbenchTurnId, OpenBlock>();
  private readonly tools = new Map<WorkbenchTurnId, Map<string, ToolState>>();
  /** The compaction summary streaming in a turn: its id and text so far. */
  private readonly compactions = new Map<WorkbenchTurnId, [string, string]>();
  /** Each turn's step checklist as its last update left it; per turn, as t3code keeps it, since agy's own reset point is undocumented. */
  private readonly steps = new Map<WorkbenchTurnId, AgentStepsState>();
  /** Native calls Workbench refused for lacking claims, whose rows say so whatever agy's own result reads. */
  private readonly unclaimed = new Map<WorkbenchTurnId, Set<string>>();

  constructor(private readonly owners: {
    threads: Pick<WorkbenchThreadIdentityController, "observe" | "observeTurn">;
    items: Pick<WorkbenchTranscriptIdentityController, "admit">;
    transcript: Pick<DaemonTranscriptRegistration, "record" | "acceptLiveUpdate" | "readContextUsage">;
  }) {}

  captureTurn(turnId: WorkbenchTurnId): AntigravityTranscriptTurnState | null {
    const scope = this.turns.get(turnId);
    if (!scope) return null;
    const open = this.open.get(turnId);
    return {
      scope: { ...scope }, open: open ? { ...open } : null,
      tools: [...this.tools.get(turnId) ?? []].map(([id, tool]) => [id, { ...tool }]),
      compaction: this.compactions.get(turnId) ?? null,
      steps: this.steps.get(turnId) ?? null,
    };
  }

  restoreTurn(state: AntigravityTranscriptTurnState) {
    const { turnId } = state.scope;
    this.turns.set(turnId, { ...state.scope });
    if (state.open) this.open.set(turnId, { ...state.open });
    this.tools.set(turnId, new Map(state.tools.map(([id, tool]) => [id, { ...tool }])));
    if (state.compaction) this.compactions.set(turnId, state.compaction);
    if (state.steps) this.steps.set(turnId, state.steps);
  }

  async create(sessionId: string, cwd: string, project: { id: string; rootPath: string; launchId?: string }) {
    const now = Date.now();
    const identity = await this.owners.threads.observe({
      native: { harness: "antigravity", nativeLocation: cwd, nativeThreadId: NativeThreadIdSchema.parse(sessionId) },
      projectId: ProjectIdSchema.parse(project.id), projectRoot: project.rootPath,
      ...(project.launchId ? { launchId: project.launchId } : {}),
      title: "New thread", createdAt: now, updatedAt: now, activityAt: now,
    });
    await this.owners.transcript.record([{
      kind: "thread", threadId: identity.threadId, projectId: ProjectIdSchema.parse(project.id),
      projectRoot: project.rootPath, title: "New thread", createdAt: now, updatedAt: now, activityAt: now,
    }], { source: "provider" });
    return identity.threadId;
  }

  async rename(threadId: WorkbenchThreadId, project: { id: string; rootPath: string; createdAt: number }, title: string) {
    const now = Date.now();
    await this.owners.transcript.record([{
      kind: "thread", threadId, projectId: ProjectIdSchema.parse(project.id), projectRoot: project.rootPath, title,
      createdAt: project.createdAt, updatedAt: now, activityAt: now,
    }], { source: "provider" });
  }

  async startTurn(input: {
    threadId: WorkbenchThreadId; sessionId: string; cwd: string; clientMessageId: string;
    content: Extract<ThreadItem, { type: "userMessage" }>["content"];
  }) {
    const now = Date.now();
    const nativeThreadId = NativeThreadIdSchema.parse(input.sessionId);
    const nativeTurnId = NativeTurnIdSchema.parse(input.clientMessageId);
    const turn = await this.owners.threads.observeTurn({
      kind: "turn", threadId: input.threadId, turnId: WorkbenchTurnIdSchema.parse(input.clientMessageId),
      nativeTurnId, nativeThreadId, nativeLocation: input.cwd, harnessId: "antigravity",
      state: "inProgress", createdAt: now, startedAt: now, endedAt: null, durationMs: null,
    });
    const scope: TurnScope = {
      threadId: input.threadId, turnId: turn.turnId, nativeThreadId, nativeTurnId, nativeLocation: input.cwd,
      createdAt: now, startedAt: now, turnIndex: turn.turnIndex,
    };
    this.turns.set(turn.turnId, scope);
    this.tools.set(turn.turnId, new Map());
    await this.owners.transcript.record([{
      kind: "turn", ...scope, harnessId: "antigravity", state: "inProgress", endedAt: null, durationMs: null,
    }], { source: "provider" });
    await this.recordItem(input.threadId, turn.turnId, `user:${input.clientMessageId}`, {
      type: "userMessage", id: input.clientMessageId, clientId: input.clientMessageId, content: input.content,
    }, now);
    return turn.turnId;
  }

  async recordItem(
    threadId: WorkbenchThreadId, turnId: WorkbenchTurnId, reference: string, item: ThreadItem,
    observedAt = Date.now(), source: "provider" | "workbench" = "provider", lifecycle?: WorkbenchTranscriptItemLifecycle,
  ) {
    const resolved = lifecycle ?? ((item.type === "dynamicToolCall" || item.type === "mcpToolCall") && item.status === "inProgress"
      ? "streaming" : "completed");
    const itemId = await this.admitItem(threadId, turnId, reference);
    await this.owners.transcript.record([{
      kind: "item", threadId, turnId, publicItemId: itemId, item: { ...item, id: itemId }, lifecycle: resolved, observedAt,
    }], { source });
    return itemId;
  }

  /** The item id a stable reference holds, admitted before its first record so the item can name itself. */
  private async admitItem(threadId: WorkbenchThreadId, turnId: WorkbenchTurnId, reference: string) {
    const [identity] = await this.owners.items.admit([{ threadId, sources: [{ turnId, kind: "stable", reference }] }]);
    return identity!.itemId;
  }

  /** Record one checklist update against the turn's list, linking each step it reports a change to back to it. */
  private async advanceSteps(scope: TurnScope, reference: string, before: AgentStepsState | null, steps: readonly AgentStep[]) {
    const itemId = await this.admitItem(scope.threadId, scope.turnId, reference);
    const next = advanceAgentSteps(before, steps, itemId);
    this.steps.set(scope.turnId, next.state);
    return stepsMetadata(next.arguments);
  }

  /** Apply one ACP session update of a live turn; updates that carry no transcript content are ignored here. */
  async apply(turnId: WorkbenchTurnId, update: AcpSessionUpdate) {
    const scope = this.turns.get(turnId);
    if (!scope) return;
    const { threadId } = scope;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const text = contentText(update.content);
        if (!text) return;
        await this.stream(scope, update.sessionUpdate === "agent_thought_chunk" ? "thinking" : "text", update.messageId ?? null, text);
        return;
      }
      case "tool_call":
      case "tool_call_update":
        await this.closeBlock(turnId);
        await this.tool(scope, update);
        return;
      case "plan": {
        await this.closeBlock(turnId);
        const steps = update.entries.flatMap(entry => normaliseStep(entry.content, entry.status) ?? []);
        if (!steps.length) return;
        const reference = `plan:${randomUUID()}`;
        const args = await this.advanceSteps(scope, reference, this.steps.get(turnId) ?? null, steps);
        await this.recordItem(threadId, turnId, reference, {
          type: "dynamicToolCall", id: "pending", ...AGENT_STEPS_TOOL, arguments: args,
          status: "completed", contentItems: null, success: true, durationMs: 0,
        });
        return;
      }
      case "compaction_summary_chunk": {
        const [id, text] = this.compactions.get(turnId) ?? [update.compactionId, ""];
        const next = text + contentText(update.content);
        this.compactions.set(turnId, [id, next]);
        await this.recordItem(threadId, turnId, `compaction:${id}`, blockItem("text", next), Date.now(), "provider", "streaming");
        return;
      }
      case "compaction_update": {
        const summary = update.summary?.map(contentText).join("") ?? this.compactions.get(turnId)?.[1] ?? "";
        this.compactions.set(turnId, [update.compactionId, summary]);
        if (summary) await this.recordItem(threadId, turnId, `compaction:${update.compactionId}`, blockItem("text", summary));
        return;
      }
      default:
    }
  }

  private async stream(scope: TurnScope, kind: BlockKind, messageId: string | null, text: string) {
    let block = this.open.get(scope.turnId);
    if (block && (block.kind !== kind || (messageId !== null && block.messageId !== null && block.messageId !== messageId))) {
      await this.closeBlock(scope.turnId);
      block = undefined;
    }
    if (!block) {
      const reference = `${kind}:${messageId ?? randomUUID()}:${scope.turnId}`;
      const itemId = await this.recordItem(scope.threadId, scope.turnId, reference, blockItem(kind, text), Date.now(), "provider", "streaming");
      this.open.set(scope.turnId, { kind, messageId, reference, itemId, text });
      return;
    }
    block.text += text;
    this.owners.transcript.acceptLiveUpdate?.({
      kind: "text", threadId: scope.threadId, turnId: scope.turnId, itemId: block.itemId,
      field: kind === "thinking" ? "reasoningContent" : "agentMessageText", index: kind === "thinking" ? 0 : null, text, append: true,
    });
  }

  private async closeBlock(turnId: WorkbenchTurnId) {
    const block = this.open.get(turnId);
    const scope = this.turns.get(turnId);
    if (!block || !scope) return;
    this.open.delete(turnId);
    await this.recordItem(scope.threadId, turnId, block.reference, blockItem(block.kind, block.text));
  }

  private async tool(scope: TurnScope, update: Extract<AcpSessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>) {
    const tools = this.tools.get(scope.turnId) ?? new Map<string, ToolState>();
    this.tools.set(scope.turnId, tools);
    let state = tools.get(update.toolCallId);
    if (!state) {
      const steps = UPDATE_STEPS_TITLE.test(update.title?.trim() ?? "");
      state = {
        reference: `tool:${update.toolCallId}`,
        tool: steps ? AGENT_STEPS_TOOL.tool : (typeof update.name === "string" && update.name) || update.kind || "tool",
        arguments: toolArguments(update), startedAt: Date.now(), workbench: isAntigravityWorkbenchCall(update),
        ...(steps ? { stepsBefore: this.steps.get(scope.turnId) ?? null } : {}),
      };
      tools.set(update.toolCallId, state);
    } else if (state.stepsBefore === undefined && (update.rawInput !== undefined || update.title)) {
      state.arguments = { ...state.arguments, ...toolArguments(update) };
    }
    if (state.workbench) return;
    const steps = state.stepsBefore !== undefined ? updateStepsInput(update.rawInput) : null;
    if (steps?.length) state.arguments = await this.advanceSteps(scope, state.reference, state.stepsBefore ?? null, steps);
    const done = update.status === "completed" || update.status === "failed";
    const text = toolOutput(update.content);
    const unclaimed = this.unclaimed.get(scope.turnId)?.has(update.toolCallId) ?? false;
    const metadata = done ? await fileChangeMetadata(state.tool, state.arguments, update.status === "completed", text, unclaimed) : null;
    await this.recordItem(scope.threadId, scope.turnId, state.reference, {
      type: "dynamicToolCall", id: "pending", namespace: "antigravity", tool: state.tool, arguments: state.arguments,
      status: update.status === "failed" ? "failed" : done ? "completed" : "inProgress",
      contentItems: text ? [{ type: "inputText", text }] : null,
      success: done ? update.status === "completed" : null,
      durationMs: done ? Math.max(0, Date.now() - state.startedAt) : null,
      ...(metadata ? { metadata: { ...metadata } } : {}),
    });
    if (done) tools.delete(update.toolCallId);
  }

  recordNativeDenial(turnId: WorkbenchTurnId, toolCallId: string) {
    const calls = this.unclaimed.get(turnId) ?? new Set<string>();
    calls.add(toolCallId);
    this.unclaimed.set(turnId, calls);
  }

  readContextUsage(threadId: WorkbenchThreadId) {
    return this.owners.transcript.readContextUsage(threadId);
  }

  async recordContextUsage(threadId: WorkbenchThreadId, tokenUsage: ThreadTokenUsage | null) {
    await this.owners.transcript.record([{
      kind: "threadContextUsage", threadId, snapshot: { tokenUsage }, initialise: false,
    }], { source: "provider" });
  }

  ownsTurn(turnId: WorkbenchTurnId) {
    return this.turns.has(turnId);
  }

  async settleTurn(turnId: WorkbenchTurnId, state: "completed" | "failed" | "interrupted") {
    const scope = this.turns.get(turnId);
    if (!scope) throw new Error("Antigravity turn has no admitted transcript scope.");
    await this.closeBlock(turnId);
    // A native call agy never finished ended with the turn.
    for (const [, tool] of this.tools.get(turnId) ?? []) {
      if (tool.workbench) continue;
      await this.recordItem(scope.threadId, turnId, tool.reference, {
        type: "dynamicToolCall", id: "pending", namespace: "antigravity", tool: tool.tool, arguments: tool.arguments,
        status: "failed", contentItems: null, success: false, durationMs: Math.max(0, Date.now() - tool.startedAt),
      });
    }
    const endedAt = Date.now();
    await this.owners.transcript.record([{
      kind: "turn", ...scope, harnessId: "antigravity", state, endedAt, durationMs: Math.max(0, endedAt - scope.startedAt),
    }], { source: "provider" });
    this.turns.delete(turnId);
    this.tools.delete(turnId);
    this.unclaimed.delete(turnId);
    this.compactions.delete(turnId);
    this.steps.delete(turnId);
  }

  async recordSteer(entry: WorkbenchSteerHistoryEntry) {
    const threadId = WorkbenchThreadIdSchema.parse(entry.threadId);
    const turnId = WorkbenchTurnIdSchema.parse(entry.turnId);
    const itemId = WorkbenchItemIdSchema.parse(entry.itemId);
    await this.owners.items.admit([{ threadId, itemId, sources: [{ turnId, kind: "stable", reference: itemId }] }]);
    await this.owners.transcript.record([{
      kind: "steer", entry: { ...entry, threadId, turnId }, publicItemId: itemId, observedAt: entry.resolvedAt ?? entry.attemptedAt,
    }], { source: "workbench" });
  }

  async recordQuestionnaire(entry: WorkbenchQuestionnaireHistoryEntryState) {
    await this.owners.transcript.record([{
      kind: "questionnaire",
      entry: {
        ...entry, itemId: entry.itemId ?? null, insertAfterItemId: entry.insertAfterItemId ?? null,
        insertAfterItemIndex: entry.insertAfterItemIndex ?? null,
        threadId: WorkbenchThreadIdSchema.parse(entry.threadId), turnId: WorkbenchTurnIdSchema.parse(entry.turnId),
      },
      observedAt: entry.resolvedAt,
    }], { source: "workbench" });
  }

  /** A wb call lands where its request arrives; agy's own record of it is skipped. */
  async startToolTranscript(input: {
    threadId: WorkbenchThreadId; turnId: WorkbenchTurnId; tool: string; arguments: WorkbenchToolTranscriptReference["arguments"];
  }): Promise<WorkbenchToolTranscriptReference> {
    await this.closeBlock(input.turnId);
    const startedAt = Date.now();
    const sourceId = `mcp:${randomUUID()}`;
    const itemId = await this.recordItem(input.threadId, input.turnId, sourceId, {
      type: "mcpToolCall", id: sourceId, server: "wb", tool: input.tool, arguments: input.arguments, status: "inProgress",
      toolCallGroupId: sourceId, appContext: null, pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: null,
    }, startedAt, "workbench");
    return { ...input, itemId, sourceId, parentId: sourceId, startedAt };
  }

  async finishToolTranscript(reference: WorkbenchToolTranscriptReference, result: ProviderToolResult) {
    await this.recordItem(reference.threadId, reference.turnId, reference.sourceId, {
      type: "mcpToolCall", id: reference.itemId, server: "wb", tool: reference.tool, arguments: reference.arguments,
      status: result.isError ? "failed" : "completed", toolCallGroupId: reference.parentId, appContext: null, pluginId: null,
      readOnlyHint: null, result: { content: result.content, structuredContent: result.structuredContent ?? null, _meta: result._meta ?? null },
      error: null, durationMs: Math.max(0, Date.now() - reference.startedAt),
    }, Date.now(), "workbench");
  }

  async spilledToolTranscript(reference: WorkbenchToolTranscriptReference, spill: ToolResultSpill) {
    await this.owners.transcript.record([{
      kind: "toolResultSpill", threadId: reference.threadId, turnId: reference.turnId, itemId: reference.itemId, spill,
    }], { source: "workbench" });
  }
}
