/*
 * Exports:
 * - OpenCodeUsageCheckpoint: running usage through the newest message whose tokens can no longer change.
 * - OpenCodeTurnUsage: one native turn's billing model and session-cumulative usage.
 * - openCodeTurnUsage: continue running usage over the messages after a checkpoint, one row per touched native turn.
 * - OpenCodeSessionUsage: read only the messages a thread's sessions added since their checkpoints and map their turns
 *   to Workbench turns, carrying earlier sessions' totals forward so thread usage never resets.
 */
import type { SessionMessageInfo } from "@opencode/client";
import { NativeTurnIdSchema, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { ThreadTokenUsage } from "workbench-shared/workbench/thread/thread-context-usage";
import type WorkbenchThreadIdentityController from "../../thread/WorkbenchThreadIdentityController";
import type { TurnUsage, TurnUsageDerivation } from "../../transcript/TurnUsageHydrator";
import type { WorkbenchOpenCodeClient } from "./OpenCodeServiceController";
import { isOpenCodeTurnRoot, openCodeTokenBreakdown } from "./OpenCodeTranscriptAdapter";

type Breakdown = ThreadTokenUsage["total"];

interface TurnState {
  /** Null for the session prelude before its first prompt, whose tokens belong to the first turn's total. */
  nativeTurnId: string | null;
  /** Input tokens per `provider/model`; the heaviest carries the conversation. */
  models: Readonly<Record<string, number>>;
}

export interface OpenCodeUsageCheckpoint {
  messageId: string;
  cumulative: Breakdown;
  turn: TurnState;
}

export interface OpenCodeTurnUsage {
  nativeTurnId: string;
  model: string | null;
  mixedModels: boolean;
  cumulative: Breakdown;
}

const EMPTY: Breakdown = {
  cacheWriteInputTokens: 0, cachedInputTokens: 0, inputTokens: 0,
  outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0,
};

function add(left: Breakdown, right: Breakdown): Breakdown {
  return {
    cacheWriteInputTokens: left.cacheWriteInputTokens + right.cacheWriteInputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningOutputTokens: left.reasoningOutputTokens + right.reasoningOutputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };
}

/** Billed model calls: assistant steps and compaction summaries. */
function billed(message: SessionMessageInfo) {
  if (message.type === "assistant") return message.tokens ? { tokens: message.tokens, model: message.model } : null;
  if (message.type === "compaction" && message.status !== "running" && message.tokens) {
    return { tokens: message.tokens, model: message.status === "completed" ? message.model ?? null : null };
  }
  return null;
}

function settled(message: SessionMessageInfo) {
  if (message.type === "assistant") return message.time.completed !== undefined;
  return message.type !== "compaction" || message.status !== "running";
}

function usageOf(nativeTurnId: string, turn: TurnState, cumulative: Breakdown): OpenCodeTurnUsage {
  const ranked = Object.entries(turn.models).sort(([, left], [, right]) => right - left);
  return { nativeTurnId, model: ranked[0]?.[0] ?? null, mixedModels: ranked.length > 1, cumulative };
}

/**
 * Messages are ascending and start right after the checkpoint (or at the session start without one). A message
 * stays countable-but-open until it settles or an idle marker ends its execution, so the checkpoint never passes it.
 */
export function openCodeTurnUsage(
  messages: readonly SessionMessageInfo[], checkpoint: OpenCodeUsageCheckpoint | null,
): { usages: OpenCodeTurnUsage[]; checkpoint: OpenCodeUsageCheckpoint | null; total: Breakdown } {
  const lastIdle = messages.findLastIndex(message => message.type === "idle");
  const usages = new Map<string, OpenCodeTurnUsage>();
  let turn: TurnState = checkpoint?.turn ?? { nativeTurnId: null, models: {} };
  let cumulative = checkpoint?.cumulative ?? EMPTY;
  let next = checkpoint;
  let advancing = true;
  for (const [index, message] of messages.entries()) {
    if (isOpenCodeTurnRoot(message)) turn = { nativeTurnId: message.id, models: {} };
    const call = billed(message);
    if (call) {
      const usage = openCodeTokenBreakdown(call.tokens);
      cumulative = add(cumulative, usage);
      if (call.model) {
        const key = `${call.model.providerID}/${call.model.id}`;
        turn = { ...turn, models: { ...turn.models, [key]: (turn.models[key] ?? 0) + usage.inputTokens } };
      }
    }
    if (turn.nativeTurnId !== null) usages.set(turn.nativeTurnId, usageOf(turn.nativeTurnId, turn, cumulative));
    advancing &&= index <= lastIdle || settled(message);
    if (advancing) next = { messageId: message.id, cumulative, turn };
  }
  return { usages: [...usages.values()], checkpoint: next, total: cumulative };
}

const PAGE_SIZE = 100;

export class OpenCodeSessionUsage {
  /**
   * Per native session, with the earlier sessions' total it was read on top of; a daemon reload starts each session
   * over with one full read.
   */
  private readonly checkpoints = new Map<string, { checkpoint: OpenCodeUsageCheckpoint; offsetTokens: number }>();

  constructor(
    private readonly acquire: () => Promise<Pick<WorkbenchOpenCodeClient, "message">>,
    private readonly identities: Pick<WorkbenchThreadIdentityController, "resolveTurn">,
  ) {}

  /** `sessionIDs` lists the thread's native sessions in turn order. */
  async read(threadId: WorkbenchThreadId, sessionIDs: readonly string[], signal: AbortSignal): Promise<TurnUsageDerivation> {
    const usages: TurnUsage[] = [];
    const advanced = new Map<string, { checkpoint: OpenCodeUsageCheckpoint; offsetTokens: number }>();
    let offset = EMPTY;
    for (const sessionID of sessionIDs) {
      const stored = this.checkpoints.get(sessionID);
      // An earlier session whose total moved shifts every later row, so its successors count again in full.
      const known = stored?.offsetTokens === offset.totalTokens ? stored.checkpoint : null;
      const { messages, reachedCheckpoint } = await this.newestMessages(sessionID, known?.messageId ?? null, signal);
      // A checkpoint the listing never reached was reverted away, so the whole session counts again.
      const derived = openCodeTurnUsage(messages, reachedCheckpoint ? known : null);
      for (const usage of derived.usages) {
        // A turn the transcript has not admitted yet keeps its row for a later read: the checkpoint carries the open
        // turn, and its tokens already sit in every later cumulative.
        const turn = await this.identities.resolveTurn({ threadId, turnId: NativeTurnIdSchema.parse(usage.nativeTurnId) });
        if (!turn) continue;
        usages.push({ turnId: turn.turnId, model: usage.model, mixedModels: usage.mixedModels, cumulative: add(offset, usage.cumulative) });
      }
      if (derived.checkpoint) advanced.set(sessionID, { checkpoint: derived.checkpoint, offsetTokens: offset.totalTokens });
      offset = add(offset, derived.total);
    }
    return {
      threadId,
      usages,
      recorded: () => {
        for (const [sessionID, value] of advanced) this.checkpoints.set(sessionID, value);
      },
    };
  }

  /** Newest-first pages until the checkpoint message, returned oldest first. */
  private async newestMessages(sessionID: string, checkpointId: string | null, signal: AbortSignal) {
    const client = await this.acquire();
    const descending: SessionMessageInfo[] = [];
    const visited = new Set<string>();
    let cursor: string | null = null;
    do {
      signal.throwIfAborted();
      if (cursor !== null) {
        if (visited.has(cursor)) throw new Error("OpenCode message pagination repeated a cursor.");
        visited.add(cursor);
      }
      const page = await client.message.list(
        { sessionID, limit: PAGE_SIZE, ...(cursor === null ? { order: "desc" as const } : { cursor }) },
        { signal },
      );
      for (const message of page.data) {
        if (message.id === checkpointId) return { messages: descending.reverse(), reachedCheckpoint: true };
        descending.push(message);
      }
      cursor = page.data.length ? page.cursor.next ?? null : null;
    } while (cursor !== null);
    return { messages: descending.reverse(), reachedCheckpoint: false };
  }
}
