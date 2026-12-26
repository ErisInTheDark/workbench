/*
 * Exports:
 * - default WorkbenchProjectNavigation: maintain current project addresses, resolve routes, public destinations, hrefs, tab destinations (including folder copies), and live thread owners, and notify subscribers when addresses change.
 */
import type { WorkbenchLogicalProject, WorkbenchProjectAlias, WorkbenchProjectOption } from "workbench-shared/types";
import {
  createHomeRoute, createInvalidWorkbenchRoute, createNewProjectRoute, createProjectRoute, createProjectSelectionRoute, createWorkbenchHref,
  formatWorkbenchTab, parseWorkbenchRouteFromLocation, withProjectSelection, withFileTabs, WORKBENCH_ROUTE_MARKER,
  type WorkbenchRoute,
} from "workbench-shared/workbench/navigation/workbench-route";
import { WorkbenchGitTarget, type WorkbenchGitObject } from "workbench-shared/workbench/navigation/git-route-target";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { isDaemonProject } from "workbench-shared/workbench/project/workbench-project-projection";
import {
  ProjectFolderAddress, projectFolderOptions, type ProjectFolderOption,
} from "workbench-shared/workbench/project/project-folder-address";

export default class WorkbenchProjectNavigation {
  private readonly addressOwners = new Map<string, Set<WorkbenchLogicalProject>>();
  /** Derived with `addressOwners`: every sidebar link reads them, and they change only on `update`. */
  private readonly logicalById = new Map<string, WorkbenchLogicalProject>();
  private readonly canonicalAddresses = new Map<WorkbenchLogicalProject, string>();
  private folders: readonly ProjectFolderOption[] = [];
  private attached: { daemonId: ProjectLocationReference["daemonId"]; hostname: string } | null = null;
  private revision = 0;
  private readonly listeners = new Set<() => void>();

  constructor(
    private projects: readonly WorkbenchProjectOption[],
    private aliases: readonly WorkbenchProjectAlias[],
    private logicalProjects: readonly WorkbenchLogicalProject[] = [],
    readonly threadLocation?: (threadId: string) => ProjectLocationReference | null,
    attached?: { daemonId: ProjectLocationReference["daemonId"]; hostname: string } | null,
  ) {
    this.attached = attached ?? null;
    this.rebuildAddressOwners();
  }

  update(
    projects: readonly WorkbenchProjectOption[],
    aliases: readonly WorkbenchProjectAlias[],
    logicalProjects: readonly WorkbenchLogicalProject[],
    attached?: { daemonId: ProjectLocationReference["daemonId"]; hostname: string } | null,
  ) {
    const attachedChanged = attached !== undefined
      && (this.attached?.daemonId !== attached?.daemonId || this.attached?.hostname !== attached?.hostname);
    if (attached !== undefined) this.attached = attached;
    if (!attachedChanged && areDeeplyEqual(this.projects, projects) && this.logicalProjects === logicalProjects
      && this.aliases.length === aliases.length
      && this.aliases.every((alias, index) => alias.alias === aliases[index]?.alias
        && alias.projectId === aliases[index]?.projectId)) return;
    this.projects = projects;
    this.aliases = aliases;
    this.logicalProjects = logicalProjects;
    this.rebuildAddressOwners();
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }

  /** Changes whenever `update` changes what routes and hrefs resolve to. */
  getRevision = () => this.revision;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private rebuildAddressOwners() {
    this.addressOwners.clear();
    this.logicalById.clear();
    this.canonicalAddresses.clear();
    this.folders = projectFolderOptions(this.logicalProjects, this.projects, this.attached);
    const add = (address: string, project: WorkbenchLogicalProject) => {
      if (!address) return;
      const owners = this.addressOwners.get(address) ?? new Set<WorkbenchLogicalProject>();
      owners.add(project);
      this.addressOwners.set(address, owners);
    };
    for (const project of this.logicalProjects) {
      this.logicalById.set(project.id, project);
      add(project.id, project);
      add(project.matchKey, project);
      for (const address of this.remoteAddresses(project)) add(address, project);
      if (!project.matchKey.startsWith("remote://")) {
        for (const address of this.localAddresses(project)) add(address, project);
        add(project.storedLabel ?? project.label, project);
      }
      for (const location of project.locations) {
        add(location.target.projectId, project);
        if (!location.project) continue;
        add(location.project.relativePath, project);
        for (const alias of this.aliases) {
          if (alias.projectId === location.project.id) add(alias.alias, project);
        }
      }
    }
  }

