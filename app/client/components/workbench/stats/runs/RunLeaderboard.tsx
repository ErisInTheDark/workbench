"use client";

/*
 * Exports:
 * - default RunLeaderboard: models ranked best to worst by the comparison's measure, each effort that has runs as its own
 *   fixed-width column beside its model's others, stacked by workflow mode against the average; hovering a section names it.
 */
import { useState } from "react";
import type { StatsRunFigures, StatsRunMetric, StatsRunModel } from "workbench-shared/workbench/stats/workbench-stats-runs-contract";
import { formatPercent, statsModelName } from "../stats-formatters";
import { statsModelHueStyle } from "../usage/stats-model-colours";
import { runAverages, runModelKey, runPhaseShade, type RunModelsProps } from "./run-groups";
import { formatRunValue } from "./run-scale";
import { tooltip } from "../../../ui/tooltip-attributes";

/** Each column's value sits above it inside the plot, so columns and the average line scale within what is left. */
const VALUE_LABEL_ROOM = "1.4rem";

interface Column {
  key: string;
  /** Null when the model has no effort setting, so the column is all of its runs. */
  effort: string | null;
  figures: StatsRunFigures;
  typical: number;
}

/** A model's efforts that have a figure for the metric, best first; a model without efforts is one column of all its runs. */
function columns(model: StatsRunModel, metric: StatsRunMetric): Column[] {
  const key = runModelKey(model);
  const entries = model.efforts.length
    ? model.efforts.map(({ effort, ...figures }) => ({ effort, figures }))
    : [{ effort: null, figures: model.all }];
  return entries.flatMap(({ effort, figures }) => {
    const typical = figures[metric]?.median;
    return typical === undefined ? [] : [{ key: `${key}\0${effort ?? ""}`, effort, figures, typical }];
  }).sort((left, right) => left.typical - right.typical);
}

/** A column's typical value split by its modes' shares; modes without a figure for the metric leave one plain column. */
function sections(figures: StatsRunFigures, metric: StatsRunMetric, typical: number) {
  const values = figures.phases.map((phase) => phase[metric] ?? 0);
  const sum = values.reduce((total, value) => total + value, 0);
  if (!sum) return [{ index: 0, mode: null, share: 1, value: typical }];
  return figures.phases.map((phase, index) => ({ index, mode: phase.mode, share: values[index]! / sum, value: typical * values[index]! / sum }));
}

export default function RunLeaderboard({ hues, metric, models }: RunModelsProps) {
  const [hovered, setHovered] = useState<{ column: string; section: number } | null>(null);
  const ranked = models.flatMap((model) => {
    const typical = model.all[metric]?.median;
    const shown = columns(model, metric);
    return typical === undefined || !shown.length ? [] : [{ model, columns: shown, typical }];
  }).sort((left, right) => left.typical - right.typical);
  const unranked = models.length - ranked.length;
  const average = runAverages(models)[metric];
  const tallest = Math.max(average ?? 0, ...ranked.flatMap((entry) => entry.columns.map(({ typical }) => typical))) || 1;
  const named = hovered ? ranked.flatMap((entry) => entry.columns.map((column) => ({ column, model: entry.model })))
    .find(({ column }) => column.key === hovered.column) : undefined;
  const section = named ? sections(named.column.figures, metric, named.column.typical)[hovered!.section] : undefined;
  return (
    <figure className="m-0 min-w-0 space-y-2">
      <figcaption aria-live="polite" className="min-h-4 text-[0.72rem] tabular-nums text-fg/muted">
        {named && section ? (
          <>
            <span className="font-medium text-text">{statsModelName(named.model.model)}</span>
            {named.column.effort ? ` ${named.column.effort}` : ""}
            {section.mode ? <> · {section.mode}</> : null}
            {" "}<span className="text-text">{formatRunValue(metric, section.value)}</span>
            {section.mode ? ` · ${formatPercent(section.share * 100)}` : ""}
          </>
        ) : null}
      </figcaption>
      <div className="overflow-x-auto scrollbar-hover-reveal">
        <ol className="relative m-0 flex w-fit min-w-full items-stretch gap-6 p-0 pt-5" onPointerLeave={() => setHovered(null)}>
          {average !== null ? (
            <li aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-5 h-44 list-none">
              <span className="absolute inset-x-0 border-t border-dashed border-fg/25" style={{ bottom: `calc((100% - ${VALUE_LABEL_ROOM}) * ${average / tallest})` }}>
                <span className="absolute left-0 -top-4 text-[0.66rem] tabular-nums text-fg/muted">average {formatRunValue(metric, average)}</span>
              </span>
            </li>
          ) : null}
          {ranked.map(({ columns: shown, model }) => {
            const hue = model.model ? hues.get(model.model) : undefined;
            return (
              <li className="flex shrink-0 list-none flex-col items-center gap-1.5 [--hue-chroma:55%]" key={runModelKey(model)} style={statsModelHueStyle(hue)}>
                <span className="flex gap-1.5">
                  {shown.map((column) => (
                    <span className="flex w-16 flex-col gap-1" key={column.key}>
                      <span className="flex h-44 flex-col justify-end">
                        <span className="pb-1 text-center text-[0.74rem] font-semibold tabular-nums text-text">{formatRunValue(metric, column.typical)}</span>
                        <span
                          className="flex min-h-1 flex-col-reverse gap-px overflow-hidden rounded-t-md"
                          style={{ height: `calc((100% - ${VALUE_LABEL_ROOM}) * ${column.typical / tallest})` }}
                        >
                          {sections(column.figures, metric, column.typical).map((part) => (
                            <span
                              className={`
                                min-h-px w-full transition-opacity duration-150 motion-reduce:transition-none
                                ${hue === undefined ? "bg-fg/40" : runPhaseShade(part.index, column.figures.phases.length)}
                                ${hovered && (hovered.column !== column.key || hovered.section !== part.index) ? "opacity-35" : ""}
                              `}
                              key={part.index}
                              onPointerEnter={() => setHovered({ column: column.key, section: part.index })}
                              style={{ flexGrow: part.share }}
                            />
                          ))}
                        </span>
                      </span>
                      <span className="block min-h-4 truncate text-center text-[0.72rem] leading-tight text-fg/muted">{column.effort ?? ""}</span>
                    </span>
                  ))}
                </span>
                {/* Zero intrinsic width: the name wraps within its columns instead of widening the gap to the next model. */}
                <span className="line-clamp-2 w-0 min-w-full text-center text-[0.72rem] font-medium leading-tight text-text wrap-anywhere" {...tooltip(model.model)}>
                  {statsModelName(model.model)}
                </span>
              </li>
            );
          })}
        </ol>
      </div>
      {unranked ? <p className="m-0 text-[0.72rem] text-fg/muted">{unranked} {unranked === 1 ? "model has" : "models have"} no priced runs to rank.</p> : null}
    </figure>
  );
}
