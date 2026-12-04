/*
 * Exports:
 * - LimitConcern: how worrying a limit window's pace is, and the concern a pace verdict amounts to.
 * - LimitTone: one limit bar's colours, and the tone of a window by its concern. Every bar is a hue at its surface's
 *   lightness and chroma, so bars differ by hue alone: a window every model spends runs green, amber, red; an allowance
 *   inside a wider window runs blue, violet, magenta.
 * - LIMIT_BAR_SURFACES: the class an element takes so limit bars under it share one look: gauges at full strength, quiet
 *   surfaces such as the composer in the same colours scaled down, so a glance there is not pulled to them.
 */
import type { PaceVerdict } from "workbench-shared/workbench/provider/rate-limit-pace";

export type LimitConcern = "ok" | "warn" | "bad";

export const LimitConcern = {
  of(verdict: PaceVerdict): LimitConcern {
    return verdict === "capped" || verdict === "runsOut" ? "bad" : verdict === "over" ? "warn" : "ok";
  },

  /** The more worrying of two. */
  worse(left: LimitConcern, right: LimitConcern): LimitConcern {
    const rank: Record<LimitConcern, number> = { ok: 0, warn: 1, bad: 2 };
    return rank[right] > rank[left] ? right : left;
  },
};

export interface LimitTone {
  bar: string;
  /** A brighter take for the part of a bar being inspected, and the ring of its notch. */
  highlight: string;
  border: string;
  text: string;
}

/** Bars sit at the surface's lightness; text keeps the theme's, so it stays readable. */
const BAR = "[--hue-lightness:var(--limit-lightness)]";

const WIDE: Record<LimitConcern, LimitTone> = {
  ok: { bar: `bg-hue-150 ${BAR}`, highlight: "bg-hue-bright-150", border: "border-hue-bright-150", text: "text-hue-150" },
  warn: { bar: `bg-hue-75 ${BAR}`, highlight: "bg-hue-bright-75", border: "border-hue-bright-75", text: "text-hue-75" },
  bad: { bar: `bg-hue-25 ${BAR}`, highlight: "bg-hue-bright-25", border: "border-hue-bright-25", text: "text-hue-25" },
};

const INNER: Record<LimitConcern, LimitTone> = {
  ok: { bar: `bg-hue-240 ${BAR}`, highlight: "bg-hue-bright-240", border: "border-hue-bright-240", text: "text-hue-240" },
  warn: { bar: `bg-hue-290 ${BAR}`, highlight: "bg-hue-bright-290", border: "border-hue-bright-290", text: "text-hue-290" },
  bad: { bar: `bg-hue-340 ${BAR}`, highlight: "bg-hue-bright-340", border: "border-hue-bright-340", text: "text-hue-340" },
};

export const LimitTone = {
  /** `inner` is an allowance inside a wider window. */
  of(concern: LimitConcern, inner = false): LimitTone {
    return (inner ? INNER : WIDE)[concern];
  },
};

/**
 * A light page and a dark one want different lightness and chroma. Quiet bars are the gauges' colours by arithmetic:
 * 0.45 of their chroma, and a further step of lightness away from the page's text (+12.5% light, -17.5% dark).
 */
export const LIMIT_BAR_SURFACES = {
  gauge: `
    [--limit-lightness:calc(var(--oklch-text-lightness)_+_25%)] [--hue-chroma:60%]
    dark:[--limit-lightness:var(--oklch-text-lightness)] dark:[--hue-chroma:50%]
  `,
  quiet: `
    [--limit-lightness:calc(var(--oklch-text-lightness)_+_25%_+_12.5%)] [--hue-chroma:calc(60%*0.45)]
    dark:[--limit-lightness:calc(var(--oklch-text-lightness)_-_17.5%)] dark:[--hue-chroma:calc(50%*0.45)]
  `,
} as const;
