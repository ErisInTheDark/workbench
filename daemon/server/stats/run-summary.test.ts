/*
 * No production exports. Node tests protect how threads become run figures: where one workflow loop ends and the next
 * begins, which loops are runs at all, the period a run belongs to, the model and effort a run joins, all-effort figures
 * counted over every run, carried modes, phases that add up to the typical run, cost following work time, what makes a
 * run unpriced, which runs each shape counts, and how a loop's edited files size and weight it.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { summariseRuns as summariseRunsIn, type RunThread, type RunTurn } from "./run-summary.ts";

const MINUTE = 60_000;
const LOOP = ["Inspect", "Brief", "Implement", "Review"];
const ALWAYS = { startedAt: -Infinity, endedAt: Infinity };
const summariseRuns = (threads: readonly RunThread[]) => summariseRunsIn(threads, ALWAYS);
type TestSegment = { mode: string | null; workMs: number; editedPaths?: readonly string[] | null };
/** `edited` gives the first segment that many files; segments without edited paths of their own were never recorded. */
type TestTurn = Partial<Omit<RunTurn, "segments">> & { edited?: number; segments: readonly TestSegment[] };
const files = (count: number) => Array.from({ length: count }, (_, index) => `src/file-${index}.ts`);
const turn = ({ edited, segments, ...fact }: TestTurn): RunTurn => ({
  provider: "claude", model: "opus", effort: "medium", costUsd: 0, userInputs: 0, endedAt: 0, ...fact,
  segments: segments.map(({ editedPaths, ...segment }, index) => ({
    ...segment, editedPaths: editedPaths !== undefined ? editedPaths : edited === undefined ? null : index ? [] : files(edited),
  })),
});
const loopTurn = (fact: Omit<TestTurn, "segments"> = {}) => turn({ segments: LOOP.map((mode) => ({ mode, workMs: MINUTE })), ...fact });
/** A workless pass through whichever loop modes the turns skip, then the turns, then Review, so the thread is one full loop. */
function looped(...turns: RunTurn[]): RunThread {
  const seen = new Set(turns.flatMap(({ segments }) => segments.map(({ mode }) => mode?.toLowerCase())));
  const workless = (modes: readonly string[]): RunTurn => ({
    ...turns[0]!, costUsd: 0, userInputs: 0, segments: modes.map((mode) => ({ mode, workMs: 0, editedPaths: [] })),
  });
  return { turns: [workless(LOOP.slice(0, -1).filter((mode) => !seen.has(mode.toLowerCase()))), ...turns, workless(["Review"])] };
}
const run = (minutes: number, fact: Omit<TestTurn, "segments"> = {}) => looped(turn({ segments: [{ mode: "Implement", workMs: minutes * MINUTE }], ...fact }));
const sized = (bins: { sized: readonly number[]; files: readonly number[] }) => [
  bins.sized.reduce((sum, count) => sum + count, 0), bins.files.reduce((sum, count) => sum + count, 0),
];
const worked = (phases: ReadonlyArray<{ mode: string; workMs: number }>) => phases.filter(({ workMs }) => workMs > 0).map(({ mode, workMs }) => [mode, workMs]);
const close = (actual: number | null | undefined, expected: number) => assert.ok(
  typeof actual === "number" && Math.abs(actual - expected) <= 1e-6, `${actual} is not ${expected}`,
);

