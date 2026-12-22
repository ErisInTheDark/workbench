/*
 * Exports:
 * - OpenCodeTranscriptOwners: shared identity and recorder ports used by the provider edge.
 * - openCodeTokenBreakdown: translate native usage into Workbench's shape (cache inside input, reasoning inside output).
 * - subtractOpenCodeTokenBreakdowns: derive one turn or baseline from cumulative usage.
 * - openCodeToolContentItems: preserve provider tool content or its bounded structured failure.
 * - isOpenCodeTurnRoot: distinguish a new user turn from an in-turn Workbench steer.
 * - default OpenCodeTranscriptAdapter: translate canonical OpenCode sessions/messages (commentary-tool input as exact commentary) into ordered WB transcript facts, report compaction lifecycle, and record hydrated turn usage and per-step response timing, live or reconciled.
 */
import type {
  SessionInfo, SessionMessageAssistant, SessionMessageInfo, SessionMessageUser,
} from "@opencode/client";
import externalizeCodexTranscriptInlineImages from "../../transcript/codex-transcript-image-assets";
import type WorkbenchDatabaseController from "../../database/WorkbenchDatabaseController";
import { z } from "workbench-shared/schema";
import {
  NativeThreadIdSchema, NativeTurnIdSchema, ProjectIdSchema,
  type WorkbenchItemId, WorkbenchItemIdSchema, type WorkbenchThreadId, WorkbenchThreadIdSchema,
  type WorkbenchTurnId, WorkbenchTurnIdSchema,
} from "workbench-shared/workbench/identity";
import {
  WorkbenchUserInputSchema, type WorkbenchUserInput,
} from "workbench-shared/workbench/provider/provider-input";
import type { TranscriptTextField, TranscriptToolPatchUpdate } from "workbench-shared/workbench/transcript/thread-transcript-stream";
import type {
  DynamicToolCallOutputContentItem, ThreadItem, UserInput,
} from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchSteerHistoryEntry } from "workbench-shared/types";
import type { WorkbenchQuestionnaireHistoryEntryState } from "workbench-shared/workbench/thread/thread-state";
import type WorkbenchThreadIdentityController from "../../thread/WorkbenchThreadIdentityController";
import type { WorkbenchTurnIdentityMetadata } from "../../database/thread-identity/workbench-thread-identity-types";
import type WorkbenchTranscriptIdentityController from "../../transcript/WorkbenchTranscriptIdentityController";
import type { ToolResultSpill, WorkbenchTranscriptItemLifecycle } from "../../database/transcript/workbench-transcript-types";
import type {
  WorkbenchTranscriptAtomicObservation, WorkbenchTranscriptContextCompactionObservation,
} from "../../database/transcript/workbench-transcript-types";
import type { DaemonTranscriptRegistration } from "../../daemon-runtime-objects";
import { WORKBENCH_STATS_USAGE_DATA_VERSION } from "workbench-shared/workbench/stats/workbench-stats-usage";
import {
  openCodeContentSource, openCodeItemSource, type OpenCodeTranscriptSource,
} from "./open-code-source-id";
import type { WorkbenchToolTranscriptReference, ProviderToolResult } from "../provider-execution";
import { recordedOpenCodeToolKind } from "./open-code-tool-kind";
import { modelResponseUsage, type ThreadTokenUsage } from "workbench-shared/workbench/thread/thread-context-usage";
import type { TurnUsage } from "../../transcript/TurnUsageHydrator";

export interface OpenCodeTranscriptOwners {
  threads: Pick<WorkbenchThreadIdentityController, "observe" | "observeTurns">;
  items: Pick<WorkbenchTranscriptIdentityController, "admit" | "itemIdForSource">;
  transcript: Pick<DaemonTranscriptRegistration, "acceptLiveUpdate" | "record">;
  assets?: Pick<WorkbenchDatabaseController, "writeTranscriptAsset">;
  /** The model's native window, which its provider reports; Workbench compacts below it at the thread's selection. */
  modelContext?(model: { id: string; providerID: string }, directory: string): Promise<number | null>;
}

interface MessageTurn {
  nativeTurnId: string;
  messages: SessionMessageInfo[];
}

