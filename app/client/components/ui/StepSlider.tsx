/*
 * Exports:
 * - default StepSlider: bordered stepped settings range with every step's dot and label visible; shift+scroll steps it.
 */

"use client";

import { useRef } from "react";

import WorkbenchRangeInput from "../workbench/WorkbenchRangeInput";
import { useShiftWheelStep } from "./use-shift-wheel-step";

type StepSliderProps<T extends number> = {
  ariaLabel: string;
  disabled?: boolean;
  onChange: (value: T) => void;
  steps: Array<{
    label: string;
    value: T;
  }>;
  value: T;
};

function getClosestStepIndex<T extends number> (steps: Array<{ value: T }>, value: T) {
  return steps.reduce((closestIndex, step, index) => (
    Math.abs(step.value - value) < Math.abs(steps[closestIndex].value - value)
      ? index
      : closestIndex
  ), 0);
}

export default function StepSlider<T extends number> ({
  ariaLabel,
  disabled = false,
  onChange,
  steps,
  value,
}: StepSliderProps<T>) {
  const activeIndex = getClosestStepIndex(steps, value);
  const maxIndex = Math.max(0, steps.length - 1);
  const track = useRef<HTMLDivElement>(null);
  useShiftWheelStep(track, () => disabled || !steps[activeIndex] ? null : {
    values: steps.map(step => step.value), value: steps[activeIndex].value, wrap: false,
  }, onChange);

  return (
    <div
      ref={track}
      className={`[--slider-step-color:color-mix(in_srgb,var(--text)_24%,var(--bg)_76%)] rounded-[0.95rem] border border-[color-mix(in_srgb,var(--text)_10%,transparent)] px-3 transition hover:[--slider-step-color:color-mix(in_srgb,var(--text)_34%,var(--bg)_66%)] [&:has(input:focus-visible)]:[--slider-step-color:color-mix(in_srgb,var(--text)_42%,var(--bg)_58%)]${disabled
        ? " opacity-45"
        : " hover:bg-[color-mix(in_srgb,var(--text)_3%,transparent)]"}`}
    >
      <div className="relative px-1 pt-1">
        <div className="pointer-events-none absolute right-1 left-1 top-[0.9rem] flex justify-between">
          {steps.map((step) => (
            <span
              key={step.value}
              aria-hidden="true"
              className="h-3 w-3 rounded-full bg-[var(--slider-step-color)]"
            />
          ))}
        </div>
        <WorkbenchRangeInput
          aria-label={ariaLabel}
          className="h-20 -mt-6"
          disabled={disabled}
          max={maxIndex}
          min={0}
          step={1}
          value={activeIndex}
          onChange={(event) => {
            const nextStep = steps[Number.parseInt(event.target.value, 10)] ?? steps[activeIndex];
            onChange(nextStep.value);
          }}
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute right-1.5 bottom-3.5 left-1.5 hidden justify-between font-numeric text-[0.9rem] font-medium leading-none text-fg/muted md:flex"
        >
          {steps.map((step, index) => (
            <span
              key={step.value}
              className={index === activeIndex ? "text-text" : ""}
            >
              {step.label}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