  resolveRoute(route: WorkbenchRoute): WorkbenchRoute {
    if (route.view === "invalid") return route;
    if (route.logical) return route;
    const selected = route.selectedProjectIds?.map(address => this.logicalForAddress(address)) ?? null;
    const owner = this.logicalForAddress(route.threadOwnerProjectId);
    if (selected?.includes("ambiguous") || owner === "ambiguous") {
      return createInvalidWorkbenchRoute("Project address matches multiple remote identities.");
    }
    if (selected?.some(Boolean) || owner) {
      if (selected?.some(project => !project) || (route.threadOwnerProjectId && !owner)) {
        return createInvalidWorkbenchRoute("The link mixes unresolved and logical project addresses.");
      }
      const threadOwnerProjectId = owner?.id ?? (route.view === "thread" && selected?.length === 1
        && (route.threadTarget?.kind === "new" || route.threadTarget?.kind === "draft")
        ? (selected[0] as WorkbenchLogicalProject).id : null);
      const { threadFolderAddress, ...unaddressed } = route;
      // A new-task tab's folder is only its location when that folder belongs to the task's project.
      const taskFolder = threadFolderAddress?.length ? ProjectFolderAddress.resolve(this.folders, threadFolderAddress) : null;
      return {
        ...unaddressed,
        projectId: "",
        threadOwnerProjectId: "",
        selectedProjectIds: selected?.map(project => (project as WorkbenchLogicalProject).id) ?? null,
        logical: {
          projectId: selected?.length === 1 ? (selected[0] as WorkbenchLogicalProject).id : null,
          threadOwnerProjectId,
          location: route.threadTarget?.kind === "new" && taskFolder?.ownerProjectId === threadOwnerProjectId
            ? taskFolder.target : null,
        },
      };
    }
    const projectId = this.resolveProjectId(route.projectId);
    const ownerId = this.resolveProjectId(route.threadOwnerProjectId);
    const selectedIds = route.selectedProjectIds?.map(address => this.resolveProjectId(address)) ?? null;
    return projectId === route.projectId && ownerId === route.threadOwnerProjectId
      && selectedIds?.every((id, index) => id === route.selectedProjectIds?.[index]) !== false ? route : {
      ...route, projectId: projectId ? ProjectIdSchema.parse(projectId) : "",
      threadOwnerProjectId: ownerId ? ProjectIdSchema.parse(ownerId) : "",
      selectedProjectIds: selectedIds,
    };
  }

  /** Resolve one url folder address against the known folder universe. Unknown or ambiguous addresses select no folder. */
  folderForAddress(address: readonly string[]): ProjectLocationReference | null {
    return ProjectFolderAddress.resolve(this.folders, address)?.target ?? null;
  }

  /** Resolve the route's url folder within its project selection. Out-of-scope folders select no folder. */
  folderForRoute(route: WorkbenchRoute): ProjectLocationReference | null {
    if (!route.folderAddress?.length) {
      const ownerProjectId =
        route.selectedProjectIds?.length === 1 ? route.selectedProjectIds[0] : null;

      if (!ownerProjectId) return null;

      const ownFolders = this.folders.filter(folder =>
        folder.ownerProjectId === ownerProjectId
        && this.isProjectOwnFolder(folder)
      );

      return ownFolders.length === 1
        ? ownFolders[0].target
        : null;
    }

    const folder = ProjectFolderAddress.resolve(this.folders, route.folderAddress);
    if (!folder) return null;

    return route.selectedProjectIds && !route.selectedProjectIds.includes(folder.ownerProjectId)
      ? null
      : folder.target;
  }

  /** Omit a folder address only when this route would implicitly select that same folder. */
  folderAddressFor(target: ProjectLocationReference, route: WorkbenchRoute): string[] | null {
    const address = ProjectFolderAddress.forFolder(this.folders, target);
    if (!address.length) return null;
    const implicit = this.folderForRoute(this.resolveRoute({ ...route, folderAddress: undefined }));
    return implicit?.daemonId === target.daemonId && implicit.projectId === target.projectId ? null : address;
  }

  /** `route` with its url folder naming `location`, so the url and sidebar agree; unchanged when no in-scope address names it. */
  withFolder(route: WorkbenchRoute, location: ProjectLocationReference): WorkbenchRoute {
    const addressed = { ...route, folderAddress: this.folderAddressFor(location, route) };
    const shown = this.folderForRoute(this.resolveRoute(addressed));
    return shown?.daemonId === location.daemonId && shown.projectId === location.projectId ? addressed : route;
  }

