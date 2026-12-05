/*
 * Exports:
 * - ThreadSteerState: delivery state a steer bubble shows; null for delivered or ordinary input.
 * - default ThreadSteerDecoration: overlay a size-stable pending halo or wrap an undelivered glow around a message bubble.
 * - ThreadSteerPillDecoration: the same states on a bubble-less pill, as the buttons' pending halo or an undelivered glow ring.
 */
"use client";

import type { ReactNode } from "react";

import WorkbenchSpinningBorder from "../WorkbenchSpinningBorder";

export type ThreadSteerState = "pending" | "unsent" | null;

const surfaceClassName = "bg-fg/6";

const unsentGlowClassName = `
  bg-[
    radial-gradient(circle at 22% 18%, color-mix(in srgb, #f97316 38%, transparent), transparent 32%),
    radial-gradient(circle at 82% 72%, color-mix(in srgb, #ef4444 30%, transparent), transparent 34%),
    linear-gradient(135deg, color-mix(in srgb, #f97316 42%, transparent), color-mix(in srgb, #ef4444 30%, transparent))
  ] opacity-[0.46]
`;

/**
 * The same delivery visuals on a pill with no bubble (a `relative isolate` host): the pending halo buttons wear, or the undelivered
 * glow as a ring just outside it.
 */
export function ThreadSteerPillDecoration({ state }: { state: ThreadSteerState }) {
  if (state === "pending") return <WorkbenchSpinningBorder radius="50cqb" />;
  if (state !== "unsent") return null;
  return (
    <span
      aria-hidden="true"
      className={`
        pointer-events-none absolute -inset-0.5 rounded-full p-0.5 ${unsentGlowClassName}
        [mask:linear-gradient(#000_0_0)_content-box_exclude,linear-gradient(#000_0_0)]
      `}
    />
  );
}

/** One owner for steer delivery visuals, shared by user steers and incoming agent messages. */
export default function ThreadSteerDecoration({
  children,
  className = "",
  state,
}: {
  children: ReactNode;
  /** Layout classes for the bubble surface. */
  className?: string;
  state: ThreadSteerState;
}) {
  if (state === "unsent") {
    return (
      <div className="relative isolate overflow-hidden rounded-[1.4rem] px-0.5 py-0.5">
        <span aria-hidden="true" className={`pointer-events-none absolute inset-0 -z-20 rounded-[inherit] ${unsentGlowClassName}`} />
        <span aria-hidden="true" className="pointer-events-none absolute inset-0.5 -z-10 rounded-[inherit] bg-canvas" />
        <div className={`relative z-10 rounded-[1.15rem] px-4 py-3 ${surfaceClassName} ${className}`}>
          {children}
        </div>
      </div>
    );
  }
  return <div className="relative isolate rounded-[1.15rem]">
    {state === "pending" ? <WorkbenchSpinningBorder radius="1.15rem" /> : null}
    <div className={`rounded-[1.15rem] px-4 py-3 ${surfaceClassName} ${className}`}>
      {children}
    </div>
  </div>;
}
