/*
 * Exports:
 * - CommandItem/CommandSequenceItem/ThreadRenderableBlock/HiddenThreadItemIds/ActivitySegment: shared render-plan shapes,
 *   including the card histories and stitched cards that thread-card-folds builds.
 * - IncomingAgentMessageItem: an attributed cross-agent message item.
 * - AgentCommentaryItem: a non-final agent message grouped into a commentary sequence block.
 * - ContextCompactionItem/foldsCompactionWork: a compaction item, and whether the turn's items after it are its handoff work.
 * - buildRenderableBlocks: group visible provider items (hiding agent-only patch recovery context and calls a batch never started, drawing each shell wait as the command it collects, even with that shell's row out of view, and placing calls active skills present as steps, cards or nothing), preserve wait folds, then give qualifying subagent coordination one outer render block.
 * - SubagentWaitItem: a settled subagent wait as a CLI command or wb MCP call.
 * - IncomingAgentMessageRun/groupIncomingAgentMessageRuns: bundle every same-sender, same-state incoming message in a group into one bubble.
 * - getUserMessageDeliveryState: classify held (pending or undelivered) user-message input.
 * - isHiddenCommandExecution/hasReasoningSteps: shared visibility decisions.
 * - CommandSequenceRenderSegment/buildCommandSequenceRenderSegments: final command presentation groups.
 * - isRunStepSegment: identify command segments that participate in activity runs.
 * - getRenderableBlockItems/getRenderableBlockKey: identify grouped render rows.
 * - reuseRenderableBlocks/hasSameBlockTimeline: retain unchanged rows across transcript item arrivals.
 */
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { proofFamily, readProofOfWorkCompletion, readProofOfWorkSubmission } from "workbench-shared/workbench/thread/proof-of-work";
import { readFiledProofs, readModeEntered, readThreadStateCall } from "workbench-shared/workbench/thread/workflow-modes";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import { findWorkbenchThreadItemTimelineEntry, type WorkbenchThreadItemTimelineEntry } from "workbench-shared/workbench/thread/thread-item-timeline";
import type { WorkbenchSkillSummary } from "workbench-shared/types";
import {
  readWorkbenchAgentMessageInput, readWorkbenchAgentMessageItem, type WorkbenchAgentMessage,
} from "workbench-shared/workbench/thread/thread-agent-message";
import { isWorkbenchPendingSteerUserMessage } from "workbench-shared/workbench/thread/thread-steer-history";
import { getWorkbenchInputState, type WorkbenchInputState } from "workbench-shared/workbench/thread/thread-input-item";
import { getWorkbenchThreadItemIdentityKind } from "workbench-shared/workbench/thread/thread-item-identity";
import { isVisibleWorkbenchAgentMessageText } from "workbench-shared/workbench/thread/thread-recovery-message";
import { unwrapWorkbenchSteerDisplayInput } from "workbench-shared/workbench/thread/thread-steer-display";
import { readComposerReferenceMessage } from "workbench-shared/workbench/thread/composer-reference";
import { isAgentScreenshotSteerUserMessage, isHiddenAgentScreenshotContent } from "workbench-shared/workbench/thread/thread-steer-markers";
import { readWorkbenchToolOutput } from "workbench-shared/workbench/thread/thread-tool-output";
import { isUnstartedToolCall } from "workbench-shared/workbench/thread/tool-batch-turn-results";
import type { WorkspaceFileLinkRoot } from "../../../workbench/markdown/markdown-links";
import {
  getThreadCommandDisplay, getThreadCommandExecutionOutcome, getThreadSubagentWaitMcpOutcome, getGitArcMatcherAction,
  getNativeToolDisplay,
  getWorkbenchCommandRouteSummaryDisplay, getWorkbenchMcpCommandRoute, getWorkbenchMcpShellCommandItem,
  isNativeFileOperation, getNativeFileChanges,
  isGitArcWaitMatcherClaim, isThreadContextMatcherClaim,
  isWorkbenchTaskStatusMatcherClaim, isWorkbenchTaskTitleSetMatcherClaim,
  parseWorkbenchMessageCommand, parseWorkbenchSubagentCommand, parseWorkbenchTaskStatusCommand, parseWorkbenchTaskTitleCommand, parseWorkbenchThreadRecallCommand,
  type CommandShell,
  type ThreadCommandExecutionOutcome,
  type ThreadCommandSummaryDisplay,
  type WorkbenchSpecializedOperation,
  type WorkbenchThreadRecallOperation,
} from "../../../workbench/thread/thread-command-matchers";
import { parseSleepCommandMs } from "../../../workbench/thread/command-matchers/sleep-command";
import type { CommandDisplayContext } from "../../../workbench/thread/command-matchers/types";
import type { WorkbenchCommandPresentationContext } from "../../../workbench/thread/command-matchers/workbench-command-rendering";
import {
  getWorkbenchMcpShellWaitCommandItem, readWorkbenchShellWaitShellId, readWorkbenchShellWaitTarget, type WorkbenchShellWaitLink,
} from "../../../workbench/thread/command-matchers/workbench-mcp";
import { NO_YIELDED_SHELLS, type ThreadYieldedShells } from "../../../workbench/thread/thread-item-shell-queue";
import type { WorkbenchSubagentCommandTarget } from "../../../workbench/thread/command-matchers/workbench-cli";
import { countKnownCommandSummaryStats } from "../../../workbench/thread/command-matchers/helpers";
import { getWorkbenchSubagentCommandTargetKey } from "../../../workbench/thread/thread-subagents";
import { omitThreadReasoningStep, type ThreadReasoningStepReference } from "./thread-reasoning-display";
import { isThreadWebSearchPlaceholder } from "./thread-web-search-state";
import {
  findThreadSubagentWaitExchanges, groupThreadSubagentWaitRenderEntries,
  type ThreadSubagentWaitExchangeRole, type ThreadSubagentWaitRenderEntry, type ThreadSubagentWaitRenderGroup,
} from "./thread-subagent-wait-groups";
import {
  findThreadSubagentCoordinationSpans,
  readThreadSubagentCoordinationClaimAction,
  readThreadSubagentCoordinationCreate,
  readThreadSubagentCoordinationProof,
  readThreadSubagentCoordinationTargetAction,
  readThreadSubagentCoordinationOutgoingMessage,
  readThreadSubagentCoordinationQueueCheck,
  readThreadSubagentCoordinationWait,
  type ThreadSubagentCoordinationRole,
} from "./thread-subagent-coordination";
import { formatToolCallOutput } from "./format-thread-tool-call";

