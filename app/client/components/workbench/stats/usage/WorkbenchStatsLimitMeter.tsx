"use client";

/*
 * Exports:
 * - LimitMark: a stretch of a gauge drawn in another allowance's colour.
 * - default WorkbenchStatsLimitMeter: one limit window's what-is-left gauge with even-rationing notches (none for a
 *   refilling window); hovering or stepping through it by keyboard highlights a notch or the share between notches, and
 *   its header compares them with an even pace. Marks draw the share an allowance inside it may still take, parted
 *   from its own colour by a line. Its label may carry an icon and a hint tooltip.
 */
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { WorkbenchRateLimitWindow } from "workbench-shared/workbench/provider/provider-account";
import type { LimitTone } from "../../../../workbench/limit-tones";
import { formatPercent } from "../stats-formatters";
import StatsTrend from "../StatsTrend";
import { CircleIcon, MinusIcon } from "../../workbench-icons";
import { tooltip } from "../../../ui/tooltip-attributes";
import { rationParts, rationStepMinutes, type RationPart, type RationShare } from "./stats-ration";

/** Pointer distance, in pixels, within which a notch wins over the share around it. */
const MARK_REACH_PX = 5;

/** A stretch of the gauge drawn in another allowance's colour, in this window's percent from the empty end. */
export interface LimitMark { key: string; from: number; width: number; className: string }

const DAY_MS = 86_400_000;

/** When a share falls: its hour, its day near now, or its date. */
function formatWhen(share: RationShare, durationMinutes: number, now: number) {
  const step = rationStepMinutes(durationMinutes);
  const middle = new Date((share.from + share.to) / 2);
  if (step <= 60) return new Date(share.from).toLocaleTimeString(undefined, { hour: "numeric" });
  if (step > 24 * 60) return middle.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((midnight(middle) - midnight(new Date(now))) / DAY_MS);
  return days === 0 ? "today" : days === 1 ? "tomorrow" : middle.toLocaleDateString(undefined, { weekday: "short" });
}

/** Ahead of an even pace is good news: more is left, or more can be spent, than an even pace would allow. */
function Versus({ actual, ideal }: { actual: number; ideal: number }) {
  const difference = actual - ideal;
  return <StatsTrend better="up" change={difference} label={formatPercent(Math.abs(difference))} size={12} />;
}

