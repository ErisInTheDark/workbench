/*
 * Exports:
 * - readThreadSubagentCoordinationOutgoingMessage: read one visible CLI or MCP outgoing message.
 * - readThreadSubagentCoordinationWait: read one CLI or MCP wait with its targets and outcome.
 * - readThreadSubagentCoordinationTargetAction: read one successful or active subagent settle or stop (a settling stop reads as settle).
 * - readThreadSubagentCoordinationCreate: read one visible successful or active subagent creation with its brief.
 * - readThreadSubagentCoordinationQueueCheck: read one visible read-only CLI or MCP queue check.
 * - isThreadSubagentCoordinationMessage: whether an item is a create's brief or a message either way.
 * - isThreadSubagentCoordinationStep: whether an item is a create, outgoing message, wait, stop or settle an activity run carries.
 * - ThreadSubagentCoordinationTarget/ThreadSubagentCoordinationMessageRun/groupThreadSubagentCoordinationMessages: what was
 *   said in coordination as runs: consecutive messages to one recipient share a run, as do consecutive replies, and each
 *   create stands alone.
 */

import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { readWorkbenchAgentMessageItem } from "workbench-shared/workbench/thread/thread-agent-message";
import {
  getThreadCommandDisplay,
  getThreadCommandExecutionOutcome,
  getThreadSubagentWaitMcpOutcome,
  getWorkbenchMcpCommandRoute,
  parseWorkbenchMessageCommand,
  parseWorkbenchSubagentCommand,
  type CommandShell,
  type ThreadCommandExecutionOutcome,
} from "../../../workbench/thread/thread-command-matchers";
import {
  parseWorkbenchSubagentQueueCheckCommand,
  type WorkbenchSubagentCommandTarget,
} from "../../../workbench/thread/command-matchers/workbench-cli";
import { getWorkbenchSubagentCommandTargetKey } from "../../../workbench/thread/thread-subagents";

export interface ThreadSubagentCoordinationOutgoingMessage {
  message: string;
  target: { kind: "name" | "parent" | "thread"; value: string | null };
  userVisibleSimpleVersion?: string | null;
}

type CoordinationCallItem = Extract<ThreadItem, { type: "commandExecution" | "mcpToolCall" }>;

export interface ThreadSubagentCoordinationWait {
  item: CoordinationCallItem;
  outcome: ThreadCommandExecutionOutcome;
  targetKeys: string[];
  targets: WorkbenchSubagentCommandTarget[];
}

export interface ThreadSubagentCoordinationCreate {
  item: CoordinationCallItem;
  /** The brief the child started on. */
  message: string;
  name: string;
  title: string;
  userVisibleSimpleVersion: string | null;
}

export type ThreadSubagentCoordinationTarget = {
  kind: "id" | "name" | "parent";
  value: string | null;
};

type IncomingCoordinationItem = Extract<ThreadItem, { type: "functionCallOutput" | "userMessage" }>;

export type ThreadSubagentCoordinationMessageRun =
  | { items: IncomingCoordinationItem[]; kind: "incoming" }
  | { items: [CoordinationCallItem]; kind: "create" }
  | { items: ThreadItem[]; kind: "outgoing"; target: ThreadSubagentCoordinationTarget };

function getCommandDisplay(item: Extract<ThreadItem, { type: "commandExecution" }>) {
  return getThreadCommandDisplay({
    command: item.command,
    commandActions: item.commandActions,
    cwd: item.cwd,
    shell: (item as typeof item & { shell?: CommandShell }).shell,
  });
}

/** A CLI call that is running or went through; failed calls coordinated nothing. */
function liveOrDone(item: Extract<ThreadItem, { type: "commandExecution" }>) {
  const outcome = getThreadCommandExecutionOutcome(item.status, item.exitCode);
  return outcome === "completed" || outcome === "inProgress";
}

function readMcpSubagentOperation(item: Extract<ThreadItem, { type: "mcpToolCall" }>) {
  const route = getWorkbenchMcpCommandRoute({ argumentsValue: item.arguments, server: item.server, tool: item.tool });
  return route?.kind === "specialized" && route.operation.kind === "subagent" ? route.operation.operation : null;
}

export function readThreadSubagentCoordinationOutgoingMessage(
  item: ThreadItem,
): ThreadSubagentCoordinationOutgoingMessage | null {
  if (item.type === "commandExecution") {
    if (!liveOrDone(item)) return null;
    const operation = parseWorkbenchMessageCommand(getCommandDisplay(item).unwrappedCommand, item.commandActions);
    return operation?.message ? operation : null;
  }
  if (item.type !== "mcpToolCall" || item.status === "failed" || item.error) return null;
  const route = getWorkbenchMcpCommandRoute({ argumentsValue: item.arguments, server: item.server, tool: item.tool });
  if (route?.kind !== "specialized" || route.operation.kind !== "message") return null;
  const operation = route.operation.operation;
  return operation.message ? {
    message: operation.message,
    target: operation.target,
    userVisibleSimpleVersion: operation.userVisibleSimpleVersion,
  } : null;
}

export function readThreadSubagentCoordinationWait(item: ThreadItem): ThreadSubagentCoordinationWait | null {
  if (item.type === "commandExecution") {
    const operation = parseWorkbenchSubagentCommand(getCommandDisplay(item).unwrappedCommand, item.commandActions);
    return operation?.action === "wait" && operation.targets.length ? {
      item,
      outcome: getThreadCommandExecutionOutcome(item.status, item.exitCode),
      targetKeys: operation.targets.map(getWorkbenchSubagentCommandTargetKey),
      targets: operation.targets,
    } : null;
  }
  if (item.type !== "mcpToolCall") return null;
  const operation = readMcpSubagentOperation(item);
  return operation?.action === "wait" && operation.targets.length ? {
    item,
    outcome: getThreadSubagentWaitMcpOutcome(item),
    targetKeys: operation.targets.map(getWorkbenchSubagentCommandTargetKey),
    targets: operation.targets,
  } : null;
}