interface OpenCodeTurnScope {
  harnessId: "opencode";
  threadId: WorkbenchThreadId;
  turnId: WorkbenchTurnId;
  turnIndex: number;
  nativeThreadId: ReturnType<typeof NativeThreadIdSchema.parse>;
  nativeTurnId: ReturnType<typeof NativeTurnIdSchema.parse>;
  nativeLocation: string;
  createdAt: number;
  startedAt: number;
}

const workbenchMessageMetadataSchema = z.object({
  version: z.literal(1),
  delivery: z.enum(["queue", "steer"]),
  itemId: WorkbenchItemIdSchema,
  clientMessageId: z.string().min(1),
  input: z.array(WorkbenchUserInputSchema),
});
type WorkbenchMessageMetadata = z.infer<typeof workbenchMessageMetadataSchema>;
type OpenCodeSteerEntry = Omit<WorkbenchSteerHistoryEntry, "threadId" | "turnId"> & {
  threadId: WorkbenchThreadId;
  turnId: WorkbenchTurnId;
};

function workbenchMetadata(message: SessionMessageInfo): WorkbenchMessageMetadata | null {
  if (message.type !== "user") return null;
  const metadata = message.metadata?.workbench;
  const parsed = workbenchMessageMetadataSchema.safeParse(metadata);
  return parsed.success ? parsed.data : null;
}

export function isOpenCodeTurnRoot(message: SessionMessageInfo) {
  return message.type === "user" && workbenchMetadata(message)?.delivery !== "steer";
}

function steerInput(inputs: readonly WorkbenchUserInput[]): UserInput[] {
  return inputs.map((input) => {
    if (input.type !== "text") return { ...input };
    return {
      ...input,
      text_elements: input.text_elements.map(element => ({
        ...element,
        placeholder: element.placeholder ?? "",
      })),
    };
  });
}

type OpenCodeTokenUsage = NonNullable<SessionMessageAssistant["tokens"]>;
type TokenBreakdown = ThreadTokenUsage["total"];

export function openCodeTokenBreakdown(tokens: OpenCodeTokenUsage): TokenBreakdown {
  const inputTokens = tokens.input + tokens.cache.read + tokens.cache.write;
  const outputTokens = tokens.output + tokens.reasoning;
  return {
    cacheWriteInputTokens: tokens.cache.write,
    cachedInputTokens: tokens.cache.read,
    inputTokens,
    outputTokens,
    reasoningOutputTokens: tokens.reasoning,
    totalTokens: inputTokens + outputTokens,
  };
}

/** Messages that advance a turn's execution; model, agent and location selections do not. */
const EXECUTION_MESSAGE_TYPES: ReadonlySet<SessionMessageInfo["type"]> = new Set([
  "idle", "user", "assistant", "synthetic", "shell", "compaction",
]);

export function subtractOpenCodeTokenBreakdowns(total: TokenBreakdown, baseline: TokenBreakdown): TokenBreakdown {
  const difference = (field: keyof TokenBreakdown) => Math.max(0, total[field] - baseline[field]);
  return {
    cacheWriteInputTokens: difference("cacheWriteInputTokens"),
    cachedInputTokens: difference("cachedInputTokens"),
    inputTokens: difference("inputTokens"),
    outputTokens: difference("outputTokens"),
    reasoningOutputTokens: difference("reasoningOutputTokens"),
    totalTokens: difference("totalTokens"),
  };
}

function groupTurns(messages: readonly SessionMessageInfo[]) {
  const turns: MessageTurn[] = [];
  for (const message of messages) {
    if (isOpenCodeTurnRoot(message) || !turns.length) {
      turns.push({ nativeTurnId: message.id, messages: [message] });
    } else {
      turns.at(-1)!.messages.push(message);
    }
  }
  return turns;
}

interface OpenCodeMessageItem {
  kind: "item";
  item: ThreadItem;
  preferredItemId: string | null;
  /** The assistant message that issued a tool call; one message is one model response. */
  modelResponse?: string;
  source: OpenCodeTranscriptSource;
}

