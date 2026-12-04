/*
 * Exports:
 * - default useHiddenLimitAllowances: which model allowances this browser hides from its usage surfaces, and toggling one.
 */
import { useCallback } from "react";
import appStateReleases from "workbench-shared/state/workbench-app-state-releases";
import type { WorkbenchHarness } from "workbench-shared/types";
import type { WorkbenchRateLimitWindow } from "workbench-shared/workbench/provider/provider-account";
import { useWorkbenchClientState, useWorkbenchClientStateController } from "../components/workbench/workbench-client-state-context";

type Allowance = Pick<WorkbenchRateLimitWindow, "models">;

/** Providers name models in their own casing; one hide covers every window and account naming that model. */
function storedModels(window: Allowance) {
  return window.models?.toLowerCase() ?? null;
}

/**
 * Only windows a subset of models spends can hide; hiding is display only, so caps still follow every window. An app
 * server older than the release cannot store hides, so toggling waits for it.
 */
export default function useHiddenLimitAllowances() {
  const controller = useWorkbenchClientStateController();
  const canPersist = useWorkbenchClientState(state => state.schemaVersion >= appStateReleases.hiddenLimitAllowances.version);
  const hidden = useWorkbenchClientState(state => state.records.flatMap(record => (
    record.kind === "hiddenLimitAllowance" ? [`${record.harness}\0${record.models}`] : []
  )));
  const hides = useCallback((harness: WorkbenchHarness, window: Allowance) => {
    const models = storedModels(window);
    return models !== null && hidden.includes(`${harness}\0${models}`);
  }, [hidden]);
  const toggle = useCallback((harness: WorkbenchHarness, window: Allowance) => {
    const models = storedModels(window);
    if (!canPersist || models === null) return;
    const allowance = { kind: "hiddenLimitAllowance", harness, models } as const;
    void (hides(harness, window) ? controller.delete(allowance) : controller.put(allowance)).catch((error: unknown) => {
      console.error("Workbench hidden limit allowance persistence failed.", error);
    });
  }, [canPersist, controller, hides]);
  return { canToggle: canPersist, hides, toggle };
}
