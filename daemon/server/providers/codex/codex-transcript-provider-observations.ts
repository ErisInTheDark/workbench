/*
 * Exports:
 * - CodexTranscriptProviderContext: Workbench identity and timestamps attached to provider transcript facts.
 * - createCodexTranscriptProviderThreadObservation: project one provider thread into its atomic Workbench metadata fact.
 * - createCodexTranscriptProviderTurnObservation: project one provider turn into its atomic Workbench lifecycle fact.
 * - createCodexTranscriptProviderItemObservation: project one provider item lifecycle without reading storage.
 * - createCodexTranscriptProviderItemLifecycleObservation: project one live item start/end, reporting compaction to Workbench.
 * - createCodexTranscriptProviderDynamicToolObservation: project one provider dynamic-tool request without reading storage.
 * - createCodexTranscriptProviderTurnScopeObservation: project one complete provider turn into a replacement boundary.
 * - createCodexTranscriptProviderThreadObservations: project one complete provider thread response into ordered atomic facts.
 * - createCodexTranscriptProviderThreadScopeObservation: project complete turns from one provider thread response into a replacement boundary.
 * - createCodexTurnUsageContextObservation: project observed turn pricing context.
 * - createCodexTurnTokenUsageObservation: project cumulative token counts.
 * - createCodexTurnTokenUsageObservationFromNotification: decode native token notifications.
 * - readCodexUsageContext: decode resolved or overridden model settings.
 * - createCodexModelRerouteObservation: retain explicit mixed-model evidence.
 */
import type { JsonValue } from "workbench-shared/codex/generated/app-server/serde_json/JsonValue";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import type { ThreadItem as NativeThreadItem } from "workbench-shared/codex/generated/app-server/v2/ThreadItem";
import { toThreadTurn, toWorkbenchCodexItem, type CodexThreadSource, type CodexTurnSource } from "workbench-shared/codex/thread-adapter";
type Thread = CodexThreadSource;
import type { TokenUsageBreakdown } from "workbench-shared/codex/generated/app-server/v2/TokenUsageBreakdown";
import type {
  NativeTranscriptAtomicObservation,
  NativeTranscriptObservation,
  WorkbenchTranscriptItemLifecycle,
  WorkbenchTranscriptProviderTurnScopeObservation,
} from "../../database/transcript/workbench-transcript-types.ts";
import {
  isSupportedWorkbenchTranscriptItem,
  normalizeThreadItems,
} from "workbench-shared/workbench/thread/thread-item-normalization";
import { getCodexItemIdentityKind } from "workbench-shared/codex/thread-item-source";
import { withWorkbenchThreadItemIdentity } from "workbench-shared/workbench/thread/thread-item-identity";
import type { JsonRpcNotification, JsonRpcRequest } from "../../bridge-types.ts";
import { WORKBENCH_STATS_USAGE_DATA_VERSION } from "workbench-shared/workbench/stats/workbench-stats-usage";
import { createFirstTurnItemOwners } from "./codex-transcript-item-ownership.ts";
import { mergeThreadItem } from "./codex-transcript-item-merge.ts";
import { asRecord, asString } from "./codex-transcript-normalizers.ts";
import { createDynamicToolCallItem } from "./codex-transcript-timeline.ts";
import { NativeThreadIdSchema, NativeTurnIdSchema, type NativeThreadId, type NativeTurnId, type ProjectId } from "workbench-shared/workbench/identity";

export interface CodexTranscriptProviderContext {
  activityAt: number;
  createdAt: number;
  nativeLocation: string;
  projectId: ProjectId;
  projectRoot: string;
  title: string;
  updatedAt: number;
}

export function createCodexTurnUsageContextObservation(input: {
  modelChanged?: boolean;
  model: string | null;
  observedAt: number;
  serviceTier: string | null;
  threadId: string;
  turnId: string;
}): Extract<NativeTranscriptAtomicObservation, { kind: "turnUsageContext" }> {
  return { kind: "turnUsageContext", ...input, threadId: NativeThreadIdSchema.parse(input.threadId), turnId: NativeTurnIdSchema.parse(input.turnId) };
}

