/*
 * No production exports. Protect usage hydration trigger coalescing, unavailable records, and recorded acknowledgement.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import TurnUsageHydrator, { type TurnUsage } from "./TurnUsageHydrator";

const threadId = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000001");
const usage = (turn: string, inputTokens: number): TurnUsage => ({
  turnId: WorkbenchTurnIdSchema.parse(turn), model: null, mixedModels: false,
  cumulative: { cacheWriteInputTokens: 0, cachedInputTokens: 0, inputTokens, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: inputTokens },
});

test("a burst of triggers during a read costs one follow-up read that sees the newest records", async () => {
  let source = [usage("turn", 5)];
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const recorded: number[] = [];
  const hydrator = new TurnUsageHydrator({
    signal: new AbortController().signal,
    derive: async () => {
      reads += 1;
      if (reads === 1) await gate;
      return { threadId, usages: source };
    },
    record: async (_thread, row) => { recorded.push(row.cumulative.inputTokens); },
  });
  const first = hydrator.hydrate(threadId);
  const burst = [hydrator.hydrate(threadId), hydrator.hydrate(threadId)];
  source = [usage("turn", 12)];
  release();
  assert.deepEqual(await Promise.all([first, ...burst]), ["completed", "completed", "completed"]);
  assert.equal(reads, 2);
  assert.equal(recorded.at(-1), 12);
  assert.equal(hydrator.hasPendingWork(), false);
});

test("a thread whose provider records are gone is unavailable and records nothing", async () => {
  const recorded: TurnUsage[] = [];
  const hydrator = new TurnUsageHydrator({
    signal: new AbortController().signal,
    derive: async () => null,
    record: async (_thread, row) => { recorded.push(row); },
  });
  assert.equal(await hydrator.hydrate(threadId), "unavailable");
  assert.deepEqual(recorded, []);
});

test("a derivation is acknowledged only after every usage is recorded", async () => {
  let acknowledged = false;
  const hydrator = new TurnUsageHydrator({
    signal: new AbortController().signal,
    derive: async () => ({ threadId, usages: [usage("a", 1), usage("b", 2)], recorded: () => { acknowledged = true; } }),
    record: async (_thread, row) => { if (row.turnId === "b") throw new Error("write failed"); },
  });
  await assert.rejects(hydrator.hydrate(threadId), /write failed/u);
  assert.equal(acknowledged, false);
});
