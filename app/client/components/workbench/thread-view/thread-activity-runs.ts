/*
 * Exports:
 * - buildActivityRuns: fold consecutive reasoning, plain commands (Browse included), sleeps, file changes, web searches,
 *   code-mode executions, failed calls of retry cards, and subagent coordination (with delivered agent messages, except the
 *   parent's) into activity runs; screenshot steers a Browse step already shows fold away; every other block stays a boundary.
 * - RETRY_CARD_KINDS: cards whose failed calls are run steps, folded into the card when a success follows.
 * - RUN_SEGMENT_KINDS: every run step kind's merge, prose, tint and step-chrome rules, in one table.
 * - getSettledActivitySegments: a run's steps without the running ones, for its summary.
 * - getActivityRunPresentation: whether a run shows as a card or as its one step.
 * - getActivitySegmentItems: the items one run segment shows.
 * - getActivityStatusStep: the one step an activity card's status shows.
 * - pushActivitySegment: add one step to a segment list under the kind's merge rule.
 * - buildCardHistory: a card opening onto the runs and lone calls folded into it, as run steps.
 */
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { getAgentScreenshotSteerImages, isAgentScreenshotSteerUserMessage } from "workbench-shared/workbench/thread/thread-steer-markers";
import { matchThreadGenericItem } from "../../../workbench/thread/thread-generic-item-matchers";
import {
  getNativeFileChanges, getThreadMcpToolCallOutcome, getWorkbenchMcpCommandRoute, shouldUseWorkbenchMcpSpecializedRenderer,
  type WorkbenchSpecializedOperation,
} from "../../../workbench/thread/thread-command-matchers";
import { stitchFileOperationRows } from "./thread-file-change-stitching";
import {
  buildCommandSequenceRenderSegments,
  getRenderableBlockItems,
  isRunStepSegment,
  type ActivitySegment,
  type CommandSequenceItem,
  type ThreadRenderableBlock,
} from "./thread-render-blocks";
import { readWorkbenchAgentMessageItem } from "workbench-shared/workbench/thread/thread-agent-message";
import { isThreadSubagentCoordinationMessage, isThreadSubagentCoordinationStep } from "./thread-subagent-coordination";

type ActivityRunBlock = Extract<ThreadRenderableBlock, { kind: "activityRun" }>;

type CommandContext = Omit<Parameters<typeof buildCommandSequenceRenderSegments>[0], "items"> & {
  /** Screenshots Browse steps already show; steers carrying only these are duplicates. */
  browseScreenshotUrls?: ReadonlySet<string>;
  /** Show code-mode executions as steps even when their calls already show as their own steps. */
  codeDetails?: boolean;
  /** The shown thread's parent, whose messages never join runs. */
  parentThreadId?: string | null;
};

/** A run member that adds no visible step: a code-mode execution whose calls show as their own steps. */
interface HiddenMember { kind: "hidden"; item: ThreadItem }
type Piece = ActivitySegment | HiddenMember | ThreadRenderableBlock;

/**
 * Plain commands and run steps (arc reads, vis, recall, queue checks) join runs, as does subagent coordination; other
 * lifecycle commands (arc changes, promotes, titles, approvals) keep their own rows and end the run.
 */
function splitCommandBlock(block: Extract<ThreadRenderableBlock, { kind: "commandSequence" }>, context: CommandContext) {
  return buildCommandSequenceRenderSegments({ items: block.items, ...context }).map<Piece>(segment => {
    if (segment.kind === "commands") return { items: segment.items, kind: "commands" };
    if (isRunStepSegment(segment)) return { items: [segment.item], kind: "commands" };
    if (segment.kind === "sleep") return segment;
    if (segment.kind === "approval") return { items: segment.items, kind: "commandSequence" };
    if (segment.kind === "subagentWait") return { items: segment.group.entries.map(entry => entry.item), kind: "coordinationSteps" };
    if (isThreadSubagentCoordinationStep(segment.item)) return coordinationPiece(segment.item);
    return { items: [segment.item], kind: "commandSequence" };
  });
}

/** What was said joins the run as conversation; waits, stops and settles as plain coordination rows. */
function coordinationPiece(item: Extract<ThreadItem, { type: "commandExecution" | "mcpToolCall" }>): Piece {
  return isThreadSubagentCoordinationMessage(item) ? { items: [item], kind: "coordination" } : { items: [item], kind: "coordinationSteps" };
}