interface OpenCodeSteerItem {
  kind: "steer";
  metadata: WorkbenchMessageMetadata;
  observedAt: number;
  source: OpenCodeTranscriptSource;
}

type OpenCodeTranslatedItem = OpenCodeMessageItem | OpenCodeSteerItem;

export function openCodeToolContentItems(content: readonly {
  type: string;
  text?: string;
  uri?: string;
}[] | undefined, error?: { message: string }): DynamicToolCallOutputContentItem[] | null {
  const items: DynamicToolCallOutputContentItem[] = [];
  for (const part of content ?? []) {
    if (part.type === "text" && part.text !== undefined) {
      items.push({ type: "inputText", text: part.text });
    }
    if (part.type === "image" && part.uri !== undefined) {
      items.push({ type: "inputImage", imageUrl: part.uri });
    }
  }
  if (items.length) return items;
  return error ? [{ type: "inputText", text: error.message.slice(0, 1000) }] : null;
}

function userContent(user: SessionMessageUser, metadata: WorkbenchMessageMetadata | null): UserInput[] {
  const files = (user.files ?? []).flatMap((file): Extract<UserInput, { type: "image" }>[] => {
    const mime = file.mime.toLowerCase() === "image/jpg" ? "image/jpeg" : file.mime.toLowerCase();
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime)) return [];
    const url = file.data.startsWith("data:") ? file.data : `data:${mime};base64,${file.data}`;
    const image = /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-z0-9+/=\s]+)$/iu.exec(url);
    if (!image || image[1]?.toLowerCase() !== mime) {
      throw new Error("OpenCode returned an invalid user image.");
    }
    return [{ type: "image", url }];
  });
  if (!metadata) return [
    ...(user.text || !files.length ? [{ type: "text" as const, text: user.text, text_elements: [] }] : []),
    ...files,
  ];
  let fileIndex = 0;
  const content = steerInput(metadata.input).map((part): UserInput => {
    if (part.type !== "image" && part.type !== "localImage") return part;
    const file = files[fileIndex++];
    return file ?? part;
  });
  return [...content, ...files.slice(fileIndex)];
}

function messageItems(message: SessionMessageInfo): OpenCodeTranslatedItem[] {
  if (message.type === "user") {
    const user = message as SessionMessageUser;
    const metadata = workbenchMetadata(user);
    if (metadata?.delivery === "steer") {
      return [{
        kind: "steer",
        metadata,
        observedAt: user.time.created,
        source: openCodeItemSource(user.id),
      }];
    }
    return [{
      kind: "item",
      source: openCodeItemSource(user.id),
      preferredItemId: metadata?.itemId ?? null,
      item: {
        type: "userMessage", id: user.id, clientId: metadata?.clientMessageId ?? user.id,
        content: userContent(user, metadata),
      },
    }];
  }
  if (message.type === "compaction") {
    return [{
      kind: "item",
      source: openCodeItemSource(message.id),
      preferredItemId: null,
      item: { type: "contextCompaction", id: message.id },
    }];
  }
  if (message.type !== "assistant") return [];
  const assistant = message as SessionMessageAssistant;
  let reasoningOrdinal = 0;
  let textOrdinal = 0;
  return assistant.content.flatMap((part): OpenCodeMessageItem[] => {
    if (part.type === "text") {
      return [{
        kind: "item",
        source: openCodeContentSource(assistant.id, "text", textOrdinal++),
        preferredItemId: null,
        item: {
          type: "agentMessage", id: assistant.id, text: part.text, phase: null,
          memoryCitation: null, delivery: null, questions: null,
        },
      }];
    }
    if (part.type === "reasoning") {
      return [{
        kind: "item",
        source: openCodeContentSource(assistant.id, "reasoning", reasoningOrdinal++),
        preferredItemId: null,
        item: { type: "reasoning", id: assistant.id, summary: [part.text], content: [] },
      }];
    }
    const state = part.state;
    const kind = recordedOpenCodeToolKind(part.name, state.status);
    if (kind === "workbench") return [];
    if (kind === "commentary") {
      const text = typeof state.input === "object" ? state.input.text : undefined;
      return [{
        kind: "item",
        source: openCodeItemSource(part.id),
        preferredItemId: null,
        item: {
          type: "agentMessage", id: part.id, text: typeof text === "string" ? text : "", phase: "commentary",
          memoryCitation: null, delivery: null, questions: null,
        },
      }];
    }
    const failed = state.status === "error"
      || state.status === "completed" && state.metadata?.error === true;
    return [{
      kind: "item",
      source: openCodeItemSource(part.id),
      preferredItemId: null,
      modelResponse: assistant.id,
      item: {
        type: "dynamicToolCall", id: part.id, namespace: "opencode", tool: part.name,
        arguments: state.input, status: failed ? "failed"
          : state.status === "completed" ? "completed" : "inProgress",
        contentItems: state.status === "completed" || state.status === "error"
          ? openCodeToolContentItems(state.content, state.status === "error" ? state.error : undefined)
          : null,
        success: failed ? false : state.status === "completed" ? true : null,
        durationMs: part.time.completed && part.time.ran ? part.time.completed - part.time.ran : null,
        ...("metadata" in state && state.metadata !== undefined ? { metadata: state.metadata } : {}),
        ...(part.name === "execute" ? { toolCallGroupId: part.id } : {}),
      },
    }];
  });
}

