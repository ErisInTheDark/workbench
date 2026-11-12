/*
 * Exports:
 * - RunScale: a log axis shared by every group in one comparison.
 * - runScale: the axis that fits every group's range for one metric.
 * - formatRunValue: a work time or cost as the comparison prints it.
 * - formatRunBin: the values one histogram bin covers, in words.
 */
import { formatDuration } from "workbench-shared/workbench/format-duration";
import {
  STATS_RUN_HISTOGRAM_BINS, statsRunBinRange, type StatsRunFigures, type StatsRunMetric,
} from "workbench-shared/workbench/stats/workbench-stats-runs-contract";
import { formatMoney } from "../stats-formatters";

export interface RunScale {
  metric: StatsRunMetric;
  /** 0 to 1 along the axis; values beyond it clamp to its ends. */
  position(value: number): number;
}

const MINUTE = 60_000;
/** Air either side of the data, so end marks stay off the frame. */
const PADDING = 1.35;

/**
 * Models differ by orders of magnitude (cents against tens of dollars), so a linear axis would flatten the cheap ones
 * into its origin; a log axis gives each group's spread the same room.
 */
export function runScale(groups: readonly StatsRunFigures[], metric: StatsRunMetric): RunScale {
  const values = groups.flatMap((group) => {
    const spread = group[metric];
    return spread ? [spread.low, spread.high] : [];
  }).filter((value) => value > 0);
  const minimum = (values.length ? Math.min(...values) : 1) / PADDING;
  const maximum = Math.max((values.length ? Math.max(...values) : 1) * PADDING, minimum * 2);
  const span = Math.log(maximum / minimum);
  return {
    metric,
    position: (value) => Math.min(1, Math.max(0, Math.log(Math.max(value, minimum) / minimum) / span)),
  };
}

export function formatRunValue(metric: StatsRunMetric, value: number) {
  if (metric === "costUsd") return formatMoney(value);
  // Seconds are noise once a run takes ten minutes.
  const unit = value >= 10 * MINUTE ? MINUTE : 1_000;
  return formatDuration(Math.round(value / unit) * unit);
}

export function formatRunBin(metric: StatsRunMetric, index: number) {
  const [from, to] = statsRunBinRange(metric, index);
  // The end bins also hold every value beyond the axis, so they have one honest edge each.
  if (index === 0) return `under ${formatRunValue(metric, to)}`;
  if (index === STATS_RUN_HISTOGRAM_BINS - 1) return `over ${formatRunValue(metric, from)}`;
  return `${formatRunValue(metric, from)} to ${formatRunValue(metric, to)}`;
}
