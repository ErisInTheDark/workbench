/* No exports. Protect the history report wire: cards read back exactly the report the agent text was formatted from. */
import assert from "node:assert/strict";
import test from "node:test";

import { formatGitArcHistoryText, parseGitArcHistoryText, type GitArcHistoryReport } from "./git-arc-history";

const EMPTY: Omit<GitArcHistoryReport, "phase"> = {
  source: null, rebuilt: null, steps: null, unplaced: [], paused: null, layers: [], top: null, refusals: [], movedThreads: [], releasedClaims: [], uncommitted: [], undoable: false,
};

test("every report phase reads back exactly from its agent text, whatever its titles and paths hold", () => {
  const reports: GitArcHistoryReport[] = [
    {
      ...EMPTY, phase: "paused", source: { proposals: 978, layers: 552 }, rebuilt: { proposals: 65, layers: 65 }, steps: { done: 56, total: 65 },
      unplaced: ["a1"],
      paused: {
        step: 57, title: "biomes (17)\nend history", merging: "539be2b7-7b59-471c-9833-e2c82418ca31",
        reason: "no unpinned proposal from here on changes src/x.ts", scratchRoot: ".workbench/arc-history/t", files: ["src/a b.ts", "top identical"],
      },
    },
    { ...EMPTY, phase: "held", steps: { done: 2, total: 5 }, paused: { step: 3, title: "source", merging: null, reason: null, scratchRoot: ".workbench/arc-history/t", files: [] } },
    {
      ...EMPTY, phase: "finished", source: { proposals: 5, layers: 4 }, rebuilt: { proposals: 5, layers: 4 }, steps: { done: 5, total: 5 },
      layers: [{ title: "one", proposals: [{ number: 1, title: "target", pinned: true, files: 2, additions: 3, deletions: 1, notes: ["writes the final span.txt, absorbing carried changes"] }] }],
      top: { differing: ["span.txt", "gone.txt"], unexplained: ["span.txt"] },
      refusals: ["no dropped proposal explains span.txt"],
    },
    { ...EMPTY, phase: "finished", top: { differing: [], unexplained: [] } },
    { ...EMPTY, phase: "applied", source: { proposals: 953, layers: 552 }, rebuilt: { proposals: 30, layers: 30 }, movedThreads: ["t1", "t2"], releasedClaims: ["x.ts"], uncommitted: ["dropped.ts"], undoable: true },
    { ...EMPTY, phase: "undone", movedThreads: ["t1"] },
    { ...EMPTY, phase: "ended" },
  ];
  for (const report of reports) assert.deepEqual(parseGitArcHistoryText(formatGitArcHistoryText(report)), report, report.phase);
  assert.equal(parseGitArcHistoryText("Stack history session over 5 proposals"), null, "older prose output has no report");
});
