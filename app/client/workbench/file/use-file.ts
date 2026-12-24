/*
 * Exports:
 * - FileScope: concrete project and daemon context for a rendered file.
 * - FileOpenAction: shared file-opening action signature.
 * - FileActions: open a file, or the href it opens at inside Workbench for a real link.
 * - FileActionContext: share one set of file actions without DOM delegation.
 * - FileScopeContext: identify the project and daemon owning rendered file controls.
 * - useFileActions: route file opens and links through the per-file-kind Workbench or VS Code policy of the file's own folder; stable actions.
 * - useFile: derive file-pill display, its owner-scoped open action and its link href.
 * - resolveFileOpenDestination: choose the destination for a file target.
 * - resolveWorkbenchFileRoute: route a file through its concrete project owner.
 */
"use client";

import { createContext, useCallback, useContext, useMemo } from "react";
import useStableAction from "../../components/workbench/use-stable-action";
import type WorkbenchDaemonClient from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";
import {
  createFileRoute,
  createLogicalFileRoute,
  type WorkbenchRoute,
} from "workbench-shared/workbench/navigation/workbench-route";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { ProjectLocationReferenceSchema } from "workbench-shared/workbench/project/project-location";
import { getWorkbenchFileKind } from "workbench-shared/workbench/project/tree-utils";
import type { WorkbenchFileOpenTarget, WorkbenchLogicalProject } from "workbench-shared/types";
import {
  WORKBENCH_FILE_OPEN_SETTING_KEYS,
  type WorkbenchFileOpenPolicy,
} from "workbench-shared/workbench/settings/workbench-setting-definitions";
import {
  getProjectFilePathDisplay,
  type ProjectFilePathDisplayOptions,
} from "../project/project-file-path";

export interface FileScope {
  daemon?: WorkbenchDaemonClient | null;
  daemonId?: string | null;
  projectId?: string | null;
}

export type FileOpenAction = (target: WorkbenchFileOpenTarget, scope?: FileScope | null) => Promise<boolean>;

export interface FileActions {
  open: FileOpenAction;
  /** Where the file opens inside Workbench, for a real link; undefined when it opens in VS Code or not at all. */
  href: (target: WorkbenchFileOpenTarget, scope?: FileScope | null) => string | undefined;
}

export const FileActionContext = createContext<FileActions | null>(null);

type FileDestination =
  | { kind: "invalid" }
  | { kind: "none" }
  /** `shown`: the route already shows it, so opening does nothing, but a link still points there. */
  | { kind: "shown"; route: WorkbenchRoute }
  | { kind: "workbench"; route: WorkbenchRoute }
  | { kind: "vscode"; projectId: string };
export const FileScopeContext = createContext<FileScope | null>(null);

export function resolveFileOpenDestination(
  target: Pick<WorkbenchFileOpenTarget, "absolutePath" | "path">,
  policy: WorkbenchFileOpenPolicy,
): "workbench" | "vscode" | null {
  if (target.absolutePath) return "vscode";
  const destination = policy[WORKBENCH_FILE_OPEN_SETTING_KEYS[getWorkbenchFileKind(target.path) ?? "other"]];
  return destination === "none" ? null : destination;
}

export function resolveWorkbenchFileRoute({
  currentProjectId,
  logicalProjects,
  location,
  path,
  projectId,
  route,
}: {
  currentProjectId: string | null;
  logicalProjects: readonly WorkbenchLogicalProject[] | null | undefined;
  location: ProjectLocationReference | null;
  path: string;
  projectId: string;
  route: WorkbenchRoute;
}): WorkbenchRoute {
  if (location) {
    const source = { daemonId: location.daemonId, projectId: ProjectIdSchema.parse(projectId) };
    const owner = logicalProjects?.find(project => project.locations.some(item =>
      item.target.daemonId === source.daemonId && item.target.projectId === source.projectId));
    return owner ? createLogicalFileRoute(owner.id, source, path)
      : {
        ...createFileRoute(projectId, path),
        logical: { projectId: null, threadOwnerProjectId: null, location: source },
      };
  }
  if (route.logical?.projectId) return createLogicalFileRoute(route.logical.projectId, null, path);
  return createFileRoute(projectId || currentProjectId || route.projectId, path);
}

