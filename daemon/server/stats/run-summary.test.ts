/*
 * No production exports. Node tests protect how finished threads become run figures: which threads are runs at all, the
 * model and effort a thread joins, all-effort figures counted over every run, carried modes, phases that add up to the
 * typical run, cost following work time, what makes a thread unpriced, and which runs each shape counts.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { summariseRuns, type RunThread, type RunTurn } from "./run-summary.ts";

const MINUTE = 60_000;
const LOOP = ["Inspect", "Brief", "Implement", "Review"];
const turn = (fact: Partial<RunTurn> & Pick<RunTurn, "segments">): RunTurn => ({
  provider: "claude", model: "opus", effort: "medium", costUsd: 0, userInputs: 0, ...fact,
});
/** The turns, then a workless pass through whichever loop modes they skipped, so the thread is a full loop. */
function looped(...turns: RunTurn[]): RunThread {
  const seen = new Set(turns.flatMap(({ segments }) => segments.map(({ mode }) => mode?.toLowerCase())));
  const last = turns.at(-1)!;
  return {
    turns: [...turns, {
      ...last, costUsd: 0, userInputs: 0,
      segments: LOOP.filter((mode) => !seen.has(mode.toLowerCase())).map((mode) => ({ mode, workMs: 0 })),
    }],
  };
}
const run = (minutes: number, fact: Partial<RunTurn> = {}) => looped(turn({ segments: [{ mode: "Implement", workMs: minutes * MINUTE }], ...fact }));
const worked = (phases: ReadonlyArray<{ mode: string; workMs: number }>) => phases.filter(({ workMs }) => workMs > 0).map(({ mode, workMs }) => [mode, workMs]);
const close = (actual: number | null | undefined, expected: number) => assert.ok(
  typeof actual === "number" && Math.abs(actual - expected) <= 1e-6, `${actual} is not ${expected}`,
);

test("only a thread that passed through Inspect, Brief, Implement and Review is a run, however the modes are spelled", () => {
  const through = (...modes: string[]) => ({ turns: [turn({ segments: modes.map((mode) => ({ mode, workMs: MINUTE })) })] });
  const { models } = summariseRuns([
    through("Inspect", "Brief", "Implement", "Review"),
    through("inspect", "brief", "implement", "review"),
    through("Inspect", "Implement", "Review"),
    through("Implement"),
  ]);
  assert.deepEqual(models.map(({ all }) => all.runs), [2]);
});

test("a mode passed through without measurable work still completes the loop", () => {
  const { models } = summariseRuns([{
    turns: [turn({ segments: [{ mode: "Inspect", workMs: MINUTE }, { mode: "Brief", workMs: MINUTE }, { mode: "Implement", workMs: MINUTE }, { mode: "Review", workMs: 0 }] })],
  }]);
  assert.equal(models[0]?.all.runs, 1);
});

test("one model reached through two sources is one model, with the runs of both", () => {
  const { models } = summariseRuns([
    run(10, { provider: "opencode", model: "opencode-go/deepseek-flash", effort: "high" }),
    run(30, { provider: "opencode", model: "commandcode/deepseek/deepseek-flash", effort: "high" }),
  ]);
  assert.deepEqual(models.map(({ all, model }) => [model, all.runs, all.workMs.median]), [["deepseek-flash", 2, 20 * MINUTE]]);
});

test("a thread joins the model that did most of its work, at that model's main effort, with its whole work time", () => {
  const { models } = summariseRuns([looped(
    turn({ model: "sonnet", segments: [{ mode: "Inspect", workMs: 25 * MINUTE }] }),
    turn({ model: "opus", effort: "low", segments: [{ mode: "Implement", workMs: 10 * MINUTE }] }),
    turn({ model: "opus", effort: "high", segments: [{ mode: "Implement", workMs: 20 * MINUTE }] }),
  )]);
  assert.equal(models.length, 1);
  assert.deepEqual([models[0]!.model, models[0]!.all.runs], ["opus", 1]);
  assert.deepEqual(models[0]!.efforts.map(({ effort, runs }) => [effort, runs]), [["high", 1]]);
  assert.equal(models[0]!.all.workMs.median, 55 * MINUTE);
});

