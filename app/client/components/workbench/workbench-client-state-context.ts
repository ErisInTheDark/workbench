/*
 * Exports:
 * - WorkbenchClientStateContext: current browser state owner context with intentional memory-only Next default. Keywords: browser, state, React, context.
 * - useWorkbenchClientStateController: read the current browser state owner. Keywords: browser, state, React, controller.
 * - useWorkbenchClientState: select one fact from the browser state, re-rendering only when that fact changes.
 * - useWorkbenchGlobalPreference: read and persist one global preference.
 */
"use client";

import { createContext, useCallback, useContext, useRef, useSyncExternalStore } from "react";
import type { WorkbenchGlobalPreference } from "workbench-shared/state/workbench-client-state";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";

import WorkbenchClientStateController, { type WorkbenchClientStateSnapshot } from "../../workbench/state/WorkbenchClientStateController";

type GlobalPreferenceKey = WorkbenchGlobalPreference["key"];
type GlobalPreferenceValue<Key extends GlobalPreferenceKey> = WorkbenchGlobalPreference extends infer Preference
  ? Preference extends { key: infer Keys; value: infer Value } ? Key extends Keys ? Value : never : never
  : never;

const memoryController = new WorkbenchClientStateController({ mode: "memory" });

export const WorkbenchClientStateContext = createContext(memoryController);

export function useWorkbenchClientStateController() {
  return useContext(WorkbenchClientStateContext);
}

/**
 * `select` may be an inline arrow: an equal selection keeps its previous identity, so writes elsewhere in the state
 * (a composer draft autosave, another preference) re-render nothing here.
 */
export function useWorkbenchClientState<Value>(select: (state: WorkbenchClientStateSnapshot) => Value): Value {
  const controller = useWorkbenchClientStateController();
  const kept = useRef<{ value: Value } | null>(null);
  const read = useCallback(() => {
    const next = select(controller.getSnapshot());
    if (kept.current && areDeeplyEqual(kept.current.value, next)) return kept.current.value;
    kept.current = { value: next };
    return next;
  }, [controller, select]);
  return useSyncExternalStore(controller.subscribe, read, read);
}

/** Stored choices follow every tab. */
export function useWorkbenchGlobalPreference<Key extends GlobalPreferenceKey>(
  key: Key,
  fallback: GlobalPreferenceValue<Key>,
) {
  const controller = useWorkbenchClientStateController();
  const stored = useWorkbenchClientState(state => {
    for (const record of state.records) {
      if (record.kind === "globalPreference" && record.preference.key === key) return record.preference.value as GlobalPreferenceValue<Key>;
    }
    return fallback;
  });
  const set = useCallback((next: GlobalPreferenceValue<Key>) => {
    const preference = { key, value: next } as WorkbenchGlobalPreference;
    void controller.put({ kind: "globalPreference", preference }).catch((error: unknown) => {
      console.error(`Workbench ${key} preference persistence failed.`, error);
    });
  }, [controller, key]);
  return [stored, set] as const;
}
