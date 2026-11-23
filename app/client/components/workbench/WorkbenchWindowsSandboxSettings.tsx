/*
 * Exports:
 * - default WorkbenchWindowsSandboxSettings: show whether the selected Windows daemon's agent shells get Codex's elevated sandbox,
 *   and set it up there.
 */
"use client";

import { useCallback, useEffect, useRef } from "react";
import type WorkbenchDaemonClient from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import type { WindowsSandboxStatus } from "workbench-shared/workbench/provider/windows-sandbox";
import PrimaryButton from "../ui/PrimaryButton";
import SettingsRecheckButton from "./SettingsRecheckButton";
import useDaemonCheck from "./use-daemon-check";
import WorkbenchSettingsStatusRow, { type WorkbenchSettingsStatusTone } from "./WorkbenchSettingsStatusRow";

const BASIC_DETAIL = "Sandboxed commands run as you, and blocked network access is only advisory.";

type WindowsSandboxRowStatus = Exclude<WindowsSandboxStatus, { state: "unsupported" }>;

function present(status: WindowsSandboxRowStatus | null): { tone: WorkbenchSettingsStatusTone; status: string; detail: string; action: string | null } {
  switch (status?.state) {
    case undefined:
      return { tone: "pending", status: "Checking", detail: "Checking this daemon's Windows sandbox...", action: null };
    case "ready":
      return {
        tone: "ready", status: "Elevated",
        detail: "Sandboxed commands run as separate Windows accounts, and the firewall enforces blocked network access.", action: null,
      };
    case "not-set-up":
      return {
        tone: "action", status: "Basic",
        detail: `${BASIC_DETAIL} Setting up the elevated sandbox once needs administrator approval on this daemon's machine.`, action: "Set up",
      };
    case "update-required":
      return {
        tone: "action", status: "Needs update",
        detail: `Codex changed its elevated sandbox, so it needs updating. Until then: ${BASIC_DETAIL}`, action: "Update",
      };
    case "setting-up":
      return { tone: "pending", status: "Setting up", detail: "Approve the administrator prompt on this daemon's machine...", action: null };
    case "failed":
      return { tone: "failed", status: "Setup failed", detail: BASIC_DETAIL, action: "Retry" };
  }
}

export default function WorkbenchWindowsSandboxSettings({ daemon }: { daemon: WorkbenchDaemonClient }) {
  const { value: status, checking, error, check, act } = useDaemonCheck(daemon.windowsSandbox.read, "Sandbox check failed.");
  /** The setting-up status this row already waits on; a fresh one from a read means a setup started elsewhere. */
  const joined = useRef<WindowsSandboxStatus | null>(null);

  /** Starts or joins the daemon-owned setup; it keeps going if this view closes, and a dropped reply rereads its real state. */
  const setUp = useCallback(() => {
    const pending: WindowsSandboxStatus = { state: "setting-up" };
    joined.current = pending;
    act(daemon.windowsSandbox.setUp, { optimistic: pending, onFailure: "recheck" });
  }, [act, daemon]);

  useEffect(() => {
    if (status?.state === "setting-up" && joined.current !== status) setUp();
  }, [setUp, status]);

  if (status?.state === "unsupported") return null;
  const view = present(status);
  const failure = status?.state === "failed" ? status.error : error;
  return <WorkbenchSettingsStatusRow label="Windows sandbox" tone={view.tone} status={view.status} detail={view.detail} error={failure}>
    {view.action ? <PrimaryButton shape="compact" onClick={setUp}>{view.action}</PrimaryButton> : null}
    <SettingsRecheckButton subject="the Windows sandbox" checking={checking} disabled={status?.state === "setting-up"} onClick={check} />
  </WorkbenchSettingsStatusRow>;
}
