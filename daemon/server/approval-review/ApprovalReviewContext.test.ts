/*
 * No production exports. Tests protect what a reviewer is told about a request: the newest narrative within budget with only agent
 * text condensed, project instructions first, and parts that fail to read left out instead of failing the review.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HistoryPage, HistoryRecord } from "../database/history/history-query-contract";
import ApprovalReviewContext, { REVIEW_BUDGETS, type ApprovalReviewContextPorts } from "./ApprovalReviewContext";

const subject = {
  kind: "command" as const, command: "git status", cwd: "C:/nowhere", commandActions: [],
  justification: "Check the tree.", networkTarget: null, rememberable: true,
};

function page(records: Array<Pick<HistoryRecord, "kind" | "text">>): HistoryPage {
  return {
    rows: [], nextCursor: null, older: false, newer: false, gaps: [], expired: [], turnNeighbours: null, search: null,
    coverage: { threads: 1, turns: 1, materializedTurns: 1, expiredTurns: 0, items: records.length },
    records: records.map((record, index) => ({ ...record, ref: `item-${index}`, itemId: `item-${index}`, threadId: "thread", turnId: "turn", retained: false })),
  };
}

function context(overrides: Partial<ApprovalReviewContextPorts> = {}) {
  const queried: string[] = [];
  const owner = new ApprovalReviewContext({
    queryHistory: async query => { queried.push(query.threads[0]!); return page([]); },
    readProjectRoot: async () => null,
    readInstructions: async () => null,
    log: () => {},
    ...overrides,
  });
  return { owner, queried };
}

test("the newest narrative fills the budget; agent text is condensed and the user's words stay as written", async () => {
  const old = "ancient request ".repeat(REVIEW_BUDGETS.narrative);
  const { owner, queried } = context({
    queryHistory: async query => {
      queried.push(query.threads[0]!);
      return page([
        { kind: "user-message", text: old },
        { kind: "commentary", text: "yaaay the build is green and the cache was haunted (≧▽≦)" },
        { kind: "user-steer", text: "Do NOT touch the db." },
      ]);
    },
  });
  const { state } = await owner.read("thread-child", subject, new AbortController().signal);
  assert.deepEqual(queried, ["thread-child"]);
  assert.deepEqual(state.narrative.slice(-2), [
    { kind: "commentary", text: "build green cache haunted" },
    { kind: "user-steer", text: "Do NOT touch the db." },
  ]);
  assert.ok(state.narrative.length === 3 && state.narrative[0]!.text.length < old.length, "the oldest record is clipped to what is left");
});

test("instructions put project rules first and condense them; a part that fails to read is left out", async () => {
  const { owner } = context({
    queryHistory: async () => { throw new Error("history offline"); },
    readInstructions: async () => ({
      base: "# Agent\n\nYou are a helpful agent.",
      developer: "# Workflow\n\nAsk before editing.\n<project_instructions>\nThe tests run outside the sandbox.\n</project_instructions>",
      skills: null,
    }),
  });
  const { state, instructions } = await owner.read("thread", subject, new AbortController().signal);
  assert.deepEqual(state.narrative, []);
  assert.equal(state.action.command, "git status");
  const order = ["tests run outside sandbox", "Ask before editing", "helpful agent"].map(text => instructions?.indexOf(text) ?? -1);
  assert.ok(order.every((index, position) => index >= 0 && (position === 0 || index > order[position - 1]!)), instructions ?? "none");
});
