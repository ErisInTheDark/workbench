/*
 * Exports:
 * - default useGitRuntimes: every connected daemon's Git status, which of them need the user to fix their Git, and
 *   one daemon's status by id.
 */
"use client";

import { gitRuntimeNeedsAttention, type GitRuntimeStatus } from "workbench-shared/workbench/git/git-runtime";
import type { DaemonId } from "workbench-shared/workbench/identity";
import { useWorkbenchWorkspace } from "../../components/workbench/WorkbenchWorkspaceContext";
import useWorkspaceObservation from "./use-workspace-observation";

export default function useGitRuntimes() {
  const workspace = useWorkbenchWorkspace();
  const entries = useWorkspaceObservation(workspace, { kind: "gitRuntimes" }).value?.data ?? [];
  const attention = new Set(entries.filter(entry => gitRuntimeNeedsAttention(entry.status)).map(entry => entry.daemonId));
  return {
    /** Daemons whose Git needs fixing. */
    attention: attention as ReadonlySet<DaemonId>,
    status: (daemonId: DaemonId): GitRuntimeStatus | null => entries.find(entry => entry.daemonId === daemonId)?.status ?? null,
  };
}
