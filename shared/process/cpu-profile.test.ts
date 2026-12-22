/*
 * No production exports. Protect CPU profile attribution: self time goes to the sampled leaf, inclusive time to each
 * distinct frame on its stack once (recursion included), and pseudo-frames stay out of the frame rankings.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeCpuProfile } from "./cpu-profile";
import type { CpuProfile } from "./cpu-profile-exchange";

const SOURCE = "file:///C:/git/web/workbench/daemon/server/lib/git.ts";
const frame = (functionName: string, url = "", lineNumber = 0) => ({ functionName, url, lineNumber });

test("samples charge their leaf and each distinct ancestor once, even through recursion", () => {
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: frame("(root)"), children: [2, 5, 6] },
      { id: 2, callFrame: frame("poll", SOURCE, 9), children: [3] },
      { id: 3, callFrame: frame("walk", SOURCE, 19), children: [4] },
      { id: 4, callFrame: frame("walk", SOURCE, 19) },
      { id: 5, callFrame: frame("(idle)") },
      { id: 6, callFrame: frame("(garbage collector)") },
    ],
    // A sample lasts until the next one, so the last sample carries no time.
    samples: [3, 4, 2, 5, 6, 4],
    timeDeltas: [999, 100, 200, 300, 400, 500],
  };

  const summary = summarizeCpuProfile(profile);

  assert.equal(summary.totalUs, 1_500);
  assert.equal(summary.idleUs, 400);
  assert.equal(summary.gcUs, 500);
  assert.deepEqual(new Map(summary.self), new Map([
    ["walk daemon/server/lib/git.ts:20", 300],
    ["poll daemon/server/lib/git.ts:10", 300],
  ]));
  assert.deepEqual(summary.inclusive, [
    ["poll daemon/server/lib/git.ts:10", 600],
    ["walk daemon/server/lib/git.ts:20", 300],
  ]);
});
