/*
 * Default export:
 * - WorkbenchRepoPrerequisiteSettings: show the selected daemon's virtual repository prerequisites with install guidance and recheck.
 */
"use client";

import type WorkbenchDaemonClient from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import type { VirtualRepoAvailability } from "workbench-shared/workbench/repo/virtual-repo-contract";
import { ExternalLinkIcon } from "./workbench-icons";
import SettingsRecheckButton from "./SettingsRecheckButton";
import useDaemonCheck from "./use-daemon-check";
import WorkbenchLinkButton from "./WorkbenchLinkButton";
import WorkbenchSettingsStatusRow, { type WorkbenchSettingsStatusTone } from "./WorkbenchSettingsStatusRow";

const WINFSP_DOWNLOAD_URL = "https://winfsp.dev/rel/";

function present (availability: VirtualRepoAvailability): { tone: WorkbenchSettingsStatusTone; status: string; detail: string } {
  switch (availability.status) {
    case "available":
      return { tone: "ready", status: "Ready", detail: "Agents can use wb git repo to read remote repositories as read-only folders." };
    case "missing":
      if (availability.requirement === "winfsp") {
        return { tone: "action", status: "Needs WinFsp", detail: "Install WinFsp on this daemon's machine (only the default Core component is required)." };
      }
      if (availability.requirement === "fuse") {
        return { tone: "action", status: "Needs FUSE", detail: "Install fuse3 with your package manager, then recheck." };
      }
      return { tone: "action", status: "Needs Git", detail: "Git 2.44 or newer must be on this daemon's PATH." };
    case "nativeMissing":
      return { tone: "failed", status: "Sidecar missing", detail: "Run pnpm build:repo in the Workbench repository." };
    case "unsupported":
      return { tone: "failed", status: "Unsupported", detail: "Virtual repositories need Windows or Linux on x64." };
    case "checkFailed":
      return { tone: "failed", status: "Check failed", detail: "Prerequisites could not be checked. Recheck, or see the daemon log." };
  }
}

export default function WorkbenchRepoPrerequisiteSettings ({ daemon }: { daemon: WorkbenchDaemonClient }) {
  const { value: availability, checking, error, check } = useDaemonCheck(daemon.virtualRepos.availability, "Availability check failed.");
  const view = availability ? present(availability)
    : { tone: "pending" as const, status: "Checking", detail: "Checking this daemon's prerequisites..." };
  const showWinFsp = availability?.status === "missing" && availability.requirement === "winfsp";
  return <WorkbenchSettingsStatusRow label="Virtual repositories" tone={view.tone} status={view.status} detail={view.detail} error={error}>
    {showWinFsp ? <WorkbenchLinkButton href={WINFSP_DOWNLOAD_URL} target="_blank" rel="noreferrer">
      Download WinFsp<ExternalLinkIcon aria-hidden="true" className="size-4" />
    </WorkbenchLinkButton> : null}
    <SettingsRecheckButton subject="prerequisites" checking={checking} onClick={check} />
  </WorkbenchSettingsStatusRow>;
}
