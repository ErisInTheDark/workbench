/* Exports: none. Protect complete, bounded and unexpired transcript results in compaction handoffs. */
import assert from "node:assert/strict";
import test from "node:test";
import { NativeThreadIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import { COMPACTION_INCLUDED_RESULT_CHARACTERS } from "workbench-shared/workbench/thread/thread-compaction-handoff";
import type { HistoryField, HistoryPage } from "../database/history/history-query-contract";
import createWorkbenchHandoffParts from "./workbench-handoff-parts";

const threadId = WorkbenchThreadIdSchema.parse("thread");

function page(fields: HistoryField[], nextCursor: string | null = null): HistoryPage {
  return {
    rows: [{ id: "result", kind: "tool", threadId, turnId: "turn", projectId: "project", title: "", createdAt: 1, fields, counts: {} }],
    records: [], coverage: { threads: 1, turns: 1, materializedTurns: 1, expiredTurns: 0, items: 1 },
    nextCursor, older: false, newer: false, gaps: [], expired: [], turnNeighbours: null, search: null,
  };
}

function reader(pages: HistoryPage[]) {
  const unused = async (): Promise<never> => { throw new Error("Unexpected handoff port."); };
  const cursors: Array<string | null> = [];
  const parts = createWorkbenchHandoffParts({
    database: { queryHistory: async query => {
      assert.deepEqual(query.threads, [threadId]);
      assert.equal(query.item, "result");
      cursors.push(query.cursor);
      const result = pages[cursors.length - 1];
      assert.ok(result, "the reader must stop when expansion ends");
      return result;
    } },
    transcript: { read: unused },
    lookup: {
      identity: async () => ({
        threadId, projectId: ProjectIdSchema.parse("project"), projectRoot: "C:/repo",
        bindings: [{ harness: "codex", nativeThreadId: NativeThreadIdSchema.parse("native"), nativeLocation: "C:/repo", pending: false, turnIndex: 0 }],
      }),
      entry: unused, provider: () => { throw new Error("Unexpected provider read."); },
    },
    threadWorkflow: { read: unused, readOverlays: unused },
    threadInstructions: { threadInstruction: unused },
    agentContext: { offer: unused },
  });
  return { read: () => parts.readResult(threadId, "result"), cursors };
}

test("included results reconstruct every Unicode field fragment instead of silently truncating the first page", async () => {
  const text = "first 🐈 second";
  const points = Array.from(text);
  const split = 7;
  const path = ["result", "content", 0, "text"];
  const f = reader([
    page([{ path, value: points.slice(0, split).join(""), offset: 0, length: points.length }], "next"),
    page([{ path, value: points.slice(split).join(""), offset: split, length: points.length }]),
  ]);
  const included = await f.read();
  assert.ok(included.includes(text), "the carried result must contain the complete original text");
  assert.deepEqual(f.cursors, [null, "next"]);
});

test("expired results are rejected instead of carrying a retention tombstone as the original output", async () => {
  const f = reader([page([{ path: ["resultExpiredAt"], value: 123 }])]);
  await assert.rejects(f.read(), /expired/iu);
});

test("oversized result expansion stops at the inclusion cap instead of silently carrying a prefix", async () => {
  const f = reader([page([{ path: ["result", "text"], value: "x".repeat(COMPACTION_INCLUDED_RESULT_CHARACTERS + 1) }], "next")]);
  await assert.rejects(f.read(), /cap|large/iu);
  assert.deepEqual(f.cursors, [null], "oversized results must not keep reading");
});
