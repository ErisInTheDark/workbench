/*
 * Exports:
 * - RunTurn/RunThread: one thread's recorded turns, as run statistics read them.
 * - RunPeriod: the window a run's last turn must end in to count.
 * - summariseRuns: split threads into workflow loops, keep the closed ones that went through the full loop, group them by
 *   the model that did most of their work, whatever source served it, and describe its typical work time, cost, steers
 *   and phase split, over all of its runs and per effort, with runs that proposed more files counting for more.
 */
import type { WorkbenchHarness } from "workbench-shared/types";
import {
  STATS_RUN_HISTOGRAM_BINS, statsRunBin, type StatsRunFigures, type StatsRunMetric, type StatsRunModel, type StatsRunSpread, type WorkbenchStatsRuns,
} from "workbench-shared/workbench/stats/workbench-stats-runs-contract";

export interface RunTurn {
  provider: WorkbenchHarness;
  model: string | null;
  effort: string | null;
  /** Zero when the turn used no tokens; null when its tokens have no price. */
  costUsd: number | null;
  userInputs: number;
  endedAt: number;
  /** Files the turn's proposals grew by; null when proposal sizes were not yet recorded. */
  proposedFiles: number | null;
  /** A null mode continues the mode earlier turns left the thread in. */
  segments: ReadonlyArray<{ mode: string | null; workMs: number }>;
}

export interface RunThread {
  /** In turn order. */
  turns: readonly RunTurn[];
}

export interface RunPeriod {
  startedAt: number;
  /** Exclusive. */
  endedAt: number;
}

interface Run {
  provider: WorkbenchHarness;
  model: string | null;
  effort: string | null;
  workMs: number;
  costUsd: number | null;
  steers: number;
  endedAt: number;
  proposedFiles: number | null;
  /** In first-seen order. */
  phases: Map<string, { workMs: number; costUsd: number }>;
}

interface WeightedRun extends Run {
  weight: number;
}

interface Loop {
  phases: Run["phases"];
  models: Map<string, { provider: WorkbenchHarness; model: string | null; workMs: number; efforts: Map<string | null, number> }>;
  costUsd: number | null;
  userInputs: number;
  endedAt: number;
  proposedFiles: number | null;
}

const UNSET_MODE = "No mode";
const MAX_MODELS = 60;
const MAX_EFFORTS = 12;
const MAX_PHASES = 12;

/** Models only compare on like work, so a run is one pass through the whole default workflow. */
const FULL_LOOP = ["Inspect", "Brief", "Implement", "Review"] as const;
const CLOSING_MODE: typeof FULL_LOOP[number] = "Review";

/** Harnesses spell one mode in more than one casing. */
const modeName = (mode: string) => mode.charAt(0).toUpperCase() + mode.slice(1).toLowerCase();

/** A model is the same model through whichever source serves it, so its source prefix is dropped. */
const modelName = (model: string | null) => model && model.slice(model.lastIndexOf("/") + 1);

/** The value half the weight sits on either side of; with equal weights, the plain median. */
function median(entries: ReadonlyArray<{ value: number; weight: number }>) {
  const sorted = [...entries].sort((left, right) => left.value - right.value);
  const half = sorted.reduce((sum, entry) => sum + entry.weight, 0) / 2;
  let seen = 0;
  for (const [index, entry] of sorted.entries()) {
    seen += entry.weight;
    if (seen > half) return entry.value;
    if (seen === half) return (entry.value + sorted[index + 1]!.value) / 2;
  }
  return sorted.at(-1)!.value;
}

function spread(entries: ReadonlyArray<{ value: number; weight: number }>): StatsRunSpread {
  const values = entries.map(({ value }) => value);
  return { low: Math.min(...values), median: median(entries), high: Math.max(...values) };
}

/**
 * Bigger work says more about a model, but by the square root of its files, so one sweeping run cannot outweigh every
 * other run alone; the added file keeps runs that proposed nothing in the picture.
 */
const sizeWeight = (files: number) => Math.sqrt(files + 1);

