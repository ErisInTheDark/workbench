/*
 * Default export:
 * - WorkbenchInstallationSettings: show whether the selected daemon's data root records its running checkout as the installation, and repair it.
 */
"use client";

import type WorkbenchDaemonClient from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import type { InstallationRecordStatus } from "workbench-shared/workbench/installation-record";
import PrimaryButton from "../ui/PrimaryButton";
import SettingsRecheckButton from "./SettingsRecheckButton";
import useDaemonCheck from "./use-daemon-check";
import WorkbenchSettingsStatusRow, { type WorkbenchSettingsStatusTone } from "./WorkbenchSettingsStatusRow";

const UNFOUND = "wb packages in other projects can't find this checkout.";

function present ({ checkoutRoot, record }: InstallationRecordStatus): { tone: WorkbenchSettingsStatusTone; status: string; detail: string; action: string | null } {
  switch (record.state) {
    case "current":
      return { tone: "ready", status: "Recorded", detail: `wb packages in other projects use ${checkoutRoot}.`, action: null };
    case "missing":
      return { tone: "action", status: "Not recorded", detail: UNFOUND, action: "Record this checkout" };
    case "elsewhere":
      return {
        tone: "action", status: "Elsewhere",
        detail: `${record.phase === "ready" ? "Recorded" : `Unfinished (${record.phase}) install`} at ${record.root}.\n${UNFOUND}`,
        action: "Use this checkout",
      };
    case "invalid":
      return { tone: "failed", status: "Invalid", detail: `${record.message}\n${UNFOUND}`, action: "Replace with this checkout" };
  }
}

export default function WorkbenchInstallationSettings ({ daemon }: { daemon: WorkbenchDaemonClient }) {
  const { value: status, busy, checking, error, check, act } = useDaemonCheck(daemon.installationRecord.read, "Installation record request failed.");
  const view = status ? present(status)
    : { tone: "pending" as const, status: "Checking", detail: "Checking this daemon's installation record...", action: null };
  return <WorkbenchSettingsStatusRow label="Installation" tone={view.tone} status={view.status} detail={view.detail} error={error}>
    {view.action ? <PrimaryButton shape="compact" disabled={busy !== null} pendingHalo={busy === "acting"}
      onClick={() => act(daemon.installationRecord.adopt)}>
      {view.action}
    </PrimaryButton> : null}
    <SettingsRecheckButton subject="installation record" checking={checking} disabled={busy !== null} onClick={check} />
  </WorkbenchSettingsStatusRow>;
}