export function readCodexUsageContext(value: unknown) {
  const record = asRecord(value);
  const model = asString(asRecord(asRecord(record?.collaborationMode)?.settings)?.model)?.trim()
    || asString(record?.model)?.trim() || null;
  const tier = asString(record?.serviceTier)?.trim();
  return { model, serviceTier: tier && ["fast", "priority", "standard"].includes(tier) ? tier : null };
}

export function createCodexModelRerouteObservation(notification: JsonRpcNotification, observedAt: number) {
  if (notification.method !== "model/rerouted") return null;
  const params = asRecord(notification.params);
  const threadId = asString(params?.threadId);
  const turnId = asString(params?.turnId);
  const fromModel = asString(params?.fromModel)?.trim();
  const model = asString(params?.toModel)?.trim();
  if (!threadId || !turnId || !model || !fromModel) throw new Error("Codex model reroute has incomplete usage ownership");
  return createCodexTurnUsageContextObservation({
    model, modelChanged: model !== fromModel, serviceTier: null, observedAt, threadId, turnId,
  });
}

export function createCodexTurnTokenUsageObservation(input: {
  observedAt: number;
  threadId: string;
  turnId: string;
  usage: TokenUsageBreakdown;
}): Extract<NativeTranscriptAtomicObservation, { kind: "turnTokenUsage" }> {
  return {
    cumulative: {
      cacheWriteInputTokens: input.usage.cacheWriteInputTokens,
      cachedInputTokens: input.usage.cachedInputTokens,
      inputTokens: input.usage.inputTokens,
      outputTokens: input.usage.outputTokens,
      reasoningOutputTokens: input.usage.reasoningOutputTokens,
      totalTokens: input.usage.totalTokens,
    },
    kind: "turnTokenUsage",
    observedAt: input.observedAt,
    threadId: NativeThreadIdSchema.parse(input.threadId),
    turnId: NativeTurnIdSchema.parse(input.turnId),
    usageDataVersion: WORKBENCH_STATS_USAGE_DATA_VERSION,
  };
}

export function createCodexTurnTokenUsageObservationFromNotification(
  notification: JsonRpcNotification,
  observedAt: number,
) {
  if (notification.method !== "thread/tokenUsage/updated") return null;
  const params = asRecord(notification.params);
  const threadId = asString(params?.threadId)?.trim();
  const turnId = asString(params?.turnId)?.trim();
  const total = asRecord(asRecord(params?.tokenUsage)?.total);
  if (!threadId || !turnId || !total) return null;
  const number = (name: string) => typeof total[name] === "number" && Number.isFinite(total[name])
    ? Math.max(0, total[name])
    : 0;
  return createCodexTurnTokenUsageObservation({
    observedAt,
    threadId,
    turnId,
    usage: {
      cacheWriteInputTokens: number("cacheWriteInputTokens"),
      cachedInputTokens: number("cachedInputTokens"),
      inputTokens: number("inputTokens"),
      outputTokens: number("outputTokens"),
      reasoningOutputTokens: number("reasoningOutputTokens"),
      totalTokens: number("totalTokens"),
    },
  });
}

function secondsToMilliseconds(value: number | null) {
  if (value === null) return null;
  if (!Number.isFinite(value) || value < 0 || value > Date.UTC(2100, 0, 1) / 1_000) {
    throw new Error("Invalid provider turn timestamp in seconds.");
  }
  return Math.round(value * 1_000);
}

function normalizeProviderTurn(source: CodexTurnSource): Turn {
  const turn = toThreadTurn(source);
  return {
    ...turn,
    items: normalizeThreadItems(turn.items, { mergeDuplicateItems: mergeThreadItem, classifyItem: getCodexItemIdentityKind }),
  };
}

export function createCodexTranscriptProviderThreadObservation(
  threadId: string,
  context: CodexTranscriptProviderContext,
): Extract<NativeTranscriptAtomicObservation, { kind: "thread" }> {
  return {
    activityAt: context.activityAt,
    createdAt: context.createdAt,
    kind: "thread",
    projectId: context.projectId,
    projectRoot: context.projectRoot,
    threadId: NativeThreadIdSchema.parse(threadId),
    title: context.title,
    updatedAt: context.updatedAt,
  };
}

