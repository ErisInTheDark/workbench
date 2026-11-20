/*
 * No exports. Tests protect which items a compaction folds as its handoff work: a Workbench compaction takes the turn's later
 * work but never steers, showing delivered ones above it and held ones below, while older native and failed compactions leave
 * the turn's work alone.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { withWorkbenchInputState } from "workbench-shared/workbench/thread/thread-input-item";
import { getRenderableBlockItems } from "../thread-render-blocks";
import { buildTranscriptEntries } from "./transcript-blocks";

function commentary(id: string): ThreadItem {
  return { delivery: null, id, memoryCitation: null, phase: "commentary", questions: null, text: `${id} text`, type: "agentMessage" };
}
function compaction(status: "inProgress" | "completed" | "failed", handoff = true): ThreadItem {
  return { id: "compaction", status, type: "contextCompaction", ...handoff ? { handoff: { narrativeFrom: null, text: "notes" } } : {} };
}
const steer: Extract<ThreadItem, { type: "userMessage" }> = {
  clientId: null, content: [{ text: "also check the tests", text_elements: [], type: "text" }], id: "steer", type: "userMessage",
};
const heldSteer = withWorkbenchInputState(steer, { kind: "steer", status: "pending" });

/** Top-level entries as their kind and item ids; a compaction lists its work's item ids. */
function shape(items: readonly ThreadItem[]) {
  return buildTranscriptEntries(items, {
    browseResultEntries: [], codeDetails: false, hiddenProofOfWorkFamilies: new Set(), hiddenReasoningStep: null, project: null,
    shownRejections: new Set(), turnLive: true,
  }).map(entry => entry.kind === "generic" ? ["generic", entry.item.id]
    : entry.block.kind === "contextCompaction"
      ? ["compaction", entry.block.work.flatMap(getRenderableBlockItems).map(item => item.id)]
      : [entry.block.kind, getRenderableBlockItems(entry.block).map(item => item.id)]);
}

test("a Workbench compaction folds the turn's later work; steers delivered during it show above it, held ones below for the fresh session", () => {
  const delivered = { ...steer, id: "delivered" };
  for (const status of ["inProgress", "completed"] as const) {
    assert.deepEqual(shape([commentary("before"), compaction(status), commentary("lookup"), delivered, heldSteer, commentary("notes")]), [
      ["agentCommentarySequence", ["before"]],
      ["item", ["delivered"]],
      ["compaction", ["lookup", "notes"]],
      ["item", ["steer"]],
    ], status);
  }
});

test("older native and failed compactions leave the turn's later work in the turn", () => {
  for (const item of [compaction("completed", false), compaction("failed")]) {
    const entries = shape([item, commentary("after")]);
    assert.ok(!entries.some(([kind]) => kind === "compaction"), `${item.type} ${"status" in item ? item.status : ""}`);
    assert.ok(entries.some(([, ids]) => Array.isArray(ids) && ids.includes("after")));
  }
});

test("generic work items remain visible inside the generated handoff", () => {
  const sleep: ThreadItem = { type: "generic", id: "sleep", nativeType: "sleep", safeValue: { durationMs: 100 } };
  assert.deepEqual(shape([compaction("completed"), commentary("lookup"), sleep, commentary("notes")]), [
    ["compaction", ["lookup", "sleep", "notes"]],
  ]);
});