export default class OpenCodeTranscriptAdapter {
  private readonly turnScopes = new Map<string, OpenCodeTurnScope>();

  constructor(private readonly owners: OpenCodeTranscriptOwners) {}

  previewToolPatch(input: Omit<TranscriptToolPatchUpdate, "kind">) {
    this.owners.transcript.acceptLiveUpdate?.({ ...input, kind: "toolPatch" });
  }

  async recordItem(input: {
    threadId: WorkbenchThreadId;
    turnId: WorkbenchTurnId;
    source: OpenCodeTranscriptSource;
    item: ThreadItem;
    lifecycle: WorkbenchTranscriptItemLifecycle;
    observedAt: number;
    provenance?: "provider" | "workbench";
    modelResponse?: string;
  }) {
    const [identity] = await this.owners.items.admit([{
      threadId: input.threadId,
      sources: [{ turnId: input.turnId, kind: "stable", ...input.source }],
    }]);
    const itemId = identity!.itemId;
    await this.owners.transcript.record([{
      kind: "item",
      threadId: input.threadId,
      turnId: input.turnId,
      publicItemId: itemId,
      ...(input.modelResponse ? { modelResponse: input.modelResponse } : {}),
      item: { ...input.item, id: itemId },
      lifecycle: input.lifecycle,
      observedAt: input.observedAt,
    }], { source: input.provenance ?? "provider" });
    return itemId;
  }

  /** Record the turn's billing model and the thread's cumulative usage for statistics. */
  async recordTurnUsage(threadId: WorkbenchThreadId, usage: TurnUsage, observedAt: number) {
    await this.owners.transcript.record([{
      kind: "turnUsageContext", threadId, turnId: usage.turnId, model: usage.model, modelChanged: usage.mixedModels,
      observedAt, serviceTier: null,
    }, {
      kind: "turnTokenUsage", threadId, turnId: usage.turnId, cumulative: usage.cumulative,
      observedAt, usageDataVersion: WORKBENCH_STATS_USAGE_DATA_VERSION,
    }], { source: "provider" });
  }

  /**
   * Record one live step boundary as it happens, so a request still waiting for output is visible before the step ends;
   * unknown times stay null and the repository keeps each time's earliest report.
   */
  async recordModelResponse(input: {
    threadId: WorkbenchThreadId; turnId: WorkbenchTurnId; modelResponse: string;
    requestedAt: number | null; firstOutputAt: number | null; completedAt: number | null;
  }) {
    await this.owners.transcript.record([{ kind: "modelResponse", ...input, usage: null }], { source: "provider" });
  }

  /** Report a compaction start or end; Workbench folds OpenCode's compaction message echo into the same item. */
  async recordCompaction(report: Omit<WorkbenchTranscriptContextCompactionObservation, "kind">) {
    await this.owners.transcript.record([{ kind: "contextCompaction", ...report }], { source: "provider" });
  }

