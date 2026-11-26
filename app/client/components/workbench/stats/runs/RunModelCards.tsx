"use client";

/*
 * Exports:
 * - default RunModelCards: one flush block per model with its typical work time and cost against the average, the shape of
 *   its runs, and its phase split, over all of its runs or the effort picked from its menu. Shape, split and order follow the
 *   comparison's measure; inspecting a point on the shape says how many runs took that long or cost that much, and how many files they edited on average.
 */
import { useMemo, useState } from "react";
import type { StatsRunMetric, StatsRunModel } from "workbench-shared/workbench/stats/workbench-stats-runs-contract";
import { formatPercent, statsModelName } from "../stats-formatters";
import StatsTrend from "../StatsTrend";
import { statsModelHueStyle } from "../usage/stats-model-colours";
import RunGroupName from "./RunGroupName";
import RunHistogram from "./RunHistogram";
import RunPhaseBar from "./RunPhaseBar";
import { runAverages, runFigures, runModelKey, runVersusAverage, type RunModelsProps } from "./run-groups";
import { formatRunBin, formatRunValue, runScale, type RunScale } from "./run-scale";
import { tooltip } from "../../../ui/tooltip-attributes";

function Figure({ average, label, metric, value }: { average: number | null; label: string; metric: StatsRunMetric; value: number | null }) {
  const change = runVersusAverage(value, average);
  const rounded = change === null ? null : Math.round(change);
  return (
    <span className="flex min-w-0 flex-col">
      <span className="text-[0.7rem] text-fg/muted">{label}</span>
      <span className="text-[1.35rem] font-semibold leading-tight tabular-nums text-text">{value === null ? "unpriced" : formatRunValue(metric, value)}</span>
      <span
        className="flex min-h-4 items-center gap-1 text-[0.7rem] tabular-nums text-fg/muted"
        {...tooltip(average === null ? undefined : `Against ${formatRunValue(metric, average)}, the average of the models shown`)}
      >
        {rounded === null ? null : (
          <>
            <StatsTrend better="down" change={rounded} label={rounded === 0 ? undefined : formatPercent(Math.abs(rounded))} />
            {rounded === 0 ? "on average" : "vs average"}
          </>
        )}
      </span>
    </span>
  );
}

const SHAPES: Record<StatsRunMetric, { label(model: string): string; verb: string }> = {
  workMs: { label: (model) => `How long ${model} runs took`, verb: "took" },
  costUsd: { label: (model) => `What ${model} runs cost`, verb: "cost" },
};

function ModelBlock({ averages, hue, model, scale }: {
  averages: Record<StatsRunMetric, number | null>;
  hue: number | undefined;
  model: StatsRunModel;
  scale: RunScale;
}) {
  const [effort, setEffort] = useState<string | null>(null);
  const [picked, setPicked] = useState<{ bin: number; bins: readonly number[] } | null>(null);
  const shown = runFigures(model, effort);
  const { metric } = scale;
  const bins = shown.histograms[metric];
  // A pick belongs to the shape it was made on, so another effort, measure or reading starts unpicked.
  const bin = picked?.bins === bins ? picked.bin : null;
  const landed = bin === null ? null : bins[bin] ?? 0;
  const binned = shown.binFiles[metric];
  const sized = bin === null ? 0 : binned.sized[bin] ?? 0;
  const files = bin === null || !sized ? null : Number(((binned.files[bin] ?? 0) / sized).toFixed(1));
  return (
    <li className="flex min-w-0 list-none flex-col gap-3" style={statsModelHueStyle(hue)}>
      <RunGroupName effort={effort} hue={hue} model={model} onEffort={setEffort} />
      <div className="grid grid-cols-2 gap-3">
        <Figure average={averages.workMs} label="Typical work" metric="workMs" value={shown.workMs.median} />
        <Figure average={averages.costUsd} label="Typical cost" metric="costUsd" value={shown.costUsd?.median ?? null} />
      </div>
      <span className={`block [--hue-chroma:55%] ${hue === undefined ? "text-fg/50" : "text-hue-[var(--model-hue)]"}`}>
        <RunHistogram
          bins={bins}
          label={SHAPES[metric].label(statsModelName(model.model))}
          onSelect={(next) => setPicked(next === null ? null : { bin: next, bins })}
          scale={scale}
          selected={bin}
        />
      </span>
      <RunPhaseBar
        metric={metric}
        phases={shown.phases}
        readout={bin === null ? undefined : (
          <>
            <span className="text-text">{landed ? `${landed} ${landed === 1 ? "run" : "runs"}` : "No runs"}</span>
            {" "}{SHAPES[metric].verb} {formatRunBin(metric, bin)}
            {files === null ? null : ` · avg ${files} ${files === 1 ? "file" : "files"}`}
          </>
        )}
      />
      <p className="m-0 text-[0.72rem] tabular-nums text-fg/muted">
        {shown.runs} {shown.runs === 1 ? "run" : "runs"} · {shown.steers.toFixed(1)} steers a run
      </p>
    </li>
  );
}

export default function RunModelCards({ hues, metric, models }: RunModelsProps) {
  const scale = useMemo(() => runScale(models.map((model) => model.all), metric), [metric, models]);
  const averages = useMemo(() => runAverages(models), [models]);
  // Best first like the leaderboard; a model with no figure for the measure goes last.
  const typical = (model: StatsRunModel) => model.all[metric]?.median ?? Infinity;
  const sorted = models.toSorted((left, right) => typical(left) - typical(right));
  return (
    <ol className="m-0 grid gap-x-10 gap-y-9 p-0 sm:grid-cols-2 lg:grid-cols-3">
      {sorted.map((model) => (
        <ModelBlock averages={averages} hue={model.model ? hues.get(model.model) : undefined} key={runModelKey(model)} model={model} scale={scale} />
      ))}
    </ol>
  );
}