/** Runs of unknown size weigh what a typical model's run does, each model counting once as in its comparison. */
function weighRuns(runs: readonly Run[]): WeightedRun[] {
  const known = group(runs.filter((run) => run.proposedFiles !== null), (run) => `${run.provider}\0${run.model ?? ""}`);
  const means = [...known.values()].map((model) => model.reduce((sum, run) => sum + sizeWeight(run.proposedFiles!), 0) / model.length);
  const unknown = means.length ? means.reduce((sum, mean) => sum + mean, 0) / means.length : 1;
  return runs.map((run) => ({ ...run, weight: run.proposedFiles === null ? unknown : sizeWeight(run.proposedFiles) }));
}

function mostWork<Key>(work: ReadonlyMap<Key, number>) {
  return [...work].sort(([, left], [, right]) => right - left)[0]?.[0];
}

const openLoop = (): Loop => ({
  phases: new Map(), models: new Map(), costUsd: 0, userInputs: 0, endedAt: -Infinity, proposedFiles: null,
});

function closeLoop({ phases, models, costUsd, userInputs, endedAt, proposedFiles }: Loop): Run | null {
  const workMs = [...phases.values()].reduce((sum, phase) => sum + phase.workMs, 0);
  const lead = [...models.values()].sort((left, right) => right.workMs - left.workMs)[0];
  if (!lead || workMs <= 0 || !FULL_LOOP.every((required) => phases.has(required))) return null;
  // The opening message starts the run; every later one is the user stepping in.
  const steers = Math.max(0, userInputs - 1);
  return {
    provider: lead.provider, model: lead.model, effort: mostWork(lead.efforts) ?? null, workMs, costUsd, steers, endedAt, proposedFiles, phases,
  };
}

/** A loop closes once the thread moves on from Review, or the thread ends in Review; until then it is still running. */
function readRuns(thread: RunThread): Run[] {
  const runs: Run[] = [];
  let loop = openLoop();
  let mode: string | null = null;
  const close = () => {
    const run = closeLoop(loop);
    if (run) runs.push(run);
    loop = openLoop();
  };
  for (const turn of thread.turns) {
    const turnWork = turn.segments.reduce((sum, segment) => sum + segment.workMs, 0);
    const model = modelName(turn.model);
    const modelKey = `${turn.provider}\0${model ?? ""}`;
    let carried: string | null = mode;
    const modes = turn.segments.map((segment): string | null => (carried = segment.mode === null ? carried : modeName(segment.mode)));
    // A turn that opens in Review and moves on brings the next request: it starts the next loop, and the work before its
    // first switch already serves the mode it switches to. Messages are counted per turn, so a steer that reopens work
    // later in a turn stays with the loop the turn opened in.
    const opening = modes.findIndex((next) => next !== CLOSING_MODE);
    if (mode === CLOSING_MODE && opening >= 0) {
      close();
      mode = modes[opening] ?? null;
      modes.fill(mode, 0, opening);
    }
    loop.userInputs += turn.userInputs;
    // Proposals are made in Review, so a turn's files join the loop its Review belongs to, or the loop it ends in.
    const review = modes.indexOf(CLOSING_MODE);
    const proposing = review >= 0 ? review : turn.segments.length - 1;
    for (const [index, segment] of turn.segments.entries()) {
      const next = modes[index] ?? null;
      if (mode === CLOSING_MODE && next !== CLOSING_MODE) close();
      mode = next;
      if (index === proposing && turn.proposedFiles !== null) loop.proposedFiles = (loop.proposedFiles ?? 0) + turn.proposedFiles;
      // One turn reports one token total, so its cost follows its work time; a turn without measured work ends where it stopped.
      const share = turnWork ? segment.workMs / turnWork : index === turn.segments.length - 1 ? 1 : 0;
      const phase = loop.phases.get(mode ?? UNSET_MODE) ?? { workMs: 0, costUsd: 0 };
      phase.workMs += segment.workMs;
      phase.costUsd += (turn.costUsd ?? 0) * share;
      loop.phases.set(mode ?? UNSET_MODE, phase);
      if (turn.costUsd === null) loop.costUsd = null;
      else if (loop.costUsd !== null) loop.costUsd += turn.costUsd * share;
      const entry = loop.models.get(modelKey) ?? { provider: turn.provider, model, workMs: 0, efforts: new Map() };
      entry.workMs += segment.workMs;
      entry.efforts.set(turn.effort, (entry.efforts.get(turn.effort) ?? 0) + segment.workMs);
      loop.models.set(modelKey, entry);
      loop.endedAt = turn.endedAt;
    }
  }
  if (mode === CLOSING_MODE) close();
  return runs;
}

