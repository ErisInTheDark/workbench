/*
 * Exports:
 * - foldGitArcHistories: fold failed arc starts, waits or continues (with the work between) into the start that finally
 *   succeeded, failed restacks and restack checks into the restack that succeeded and failed proposals into the proposal that succeeded, then
 *   fold the arc-only review steps leading into a completed proposal into it.
 * - isGitArcCall: a block that is one Git arc call, drawn as one Git arc card.
 */
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { readGitArcMcpResult } from "workbench-shared/workbench/git/git-arc-mcp-result";
import {
  getGitArcMatcherAction, getThreadCommandDisplay, getThreadCommandExecutionOutcome, getThreadMcpToolCallOutcome,
  getWorkbenchMcpCommandRoute, isGitArcWaitMatcherClaim, parseGitArcCommand, type GitArcCommandAction,
} from "../../../workbench/thread/thread-command-matchers";
import { buildCardHistory, pushActivitySegment } from "./thread-activity-runs";
import {
  getRenderableBlockItems, type CommandItem, type CommandSequenceItem, type ThreadRenderableBlock,
} from "./thread-render-blocks";

type ActivityRunBlock = Extract<ThreadRenderableBlock, { kind: "activityRun" }>;
/** A wait starts its plan once sibling claims clear, so it is a start attempt too. */
type ArcCallAction = GitArcCommandAction | "wait";
/** `check`: a restack dry run, which only reports what the restack would do. */
type ArcCall = { action: ArcCallAction; check: boolean; item: CommandSequenceItem; outcome: "completed" | "failed" | "other" };

type RetryFamily = "propose" | "restack" | "start";
/**
 * Calls an agent retries until one works; failures fold only into a later success of their own family. Continues are run
 * steps, never cards of their own, so a failed continue opens a start retry that only a start completes.
 */
const RETRY_FAMILIES: ReadonlyMap<ArcCallAction, RetryFamily> = new Map([
  ["continue", "start"], ["planStart", "start"], ["propose", "propose"], ["restack", "restack"], ["start", "start"], ["wait", "start"],
]);
/** Reads an agent makes while working out why its attempt failed; they change nothing, so they fold into the retry. */
const READS: ReadonlySet<ArcCallAction> = new Set(["status", "scope"]);

/** One Git arc call; an interrupted or running call has no settled outcome. */
function readArcItem(item: ThreadItem): ArcCall | null {
  if (item.type === "mcpToolCall") {
    const route = getWorkbenchMcpCommandRoute({ argumentsValue: item.arguments, server: item.server, tool: item.tool });
    if (route?.kind !== "specialized" || (route.operation.kind !== "gitArc" && route.operation.kind !== "gitArcWait")) return null;
    const typed = readGitArcMcpResult(item.result?.structuredContent ?? null);
    const result = typed?.kind === "valid" ? typed.result : null;
    const base = getThreadMcpToolCallOutcome(item);
    const outcome = result?.kind === "interruptedBySteer" || base === "inProgress" ? "other"
      : result?.kind === "failure" || typed?.kind === "invalid" || base === "failed" ? "failed" : "completed";
    if (route.operation.kind === "gitArcWait") return { action: "wait", check: false, item, outcome };
    const { action, dryRun } = route.operation.operation;
    return { action, check: action === "restack" && dryRun === true, item, outcome };
  }
  if (item.type !== "commandExecution") return null;
  // Every command item can carry the shell it ran in; plain canonical items simply have none.
  const { shell }: CommandItem = item;
  const display = getThreadCommandDisplay({ command: item.command, commandActions: item.commandActions, cwd: item.cwd, shell });
  const action = isGitArcWaitMatcherClaim(display.claimedBy) ? "wait" : getGitArcMatcherAction(display.claimedBy);
  if (!action) return null;
  const outcome = getThreadCommandExecutionOutcome(item.status, item.exitCode);
  const check = action === "restack" && parseGitArcCommand(display.unwrappedCommand)?.dryRun === true;
  return { action, check, item, outcome: outcome === "completed" ? "completed" : outcome === "failed" || outcome === "timedOut" ? "failed" : "other" };
}

/** One Git arc call standing alone as a block. */
function readArcCall(block: ThreadRenderableBlock): ArcCall | null {
  if (block.kind === "item") return block.item.type === "mcpToolCall" ? readArcItem(block.item) : null;
  return block.kind === "commandSequence" && block.items.length === 1 ? readArcItem(block.items[0]) : null;
}

/** A standalone retryable call and the retry family it belongs to. */
function readRetryAttempt(block: ThreadRenderableBlock) {
  const call = readArcCall(block);
  const family = call ? RETRY_FAMILIES.get(call.action) : undefined;
  return call && family ? { check: call.check, family, outcome: call.outcome } : null;
}

/** A restack check that completed: the restack it checked folds it in, or it holds the failures before it itself. */
function isCompletedCheck(block: ThreadRenderableBlock) {
  const attempt = readRetryAttempt(block);
  return Boolean(attempt?.check && attempt.outcome === "completed");
}

/** The family a standalone failed attempt or completed check opens a retry for. */
function openedFamily(block: ThreadRenderableBlock) {
  const attempt = readRetryAttempt(block);
  return attempt?.outcome === "failed" || isCompletedCheck(block) ? attempt?.family ?? null : null;
}

/** A failed attempt of `family`, standalone or a run step. */
function isFailedAttempt(item: ThreadItem, family: RetryFamily) {
  const call = readArcItem(item);
  return Boolean(call && call.outcome === "failed" && RETRY_FAMILIES.get(call.action) === family);
}

