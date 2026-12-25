"use client";

/*
 * Exports:
 * - default RunHistogram: how many of a group's runs landed where along a shared axis, as a smooth ridge whose points can be
 *   inspected by pointer or arrow keys. Drawn in the current text colour; the owner holds and words the picked bin.
 */
import { useRef, type KeyboardEvent, type PointerEvent } from "react";
import { statsRunBinRange } from "workbench-shared/workbench/stats/workbench-stats-runs-contract";
import { chartSmoothPath } from "../../../ui/chart-geometry";
import type { RunScale } from "./run-scale";

const HEIGHT = 20;

export default function RunHistogram({ bins, className = "h-8", label, onSelect, scale, selected }: {
  bins: readonly number[];
  className?: string;
  label: string;
  onSelect: (bin: number | null) => void;
  scale: RunScale;
  /** The picked bin's index, or null. */
  selected: number | null;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const tallest = Math.max(0, ...bins);
  const first = bins.findIndex((count) => count > 0);
  if (!tallest || first < 0) return <span className={`block ${className}`} />;
  const last = bins.findLastIndex((count) => count > 0);
  const x = (value: number) => scale.position(value) * 100;
  const ridge = bins.slice(first, last + 1).map((count, offset) => {
    const [from, to] = statsRunBinRange(scale.metric, first + offset);
    return { bin: first + offset, x: x(Math.sqrt(from * to)), y: HEIGHT - count / tallest * (HEIGHT - 2) };
  });
  // One empty bin either side lets the ridge land on the baseline instead of ending mid-air.
  const line = chartSmoothPath([
    { x: x(statsRunBinRange(scale.metric, first)[0]), y: HEIGHT },
    ...ridge,
    { x: x(statsRunBinRange(scale.metric, last)[1]), y: HEIGHT },
  ]);
  const marked = ridge.find(({ bin }) => bin === selected);

  const selectFromPointer = (event: PointerEvent<HTMLDivElement>) => {
    const frame = svg.current?.getBoundingClientRect();
    if (!frame?.width) return;
    // The ridge covers only part of the axis, so the nearest point is found by position, not by even spacing.
    const at = (event.clientX - frame.left) / frame.width * 100;
    onSelect(ridge.reduce((best, point) => Math.abs(point.x - at) < Math.abs(best.x - at) ? point : best).bin);
  };

  const moveSelection = (event: KeyboardEvent<HTMLDivElement>) => {
    let next: number;
    if (event.key === "ArrowLeft") next = marked ? marked.bin - 1 : last;
    else if (event.key === "ArrowRight") next = marked ? marked.bin + 1 : first;
    else if (event.key === "Home") next = first;
    else if (event.key === "End") next = last;
    else return;
    event.preventDefault();
    onSelect(Math.min(last, Math.max(first, next)));
  };

  return (
    <div
      aria-label={`${label}. Use left and right arrow keys to inspect.`}
      className="rounded-md outline-none focus-visible:ring-2 focus-visible:ring-accent-soft"
      onBlur={() => onSelect(null)}
      onKeyDown={moveSelection}
      onPointerDown={selectFromPointer}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse") onSelect(null);
      }}
      onPointerMove={(event) => {
        if (event.pointerType === "mouse" || event.buttons) selectFromPointer(event);
      }}
      role="group"
      tabIndex={0}
    >
      <svg ref={svg} aria-hidden="true" className={`block w-full overflow-visible ${className}`} preserveAspectRatio="none" viewBox={`0 0 100 ${HEIGHT}`}>
        <path d={`${line} Z`} fill="currentColor" fillOpacity="0.22" />
        <path d={line} fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.25" vectorEffect="non-scaling-stroke" />
        {marked ? (
          <>
            <line
              className="stroke-fg/40"
              strokeDasharray="1 1.5"
              strokeWidth="1"
              vectorEffect="non-scaling-stroke"
              x1={marked.x}
              x2={marked.x}
              y1="0"
              y2={HEIGHT}
            />
            <line
              stroke="currentColor"
              strokeLinecap="round"
              strokeWidth="6"
              vectorEffect="non-scaling-stroke"
              x1={marked.x}
              x2={marked.x}
              y1={marked.y}
              y2={marked.y}
            />
          </>
        ) : null}
      </svg>
    </div>
  );
}
