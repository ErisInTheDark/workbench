/*
 * Exports:
 * - default useUserAvailability: the app's away fact as this tab should show it (its own pending change first), whether it
 *   is known yet, the observation failure, and the intent that changes it.
 */
"use client";

import { useRef, useState } from "react";
import { useWorkbenchWorkspace } from "../../components/workbench/WorkbenchWorkspaceContext";
import useWorkspaceObservation from "./use-workspace-observation";

export default function useUserAvailability() {
  const workspace = useWorkbenchWorkspace();
  const observed = useWorkspaceObservation(workspace, { kind: "userAvailability" });
  const [pending, setPending] = useState<{ id: number; away: boolean } | null>(null);
  const nextRequest = useRef(0);
  const fact = observed.value?.data ?? null;
  const setAway = (away: boolean) => {
    const request = { id: ++nextRequest.current, away };
    setPending(request);
    void workspace.rpc.requestRaw({ method: "app/availability/set", params: { away } })
      .catch((error: unknown) => { console.error("Workbench availability change failed.", error); })
      .finally(() => { setPending(current => current?.id === request.id ? null : current); });
  };
  return {
    away: pending?.away ?? fact?.away ?? false,
    known: fact !== null,
    failure: observed.failure,
    setAway,
  };
}
