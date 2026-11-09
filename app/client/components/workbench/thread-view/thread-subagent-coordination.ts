/*
 * Exports:
 * - ThreadSubagentCoordinationRole/findThreadSubagentCoordinationSpans: identify qualifying subagent coordination runs.
 * - readThreadSubagentCoordinationOutgoingMessage: read one visible CLI or MCP outgoing message.
 * - readThreadSubagentCoordinationWait: read one CLI or MCP wait with its targets and outcome.
 * - readThreadSubagentCoordinationClaimAction: read a successful subagent-targeted claim transfer.
 * - readThreadSubagentCoordinationTargetAction: read one successful or active subagent settle or stop.
 * - readThreadSubagentCoordinationCreate: read one visible successful or active subagent creation.
 * - readThreadSubagentCoordinationQueueCheck: read one visible read-only CLI or MCP queue check.
 * - readThreadSubagentCoordinationProof: read one filing of only the coordination checklist.
 * - groupThreadSubagentCoordinationConversation: regroup message channels around create, settle, coordination proof and queue-check boundaries.
 */

import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { readGitArcMcpResult } from "workbench-shared/workbench/git/git-arc-mcp-result";
import reportClientSchemaError from "workbench-shared/workbench/report-client-schema-error";
import { readWorkbenchAgentMessageItem } from "workbench-shared/workbench/thread/thread-agent-message";
import { proofFamily } from "workbench-shared/workbench/thread/proof-of-work";
import { COORDINATION_CHECKLIST, readFiledProofs } from "workbench-shared/workbench/thread/workflow-modes";
import {
  getThreadCommandDisplay,
  getThreadCommandExecutionOutcome,
  getThreadSubagentWaitMcpOutcome,
  getWorkbenchMcpCommandRoute,
  parseGitArcCommand,
  parseGitArcReceipt,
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
import { formatToolCallOutput } from "./format-thread-tool-call";

export interface ThreadSubagentCoordinationRole {
  incoming: boolean;
  itemCount: number;
  outgoing: boolean;
}

export interface ThreadSubagentCoordinationOutgoingMessage {
  message: string;
  target: { kind: "name" | "parent" | "thread"; value: string | null };
  userVisibleSimpleVersion?: string | null;
}

type CoordinationWaitItem = Extract<ThreadItem, { type: "commandExecution" | "mcpToolCall" }>;
type CoordinationCreateItem = Extract<ThreadItem, { type: "commandExecution" | "mcpToolCall" }>;
type CoordinationQueueCheckItem = Extract<ThreadItem, { type: "commandExecution" | "mcpToolCall" }>;

export interface ThreadSubagentCoordinationWait {
  item: CoordinationWaitItem;
  outcome: ThreadCommandExecutionOutcome;
  targetKeys: string[];
  targets: WorkbenchSubagentCommandTarget[];
}

export interface ThreadSubagentCoordinationClaimAction {
  action: "adopt" | "release";
  paths: string[];
  target: { kind: "id" | "name"; value: string };
}

export interface ThreadSubagentCoordinationCreate {
  item: CoordinationCreateItem;
  name: string;
}

export type ThreadSubagentCoordinationTarget = {
  kind: "id" | "name" | "parent";
  value: string | null;
};

type IncomingCoordinationItem = Extract<ThreadItem, { type: "functionCallOutput" | "userMessage" }>;

type CoordinationProofItem = Extract<ThreadItem, { type: "mcpToolCall" }>;

export type ThreadSubagentCoordinationConversationRun =
  | { items: IncomingCoordinationItem[]; kind: "incoming" }
  | { items: [CoordinationCreateItem]; kind: "create" }
  | { items: [CoordinationQueueCheckItem]; kind: "queueCheck" }
  | { items: [CoordinationCreateItem]; kind: "targetAction" }
  | { items: [CoordinationProofItem]; kind: "coordinationProof" }
  | { items: ThreadItem[]; kind: "outgoing"; target: ThreadSubagentCoordinationTarget };

function getCommandDisplay(item: Extract<ThreadItem, { type: "commandExecution" }>) {
  return getThreadCommandDisplay({
    command: item.command,
    commandActions: item.commandActions,
    cwd: item.cwd,
    shell: (item as typeof item & { shell?: CommandShell }).shell,
  });
}

export function readThreadSubagentCoordinationOutgoingMessage(
  item: ThreadItem,
): ThreadSubagentCoordinationOutgoingMessage | null {
  if (item.type === "commandExecution") {
    const outcome = getThreadCommandExecutionOutcome(item.status, item.exitCode);
    if (outcome !== "completed" && outcome !== "inProgress") return null;
    const operation = parseWorkbenchMessageCommand(getCommandDisplay(item).unwrappedCommand, item.commandActions);
    return operation?.message ? operation : null;
  }
  if (item.type !== "mcpToolCall" || item.status === "failed" || item.error) return null;
  const route = getWorkbenchMcpCommandRoute({
    argumentsValue: item.arguments,
    server: item.server,
    tool: item.tool,
  });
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
  const route = getWorkbenchMcpCommandRoute({
    argumentsValue: item.arguments,
    server: item.server,
    tool: item.tool,
  });
  return route?.kind === "specialized"
    && route.operation.kind === "subagent"
    && route.operation.operation.action === "wait"
    && route.operation.operation.targets.length
      ? {
        item,
        outcome: getThreadSubagentWaitMcpOutcome(item),
        targetKeys: route.operation.operation.targets.map(getWorkbenchSubagentCommandTargetKey),
        targets: route.operation.operation.targets,
      }
      : null;
}

/** A settle or stop that went through: part of coordinating with the subagents it names. */
export function readThreadSubagentCoordinationTargetAction(
  item: ThreadItem,
): { item: CoordinationCreateItem; targets: WorkbenchSubagentCommandTarget[] } | null {
  if (item.type === "commandExecution") {
    const outcome = getThreadCommandExecutionOutcome(item.status, item.exitCode);
    if (outcome !== "completed" && outcome !== "inProgress") return null;
    const operation = parseWorkbenchSubagentCommand(getCommandDisplay(item).unwrappedCommand, item.commandActions);
    return (operation?.action === "settle" || operation?.action === "stop") && operation.targets.length
      ? { item, targets: operation.targets } : null;
  }
  if (item.type !== "mcpToolCall" || item.status === "failed" || item.error) return null;
  const route = getWorkbenchMcpCommandRoute({ argumentsValue: item.arguments, server: item.server, tool: item.tool });
  const operation = route?.kind === "specialized" && route.operation.kind === "subagent" ? route.operation.operation : null;
  return (operation?.action === "settle" || operation?.action === "stop") && operation.targets.length
    ? { item, targets: operation.targets } : null;
}

export function readThreadSubagentCoordinationCreate(
  item: ThreadItem,
): ThreadSubagentCoordinationCreate | null {
  if (item.type === "commandExecution") {
    const outcome = getThreadCommandExecutionOutcome(item.status, item.exitCode);
    if (outcome !== "completed" && outcome !== "inProgress") return null;
    const operation = parseWorkbenchSubagentCommand(getCommandDisplay(item).unwrappedCommand, item.commandActions);
    return operation?.action === "create"
      && operation.message
      && operation.name
      && operation.profileId
      && operation.title
      ? { item, name: operation.name }
      : null;
  }
  if (item.type !== "mcpToolCall" || item.status === "failed" || item.error) return null;
  const route = getWorkbenchMcpCommandRoute({
    argumentsValue: item.arguments,
    server: item.server,
    tool: item.tool,
  });
  const operation = route?.kind === "specialized" && route.operation.kind === "subagent"
    ? route.operation.operation
    : null;
  return operation?.action === "create"
    && operation.message
    && operation.name
    && operation.profileId
    && operation.title
    ? { item, name: operation.name }
    : null;
}

/** A filing of only the coordination checklist belongs with the settles it follows; any other family keeps a filing in the main transcript. */
export function readThreadSubagentCoordinationProof(item: ThreadItem): CoordinationProofItem | null {
  if (item.type !== "mcpToolCall") return null;
  const filed = readFiledProofs(item);
  const ids = filed ? [...Object.keys(filed.proofs ?? {}), ...filed.notApplicable ?? []] : [];
  return ids.length && ids.every(id => proofFamily(id) === COORDINATION_CHECKLIST) ? item : null;
}

export function readThreadSubagentCoordinationQueueCheck(
  item: ThreadItem,
): CoordinationQueueCheckItem | null {
  if (item.type === "commandExecution") {
    const outcome = getThreadCommandExecutionOutcome(item.status, item.exitCode);
    if (outcome !== "completed" && outcome !== "inProgress") return null;
    const operation = parseWorkbenchSubagentQueueCheckCommand(
      getCommandDisplay(item).unwrappedCommand,
      item.commandActions,
    );
    return operation ? item : null;
  }
  if (item.type !== "mcpToolCall" || item.status === "failed" || item.error || item.tool !== "subagent_queue") {
    return null;
  }
  const route = getWorkbenchMcpCommandRoute({
    argumentsValue: item.arguments,
    server: item.server,
    tool: item.tool,
  });
  const args = item.arguments;
  if (!route || !args || typeof args !== "object" || Array.isArray(args)) return null;
  const queue = typeof args.queue === "string" ? args.queue.trim() : "";
  const mutation = ["description", "after", "before", "name"].some((key) => (
    typeof args[key] === "string" && args[key].trim()
  ));
  return queue && !mutation ? item : null;
}

export function readThreadSubagentCoordinationClaimAction(
  item: ThreadItem,
): ThreadSubagentCoordinationClaimAction | null {
  const operation = item.type === "commandExecution"
    ? (() => {
      const outcome = getThreadCommandExecutionOutcome(item.status, item.exitCode);
      return outcome === "completed" || outcome === "inProgress"
        ? parseGitArcCommand(getCommandDisplay(item).unwrappedCommand)
        : null;
    })()
    : item.type === "mcpToolCall" && item.status !== "failed" && !item.error
      ? (() => {
        const route = getWorkbenchMcpCommandRoute({
          argumentsValue: item.arguments,
          server: item.server,
          tool: item.tool,
        });
        return route?.kind === "specialized" && route.operation.kind === "gitArc"
          ? route.operation.operation
          : null;
      })()
      : null;
  const isRelease = operation?.action === "release" && operation.toSubagent;
  const isAdopt = operation?.action === "adopt"
    && (operation.source?.threadId || operation.source?.name);
  if (!isRelease && !isAdopt) return null;
  const receipt = item.type === "commandExecution"
    ? parseGitArcReceipt(item.aggregatedOutput ?? "")
    : item.type === "mcpToolCall"
      ? item.result?.structuredContent !== null && item.result?.structuredContent !== undefined
        ? (() => {
          const parsed = readGitArcMcpResult(item.result.structuredContent);
          if (parsed?.error) reportClientSchemaError("Rejected coordinated Git arc result", parsed.error);
          return parsed?.kind === "valid" && parsed.result.kind === "success" ? parsed.result.receipt : null;
        })()
        : parseGitArcReceipt(formatToolCallOutput({
          content: item.result?.content,
          fallback: item.result?._meta,
        }))
      : null;
  // A truncated receipt list would silently hide moved claims; the request's own paths stay complete.
  const released = receipt?.action === "release" && receipt.removedClaimCount === undefined ? receipt.removedClaims : undefined;
  const adopted = receipt?.action === "adopt" && receipt.additionalClaimCount === undefined ? receipt.additionalClaims : undefined;
  if (operation?.action === "release" && operation.toSubagent) {
    const planSelected = operation.fromPlan && receipt?.action === "release" ? receipt.removedClaims : undefined;
    return {
      action: "release",
      paths: released ?? planSelected ?? operation.paths,
      target: { kind: "name", value: operation.toSubagent },
    };
  }
  if (operation?.action !== "adopt") return null;
  if (operation.source?.threadId) {
    return {
      action: "adopt",
      paths: adopted ?? operation.paths,
      target: { kind: "id", value: operation.source.threadId },
    };
  }
  return operation.source?.name ? {
    action: "adopt",
    paths: adopted ?? operation.paths,
    target: { kind: "name", value: operation.source.name },
  } : null;
}

function readOutgoingTarget(item: ThreadItem): ThreadSubagentCoordinationTarget | null {
  const message = readThreadSubagentCoordinationOutgoingMessage(item);
  if (message) {
    return {
      kind: message.target.kind === "thread" ? "id" : message.target.kind,
      value: message.target.value,
    };
  }
  return readThreadSubagentCoordinationClaimAction(item)?.target ?? null;
}

export function groupThreadSubagentCoordinationConversation(
  items: readonly ThreadItem[],
  getOutgoingTargetKey: (target: ThreadSubagentCoordinationTarget) => string,
): ThreadSubagentCoordinationConversationRun[] {
  const runs: ThreadSubagentCoordinationConversationRun[] = [];
  let direction: "incoming" | "outgoing" | null = null;
  let channels = new Map<string, ThreadSubagentCoordinationConversationRun>();
  const flush = () => {
    runs.push(...channels.values());
    channels = new Map();
    direction = null;
  };

  for (const item of items) {
    const create = readThreadSubagentCoordinationCreate(item);
    if (create) {
      flush();
      runs.push({ items: [create.item], kind: "create" });
      continue;
    }
    const queueCheck = readThreadSubagentCoordinationQueueCheck(item);
    if (queueCheck) {
      flush();
      runs.push({ items: [queueCheck], kind: "queueCheck" });
      continue;
    }
    const targetAction = readThreadSubagentCoordinationTargetAction(item);
    if (targetAction) {
      flush();
      runs.push({ items: [targetAction.item], kind: "targetAction" });
      continue;
    }
    const coordinationProof = readThreadSubagentCoordinationProof(item);
    if (coordinationProof) {
      flush();
      runs.push({ items: [coordinationProof], kind: "coordinationProof" });
      continue;
    }
    const incoming = (item.type === "functionCallOutput" || item.type === "userMessage")
      ? readWorkbenchAgentMessageItem(item)
      : null;
    const outgoingTarget = incoming ? null : readOutgoingTarget(item);
    const nextDirection = incoming ? "incoming" : outgoingTarget ? "outgoing" : null;
    if (!nextDirection) {
      flush();
      continue;
    }
    if (direction && direction !== nextDirection) flush();
    direction = nextDirection;
    const key = nextDirection === "incoming"
      ? incoming!.senderThreadId
      : getOutgoingTargetKey(outgoingTarget!);
    const existing = channels.get(key);
    if (existing?.kind === "incoming" && nextDirection === "incoming") {
      existing.items.push(item as IncomingCoordinationItem);
    } else if (existing?.kind === "outgoing" && nextDirection === "outgoing") {
      existing.items.push(item);
    } else if (nextDirection === "incoming") {
      channels.set(key, { items: [item as IncomingCoordinationItem], kind: "incoming" });
    } else {
      channels.set(key, { items: [item], kind: "outgoing", target: outgoingTarget! });
    }
  }
  flush();
  return runs;
}

export function findThreadSubagentCoordinationSpans(
  roles: readonly (ThreadSubagentCoordinationRole | null)[],
): Array<{ end: number; start: number }> {
  const spans: Array<{ end: number; start: number }> = [];
  let index = 0;
  while (index < roles.length) {
    if (!roles[index]) {
      index += 1;
      continue;
    }
    const start = index;
    let itemCount = 0;
    let incoming = false;
    let outgoing = false;
    while (index < roles.length && roles[index]) {
      itemCount += roles[index]!.itemCount;
      incoming ||= roles[index]!.incoming;
      outgoing ||= roles[index]!.outgoing;
      index += 1;
    }
    if (itemCount >= 3 || incoming && outgoing) spans.push({ end: index, start });
  }
  return spans;
}
