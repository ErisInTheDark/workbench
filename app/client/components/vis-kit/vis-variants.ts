/*
 * Exports:
 * - useVisVariant: a real component's picked design for an exploration id, or its default outside a mockup. A vis
 *   `Question` with the same id is what the user picks with. Prune an exploration's losing designs and this call once
 *   the user picks.
 * - useVisValue: the same for a range Question's picked number, following its slider live while it is dragged.
 * - previewVisValue: say where a range Question's slider is mid-drag, or null once the drag ends.
 */
"use client";

import { useSyncExternalStore } from "react";
import { useControlState } from "../ui/control-state";
import { noteVisRead } from "./vis-grade";

/** Mid-drag values by exploration id. They stay on this page: only a released pick is stored and synced. */
const previews = new Map<string, number>();
const listeners = new Set<() => void>();

function subscribePreviews(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function previewVisValue(id: string, value: number | null) {
  if (value === null ? !previews.delete(id) : previews.get(id) === value) return;
  if (value !== null) previews.set(id, value);
  for (const listener of [...listeners]) listener();
}

/** A range `Question`'s picked number for an exploration id, or `fallback` outside a mockup. Prune it once the user picks. */
export function useVisValue(id: string, fallback: number): number {
  noteVisRead(id);
  const [picked] = useControlState<number>(id, fallback);
  const preview = useSyncExternalStore(subscribePreviews, () => previews.get(id) ?? null, () => null);
  if (preview !== null) return preview;
  return typeof picked === "number" && Number.isFinite(picked) ? picked : fallback;
}

/** The pick is the synced control under `id`; the app provides no control store, so it always gets the first design. */
export function useVisVariant<Variant extends string>(id: string, variants: readonly [Variant, ...Variant[]]): Variant {
  noteVisRead(id);
  const [picked] = useControlState<string>(id, variants[0]);
  return variants.find(variant => variant === picked) ?? variants[0];
}
