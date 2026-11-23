/*
 * Exports:
 * - default useProviderRuntimes: follow a daemon's shared provider runtime store, reading it fresh when a row mounts.
 */
"use client";

import { useEffect, useSyncExternalStore } from "react";
import type WorkbenchDaemonClient from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import ProviderRuntimesController from "../../workbench/ProviderRuntimesController";

export default function useProviderRuntimes(daemon: WorkbenchDaemonClient) {
  const controller = ProviderRuntimesController.for(daemon.providerRuntimes);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => { controller.check(); }, [controller]);
  return { ...state, check: controller.check, install: controller.install };
}
