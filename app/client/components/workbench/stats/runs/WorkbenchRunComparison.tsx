"use client";

/*
 * Exports:
 * - default WorkbenchRunComparison: how models compare on finished full-loop runs, read by time or by cost: a best-to-worst
 *   leaderboard with a column per effort, then each model's typical work time, cost, run shape and phase split. Shows the
 *   models with the most runs; the rest sit behind a button.
 */
import { useMemo, useState } from "react";
import type { StatsRunMetric } from "workbench-shared/workbench/stats/workbench-stats-runs-contract";
import RadioRow from "../../../ui/RadioRow";
import Skeleton, { statsReloadingClassName, statsRevealClassName } from "../../../ui/Skeleton";
import useStats from "../use-stats";
import { statsModelHues } from "../usage/stats-model-colours";
import RunLeaderboard from "./RunLeaderboard";
import RunModelCards from "./RunModelCards";

const MAX_MODELS = 6;

const METRICS: ReadonlyArray<{ label: string; tooltip: string; value: StatsRunMetric }> = [
  { label: "Time", tooltip: "Typical time spent working, waits left out, weighted toward runs that edited more files", value: "workMs" },
  { label: "Cost", tooltip: "Typical estimated cost per run, weighted toward runs that edited more files", value: "costUsd" },
];

export default function WorkbenchRunComparison() {
  const { data, loading } = useStats.runs();
  const [expanded, setExpanded] = useState(false);
  const [metric, setMetric] = useState<StatsRunMetric>("workMs");
  const models = data?.runs.models;
  const byRuns = useMemo(() => models?.toSorted((left, right) => right.all.runs - left.all.runs), [models]);
  const hues = useMemo(() => statsModelHues((byRuns ?? []).flatMap(({ model }) => model ?? [])), [byRuns]);
  const hidden = Math.max(0, (byRuns?.length ?? 0) - MAX_MODELS);
  const shown = expanded ? byRuns : byRuns?.slice(0, MAX_MODELS);
  return (
    <section
      aria-busy={loading}
      aria-labelledby="stats-runs-heading"
      className={`space-y-4 ${statsReloadingClassName(loading && Boolean(models))}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 className="m-0 text-[1rem] font-semibold text-text" id="stats-runs-heading">How models compare</h2>
        {shown?.length ? <RadioRow ariaLabel="Compare models by" onChange={setMetric} options={METRICS} value={metric} /> : null}
      </div>
      {!shown ? (
        <div aria-hidden="true" className="space-y-3">
          {[72, 58, 64, 44].map((width) => <Skeleton className="h-4" key={width} style={{ width: `${width}%` }} />)}
        </div>
      ) : shown.length ? (
        <div className={`flex flex-col gap-10 ${statsRevealClassName}`}>
          <RunLeaderboard hues={hues} metric={metric} models={shown} />
          <div className="flex flex-col gap-4">
            <RunModelCards hues={hues} metric={metric} models={shown} />
            {hidden ? (
              <button
                aria-expanded={expanded}
                className="-ml-1 self-start rounded-md px-1 text-[0.74rem] text-fg/muted hover:bg-fg/7 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft"
                onClick={() => setExpanded((current) => !current)}
                type="button"
              >
                {expanded ? "Show fewer" : `Show ${hidden} more ${hidden === 1 ? "model" : "models"}`}
              </button>
            ) : null}
          </div>
        </div>
      ) : (
        <p className={`m-0 py-1 text-[0.8rem] text-fg/muted ${statsRevealClassName}`}>No full workflow loop finished in this period.</p>
      )}
    </section>
  );
}