export function createCodexTranscriptProviderTurnObservation({
  context,
  threadId,
  turn,
  turnIndex,
}: {
  context: CodexTranscriptProviderContext;
  threadId: string;
  turn: CodexTurnSource;
  turnIndex?: number;
}): Extract<NativeTranscriptAtomicObservation, { kind: "turn" }> {
  const startedAt = secondsToMilliseconds(turn.startedAt);
  return {
    createdAt: startedAt ?? context.createdAt,
    durationMs: turn.durationMs,
    endedAt: secondsToMilliseconds(turn.completedAt),
    harnessId: "codex",
    kind: "turn",
    nativeLocation: context.nativeLocation,
    nativeThreadId: NativeThreadIdSchema.parse(threadId),
    nativeTurnId: NativeTurnIdSchema.parse(turn.id),
    startedAt,
    state: turn.status,
    threadId: NativeThreadIdSchema.parse(threadId),
    turnId: NativeTurnIdSchema.parse(turn.id),
    ...(turnIndex === undefined ? {} : { turnIndex }),
  };
}

export function createCodexTranscriptProviderItemObservation({
  completedAtMs,
  item,
  lifecycle,
  modelResponse,
  observedAt,
  startedAtMs,
  threadId,
  turnId,
}: {
  completedAtMs?: number | null;
  item: ThreadItem | NativeThreadItem;
  lifecycle: WorkbenchTranscriptItemLifecycle;
  /** Exact model response that produced this item; absent when the provider could not name it. */
  modelResponse?: string;
  observedAt: number;
  startedAtMs?: number | null;
  threadId: string;
  turnId: string;
}): Extract<NativeTranscriptAtomicObservation, { kind: "item" }> {
  const hasTimeline = startedAtMs !== undefined || completedAtMs !== undefined;
  return {
    item: withWorkbenchThreadItemIdentity(toWorkbenchCodexItem(item), getCodexItemIdentityKind(item)),
    kind: "item",
    lifecycle,
    ...(modelResponse ? { modelResponse } : {}),
    observedAt,
    ...(hasTimeline ? {
      timeline: {
        completedAt: completedAtMs ?? null,
        firstSeenAt: startedAtMs ?? completedAtMs ?? observedAt,
        itemId: item.id,
        lastSeenAt: completedAtMs ?? startedAtMs ?? observedAt,
        startedAt: startedAtMs ?? null,
      },
    } : {}),
    threadId: NativeThreadIdSchema.parse(threadId),
    turnId: NativeTurnIdSchema.parse(turnId),
  };
}

/** Live item lifecycle: compaction starts and ends are Workbench compaction reports; other items stay item facts. */
export function createCodexTranscriptProviderItemLifecycleObservation({
  item,
  method,
  modelResponse,
  observedAt,
  threadId,
  turnId,
}: {
  item: ThreadItem | NativeThreadItem;
  method: "item/started" | "item/completed";
  /** Exact model response that produced this item; absent when the provider could not name it. */
  modelResponse?: string;
  observedAt: number;
  threadId: string;
  turnId: string;
}): NativeTranscriptObservation {
  if (item.type === "contextCompaction") {
    return {
      kind: "contextCompaction",
      phase: method === "item/started" ? "started" : "completed",
      observedAt,
      reference: item.id,
      threadId: NativeThreadIdSchema.parse(threadId),
      turnId: NativeTurnIdSchema.parse(turnId),
    };
  }
  return createCodexTranscriptProviderItemObservation({
    completedAtMs: method === "item/completed" ? observedAt : undefined,
    item,
    lifecycle: method === "item/started" ? "streaming" : "completed",
    ...(modelResponse ? { modelResponse } : {}),
    observedAt,
    startedAtMs: method === "item/started" ? observedAt : undefined,
    threadId,
    turnId,
  });
}

