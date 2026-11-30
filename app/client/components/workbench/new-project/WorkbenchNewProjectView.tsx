/*
 * Exports:
 * - default WorkbenchNewProjectView: placement, start-from (template, or a git clone of the route's folder onto its
 *   device) and name form that creates a Git project and adds it to the project selection.
 */
"use client";

import { useEffect, useId, useReducer, useRef, useState } from "react";

import type { GitPeerClone } from "workbench-shared/workbench/git/git-peer-contracts";
import type { DaemonId } from "workbench-shared/workbench/identity";
import {
  createLogicalProjectRoute,
  createProjectSelectionRoute,
} from "workbench-shared/workbench/navigation/workbench-route";
import type { ProjectFolderOption } from "workbench-shared/workbench/project/project-folder-address";
import {
  ProjectCreateResultSchema,
  validateProjectFolderName,
  type ProjectCreateResult,
  type ProjectTemplate,
} from "workbench-shared/workbench/project/project-creation";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import type WorkbenchWorkspaceClient from "../../../workbench/app/WorkbenchWorkspaceClient";
import { useWorkbenchNavigate } from "../../../workbench/navigation/use-workbench-project-navigation";
import { useConnectedDevices } from "../../../workbench/network/use-connected-devices";
import PrimaryButton from "../../ui/PrimaryButton";
import type { WorkbenchRouteViewProps } from "../route-views/workbench-route-views";
import { useWorkbenchClientController } from "../workbench-client-context";
import FormSection from "../../ui/FormSection";
import WorkbenchSettingsContextRow from "../WorkbenchSettingsContextRow";
import WorkbenchTextField from "../WorkbenchTextField";
import { displayFolderPath, FolderPickerState } from "./folder-picker-state";
import WorkbenchFolderPicker from "./WorkbenchFolderPicker";
import { tooltip } from "../../ui/tooltip-attributes";

const TEMPLATES: readonly { id: ProjectTemplate; label: string }[] = [
  { id: "none", label: "None" },
  { id: "node", label: "Node.js" },
];
const REJECTION_MESSAGES: Record<Extract<ProjectCreateResult, { accepted: false }>["reason"], string> = {
  "invalid-name": "That project name cannot be used as a folder name.",
  exists: "A folder with that name already exists there.",
  "parent-missing": "The chosen folder no longer exists.",
  "outside-roots": "Choose a folder inside one of your project roots.",
  "inside-project": "That folder is inside an existing project. Choose a folder outside it.",
};

type StartFrom = ProjectTemplate | "copy";

async function cloneFolder(workspace: WorkbenchWorkspaceClient, folder: ProjectFolderOption, destination: GitPeerClone["destination"]) {
  const conformed = conformToZodSchema(ProjectCreateResultSchema.nullable(), await workspace.rpc.requestRaw({
    method: "workspace/git/clone", params: { source: folder.target, destination },
  }), null);
  if (!conformed.data) throw new Error("The app returned an invalid copy result.");
  return conformed.data;
}

const leafName = (rootPath: string) => rootPath.split(/[\\/]/u).filter(Boolean).at(-1) ?? rootPath;

/** The copied folder, its destination device, and a name that does not clash with that device's folders. */
function describeCopy(folders: readonly ProjectFolderOption[], folder: ProjectFolderOption, daemonId: DaemonId) {
  const leaf = leafName(folder.rootPath);
  const taken = new Set(folders.filter(item => item.daemonId === daemonId).map(item => leafName(item.rootPath)));
  let name = leaf;
  for (let index = 2; taken.has(name); index++) name = `${leaf}-${index}`;
  return { folder, daemonId, name, label: `Copy of ${folder.hostname}:${displayFolderPath(folder.rootPath)}` };
}

