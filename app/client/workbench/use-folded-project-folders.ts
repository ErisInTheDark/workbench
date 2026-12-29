/*
 * Exports:
 * - default useFoldedProjectFolders: which daemon folders this browser folds into the end of their project's picker
 *   section, and toggling one.
 */
import { useCallback } from "react";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { useWorkbenchClientState, useWorkbenchClientStateController } from "../components/workbench/workbench-client-state-context";

function folderKey(folder: ProjectLocationReference) {
  return `${folder.daemonId}\0${folder.projectId}`;
}

export default function useFoldedProjectFolders() {
  const controller = useWorkbenchClientStateController();
  const folded = useWorkbenchClientState(state => state.records.flatMap(record => (
    record.kind === "foldedProjectFolder" ? [folderKey(record.folder)] : []
  )));
  const folds = useCallback((folder: ProjectLocationReference) => folded.includes(folderKey(folder)), [folded]);
  const toggle = useCallback((folder: ProjectLocationReference) => {
    const record = { kind: "foldedProjectFolder", folder } as const;
    void (folds(folder) ? controller.delete(record) : controller.put(record)).catch((error: unknown) => {
      console.error("Workbench folded project folder persistence failed.", error);
    });
  }, [controller, folds]);
  return { folds, toggle };
}
