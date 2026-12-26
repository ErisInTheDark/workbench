/*
 * Exports:
 * - DiffLayout: how a diff lays out its sides, or a markdown file's rendered diff.
 * - DiffPreference: the one layout, whitespace and wrapping choice every diff in this browser tab shares, kept across
 *   files, git tabs and dock tabs; long lines wrap until scrolling is chosen.
 * - default useDiffPreference: the current preference and a setter for part of it.
 */
"use client";

import { useSyncExternalStore } from "react";

export type DiffLayout = "unified" | "split" | "markdown";

export interface DiffPreference {
  layout: DiffLayout;
  whitespace: boolean;
  wrap: boolean;
}

let current: DiffPreference = { layout: "unified", whitespace: false, wrap: true };
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function set(patch: Partial<DiffPreference>) {
  current = { ...current, ...patch };
  for (const listener of listeners) listener();
}

const read = () => current;

export default function useDiffPreference() {
  return [useSyncExternalStore(subscribe, read, read), set] as const;
}
