/*
 * Exports:
 * - WorkbenchClientStateContext: current browser state owner context with intentional memory-only Next default. Keywords: browser, state, React, context.
 * - useWorkbenchClientStateController: read the current browser state owner. Keywords: browser, state, React, controller.
 * - useWorkbenchClientState: select one fact from the browser state, re-rendering only when that fact changes.
 * - useWorkbenchGlobalPreference: read and persist one global preference, held per tab until app state can store it.
 */
"use client";

import { createContext, useCallback, useContext, useRef, useState, useSyncExternalStore } from "react";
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

/**
 * Stored choices follow every tab; an app server older than `sinceVersion` cannot store the key, so the choice lives
 * in this component until it reloads.
 */
export function useWorkbenchGlobalPreference<Key extends GlobalPreferenceKey>(
  key: Key,
  fallback: GlobalPreferenceValue<Key>,
  sinceVersion: number,
) {
  const controller = useWorkbenchClientStateController();
  const canPersist = useWorkbenchClientState(state => state.schemaVersion >= sinceVersion);
  const stored = useWorkbenchClientState(state => {
    for (const record of state.records) {
      if (record.kind === "globalPreference" && record.preference.key === key) return record.preference.value as GlobalPreferenceValue<Key>;
    }
    return fallback;
  });
  const [unpersisted, setUnpersisted] = useState(fallback);
  const set = useCallback((next: GlobalPreferenceValue<Key>) => {
    if (!canPersist) {
      setUnpersisted(next);
      return;
    }
    const preference = { key, value: next } as WorkbenchGlobalPreference;
    void controller.put({ kind: "globalPreference", preference }).catch((error: unknown) => {
      console.error(`Workbench ${key} preference persistence failed.`, error);
    });
  }, [canPersist, controller, key]);
  return [canPersist ? stored : unpersisted, set] as const;
}