test("only a loop that passed through Inspect, Brief, Implement and Review is a run, however the modes are spelled", () => {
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

test("every loop of a thread is its own run", () => {
  const [model] = summariseRuns([{ turns: [loopTurn({ userInputs: 1 }), loopTurn({ userInputs: 1 }), loopTurn({ userInputs: 1 })] }]).models;
  assert.deepEqual([model!.all.runs, model!.all.workMs.median, model!.all.steers], [3, 4 * MINUTE, 0]);
});

test("a loop spanning turns is one run, and a turn opening in Review starts the next loop with its opening work", () => {
  const { models } = summariseRuns([{ turns: [
    turn({ userInputs: 1, segments: [{ mode: "Inspect", workMs: MINUTE }, { mode: "Brief", workMs: MINUTE }] }),
    turn({ userInputs: 1, segments: [{ mode: null, workMs: MINUTE }, { mode: "Implement", workMs: MINUTE }, { mode: "Review", workMs: MINUTE }] }),
    turn({
      model: "sonnet", userInputs: 1,
      segments: [{ mode: null, workMs: 2 * MINUTE }, ...LOOP.map((mode) => ({ mode, workMs: MINUTE }))],
    }),
  ] }]);
  assert.deepEqual(models.map(({ model, all }) => [model, all.runs, all.workMs.median, all.steers]), [
    ["opus", 1, 5 * MINUTE, 1], ["sonnet", 1, 6 * MINUTE, 0],
  ]);
  const phases = models[1]!.all.phases;
  assert.deepEqual(phases.map(({ mode }) => mode), LOOP);
  close(phases[0]!.workMs, 3 * MINUTE);
});

test("work reopened after Review within one turn starts the next loop", () => {
  const segments = [...LOOP, ...LOOP].map((mode) => ({ mode, workMs: MINUTE }));
  assert.equal(summariseRuns([{ turns: [turn({ userInputs: 2, segments })] }]).models[0]?.all.runs, 2);
});

test("a turn answered without leaving Review stays with its loop, and a loop short of Review is still running", () => {
  const [model] = summariseRuns([{ turns: [
    loopTurn({ userInputs: 1 }),
    turn({ userInputs: 1, segments: [{ mode: null, workMs: MINUTE }] }),
    turn({ userInputs: 1, segments: [{ mode: "Inspect", workMs: MINUTE }, { mode: "Brief", workMs: MINUTE }, { mode: "Implement", workMs: MINUTE }] }),
  ] }]).models;
  assert.deepEqual([model!.all.runs, model!.all.workMs.median, model!.all.steers], [1, 5 * MINUTE, 1]);
});

test("a run belongs to the period its last turn ended in", () => {
  const thread = { turns: [loopTurn({ endedAt: 10 }), loopTurn({ endedAt: 20 })] };
  assert.equal(summariseRunsIn([thread], { startedAt: 15, endedAt: 25 }).models[0]?.all.runs, 1);
  assert.equal(summariseRunsIn([thread], { startedAt: 0, endedAt: 20 }).models[0]?.all.runs, 1);
});

test("runs that edited more files pull the typical figures toward them", () => {
  const [model] = summariseRuns([
    run(10, { edited: 0 }), run(10, { edited: 0 }), run(30, { edited: 15, costUsd: 3, userInputs: 4 }),
  ]).models;
  assert.deepEqual([model!.all.runs, model!.all.workMs.median, model!.all.workMs.low], [3, 30 * MINUTE, 10 * MINUTE]);
  assert.equal(model!.all.costUsd?.median, 3);
  assert.equal(model!.all.steers, 3);
});

test("runs that edited nothing still count", () => {
  const [model] = summariseRuns([run(10, { edited: 0 }), run(10, { edited: 0 }), run(10, { edited: 0 }), run(100, { edited: 3 })]).models;
  assert.equal(model!.all.workMs.median, 10 * MINUTE);
});

test("runs of unknown size weigh what a typical model's run does", () => {
  const { models } = summariseRuns([run(10, { edited: 3 }), run(40), run(5, { model: "sonnet", edited: 3 })]);
  assert.equal(models.find(({ model }) => model === "opus")!.all.workMs.median, 25 * MINUTE);
});

test("a loop counts each file it edited once across its turns, and edits stay with the loop of the segment they were in", () => {
  const thread = { turns: [
    turn({ segments: [{ mode: "Inspect", workMs: MINUTE, editedPaths: ["notes.md"] }, { mode: "Brief", workMs: MINUTE, editedPaths: [] }] }),
    turn({ segments: [
      { mode: "Implement", workMs: MINUTE, editedPaths: ["notes.md", "src/a.ts"] }, { mode: "Review", workMs: MINUTE, editedPaths: [] },
      ...LOOP.map((mode, index) => ({ mode, workMs: MINUTE, editedPaths: index === 2 ? ["src/b.ts", "src/c.ts", "src/d.ts"] : [] })),
    ] }),
  ] };
  const [model] = summariseRuns([thread]).models;
  assert.equal(model!.all.runs, 2);
  assert.deepEqual(sized(model!.all.binFiles.workMs), [2, 5]);
});

test("a loop with any turn whose edits went unrecorded has no size", () => {
  const thread = { turns: [
    turn({ segments: [{ mode: "Inspect", workMs: MINUTE, editedPaths: ["src/a.ts"] }, { mode: "Brief", workMs: MINUTE, editedPaths: [] }] }),
    turn({ segments: [{ mode: "Implement", workMs: MINUTE, editedPaths: null }, { mode: "Review", workMs: MINUTE, editedPaths: [] }] }),
  ] };
  const [model] = summariseRuns([thread]).models;
  assert.deepEqual([model!.all.runs, ...sized(model!.all.binFiles.workMs)], [1, 0, 0]);
});

test("one model reached through several sources and spellings is one model, with the runs of all", () => {
  const { models } = summariseRuns([
    run(10, { provider: "opencode", model: "opencode-go/deepseek-flash", effort: "high" }),
    run(20, { provider: "opencode", model: "commandcode/deepseek/deepseek-flash", effort: "high" }),
    run(30, { provider: "opencode", model: "synthetic/hf:deepseek-ai/DeepSeek-Flash-1017", effort: "high" }),
  ]);
  assert.deepEqual(models.map(({ all, model }) => [model, all.runs, all.workMs.median]), [["deepseek-flash", 3, 20 * MINUTE]]);
});

test("a run joins the model that did most of its work, at that model's main effort, with its whole work time", () => {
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

test("a run with an unpriced turn has no cost, and a model with only such runs shows none", () => {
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

test("each shape bin sums the files of its runs with a recorded size, leaving unsized and unpriced runs out where they are", () => {
  const [model] = summariseRuns([
    run(10, { costUsd: 1, edited: 2 }), run(10, { costUsd: 1, edited: 6 }),
    run(10, { costUsd: 1 }), run(10, { costUsd: null, edited: 9 }),
  ]).models;
  const { workMs, costUsd } = model!.all.binFiles;
  const bin = workMs.sized.findIndex((count) => count > 0);
  assert.deepEqual([workMs.sized[bin], workMs.files[bin]], [3, 17]);
  assert.deepEqual(sized(costUsd), [2, 8]);
});

test("steers are the user inputs after the opening message", () => {
  const [model] = summariseRuns([looped(
    turn({ userInputs: 1, segments: [{ mode: "Inspect", workMs: MINUTE }] }),
    turn({ userInputs: 3, segments: [{ mode: null, workMs: MINUTE }] }),
  )]).models;
  assert.equal(model!.all.steers, 3);
});

test("a loop with no measured work is no run", () => {
  assert.deepEqual(summariseRuns([looped(turn({ segments: [{ mode: "Inspect", workMs: 0 }] }))]).models, []);
});