function isBrowseScreenshotDuplicate(block: ThreadRenderableBlock, urls: ReadonlySet<string> | undefined) {
  if (!urls?.size || block.kind !== "item" || block.item.type !== "userMessage" || !isAgentScreenshotSteerUserMessage(block.item)) return false;
  const images = getAgentScreenshotSteerImages(block.item);
  return images.length > 0 && images.every(image => urls.has(image.url));
}

/** OpenCode code mode runs JavaScript whose tool calls are recorded as their own items; the execution itself is a run step. */
function toCodeModePiece(block: Extract<ThreadRenderableBlock, { kind: "item" }>, context: CommandContext): Piece | null {
  const item = block.item;
  if (item.type !== "dynamicToolCall" || item.namespace !== "opencode" || item.tool !== "execute") return null;
  const failed = item.status === "failed" || item.success === false;
  return block.hasCapturedChildren && !failed && !context.codeDetails ? { item, kind: "hidden" } : { item, kind: "code" };
}

/**
 * Cards whose failed calls are plain run steps, folded into the card's history when a success follows; each card opens onto
 * that history (`ThreadCardHistoryContext`), or folded failures would vanish.
 */
export const RETRY_CARD_KINDS: ReadonlySet<WorkbenchSpecializedOperation["kind"]> = new Set(["mcpEditSubscription"]);

function isFailedCardCall(item: Extract<ThreadItem, { type: "mcpToolCall" }>) {
  if (getThreadMcpToolCallOutcome(item) !== "failed") return false;
  const route = getWorkbenchMcpCommandRoute({ argumentsValue: item.arguments, server: item.server, tool: item.tool });
  return route?.kind === "specialized" && RETRY_CARD_KINDS.has(route.operation.kind)
    && !shouldUseWorkbenchMcpSpecializedRenderer(route, true);
}

/** A provider's sleep item is the same run step as a sleep command. */
function toSleepPiece(block: Extract<ThreadRenderableBlock, { kind: "item" }>): Piece | null {
  if (block.item.type !== "generic") return null;
  const match = matchThreadGenericItem(block.item);
  return match?.kind === "sleep" ? { durationMs: match.durationMs, item: block.item, kind: "sleep" } : null;
}

function toPieces(block: ThreadRenderableBlock, context: CommandContext): Piece[] {
  switch (block.kind) {
    case "reasoningSequence": return block.items.map(item => ({ item, kind: "reasoning" as const }));
    case "fileChangeSequence": return [{ items: block.items, kind: "files" }];
    case "webSearchSequence": return [{ items: block.items, kind: "webSearch" }];
    case "commandSequence": return splitCommandBlock(block, context);
    case "agentMessageSequence": return toIncomingPieces(block, context.parentThreadId ?? null);
    case "item": {
      const { item } = block;
      if (item.type === "mcpToolCall" && isFailedCardCall(item)) return [{ items: [item], kind: "commands" }];
      return [toCodeModePiece(block, context) ?? toSleepPiece(block)
        ?? (item.type === "mcpToolCall" && isThreadSubagentCoordinationStep(item) ? coordinationPiece(item) : block)];
    }
    default: return [block];
  }
}

type IncomingBlock = Extract<ThreadRenderableBlock, { kind: "agentMessageSequence" }>;

/**
 * Delivered agent messages are coordination, joining or opening a run. The parent's messages are the user's voice, so
 * each stretch of them is its own block, shown like steers; MCP server events and other held messages stay grouped blocks.
 */
function toIncomingPieces(block: IncomingBlock, parentThreadId: string | null): Piece[] {
  const fromParent = (item: IncomingBlock["items"][number]) => parentThreadId !== null
    && readWorkbenchAgentMessageItem(item)?.senderThreadId === parentThreadId;
  const stretches: IncomingBlock[] = [];
  for (const item of block.items) {
    const parent = fromParent(item);
    const last = stretches.at(-1);
    if (last && (last.fromParent === true) === parent) last.items.push(item);
    else stretches.push({ items: [item], kind: "agentMessageSequence", state: block.state, ...parent ? { fromParent: true as const } : {} });
  }
  return stretches.map(stretch => stretch.fromParent || stretch.state !== "delivered" ? stretch : toCoordinationPiece(stretch));
}

