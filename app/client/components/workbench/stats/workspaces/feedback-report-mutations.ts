/*
 * Exports:
 * - setFeedbackReportsState: mark feedback reports open, resolved or archived on the machines storing them; reports from unknown machines reject.
 */
import type { WorkbenchFeedbackState } from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import { DaemonIdSchema, type DaemonId } from "workbench-shared/workbench/identity";
import type WorkbenchWorkspaceClient from "../../../../workbench/app/WorkbenchWorkspaceClient";

type StoredReport = { daemonId: string | null | undefined; id: number };

const STATE_VERBS: Record<WorkbenchFeedbackState, string> = { archived: "archived", open: "reopened", resolved: "resolved" };

export async function setFeedbackReportsState(workspace: WorkbenchWorkspaceClient, reports: readonly StoredReport[], state: WorkbenchFeedbackState) {
  await Promise.all([...Map.groupBy(reports, ({ daemonId }) => daemonId)].map(([daemonId, owned]) => {
    const daemon: DaemonId | undefined = DaemonIdSchema.safeParse(daemonId).data;
    if (!daemon) throw new Error(`Feedback from an unknown machine cannot be ${STATE_VERBS[state]}.`);
    return workspace.daemon({ kind: "installation", daemonId: daemon }).stats.setFeedbackState(owned.map(({ id }) => id), state);
  }));
}