  async recordContextUsage(input: {
    threadId: WorkbenchThreadId;
    current: OpenCodeTokenUsage;
    last: TokenBreakdown;
    model: SessionInfo["model"] | null;
    nativeLocation: string;
    modelContextWindow: number | null;
    canCommit(): boolean;
  }): Promise<ThreadTokenUsage | null> {
    const resolvedContextWindow = input.model && this.owners.modelContext
      ? await this.owners.modelContext(input.model, input.nativeLocation) ?? input.modelContextWindow
      : input.modelContextWindow;
    if (!input.canCommit()) return null;
    const total = openCodeTokenBreakdown(input.current);
    const tokenUsage = {
      last: input.last,
      total,
      modelContextWindow: resolvedContextWindow,
    };
    await this.owners.transcript.record([{
      kind: "threadContextUsage",
      threadId: input.threadId,
      snapshot: { tokenUsage },
      initialise: false,
    }], { source: "provider" });
    return tokenUsage;
  }

  async startToolTranscript(input: Omit<WorkbenchToolTranscriptReference, "itemId">): Promise<WorkbenchToolTranscriptReference> {
    const itemId = await this.recordItem({
      ...input, source: openCodeItemSource(input.sourceId), provenance: "workbench",
      lifecycle: "streaming", observedAt: input.startedAt,
      item: {
        type: "mcpToolCall", id: input.sourceId, server: "wb", tool: input.tool,
        arguments: input.arguments, status: "inProgress", toolCallGroupId: input.parentId,
        appContext: null, pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: null,
      },
    });
    return { ...input, itemId };
  }

  async spilledToolTranscript(reference: WorkbenchToolTranscriptReference, spill: ToolResultSpill) {
    await this.owners.transcript.record([{
      kind: "toolResultSpill", threadId: reference.threadId, turnId: reference.turnId, itemId: reference.itemId, spill,
    }], { source: "workbench" });
  }

  async finishToolTranscript(reference: WorkbenchToolTranscriptReference, result: ProviderToolResult) {
    const observedAt = Date.now();
    await this.recordItem({
      threadId: reference.threadId, turnId: reference.turnId, source: openCodeItemSource(reference.sourceId),
      provenance: "workbench", lifecycle: "completed", observedAt,
      ...(reference.modelResponse ? { modelResponse: reference.modelResponse } : {}),
      item: {
        type: "mcpToolCall", id: reference.itemId, server: "wb", tool: reference.tool,
        arguments: reference.arguments, status: result.isError ? "failed" : "completed", toolCallGroupId: reference.parentId,
        appContext: null, pluginId: null, readOnlyHint: null,
        result: { content: result.content, structuredContent: result.structuredContent ?? null, _meta: result._meta ?? null },
        // MCP isError is a returned result, not a transport error that replaces its content.
        error: null,
        durationMs: Math.max(0, observedAt - reference.startedAt),
      },
    });
  }

  async recordSteer(entry: OpenCodeSteerEntry) {
    const itemId = WorkbenchItemIdSchema.parse(entry.itemId);
    // A Workbench-minted steer id has no provider source yet; it must own its identity before its body.
    await this.owners.items.admit([{
      threadId: entry.threadId, itemId, sources: [{ turnId: entry.turnId, kind: "stable", reference: itemId }],
    }]);
    await this.owners.transcript.record([{
      kind: "steer",
      entry,
      publicItemId: itemId,
      observedAt: entry.resolvedAt ?? entry.attemptedAt,
    }], { source: "workbench" });
  }

  async recordQuestionnaire(entry: WorkbenchQuestionnaireHistoryEntryState) {
    await this.owners.transcript.record([{
      kind: "questionnaire",
      entry: {
        ...entry,
        itemId: entry.itemId ?? null,
        insertAfterItemId: entry.insertAfterItemId ?? null,
        insertAfterItemIndex: entry.insertAfterItemIndex ?? null,
        threadId: WorkbenchThreadIdSchema.parse(entry.threadId),
        turnId: WorkbenchTurnIdSchema.parse(entry.turnId),
      },
      observedAt: entry.resolvedAt,
    }], { source: "workbench" });
  }

