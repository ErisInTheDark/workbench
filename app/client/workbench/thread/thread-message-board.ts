/*
 * Exports:
 * - ThreadMessageBoardMessage: one message exchanged with a thread agent, with sender or target and optional user-visible simple version.
 * - deriveThreadMessageBoardHistory: project a thread's loaded turns into its ordered incoming and outgoing message history, splitting
 *   agent messages a user message carries into their own entries.
 */
import type { ThreadPayload } from "workbench-shared/types";
import {
  readWorkbenchAgentMessageInput, readWorkbenchAgentMessageItem, splitWorkbenchAgentMessageInput, type WorkbenchAgentMessage,
} from "workbench-shared/workbench/thread/thread-agent-message";
import { findWorkbenchThreadItemTimelineEntry } from "workbench-shared/workbench/thread/thread-item-timeline";
import { isWorkbenchHiddenSystemSteerInput } from "workbench-shared/workbench/thread/thread-recovery-message";
import { stripWorkbenchTurnEndMarker } from "workbench-shared/workbench/thread/thread-turn-end-marker";
import { unwrapWorkbenchSteerDisplayInput } from "workbench-shared/workbench/thread/thread-steer-display";
import { isAgentScreenshotSteerUserMessage } from "workbench-shared/workbench/thread/thread-steer-markers";
import type { ThreadItem, UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import { getWorkbenchMcpCommandRoute } from "./thread-command-matchers";

type BoardTurn = Pick<ThreadPayload["turns"][number], "completedAt" | "id" | "items" | "startedAt" | "status">;
type BoardTurnHistory = Pick<ThreadPayload["turnHistory"][number], "itemTimeline" | "turnId">;

type ThreadMessageBoardContent = { markdown: string; userVisibleSimpleVersion: string | null } & (
  | { direction: "incoming"; sender: { name: string; threadId: string } | null }
  | { direction: "outgoing"; target: { kind: "final" } | { kind: "name" | "parent" | "thread"; value: string | null } }
);

export type ThreadMessageBoardMessage = ThreadMessageBoardContent & { id: string; timestampSeconds: number | null };

function readInputMarkdown(input: readonly UserInput[]) {
  return input.flatMap((entry) => entry.type === "text" ? [entry.text.trim()] : []).filter(Boolean).join("\n\n");
}

function isFailedCall(item: Extract<ThreadItem, { type: "mcpToolCall" }>) {
  return item.status === "failed" || Boolean(item.error);
}

function getFinalAnswerIds(turn: BoardTurn) {
  const messages = turn.items.filter((item): item is Extract<ThreadItem, { type: "agentMessage" }> => item.type === "agentMessage");
  if (messages.some((message) => message.phase !== null)) {
    return new Set(messages.filter((message) => message.phase === "final_answer").map(({ id }) => id));
  }
  // Providers without phases still hand their last completed-turn message back to waiting parents.
  const last = turn.status === "completed" ? messages.at(-1) : undefined;
  return new Set(last ? [last.id] : []);
}

function incomingAgentMessage(message: WorkbenchAgentMessage): ThreadMessageBoardContent {
  return {
    direction: "incoming",
    markdown: message.message,
    sender: { name: message.senderName, threadId: message.senderThreadId },
    userVisibleSimpleVersion: message.userVisibleSimpleVersion ?? null,
  };
}

/** An item's messages with their id suffix: agent messages a user message carries come before the user's own words. */
function readItemMessages(
  item: ThreadItem,
  finalAnswerIds: ReadonlySet<string>,
): Array<{ suffix: string; message: ThreadMessageBoardContent }> {
  if (item.type === "userMessage") {
    if (isAgentScreenshotSteerUserMessage(item) || isWorkbenchHiddenSystemSteerInput(item.content)) return [];
    const agentMessage = readWorkbenchAgentMessageInput(item.content);
    if (agentMessage) return [{ suffix: "", message: incomingAgentMessage(agentMessage) }];
    const { messages, rest } = splitWorkbenchAgentMessageInput(item.content);
    const markdown = readInputMarkdown(unwrapWorkbenchSteerDisplayInput(rest));
    return [
      ...messages.map((message, index) => ({ suffix: `:agent${index}`, message: incomingAgentMessage(message) })),
      ...markdown ? [{ suffix: "", message: { direction: "incoming" as const, markdown, sender: null, userVisibleSimpleVersion: null } }] : [],
    ];
  }
  const message = readItemMessage(item, finalAnswerIds);
  return message ? [{ suffix: "", message }] : [];
}

function readItemMessage(
  item: ThreadItem,
  finalAnswerIds: ReadonlySet<string>,
): ThreadMessageBoardContent | null {
  if (item.type === "functionCallOutput") {
    const agentMessage = readWorkbenchAgentMessageItem(item);
    return agentMessage ? incomingAgentMessage(agentMessage) : null;
  }
  if (item.type === "mcpToolCall") {
    if (isFailedCall(item)) return null;
    const route = getWorkbenchMcpCommandRoute({ argumentsValue: item.arguments, server: item.server, tool: item.tool });
    if (route?.kind !== "specialized" || route.operation.kind !== "message" || !route.operation.operation.message) return null;
    const { message, target, userVisibleSimpleVersion } = route.operation.operation;
    return { direction: "outgoing", markdown: message, target, userVisibleSimpleVersion };
  }
  if (item.type === "agentMessage" && finalAnswerIds.has(item.id)) {
    const markdown = stripWorkbenchTurnEndMarker(item.text).trim();
    return markdown ? { direction: "outgoing", markdown, target: { kind: "final" }, userVisibleSimpleVersion: null } : null;
  }
  return null;
}

export function deriveThreadMessageBoardHistory(
  turns: readonly BoardTurn[],
  turnHistory: readonly BoardTurnHistory[] = [],
): ThreadMessageBoardMessage[] {
  const timelines = new Map(turnHistory.map((entry) => [entry.turnId, entry.itemTimeline ?? []]));
  return turns.flatMap((turn) => {
    const finalAnswerIds = getFinalAnswerIds(turn);
    const timeline = timelines.get(turn.id) ?? [];
    return turn.items.flatMap((item) => {
      const messages = readItemMessages(item, finalAnswerIds);
      if (!messages.length) return [];
      // Timeline entries are milliseconds; turn bounds are already seconds.
      const entry = findWorkbenchThreadItemTimelineEntry(item.id, timeline);
      const observedMs = entry?.firstSeenAt ?? entry?.startedAt ?? null;
      return messages.map(({ suffix, message }): ThreadMessageBoardMessage => {
        const fallback = message.direction === "outgoing" && message.target.kind === "final" ? turn.completedAt : turn.startedAt;
        return { ...message, id: `${item.id}${suffix}`, timestampSeconds: observedMs !== null ? observedMs / 1_000 : fallback ?? null };
      });
    });
  });
}
