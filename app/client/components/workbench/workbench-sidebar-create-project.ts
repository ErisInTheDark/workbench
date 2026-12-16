/*
 * Exports:
 * - SidebarCreateTarget: the selected logical/physical project and exact logical-project folder for sidebar task creation.
 * - resolveSidebarCreateTarget: pick the latest selected non-daemon project's creation target, with stable selected fallbacks.
 */
import type { PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import type { WorkbenchLogicalProject, WorkbenchProjectOption } from "workbench-shared/types";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { preferredTaskLaunchTarget } from "workbench-shared/workbench/project/workbench-project-projection";

export interface SidebarCreateTarget {
  location: ProjectLocationReference | null;
  project: WorkbenchLogicalProject | WorkbenchProjectOption;
}

export function resolveSidebarCreateTarget({
  createProjectId,
  logicalProject,
  logicalProjects,
  projects,
  presentation,
  selectedOwnerProjectId,
  selectedProjectIds,
}: {
  createProjectId: string | undefined;
  logicalProject: WorkbenchLogicalProject | null | undefined;
  logicalProjects: readonly WorkbenchLogicalProject[] | undefined;
  presentation?: PresentationSnapshot | null;
  projects: readonly WorkbenchProjectOption[];
  selectedOwnerProjectId?: string;
  selectedProjectIds: readonly string[];
}): SidebarCreateTarget | null {
  const selectedSet = new Set(selectedProjectIds);
  if (!logicalProject && !logicalProjects) {
    const tasks = projects.filter(({ kind }) => kind !== "daemon");
    const project = tasks.find(({ id }) => id === selectedOwnerProjectId && selectedSet.has(id))
      ?? tasks.find(({ id }) => id === createProjectId && selectedSet.has(id));
    return project ? { location: null, project } : null;
  }
  return preferredTaskLaunchTarget(
    logicalProjects ?? (logicalProject ? [logicalProject] : []),
    selectedProjectIds,
    presentation,
  );
}