  /**
   * Open a git tab on `location` (default: the route's folder) without replacing the project selection. The tab names
   * its folder itself, so it never depends on which folder the destination route would select implicitly.
   */
  gitRoute(route: WorkbenchRoute, location: ProjectLocationReference | null = this.folderForRoute(route),
    object: WorkbenchGitObject = WorkbenchGitTarget.changes, path: string | null = null): WorkbenchRoute {
    const address = location ? ProjectFolderAddress.forFolder(this.folders, location) : [];
    const selection = createProjectSelectionRoute(route.selectedProjectIds);
    return this.resolveRoute({
      ...selection,
      // The sidebar follows the tab's folder, so its git panel always describes what the tab shows.
      folderAddress: location ? this.folderAddressFor(location, selection) : route.folderAddress,
      view: "git",
      gitTarget: { folderAddress: address.length ? address : null, object, path },
    });
  }

  /** A new project tab copying `location` onto the device named `device`. */
  copyRoute(location: ProjectLocationReference, device: string): WorkbenchRoute {
    return createNewProjectRoute({ folderAddress: ProjectFolderAddress.forFolder(this.folders, location), device });
  }

  /** The folder a copying new project tab names; null when the route copies nothing or its folder is gone. */
  copySourceFor(route: WorkbenchRoute): ProjectFolderOption | null {
    return route.newProjectCopy ? ProjectFolderAddress.resolve(this.folders, route.newProjectCopy.folderAddress) : null;
  }

  /** Daemon workspaces belong to their daemon identity; repository folders match their owner's address. */
  private isProjectOwnFolder(folder: ProjectFolderOption | undefined): boolean {
    if (!folder) return false;
    const owner = this.logicalProjects.find(project => project.id === folder.ownerProjectId);
    if (owner && isDaemonProject(owner.matchKey)) {
      return owner.locations.some(location => location.target.daemonId === folder.target.daemonId
        && location.target.projectId === folder.target.projectId);
    }
    const ownerAddress = owner ? this.canonicalAddress(owner) : this.address(folder.ownerProjectId, []);
    return !!ownerAddress && ProjectFolderAddress.forFolder(this.folders, folder.target).join("/") === ownerAddress;
  }

  /** Every folder available to the sidebar folder picker for the selected projects. */
  folderOptions(selectedProjectIds?: readonly string[]): ProjectFolderOption[] {
    return selectedProjectIds
      ? this.folders.filter(folder => selectedProjectIds.includes(folder.ownerProjectId))
      : [...this.folders];
  }

  readRoute(location: string, launchSelection?: string | readonly string[] | null): WorkbenchRoute {
    const url = new URL(location, "http://workbench.local");
    return this.resolveRoute(url.pathname === "/launch"
      ? typeof launchSelection === "string"
        ? createProjectRoute(launchSelection)
        : launchSelection === undefined
          ? createHomeRoute()
          : createProjectSelectionRoute(launchSelection)
      : parseWorkbenchRouteFromLocation(location));
  }

  fileLocationFor(route: WorkbenchRoute): ProjectLocationReference | null {
    const resolved = this.resolveRoute(route);
    const tab = resolved.fileTabs?.[resolved.fileTabIndex ?? 0];
    if (tab?.folderAddress?.length) return this.folderForAddress(tab.folderAddress);
    return resolved.logical?.location ?? this.folderForRoute(resolved);
  }

  /** A git tab's own folder, else the route's sidebar folder. */
  gitLocationFor(route: WorkbenchRoute): ProjectLocationReference | null {
    const resolved = this.resolveRoute(route);
    const address = resolved.gitTarget?.folderAddress;
    if (address?.length) return this.folderForAddress(address);
    return resolved.logical?.location ?? this.folderForRoute(resolved);
  }

  /** `inherit` keeps the current sidebar selection for every destination except home and project views, which are selections. */
  href(route: WorkbenchRoute, current?: WorkbenchRoute,
    selection: "inherit" | "exact" = "exact"): string | undefined {
    const destination = this.destination(route, current, selection);
    return destination && createWorkbenchHref(destination);
  }

  /**
   * The tab a destination's href writes, without the project selection and sidebar folder (they stay ambient), so the
   * same tab opens under any selection. Home and project views are the selection itself, and invalid routes have no
   * address, so none of them are tabs.
   */
  tabFor(route: WorkbenchRoute, current?: WorkbenchRoute): string | undefined {
    return namesTab(route) ? this.tabOf(route, this.destination(route, current, "inherit")) : undefined;
  }

  /** `tabFor` from `route`'s already resolved `inherit` destination, for callers that also write its href. */
  tabOf(route: WorkbenchRoute, destination: WorkbenchRoute | undefined): string | undefined {
    return namesTab(route) && destination ? formatWorkbenchTab(destination) : undefined;
  }

