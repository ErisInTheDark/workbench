/*
 * Exports:
 * - shiftWheelTravel: fold one wheel event's travel into the running travel, yielding a whole step once it passes a notch.
 * - steppedValue: the value a step lands on, wrapping or stopping at the ends.
 * - useShiftWheelStep: shift+scroll over a picker steps its pick through its values.
 */
"use client";

import { useEffect, useRef, type RefObject } from "react";

/** Wheel travel per step: one mouse notch passes it, trackpad travel accumulates to it. */
const WHEEL_STEP = 40;

/** Travel resets when the direction flips, so reversing never has to undo the other way first. */
export function shiftWheelTravel(travel: number, delta: number): { travel: number; step: -1 | 0 | 1 } {
  const next = Math.sign(travel) === -Math.sign(delta) ? delta : travel + delta;
  if (Math.abs(next) < WHEEL_STEP) return { travel: next, step: 0 };
  return { travel: 0, step: next > 0 ? 1 : -1 };
}

/** `null` when the step stops at an end or nothing is picked from `values`. */
export function steppedValue<T>(values: readonly T[], value: T, step: -1 | 1, wrap: boolean): T | null {
  const index = values.indexOf(value);
  if (index < 0 || values.length < 2) return null;
  const next = index + step;
  if (!wrap && (next < 0 || next >= values.length)) return null;
  return values[(next + values.length) % values.length] ?? null;
}

/** `read` is asked on each wheel event; null leaves the wheel to scroll, as while disabled or with no single pick. */
export function useShiftWheelStep<T>(
  ref: RefObject<HTMLElement | null>,
  read: () => { values: readonly T[]; value: T; wrap: boolean } | null,
  onPick: (value: T) => void,
) {
  const latest = useRef({ read, onPick });
  latest.current = { read, onPick };
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let travel = 0;
    const onWheel = (event: WheelEvent) => {
      if (!event.shiftKey) return;
      const picker = latest.current.read();
      if (!picker) return;
      event.preventDefault();
      // Browsers turn a shifted vertical wheel into horizontal travel.
      const result = shiftWheelTravel(travel, event.deltaY || event.deltaX);
      travel = result.travel;
      if (!result.step) return;
      const next = steppedValue(picker.values, picker.value, result.step, picker.wrap);
      if (next !== null) latest.current.onPick(next);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [ref]);
}
