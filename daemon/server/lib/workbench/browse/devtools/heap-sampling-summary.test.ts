/*
 * No production exports. Protect allocation attribution: bytes go to the allocating function across every call site,
 * and stacks keep call sites apart, leaf first.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { summarizeSamplingHeapProfile, type SamplingHeapProfileNode } from "./heap-sampling-summary";

const PAGE = "http://localhost:8083/src/ui/game.ts";

function node(functionName: string, selfSize: number, children: SamplingHeapProfileNode[] = [], lineNumber = 0): SamplingHeapProfileNode {
  return { callFrame: { columnNumber: 0, functionName, lineNumber, url: functionName === "(root)" ? "" : PAGE }, children, selfSize };
}

test("bytes add up per allocating function while stacks keep their call sites apart", () => {
  const summary = summarizeSamplingHeapProfile({
    head: node("(root)", 0, [
      node("refresh", 0, [node("buildRows", 100, [], 29), node("format", 25, [], 9)], 4),
      node("format", 50, [], 9),
    ]),
  });
  assert.equal(summary.totalBytes, 175);
  assert.deepEqual(summary.functions, [
    ["buildRows src/ui/game.ts:30", 100],
    ["format src/ui/game.ts:10", 75],
  ]);
  assert.deepEqual(summary.stacks, [
    ["buildRows src/ui/game.ts:30 < refresh src/ui/game.ts:5", 100],
    ["format src/ui/game.ts:10", 50],
    ["format src/ui/game.ts:10 < refresh src/ui/game.ts:5", 25],
  ]);
});