export function useFileActions({
  policyFor,
  browseLocation,
  currentProjectId,
  defaultDaemon,
  hrefFor,
  logicalProjects,
  navigateToRoute,
  onInvalidLocation,
  route,
  selectedDaemon,
}: {
  /** The open policy of the folder a file lives in; project overrides belong to the file, not the route showing it. */
  policyFor: (location: ProjectLocationReference | null) => WorkbenchFileOpenPolicy;
  browseLocation: ProjectLocationReference | null;
  currentProjectId: string | null;
  defaultDaemon: WorkbenchDaemonClient | null;
  hrefFor: (route: WorkbenchRoute) => string | undefined;
  logicalProjects: readonly WorkbenchLogicalProject[] | null | undefined;
  navigateToRoute: (route: WorkbenchRoute) => void;
  onInvalidLocation: () => void;
  route: WorkbenchRoute;
  selectedDaemon: WorkbenchDaemonClient | null;
}): FileActions {
  /** One decision for both opening and linking, so a link always goes where a click would. */
  const destinationOf = (target: WorkbenchFileOpenTarget, scope: FileScope | null | undefined): FileDestination => {
    const projectId = target.projectId ?? scope?.projectId ?? currentProjectId ?? route.projectId;
    const locationValue = scope?.daemonId
      ? { daemonId: scope.daemonId, projectId }
      : null;
    const parsedLocation = locationValue ? ProjectLocationReferenceSchema.safeParse(locationValue) : null;
    if (parsedLocation && !parsedLocation.success) return { kind: "invalid" };
    const location = parsedLocation?.data ?? browseLocation;
    const destination = resolveFileOpenDestination(target, policyFor(location));
    if (!destination) return { kind: "none" };
    if (destination === "vscode") return { kind: "vscode", projectId };
    const shown = route.view === "file" && target.path === route.filePath
      && (route.logical?.location?.daemonId ?? null) === (location?.daemonId ?? null)
      && (route.logical?.location?.projectId ?? route.projectId) === projectId;
    const fileRoute = resolveWorkbenchFileRoute({ currentProjectId, logicalProjects, location, path: target.path, projectId, route });
    return shown ? { kind: "shown", route: fileRoute } : { kind: "workbench", route: fileRoute };
  };

  // Stable, so the shared file-open context doesn't re-render every file control on each route or project change. Links
  // therefore keep the href of their last render; a plain click opens through `open`, which always reads the latest.
  const href = useStableAction((target: WorkbenchFileOpenTarget, scope?: FileScope | null) => {
    const destination = destinationOf(target, scope);
    return destination.kind === "workbench" || destination.kind === "shown" ? hrefFor(destination.route) : undefined;
  });
  const open = useStableAction<Parameters<FileOpenAction>, ReturnType<FileOpenAction>>(async (target, scope) => {
    const destination = destinationOf(target, scope);
    if (destination.kind === "invalid") {
      onInvalidLocation();
      return false;
    }
    if (destination.kind === "none") return false;
    if (destination.kind === "shown") return true;
    if (destination.kind === "workbench") {
      navigateToRoute(destination.route);
      return true;
    }
    const { projectId } = destination;

    const daemon = scope?.daemonId
      ? scope.daemon ?? null
      : scope?.daemon ?? selectedDaemon ?? defaultDaemon;
    if (!daemon) return false;
    try {
      await daemon.nativeFiles.open({
        absolutePath: target.absolutePath ?? null,
        columnNumber: target.columnNumber ?? null,
        lineNumber: target.lineNumber ?? null,
        path: target.path,
        projectId,
      });
      return true;
    } catch {
      console.error("Unable to open file in VS Code.");
      return false;
    }
  });
  return useMemo(() => ({ href, open }), [href, open]);
}

export function useFile({
  absolutePath,
  columnNumber,
  displayOptions,
  lineNumber,
  openPath,
  path,
  projectId,
  targetType,
}: {
  absolutePath: string | null;
  columnNumber: number | null | undefined;
  displayOptions: ProjectFilePathDisplayOptions;
  lineNumber: number | null | undefined;
  openPath: string | null;
  path: string;
  projectId: string | null;
  targetType: "directory" | "file";
}) {
  const actions = useContext(FileActionContext);
  const scope = useContext(FileScopeContext);
  const display = getProjectFilePathDisplay(path, { ...displayOptions, absolutePath });
  const isFileControl = targetType === "file" && Boolean(projectId?.trim() || absolutePath?.trim());
  const target = { absolutePath, columnNumber, lineNumber, path: openPath ?? path, projectId };
  const href = actions && isFileControl ? actions.href(target, scope) : undefined;
  const open = useCallback(() => {
    if (!actions || !isFileControl) return;
    void actions.open({ absolutePath, columnNumber, lineNumber, path: openPath ?? path, projectId }, scope);
  }, [absolutePath, actions, columnNumber, isFileControl, lineNumber, openPath, path, projectId, scope]);
  return { display, href, isFileControl, open };
}
