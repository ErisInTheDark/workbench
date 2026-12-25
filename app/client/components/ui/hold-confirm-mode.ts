/*
 * Exports:
 * - HoldConfirmModeContext: how hold-to-confirm controls confirm; outside the app, the normal timed hold.
 * - HOLD_CONFIRM_MS: the quick, standard and danger hold lengths every hold-to-confirm uses.
 * - holdConfirmDurationMs: a hold's length under a mode; short holds keep a floor.
 * - hasHoldConfirmModifier/holdConfirmModifierLabel: the modifier that confirms at once, held on an event, and its name.
 * - HoldConfirmInput/HoldConfirmAction/holdConfirmAction: what a press, unconfirmed click or confirm key does under a mode.
 * - useHoldConfirmModifierHeld: whether that modifier is held right now.
 */
"use client";

import { createContext, useSyncExternalStore } from "react";
import type { WorkbenchConfirmHoldMode } from "workbench-shared/workbench/settings/workbench-setting-definitions";

import { isApplePlatform } from "./Keybind";

export const HoldConfirmModeContext = createContext<WorkbenchConfirmHoldMode>("normal");

/** Hold lengths by how much an accidental confirm would cost. */
export const HOLD_CONFIRM_MS = { quick: 500, standard: 1_000, danger: 2_000 } as const;

const SHORT_HOLD_FRACTION = 1 / 3;
const SHORT_HOLD_FLOOR_MS = 300;

export function holdConfirmDurationMs(mode: WorkbenchConfirmHoldMode, holdMs: number) {
  return mode === "short" ? Math.max(SHORT_HOLD_FLOOR_MS, holdMs * SHORT_HOLD_FRACTION) : holdMs;
}

/** Apple's Ctrl+click is a secondary click that opens context menus, so Cmd confirms there. */
export function hasHoldConfirmModifier(event: { ctrlKey: boolean; metaKey: boolean }, apple = isApplePlatform()) {
  return apple ? event.metaKey : event.ctrlKey;
}

export function holdConfirmModifierLabel(apple = isApplePlatform()) {
  return apple ? "⌘" : "Ctrl";
}

export type HoldConfirmInput =
  | { kind: "press"; pointerType: string }
  | { kind: "click"; modifier: boolean }
  | { kind: "key"; key: "Enter" | " "; modifier: boolean };

/** `hold` starts the timed fill, `confirm` acts at once, `nudge` refuses while pointing at the modifier, `refuse` refuses. */
export type HoldConfirmAction = "hold" | "confirm" | "nudge" | "refuse";

/**
 * Touch has no modifier, so a finger keeps the timed hold in every mode. Only Enter confirms by key: Ctrl+Space and
 * Cmd+Space belong to input methods and Spotlight.
 */
export function holdConfirmAction(mode: WorkbenchConfirmHoldMode, input: HoldConfirmInput): HoldConfirmAction {
  if (mode !== "modifier") return input.kind === "click" ? "refuse" : "hold";
  if (input.kind === "press") return input.pointerType === "touch" ? "hold" : "refuse";
  if (input.kind === "key" && input.key !== "Enter") return "nudge";
  return input.modifier ? "confirm" : "nudge";
}

let modifierHeld = false;
const listeners = new Set<() => void>();
let detach: (() => void) | null = null;

function setModifierHeld(next: boolean) {
  if (next === modifierHeld) return;
  modifierHeld = next;
  for (const listener of [...listeners]) listener();
}

function subscribeModifier(listener: () => void) {
  listeners.add(listener);
  if (!detach) {
    const track = (event: KeyboardEvent | PointerEvent) => setModifierHeld(hasHoldConfirmModifier(event));
    const release = () => setModifierHeld(false);
    window.addEventListener("keydown", track, true);
    window.addEventListener("keyup", track, true);
    window.addEventListener("pointermove", track, true);
    window.addEventListener("blur", release);
    detach = () => {
      window.removeEventListener("keydown", track, true);
      window.removeEventListener("keyup", track, true);
      window.removeEventListener("pointermove", track, true);
      window.removeEventListener("blur", release);
    };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size || !detach) return;
    detach();
    detach = null;
  };
}

const NO_SUBSCRIPTION = () => () => {};

/** One shared listener for every marker on the page. */
export function useHoldConfirmModifierHeld(enabled: boolean) {
  return useSyncExternalStore(enabled ? subscribeModifier : NO_SUBSCRIPTION, () => enabled && modifierHeld, () => false);
}
