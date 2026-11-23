/*
 * Exports:
 * - default ProviderRuntimeStatusRow: a settings row for a Workbench-installed provider runtime that is not ready yet: its install
 *   state, the install, update or retry button, and recheck; a capability row needing that runtime names it as a requirement.
 */
"use client";

import type { ProviderRuntimeStatus } from "workbench-shared/workbench/provider/provider-runtime";
import { providerLabels } from "../../workbench/provider-labels";
import PrimaryButton from "../ui/PrimaryButton";
import SettingsRecheckButton from "./SettingsRecheckButton";
import WorkbenchSettingsStatusRow, { type WorkbenchSettingsStatusTone } from "./WorkbenchSettingsStatusRow";

interface RuntimeView { tone: WorkbenchSettingsStatusTone; status: string; detail: string; action: string | null }

/** `purpose` finishes "Install … to …"; `needed` names the runtime in statuses of a row that depends on it. */
function runtimeView(status: ProviderRuntimeStatus, installing: boolean, purpose: string, needed: boolean): RuntimeView {
  const label = providerLabels[status.provider];
  const of = needed ? ` ${label}` : "";
  if (installing || status.state === "installing") {
    return { tone: "pending", status: `Installing${of}`, detail: `Downloading ${label} ${status.version} onto this daemon...`, action: null };
  }
  switch (status.state) {
    case "ready":
      return { tone: "ready", status: `Ready · ${status.version}`, detail: `Threads use Workbench's pinned ${label} build.`, action: null };
    case "missing":
      return status.installedVersion
        ? { tone: "action", status: needed ? `Needs ${label} update` : "Update needed", detail: `${status.installedVersion} is installed; this Workbench needs ${status.version}.`, action: "Update" }
        : { tone: "action", status: needed ? `Needs ${label}` : "Not installed", detail: `Install ${label} ${status.version} to ${purpose}.`, action: "Install" };
    case "failed":
      return { tone: "failed", status: needed ? `${label} install failed` : "Install failed", detail: status.error ?? "The install failed. See the daemon log.", action: "Retry" };
    case "unsupported":
      return { tone: "failed", status: "Unsupported", detail: status.error ?? `${label} has no build for this daemon's platform.`, action: null };
  }
}

export default function ProviderRuntimeStatusRow({ label, runtime, installing, checking, purpose, onInstall, onRecheck }: {
  /** The row's name; a name other than the runtime's makes this a capability row that needs it. */
  label: string;
  runtime: ProviderRuntimeStatus;
  installing: boolean;
  checking: boolean;
  /** What installing enables, finishing "Install … to …". */
  purpose: string;
  onInstall: () => void;
  onRecheck: () => void;
}) {
  const view = runtimeView(runtime, installing, purpose, label !== providerLabels[runtime.provider]);
  return <WorkbenchSettingsStatusRow label={label} tone={view.tone} status={view.status} detail={view.detail}>
    {view.action ? <PrimaryButton shape="compact" onClick={onInstall}>{view.action}</PrimaryButton> : null}
    <SettingsRecheckButton subject={label} checking={checking} onClick={onRecheck} />
  </WorkbenchSettingsStatusRow>;
}
