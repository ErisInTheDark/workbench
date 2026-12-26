/*
 * Exports:
 * - default RadioRow: render a compact or comfortable ChoicePill row of mutually exclusive Workbench modes, truncating or
 *   wrapping long rows; an option that is only an icon (an element label with an aria label) is a circle. Shift+scroll
 *   steps the pick.
 */
"use client";

import { useRef, type KeyboardEvent, type ReactNode } from "react";

import ChoicePill from "./ChoicePill";
import { tooltip } from "./tooltip-attributes";
import type { TooltipPlacement } from "./tooltip-geometry";
import { useShiftWheelStep } from "./use-shift-wheel-step";

type RadioRowOption<T extends string> = {
  ariaLabel?: string;
  disabled?: boolean;
  icon?: ReactNode;
  label: ReactNode;
  tooltip?: string;
  value: T;
};

export default function RadioRow<T extends string>({
  ariaLabel,
  disabled = false,
  onChange,
  options,
  size = "compact",
  tooltipPlacement = "right",
  value,
  wrap = false,
}: {
  ariaLabel: string;
  disabled?: boolean;
  onChange: (value: T) => void;
  options: readonly RadioRowOption<T>[];
  /** `compact` shrinks with toolbar text; `comfortable` stays readable inside settings rows. */
  size?: "compact" | "comfortable";
  /** Where option tooltips open; narrow columns need `top` so they don't squeeze against the edge. */
  tooltipPlacement?: TooltipPlacement;
  value: T;
  /** Wrap onto more lines instead of truncating labels: each option becomes its own pill, since a shared track can't wrap. */
  wrap?: boolean;
}) {
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const row = useRef<HTMLDivElement>(null);
  useShiftWheelStep(row, () => disabled ? null : {
    values: options.filter(option => !option.disabled || option.value === value).map(option => option.value), value, wrap: true,
  }, onChange);
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value));
  const selectFromKeyboard = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1, Home: 1, End: -1 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    // Home and End search inward from their edge; arrows walk from the current option, skipping disabled ones.
    const start = event.key === "Home" ? -1 : event.key === "End" ? options.length : index;
    for (let offset = 1; offset <= options.length; offset += 1) {
      const nextIndex = (start + step * offset + options.length * 2) % options.length;
      const next = options[nextIndex];
      if (!next || next.disabled) continue;
      optionRefs.current[nextIndex]?.focus();
      onChange(next.value);
      return;
    }
  };

  return (
    <div
      aria-label={ariaLabel}
      className={`
        inline-flex max-w-full items-center text-fg/muted
        ${wrap ? "flex-wrap gap-1" : "gap-0.5 rounded-full bg-fg/5 p-1"}
      `}
      ref={row}
      role="radiogroup"
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        return (
            <ChoicePill
              {...tooltip(option.tooltip, { placement: tooltipPlacement })}
              key={option.value}
              aria-checked={selected}
              aria-label={option.ariaLabel}
              disabled={disabled || option.disabled}
              look={{ kind: "option", size, idle: wrap ? "fill" : "plain", iconOnly: Boolean(option.ariaLabel) && !option.icon && typeof option.label !== "string" }}
              onClick={() => onChange(option.value)}
              onKeyDown={(event) => selectFromKeyboard(event, index)}
              ref={(node) => { optionRefs.current[index] = node; }}
              role="radio"
              selected={selected}
              tabIndex={index === selectedIndex ? 0 : -1}
            >
              {option.icon ?? null}
              <span className={`-my-[0.15em] py-[0.15em] ${wrap ? "whitespace-nowrap" : "truncate"}`}>{option.label}</span>
            </ChoicePill>
        );
      })}
    </div>
  );
}