function isFailedContinue(item: ThreadItem) {
  return readArcItem(item)?.action === "continue" && isFailedAttempt(item, "start");
}

/** Split a run at its first failed continue: the work before it, and the run from the continue on. */
function splitAtFailedContinue(run: ActivityRunBlock): { head: ActivityRunBlock | null; tail: ActivityRunBlock } | null {
  const segmentIndex = run.segments.findIndex(segment => segment.kind === "commands" && segment.items.some(isFailedContinue));
  const segment = run.segments[segmentIndex];
  if (segment?.kind !== "commands") return null;
  const at = segment.items.findIndex(isFailedContinue);
  const itemIndex = run.items.indexOf(segment.items[at]);
  const headSegments = [...run.segments.slice(0, segmentIndex), ...(at ? [{ ...segment, items: segment.items.slice(0, at) }] : [])];
  return {
    head: headSegments.length ? { items: run.items.slice(0, itemIndex), kind: "activityRun", segments: headSegments } : null,
    tail: {
      items: run.items.slice(itemIndex),
      kind: "activityRun",
      segments: [{ ...segment, items: segment.items.slice(at) }, ...run.segments.slice(segmentIndex + 1)],
    },
  };
}

/** What may sit between a failed attempt and its retry: runs of work, arc reads, further failures and checks of its family. */
function isAbsorbable(block: ThreadRenderableBlock, family: RetryFamily) {
  if (block.kind === "activityRun" || openedFamily(block) === family) return true;
  const call = readArcCall(block);
  return Boolean(call && READS.has(call.action) && call.outcome !== "other");
}

/** The card `success` opening onto `span` (runs and absorbable arc calls) as run steps. */
function historyBlock(span: readonly ThreadRenderableBlock[], success: ThreadRenderableBlock, family: RetryFamily): ThreadRenderableBlock {
  const failedAttempts = span.flatMap(entry => getRenderableBlockItems(entry)).filter(item => isFailedAttempt(item, family)).length;
  return buildCardHistory(span.map(entry => entry.kind === "activityRun" ? entry : readArcCall(entry)!.item), success, failedAttempts);
}

/**
 * Only a completed retry folds: until then every attempt and step stays its own row. Messages, steers, the agent's
 * commentary and any other card end the span, so nothing said to the user hides inside a closed card. A completed check
 * is a step of the restack after it; with no such restack, the span's last check is the success instead.
 */
function foldRetries(blocks: readonly ThreadRenderableBlock[]): ThreadRenderableBlock[] {
  const folded: ThreadRenderableBlock[] = [];
  let index = 0;
  while (index < blocks.length) {
    const block = blocks[index];
    const split = block.kind === "activityRun" ? splitAtFailedContinue(block) : null;
    const family = split ? "start" : openedFamily(block);
    if (!family) {
      folded.push(block);
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < blocks.length && isAbsorbable(blocks[end], family)) end += 1;
    const retry = blocks[end] ? readRetryAttempt(blocks[end]) : null;
    const completes = retry?.family === family && retry.outcome === "completed" && !retry.check;
    const successAt = completes ? end : blocks.slice(index + 1, end).findLastIndex(isCompletedCheck) + index + 1;
    if (successAt === index) {
      folded.push(...blocks.slice(index, end));
      index = end;
      continue;
    }
    if (split?.head) folded.push(split.head);
    folded.push(historyBlock([split?.tail ?? block, ...blocks.slice(index + 1, successAt)], blocks[successAt], family));
    index = successAt + 1;
  }
  return folded;
}

/** A run of nothing but arc review calls (compare, diff, claims...) leading into a proposal; an edit session is work. */
function isArcOnlyRun(block: ThreadRenderableBlock): block is ActivityRunBlock {
  return block.kind === "activityRun" && block.items.every(item => {
    const action = readArcItem(item)?.action;
    return action !== undefined && action !== "edit";
  });
}

/** A completed proposal card, alone or already holding the failed attempts it retried. */
function isCompletedProposal(block: ThreadRenderableBlock): boolean {
  if (block.kind === "cardHistory") return isCompletedProposal(block.success);
  const call = readArcCall(block);
  return call?.action === "propose" && call.outcome === "completed";
}

/** `card` opening onto `run` ahead of any steps it already holds. */
function withLeadIn(run: ActivityRunBlock, card: ThreadRenderableBlock): ThreadRenderableBlock {
  if (card.kind !== "cardHistory") return buildCardHistory([run], card, 0);
  const merged = buildCardHistory([run], card.success, card.failedAttempts);
  for (const segment of card.history) pushActivitySegment(merged.history, segment);
  return { ...merged, items: [...run.items, ...card.items] };
}

/** A completed proposal opens onto the arc-only run right before it; anything else in that run keeps both apart. */
function foldLeadIns(blocks: readonly ThreadRenderableBlock[]): ThreadRenderableBlock[] {
  const folded: ThreadRenderableBlock[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    const next = blocks[index + 1];
    if (next && isArcOnlyRun(block) && isCompletedProposal(next)) {
      folded.push(withLeadIn(block, next));
      index += 1;
      continue;
    }
    folded.push(block);
  }
  return folded;
}

/** A block that is one Git arc call, drawn as one Git arc card. */
export function isGitArcCall(block: ThreadRenderableBlock) {
  return readArcCall(block) !== null;
}

/** Fold retried starts, restacks and proposals, then proposals' lead-in steps, into their cards. */
export function foldGitArcHistories(blocks: readonly ThreadRenderableBlock[]): ThreadRenderableBlock[] {
  return foldLeadIns(foldRetries(blocks));
}
