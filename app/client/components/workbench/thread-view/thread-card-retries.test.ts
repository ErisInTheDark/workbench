/*
 * No production exports. Tests protect how failed calls of retry cards (subscription note edits) read: a failure is a step in its
 * activity run, failures ending the run fold into the completed card right after them, and words between keep them apart.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { buildActivityRuns } from "./thread-activity-runs";
import { foldCardBlocks } from "./thread-card-folds";
import { buildRenderableBlocks, getRenderableBlockItems, type CommandItem } from "./thread-render-blocks";

type McpItem = Extract<ThreadItem, { type: "mcpToolCall" }>;

function edit(id: string, status: McpItem["status"] = "completed"): McpItem {
  return {
    id, type: "mcpToolCall", server: "wb", tool: "mcp_call",
    arguments: { server: "wb", tool: "mcp_edit_subscription", arguments: { id: "bf236c31", deliveryDetails: "Post the lanes table." } },
    status, result: null, error: status === "failed" ? { message: "This thread has no subscription bf236c31." } : null,
    durationMs: 1, appContext: null, pluginId: null, readOnlyHint: null,
  };
}
function cli(id: string): CommandItem {
  return { id, type: "commandExecution", command: `rg -n ${id}`, commandActions: [], cwd: "C:/repo", durationMs: 1,
    exitCode: 0, aggregatedOutput: "", pluginId: null, processId: null, scriptPath: null, source: "agent", status: "completed" };
}
function commentary(id: string): ThreadItem {
  return { type: "agentMessage", id, text: id, phase: "commentary", memoryCitation: null, delivery: null, questions: null };
}

function fold(items: ThreadItem[]) {
  return foldCardBlocks(buildActivityRuns(buildRenderableBlocks(items)));
}

test("failed edits ending a run fold into the edit that then succeeded", () => {
  const [run, card, ...rest] = fold([cli("lanes"), edit("first", "failed"), edit("second", "failed"), edit("worked")]);
  assert.equal(rest.length, 0);
  assert.deepEqual(run ? getRenderableBlockItems(run).map(item => item.id) : null, ["lanes"]);
  assert.equal(card?.kind, "cardHistory");
  if (card?.kind !== "cardHistory") return;
  assert.equal(card.failedAttempts, 2);
  assert.equal(card.success.kind === "item" ? card.success.item.id : null, "worked");
  assert.deepEqual(card.history.flatMap(segment => "items" in segment ? segment.items.map(item => item.id) : [segment.item.id]),
    ["first", "second"]);
});

test("a failed edit nobody retried is one more step of its run", () => {
  const blocks = fold([cli("lanes"), edit("failed", "failed"), cli("status")]);
  assert.deepEqual(blocks.map(block => block.kind), ["activityRun"]);
  assert.deepEqual(getRenderableBlockItems(blocks[0]!).map(item => item.id), ["lanes", "failed", "status"]);
});

test("words to the user keep a failure apart from the edit after them", () => {
  const blocks = fold([edit("failed", "failed"), commentary("checking ids"), edit("worked")]);
  assert.deepEqual(blocks.map(block => block.kind), ["activityRun", "agentCommentarySequence", "item"]);
});
