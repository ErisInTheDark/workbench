/*
 * Exports:
 * - default WorkbenchSidebarPane: the workbench sidebar: a fixed header, a panel-tabs footer, and between them (and
 *   fading under both and under section headers stacked at its edges) the threads, git, explorer or reload panel, sliding
 *   towards the picked pill as it switches. On
 *   desktop the active tab brings its panel forward, and choosing the git panel or a folder in it opens that folder's git
 *   tab. A pointer moving over it holds thread placement.
 */
"use client";

import { useEffect, useRef, type ComponentProps, type ReactNode } from "react";

import type { WorkbenchLogicalThreadRow } from "workbench-shared/types";
import {
  createNewProjectRoute, createToggledProjectSelectionRoute, type WorkbenchRoute,
} from "workbench-shared/workbench/navigation/workbench-route";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { isNestedLocation } from "workbench-shared/workbench/project/workbench-project-projection";
import useMediaQuery from "../../workbench/dom/layout/use-media-query";
import { useWorkbenchNavigate, useWorkbenchProjectNavigation } from "../../workbench/navigation/use-workbench-project-navigation";
import { MOBILE_MEDIA_QUERY } from "../../workbench/state/mobile-pane-url-state";
import DropTargetBoundary from "./drag/DropTargetBoundary";
import { useWorkbenchExplorer } from "./explorer/workbench-explorer-context";
import WorkbenchExplorerSection from "./explorer/WorkbenchExplorerSection";
import WorkbenchGitSidebar from "./git/WorkbenchGitSidebar";
import ProjectSidebar from "./ProjectSidebar";
import WorkbenchReloadPanel from "./reload/WorkbenchReloadPanel";
import SidebarEdgeStacks from "./sidebar/SidebarEdgeStacks";
import SidebarLoadingSkeleton from "./SidebarLoadingSkeleton";
import useSidebarPointerHold from "./sidebar/use-sidebar-pointer-hold";
import useSidebarPanelSlide from "./sidebar/use-sidebar-panel-slide";
import { sidebarPanelForRoute, type WorkbenchSidebarPanel } from "./sidebar/sidebar-panel";
import WorkbenchSidebarFooter from "./sidebar/WorkbenchSidebarFooter";
import WorkbenchSidebarHeader from "./sidebar/WorkbenchSidebarHeader";
import { useProjects } from "./use-projects";
import { useWorkbenchClientController } from "./workbench-client-context";
import { DraftThreadIcon } from "./workbench-icons";
import { useWorkbenchSidebarPreferences } from "./workbench-sidebar-preferences-context";
import WorkbenchFolderSidebar from "./WorkbenchFolderSidebar";
import WorkbenchSidebarSectionDisclosure from "./WorkbenchSidebarSectionDisclosure";
import WorkbenchThreadSidebar from "./WorkbenchThreadSidebar";
import WorkbenchThreadSidebarActionsProvider from "./WorkbenchThreadSidebarActions";

type ThreadSidebarProps = ComponentProps<typeof WorkbenchThreadSidebar>;
type ActionsProps = ComponentProps<typeof WorkbenchThreadSidebarActionsProvider>;
type ReloadPanelProps = ComponentProps<typeof WorkbenchReloadPanel>;

/** Desktop tabs pick the panel once per tab change, so a footer pick stays until the next tab. Mobile never follows tabs. */
function useTabPanel (route: WorkbenchRoute, mobile: boolean, setPanel: (panel: WorkbenchSidebarPanel) => void) {
  const panel = sidebarPanelForRoute(route);
  const tab = `${route.view}\0${route.filePath}\0${route.view === "thread" ? JSON.stringify(route.threadTarget) : ""}`;
  const followed = useRef<string | null>(null);
  useEffect(() => {
    if (mobile || followed.current === tab) return;
    followed.current = tab;
    if (panel) setPanel(panel);
  }, [mobile, panel, setPanel, tab]);
}