function toCoordinationPiece(block: IncomingBlock): Piece {
  const coordinating = block.items.every(item => {
    const message = readWorkbenchAgentMessageItem(item);
    return message !== null && !message.senderServer;
  });
  return coordinating ? { items: block.items, kind: "coordination" } : block;
}

function isRunPiece(piece: Piece): piece is ActivitySegment | HiddenMember {
  return piece.kind === "hidden" || Object.hasOwn(RUN_SEGMENT_KINDS, piece.kind);
}

/**
 * Every run step kind in one place. `merges`: adjacent pieces of the kind share one segment (commands one group, file
 * changes one list, searches one row). `tinted`: the segment sits in a tinted group whose rows are steps. `prose`: it
 * reads like the agent's own words (reasoning, sleeps), so it gets breathing room where action groups sit tight.
 * `stepRows`: untinted, but its rows still draw as steps (as every tinted group's do). A new kind adds its entry here
 * and its renderer in the run.
 */
export const RUN_SEGMENT_KINDS: {
  readonly [Kind in ActivitySegment["kind"]]: {
    /** Draws its own step frames, so it lines up with tinted groups instead of with their text. */
    readonly framed?: boolean; readonly merges: boolean; readonly prose: boolean; readonly stepRows?: boolean; readonly tinted: boolean;
  };
} = {
  code: { merges: false, prose: false, tinted: true },
  commands: { merges: true, prose: false, tinted: true },
  coordination: { framed: true, merges: true, prose: false, tinted: false },
  coordinationSteps: { merges: true, prose: false, stepRows: true, tinted: false },
  files: { merges: true, prose: false, tinted: false },
  reasoning: { merges: false, prose: true, tinted: false },
  sleep: { merges: false, prose: true, tinted: false },
  webSearch: { merges: true, prose: false, tinted: false },
};

function isRunning(item: ThreadItem) {
  return "status" in item && item.status === "inProgress";
}

/** The run's steps without the ones still running, for a summary that counts only what has happened. */
export function getSettledActivitySegments(segments: readonly ActivitySegment[]): ActivitySegment[] {
  return segments.flatMap((segment): ActivitySegment[] => {
    if (!("items" in segment)) return isRunning(segment.item) ? [] : [segment];
    const items = segment.items.filter(item => !isRunning(item));
    return items.length ? [{ ...segment, items } as ActivitySegment] : [];
  });
}

/**
 * File operations on one path stitch into one row (a retried edit is one step), so files count by path; a command
 * counts the rows it shows (a Browse call lifts one per BrowseMD step).
 */
function countVisibleSteps(segments: readonly ActivitySegment[], commandRows: (item: ThreadItem) => number) {
  return segments.reduce((count, segment) => count + (segment.kind === "files"
    ? new Set(segment.items.flatMap(item => item.type === "fileChange"
      ? item.changes.map(change => change.path)
      : getNativeFileChanges(item).map(({ change }) => change.path))).size
    : segment.kind === "commands" ? segment.items.reduce((rows, item) => rows + commandRows(item), 0)
      : getActivitySegmentItems(segment).length), 0);
}

/**
 * A run is a card summarising several steps. Settled with one step it is just that step. A lone reasoning, sleep,
 * command or wait/stop/settle step shows its own progress, so it stays bare even while live: one row from start to
 * finish, until a second step joins it.
 */
export function getActivityRunPresentation(
  segments: readonly ActivitySegment[], live: boolean, commandRows: (item: ThreadItem) => number = () => 1,
): "bare" | "card" {
  if (countVisibleSteps(segments, commandRows) !== 1) return "card";
  const kind = segments[0]?.kind;
  return !live || kind === "reasoning" || kind === "sleep" || kind === "commands" || kind === "coordinationSteps" ? "bare" : "card";
}

type FileStepItem = Extract<ActivitySegment, { kind: "files" }>["items"][number];