function figures(runs: readonly WeightedRun[]): StatsRunFigures {
  const workMs = spread(runs.map((run) => ({ value: run.workMs, weight: run.weight })));
  const costs = runs.flatMap((run) => run.costUsd === null ? [] : [{ value: run.costUsd, weight: run.weight }]);
  const costUsd = costs.length ? spread(costs) : null;
  // Each run adds its own split at its weight, so one runaway run cannot become the whole picture.
  const totals = new Map<string, { workMs: number; costUsd: number; order: number; seen: number }>();
  for (const run of runs) {
    [...run.phases].forEach(([mode, phase], index) => {
      const total = totals.get(mode) ?? { workMs: 0, costUsd: 0, order: 0, seen: 0 };
      total.workMs += run.weight * phase.workMs / run.workMs;
      if (run.costUsd) total.costUsd += run.weight * phase.costUsd / run.costUsd;
      total.order += index;
      total.seen += 1;
      totals.set(mode, total);
    });
  }
  const allWork = [...totals.values()].reduce((sum, total) => sum + total.workMs, 0);
  const allCost = [...totals.values()].reduce((sum, total) => sum + total.costUsd, 0);
  const priced = runs.filter((run) => run.costUsd !== null);
  const bins = (metric: StatsRunMetric, binned: readonly Run[], amount: (run: Run) => number) => {
    const totals = Array.from({ length: STATS_RUN_HISTOGRAM_BINS }, () => 0);
    for (const run of binned) totals[statsRunBin(metric, run[metric]!)]! += amount(run);
    return totals;
  };
  const binFiles = (metric: StatsRunMetric, binned: readonly Run[]) => {
    const sized = binned.filter((run) => run.proposedFiles !== null);
    return { sized: bins(metric, sized, () => 1), files: bins(metric, sized, (run) => run.proposedFiles!) };
  };
  return {
    runs: runs.length,
    workMs,
    costUsd,
    steers: median(runs.map((run) => ({ value: run.steers, weight: run.weight }))),
    // Shares of the typical run, so the phases add up to the median instead of to a sum of unrelated medians.
    phases: [...totals].sort(([, left], [, right]) => right.workMs - left.workMs).slice(0, MAX_PHASES)
      .sort(([, left], [, right]) => left.order / left.seen - right.order / right.seen)
      .map(([mode, total]) => ({
        mode,
        workMs: allWork ? workMs.median * total.workMs / allWork : 0,
        costUsd: costUsd ? (allCost ? costUsd.median * total.costUsd / allCost : 0) : null,
      })),
    histograms: { workMs: bins("workMs", runs, () => 1), costUsd: bins("costUsd", priced, () => 1) },
    binFiles: { workMs: binFiles("workMs", runs), costUsd: binFiles("costUsd", priced) },
  };
}

function group<Key, Value>(values: readonly Value[], key: (value: Value) => Key) {
  const groups = new Map<Key, Value[]>();
  for (const value of values) {
    const entry = groups.get(key(value));
    if (entry) entry.push(value);
    else groups.set(key(value), [value]);
  }
  return groups;
}

function summariseModel(runs: readonly WeightedRun[]): StatsRunModel {
  const efforts = group(runs.filter((run) => run.effort !== null), (run) => run.effort!);
  return {
    provider: runs[0]!.provider,
    model: runs[0]!.model,
    all: figures(runs),
    efforts: [...efforts].sort(([, left], [, right]) => right.length - left.length).slice(0, MAX_EFFORTS)
      .map(([effort, effortRuns]) => ({ effort, ...figures(effortRuns) })),
  };
}

/** A run belongs to the period its last turn ended in. */
export function summariseRuns(threads: readonly RunThread[], period: RunPeriod): WorkbenchStatsRuns {
  const runs = weighRuns(threads.flatMap(readRuns).filter(({ endedAt }) => endedAt >= period.startedAt && endedAt < period.endedAt));
  return {
    models: [...group(runs, (run) => `${run.provider}\0${run.model ?? ""}`).values()].map(summariseModel)
      .sort((left, right) => right.all.runs - left.all.runs || (left.model ?? "").localeCompare(right.model ?? ""))
      .slice(0, MAX_MODELS),
  };
}