/** The hovered item reads bold and full-contrast; its neighbour fades back. */
function Item({ durationMinutes, focused, now, part }: { durationMinutes: number; focused: boolean; now: number; part: RationPart }) {
  const emphasis = focused ? "font-semibold text-text" : "opacity-55";
  if (part.kind === "mark" && part.edge === "reset") return <span className={emphasis}>reset</span>;
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap ${emphasis}`}>
      {/* A circle reads as a notch and a line as the stretch of bar between notches, matching what is highlighted. */}
      {part.kind === "share"
        ? <><MinusIcon className="shrink-0" size={12} /><span>{formatWhen(part, durationMinutes, now)}</span></>
        : <CircleIcon className="shrink-0" size={12} />}
      <span className="text-text">{formatPercent(part.kind === "share" ? part.sharePercent : part.leftPercent)}</span>
      <Versus actual={part.kind === "share" ? part.sharePercent : part.leftPercent} ideal={part.idealPercent} />
    </span>
  );
}

export default function WorkbenchStatsLimitMeter({
  label, labelHint, labelIcon, marks = [], marksNote, now, onLabelPress, readout, tone, window,
}: {
  label: string;
  /** Drawn before the label, such as a hidden allowance's eye. */
  labelIcon?: ReactNode;
  /** The label's tooltip, for gestures nothing else shows. */
  labelHint?: ReactNode;
  /** Stretches an allowance inside this one may still take. */
  marks?: readonly LimitMark[];
  /** What the marks say, for the gauge's accessible name. */
  marksNote?: string;
  /** Makes the label a control, such as folding the window away, for keyboards and assistive technology. */
  onLabelPress?: { action: string; press(): void };
  now: number;
  /** What the right of the label line says while nothing is inspected. */
  readout: ReactNode;
  tone: LimitTone;
  window: WorkbenchRateLimitWindow;
}) {
  const track = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const left = Math.max(0, 100 - window.usedPercent);
  // A refilling window has no single reset to ration what is left towards.
  const parts = window.refill ? [] : rationParts({ durationMinutes: window.durationMins, leftPercent: left, resetsAt: window.resetsAt }, now);
  const durationMinutes = window.durationMins ?? 0;
  const position = (index: number) => {
    const part = parts[index];
    return part?.kind === "mark" ? part.leftPercent : 0;
  };
  const nowIndex = parts.length - 1;
  // The hovered part and the one to its left: a notch with the share before it, or a share with the notch before it.
  const near = focus === null ? [] : [focus - 1, focus].filter((index) => index >= 0);

  // The reset and now ends have no notch, so only the drawn notches and the shares between them can be inspected.
  const lastShare = nowIndex - 1;
  const pick = (clientX: number) => {
    const rect = track.current?.getBoundingClientRect();
    if (!rect?.width) return null;
    const reach = MARK_REACH_PX / rect.width * 100;
    const pointer = (clientX - rect.left) / rect.width * 100;
    if (pointer > left + reach) return null;
    const x = Math.min(left, Math.max(0, pointer));
    let nearest = -1;
    let nearestDistance = Infinity;
    for (const [index, part] of parts.entries()) {
      const distance = part.kind === "mark" && part.edge === null ? Math.abs(part.leftPercent - x) : Infinity;
      if (distance < nearestDistance) [nearest, nearestDistance] = [index, distance];
    }
    // A notch only reaches halfway into the share on the pointer's side, so a sliver of a share stays hoverable.
    const across = x > position(nearest) ? nearest + 2 : nearest - 2;
    if (nearestDistance <= Math.min(reach, Math.abs(position(across) - position(nearest)) / 2)) return nearest;
    const share = parts.findIndex((part, index) => part.kind === "share" && x >= position(index - 1) && x <= position(index + 1));
    return share >= 0 ? share : null;
  };
  const step = (event: KeyboardEvent<HTMLDivElement>) => {
    const from = focus ?? nowIndex;
    const next = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 1, End: lastShare }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setFocus(Math.min(lastShare, Math.max(1, next)));
  };

  return (
    <>
      {/* While inspecting, the inspected steps take over the readout, so nothing else moves. */}
      <div className="flex h-[1.1rem] items-center justify-between gap-2 text-[0.74rem] tabular-nums">
        {onLabelPress ? (
          <button
            aria-label={`${onLabelPress.action} ${label}`}
            className={`
              inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium text-text outline-none
              focus-visible:ring-2 focus-visible:ring-accent-soft
            `}
            onClick={(event) => {
              event.stopPropagation();
              onLabelPress.press();
            }}
            type="button"
            {...(labelHint ? tooltip(labelHint) : {})}
          >{labelIcon}{label}</button>
        ) : (
          <span className="inline-flex items-center gap-1 font-medium text-text" {...(labelHint ? tooltip(labelHint) : {})}>
            {labelIcon}{label}
          </span>
        )}
        {focus === null ? <span className="inline-flex items-center gap-1.5 text-fg/muted">{readout}</span> : (
          <span aria-live="polite" className="flex min-w-0 items-center gap-3 text-[0.68rem] text-fg/muted">
            {near.map((index) => <Item durationMinutes={durationMinutes} focused={index === focus} key={index} now={now} part={parts[index]!} />)}
          </span>
        )}
      </div>
      <div
        aria-label={parts.length ? `${label} rationing. Use left and right arrow keys to compare each step with an even pace.` : undefined}
        className={`
          relative -my-1 rounded-sm py-2 outline-none focus-visible:ring-2 focus-visible:ring-accent-soft
          ${parts.length ? "cursor-crosshair" : ""}
        `}
        onBlur={() => setFocus(null)}
        onKeyDown={parts.length ? step : undefined}
        onPointerLeave={() => setFocus(null)}
        onPointerMove={parts.length ? (event) => setFocus(pick(event.clientX)) : undefined}
        role={parts.length ? "group" : undefined}
        tabIndex={parts.length ? 0 : undefined}
      >
        <div
          aria-label={`${label} ${formatPercent(left)} left${marksNote ? `, ${marksNote}` : ""}`}
          aria-valuemax={100} aria-valuemin={0} aria-valuenow={Math.round(left)}
          className="relative h-1.5 overflow-hidden rounded-full bg-fg/8"
          ref={track}
          role="meter"
        >
          <div className={`h-full rounded-full ${tone.bar}`} style={{ width: `${Math.max(1, left)}%` }} />
          {marks.map((mark) => mark.width > 0 ? (
            <span
              aria-hidden="true" className={`absolute inset-y-0 ${mark.className}`} key={mark.key}
              style={{ left: `${mark.from}%`, width: `${mark.width}%` }}
            />
          ) : null)}
          {/* A line in the page colour, wider than a ration notch, parts a mark from the window's own colour before it. */}
          {marks.map((mark) => mark.width > 0 && mark.from > 0 ? (
            <span
              aria-hidden="true" className="absolute inset-y-0 w-1 -translate-x-1/2 bg-bg" key={mark.key}
              style={{ left: `${mark.from}%` }}
            />
          ) : null)}
          {near.map((index) => parts[index]!.kind === "share" ? (
            <span
              aria-hidden="true"
              className={`absolute inset-y-0 ${tone.highlight}`}
              key={index}
              style={{ left: `${position(index - 1)}%`, width: `${position(index + 1) - position(index - 1)}%` }}
            />
          ) : null)}
          {/* Notches in the page colour: what should still be left at each step if what is left now is spread evenly. */}
          {parts.map((part, index) => part.kind === "mark" && part.edge === null ? (
            <span aria-hidden="true" className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-bg" key={index} style={{ left: `${part.leftPercent}%` }} />
          ) : null)}
        </div>
        {near.map((index) => {
          const part = parts[index]!;
          return part.kind === "mark" ? (
            <span
              aria-hidden="true"
              className={`
                pointer-events-none absolute top-1/2 -translate-1/2 rounded-full border-2 bg-canvas
                ${tone.border}
                ${index === focus ? "size-3" : "size-2.5"}
              `}
              key={index}
              style={{ left: `${part.leftPercent}%` }}
            />
          ) : null;
        })}
      </div>
    </>
  );
}
