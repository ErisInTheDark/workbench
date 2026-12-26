/*
 * Exports:
 * - ChoicePillLook: how a pill reads: an `option` (radio-row or toggle pill) or a `reaction` (bordered reaction chip).
 * - default ChoicePill: one pickable pill button, the shared look of radio rows, toggle lists and reaction pickers.
 * - ChoicePill.className: the same look for read-only pills that are not buttons.
 */
"use client";

import type { ComponentPropsWithRef } from "react";
import { iconButtonClassName } from "./IconButton";

export type ChoicePillLook =
  | {
    kind: "option";
    /** `compact` shrinks with toolbar text; `comfortable` stays readable inside settings rows. */
    size?: "compact" | "comfortable";
    /** How an unpicked pill sits: bare inside a shared track, filled on its own, or a dashed outline for a hidden item. */
    idle?: "plain" | "fill" | "outline";
    /** Holds only an icon, so it is a circle with the toolbar icon button's room around the glyph. */
    iconOnly?: boolean;
  }
  | {
    kind: "reaction";
    /** Picked reactions tint by what they say. */
    tone: "positive" | "negative" | "neutral";
    /** `compact` for an answered question's read-only picks. */
    size?: "small" | "compact";
    /** Leaves room for a delivery halo drawn inside the pill. */
    pendingHalo?: boolean;
  };

// Important: IconButton's own idle, hover and pressed colours share this specificity.
const REACTION_PICKED = {
  positive: "bg-success/15! text-success! border-success/50!",
  negative: "bg-danger/15! text-danger! border-danger/50!",
  neutral: "bg-fg/10! text-text! border-fg/30!",
} as const;
const REACTION_HOVER = { positive: "hover:text-success!", negative: "hover:text-danger!", neutral: "" } as const;

function className(look: ChoicePillLook, selected: boolean) {
  if (look.kind === "reaction") return `
    ${iconButtonClassName({ size: "small", display: "bordered", pendingHalo: look.pendingHalo })}
    ${look.size === "compact" ? "h-6! w-auto! gap-1 px-2 text-[0.76em]" : "w-auto! gap-1.5 px-2.5 text-[0.82em]"}
    ${selected ? REACTION_PICKED[look.tone] : REACTION_HOVER[look.tone]}
  `;
  const idle = look.idle ?? "plain";
  return `
    inline-flex min-w-0 items-center gap-1 rounded-full border font-medium leading-none transition
    focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-soft disabled:cursor-not-allowed disabled:opacity-45
    ${look.iconOnly ? "size-8 shrink-0 justify-center" : look.size === "comfortable" ? "px-2.5 py-1.5 text-detail" : "px-2 py-1 text-[0.78em]"}
    ${selected
      ? "border-[color-mix(in_srgb,var(--text)_22%,transparent)] bg-[color-mix(in_srgb,var(--bg)_82%,transparent)] text-text"
      : "hover:bg-[color-mix(in_srgb,var(--text)_4%,transparent)] hover:text-text"}
    ${selected ? "" : idle === "outline" ? "border-dashed border-fg/20" : "border-transparent"}
    ${!selected && idle === "fill" ? "bg-fg/5" : ""}
  `;
}

export default function ChoicePill({ className: extra = "", look, selected, ...button }: {
  look: ChoicePillLook;
  selected: boolean;
} & Omit<ComponentPropsWithRef<"button">, "type">) {
  return <button {...button} className={`${className(look, selected)} ${extra}`} type="button" />;
}

ChoicePill.className = className;
