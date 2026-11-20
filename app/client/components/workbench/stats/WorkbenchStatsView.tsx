"use client";

/*
 * Exports:
 * - default WorkbenchStatsView: feed the app's stats store its view facts and persisted window and price mode, nudge limit refresh, and render the stats tab row, the routed tab's lead, the shared controls, and the tab.
 */
import { useContext, useEffect, useLayoutEffect, useState, type ComponentType } from "react";

import appStateReleases from "workbench-shared/state/workbench-app-state-releases";
import type { WorkbenchProjectOption } from "workbench-shared/types";
import type { WorkbenchStatsTab } from "workbench-shared/workbench/navigation/workbench-route";
import { useWorkbenchGlobalPreference } from "../workbench-client-state-context";
import WorkbenchWorkspaceContext, { WorkbenchOperationsContext as WorkbenchDaemonClientContext } from "../WorkbenchWorkspaceContext";
import type { StatsProjectScope } from "./stats-project-scope";
import useStats from "./use-stats";
import WorkbenchStatsControls from "./WorkbenchStatsControls";
import WorkbenchStatsTabs from "./WorkbenchStatsTabs";
import { DEFAULT_STATS_PREFERENCES, type StatsInputs } from "./WorkbenchStatsStore";
import WorkbenchStatsToolsTab from "./tools/WorkbenchStatsToolsTab";
import WorkbenchStatsLimits from "./usage/WorkbenchStatsLimits";
import WorkbenchStatsUsageTab from "./usage/WorkbenchStatsUsageTab";
import WorkbenchStatsWorkspacesTab from "./workspaces/WorkbenchStatsWorkspacesTab";

/** `Lead` renders above the shared controls, for panels the controls do not narrow. */
const TABS: Record<WorkbenchStatsTab, { Lead?: ComponentType; Body: ComponentType }> = {
  tools: { Body: WorkbenchStatsToolsTab },
  usage: { Lead: WorkbenchStatsLimits, Body: WorkbenchStatsUsageTab },
  workspaces: { Body: WorkbenchStatsWorkspacesTab },
};

export default function WorkbenchStatsView({ onAddressFeedback, projects, scope, tab, threadRoute }: {
  /** Opens a new thread in the project, its composer seeded with the prompt. */
  onAddressFeedback: StatsInputs["addressFeedback"];
  threadRoute: StatsInputs["threadRoute"];
  projects: readonly WorkbenchProjectOption[];
  /** The sidebar selection, resolved onto this daemon's projects. */
  scope: StatsProjectScope;
  tab: WorkbenchStatsTab;
}) {
  const daemon = useContext(WorkbenchDaemonClientContext);
  const workspace = useContext(WorkbenchWorkspaceContext);
  const store = useStats.store();
  const [actionError, setActionError] = useState("");
  const since = appStateReleases.statsPreferences.version;
  const [range, saveRange] = useWorkbenchGlobalPreference("statsRange", DEFAULT_STATS_PREFERENCES.range, since);
  const [pricing, savePricing] = useWorkbenchGlobalPreference("statsPricing", DEFAULT_STATS_PREFERENCES.pricing, since);

  // Panels lease sections during render-time subscription, so app facts must land before they paint.
  useLayoutEffect(() => {
    store.setInputs({ addressFeedback: onAddressFeedback, pricing, projects, range, savePricing, saveRange, scope, threadRoute });
  });

  // Commands only nudge the daemon; their effects stream back through the observations. They run on every
  // connection, so a cold load waits for the socket instead of failing before it opens.
  useEffect(() => {
    if (!daemon || !workspace) return;
    let active = true;
    const report = (error: unknown, fallback: string) => {
      if (active) setActionError(error instanceof Error ? error.message : fallback);
    };
    const nudge = () => {
      void daemon.stats.refreshRateLimits()
        .then(() => { if (active) setActionError(""); })
        .catch((error: unknown) => report(error, "Unable to refresh plan limits."));
    };
    const unsubscribeOpen = workspace.rpc.onOpen(nudge);
    if (workspace.rpc.connected) nudge();
    return () => {
      active = false;
      unsubscribeOpen();
    };
  }, [daemon, workspace]);

  const { Lead, Body } = TABS[tab];
  return (
    <div className="mx-auto flex w-full max-w-[76rem] flex-col gap-7 pb-10 pt-1">
      <WorkbenchStatsTabs tab={tab} />
      {Lead ? <Lead key={`${tab}:lead`} /> : null}
      <WorkbenchStatsControls error={actionError} tab={tab} />
      <Body key={tab} />
    </div>
  );
}
