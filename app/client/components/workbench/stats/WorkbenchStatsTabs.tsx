/*
 * Exports:
 * - default WorkbenchStatsTabs: the stats view's own tab row; each tab is a real link to its url.
 */
import { createStatsRoute, WORKBENCH_STATS_TABS, type WorkbenchStatsTab } from "workbench-shared/workbench/navigation/workbench-route";
import { useWorkbenchProjectNavigation } from "../../../workbench/navigation/use-workbench-project-navigation";
import Tabs, { Tab } from "../../ui/Tabs";

const LABELS: Record<WorkbenchStatsTab, string> = { usage: "Usage", workspaces: "Workspaces", tools: "Tools" };

export default function WorkbenchStatsTabs({ tab }: { tab: WorkbenchStatsTab }) {
  const href = useWorkbenchProjectNavigation();
  return (
    <Tabs className="-ml-2 flex min-w-0 items-center gap-0.5 overflow-x-auto" label="Statistics">
      {WORKBENCH_STATS_TABS.map((candidate) => (
        <Tab
          as="a"
          href={href(createStatsRoute(null, candidate))}
          key={candidate}
          selected={candidate === tab}
          variant="header"
        >
          {LABELS[candidate]}
        </Tab>
      ))}
    </Tabs>
  );
}