export default function WorkbenchSidebarPane ({
  activeProjectId, appRuntime, askAgentWithReferences,
  collapsed, createThread, currentFilePath,
  onFileDeleted, onOpenQualifiedThread, onOpenThread,
  onPresentationDraftDeleted, onThreadSettled, projectSourceError,
  renderThreadTooltipDetails, route,
  viewedProjectId,
}: {
  activeProjectId: ActionsProps["projectId"];
  appRuntime: ReloadPanelProps["appRuntime"];
  askAgentWithReferences: ReloadPanelProps["onAskAgent"];
  collapsed: boolean;
  createThread: ThreadSidebarProps["onCreateThread"];
  /** The file the main pane shows, highlighted in the explorer. */
  currentFilePath: string;
  /** Close the views of a file the explorer deleted or a new file it discarded. */
  onFileDeleted: (path: string) => void;
  /** Context-menu "Open" for a listed thread row; row clicks follow their hrefs. */
  onOpenQualifiedThread: (row: WorkbenchLogicalThreadRow, selectedLogicalProjectId: string | null) => void;
  onOpenThread: ActionsProps["onOpenThread"];
  onPresentationDraftDeleted: NonNullable<ActionsProps["onPresentationDraftDeleted"]>;
  onThreadSettled: ActionsProps["onThreadSettled"];
  projectSourceError: string;
  renderThreadTooltipDetails: ThreadSidebarProps["renderThreadTooltipDetails"];
  route: WorkbenchRoute;
  viewedProjectId: string;
}) {
  const client = useWorkbenchClientController();
  const explorer = useWorkbenchExplorer();
  const physicalProjects = explorer.projects;
  const browseLocation = explorer.browseLocation ?? null;
  const browseProjectId = browseLocation?.projectId ?? explorer.currentProjectId;
  const projectHref = useWorkbenchProjectNavigation();
  const navigate = useWorkbenchNavigate();
  const { preferences, setPanel } = useWorkbenchSidebarPreferences();
  const mobile = useMediaQuery(MOBILE_MEDIA_QUERY);
  const pointerHold = useSidebarPointerHold();
  useTabPanel(route, mobile, setPanel);
  const panel = preferences.panel;
  const slide = useSidebarPanelSlide(panel);
  const selection = useProjects.selection();
  // An explicit route selection resolves to nothing until project facts first land; that is loading, not "none".
  const projectsLanded = useProjects.landed();
  const selectionLoading = !selection.selectionProjectIds.length && (selection.pending || !projectsLanded);
  const projectOrder = (selection.displayedLogicalProjects ?? physicalProjects).map(project => project.id);
  const toggleProject = (projectId: string) => navigate(
    createToggledProjectSelectionRoute(route, selection.selectionProjectIds, projectId, projectOrder),
    { selection: "exact", keepMobileSidebar: true },
  );
  const unarchivedProjectIds = new Set(selection.unarchivedProjectIds);
  const unsettledProjectIds = new Set(selection.unsettledProjectIds);
  const presentation = client.mounted?.presentationClient?.snapshot();
  const navigator = client.mounted?.projectNavigator;
  const daemonRuntime = client.controls?.daemonRuntime ?? null;
  // A daemon project's workspace is agent scratch: no working tree or explorer to browse. Submodule folders browse and
  // commit through the folder containing them.
  const folderOptions = (navigator?.folderOptions([...selection.selectionProjectIds]) ?? [])
    .filter(folder => folder.project?.kind !== "daemon" && !isNestedLocation(folder));
  const projects = (
    <ProjectSidebar
      activeProjectId={viewedProjectId}
      selectedProjectIds={selection.selectionProjectIds}
      orderedProjectIds={selection.orderedProjectIds}
      unsettledProjectIds={unsettledProjectIds}
      unarchivedProjectIds={unarchivedProjectIds}
      emptySelectionMessage={route.selectedProjectIds?.length === 0
        ? "No projects selected." : route.selectedProjectIds === null
          && !selection.selectionProjectIds.length && !selection.pending
          ? "No projects have unarchived threads." : undefined}
      logicalProjects={selection.displayedLogicalProjects}
      logicalError={[presentation?.error, projectSourceError].filter(Boolean).join(" ") || null}
      logicalLoading={presentation?.phase === "loading"}
      onToggleProject={toggleProject}
      createProjectHref={projectHref(createNewProjectRoute())}
      createProjectSelected={route.view === "new-project"}
      homeSelected={route.view === "home"}
      lockedProjectId={selection.chatProject?.project.id ?? null}
      projects={physicalProjects}
    />
  );
  /** Desktop git choices open the folder's git tab, unless the focused tab already shows its git. */
  const openGit = (location: ProjectLocationReference | null) => {
    if (mobile || !navigator || !location) return false;
    const shown = route.view === "git" ? navigator.gitLocationFor(route) : null;
    if (shown?.daemonId === location.daemonId && shown.projectId === location.projectId) return false;
    navigate(navigator.gitRoute(route, location));
    return true;
  };
  const choosePanel = (next: WorkbenchSidebarPanel) => {
    setPanel(next);
    if (next === "git") openGit(browseLocation);
  };
  const folder = (content: (location: ProjectLocationReference) => ReactNode) => folderOptions.length ? (
    <WorkbenchFolderSidebar
      folders={folderOptions}
      label="Choose folder"
      onSelect={location => {
        if (panel === "git" && openGit(location)) return;
        navigate({
          ...route,
          folderAddress: navigator?.folderAddressFor(location, route) ?? null,
        }, { keepMobileSidebar: true });
      }}
      selected={browseLocation}
    >
      {browseLocation ? content(browseLocation) : (
        <p className="m-0 px-2 py-1 text-[0.8rem] leading-5 text-fg/muted">Choose a folder to see its changes and files.</p>
      )}
    </WorkbenchFolderSidebar>
  ) : (
    <p className="m-0 px-2 py-1 text-[0.8rem] leading-5 text-fg/muted">Select a project with a folder to browse.</p>
  );
  return (
    <aside {...pointerHold} className={`
      grid h-dvh w-screen min-w-0 shrink-0 select-none grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto]
      overflow-hidden pr-5 text-[0.95rem] leading-6 md:sticky md:top-0 md:h-screen md:w-auto md:self-start md:pr-6
      ${collapsed ? "md:hidden" : ""}
    `}>
      <WorkbenchSidebarHeader />
      <SidebarEdgeStacks className="col-start-1 row-[1/4]">
      <DropTargetBoundary className={`
        scrollbar-hover-reveal scrollbar-reveal-contained scroll-fade-y flex min-h-0 min-w-0 flex-col overflow-x-hidden overflow-y-auto pr-2 pt-16
        ${panel === "threads" ? "pb-13" : "pb-16"}
        [--scroll-fade-top:2.75rem] [--scroll-fade-bottom:2.5rem]
      `}>
        <div ref={slide.container} className="relative flex min-w-0 shrink-0 flex-col">
          <div ref={slide.overlay} aria-hidden="true" className="pointer-events-none absolute inset-0 z-20" />
          <WorkbenchThreadSidebarActionsProvider
            onPresentationDraftDeleted={onPresentationDraftDeleted}
            onOpenThread={onOpenThread}
            onOpenQualifiedThread={row => onOpenQualifiedThread(row, route.logical?.projectId ?? null)}
            onThreadSettled={onThreadSettled}
            projectId={activeProjectId}
          >
            {panel === "reload" ? null : <div {...slide.part} className="min-w-0 shrink-0">{projects}</div>}
            {panel === "threads" ? <div {...slide.part} className="min-w-0 shrink-0">
              <section>
                <WorkbenchSidebarSectionDisclosure
                  contentClassName="space-y-2"
                  icon={DraftThreadIcon}
                  preferenceKey="threadsOpen"
                  title="Threads"
                >
                  {selectionLoading ? <SidebarLoadingSkeleton ariaLabel="Loading threads" rows={5} /> : <WorkbenchThreadSidebar
                    attachedDaemonId={client.mounted?.networkClient?.snapshot().snapshot?.daemon?.daemonId ?? null}
                    chatTarget={selection.chatProject}
                    createProjectId={selection.createProjectId}
                    emptySelectionMessage={route.selectedProjectIds === null ? "No projects have unarchived threads." : undefined}
                    logicalProject={selection.selectedLogicalProject}
                    logicalProjects={selection.displayedLogicalProjects}
                    presentation={presentation?.data}
                    controls={client.controls}
                    selectedLocation={browseLocation}
                    currentTarget={route.view === "thread" ? route.threadTarget : null}
                    onCreateThread={createThread}
                    projectId={browseProjectId}
                    projects={physicalProjects}
                    renderThreadTooltipDetails={renderThreadTooltipDetails}
                    selectedOwnerProjectId={route.view === "thread"
                      ? route.logical?.threadOwnerProjectId ?? (route.threadOwnerProjectId || route.projectId)
                      : viewedProjectId}
                    selectedProjectIds={selection.selectionProjectIds}
                  />}
                </WorkbenchSidebarSectionDisclosure>
              </section>
            </div> : null}
          </WorkbenchThreadSidebarActionsProvider>
          {panel === "git" ? <div {...slide.part} className="min-w-0">{folder(location => (
            <WorkbenchGitSidebar location={location} route={route} onAskAgent={askAgentWithReferences} />
          ))}</div> : null}
          {panel === "explorer" ? <div {...slide.part} className="min-w-0">{folder(() => (
            <WorkbenchExplorerSection currentPath={currentFilePath} onFileDeleted={onFileDeleted} route={route} />
          ))}</div> : null}
          {panel === "reload" ? <div {...slide.part} className="min-w-0">
            <WorkbenchReloadPanel appRuntime={appRuntime} daemonRuntime={daemonRuntime} onAskAgent={askAgentWithReferences} />
          </div> : null}
        </div>
      </DropTargetBoundary>
      </SidebarEdgeStacks>
      <WorkbenchSidebarFooter
        appRuntime={appRuntime}
        daemonRuntime={daemonRuntime}
        location={browseLocation}
        onAskAgent={askAgentWithReferences}
        onPanel={choosePanel}
        panel={panel}
        projectIds={selection.selectionProjectIds}
      />
    </aside>
  );
}