  async recordTurnState(input: {
    threadId: WorkbenchThreadId;
    turnId: WorkbenchTurnId;
    state: "inProgress" | "completed" | "interrupted" | "failed";
    observedAt: number;
  }) {
    const scope = this.turnScopes.get(`${input.threadId}:${input.turnId}`);
    if (!scope) throw new Error("OpenCode turn state has no admitted transcript scope.");
    const terminal = input.state !== "inProgress";
    await this.owners.transcript.record([{
      kind: "turn",
      ...scope,
      state: input.state,
      endedAt: terminal ? input.observedAt : null,
      durationMs: terminal ? Math.max(0, input.observedAt - scope.startedAt) : null,
    }], { source: "provider" });
  }

  appendText(input: {
    threadId: WorkbenchThreadId;
    turnId: WorkbenchTurnId;
    source: OpenCodeTranscriptSource;
    field: TranscriptTextField;
    index: number | null;
    text: string;
  }) {
    const itemId = this.owners.items.itemIdForSource(input.threadId, {
      turnId: input.turnId,
      kind: "stable",
      ...input.source,
    });
    this.owners.transcript.acceptLiveUpdate?.({
      kind: "text",
      threadId: input.threadId,
      turnId: input.turnId,
      itemId,
      field: input.field,
      index: input.index,
      text: input.text,
      append: true,
    });
  }

