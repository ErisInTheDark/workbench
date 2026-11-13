/* No production exports. Protect `wb stats runs` scoping (cwd project vs all projects) and that each model lists its all-effort figures before its efforts. */
import assert from "node:assert/strict";
import test from "node:test";

import { EMPTY_WORKBENCH_STATS_SECTIONS } from "workbench-shared/workbench/stats/workbench-stats-conformance";
import type { WorkbenchStatsReadRequest } from "workbench-shared/workbench/stats/workbench-stats-contract";
import { STATS_RUN_HISTOGRAM_BINS, type StatsRunFigures } from "workbench-shared/workbench/stats/workbench-stats-runs-contract";
import WorkbenchRunStatsCommandController from "./WorkbenchRunStatsCommandController";

const figures = (runs: number): StatsRunFigures => ({
  runs, steers: 1, workMs: { low: 60_000, median: 120_000, high: 180_000 }, costUsd: null,
  phases: [{ mode: "Implement", workMs: 120_000, costUsd: null }],
  histograms: {
    workMs: Array.from({ length: STATS_RUN_HISTOGRAM_BINS }, () => 0),
    costUsd: Array.from({ length: STATS_RUN_HISTOGRAM_BINS }, () => 0),
  },
  binFiles: {
    workMs: { sized: Array.from({ length: STATS_RUN_HISTOGRAM_BINS }, () => 0), files: Array.from({ length: STATS_RUN_HISTOGRAM_BINS }, () => 0) },
    costUsd: { sized: Array.from({ length: STATS_RUN_HISTOGRAM_BINS }, () => 0), files: Array.from({ length: STATS_RUN_HISTOGRAM_BINS }, () => 0) },
  },
});
const section = {
  ...EMPTY_WORKBENCH_STATS_SECTIONS.runs,
  runs: { models: [
    { provider: "claude" as const, model: "opus", all: figures(5), efforts: [{ effort: "medium", ...figures(3) }, { effort: "high", ...figures(2) }] },
    { provider: "opencode" as const, model: "deepseek", all: figures(4), efforts: [] },
  ] },
};

function controller() {
  const reads: Array<Omit<WorkbenchStatsReadRequest, "section">> = [];
  return {
    reads,
    controller: new WorkbenchRunStatsCommandController({
      resolveProject: async () => ({ id: "project-id", name: "workbench" }),
      read: async (request) => { reads.push(request); return section; },
    }),
  };
}

const rows = (text: string) => text.split("\n").filter((line) => /^\s+\d/u.test(line))
  .map((line) => line.split(" · ")[0]!.trim().split(/\s+/u)).map((cells) => [cells[0], cells.at(-1)]);

test("run stats read the cwd project by default, every project when asked, and list each model before its efforts", async () => {
  const { controller: runs, reads } = controller();
  const text = await (await runs.execute({ cwd: "/repo", range: "30d" }, new AbortController().signal)).text();
  assert.deepEqual(reads[0], { projectIds: ["project-id"], range: "30d" });
  assert.match(text, /^30d · workbench · 9 finished runs/mu);
  assert.deepEqual(rows(text), [["5", "opus"], ["3", "medium"], ["2", "high"], ["4", "deepseek"]]);

  await runs.execute({ allProjects: true, cwd: "/repo", range: "7d" }, new AbortController().signal);
  assert.deepEqual(reads[1], { projectIds: null, range: "7d" });
});

test("invalid arguments answer 400 without reading", async () => {
  const { controller: runs, reads } = controller();
  assert.equal((await runs.execute({ cwd: "/repo", range: "forever" }, new AbortController().signal)).status, 400);
  assert.equal(reads.length, 0);
});
