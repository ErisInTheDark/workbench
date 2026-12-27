/*
 * No production exports. Tests protect when failed Git arc starts fold into their successful retry: only a completed
 * retry folds, only work and arc reads fold between, waits and continues open retries, restacks and proposals retry only
 * into their own kind, restack checks fold into the restack after them, and MCP and CLI calls fold alike;
 * arc-only review steps (never edit sessions) fold into the completed proposal they lead into, and back-to-back arc cards
 * stitch into one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { buildActivityRuns } from "./thread-activity-runs";
import { foldCardBlocks } from "./thread-card-folds";
import { buildRenderableBlocks, getRenderableBlockItems, type CommandItem } from "./thread-render-blocks";

type McpItem = Extract<ThreadItem, { type: "mcpToolCall" }>;

function mcp(id: string, tool: string, status: McpItem["status"] = "completed", args: McpItem["arguments"] = {}): McpItem {
  return { id, type: "mcpToolCall", server: "wb", tool, arguments: args, status, result: null,
    error: status === "failed" ? { message: "The plan baseline changed." } : null, durationMs: 1, appContext: null, pluginId: null, readOnlyHint: null };
}
function cli(id: string, command: string, exitCode: number | null = 0): CommandItem {
  return { id, type: "commandExecution", command, commandActions: [], cwd: "C:/repo", durationMs: 1,
    exitCode, aggregatedOutput: "", pluginId: null, processId: null, scriptPath: null, source: "agent", status: exitCode === null ? "inProgress" : "completed" };
}
function thought(id: string): ThreadItem {
  return { type: "reasoning", id, summary: [id], content: [] };
}
function commentary(id: string): ThreadItem {
  return { type: "agentMessage", id, text: id, phase: "commentary", memoryCitation: null, delivery: null, questions: null };
}

function fold(items: ThreadItem[]) {
  return foldCardBlocks(buildActivityRuns(buildRenderableBlocks(items)));
}

test("a failed start, the work after it and the start that succeeded become one retry", () => {
  const blocks = fold([
    mcp("failed", "git_arc_start", "failed"), thought("why"), mcp("diffed", "git_arc_diff"), mcp("status", "git_arc_status"),
    mcp("started", "git_plan_start"),
  ]);
  assert.equal(blocks.length, 1);
  const [retry] = blocks;
  assert.equal(retry?.kind, "cardHistory");
  if (retry?.kind !== "cardHistory") return;
  assert.equal(retry.failedAttempts, 1);
  assert.deepEqual(retry.items.map(item => item.id), ["failed", "why", "diffed", "status", "started"]);
  assert.deepEqual(retry.success.kind === "item" ? retry.success.item.id : null, "started");
  // The steps keep their order, so the card tells what happened before the start worked.
  assert.deepEqual(retry.history.flatMap(segment => "items" in segment ? segment.items.map(item => item.id) : [segment.item.id]),
    ["failed", "why", "diffed", "status"]);
});

test("nothing folds until a retry completes", () => {
  const failedThenWork = [mcp("failed", "git_arc_start", "failed"), thought("why")];
  assert.deepEqual(fold(failedThenWork).map(block => block.kind), ["item", "activityRun"]);
  assert.deepEqual(fold([...failedThenWork, mcp("running", "git_arc_start", "inProgress")]).map(block => block.kind), ["item", "activityRun", "item"]);
  assert.deepEqual(fold([...failedThenWork, mcp("again", "git_arc_start", "failed")]).map(block => block.kind), ["item", "activityRun", "item"]);
});

test("words to the user and other cards keep the failure and the retry apart", () => {
  assert.deepEqual(fold([mcp("failed", "git_arc_start", "failed"), commentary("drifted, checking"), mcp("started", "git_arc_start")])
    .map(block => block.kind), ["item", "agentCommentarySequence", "item"]);
  // Another arc card between them ends the retry; the three cards stitch into one instead.
  const [stitched, ...rest] = fold([mcp("failed", "git_arc_start", "failed"), mcp("proposed", "git_arc_propose"), mcp("started", "git_arc_start")]);
  assert.equal(rest.length, 0);
  assert.deepEqual(stitched?.kind === "cardSequence" ? stitched.blocks.map(block => block.kind) : null, ["item", "item", "item"]);
});

test("the arc-only steps before a completed proposal fold into it, and its stack stitches on", () => {
  const blocks = fold([mcp("compared", "git_arc_compare"), mcp("diffed", "git_arc_diff"), mcp("proposed", "git_arc_propose"), mcp("stacked", "git_arc_stack")]);
  assert.equal(blocks.length, 1);
  const [sequence] = blocks;
  if (sequence?.kind !== "cardSequence") return assert.fail("expected one stitched card");
  const [proposal, stack] = sequence.blocks;
  assert.equal(proposal?.kind === "cardHistory" ? proposal.failedAttempts : null, 0);
  assert.deepEqual(proposal ? getRenderableBlockItems(proposal).map(item => item.id) : null, ["compared", "diffed", "proposed"]);
  assert.deepEqual(stack ? getRenderableBlockItems(stack).map(item => item.id) : null, ["stacked"]);
});

test("lead-in steps stay out when the run did other work or the proposal did not complete", () => {
  const kinds = (items: ThreadItem[]) => fold(items).map(block => block.kind);
  assert.deepEqual(kinds([thought("why"), mcp("diffed", "git_arc_diff"), mcp("proposed", "git_arc_propose")]), ["activityRun", "item"]);
  assert.deepEqual(kinds([mcp("diffed", "git_arc_diff"), mcp("proposed", "git_arc_propose", "failed")]), ["activityRun", "item"]);
  // An edit session changed files: that is work, not review.
  assert.deepEqual(kinds([mcp("edited", "git_arc_edit_apply"), mcp("diffed", "git_arc_diff"), mcp("proposed", "git_arc_propose")]), ["activityRun", "item"]);
  assert.deepEqual(kinds([mcp("proposed", "git_arc_propose"), commentary("done"), mcp("stacked", "git_arc_stack")]), ["item", "agentCommentarySequence", "item"]);
});

test("every failed attempt before the success folds and counts", () => {
  const [retry] = fold([
    mcp("one", "git_arc_start", "failed"), thought("hm"), mcp("two", "git_arc_start", "failed"), mcp("started", "git_arc_start"),
  ]);
  assert.equal(retry?.kind === "cardHistory" ? retry.failedAttempts : null, 2);
});

test("a failed wait starts a retry like a failed start", () => {
  const [retry, ...rest] = fold([mcp("waited", "git_arc_wait", "failed"), mcp("diffed", "git_arc_diff"), mcp("started", "git_arc_start")]);
  assert.equal(rest.length, 0);
  assert.equal(retry?.kind === "cardHistory" ? retry.failedAttempts : null, 1);
  assert.deepEqual(fold([cli("waited", "wb git arc wait", 1), cli("started", "wb git arc start")]).map(block => block.kind), ["cardHistory"]);
});

test("a failed continue starts a retry like a failed start", () => {
  const [retry, ...rest] = fold([mcp("continued", "git_arc_continue", "failed"), mcp("started", "git_arc_start")]);
  assert.equal(rest.length, 0);
  assert.equal(retry?.kind === "cardHistory" ? retry.failedAttempts : null, 1);
  // Continues are run steps: work before the failure stays its own run, and nothing splits without a successful start.
  const [before, after] = fold([thought("earlier"), mcp("continued", "git_arc_continue", "failed"), thought("why"), mcp("started", "git_arc_start")]);
  assert.deepEqual(before ? getRenderableBlockItems(before).map(item => item.id) : null, ["earlier"]);
  assert.deepEqual(after?.kind === "cardHistory" ? after.items.map(item => item.id) : null, ["continued", "why", "started"]);
  assert.deepEqual(fold([thought("earlier"), mcp("continued", "git_arc_continue", "failed"), commentary("stuck")]).map(block => block.kind),
    ["activityRun", "agentCommentarySequence"]);
});

test("failed restacks fold into the restack that succeeded, never across into starts", () => {
  const [retry, ...rest] = fold([
    mcp("conflict", "git_arc_restack", "failed"), mcp("diffed", "git_arc_diff"), mcp("emptied", "git_arc_restack", "failed"), mcp("restacked", "git_arc_restack"),
  ]);
  assert.equal(rest.length, 0);
  assert.equal(retry?.kind === "cardHistory" ? retry.failedAttempts : null, 2);
  assert.deepEqual(retry ? getRenderableBlockItems(retry).map(item => item.id) : null, ["conflict", "diffed", "emptied", "restacked"]);
  // A failed start is not a failed restack, and a restack does not complete a start: both stay their own cards.
  for (const items of [
    [mcp("failed", "git_arc_start", "failed"), mcp("restacked", "git_arc_restack")],
    [mcp("conflict", "git_arc_restack", "failed"), mcp("started", "git_arc_start")],
  ]) {
    const [stitched] = fold(items);
    assert.deepEqual(stitched?.kind === "cardSequence" ? stitched.blocks.map(block => block.kind) : null, ["item", "item"]);
  }
});

test("restack checks fold with the failures into the restack that follows them", () => {
  const check = (id: string, status: McpItem["status"] = "completed") => mcp(id, "git_arc_restack", status, { dryRun: true });
  const [retry, ...rest] = fold([
    check("bad-a", "failed"), check("bad-b", "failed"), check("checked"), mcp("conflict", "git_arc_restack", "failed"), mcp("restacked", "git_arc_restack"),
  ]);
  assert.equal(rest.length, 0);
  if (retry?.kind !== "cardHistory") return assert.fail("expected one restack card");
  assert.equal(retry.failedAttempts, 3);
  assert.deepEqual(retry.items.map(item => item.id), ["bad-a", "bad-b", "checked", "conflict", "restacked"]);
  assert.equal(retry.success.kind === "item" ? retry.success.item.id : null, "restacked");
  // A clean check folds too; with no restack after it, the failed checks fold into the check itself.
  assert.deepEqual(fold([check("checked"), mcp("restacked", "git_arc_restack")]).map(block => block.kind === "cardHistory" ? block.failedAttempts : block.kind), [0]);
  const [checkOnly, ...after] = fold([check("bad", "failed"), check("checked"), commentary("looks right")]);
  assert.deepEqual(checkOnly?.kind === "cardHistory" && checkOnly.success.kind === "item" ? checkOnly.success.item.id : null, "checked");
  assert.deepEqual(after.map(block => block.kind), ["agentCommentarySequence"]);
  // A restack that never completes leaves the check its own card.
  const [unresolved] = fold([check("checked"), mcp("conflict", "git_arc_restack", "failed")]);
  assert.deepEqual(unresolved?.kind === "cardSequence" ? unresolved.blocks.map(block => block.kind) : null, ["item", "item"]);
  assert.deepEqual(fold([cli("checked", "wb git arc restack --dry-run"), cli("restacked", "wb git arc restack")]).map(block => block.kind), ["cardHistory"]);
});

test("failed proposals fold into the proposal that succeeded, with the review steps before them", () => {
  const [retry, ...rest] = fold([
    mcp("compared", "git_arc_compare"), mcp("diffed", "git_arc_diff"), mcp("pending", "git_arc_propose", "failed"),
    thought("why"), mcp("status", "git_arc_status"), mcp("proposed", "git_arc_propose"),
  ]);
  assert.equal(rest.length, 0);
  if (retry?.kind !== "cardHistory") return assert.fail("expected one proposal card");
  assert.equal(retry.failedAttempts, 1);
  assert.deepEqual(retry.items.map(item => item.id), ["compared", "diffed", "pending", "why", "status", "proposed"]);
  assert.deepEqual(retry.history.flatMap(segment => "items" in segment ? segment.items.map(item => item.id) : [segment.item.id]),
    ["compared", "diffed", "pending", "why", "status"]);
  assert.deepEqual(fold([cli("pending", "wb git arc propose", 1), cli("proposed", "wb git arc propose")]).map(block => block.kind), ["cardHistory"]);
});

test("proposals and starts never complete each other's retries", () => {
  for (const items of [
    [mcp("pending", "git_arc_propose", "failed"), mcp("started", "git_arc_start")],
    [mcp("failed", "git_arc_start", "failed"), mcp("proposed", "git_arc_propose")],
  ]) {
    const [stitched] = fold(items);
    assert.deepEqual(stitched?.kind === "cardSequence" ? stitched.blocks.map(block => block.kind) : null, ["item", "item"]);
  }
});

test("CLI starts fold like MCP starts", () => {
  const blocks = fold([cli("failed", "wb git arc start", 1), thought("why"), cli("started", "wb git plan start --inherit")]);
  assert.deepEqual(blocks.map(block => block.kind), ["cardHistory"]);
  const [unresolved] = fold([cli("failed", "wb git arc start", 1), cli("running", "wb git arc start", null)]);
  assert.deepEqual(unresolved?.kind === "cardSequence" ? unresolved.blocks.map(block => block.kind) : null, ["commandSequence", "commandSequence"]);
});
