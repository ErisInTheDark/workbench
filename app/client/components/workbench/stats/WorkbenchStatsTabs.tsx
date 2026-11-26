/*
 * Exports:
 * - default WorkbenchStatsTabs: the stats view's own tab row; each tab is a real link to its url.
 */
import { createStatsRoute, WORKBENCH_STATS_TABS, type WorkbenchStatsTab } from "workbench-shared/workbench/navigation/workbench-route";
import { useWorkbenchProjectNavigation } from "../../../workbench/navigation/use-workbench-project-navigation";
import Tabs, { Tab } from "../../ui/Tabs";
import { tooltip } from "../../ui/tooltip-attributes";

const LABELS: Record<WorkbenchStatsTab, { label: string; tooltip: string }> = {
  usage: { label: "Usage", tooltip: "Providers, models, cost, tokens and how models compare" },
  workspaces: { label: "Workspaces", tooltip: "Contended files and agent feedback" },
  tools: { label: "Tools", tooltip: "Tool calls against the prompt tokens they cost" },
};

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
          {...tooltip(LABELS[candidate].tooltip, { placement: "bottom" })}
          variant="header"
        >
          {LABELS[candidate].label}
        </Tab>
      ))}
    </Tabs>
  );
}
