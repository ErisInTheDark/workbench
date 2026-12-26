/*
 * Exports:
 * - DockLinePicks: a thread's line picks: the lines being picked in each file and the chips kept from them.
 * - DockLinePicks.empty/setLines/pendingRanges/keep/clear/remove: the picks' changes, and the chips lines being picked show as.
 * - default useDockLinePicks: one thread's picks, shared by its dock's file views and its composer, and how to change them.
 */
"use client";

import { useCallback, useSyncExternalStore } from "react";
import { FileLineRanges } from "../file/file-line-ranges";

export interface DockLinePicks {
  /** Lines being picked in each file, by 1-based number. */
  readonly pending: Readonly<Record<string, readonly number[]>>;
  readonly saved: readonly FileLineRanges[];
}

const EMPTY: DockLinePicks = { pending: {}, saved: [] };

export const DockLinePicks = {
  empty: EMPTY,
  setLines(picks: DockLinePicks, path: string, lines: readonly number[], included: boolean): DockLinePicks {
    const current = picks.pending[path] ?? [];
    const next = included ? [...new Set([...current, ...lines])] : current.filter(line => !lines.includes(line));
    return { ...picks, pending: { ...picks.pending, [path]: next } };
  },
  pendingRanges(picks: DockLinePicks): FileLineRanges[] {
    return Object.entries(picks.pending).flatMap(([path, lines]) => lines.length ? [FileLineRanges.fromNumbers(path, lines)] : []);
  },
  keep(picks: DockLinePicks, lines: FileLineRanges): DockLinePicks {
    const key = FileLineRanges.key(lines);
    return { pending: { ...picks.pending, [lines.path]: [] }, saved: [...picks.saved.filter(saved => FileLineRanges.key(saved) !== key), lines] };
  },
  clear(picks: DockLinePicks, path: string): DockLinePicks {
    return { ...picks, pending: { ...picks.pending, [path]: [] } };
  },
  remove(picks: DockLinePicks, lines: FileLineRanges): DockLinePicks {
    const key = FileLineRanges.key(lines);
    return { ...picks, saved: picks.saved.filter(saved => FileLineRanges.key(saved) !== key) };
  },
};

const byThread = new Map<string, DockLinePicks>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export default function useDockLinePicks(threadId: string | null) {
  const picks = useSyncExternalStore(subscribe, () => (threadId && byThread.get(threadId)) || DockLinePicks.empty, () => DockLinePicks.empty);
  const update = useCallback((change: (current: DockLinePicks) => DockLinePicks) => {
    if (!threadId) return;
    byThread.set(threadId, change(byThread.get(threadId) ?? DockLinePicks.empty));
    for (const listener of listeners) listener();
  }, [threadId]);
  return { picks, update };
}