const TASK_TITLE_ALREADY_MATCHES_OUTPUT = "Task title already matches";

/**
 * `workbenchShell` marks a command derived from a wb shell call, which Workbench owns and the user can stop; such a call
 * may also be `expensive`, recording its slot wait as `queuedMs`, or yield after `yieldMs`, a finished one recording that
 * it did as `yielded`. `shellWait` marks a `shell_wait` drawn as the yielded command it collects.
 */
export type CommandItem = Extract<ThreadItem, { type: "commandExecution" }> & {
  expensive?: true;
  queuedMs?: number;
  shell?: CommandShell;
  shellWait?: WorkbenchShellWaitLink;
  workbenchShell?: true;
  yielded?: true;
  yieldMs?: number;
};
export type CommandSequenceItem = CommandItem | Extract<ThreadItem, { type: "mcpToolCall" | "dynamicToolCall" }>;
type UserMessageItem = Extract<ThreadItem, { type: "userMessage" }>;
export type IncomingAgentMessageItem = UserMessageItem | Extract<ThreadItem, { type: "functionCallOutput" }>;
/** A settled subagent wait, as a CLI command or a wb MCP call. */
export type SubagentWaitItem = CommandItem | Extract<ThreadItem, { type: "mcpToolCall" }>;
export interface IncomingAgentMessageRun {
  deliveryState: ReturnType<typeof getUserMessageDeliveryState>;
  items: IncomingAgentMessageItem[];
  messages: [WorkbenchAgentMessage, ...WorkbenchAgentMessage[]];
}
export type AgentCommentaryItem = Extract<ThreadItem, { type: "agentMessage" }>;
export type ContextCompactionItem = Extract<ThreadItem, { type: "contextCompaction" }>;
type FileOperationBlockItem = Extract<ThreadItem, { type: "fileChange" | "dynamicToolCall" | "mcpToolCall" }>;
/**
 * One group inside an activity run: a reasoning step, consecutive plain commands, consecutive file changes, web searches,
 * or a code-mode execution shown as its own step.
 */
export type ActivitySegment =
  | { kind: "reasoning"; item: Extract<ThreadItem, { type: "reasoning" }> }
  | { kind: "code"; item: Extract<ThreadItem, { type: "dynamicToolCall" }> }
  | { kind: "commands"; items: CommandSequenceItem[] }
  | { kind: "files"; items: FileOperationBlockItem[] }
  /** A wait on the clock (a sleep command or provider sleep item): a step of the run, drawn untinted like reasoning. */
  | { durationMs: number; item: CommandItem | Extract<ThreadItem, { type: "generic" }>; kind: "sleep" }
  | { kind: "webSearch"; items: Extract<ThreadItem, { type: "webSearch" }>[] };
export type ThreadRenderableBlock =
  /** The filing that left every reported checklist complete, shown with the incomplete filings before it that drew as rows. */
  | { earlier: Extract<ThreadItem, { type: "mcpToolCall" }>[]; kind: "proofOfWork"; items: [Extract<ThreadItem, { type: "mcpToolCall" }>] }
  /** `earlier`: this turn's proof-filing thread_state calls since the previous mode line, refused ones included. */
  | { earlier: Extract<ThreadItem, { type: "mcpToolCall" }>[]; kind: "modeSwitch"; items: [Extract<ThreadItem, { type: "mcpToolCall" }>]; mode: string }
  /** Consecutive work (reasoning, plain commands, file changes, searches) shown as one summary that expands into its steps. */
  | { kind: "activityRun"; items: ThreadItem[]; segments: ActivitySegment[] }
  /**
   * A card opening onto how it got there, as run steps: an arc start that succeeded after failed attempts and the work
   * between, a proposal after the arc-only steps leading into it, or a todo add or removal after the listing before it
   * (the last two with no failed attempts).
   */
  | { failedAttempts: number; history: ActivitySegment[]; items: ThreadItem[]; kind: "cardHistory"; success: ThreadRenderableBlock }
  /** Back-to-back cards of one family (Git arc, todo) stitched into one card, each half opening onto its own contents. */
  | { blocks: ThreadRenderableBlock[]; items: ThreadItem[]; kind: "cardSequence" }
  | { kind: "agentMessageSequence"; items: IncomingAgentMessageItem[]; state: "delivered" | "held" }
  /** Consecutive non-final agent messages, which share copy runs. */
  | { kind: "agentCommentarySequence"; items: AgentCommentaryItem[] }
  | {
    /** Existing render blocks absorbed by the priority two-way coordination disclosure. */
    blocks: ThreadRenderableBlock[];
    items: ThreadItem[];
    kind: "subagentCoordination";
  }
  | {
    /** Chronological waits and messages, which render as one wait row then one message group. */
    items: Array<SubagentWaitItem | IncomingAgentMessageItem>;
    kind: "subagentWaitExchange";
    messages: IncomingAgentMessageItem[];
    outcome: ThreadCommandExecutionOutcome;
    /** Every waited-for target, first-seen order. */
    targets: WorkbenchSubagentCommandTarget[];
    waits: SubagentWaitItem[];
  }
  | { kind: "commandSequence"; items: CommandSequenceItem[] }
  /** A call an active skill draws as its own card; `family` (skill and card name) decides which neighbours it stitches with. */
  | { family: string; items: [CommandSequenceItem]; kind: "skillMcpCard"; open: boolean }
  | { kind: "fileChangeSequence"; items: FileOperationBlockItem[] }
  | { kind: "reasoningSequence"; items: Extract<ThreadItem, { type: "reasoning" }>[] }
  | { kind: "userMessageSequence"; items: UserMessageItem[]; state: WorkbenchInputState["status"] }
  | { kind: "webSearchSequence"; items: Extract<ThreadItem, { type: "webSearch" }>[] }
  /** A Workbench compaction and the agent's work producing its handoff, which opens from the compaction line. */
  | { item: ContextCompactionItem; items: ThreadItem[]; kind: "contextCompaction"; work: ThreadRenderableBlock[] }
  | { kind: "item"; hasCapturedChildren?: boolean; item: Exclude<ThreadItem, { type: "commandExecution" | "fileChange" | "reasoning" }> };

