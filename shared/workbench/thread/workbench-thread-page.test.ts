/*
 * No exports. Tests protect stable thread-page continuation and strict browser request admission.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchThreadTurnHistoryEntry } from "../../types.ts";
import {
  readWorkbenchThreadPageNextCursor,
  WorkbenchThreadPageReadParamsSchema,
} from "./workbench-thread-page.ts";

function thread(turnIds: string[], historyIds: string[]): {
  turns: { id: string }[];
  workbenchTurnHistory: WorkbenchThreadTurnHistoryEntry[];
} {
  return {
    turns: turnIds.map(id => ({ id })),
    workbenchTurnHistory: historyIds.map((turnId) => ({
      completedAt: 2,
      durationMs: 1,
      itemCount: 0,
      itemIds: [],
      loadState: turnIds.includes(turnId) ? "loaded" as const : "unloaded" as const,
      startedAt: 1,
      status: "completed" as const,
      turnId,
    })),
  };
}

test("thread page continuation stays anchored to the earliest loaded turn", () => {
  assert.equal(readWorkbenchThreadPageNextCursor(thread(["newest"], ["oldest", "middle", "newest"])), "newest");
  assert.equal(readWorkbenchThreadPageNextCursor(thread(["middle"], ["oldest", "middle", "newest"])), "middle");
  assert.equal(readWorkbenchThreadPageNextCursor(thread(["oldest", "middle", "newest"], ["oldest", "middle", "newest"])), null);
});

test("thread page requests require either the first-page null cursor or one non-empty continuation", () => {
  assert.equal(WorkbenchThreadPageReadParamsSchema.safeParse({ cursor: null, threadId: "thread" }).success, true);
  assert.equal(WorkbenchThreadPageReadParamsSchema.safeParse({ cursor: "turn", threadId: "thread" }).success, true);
  assert.equal(WorkbenchThreadPageReadParamsSchema.safeParse({ cursor: "", threadId: "thread" }).success, false);
  assert.equal(WorkbenchThreadPageReadParamsSchema.safeParse({ threadId: "thread" }).success, false);
});
