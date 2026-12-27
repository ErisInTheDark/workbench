/*
 * Exports:
 * - ProjectSelectionFacts: the project, group, listing, sidebar and attached daemon facts a project selection derives from.
 * - ChatProject: the attached daemon's logical daemon project and location, where new chats launch.
 * - ProjectSelection: the route's displayed projects (never ones living only in submodule folders), project tiers, selected ids (always including the chat project) and projects,
 *   create-thread project and chat project.
 * - NO_PROJECT_SELECTION: the selection without a mounted client.
 * - resolveProjectSelection: derive the project selection from the route and its facts, falling back to listed rows and sidebars while groups are not current.
 */
import type {
  WorkbenchLogicalProject, WorkbenchLogicalProjectSummary, WorkbenchLogicalThreadRow, WorkbenchProjectOption,
} from "workbench-shared/types";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import type { WorkbenchRoute } from "workbench-shared/workbench/navigation/workbench-route";
import type { WorkbenchProjectThreadSummaries } from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchProjectThreadRowSidebars } from "workbench-shared/workbench/thread/thread-sidebar-row";
import type { ProjectGroupFacts } from "./ProjectFactsStore";
import { isDaemonProject } from "workbench-shared/workbench/project/daemon-owned-project";
import { isLaunchLocation, isNestedLocation } from "workbench-shared/workbench/project/workbench-project-projection";
import { resolveSelectedProjectIds } from "../../components/workbench/project-sidebar-groups";

export interface ProjectSelectionFacts {
  route: Pick<WorkbenchRoute, "selectedProjectIds" | "logical">;
  logicalProjects: readonly WorkbenchLogicalProject[];
  physicalProjects: readonly WorkbenchProjectOption[];
  groups: ProjectGroupFacts;
  logicalSummaries: Readonly<Record<string, WorkbenchLogicalProjectSummary>>;
  rows: readonly WorkbenchLogicalThreadRow[];
  rowsLoading: boolean;
  sidebars: WorkbenchProjectThreadRowSidebars;
  summaries: WorkbenchProjectThreadSummaries;
  /** Logical projects own thread creation when the app presentation is mounted. */
  presentationMode: boolean;
  browseLocation: ProjectLocationReference | null;
  /** The app's same-device daemon; its daemon project holds chats and stays selected. Null until known. */
  attachedDaemonId: string | null;
}

/** The logical daemon project of the app's same-device daemon, where new chats launch. */
export interface ChatProject {
  project: WorkbenchLogicalProject;
  location: ProjectLocationReference;
}

export interface ProjectSelection {
  /** Logical projects when any exist (or no physical ones do); undefined selects the physical folder sidebar. */
  displayedLogicalProjects: readonly WorkbenchLogicalProject[] | undefined;
  orderedProjectIds: readonly string[];
  unarchivedProjectIds: readonly string[];
  unsettledProjectIds: readonly string[];
  selectionProjectIds: readonly string[];
  /** A default selection waits for its first listing while groups are not current. */
  pending: boolean;
  selectedLogicalProject: WorkbenchLogicalProject | null;
  selectedLogicalProjects: readonly WorkbenchLogicalProject[];
  selectedPhysicalProjects: readonly WorkbenchProjectOption[];
  createProjectId: string;
  /** Null until the attached daemon and its daemon project are known. */
  chatProject: ChatProject | null;
}

/** No mounted client: nothing is displayed or selected. */
export const NO_PROJECT_SELECTION: ProjectSelection = {
  displayedLogicalProjects: [], orderedProjectIds: [], unarchivedProjectIds: [], unsettledProjectIds: [],
  selectionProjectIds: [], pending: false, selectedLogicalProject: null, selectedLogicalProjects: [],
  selectedPhysicalProjects: [], createProjectId: "", chatProject: null,
};

function resolveChatProject(projects: readonly WorkbenchLogicalProject[] | undefined, daemonId: string | null): ChatProject | null {
  if (!daemonId) return null;
  for (const project of projects ?? []) {
    if (!isDaemonProject(project.matchKey)) continue;
    const location = project.locations.find(item => item.daemonId === daemonId && item.project);
    if (location) return { project, location: location.target };
  }
  return null;
}

export function resolveProjectSelection(facts: ProjectSelectionFacts): ProjectSelection {
  const { route, logicalProjects, physicalProjects } = facts;
  // A project living only in submodule folders is worked through the folders containing them.
  const listedLogicalProjects = logicalProjects.filter(project => !project.locations.length
    || project.locations.some(location => !isNestedLocation(location)));
  const displayedLogicalProjects = listedLogicalProjects.length || !physicalProjects.length ? listedLogicalProjects : undefined;
  const chatProject = resolveChatProject(displayedLogicalProjects, facts.attachedDaemonId);
  const groups = displayedLogicalProjects && (facts.groups.phase === "current" || facts.groups.phase === "stale")
    ? facts.groups.data : null;
  const unarchivedProjectIds = [...new Set<string>(groups?.unarchivedProjectIds
    ?? (displayedLogicalProjects
      ? facts.rows.filter(row => row.entry.entryKind !== "subagent" && !row.entry.metadata.archived)
        .map(row => row.logicalProjectId)
      : facts.sidebars.projects.flatMap(sidebar => sidebar.entries
        .filter(entry => entry.entryKind !== "subagent" && !entry.metadata.archived)
        .map(() => sidebar.projectId))))];
  const unsettledProjectIds = [...new Set<string>(groups?.unsettledProjectIds
    ?? (displayedLogicalProjects
      ? displayedLogicalProjects.filter(project => facts.logicalSummaries[project.id]?.unsettledThreads.length)
        .map(project => project.id)
      : facts.summaries.projects.filter(summary => summary.unsettledThreads.length).map(summary => summary.projectId)))];
  const displayedIds = (displayedLogicalProjects ?? physicalProjects).map(project => project.id);
  const chosenProjectIds = resolveSelectedProjectIds(displayedIds, route.selectedProjectIds, new Set(unarchivedProjectIds));
  const selectionProjectIds = chatProject && !chosenProjectIds.includes(chatProject.project.id)
    ? [...chosenProjectIds, chatProject.project.id] : chosenProjectIds;
  const selectedLogicalProjects = selectionProjectIds.flatMap(id => {
    const project = displayedLogicalProjects?.find(candidate => candidate.id === id);
    return project?.locations.some(isLaunchLocation) ? [project] : [];
  });
  const selectedPhysicalProjects = selectionProjectIds.flatMap(id => {
    const project = physicalProjects.find(candidate => candidate.id === id);
    return project ? [project] : [];
  });
  const selectedLogicalProject = logicalProjects.find(project => project.id === route.logical?.projectId) ?? null;
  return {
    displayedLogicalProjects,
    orderedProjectIds: groups?.orderedProjectIds ?? displayedIds,
    unarchivedProjectIds,
    unsettledProjectIds,
    selectionProjectIds,
    pending: route.selectedProjectIds === null && !groups && facts.rowsLoading,
    selectedLogicalProject,
    selectedLogicalProjects,
    selectedPhysicalProjects,
    createProjectId: facts.presentationMode
      ? (selectedLogicalProject ?? selectedLogicalProjects[0])?.locations
        .find(isLaunchLocation)?.target.projectId ?? facts.browseLocation?.projectId ?? ""
      : selectedPhysicalProjects[0]?.id || "",
    chatProject,
  };
}
