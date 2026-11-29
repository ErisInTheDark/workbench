/*
 * Exports:
 * - foldCardRetries: the failed attempts ending the run right before a completed card of the same call fold into that
 *   card's history, so the card opens onto them and the run keeps only its other steps.
 */
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import {
  getThreadMcpToolCallOutcome, getWorkbenchMcpCommandRoute, type WorkbenchSpecializedOperation,
} from "../../../workbench/thread/thread-command-matchers";
import { buildCardHistory, RETRY_CARD_KINDS } from "./thread-activity-runs";
import type { ThreadRenderableBlock } from "./thread-render-blocks";

type ActivityRunBlock = Extract<ThreadRenderableBlock, { kind: "activityRun" }>;

function readCardCall(item: ThreadItem) {
  if (item.type !== "mcpToolCall") return null;
  const route = getWorkbenchMcpCommandRoute({ argumentsValue: item.arguments, server: item.server, tool: item.tool });
  if (route?.kind !== "specialized" || !RETRY_CARD_KINDS.has(route.operation.kind)) return null;
  return { kind: route.operation.kind, outcome: getThreadMcpToolCallOutcome(item) };
}

function isFailedAttempt(item: ThreadItem, kind: WorkbenchSpecializedOperation["kind"]) {
  const call = readCardCall(item);
  return call?.kind === kind && call.outcome === "failed";
}

/** The run without its trailing failed attempts of `kind`, and those attempts; null when it ends otherwise. */
function splitTrailingFailures(run: ActivityRunBlock, kind: WorkbenchSpecializedOperation["kind"]) {
  const last = run.segments.at(-1);
  if (last?.kind !== "commands") return null;
  let at = last.items.length;
  while (at > 0 && isFailedAttempt(last.items[at - 1]!, kind)) at -= 1;
  if (at === last.items.length) return null;
  const failures = last.items.slice(at);
  const segments = at ? [...run.segments.slice(0, -1), { ...last, items: last.items.slice(0, at) }] : run.segments.slice(0, -1);
  const head: ActivityRunBlock | null = segments.length
    ? { items: run.items.slice(0, run.items.indexOf(failures[0]!)), kind: "activityRun", segments }
    : null;
  return { failures, head };
}

export function foldCardRetries(blocks: readonly ThreadRenderableBlock[]): ThreadRenderableBlock[] {
  const folded: ThreadRenderableBlock[] = [];
  for (const block of blocks) {
    const call = block.kind === "item" ? readCardCall(block.item) : null;
    const previous = folded.at(-1);
    const split = call?.outcome === "completed" && previous?.kind === "activityRun" ? splitTrailingFailures(previous, call.kind) : null;
    if (!split) {
      folded.push(block);
      continue;
    }
    folded.pop();
    if (split.head) folded.push(split.head);
    folded.push(buildCardHistory(split.failures, block, split.failures.length));
  }
  return folded;
}