export interface HiddenThreadItemIds {
  controlAgentMessages?: boolean;
  controlUserMessages?: boolean;
  dynamicToolCallIds?: ReadonlySet<string> | null;
  itemIds?: ReadonlySet<string> | null;
  /** Checklist families declared hidden, whose filings never draw. */
  proofOfWorkFamilies?: ReadonlySet<string> | null;
  reasoningStep?: ThreadReasoningStepReference | null;
  webSearchItemIds?: ReadonlySet<string> | null;
}

/**
 * Workbench compactions run as agent work after their item, in the same turn, until the turn stops for the fresh session.
 * Older native compactions carry no handoff and the turn's later work is ordinary, as is a failed compaction's.
 */
export function foldsCompactionWork(item: ContextCompactionItem) {
  return item.status === "inProgress" || (item.status === "completed" && item.handoff !== undefined);
}

export function getRenderableBlockItems(block: ThreadRenderableBlock): readonly ThreadItem[] {
  return block.kind === "item" ? [block.item] : block.items;
}

export function getRenderableBlockKey(block: ThreadRenderableBlock) {
  if (block.kind === "proofOfWork") return `proofOfWork:${block.items[0]?.id}`;
  return [block.kind, ...getRenderableBlockItems(block).map(item => item.id)].join(":");
}

export function reuseRenderableBlocks(
  previous: readonly ThreadRenderableBlock[],
  next: readonly ThreadRenderableBlock[],
): ThreadRenderableBlock[] {
  const previousByKey = new Map(previous.map(block => [getRenderableBlockKey(block), block]));
  return next.map(block => {
    const old = previousByKey.get(getRenderableBlockKey(block));
    if (!old || old.kind !== block.kind) return block;
    if (old.kind === "item" && block.kind === "item") {
      return old.item === block.item && old.hasCapturedChildren === block.hasCapturedChildren ? old : block;
    }
    const sameItems = (left: readonly ThreadItem[], right: readonly ThreadItem[]) => (
      left.length === right.length && left.every((item, index) => item === right[index])
    );
    return sameItems(getRenderableBlockItems(old), getRenderableBlockItems(block))
      && (!("earlier" in old) || !("earlier" in block) || sameItems(old.earlier, block.earlier))
      && (!("state" in old) || !("state" in block) || old.state === block.state)
      ? old : block;
  });
}

export function hasSameBlockTimeline(
  block: ThreadRenderableBlock,
  left: readonly WorkbenchThreadItemTimelineEntry[] | null | undefined,
  right: readonly WorkbenchThreadItemTimelineEntry[] | null | undefined,
) {
  if (left === right) return true;
  return getRenderableBlockItems(block).every(item => {
    const before = findWorkbenchThreadItemTimelineEntry(item.id, left);
    const after = findWorkbenchThreadItemTimelineEntry(item.id, right);
    return before === after || areDeeplyEqual(before, after);
  });
}

function isPatchRecoveryOutput(item: Extract<ThreadItem, { type: "functionCallOutput" }>) {
  const output = readWorkbenchToolOutput(item);
  return output?.namespace === "workbench" && output.name === "patch_recovery";
}

function isTranscriptHiddenScreenshot(item: ThreadItem) {
  if (item.type === "userMessage") return isAgentScreenshotSteerUserMessage(item) && isHiddenAgentScreenshotContent(item.content);
  if (item.type !== "functionCallOutput") return false;
  const output = readWorkbenchToolOutput(item);
  return output?.namespace === "workbench" && output.name === "screenshot" && Array.isArray(output.output)
    && isHiddenAgentScreenshotContent(output.output);
}

export function isHiddenCommandExecution(command: string) {
  if (/^report_intent(?:\s|$)/i.test(command.trim())) return true;
  const display = getThreadCommandDisplay({ command, commandActions: [], cwd: "" });
  return display.omitFromDisplay && !display.ownRow;
}

export function hasReasoningSteps(item: Extract<ThreadItem, { type: "reasoning" }>) {
  return item.summary.some(section => section.trim()) || item.content.some(section => section.trim());
}

/**
 * A provider-native tool call whose display is the shared command-summary grammar, so it groups with commands.
 * File operations own the file-change sequence, and the opencode execute wrapper owns captured children.
 */
function isNativeCommandToolCall(item: Extract<ThreadItem, { type: "dynamicToolCall" }>): boolean {
  return !isNativeFileOperation(item) && !(item.namespace === "opencode" && item.tool === "execute")
    && getNativeToolDisplay(item) !== null;
}

function isAlreadyMatchingTaskTitle(item: ThreadItem, fallbackCwd: string) {
  if (item.type === "commandExecution") {
    if (getThreadCommandExecutionOutcome(item.status, item.exitCode) !== "completed"
      || item.aggregatedOutput?.trim() !== TASK_TITLE_ALREADY_MATCHES_OUTPUT) return false;
    const display = getThreadCommandDisplay({
      command: item.command,
      commandActions: item.commandActions,
      cwd: item.cwd || fallbackCwd,
    });
    return isWorkbenchTaskTitleSetMatcherClaim(display.claimedBy);
  }
  if (item.type !== "mcpToolCall" || item.status !== "completed" || item.error
    || formatToolCallOutput({
      content: item.result?.content,
      fallback: item.result?.structuredContent ?? item.result?._meta,
    }).trim() !== TASK_TITLE_ALREADY_MATCHES_OUTPUT) return false;
  const route = getWorkbenchMcpCommandRoute({
    argumentsValue: item.arguments,
    server: item.server,
    tool: item.tool,
  });
  return route?.kind === "specialized" && route.operation.kind === "threadTitle";
}