  async record(
    session: SessionInfo,
    messages: readonly SessionMessageInfo[],
    project: { id: string; rootPath: string; launchId?: string },
    options: {
      activeCompactionItemId?: WorkbenchItemId;
      canCommit?: (latestTurnId: WorkbenchTurnId | null) => boolean;
      keepLatestTurnOpen?: boolean;
      settleContextUsage?: boolean;
      window?: {
        previousCursor: string | null; gapIds: readonly string[]; latest: boolean;
        successor?: WorkbenchTurnIdentityMetadata; explicit?: true;
      };
    } = {},
  ) {
    const nativeThreadId = NativeThreadIdSchema.parse(session.id);
    const nativeLocation = session.location.directory;
    const identity = await this.owners.threads.observe({
      native: { harness: "opencode", nativeLocation, nativeThreadId },
      ...(project.launchId ? { launchId: project.launchId } : {}),
      projectId: ProjectIdSchema.parse(project.id),
      projectRoot: project.rootPath,
      title: session.title ?? "New thread",
      createdAt: session.time.created,
      updatedAt: session.time.updated,
      activityAt: session.time.updated,
    });
    const groups = groupTurns(messages);
    const turnObservations = groups.map((group, index) => {
      const first = group.messages[0]!;
      const last = group.messages.at(-1)!;
      const assistant = [...group.messages].reverse().find(message => message.type === "assistant") as SessionMessageAssistant | undefined;
      const latestSteerIndex = group.messages.findLastIndex(message => workbenchMetadata(message)?.delivery === "steer");
      const latestAssistantIndex = group.messages.findLastIndex(message => message.type === "assistant");
      const latestExecutionMessage = group.messages.findLast(message => EXECUTION_MESSAGE_TYPES.has(message.type));
      const idle = latestExecutionMessage?.type === "idle" ? latestExecutionMessage : null;
      const keepOpen = index === groups.length - 1 && !idle
        && (options.keepLatestTurnOpen || latestSteerIndex > latestAssistantIndex);
      const completedAt = keepOpen
        ? null
        : idle?.time.created ?? assistant?.time.completed
          ?? (index < groups.length - 1 || options.window?.latest === false ? last.time.created : null);
      return {
        kind: "turn" as const,
        threadId: identity.threadId,
        turnId: NativeTurnIdSchema.parse(group.nativeTurnId),
        nativeTurnId: NativeTurnIdSchema.parse(group.nativeTurnId),
        nativeThreadId,
        nativeLocation,
        harnessId: "opencode",
        state: completedAt === null ? "inProgress" as const
          : idle?.outcome === "interrupted" ? "interrupted" as const
          : idle?.outcome === "failed" || assistant?.error ? "failed" as const : "completed" as const,
        createdAt: first.time.created,
        startedAt: first.time.created,
        endedAt: completedAt,
        durationMs: completedAt === null ? null : Math.max(0, completedAt - first.time.created),
      };
    });
    const turns = (await this.owners.threads.observeTurns([
      ...turnObservations, ...(options.window?.successor ? [options.window.successor] : []),
    ])).slice(0, groups.length);
    for (const [index, turn] of turns.entries()) {
      const first = groups[index]!.messages[0]!;
      this.turnScopes.set(`${turn.threadId}:${turn.turnId}`, {
        harnessId: "opencode",
        threadId: turn.threadId,
        turnId: turn.turnId,
        turnIndex: turn.turnIndex,
        nativeThreadId,
        nativeTurnId: NativeTurnIdSchema.parse(groups[index]!.nativeTurnId),
        nativeLocation,
        createdAt: first.time.created,
        startedAt: first.time.created,
      });
    }
    const translated: Array<Array<OpenCodeTranslatedItem & { message: SessionMessageInfo; turnId: WorkbenchTurnId }>> = [];
    for (const [groupIndex, group] of groups.entries()) {
      const entries: typeof translated[number] = [];
      for (const message of group.messages) {
        for (const entry of messageItems(message)) {
          const item = entry.kind === "item" && entry.item.type === "userMessage"
            ? (await externalizeCodexTranscriptInlineImages(entry.item, {
              assets: this.owners.assets, threadId: identity.threadId,
            })).value
            : null;
          entries.push({
            ...entry, ...(item ? { item } : {}), message, turnId: turns[groupIndex]!.turnId,
          });
        }
      }
      translated.push(entries);
    }
    const flatTranslated = translated.flat();
    const activeCompactionMessage = options.activeCompactionItemId
      ? messages.findLast(message => message.type === "compaction") ?? null
      : null;
    const itemIdentities = await this.owners.items.admit(flatTranslated.map((entry) => ({
      threadId: identity.threadId,
      ...(entry.kind === "steer"
        ? { itemId: entry.metadata.itemId }
        : entry.message === activeCompactionMessage ? { itemId: options.activeCompactionItemId! }
        : entry.preferredItemId ? { itemId: WorkbenchItemIdSchema.parse(entry.preferredItemId) } : {}),
      sources: [{ turnId: entry.turnId, kind: "stable" as const, ...entry.source }],
    })));
    let itemIndex = 0;
    const publicTranslated = translated.map(entries => entries.map(entry => ({
      ...entry,
      publicItemId: itemIdentities[itemIndex++]!.itemId,
    })));
    const deliveredSteerClientMessageIds: string[] = [];
    const usageObservations: WorkbenchTranscriptAtomicObservation[] = [];
    if (options.settleContextUsage && turns.length) {
      // Settled turns end with an idle marker; usage belongs to the step before it.
      const latestMessage = groups[turns.length - 1]!.messages.findLast(message =>
        message.type !== "idle" && EXECUTION_MESSAGE_TYPES.has(message.type));
      const latestAssistant = latestMessage?.type === "assistant" && latestMessage.tokens
        ? latestMessage as SessionMessageAssistant : null;
      if (latestAssistant?.tokens) {
        const modelContextWindow = await this.owners.modelContext?.(latestAssistant.model, nativeLocation) ?? null;
        usageObservations.push({
          kind: "threadContextUsage",
          threadId: identity.threadId,
          snapshot: {
            tokenUsage: {
              last: openCodeTokenBreakdown(latestAssistant.tokens),
              total: openCodeTokenBreakdown(session.tokens),
              modelContextWindow,
            },
          },
          initialise: false,
        });
      } else if (latestMessage?.type === "compaction" && !options.activeCompactionItemId) {
        usageObservations.push({
          kind: "threadContextUsage",
          threadId: identity.threadId,
          snapshot: { tokenUsage: null },
          initialise: false,
        });
      }
    }
    const observations = [{
      kind: "thread" as const,
      threadId: WorkbenchThreadIdSchema.parse(identity.threadId),
      projectId: ProjectIdSchema.parse(project.id),
      projectRoot: project.rootPath,
      title: session.title ?? "New thread",
      createdAt: session.time.created,
      updatedAt: session.time.updated,
      activityAt: session.time.updated,
    }, ...groups.flatMap((group, index) => {
      const turn = turns[index]!;
      return [{
        ...turnObservations[index]!,
        turnId: turn.turnId,
      }, ...publicTranslated[index]!.map((entry) => {
        if (entry.kind === "steer") {
          deliveredSteerClientMessageIds.push(entry.metadata.clientMessageId);
          const steer: OpenCodeSteerEntry = {
            threadId: identity.threadId,
            turnId: turn.turnId,
            itemId: entry.metadata.itemId,
            entryKey: entry.metadata.itemId,
            input: steerInput(entry.metadata.input),
            status: "sent",
            attemptedAt: entry.observedAt,
            resolvedAt: entry.observedAt,
            requestId: null,
            canonicalItemId: entry.metadata.itemId,
            clientUserMessageId: entry.metadata.clientMessageId,
            dispatchSequence: null,
            error: null,
          };
          return {
            kind: "steer" as const,
            entry: steer,
            publicItemId: entry.publicItemId,
            observedAt: entry.observedAt,
          };
        }
        const { item, message, publicItemId } = entry;
        const completedAt = message.type === "assistant" ? message.time.completed : undefined;
        const lifecycle: WorkbenchTranscriptItemLifecycle = message.type === "assistant" && !completedAt
          || message.type === "compaction" && message.status === "running"
          ? "streaming"
          : "completed";
        return {
          kind: "item" as const,
          threadId: identity.threadId,
          turnId: turn.turnId,
          publicItemId,
          ...(entry.modelResponse ? { modelResponse: entry.modelResponse } : {}),
          item: { ...item, id: publicItemId },
          lifecycle,
          observedAt: completedAt ?? message.time.created,
        };
      }), ...group.messages.flatMap(message => message.type === "assistant" ? [{
        // OpenCode creates the step before its own pre-request work, so this measures harness ready to first token.
        kind: "modelResponse" as const,
        threadId: identity.threadId,
        turnId: turn.turnId,
        modelResponse: message.id,
        requestedAt: message.time.created,
        firstOutputAt: message.time.streamed ?? null,
        completedAt: message.time.completed ?? null,
        usage: message.tokens ? modelResponseUsage(openCodeTokenBreakdown(message.tokens)) : null,
      }] : [])];
    }), ...usageObservations];
    const window = options.window;
    // Admit chronological interaction slots before reconciling the provider-only body scope.
    // Both passes settle atomically, preserving steers between their surrounding native items.
    if (options.canCommit?.(turns.at(-1)?.turnId ?? null) !== false) await this.owners.transcript.record(window ? [
      ...observations as WorkbenchTranscriptAtomicObservation[],
      {
        kind: "providerTurnScope",
        threadId: identity.threadId,
        completeTurnIds: turns.map(turn => turn.turnId),
        observations: observations.filter(observation =>
          observation.kind === "thread" || observation.kind === "turn" || observation.kind === "item"),
      },
      ...(turns[0] ? [{
        kind: "providerCursor" as const, threadId: identity.threadId, turnId: turns[0].turnId,
        previousCursor: window.previousCursor,
      }] : []),
    ] : observations as WorkbenchTranscriptAtomicObservation[], {
      source: "provider",
      ...(window ? { recovery: { gapIds: window.gapIds, ...(window.explicit ? { explicit: true as const } : {}) } } : {}),
    });
    return {
      ...identity,
      latestTurnId: turns.at(-1)?.turnId ?? null,
      latestTurnState: turnObservations.at(-1)?.state ?? null,
      latestOperation: [...messages].reverse().find(message =>
        ["user", "synthetic", "shell", "compaction"].includes(message.type))?.type === "compaction"
        ? "compaction" as const : "prompt" as const,
      deliveredSteerClientMessageIds,
    };
  }

  recordCursor(threadId: WorkbenchThreadId, turnId: WorkbenchTurnId, previousCursor: string | null) {
    return this.owners.transcript.record([{ kind: "providerCursor", threadId, turnId, previousCursor }], { source: "provider" });
  }
}
