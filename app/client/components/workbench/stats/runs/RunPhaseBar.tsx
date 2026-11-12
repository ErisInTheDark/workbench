"use client";

/*
 * Exports:
 * - default RunPhaseBar: how a group's typical run splits its work time or cost across workflow modes; hovering a section names
 *   it, and the largest one is named otherwise, unless its owner supplies the line to show. Drawn in the model hue.
 */
import { useState, type ReactNode } from "react";
import type { StatsRunFigures, StatsRunMetric } from "workbench-shared/workbench/stats/workbench-stats-runs-contract";
import { formatPercent } from "../stats-formatters";
import { runPhaseShade } from "./run-groups";
import { formatRunValue } from "./run-scale";

const EMPTY: Record<StatsRunMetric, string> = { workMs: "No phase timing", costUsd: "No phase cost" };

export default function RunPhaseBar({ metric, phases, readout }: {
  metric: StatsRunMetric;
  phases: StatsRunFigures["phases"];
  /** Shown under the bar in place of the phase it would name. */
  readout?: ReactNode;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const values = phases.map((phase) => phase[metric] ?? 0);
  const total = values.reduce((sum, value) => sum + value, 0);
  if (!total) return <span aria-live="polite" className="block h-7 text-[0.72rem] tabular-nums text-fg/muted">{readout ?? EMPTY[metric]}</span>;
  const largest = values.reduce((best, value, index) => value > values[best]! ? index : best, 0);
  const named = hovered ?? largest;
  return (
    <span className="block min-w-0 space-y-1 [--hue-chroma:55%]">
      <span className="-my-1 flex h-4 gap-px py-1" onPointerLeave={() => setHovered(null)}>
        {phases.map((phase, index) => (
          <span
            className={`
              h-full min-w-px transition-opacity duration-150 first:rounded-l-full last:rounded-r-full motion-reduce:transition-none
              ${runPhaseShade(index, phases.length)}
              ${hovered !== null && hovered !== index ? "opacity-35" : ""}
            `}
            key={phase.mode}
            onPointerEnter={() => setHovered(index)}
            // Grow factors summing under one leave the bar short, which cents would.
            style={{ flexGrow: values[index]! / total * 100 }}
          />
        ))}
      </span>
      <span aria-live="polite" className="block h-4 truncate text-[0.7rem] tabular-nums text-fg/muted">
        {readout ?? (
          <>
            {hovered === null ? "Mostly " : ""}{phases[named]!.mode}
            {" "}<span className="text-text">{formatRunValue(metric, values[named]!)}</span>
            {" · "}{formatPercent(values[named]! / total * 100)}
          </>
        )}
      </span>
    </span>
  );
}