/** A running filing, or one whose feedback still lists owed items, draws as a row; an expired result keeps its card. */
function proofOfWorkPlacement(item: Extract<ThreadItem, { type: "mcpToolCall" }>) {
  if (item.status !== "completed") return "row";
  const feedback = formatToolCallOutput({ content: item.result?.content, fallback: null });
  return readProofOfWorkCompletion(feedback) === "partial" ? "row" : "card";
}

/** Held input awaiting delivery (`pending`) or never delivered (`unsent`); null once delivered or for ordinary input. */
export function getUserMessageDeliveryState(item: UserMessageItem): "pending" | "unsent" | null {
  if (isWorkbenchPendingSteerUserMessage(item)) return "pending";
  const input = getWorkbenchInputState(item);
  if (
    (input?.kind === "steer" || (input?.kind === "optimistic" && input.placement === "steer"))
    && (input.status === "interrupted" || input.status === "failed")
  ) {
    return "unsent";
  }
  return null;
}

function readIncomingAgentMessageItem(item: ThreadItem): IncomingAgentMessageItem | null {
  return (item.type === "userMessage" || item.type === "functionCallOutput") && readWorkbenchAgentMessageItem(item) ? item : null;
}

function isHeldUserSteerBlock(block: ThreadRenderableBlock) {
  return (block.kind === "item" || block.kind === "userMessageSequence")
    && getRenderableBlockItems(block).some(item => item.type === "userMessage" && getUserMessageDeliveryState(item) !== null);
}

function getMergeableSteerState(item: UserMessageItem) {
  const input = getWorkbenchInputState(item);
  const isSteer = input?.kind === "steer"
    || (input?.kind === "optimistic" && input.placement === "steer");
  if (!isSteer
    || readWorkbenchAgentMessageInput(item.content)
    || isAgentScreenshotSteerUserMessage(item)) {
    return null;
  }

  const displayContent = unwrapWorkbenchSteerDisplayInput(item.content);
  // Merging joins texts, which would bury a steer's leading composer references mid-message.
  const first = displayContent[0];
  if (first?.type === "text" && readComposerReferenceMessage(first.text)) return null;
  return displayContent.length > 0
    && displayContent.every((part) => part.type === "text" && part.text_elements.length === 0)
    ? input.status
    : null;
}

/**
 * Each sender is its own channel within a group, so all of one sender's messages in one delivery state share a
 * bubble even when another sender's messages fall between them. Bubbles follow each sender's first message.
 */
export function groupIncomingAgentMessageRuns(items: readonly IncomingAgentMessageItem[]): IncomingAgentMessageRun[] {
  const runs = new Map<string, IncomingAgentMessageRun>();
  for (const item of items) {
    const message = readWorkbenchAgentMessageItem(item);
    if (!message) continue;
    const deliveryState = item.type === "userMessage" ? getUserMessageDeliveryState(item) : null;
    const key = `${deliveryState ?? "delivered"}\0${message.senderThreadId}`;
    const run = runs.get(key);
    if (run) {
      run.items.push(item);
      run.messages.push(message);
    } else {
      runs.set(key, { deliveryState, items: [item], messages: [message] });
    }
  }
  return [...runs.values()];
}

/** A block that is nothing but settled subagent waits, with what it waited for and how the last one ended. */
function readSettledSubagentWaits(block: ThreadRenderableBlock) {
  if (block.kind === "item" && block.item.type === "mcpToolCall") {
    const route = getWorkbenchMcpCommandRoute({ argumentsValue: block.item.arguments, server: block.item.server, tool: block.item.tool });
    if (route?.kind !== "specialized" || route.operation.kind !== "subagent") return null;
    const operation = route.operation.operation;
    const outcome = getThreadSubagentWaitMcpOutcome(block.item);
    return operation.action === "wait" && operation.targets.length && outcome !== "inProgress"
      ? { items: [block.item] as SubagentWaitItem[], outcome, targets: operation.targets } : null;
  }
  if (block.kind !== "commandSequence" || !block.items.length) return null;
  const items: SubagentWaitItem[] = [];
  const targets: WorkbenchSubagentCommandTarget[] = [];
  let outcome: ThreadCommandExecutionOutcome = "completed";
  for (const item of block.items) {
    if (item.type !== "commandExecution") return null;
    const display = getThreadCommandDisplay({ command: item.command, commandActions: item.commandActions, cwd: item.cwd, shell: item.shell });
    const command = parseWorkbenchSubagentCommand(display.unwrappedCommand, item.commandActions);
    outcome = getThreadCommandExecutionOutcome(item.status, item.exitCode);
    if (command?.action !== "wait" || !command.targets.length || outcome === "inProgress") return null;
    items.push(item);
    targets.push(...command.targets);
  }
  return { items, outcome, targets };
}

/** Settled waits ping-ponging with delivered messages read as one wait row and one message group. */
function foldSubagentWaitExchanges(blocks: ThreadRenderableBlock[]): ThreadRenderableBlock[] {
  const waits = blocks.map(readSettledSubagentWaits);
  const roles = blocks.map<ThreadSubagentWaitExchangeRole>((block, index) => waits[index] ? "wait"
    : block.kind === "agentMessageSequence" && block.state === "delivered" ? "messages" : "other");
  const spans = findThreadSubagentWaitExchanges(roles);
  if (!spans.length) return blocks;
  const folded: ThreadRenderableBlock[] = [];
  let cursor = 0;
  for (const { end, start } of spans) {
    folded.push(...blocks.slice(cursor, start));
    const exchange: Extract<ThreadRenderableBlock, { kind: "subagentWaitExchange" }> = {
      items: [], kind: "subagentWaitExchange", messages: [], outcome: "completed", targets: [], waits: [],
    };
    const targetKeys = new Set<string>();
    for (let index = start; index < end; index += 1) {
      const block = blocks[index]!;
      const wait = waits[index];
      if (wait) {
        exchange.waits.push(...wait.items);
        exchange.items.push(...wait.items);
        exchange.outcome = wait.outcome;
        for (const target of wait.targets) {
          const key = getWorkbenchSubagentCommandTargetKey(target);
          if (!targetKeys.has(key)) { targetKeys.add(key); exchange.targets.push(target); }
        }
      } else if (block.kind === "agentMessageSequence") {
        exchange.messages.push(...block.items);
        exchange.items.push(...block.items);
      }
    }
    folded.push(exchange);
    cursor = end;
  }
  folded.push(...blocks.slice(cursor));
  return folded;
}

