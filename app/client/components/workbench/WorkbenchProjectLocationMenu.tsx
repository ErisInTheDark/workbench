/*
 * Exports:
 * - default WorkbenchProjectLocationMenu: choose one available folder from the selectable folder universe, one section per
 *   project behind an icon rail (no rail and no heading for one project), projects and folders newest thread launch
 *   first; middle-click or touch hold folds a folder into this browser's "N more" disclosure ending its section (and
 *   back). Disabled while a move is in flight.
 */
"use client";

import { useCallback, useContext, useSyncExternalStore } from "react";

import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { ProjectFolderOption } from "workbench-shared/workbench/project/project-folder-address";
import PressDragMenu, { type PressDragMenuGroup, type PressDragMenuItem } from "../ui/PressDragMenu";
import useFoldedProjectFolders from "../../workbench/use-folded-project-folders";
import WorkbenchClientContext from "./workbench-client-context";
import WorkbenchProjectIcon from "./WorkbenchProjectIcon";
import WorkbenchProjectLabel from "./WorkbenchProjectLabel";
import WorkbenchProjectLocationLabel from "./WorkbenchProjectLocationLabel";
import WorkbenchThreadOwnerLabel from "./WorkbenchThreadOwnerLabel";
import { useProjects } from "./use-projects";
import { FolderOpenIcon } from "./workbench-icons";
import { tooltip } from "../ui/tooltip-attributes";

const noSubscription = () => () => {};

function folderDisplayPath(folder: ProjectFolderOption) {
  return folder.displayPath ?? `${folder.hostname}:${folder.rootPath}`;
}

function folderKey(folder: ProjectFolderOption) {
  return `${folder.target.daemonId}/${folder.target.projectId}`;
}

/** A folder as its row shows it, within its project's section. */
function FolderRowContent({ folder }: { folder: ProjectFolderOption }) {
  return <span className="flex min-w-0 flex-col text-left">
    <WorkbenchThreadOwnerLabel
      owner={{ ...folder.target, hostname: folder.hostname, rootPath: folder.rootPath, displayPath: folderDisplayPath(folder) }}
      project={folder.project}
    />
    {!folder.project ? <span className="text-[0.72em] text-danger">Unavailable</span> : null}
  </span>;
}

export default function WorkbenchProjectLocationMenu({
  disabled = false,
  folders,
  label,
  onSelect,
  selected,
}: {
  /** A move already in flight; the menu waits for it. */
  disabled?: boolean;
  folders: readonly ProjectFolderOption[];
  label: string;
  onSelect: (location: ProjectLocationReference) => void;
  selected: ProjectLocationReference | null;
}) {
  const presentation = useContext(WorkbenchClientContext)?.mounted?.presentationClient ?? null;
  const readLaunches = useCallback(() => presentation?.snapshot().data?.recentLaunches, [presentation]);
  const launches = useSyncExternalStore(presentation?.subscribe ?? noSubscription, readLaunches, readLaunches);
  const projects = useProjects();
  const { folds, toggle } = useFoldedProjectFolders();
  const current = folders.find(folder =>
    folder.target.daemonId === selected?.daemonId && folder.target.projectId === selected?.projectId);
  const sections = ProjectFolderOption.sectionsByRecentLaunch(
    folders.filter(folder => folder.project || folder === current), launches ?? []);
  const isFolded = (folder: ProjectFolderOption) => folds(folder.target);
  const rail = sections.length > 1;
  const item = (folder: ProjectFolderOption): PressDragMenuItem => ({
    id: folderKey(folder),
    checked: folder === current,
    content: <FolderRowContent folder={folder} />,
  });
  const groups: PressDragMenuGroup[] = sections.map(section => {
    const project = projects.find(candidate => candidate.id === section.ownerProjectId);
    const first = section.folders[0]!;
    const tucked = section.folders.filter(isFolded);
    const icon = project ? <WorkbenchProjectIcon project={project} variant="card" />
      : first.project ? <WorkbenchProjectIcon project={first.project} variant="card" assetSource={{ kind: "source", daemonId: first.target.daemonId }} />
        : <FolderOpenIcon size={18} />;
    return {
      id: section.ownerProjectId,
      label: project ? WorkbenchProjectLabel.shortName(project) : first.name,
      navigation: rail ? icon : undefined,
      bare: sections.length === 1,
      items: section.folders.filter(folder => !isFolded(folder)).map(item),
      folded: {
        label: `${tucked.length} more`,
        items: tucked.map(item),
      },
    };
  });
  return (
    <PressDragMenu
      label={label}
      tooltip={null}
      disabled={disabled}
      triggerClassName="text-fg/muted disabled:cursor-wait disabled:opacity-60"
      groups={groups}
      groupsFromTrigger
      groupNavigationLabel="Projects"
      onAuxSelect={id => {
        const folder = folders.find(candidate => folderKey(candidate) === id);
        if (folder) toggle(folder.target);
      }}
      onSelect={id => {
        const folder = folders.find(candidate => folderKey(candidate) === id);
        if (folder) onSelect(folder.target);
      }}
    >
      <FolderOpenIcon className="shrink-0" size={16} />
      <span className="min-w-0 max-w-52 truncate" {...tooltip(current?.rootPath)}>
        {current ? <WorkbenchProjectLocationLabel displayPath={folderDisplayPath(current)} hostname={current.hostname} /> : "Choose folder"}
      </span>
    </PressDragMenu>
  );
}
