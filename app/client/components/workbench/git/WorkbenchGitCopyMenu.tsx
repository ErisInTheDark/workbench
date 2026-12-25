/*
 * Exports:
 * - default WorkbenchGitCopyMenu: press-drag menu picking the device a folder is copied onto; every connected device is
 *   listed, this one first, showing the folders of the project it already holds.
 */
"use client";
import type { ReactNode } from "react";
import type { ProjectFolderOption } from "workbench-shared/workbench/project/project-folder-address";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { useConnectedDevices } from "../../../workbench/network/use-connected-devices";
import PressDragMenu from "../../ui/PressDragMenu";
import { displayFolderPath } from "../new-project/folder-picker-state";
import { useWorkbenchClientController } from "../workbench-client-context";
import { ComputerIcon } from "../workbench-icons";

interface GitCopyDevice {
  daemonId: string;
  hostname: string;
  here: boolean;
  folders: readonly ProjectFolderOption[];
}

const sameFolder = (left: ProjectLocationReference, right: ProjectLocationReference) =>
  left.daemonId === right.daemonId && left.projectId === right.projectId;

function useGitCopyDevices(location: ProjectLocationReference): readonly GitCopyDevice[] {
  const mounted = useWorkbenchClientController().mounted;
  const devices = useConnectedDevices();
  const folders = mounted?.projectNavigator.folderOptions() ?? [];
  const owner = folders.find(folder => sameFolder(folder.target, location))?.ownerProjectId;
  const project = owner ? folders.filter(folder => folder.ownerProjectId === owner) : [];
  return devices.map(device => ({
    daemonId: device.daemonId, hostname: device.hostname, here: device.daemonId === location.daemonId,
    folders: project.filter(folder => folder.daemonId === device.daemonId),
  })).sort((left, right) => Number(right.here) - Number(left.here));
}

function GitCopyDeviceItem({ device }: { device: GitCopyDevice }) {
  return <span className="flex min-w-60 items-start gap-2 text-[0.88rem]">
    <ComputerIcon size={14} className="mt-[3px] shrink-0 text-fg/muted" />
    <span className="min-w-0 flex-1">
      <span className="flex items-baseline gap-1.5">
        <span className="truncate">{device.hostname}</span>
        {device.here ? <span className="shrink-0 text-[0.74rem] text-fg/muted">this device</span> : null}
      </span>
      <span className="block truncate text-[0.76rem] text-fg/muted">
        {device.folders.length ? device.folders.map(folder => displayFolderPath(folder.rootPath)).join(", ") : "No folders of this project yet"}
      </span>
    </span>
  </span>;
}

export default function WorkbenchGitCopyMenu({ location, onCopy, children, triggerClassName, align = "start" }: {
  location: ProjectLocationReference;
  /** Opens a new project tab copying `location` onto the device of that hostname. */
  onCopy: (device: string) => void;
  children: ReactNode;
  triggerClassName?: string;
  align?: "start" | "center" | "end";
}) {
  const devices = useGitCopyDevices(location);
  return <PressDragMenu label="Copy to" tooltip={null} heading="Copy this folder to" align={align} triggerAppearance="plain"
    triggerClassName={triggerClassName} disabled={!devices.length}
    items={devices.map(device => ({ id: device.daemonId, content: <GitCopyDeviceItem device={device} /> }))}
    onSelect={id => { const device = devices.find(item => item.daemonId === id); if (device) onCopy(device.hostname); }}>
    {children}
  </PressDragMenu>;
}