function splitCoordinationCommandSequence(
  block: Extract<ThreadRenderableBlock, { kind: "commandSequence" }>,
): ThreadRenderableBlock[] {
  const segments = buildCommandSequenceRenderSegments({ items: block.items });
  if (!segments.some(segment => segment.kind === "message"
    || segment.kind === "subagentWait"
    || segment.kind === "subagentQueueCheck"
    || segment.kind === "subagent" && readThreadSubagentCoordinationCreate(segment.item)
    || segment.kind === "gitArc" && readThreadSubagentCoordinationClaimAction(segment.item)
    || segment.kind === "commands" && segment.items.every(item => readThreadSubagentCoordinationProof(item)))) return [block];
  return segments.map(segment => {
    if (segment.kind === "approval" || segment.kind === "commands") {
      return { items: segment.items, kind: "commandSequence" };
    }
    if (segment.kind === "subagentWait") {
      return { items: segment.group.entries.map(entry => entry.item), kind: "commandSequence" };
    }
    return { items: [segment.item], kind: "commandSequence" };
  });
}

function getCoordinationBlockRole(block: ThreadRenderableBlock): ThreadSubagentCoordinationRole | null {
  // thread_state filings outside mode switches draw as command rows, so a coordination filing arrives as a sequence of its own.
  if (block.kind === "commandSequence" && block.items.length && block.items.every(item => readThreadSubagentCoordinationProof(item))) {
    return { incoming: false, itemCount: 1, outgoing: false };
  }
  if (block.kind === "agentMessageSequence") {
    return block.state === "delivered" ? { incoming: true, itemCount: block.items.length, outgoing: false } : null;
  }
  if (block.kind === "subagentWaitExchange") {
    return { incoming: block.messages.length > 0, itemCount: block.items.length, outgoing: false };
  }
  if (block.kind === "commandSequence" && block.items.length) {
    const segments = buildCommandSequenceRenderSegments({ items: block.items });
    if (segments.length !== 1) return null;
    const [segment] = segments;
    if (segment?.kind === "message") return readThreadSubagentCoordinationOutgoingMessage(segment.item)
      ? { incoming: false, itemCount: 1, outgoing: true }
      : null;
    if (segment?.kind === "subagentWait") return {
      incoming: false,
      itemCount: segment.group.entries.length,
      outgoing: false,
    };
    if (segment?.kind === "subagentQueueCheck") {
      return { incoming: false, itemCount: 1, outgoing: false };
    }
    if (segment?.kind === "gitArc") return readThreadSubagentCoordinationClaimAction(segment.item)
      ? { incoming: false, itemCount: 1, outgoing: false }
      : null;
    if (segment?.kind === "subagent") {
      return readThreadSubagentCoordinationCreate(segment.item) || readThreadSubagentCoordinationTargetAction(segment.item)
        ? { incoming: false, itemCount: 1, outgoing: false }
        : null;
    }
    return null;
  }
  if (block.kind !== "item") return null;
  if (readThreadSubagentCoordinationOutgoingMessage(block.item)) return { incoming: false, itemCount: 1, outgoing: true };
  if (readThreadSubagentCoordinationClaimAction(block.item)) return { incoming: false, itemCount: 1, outgoing: false };
  if (readThreadSubagentCoordinationCreate(block.item)) return { incoming: false, itemCount: 1, outgoing: false };
  if (readThreadSubagentCoordinationTargetAction(block.item)) return { incoming: false, itemCount: 1, outgoing: false };
  if (readThreadSubagentCoordinationQueueCheck(block.item)) return { incoming: false, itemCount: 1, outgoing: false };
  return readThreadSubagentCoordinationWait(block.item)
    ? { incoming: false, itemCount: 1, outgoing: false }
    : null;
}

function coalesceCommandSequences(blocks: ThreadRenderableBlock[]) {
  const coalesced: ThreadRenderableBlock[] = [];
  for (const block of blocks) {
    const previous = coalesced.at(-1);
    if (previous?.kind === "commandSequence" && block.kind === "commandSequence") {
      coalesced[coalesced.length - 1] = {
        items: [...previous.items, ...block.items],
        kind: "commandSequence",
      };
    } else {
      coalesced.push(block);
    }
  }
  return coalesced;
}

/** Preserve existing folds, then replace qualifying activity with one higher-priority coordination block. */
function foldSubagentCoordination(blocks: ThreadRenderableBlock[]): ThreadRenderableBlock[] {
  const expanded = blocks.flatMap(block => block.kind === "commandSequence"
    ? splitCoordinationCommandSequence(block)
    : [block]);
  const spans = findThreadSubagentCoordinationSpans(expanded.map(getCoordinationBlockRole));
  if (!spans.length) return blocks;
  const folded: ThreadRenderableBlock[] = [];
  let cursor = 0;
  for (const { end, start } of spans) {
    folded.push(...expanded.slice(cursor, start));
    const coordinationBlocks = expanded.slice(start, end);
    folded.push({
      blocks: coordinationBlocks,
      items: coordinationBlocks.flatMap(block => getRenderableBlockItems(block)),
      kind: "subagentCoordination",
    });
    cursor = end;
  }
  folded.push(...expanded.slice(cursor));
  return coalesceCommandSequences(folded);
}

/** The block a call an active skill presents claims: its own card, nothing when hidden, or null for an ordinary step. */
function readSkillMcpPlacement(item: CommandSequenceItem, display: ThreadCommandSummaryDisplay | null): ThreadRenderableBlock | "hidden" | null {
  const skill = display?.skillMcp;
  if (!skill) return null;
  if (skill.display === "hidden") return "hidden";
  if (skill.display === "step") return null;
  return { family: `${skill.skillPath}\0${skill.display.card}`, items: [item], kind: "skillMcpCard", open: skill.display.open === true };
}