  /** The destination a tab names, before the current selection and folder are applied. */
  routeForTab(tab: string): WorkbenchRoute {
    return this.readRoute(`/${WORKBENCH_ROUTE_MARKER}/*/${tab}`);
  }

  /**
   * The destination with public project addresses, exactly as its href and tab spell it. A route's `tabStrip` passes
   * through untouched, so one destination serves both its tab and an href carrying any strip.
   */
  destination(route: WorkbenchRoute, current: WorkbenchRoute | undefined,
    selection: "inherit" | "exact"): WorkbenchRoute | undefined {
    const fileLocation = route.view === "file" ? this.fileLocationFor(route) : null;
    const intent = selection === "inherit" && current && route.view !== "home" && route.view !== "project"
      ? withProjectSelection(route, current.selectedProjectIds) : route;
    let withFolder = intent.folderAddress === undefined && selection === "inherit" && current?.folderAddress?.length
      ? { ...intent, folderAddress: [...current.folderAddress] }
      : intent;
    // A git tab names its folder, so two git tabs on two folders stay apart, and the sidebar follows the tab's folder.
    if (withFolder.view === "git") {
      const location = this.gitLocationFor(withFolder);
      const address = location ? ProjectFolderAddress.forFolder(this.folders, location) : [];
      if (location && address.length) {
        withFolder = {
          ...withFolder,
          folderAddress: this.folderAddressFor(location, withFolder),
          gitTarget: {
            object: withFolder.gitTarget?.object ?? WorkbenchGitTarget.changes,
            path: withFolder.gitTarget?.path ?? null,
            folderAddress: address,
          },
        };
      }
    }
    // A file tab names its own folder, so its tab reads the same under any sidebar folder or selection. A folder the
    // picker does not list yet has no address, and only opens as the sidebar's own folder.
    if (fileLocation) {
      const address = ProjectFolderAddress.forFolder(this.folders, fileLocation);
      if (address.length) {
        withFolder = withFileTabs(withFolder, [{ filePath: withFolder.filePath, folderAddress: address }], 0);
      } else {
        const sidebarFolder = this.folderForRoute(this.resolveRoute(withFolder));
        if (sidebarFolder?.daemonId !== fileLocation.daemonId || sidebarFolder.projectId !== fileLocation.projectId) return undefined;
      }
    }
    const resolved = this.resolveRoute(withFolder);
    if (resolved.view === "invalid") return undefined;
    if (resolved.logical) {
      const logical = resolved.logical;
      const selected = logical.projectId ? this.logicalById.get(logical.projectId) : undefined;
      let owner = logical.threadOwnerProjectId ? this.logicalById.get(logical.threadOwnerProjectId) : undefined;
      if (resolved.view === "thread" && !owner
        && (resolved.threadTarget?.kind === "provider" || resolved.threadTarget?.kind === "subagent")) {
        const id = resolved.threadTarget.kind === "subagent"
          ? resolved.threadTarget.parentThreadId : resolved.threadTarget.threadId;
        const location = this.threadLocation?.(id);
        owner = this.logicalProjects.find(project => project.locations.some(item =>
          item.target.daemonId === location?.daemonId && item.target.projectId === location?.projectId)
          || project.observedLocations?.some(item =>
            item.daemonId === location?.daemonId && item.projectId === location?.projectId));
      }
      if (resolved.view === "thread" && !owner) return undefined;
      if (logical.projectId && !selected) return undefined;
      const selectedAddresses = resolved.selectedProjectIds?.map(id => {
        const project = this.logicalById.get(id) ?? this.logicalForAddress(id);
        if (project === "ambiguous") return undefined;
        return project ? this.canonicalAddress(project) : undefined;
      }) ?? null;
      if (selectedAddresses?.includes(undefined)) return undefined;
      // The url spells every logical fact: a new task's folder in its own tab, a project view's in the sidebar slot.
      const location = logical.location;
      const taskFolder = location && resolved.view === "thread" && resolved.threadTarget?.kind === "new"
        ? ProjectFolderAddress.forFolder(this.folders, location) : [];
      const projectFolder = location && resolved.view === "project" ? this.folderAddressFor(location, resolved) : undefined;
      return {
        ...resolved,
        ...(taskFolder.length ? { threadFolderAddress: taskFolder } : {}),
        ...(projectFolder !== undefined ? { folderAddress: projectFolder } : {}),
        logical: undefined,
        projectId: selectedAddresses?.length === 1 ? ProjectIdSchema.parse(selectedAddresses[0]) : "",
        selectedProjectIds: selectedAddresses as string[] | null,
        threadOwnerProjectId: owner ? ProjectIdSchema.parse(this.canonicalAddress(owner)) : "",
      };
    }
    const preferred = current ? [current.projectId, current.threadOwnerProjectId] : [];
    const projectId = this.address(withFolder.projectId, preferred);
    const ownerId = this.address(withFolder.threadOwnerProjectId, preferred);
    const selectedAddresses = withFolder.selectedProjectIds?.map(id => this.address(id, preferred)) ?? null;
    if (projectId === undefined || ownerId === undefined || selectedAddresses?.includes(undefined)) return undefined;
    return {
      ...withFolder, projectId: projectId ? ProjectIdSchema.parse(projectId) : "",
      selectedProjectIds: selectedAddresses as string[] | null,
      threadOwnerProjectId: ownerId ? ProjectIdSchema.parse(ownerId) : "",
    };
  }

