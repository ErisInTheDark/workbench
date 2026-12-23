/*
 * Exports:
 * - useProjects: read logical projects, groups, folders, summaries, whether facts first landed, and the mounted client's project selection.
 * - useProject: read one logical project by id; members read the project owning a folder location, one project's summary,
 *   and `contextual`, the project the surrounding content belongs to (see ContextualProjectProvider).
 * - ContextualProjectContext: the nearest provided ContextualProject.
 */
"use client";

import { createContext, useContext, useSyncExternalStore } from "react";
import type ContextualProject from "../../workbench/project/ContextualProject";

import type { WorkbenchLogicalProject, WorkbenchLogicalProjectSummary } from "workbench-shared/types";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import type { WorkbenchProjectThreadSummaries } from "workbench-shared/workbench/thread/thread-state";
import type ProjectFactsStore from "../../workbench/project/ProjectFactsStore";
import type { ProjectGroupFacts } from "../../workbench/project/ProjectFactsStore";
import { NO_PROJECT_SELECTION } from "../../workbench/project/project-selection";
import WorkbenchClientContext, { type WorkbenchClientController } from "./workbench-client-context";

export const ContextualProjectContext = createContext<ContextualProject | null>(null);

const EMPTY_SUBSCRIBE = (_listener: () => void) => () => {};
const NO_SELECTION = () => NO_PROJECT_SELECTION;
const NO_PROJECTS: readonly WorkbenchLogicalProject[] = [];
const NO_GROUPS: ProjectGroupFacts = { phase: "pending", data: null };
const EMPTY_PROJECT_THREAD_SUMMARIES: WorkbenchProjectThreadSummaries = { projects: [] };

function useFacts<Value>(read: (store: ProjectFactsStore) => Value, fallback: Value, explicitClient?: WorkbenchClientController) {
  const providedClient = useContext(WorkbenchClientContext);
  const store = (explicitClient ?? providedClient)?.mounted?.projectFacts ?? null;
  const getSnapshot = () => store ? read(store) : fallback;
  return useSyncExternalStore(store?.subscribe ?? EMPTY_SUBSCRIBE, getSnapshot, getSnapshot);
}

export function useProjects(explicitClient?: WorkbenchClientController) {
  return useFacts(store => store.getProjects(), NO_PROJECTS, explicitClient);
}

useProjects.groups = function useProjectGroups(explicitClient?: WorkbenchClientController) {
  return useFacts(store => store.getGroups(), NO_GROUPS, explicitClient);
};

/** Daemon folder catalogues and unregistered folders; null until project facts first land. */
useProjects.folders = function useProjectFolders(explicitClient?: WorkbenchClientController) {
  return useFacts(store => store.getFolders(), null, explicitClient);
};

/** True once the mounted client's first project facts arrived or failed; false before, and while none is mounted. */
useProjects.landed = function useProjectsLanded(explicitClient?: WorkbenchClientController) {
  return useFacts(store => store.getData() !== undefined || Boolean(store.getFailure()), false, explicitClient);
};

useProjects.threads = function useProjectThreads(explicitClient?: WorkbenchClientController) {
  const providedClient = useContext(WorkbenchClientContext);
  const store = (explicitClient ?? providedClient)?.mounted?.threadSidebar ?? null;
  const getSnapshot = store?.getProjectThreadSummaries ?? (() => EMPTY_PROJECT_THREAD_SUMMARIES);
  return useSyncExternalStore(store?.subscribe ?? EMPTY_SUBSCRIBE, getSnapshot, getSnapshot);
};

const NO_SUMMARIES: Readonly<Record<string, WorkbenchLogicalProjectSummary>> = {};

/** Every logical project's summary by project id. */
useProjects.summaries = function useProjectSummaries(explicitClient?: WorkbenchClientController) {
  return useFacts(store => store.getData()?.summaries ?? NO_SUMMARIES, NO_SUMMARIES, explicitClient);
};

/** The mounted client's one project selection, the same one its rows query was built from. */
useProjects.selection = function useProjectSelection(explicitClient?: WorkbenchClientController) {
  const providedClient = useContext(WorkbenchClientContext);
  const store = (explicitClient ?? providedClient)?.mounted?.projectSelection ?? null;
  const getSnapshot = store?.getSnapshot ?? NO_SELECTION;
  return useSyncExternalStore(store?.subscribe ?? EMPTY_SUBSCRIBE, getSnapshot, getSnapshot);
};

export function useProject(id: string | null | undefined) {
  return useFacts(store => id ? store.getProject(id) : null, null);
}

/** The project the surrounding content belongs to; null outside any ContextualProjectProvider. */
useProject.contextual = function useContextualProject() {
  return useContext(ContextualProjectContext);
};

useProject.forLocation = function useProjectForLocation(location: ProjectLocationReference | null | undefined) {
  return useFacts(store => location ? store.getForLocation(location) : null, null);
};

useProject.summary = function useProjectSummary(id: string | null | undefined) {
  return useFacts(store => id ? store.getSummary(id) : null, null);
};