/** Only `wb mcp call` commands can be skill-presented, so other commands skip the matcher pass. */
const WB_MCP_CALL_COMMAND = /\bwb(?:\.cmd)?\s+mcp\s+call\b/iu;

export function buildRenderableBlocks(
  items: ThreadItem[], hidden: HiddenThreadItemIds = {}, fallbackCwd = ".", yieldedShells: ThreadYieldedShells = NO_YIELDED_SHELLS,
  /** Matcher context, so blocks place skill-presented calls exactly as their rows describe them. */
  context: WorkbenchCommandPresentationContext & Pick<CommandDisplayContext, "projectRootPath" | "workspaceRoots"> = {},
): ThreadRenderableBlock[] {
  const blocks: ThreadRenderableBlock[] = [];
  const capturedGroups = new Set(items.flatMap(item =>
    item.type === "mcpToolCall" && item.server === "wb" && item.toolCallGroupId ? [item.toolCallGroupId] : []));
  // A `shell_wait` names the yielded shell it collects by that shell's item id; live yielded shells name commands out of view.
  const shellCalls = new Map(items.flatMap(item =>
    item.type === "mcpToolCall" && item.tool === "shell" ? [[item.id, item] as const] : []));
  let pending: Extract<ThreadRenderableBlock, { kind: "commandSequence" | "fileChangeSequence" | "reasoningSequence" | "webSearchSequence" }> | null = null;
  const flush = () => { if (pending) blocks.push(pending); pending = null; };
  const commands = (item: CommandSequenceItem) => {
    if (pending?.kind !== "commandSequence") { flush(); pending = { kind: "commandSequence", items: [] }; }
    pending.items.push(item);
  };
  const narrativeKeys = new Set<string>();
  const heldAgentMessages: IncomingAgentMessageItem[] = [];
  let incompleteProofs: Extract<ThreadItem, { type: "mcpToolCall" }>[] = [];
  let stateProofs: Extract<ThreadItem, { type: "mcpToolCall" }>[] = [];
  let compacted = false;
  for (const item of items) {
    if (item.type === "plan") continue;
    if (hidden.itemIds?.has(item.id)) continue;
    // Patch recovery context is for the agent; the user already sees the failed patch it explains.
    if (item.type === "functionCallOutput" && isPatchRecoveryOutput(item)) continue;
    // Screenshots the agent sent itself are for the agent; they never render, so they never split the work around them.
    if (isTranscriptHiddenScreenshot(item)) continue;
    if (isAlreadyMatchingTaskTitle(item, fallbackCwd)) continue;
    if (item.type === "userMessage" && !unwrapWorkbenchSteerDisplayInput(item.content).length) continue;
    const text = item.type === "agentMessage" ? item.text
      : item.type === "reasoning" ? [...item.summary, ...item.content].join("\n") : null;
    const normalized = text?.replace(/\s+/gu, " ").replace(/[^\p{L}\p{N}\s#`./:-]+/gu, "").trim().toLowerCase();
    const key = normalized && normalized.length >= 40 ? normalized.slice(0, 120) : null;
    if (compacted && key && getWorkbenchThreadItemIdentityKind(item) === "provisional" && narrativeKeys.has(key)) continue;
    if (key) narrativeKeys.add(key);
    if (item.type === "contextCompaction") compacted = true;
    if (item.type === "agentMessage" && (!isVisibleWorkbenchAgentMessageText(item.text) || hidden.controlAgentMessages)) continue;
    const incoming = readIncomingAgentMessageItem(item);
    if (incoming) {
      flush();
      if (incoming.type === "userMessage" && getUserMessageDeliveryState(incoming) !== null) {
        heldAgentMessages.push(incoming);
        continue;
      }
      const previous = blocks.at(-1);
      if (previous?.kind === "agentMessageSequence" && previous.state === "delivered") previous.items.push(incoming);
      else blocks.push({ items: [incoming], kind: "agentMessageSequence", state: "delivered" });
      continue;
    }
    if (item.type === "userMessage") {
      const steerState = getMergeableSteerState(item);
      if (steerState) {
        flush();
        const previous = blocks.at(-1);
        if (previous?.kind === "userMessageSequence" && previous.state === steerState) {
          previous.items.push(item);
        } else if (previous?.kind === "item"
          && previous.item.type === "userMessage"
          && getMergeableSteerState(previous.item) === steerState) {
          blocks[blocks.length - 1] = {
            items: [previous.item, item],
            kind: "userMessageSequence",
            state: steerState,
          };
        } else {
          blocks.push({ item, kind: "item" });
        }
        continue;
      }
    }
    if (isUnstartedToolCall(item)) continue;
    const stateCall = item.type === "mcpToolCall" ? readThreadStateCall(item) : null;
    if (item.type === "mcpToolCall" && stateCall) {
      const filesProofs = Boolean(readFiledProofs(item));
      if (stateCall.settled && !stateCall.applied) {
        if (filesProofs) stateProofs.push(item);
        continue;
      }
      if (stateCall.applied && stateCall.state.mode) {
        flush();
        blocks.push({ earlier: stateProofs, items: [item], kind: "modeSwitch", mode: stateCall.state.mode });
        stateProofs = [];
        continue;
      }
      if (filesProofs) stateProofs.push(item);
    }
    const submission = item.type === "mcpToolCall" ? readProofOfWorkSubmission(item) : null;
    if (item.type === "mcpToolCall" && submission) {
      const families = [...Object.keys(submission.proofs ?? {}), ...submission.notApplicable ?? []].map(proofFamily);
      if (families.every(family => hidden.proofOfWorkFamilies?.has(family))) continue;
      if (proofOfWorkPlacement(item) === "card") {
        flush();
        blocks.push({ earlier: incompleteProofs, kind: "proofOfWork", items: [item] });
        incompleteProofs = [];
        continue;
      }
      incompleteProofs.push(item);
    }
    const mode = item.type === "mcpToolCall" ? readModeEntered(item) : null;
    if (item.type === "mcpToolCall" && mode) {
      flush();
      blocks.push({ earlier: [], items: [item], kind: "modeSwitch", mode });
      continue;
    }
    if (item.type === "commandExecution") {
      if (isHiddenCommandExecution(item.command)) continue;
      const placement = context.skillMcpMatchers && WB_MCP_CALL_COMMAND.test(item.command)
        ? readSkillMcpPlacement(item, getThreadCommandDisplay({
          command: item.command, commandActions: item.commandActions, cwd: item.cwd, projectRootPath: context.projectRootPath,
          skillMcpMatchers: context.skillMcpMatchers, workspaceRoots: context.workspaceRoots,
        }))
        : null;
      if (placement === "hidden") continue;
      if (placement) { flush(); blocks.push(placement); continue; }
      commands(item);
      continue;
    }
    if (item.type === "mcpToolCall" && !isNativeFileOperation(item)) {
      const shell = getWorkbenchMcpShellCommandItem(item, fallbackCwd);
      if (shell) { if (!isHiddenCommandExecution(shell.command)) commands(shell); continue; }
      const shellId = readWorkbenchShellWaitShellId(item) ?? "";
      const waitedCommand = readWorkbenchShellWaitTarget(item, {
        fallbackCwd, liveCommand: yieldedShells.get(shellId), shellRow: shellCalls.get(shellId),
      });
      if (waitedCommand) {
        if (!isHiddenCommandExecution(waitedCommand.command)) commands(getWorkbenchMcpShellWaitCommandItem(item, waitedCommand));
        continue;
      }
      const route = getWorkbenchMcpCommandRoute({ argumentsValue: item.arguments, context, item, server: item.server, tool: item.tool });
      const placement = readSkillMcpPlacement(item, getWorkbenchCommandRouteSummaryDisplay(route));
      if (placement === "hidden") continue;
      if (placement) { flush(); blocks.push(placement); continue; }
      if (route?.kind === "simple" && route.rendering.result.omitFromDisplay) continue;
      if (route?.kind === "simple") { commands(item); continue; }
      if (route?.kind === "specialized" && isRunStepMcpOperation(route.operation)) { commands(item); continue; }
    }
    if (item.type === "reasoning") {
      const visible = omitThreadReasoningStep(item, hidden.reasoningStep);
      if (!visible || !hasReasoningSteps(visible)) continue;
      if (pending?.kind !== "reasoningSequence") { flush(); pending = { kind: "reasoningSequence", items: [] }; }
      pending.items.push(visible);
      continue;
    }
    if (item.type === "dynamicToolCall" && hidden.dynamicToolCallIds?.has(item.id)) {
      flush();
      continue;
    }
    if (item.type === "fileChange" || isNativeFileOperation(item)) {
      if (item.type !== "fileChange" && item.status === "inProgress" && !getNativeFileChanges(item).length) continue;
      if (pending?.kind !== "fileChangeSequence") { flush(); pending = { kind: "fileChangeSequence", items: [] }; }
      pending.items.push(item);
      continue;
    }
    if (item.type === "dynamicToolCall" && isNativeCommandToolCall(item)) {
      commands(item);
      continue;
    }
    if (item.type === "webSearch") {
      if (pending?.kind !== "webSearchSequence") flush();
      if (hidden.webSearchItemIds?.has(item.id) || isThreadWebSearchPlaceholder(item)) continue;
      if (pending?.kind !== "webSearchSequence") pending = { kind: "webSearchSequence", items: [] };
      pending.items.push(item);
      continue;
    }
    flush();
    if (item.type === "agentMessage" && item.phase !== "final_answer") {
      const previous = blocks.at(-1);
      if (previous?.kind === "agentCommentarySequence") previous.items.push(item);
      else blocks.push({ items: [item], kind: "agentCommentarySequence" });
      continue;
    }
    blocks.push({ kind: "item", item, ...(item.type === "dynamicToolCall" && item.namespace === "opencode"
      && item.tool === "execute" && item.toolCallGroupId && capturedGroups.has(item.toolCallGroupId)
      ? { hasCapturedChildren: true } : {}) });
  }
  flush();
  if (heldAgentMessages.length) {
    // Held agent messages sit together directly above the user's own held steers.
    const heldBlock: ThreadRenderableBlock = { items: heldAgentMessages, kind: "agentMessageSequence", state: "held" };
    const firstHeldSteer = blocks.findIndex(isHeldUserSteerBlock);
    blocks.splice(firstHeldSteer < 0 ? blocks.length : firstHeldSteer, 0, heldBlock);
  }
  return foldSubagentCoordination(foldSubagentWaitExchanges(blocks));
}

type CommandContext = {
  /** Items that requested approval keep their own summary line, so the approval glyph stays visible. */
  approvalItemIds?: { has(itemId: string): boolean };
  knownSkills?: WorkbenchSkillSummary[];
  projectRootPath?: string;
  skillMcpMatchers?: CommandDisplayContext["skillMcpMatchers"];
  workspaceRoots?: readonly WorkspaceFileLinkRoot[];
};

export type CommandSequenceRenderSegment =
  | { items: CommandSequenceItem[]; kind: "commands" }
  | { items: [CommandSequenceItem]; kind: "approval" }
  | { action: NonNullable<ReturnType<typeof getGitArcMatcherAction>>; item: CommandItem; kind: "gitArc" }
  | { item: CommandItem; kind: "message" }
  /** A command its dedicated renderer draws, which no grouped summary could name. */
  | { claimedBy: string | null; item: CommandItem; kind: "ownRow" }
  | { durationMs: number; item: CommandItem; kind: "sleep" }
  | { item: CommandItem; kind: "subagent" }
  | { item: CommandSequenceItem; kind: "subagentQueueCheck" }
  | { item: CommandItem; kind: "threadContext"; operation: WorkbenchThreadRecallOperation }
  | { group: ThreadSubagentWaitRenderGroup<CommandItem>; kind: "subagentWait" }
  | { item: CommandItem; kind: "threadStatus"; status: "blocked" | "completed" }
  | { item: CommandItem; kind: "threadTitle"; title: string };

/**
 * Arc reads, plans and edit sessions that are steps of the work around them; proposals and other lifecycle changes stay
 * their own cards.
 */
const RUN_STEP_GIT_ARC_ACTIONS: ReadonlySet<string> = new Set(["claims", "compare", "continue", "diff", "edit", "plan"]);

const RUN_STEP_OWN_ROWS = new Set(["workbench-cli.vis", "workbench-cli.web", "workbench-cli.html"]);

/** Dedicated rows that join the surrounding run as steps: arc reads, vis sessions, web and html calls, history recall and queue checks. */
export function isRunStepSegment(segment: CommandSequenceRenderSegment): segment is Extract<
  CommandSequenceRenderSegment, { kind: "gitArc" | "ownRow" | "subagentQueueCheck" | "threadContext" }
> {
  return segment.kind === "threadContext" || segment.kind === "subagentQueueCheck"
    || (segment.kind === "gitArc" && RUN_STEP_GIT_ARC_ACTIONS.has(segment.action))
    || (segment.kind === "ownRow" && RUN_STEP_OWN_ROWS.has(segment.claimedBy ?? ""));
}

/** The same rule for MCP calls, whose specialized routes would otherwise render as standalone items. */
function isRunStepMcpOperation(operation: WorkbenchSpecializedOperation) {
  return operation.kind === "threadRecall" || operation.kind === "vis" || operation.kind === "web" || operation.kind === "html"
    || (operation.kind === "gitArc" && RUN_STEP_GIT_ARC_ACTIONS.has(operation.operation.action));
}

export function buildCommandSequenceRenderSegments({ items, ...context }: CommandContext & { items: CommandSequenceItem[] }) {
  const segments: CommandSequenceRenderSegment[] = [];
  let commands: CommandSequenceItem[] = [];
  let waits: ThreadSubagentWaitRenderEntry<CommandItem>[] = [];
  const flushCommands = () => { if (commands.length) segments.push({ kind: "commands", items: commands }); commands = []; };
  const flushWaits = () => {
    segments.push(...groupThreadSubagentWaitRenderEntries(waits).map(group => ({ kind: "subagentWait" as const, group })));
    waits = [];
  };
  for (const item of items) {
    if (context.approvalItemIds?.has(item.id)) {
      flushCommands(); flushWaits(); segments.push({ kind: "approval", items: [item] }); continue;
    }
    if (item.type === "mcpToolCall") {
      flushWaits();
      if (readThreadSubagentCoordinationQueueCheck(item)) {
        flushCommands(); segments.push({ item, kind: "subagentQueueCheck" }); continue;
      }
      if (item.status !== "completed" || item.error) { flushCommands(); segments.push({ kind: "commands", items: [item] }); }
      else commands.push(item);
      continue;
    }
    if (item.type === "dynamicToolCall") {
      flushWaits();
      if (item.success === false || item.status !== "completed") {
        flushCommands();
        segments.push({ kind: "commands", items: [item] });
      } else {
        commands.push(item);
      }
      continue;
    }
    const outcome = getThreadCommandExecutionOutcome(item.status, item.exitCode);
    const display = getThreadCommandDisplay({ command: item.command, commandActions: item.commandActions, cwd: item.cwd, shell: item.shell, ...context });
    const sleepMs = parseSleepCommandMs(display.unwrappedCommand);
    if (sleepMs !== null) { flushCommands(); flushWaits(); segments.push({ durationMs: sleepMs, item, kind: "sleep" }); continue; }
    const title = isWorkbenchTaskTitleSetMatcherClaim(display.claimedBy) ? parseWorkbenchTaskTitleCommand(display.unwrappedCommand, item.commandActions) : null;
    const status = isWorkbenchTaskStatusMatcherClaim(display.claimedBy) ? parseWorkbenchTaskStatusCommand(display.unwrappedCommand, item.commandActions) : null;
    const recall = isThreadContextMatcherClaim(display.claimedBy) ? parseWorkbenchThreadRecallCommand(display.unwrappedCommand) : null;
    if (recall && (outcome === "completed" || outcome === "inProgress")) {
      flushCommands(); flushWaits(); segments.push({ kind: "threadContext", item, operation: recall }); continue;
    }
    if (title?.action === "set") { flushCommands(); flushWaits(); segments.push({ kind: "threadTitle", item, title: title.title }); continue; }
    if (status) {
      flushCommands(); flushWaits(); segments.push({ kind: "threadStatus", item, status: status.status }); continue;
    }
    const gitArcAction = getGitArcMatcherAction(display.claimedBy);
    if (gitArcAction) { flushCommands(); flushWaits(); segments.push({ action: gitArcAction, kind: "gitArc", item }); continue; }
    // A grouped label is built only from stats, so a dedicated row joins a group only when a stat names it.
    if (display.ownRow && !countKnownCommandSummaryStats(display.summaryStats)) {
      flushCommands(); flushWaits(); segments.push({ claimedBy: display.claimedBy ?? null, item, kind: "ownRow" }); continue;
    }
    const message = parseWorkbenchMessageCommand(display.unwrappedCommand, item.commandActions);
    if (message) { flushCommands(); flushWaits(); segments.push({ kind: "message", item }); continue; }
    if (readThreadSubagentCoordinationQueueCheck(item)) {
      flushCommands(); flushWaits(); segments.push({ item, kind: "subagentQueueCheck" }); continue;
    }
    const subagent = parseWorkbenchSubagentCommand(display.unwrappedCommand, item.commandActions);
    if (subagent?.action === "wait" && subagent.targets.length) {
      flushCommands();
      waits.push({ item, outcome, targetKeys: subagent.targets.map(getWorkbenchSubagentCommandTargetKey) });
      continue;
    }
    flushWaits();
    if (subagent) { flushCommands(); segments.push({ kind: "subagent", item }); continue; }
    if (outcome !== "completed") { flushCommands(); segments.push({ kind: "commands", items: [item] }); continue; }
    commands.push(item);
  }
  flushCommands(); flushWaits();
  return segments;
}

