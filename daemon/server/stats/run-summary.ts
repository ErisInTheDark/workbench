/*
 * Exports:
 * - RunTurn/RunThread: one finished thread's recorded turns, as run statistics read them.
 * - summariseRuns: keep the finished threads that went through the full workflow loop, group them by the model that did
 *   most of their work, whatever source served it, and describe its typical work time, cost, steers and phase split,
 *   over all of its runs and per effort.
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
  /** A null mode continues the mode earlier turns left the thread in. */
  segments: ReadonlyArray<{ mode: string | null; workMs: number }>;
}

export interface RunThread {
  /** In turn order. */
  turns: readonly RunTurn[];
}

interface Run {
  provider: WorkbenchHarness;
  model: string | null;
  effort: string | null;
  workMs: number;
  costUsd: number | null;
  steers: number;
  /** In first-seen order. */
  phases: Map<string, { workMs: number; costUsd: number }>;
}

const UNSET_MODE = "No mode";
const MAX_MODELS = 60;
const MAX_EFFORTS = 12;
const MAX_PHASES = 12;

/** Models only compare on like work, so a run is a thread that went through the whole default workflow. */
const FULL_LOOP = ["Inspect", "Brief", "Implement", "Review"] as const;

/** Harnesses spell one mode in more than one casing. */
const modeName = (mode: string) => mode.charAt(0).toUpperCase() + mode.slice(1).toLowerCase();

/** A model is the same model through whichever source serves it, so its source prefix is dropped. */
const modelName = (model: string | null) => model && model.slice(model.lastIndexOf("/") + 1);

function median(values: readonly number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function spread(values: readonly number[]): StatsRunSpread {
  return { low: Math.min(...values), median: median(values), high: Math.max(...values) };
}

function mostWork<Key>(work: ReadonlyMap<Key, number>) {
  return [...work].sort(([, left], [, right]) => right - left)[0]?.[0];
}

function readRun(thread: RunThread): Run | null {
  const phases: Run["phases"] = new Map();
  const models = new Map<string, { provider: WorkbenchHarness; model: string | null; workMs: number; efforts: Map<string | null, number> }>();
  let mode: string | null = null;
  let costUsd: number | null = 0;
  for (const turn of thread.turns) {
    const turnWork = turn.segments.reduce((sum, segment) => sum + segment.workMs, 0);
    if (turn.costUsd === null) costUsd = null;
    else if (costUsd !== null) costUsd += turn.costUsd;
    turn.segments.forEach((segment, index) => {
      mode = segment.mode === null ? mode : modeName(segment.mode);
      const phase = phases.get(mode ?? UNSET_MODE) ?? { workMs: 0, costUsd: 0 };
      phase.workMs += segment.workMs;
      // One turn reports one token total, so its cost follows its work time; a turn without measured work ends where it stopped.
      const share = turnWork ? segment.workMs / turnWork : index === turn.segments.length - 1 ? 1 : 0;
      phase.costUsd += (turn.costUsd ?? 0) * share;
      phases.set(mode ?? UNSET_MODE, phase);
    });
    const model = modelName(turn.model);
    const key = `${turn.provider}\0${model ?? ""}`;
    const entry = models.get(key) ?? { provider: turn.provider, model, workMs: 0, efforts: new Map() };
    entry.workMs += turnWork;
    entry.efforts.set(turn.effort, (entry.efforts.get(turn.effort) ?? 0) + turnWork);
    models.set(key, entry);
  }
  const workMs = [...phases.values()].reduce((sum, phase) => sum + phase.workMs, 0);
  const lead = [...models.values()].sort((left, right) => right.workMs - left.workMs)[0];
  if (!lead || workMs <= 0 || !FULL_LOOP.every((required) => phases.has(required))) return null;
  // The opening message starts the run; every later one is the user stepping in.
  const steers = Math.max(0, thread.turns.reduce((sum, turn) => sum + turn.userInputs, 0) - 1);
  return { provider: lead.provider, model: lead.model, effort: mostWork(lead.efforts) ?? null, workMs, costUsd, steers, phases };
}

function figures(runs: readonly Run[]): StatsRunFigures {
  const workMs = spread(runs.map((run) => run.workMs));
  const costs = runs.flatMap((run) => run.costUsd ?? []);
  const costUsd = costs.length ? spread(costs) : null;
  // Each run adds its own split, so one runaway run cannot become the whole picture.
  const totals = new Map<string, { workMs: number; costUsd: number; order: number; seen: number }>();
  for (const run of runs) {
    [...run.phases].forEach(([mode, phase], index) => {
      const total = totals.get(mode) ?? { workMs: 0, costUsd: 0, order: 0, seen: 0 };
      total.workMs += phase.workMs / run.workMs;
      if (run.costUsd) total.costUsd += phase.costUsd / run.costUsd;
      total.order += index;
      total.seen += 1;
      totals.set(mode, total);
    });
  }
  const allWork = [...totals.values()].reduce((sum, total) => sum + total.workMs, 0);
  const allCost = [...totals.values()].reduce((sum, total) => sum + total.costUsd, 0);
  const histogram = (metric: StatsRunMetric, values: readonly number[]) => {
    const bins = Array.from({ length: STATS_RUN_HISTOGRAM_BINS }, () => 0);
    for (const value of values) bins[statsRunBin(metric, value)]! += 1;
    return bins;
  };
  return {
    runs: runs.length,
    workMs,
    costUsd,
    steers: median(runs.map((run) => run.steers)),
    // Shares of the typical run, so the phases add up to the median instead of to a sum of unrelated medians.
    phases: [...totals].sort(([, left], [, right]) => right.workMs - left.workMs).slice(0, MAX_PHASES)
      .sort(([, left], [, right]) => left.order / left.seen - right.order / right.seen)
      .map(([mode, total]) => ({
        mode,
        workMs: allWork ? workMs.median * total.workMs / allWork : 0,
        costUsd: costUsd ? (allCost ? costUsd.median * total.costUsd / allCost : 0) : null,
      })),
    histograms: { workMs: histogram("workMs", runs.map((run) => run.workMs)), costUsd: histogram("costUsd", costs) },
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

function summariseModel(runs: readonly Run[]): StatsRunModel {
  const efforts = group(runs.filter((run) => run.effort !== null), (run) => run.effort!);
  return {
    provider: runs[0]!.provider,
    model: runs[0]!.model,
    all: figures(runs),
    efforts: [...efforts].sort(([, left], [, right]) => right.length - left.length).slice(0, MAX_EFFORTS)
      .map(([effort, effortRuns]) => ({ effort, ...figures(effortRuns) })),
  };
}

export function summariseRuns(threads: readonly RunThread[]): WorkbenchStatsRuns {
  const runs = threads.flatMap((thread) => readRun(thread) ?? []);
  return {
    models: [...group(runs, (run) => `${run.provider}\0${run.model ?? ""}`).values()].map(summariseModel)
      .sort((left, right) => right.all.runs - left.all.runs || (left.model ?? "").localeCompare(right.model ?? ""))
      .slice(0, MAX_MODELS),
  };
}