export default function WorkbenchNewProjectView ({ route }: WorkbenchRouteViewProps) {
  const mounted = useWorkbenchClientController().mounted;
  const navigateToRoute = useWorkbenchNavigate();
  const nameId = useId();
  const devices = useConnectedDevices();
  const navigator = mounted?.projectNavigator ?? null;
  const copied = navigator?.copySourceFor(route) ?? null;
  const device = route.newProjectCopy
    ? devices.find(item => item.hostname.toLowerCase() === route.newProjectCopy!.device.toLowerCase()) ?? null : null;
  const source = navigator && copied && device ? describeCopy(navigator.folderOptions(), copied, device.daemonId) : null;
  const [name, setName] = useState("");
  const [startFrom, setStartFrom] = useState<StartFrom>("none");
  const starts: readonly { id: StartFrom; label: string }[] = source ? [...TEMPLATES, { id: "copy", label: source.label }] : TEMPLATES;
  const [picker, dispatch] = useReducer(FolderPickerState.reduce, FolderPickerState.initial);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const active = useRef(true);
  useEffect(() => () => { active.current = false; }, []);
  // The copy's folder and device resolve once workspace facts arrive; prefill from them once.
  const prefilled = useRef(false);
  const suggestedName = source?.name ?? null;
  useEffect(() => {
    if (suggestedName === null || prefilled.current) return;
    prefilled.current = true;
    setStartFrom("copy");
    setName(current => current || suggestedName);
  }, [suggestedName]);
  const unresolvedCopy = Boolean(route.newProjectCopy && navigator && !source);

  const nameProblem = name ? validateProjectFolderName(name) : null;
  const parent = picker.mode === "place" ? FolderPickerState.target(picker) : null;
  const separator = parent?.path.includes("\\") ? "\\" : "/";
  const destination = parent && name && !nameProblem ? `${parent.path.replace(/[\\/]+$/u, "")}${separator}${name}` : null;
  const shownDestination = destination ? displayFolderPath(destination) : "";

  async function create () {
    if (!mounted || !parent || !destination || creating) return;
    if (startFrom === "copy" && (!source || parent.daemonId !== source.daemonId)) return;
    setCreating(true);
    setError("");
    setStatus("");
    try {
      const result = startFrom === "copy" && source
        ? await cloneFolder(mounted.workspace, source.folder, { daemonId: parent.daemonId, parentPath: parent.path, name })
        : await mounted.workspace.daemon({ kind: "installation", daemonId: parent.daemonId })
          .projectCreation.create({ parentPath: parent.path, name, template: startFrom === "copy" ? "none" : startFrom });
      if (!active.current) return;
      if (!result.accepted) {
        setError(REJECTION_MESSAGES[result.reason]);
        return;
      }
      const snapshot = await mounted.refreshInstallationProjects(parent.daemonId);
      if (!active.current) return;
      const logicalProjectId = result.projectId ? snapshot.locations.find(item =>
        item.target.daemonId === parent.daemonId && item.target.projectId === result.projectId)?.logicalProjectId : undefined;
      if (!logicalProjectId) {
        setStatus(`Created ${displayFolderPath(result.path)}. It will appear in projects once discovery finds it.`);
        return;
      }
      const selected = [...new Set([...(route.selectedProjectIds ?? []), logicalProjectId])];
      navigateToRoute(selected.length === 1
        ? createLogicalProjectRoute(logicalProjectId)
        : createProjectSelectionRoute(selected));
    } catch (failure) {
      if (active.current) setError((failure instanceof Error ? failure.message : "Unable to create the project.").slice(0, 500));
    } finally {
      if (active.current) setCreating(false);
    }
  }

  return (
    <form
      className="mx-auto flex w-full max-w-content flex-col px-5 pt-1 text-text"
      onSubmit={event => { event.preventDefault(); void create(); }}
    >
      <FormSection title="Location" description="Choose a folder inside one of your project roots. Double-click a folder to open it.">
        <WorkbenchFolderPicker dispatch={dispatch} state={picker} daemonId={startFrom === "copy" ? source?.daemonId : undefined} />
      </FormSection>
      <FormSection title="Start from" description={startFrom === "copy"
        ? "A git clone of the folder: its branches, tags and origin. Uncommitted and ignored files stay behind."
        : "Starter files written before the repository is initialised."}>
        <div className="py-1">
          <WorkbenchSettingsContextRow
            label="Start from"
            value={startFrom}
            options={starts}
            onSelect={id => {
              const next = starts.find(item => item.id === id);
              if (!next || next.id === startFrom) return;
              // Copies place only on their device, so a folder opened elsewhere no longer applies.
              if (next.id === "copy" || startFrom === "copy") dispatch({ type: "home" });
              setStartFrom(next.id);
            }}
          />
        </div>
        {unresolvedCopy ? <p role="status" className="m-0 pb-1 text-[0.8rem] text-fg/muted">
          The folder or device to copy is not connected right now.
        </p> : null}
      </FormSection>
      <FormSection title={<label htmlFor={nameId}>Name</label>} description="The new project's folder name.">
        <WorkbenchTextField
          id={nameId}
          className="w-full"
          autoComplete="off"
          spellCheck={false}
          value={name}
          aria-invalid={Boolean(nameProblem)}
          aria-describedby={nameProblem ? `${nameId}-issue` : undefined}
          onChange={event => { setName(event.target.value); setError(""); setStatus(""); }}
          placeholder="my-project"
        />
        {nameProblem ? <p id={`${nameId}-issue`} role="alert" className="m-0 pt-1 text-[0.8rem] text-danger">{nameProblem}</p> : null}
      </FormSection>
      <div className="mt-6 flex items-center justify-between gap-3 pb-10 pt-3">
        <p
          role={error ? "alert" : "status"}
          {...tooltip(error || status || shownDestination, { whenClipped: true })}
          className={`m-0 min-w-0 truncate ${error ? "text-danger" : "text-fg/muted"}`}
        >{error || status || shownDestination}</p>
        <PrimaryButton type="submit" className="shrink-0" disabled={!destination || creating} pendingHalo={creating}>
          Create project
        </PrimaryButton>
      </div>
    </form>
  );
}