export function createCodexTranscriptProviderDynamicToolObservation(
  request: JsonRpcRequest,
  observedAt: number,
): Extract<NativeTranscriptAtomicObservation, { kind: "item" }> | null {
  if (request.method !== "item/tool/call") return null;
  const params = asRecord(request.params);
  const threadId = asString(params?.threadId);
  const turnId = asString(params?.turnId);
  const callId = asString(params?.callId);
  const tool = asString(params?.tool);
  if (!threadId || !turnId || !callId || !tool) return null;
  return createCodexTranscriptProviderItemObservation({
    item: createDynamicToolCallItem({
      arguments: (params?.arguments ?? null) as JsonValue,
      callId,
      namespace: asString(params?.namespace),
      threadId,
      tool,
      turnId,
    }),
    lifecycle: "streaming",
    observedAt,
    startedAtMs: observedAt,
    threadId,
    turnId,
  });
}

export function createCodexTranscriptProviderThreadObservations(
  thread: Thread,
  context: CodexTranscriptProviderContext,
): NativeTranscriptAtomicObservation[] {
  const turns = thread.turns.map(normalizeProviderTurn);
  const itemOwners = createFirstTurnItemOwners(turns.map((turn) => ({
    itemIds: turn.items.map(({ id }) => id),
    turnId: turn.id,
  })));
  const observations: NativeTranscriptAtomicObservation[] = [
    createCodexTranscriptProviderThreadObservation(thread.id, context),
  ];
  for (const [turnIndex, turn] of turns.entries()) {
    observations.push(createCodexTranscriptProviderTurnObservation({
      context,
      threadId: thread.id,
      turn,
      turnIndex,
    }));
    for (const item of turn.items.filter(isSupportedWorkbenchTranscriptItem)) {
      if (itemOwners.get(item.id) !== turn.id) continue;
      observations.push(createCodexTranscriptProviderItemObservation({
        item,
        lifecycle: turn.status === "inProgress" ? "streaming" : "completed",
        observedAt: Math.round((turn.completedAt ?? turn.startedAt ?? thread.updatedAt) * 1_000),
        threadId: thread.id,
        turnId: turn.id,
      }));
    }
  }
  return observations;
}

export function createCodexTranscriptProviderTurnScopeObservation({
  context,
  threadId,
  turn,
  turnIndex,
}: {
  context: CodexTranscriptProviderContext;
  threadId: string;
  turn: CodexTurnSource;
  turnIndex?: number;
}): WorkbenchTranscriptProviderTurnScopeObservation<NativeThreadId, NativeTurnId> {
  const normalizedTurn = normalizeProviderTurn(turn);
  return {
    completeTurnIds: [NativeTurnIdSchema.parse(normalizedTurn.id)],
    kind: "providerTurnScope",
    observations: [
      createCodexTranscriptProviderTurnObservation({
        context,
        threadId,
        turn: normalizedTurn,
        turnIndex,
      }),
      ...normalizedTurn.items.map((item) => createCodexTranscriptProviderItemObservation({
        item,
        lifecycle: normalizedTurn.status === "inProgress" ? "streaming" : "completed",
        observedAt: Math.round(
          (normalizedTurn.completedAt ?? normalizedTurn.startedAt ?? context.updatedAt / 1_000) * 1_000,
        ),
        threadId,
        turnId: normalizedTurn.id,
      })),
    ],
    threadId: NativeThreadIdSchema.parse(threadId),
  };
}

export function createCodexTranscriptProviderThreadScopeObservation(
  thread: Thread,
  context: CodexTranscriptProviderContext,
): WorkbenchTranscriptProviderTurnScopeObservation<NativeThreadId, NativeTurnId> {
  const completeTurnIds = thread.turns
    .filter(({ itemsView }) => itemsView === "full")
    .map(({ id }) => NativeTurnIdSchema.parse(id));
  const completeTurnIdSet = new Set(completeTurnIds);
  return {
    completeTurnIds,
    kind: "providerTurnScope",
    observations: createCodexTranscriptProviderThreadObservations({
      ...thread,
      turns: thread.turns.map((turn) => (
        completeTurnIdSet.has(NativeTurnIdSchema.parse(turn.id)) ? turn : { ...turn, items: [] }
      )),
    }, context),
    threadId: NativeThreadIdSchema.parse(thread.id),
  };
}
