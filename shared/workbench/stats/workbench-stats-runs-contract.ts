/*
 * Exports:
 * - STATS_RUN_METRICS/StatsRunMetric: the two measures runs compare on: wait-excluded work time and estimated cost.
 * - STATS_RUN_HISTOGRAM_BINS/STATS_RUN_DOMAINS: the fixed log-spaced bins every daemon counts runs into, so counts add up across machines.
 * - statsRunBin/statsRunBinRange: the bin a value falls in, and the values a bin covers.
 * - StatsRunSpreadSchema/StatsRunSpread: a group's typical value and the range its runs cover.
 * - StatsRunFiguresSchema/StatsRunFigures: what a set of finished runs typically took, cost and looked like, and the files each shape bin's runs edited.
 * - StatsRunEffortSchema/StatsRunEffort: the figures of one model's runs at one effort.
 * - StatsRunModelSchema/StatsRunModel: finished runs of one provider's model, whatever source served it: all of them, and per effort.
 * - WorkbenchStatsRunsSchema/WorkbenchStatsRuns: comparison across models of finished full workflow loops, each loop of a thread its own run.
 */
import { z } from "workbench-shared/schema";
import { ProviderKeySchema as harness } from "../provider/provider-key.ts";

export const STATS_RUN_METRICS = ["workMs", "costUsd"] as const;
export type StatsRunMetric = typeof STATS_RUN_METRICS[number];

export const STATS_RUN_HISTOGRAM_BINS = 24;
/** Values outside a domain count in its edge bin. */
export const STATS_RUN_DOMAINS: Record<StatsRunMetric, readonly [number, number]> = {
  workMs: [60_000, 8 * 3_600_000],
  // Plan-scaled runs often cost well under a cent.
  costUsd: [0.001, 100],
};

export function statsRunBin(metric: StatsRunMetric, value: number) {
  const [minimum, maximum] = STATS_RUN_DOMAINS[metric];
  const position = Math.log(Math.max(minimum, value) / minimum) / Math.log(maximum / minimum);
  return Math.min(STATS_RUN_HISTOGRAM_BINS - 1, Math.floor(position * STATS_RUN_HISTOGRAM_BINS));
}

export function statsRunBinRange(metric: StatsRunMetric, index: number): [number, number] {
  const [minimum, maximum] = STATS_RUN_DOMAINS[metric];
  const edge = (step: number) => minimum * (maximum / minimum) ** (step / STATS_RUN_HISTOGRAM_BINS);
  return [edge(index), edge(index + 1)];
}

const finiteNonNegative = z.number().finite().nonnegative();
const count = z.number().int().nonnegative();
const histogram = z.array(count).length(STATS_RUN_HISTOGRAM_BINS);
const binFiles = z.object({ sized: histogram, files: histogram }).strict();
const emptyBins = () => Array.from({ length: STATS_RUN_HISTOGRAM_BINS }, () => 0);
const emptyBinFiles = () => ({ sized: emptyBins(), files: emptyBins() });

export const StatsRunSpreadSchema = z.object({
  low: finiteNonNegative,
  /** Weighted toward runs that edited more files. */
  median: finiteNonNegative,
  high: finiteNonNegative,
}).strict();
export type StatsRunSpread = z.infer<typeof StatsRunSpreadSchema>;

const figures = {
  /** Finished runs the figures describe. */
  runs: count,
  workMs: StatsRunSpreadSchema,
  /** Null when none of the runs could be priced. */
  costUsd: StatsRunSpreadSchema.nullable(),
  /** Median user steers per run, weighted like the spreads. */
  steers: finiteNonNegative,
  /** Each workflow mode's share of the median run, in workflow order, so the work times add up to the median. */
  phases: z.array(z.object({ mode: z.string().min(1).max(60), workMs: finiteNonNegative, costUsd: finiteNonNegative.nullable() }).strict()).max(12),
  /** Runs counted into each metric's bins; runs that could not be priced are missing from the cost one. */
  histograms: z.object({ workMs: histogram, costUsd: histogram } satisfies Record<StatsRunMetric, typeof histogram>).strict(),
  /**
   * Per histogram bin, the runs whose edited files were recorded and those files summed: sums, not averages, so bins
   * add up across machines. Absent from daemons that predate it.
   */
  binFiles: z.object({ workMs: binFiles, costUsd: binFiles } satisfies Record<StatsRunMetric, typeof binFiles>).strict()
    .default(() => ({ workMs: emptyBinFiles(), costUsd: emptyBinFiles() })),
};
export const StatsRunFiguresSchema = z.object(figures).strict();
export type StatsRunFigures = z.infer<typeof StatsRunFiguresSchema>;

export const StatsRunEffortSchema = z.object({ effort: z.string().min(1).max(40), ...figures }).strict();
export type StatsRunEffort = z.infer<typeof StatsRunEffortSchema>;

export const StatsRunModelSchema = z.object({
  provider: harness,
  /** The model's own name, without the source prefix a provider routes it through. */
  model: z.string().min(1).max(200).nullable(),
  /** Every run of the model, whatever its effort. Medians do not combine, so this is counted, not derived from `efforts`. */
  all: StatsRunFiguresSchema,
  /** One entry per effort that has runs; empty when the provider has no effort setting. */
  efforts: z.array(StatsRunEffortSchema).max(12),
}).strict();
export type StatsRunModel = z.infer<typeof StatsRunModelSchema>;

export const WorkbenchStatsRunsSchema = z.object({
  models: z.array(StatsRunModelSchema).max(60),
}).strict();
export type WorkbenchStatsRuns = z.infer<typeof WorkbenchStatsRunsSchema>;