/**
 * A settle or stop that went through: part of coordinating with the subagents it names. A stop that also settles
 * (`--settle`) reads as a settle, since its children end settled.
 */
export function readThreadSubagentCoordinationTargetAction(
  item: ThreadItem,
): { action: "settle" | "stop"; item: CoordinationCallItem; targets: WorkbenchSubagentCommandTarget[] } | null {
  if (item.type === "commandExecution") {
    if (!liveOrDone(item)) return null;
    const command = getCommandDisplay(item).unwrappedCommand;
    const operation = parseWorkbenchSubagentCommand(command, item.commandActions);
    if ((operation?.action !== "settle" && operation?.action !== "stop") || !operation.targets.length) return null;
    return { action: operation.action === "settle" || /\s--settle\b/u.test(command) ? "settle" : "stop", item, targets: operation.targets };
  }
  if (item.type !== "mcpToolCall" || item.status === "failed" || item.error) return null;
  const operation = readMcpSubagentOperation(item);
  if ((operation?.action !== "settle" && operation?.action !== "stop") || !operation.targets.length) return null;
  const args = item.arguments;
  const settles = operation.action === "settle"
    || (args !== null && typeof args === "object" && !Array.isArray(args) && args.settle === true);
  return { action: settles ? "settle" : "stop", item, targets: operation.targets };
}

export function readThreadSubagentCoordinationCreate(item: ThreadItem): ThreadSubagentCoordinationCreate | null {
  const operation = item.type === "commandExecution"
    ? liveOrDone(item) ? parseWorkbenchSubagentCommand(getCommandDisplay(item).unwrappedCommand, item.commandActions) : null
    : item.type === "mcpToolCall" && item.status !== "failed" && !item.error ? readMcpSubagentOperation(item) : null;
  return (item.type === "commandExecution" || item.type === "mcpToolCall")
    && operation?.action === "create" && operation.message && operation.name && operation.profileId && operation.title
    ? {
      item, message: operation.message, name: operation.name, title: operation.title,
      userVisibleSimpleVersion: operation.userVisibleSimpleVersion ?? null,
    }
    : null;
}

export function readThreadSubagentCoordinationQueueCheck(item: ThreadItem): CoordinationCallItem | null {
  if (item.type === "commandExecution") {
    if (!liveOrDone(item)) return null;
    return parseWorkbenchSubagentQueueCheckCommand(getCommandDisplay(item).unwrappedCommand, item.commandActions) ? item : null;
  }
  if (item.type !== "mcpToolCall" || item.status === "failed" || item.error || item.tool !== "subagent_queue") return null;
  const route = getWorkbenchMcpCommandRoute({ argumentsValue: item.arguments, server: item.server, tool: item.tool });
  const args = item.arguments;
  if (!route || !args || typeof args !== "object" || Array.isArray(args)) return null;
  const queue = typeof args.queue === "string" ? args.queue.trim() : "";
  const mutation = ["description", "after", "before", "name"].some((key) => (
    typeof args[key] === "string" && args[key].trim()
  ));
  return queue && !mutation ? item : null;
}

function isIncoming(item: ThreadItem): item is IncomingCoordinationItem {
  return (item.type === "functionCallOutput" || item.type === "userMessage") && Boolean(readWorkbenchAgentMessageItem(item));
}

/** What was said in coordination: a create's brief, or a message either way. */
export function isThreadSubagentCoordinationMessage(item: ThreadItem) {
  return Boolean(readThreadSubagentCoordinationCreate(item) || readThreadSubagentCoordinationOutgoingMessage(item) || isIncoming(item));
}

/** One step of subagent coordination an activity run carries: a create, outgoing message, wait, stop or settle. */
export function isThreadSubagentCoordinationStep(item: ThreadItem) {
  return Boolean(readThreadSubagentCoordinationCreate(item) || readThreadSubagentCoordinationOutgoingMessage(item)
    || readThreadSubagentCoordinationWait(item) || readThreadSubagentCoordinationTargetAction(item));
}

export function groupThreadSubagentCoordinationMessages(
  items: readonly ThreadItem[],
  getTargetKey: (target: ThreadSubagentCoordinationTarget) => string,
): ThreadSubagentCoordinationMessageRun[] {
  const runs: ThreadSubagentCoordinationMessageRun[] = [];
  let previousKey: string | null = null;
  for (const item of items) {
    const create = readThreadSubagentCoordinationCreate(item);
    if (create) {
      runs.push({ items: [create.item], kind: "create" });
      previousKey = null;
      continue;
    }
    const last = runs.at(-1);
    if (isIncoming(item)) {
      if (last?.kind === "incoming") last.items.push(item);
      else runs.push({ items: [item], kind: "incoming" });
      previousKey = null;
      continue;
    }
    const outgoing = readThreadSubagentCoordinationOutgoingMessage(item);
    if (!outgoing) continue;
    const target: ThreadSubagentCoordinationTarget = { kind: outgoing.target.kind === "thread" ? "id" : outgoing.target.kind, value: outgoing.target.value };
    const key = getTargetKey(target);
    if (last?.kind === "outgoing" && previousKey === key) last.items.push(item);
    else runs.push({ items: [item], kind: "outgoing", target });
    previousKey = key;
  }
  return runs;
}