  private resolveProjectId(address: string) {
    return this.aliases.find(alias => alias.alias === address)?.projectId
      ?? this.projects.find(project => project.relativePath === address)?.id
      ?? address;
  }

  private logicalForAddress(address: string): WorkbenchLogicalProject | "ambiguous" | null {
    const owners = this.addressOwners.get(address);
    return !owners?.size ? null : owners.size > 1 ? "ambiguous" : owners.values().next().value ?? null;
  }

  private remoteAddresses(project: WorkbenchLogicalProject) {
    if (!project.matchKey.startsWith("remote://")) return [];
    const identity = project.matchKey.slice("remote://".length);
    const urlText = identity.includes("://") ? identity : `https://${identity}`;
    if (!URL.canParse(urlText)) return [identity];
    const url = new URL(urlText);
    const parts = url.pathname.split("/").filter(Boolean);
    return [
      ...parts.map((_, index) => parts.slice(index).join("/")).reverse(),
      ...(url.host && parts.length ? [`${url.host}/${parts.join("/")}`] : []),
      identity,
    ];
  }

  private localAddresses(project: WorkbenchLogicalProject) {
    const relative = project.locations.flatMap(location => {
      const root = location.rootPath.replace(/\\/gu, "/");
      const absoluteParts = root.replace(/^[a-z]:\//iu, "").split("/").filter(Boolean);
      const parts = location.project?.relativePath.replace(/\\/gu, "/").split("/").filter(Boolean)
        ?? absoluteParts;
      return parts.map((_, index) => parts.slice(index).join("/")).reverse();
    });
    const absolute = [...project.locations.map(location => location.rootPath), project.label, project.storedLabel ?? ""]
      .flatMap(value => {
        const match = /^([a-z]):[/\\](.+)$/iu.exec(value);
        return match ? [`${match[1].toLowerCase()}/${match[2].replace(/\\/gu, "/")}`] : [];
      });
    return [...relative, ...absolute];
  }

  private canonicalAddress(project: WorkbenchLogicalProject) {
    let address = this.canonicalAddresses.get(project);
    if (address === undefined) this.canonicalAddresses.set(project, address = this.findCanonicalAddress(project));
    return address;
  }

  private findCanonicalAddress(project: WorkbenchLogicalProject) {
    const candidates = isDaemonProject(project.matchKey)
      ? [project.storedLabel ?? project.label, project.id]
      : project.matchKey.startsWith("remote://")
      ? this.remoteAddresses(project)
      : [...this.localAddresses(project), ...[project.label, project.storedLabel ?? ""]
        .filter(address => !address.includes("://") && !/^[a-z]:[/\\]/iu.test(address)), project.id];
    return candidates.find(address => this.addressOwners.get(address)?.size === 1
      && this.addressOwners.get(address)?.has(project)) ?? project.matchKey;
  }

  private address(projectId: string, preferred: readonly string[]): string | undefined {
    if (!projectId) return "";
    const identity = this.resolveProjectId(projectId);
    const project = this.projects.find(project => project.id === identity);
    if (project) return project.relativePath;
    const existing = preferred.find(address => address && !address.includes("://") && this.resolveProjectId(address) === identity);
    if (existing) return existing;
    const aliases = this.aliases.filter(alias => alias.projectId === identity && !alias.alias.includes("://"))
      .map(alias => alias.alias).sort();
    return aliases[0] ?? (projectId.includes("://") ? undefined : projectId);
  }
}

function namesTab(route: WorkbenchRoute) {
  return route.view !== "invalid" && route.view !== "home" && route.view !== "project";
}
