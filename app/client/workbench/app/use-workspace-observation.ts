/*
 * Exports:
 * - default useWorkspaceObservation: observe one workspace query for a component's lifetime and render its latest snapshot,
 *   never a previous query's.
 */
"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { WorkspaceQuery } from "workbench-shared/workbench/workspace/workspace-observation";
import type WorkbenchWorkspaceClient from "./WorkbenchWorkspaceClient";
import type { WorkspaceQueryHandle, WorkspaceQuerySnapshot } from "./WorkbenchWorkspaceClient";

const PENDING: WorkspaceQuerySnapshot = { phase: "pending", failure: null, value: null };

/** The observation follows the query's meaning, so an inline query object is fine; an equal one never re-observes. Null observes nothing. */
export default function useWorkspaceObservation<Query extends WorkspaceQuery>(
  workspace: WorkbenchWorkspaceClient | null,
  query: Query | null,
): WorkspaceQuerySnapshot<Query["kind"]> {
  const key = query ? JSON.stringify(query) : null;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` is the query's meaning; its identity is noise.
  const stableQuery = useMemo(() => query, [key]);
  const [observed, setObserved] = useState<{ key: string; handle: WorkspaceQueryHandle<Query["kind"]> } | null>(null);
  useEffect(() => {
    if (!workspace || !stableQuery || key === null) {
      setObserved(null);
      return;
    }
    const next = workspace.observe(stableQuery);
    setObserved({ key, handle: next });
    return () => next.release();
  }, [stableQuery, workspace]);
  // Until the new query's subscription is set, the previous one's data answers another question: stay pending.
  const handle = observed?.key === key ? observed.handle : null;
  const read = () => (handle?.getSnapshot() ?? PENDING) as WorkspaceQuerySnapshot<Query["kind"]>;
  const subscribe = useCallback((listener: () => void) => handle ? handle.subscribe(listener) : () => {}, [handle]);
  return useSyncExternalStore(subscribe, read, read);
}