test("a model's all-effort figures count every run, beside figures for each effort that has runs", () => {
  const [model] = summariseRuns([
    run(10, { effort: "low" }), run(20, { effort: "low" }), run(30, { effort: "low" }), run(100, { effort: "high" }), run(200, { effort: "high" }),
  ]).models;
  assert.equal(model!.all.workMs.median, 30 * MINUTE);
  assert.deepEqual(
    model!.efforts.map(({ effort, runs, workMs }) => [effort, runs, workMs.median]),
    [["low", 3, 20 * MINUTE], ["high", 2, 150 * MINUTE]],
  );
});

test("a model whose provider has no effort setting lists no efforts", () => {
  const [model] = summariseRuns([run(10, { effort: null })]).models;
  assert.deepEqual([model!.all.runs, model!.efforts], [1, []]);
});

test("a turn continues the mode the turn before left, and phases keep workflow order", () => {
  const [model] = summariseRuns([looped(
    turn({ segments: [{ mode: "Inspect", workMs: 10 * MINUTE }] }),
    turn({ segments: [{ mode: null, workMs: 20 * MINUTE }, { mode: "Implement", workMs: 30 * MINUTE }] }),
  )]).models;
  assert.deepEqual(worked(model!.all.phases), [["Inspect", 30 * MINUTE], ["Implement", 30 * MINUTE]]);
});

test("one mode spelled in two casings is one phase", () => {
  const [model] = summariseRuns([looped(
    turn({ segments: [{ mode: "brief", workMs: 10 * MINUTE }, { mode: "Brief", workMs: 5 * MINUTE }] }),
  )]).models;
  assert.deepEqual(worked(model!.all.phases), [["Brief", 15 * MINUTE]]);
});

const shaped = (inspect: number, implement: number) => looped(
  turn({ segments: [{ mode: "Inspect", workMs: inspect * MINUTE }, { mode: "Implement", workMs: implement * MINUTE }] }),
);

test("phases add up to the median run however the runs differ", () => {
  const [model] = summariseRuns([shaped(5, 5), shaped(10, 50), shaped(2, 200)]).models;
  assert.equal(model!.all.workMs.median, 60 * MINUTE);
  close(model!.all.phases.reduce((sum, phase) => sum + phase.workMs, 0), model!.all.workMs.median);
});

test("every run's split counts the same, so one runaway run does not set the phases", () => {
  const [model] = summariseRuns([shaped(5, 5), shaped(5, 5), shaped(100_000, 0)]).models;
  close(model!.all.phases.find(({ mode }) => mode === "Implement")!.workMs / model!.all.workMs.median, 1 / 3);
});

test("a turn's cost follows its work time across the modes it passed through", () => {
  const [model] = summariseRuns([looped(
    turn({ costUsd: 10, segments: [{ mode: "Implement", workMs: 30 * MINUTE }, { mode: "Review", workMs: 10 * MINUTE }] }),
  )]).models;
  assert.equal(model!.all.costUsd?.median, 10);
  close(model!.all.phases.find(({ mode }) => mode === "Implement")!.costUsd, 7.5);
  close(model!.all.phases.find(({ mode }) => mode === "Review")!.costUsd, 2.5);
});

test("a thread with an unpriced turn has no cost, and runs of only such threads show none", () => {
  const [model] = summariseRuns([looped(
    turn({ costUsd: 3, segments: [{ mode: "Inspect", workMs: MINUTE }] }),
    turn({ costUsd: null, segments: [{ mode: "Implement", workMs: MINUTE }] }),
  )]).models;
  assert.equal(model!.all.costUsd, null);
  assert.ok(model!.all.phases.every(({ costUsd }) => costUsd === null));
});

test("every run is in the work-time shape, and only priced runs are in the cost shape", () => {
  const [model] = summariseRuns([run(10, { costUsd: 1 }), run(20, { costUsd: 2 }), run(30, { costUsd: null })]).models;
  const counted = (bins: readonly number[]) => bins.reduce((sum, count) => sum + count, 0);
  assert.deepEqual([counted(model!.all.histograms.workMs), counted(model!.all.histograms.costUsd)], [3, 2]);
});

test("steers are the user inputs after the opening message", () => {
  const [model] = summariseRuns([looped(
    turn({ userInputs: 1, segments: [{ mode: "Inspect", workMs: MINUTE }] }),
    turn({ userInputs: 3, segments: [{ mode: null, workMs: MINUTE }] }),
  )]).models;
  assert.equal(model!.all.steers, 3);
});

test("a thread with no measured work is no run", () => {
  assert.deepEqual(summariseRuns([looped(turn({ segments: [{ mode: "Inspect", workMs: 0 }] }))]).models, []);
});
