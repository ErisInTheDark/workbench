/*
 * Exports:
 * - default ThreadNetworkPanel: the remote threads, folders and feedback this thread can still reach, each revocable, with a
 *   hold-to-confirm revoke for all of them.
 */
"use client";

import type { NetworkHistoryEntry } from "workbench-shared/workbench/network/network-access";
import { UnlinkIcon } from "../workbench-icons";
import NetworkTargetDisplay from "./NetworkTargetDisplay";
import ThreadRevocableList from "./ThreadRevocableList";

export default function ThreadNetworkPanel({ history, onRevoke }: {
  history: readonly NetworkHistoryEntry[];
  onRevoke: (entry: NetworkHistoryEntry) => Promise<void>;
}) {
  const active = history.filter(entry => entry.revokedAt === null);
  return <ThreadRevocableList
    dataAttribute="thread-network-access"
    failure="The access could not be revoked."
    heading={`Networked with ${active.length} remote ${active.length === 1 ? "target" : "targets"}`}
    icon={size => <UnlinkIcon size={size} />}
    items={active}
    label="Network access"
    onRevoke={onRevoke}
    render={entry => <NetworkTargetDisplay compact target={entry.target} />}
    revokeLabel="Revoke access"
  />;
}
