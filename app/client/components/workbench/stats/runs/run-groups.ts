/*
 * Exports:
 * - RunModelsProps: what every run comparison panel draws from.
 * - runModelKey: a model's identity among the models shown together.
 * - runFigures: the figures a model shows for an effort pick, or for its only effort.
 * - runAverages: the mean of the models' typical work time and cost, which each figure is compared against.
 * - runVersusAverage: how far a typical value sits from that mean, as a signed percentage.
 * - runPhaseShade: the tint of the model hue a workflow mode takes, by its place in the workflow.
 */
import type { StatsRunFigures, StatsRunMetric, StatsRunModel } from "workbench-shared/workbench/stats/workbench-stats-runs-contract";

export interface RunModelsProps {
  models: readonly StatsRunModel[];
  /** The measure the whole comparison is read by. */
  metric: StatsRunMetric;
  /** A hue per model; efforts of one model share it. */
  hues: ReadonlyMap<string, number>;
}

export function runModelKey({ model, provider }: Pick<StatsRunModel, "model" | "provider">) {
  return `${provider}\0${model ?? ""}`;
}

/** Null, or an effort the model has no runs at, is all of its runs; a model with one effort only ever shows that effort. */
export function runFigures(model: StatsRunModel, effort: string | null): StatsRunFigures {
  const [sole, ...others] = model.efforts;
  return sole && !others.length ? sole : model.efforts.find((entry) => entry.effort === effort) ?? model.all;
}

/** Every model counts once, over all its runs, so one with hundreds of runs does not become the average it is compared with. */
export function runAverages(models: readonly StatsRunModel[]): Record<StatsRunMetric, number | null> {
  const mean = (values: readonly number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  return {
    workMs: mean(models.map((model) => model.all.workMs.median)),
    costUsd: mean(models.flatMap((model) => model.all.costUsd?.median ?? [])),
  };
}

export function runVersusAverage(value: number | null | undefined, average: number | null) {
  return value === null || value === undefined || !average ? null : (value - average) / average * 100;
}

/** Later modes read stronger, so the same position means the same mode for every model. */
const SHADES = [
  "bg-hue-[var(--model-hue)]/30", "bg-hue-[var(--model-hue)]/50", "bg-hue-[var(--model-hue)]/72", "bg-hue-[var(--model-hue)]/100",
];

export function runPhaseShade(index: number, count: number) {
  return SHADES[Math.min(SHADES.length - 1, Math.round(index / Math.max(1, count - 1) * (SHADES.length - 1)))]!;
}