/** One item's step as a segment of its own kind; a file edit keeps every edit stitched into its row. */
function narrowSegment(segment: ActivitySegment, item: ThreadItem): ActivitySegment {
  if (segment.kind === "files") {
    const rows = stitchFileOperationRows(segment.items).flatMap<FileStepItem[]>(group => group.kind === "native"
      ? group.rows.map(row => row.pieces.map(piece => piece.item))
      : group.rows.map(row => row.pieces.map(piece => piece.item)));
    const row = rows.find(candidate => candidate.some(piece => piece === item));
    return { ...segment, items: row ? [...new Set(row)] : segment.items.filter(candidate => candidate === item) };
  }
  // The item came from this segment's list, so it has the list's item type.
  return "items" in segment ? { ...segment, items: [item] } as ActivitySegment : segment;
}

/**
 * The step an activity card's status shows: the newest one actually running, else the newest that happened. A call
 * still waiting in a queue has not started, so it is neither.
 */
export function getActivityStatusStep(
  segments: readonly ActivitySegment[], isQueued: (itemId: string) => boolean,
): ActivitySegment | null {
  const steps = segments.flatMap(segment => getActivitySegmentItems(segment).map(item => ({ item, segment })));
  const running = steps.findLast(({ item }) => isRunning(item) && !isQueued(item.id));
  const shown = running ?? steps.findLast(({ item }) => !isRunning(item));
  return shown ? narrowSegment(shown.segment, shown.item) : null;
}

export function getActivitySegmentItems(segment: ActivitySegment): ThreadItem[] {
  return "items" in segment ? segment.items : [segment.item];
}

export function buildActivityRuns(blocks: readonly ThreadRenderableBlock[], context: CommandContext = {}): ThreadRenderableBlock[] {
  const result: ThreadRenderableBlock[] = [];
  let run: ActivityRunBlock | null = null;
  const visible = blocks.filter(block => !isBrowseScreenshotDuplicate(block, context.browseScreenshotUrls));
  for (const piece of visible.flatMap(block => toPieces(block, context))) {
    if (!isRunPiece(piece)) {
      run = null;
      result.push(piece);
      continue;
    }
    if (!run) {
      run = { items: [], kind: "activityRun", segments: [] };
      result.push(run);
    }
    if (piece.kind === "hidden") {
      run.items.push(piece.item);
      continue;
    }
    pushActivitySegment(run.segments, piece);
    run.items.push(...getActivitySegmentItems(piece));
  }
  // A run holding only hidden members has nothing to show.
  return result.filter(block => block.kind !== "activityRun" || block.segments.length > 0);
}

type ListSegment = Extract<ActivitySegment, { items: readonly unknown[] }>;

/** The card `success` opening onto `span` (runs and lone calls before it) as run steps. */
export function buildCardHistory(
  span: ReadonlyArray<ActivityRunBlock | CommandSequenceItem>, success: ThreadRenderableBlock, failedAttempts: number,
): Extract<ThreadRenderableBlock, { kind: "cardHistory" }> {
  const history: ActivitySegment[] = [];
  const items: ThreadItem[] = [];
  for (const entry of span) {
    if ("segments" in entry) {
      for (const segment of entry.segments) pushActivitySegment(history, segment);
      items.push(...entry.items);
      continue;
    }
    pushActivitySegment(history, { items: [entry], kind: "commands" });
    items.push(entry);
  }
  return { failedAttempts, history, items: [...items, ...getRenderableBlockItems(success)], kind: "cardHistory", success };
}

/** Add one step, joining the last segment when its kind merges; the segments own their lists. */
export function pushActivitySegment(segments: ActivitySegment[], segment: ActivitySegment) {
  if (!appendToPrevious(segments.at(-1), segment)) segments.push(copySegment(segment));
}

function appendToPrevious(previous: ActivitySegment | undefined, piece: ActivitySegment) {
  if (!previous || previous.kind !== piece.kind || !RUN_SEGMENT_KINDS[piece.kind].merges || !("items" in previous) || !("items" in piece)) return false;
  // Same kind, so the item lists hold the same item type.
  // dxlint-ignore es-no-unnecessary-type-assertion -- tsc needs it, dxlint #779
  (previous.items as ListSegment["items"][number][]).push(...piece.items);
  return true;
}

/** Runs own their segments' lists, so merging never mutates a block's. */
function copySegment(segment: ActivitySegment): ActivitySegment {
  return "items" in segment ? { ...segment, items: [...segment.items] } as ActivitySegment : segment;
}
