/*
 * Exports:
 * - default WorkbenchGitRuntimeSettings: show whether the selected daemon's Git is outdated, and upgrade it there when the
 *   daemon can (winget on Windows), or say how otherwise.
 */
"use client";

import { useState } from "react";
import type WorkbenchDaemonClient from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import type { GitRuntimePlatform, GitRuntimeStatus } from "workbench-shared/workbench/git/git-runtime";
import type { DaemonId } from "workbench-shared/workbench/identity";
import useGitRuntimes from "../../workbench/app/use-git-runtimes";
import PrimaryButton from "../ui/PrimaryButton";
import { ExternalLinkIcon } from "./workbench-icons";
import SettingsRecheckButton from "./SettingsRecheckButton";
import WorkbenchLinkButton from "./WorkbenchLinkButton";
import WorkbenchSettingsStatusRow, { type WorkbenchSettingsStatusTone } from "./WorkbenchSettingsStatusRow";

const GIT_FOR_WINDOWS_URL = "https://gitforwindows.org/";

/** How the user gets a newer Git when Workbench cannot run the upgrade itself; Windows shows a download link instead. */
function manualSteps(platform: GitRuntimePlatform) {
  switch (platform) {
    case "win32": return "";
    case "linux": return "Update it with your package manager, then recheck.";
    case "darwin": return "Run brew upgrade git, then recheck.";
  }
}

function present(status: GitRuntimeStatus | null): {
  tone: WorkbenchSettingsStatusTone; status: string; detail: string; action: string | null;
} {
  switch (status?.state) {
    case undefined:
      return { tone: "pending", status: "Checking", detail: "", action: null };
    case "ready":
      return { tone: "ready", status: status.version, detail: "", action: null };
    case "outdated":
      return {
        tone: "failed", status: `${status.version} · outdated`,
        detail: `Some features won't work on this Git version. ${status.upgrade ? "" : manualSteps(status.platform)}`.trim(),
        action: status.upgrade ? "Upgrade Git" : null,
      };
    case "upgrading":
      return { tone: "pending", status: "Upgrading", detail: "Approve the installer prompt on this machine.", action: null };
    case "failed":
      return {
        tone: "failed", status: "Upgrade failed",
        detail: status.upgrade ? "" : manualSteps(status.platform),
        action: status.upgrade ? "Retry" : null,
      };
  }
}

export default function WorkbenchGitRuntimeSettings({ daemon, daemonId }: { daemon: WorkbenchDaemonClient; daemonId: DaemonId }) {
  const status = useGitRuntimes().status(daemonId);
  const [busy, setBusy] = useState<"checking" | "upgrading" | null>(null);
  const [error, setError] = useState("");
  // The daemon owns the upgrade and the observation reports it; replies only surface request failures.
  const send = (kind: NonNullable<typeof busy>, request: () => Promise<GitRuntimeStatus>) => {
    setBusy(kind);
    setError("");
    void request().catch((failure: unknown) => {
      setError(failure instanceof Error ? failure.message.slice(0, 500) : "Git request failed.");
    }).finally(() => setBusy(null));
  };
  const view = present(status);
  const manualWindows = (status?.state === "outdated" || status?.state === "failed")
    && status.platform === "win32" && !status.upgrade;
  return <WorkbenchSettingsStatusRow label="Git" tone={view.tone} status={view.status} detail={view.detail}
    error={status?.state === "failed" ? status.error : error}>
    {view.action ? <PrimaryButton shape="compact" disabled={busy !== null} pendingHalo={busy === "upgrading"}
      onClick={() => send("upgrading", daemon.gitRuntime.upgrade)}>
      {view.action}
    </PrimaryButton> : null}
    {manualWindows ? <WorkbenchLinkButton href={GIT_FOR_WINDOWS_URL} target="_blank" rel="noreferrer">
      Download Git for Windows<ExternalLinkIcon aria-hidden="true" className="size-4" />
    </WorkbenchLinkButton> : null}
    <SettingsRecheckButton subject="Git" checking={busy === "checking"} disabled={busy !== null || status?.state === "upgrading"}
      onClick={() => send("checking", daemon.gitRuntime.recheck)} />
  </WorkbenchSettingsStatusRow>;
}
