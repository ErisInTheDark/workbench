/*
 * Exports: default WorkbenchGitPeerTransferButton: Pull from, or fast-forward or force Push to, one peer folder treated as
 * a remote, previewing the commits that would move on hover.
 */
"use client";

import type { GitPeerAddress } from "workbench-shared/workbench/git/git-peer-contracts";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { useGitPeerState } from "../../../workbench/git/WorkbenchGitPeerState";
import PrimaryButton from "../../ui/PrimaryButton";
import Tooltip from "../../ui/Tooltip";
import { ArrowUpIcon } from "../workbench-icons";
import { useWorkbenchWorkspace } from "../WorkbenchWorkspaceContext";
import WorkbenchGitPeerTooltip from "./WorkbenchGitPeerTooltip";
import WorkbenchGitSyncButton from "./WorkbenchGitSyncButton";

export default function WorkbenchGitPeerTransferButton({ location, peer: address, action, force = false, className }: {
  location: ProjectLocationReference;
  peer: GitPeerAddress;
  action: "pull" | "push";
  /** Push replaces the peer's rewritten copies instead of fast-forwarding it. */
  force?: boolean;
  className?: string;
}) {
  const { state, snapshot } = useGitPeerState(useWorkbenchWorkspace(), location);
  const peer = snapshot.data?.peers.find(item => item.daemonId === address.daemonId && item.projectId === address.projectId);
  const running = snapshot.busy?.peerKey === `${address.daemonId}/${address.projectId}` && snapshot.busy.action === action
    ? snapshot.busy.mode : null;
  const current = peer?.state === "current" ? peer : null;
  const disabled = !state || !current || snapshot.busy !== null;
  const preview = (mode: Parameters<typeof WorkbenchGitPeerTooltip>[0]["mode"], unavailable: string | null) => <WorkbenchGitPeerTooltip
    key={`${location.daemonId}/${location.projectId}/${address.daemonId}/${address.projectId}/${snapshot.data?.branch}/${action}`}
    location={location} peer={address} hostname={peer?.hostname ?? "peer"} branch={snapshot.data?.branch ?? null}
    action={action} mode={mode} unavailable={unavailable ?? (!current ? "Device unavailable" : null)} />;
  if (action === "pull") {
    return <WorkbenchGitSyncButton
      location={location} className={className}
      fastForward={Boolean(current && current.ahead === 0 && current.behind > 0)} busyMode={running} disabled={disabled}
      menuId={`git-peer-pull-${address.daemonId}-${address.projectId}`}
      onTransfer={mode => { if (state && current) void state.transfer(current, { action: "pull", mode }); }}
      tooltip={preview}
    />;
  }
  return <Tooltip placement="top" interactive content={preview("fastForward", null)}>
    <span className="inline-flex shrink-0">
      <PrimaryButton shape="compact" className={className} disabled={disabled} pendingHalo={running !== null}
        onClick={() => { if (state && current) void state.transfer(current, { action: "push", force }); }}>
        <ArrowUpIcon size={14} className="mr-1 shrink-0" />{force ? "Force push" : "Push"} {current?.ahead ?? ""}
      </PrimaryButton>
    </span>
  </Tooltip>;
}
