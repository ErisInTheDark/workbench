/*
 * Exports:
 * - default WorkbenchSidebarHeader: the sidebar's fixed header: the workbench name with its connection spinner, workspace
 *   search, statistics and settings, whose red pip says a machine's Git needs fixing.
 */
"use client";

import { createSettingsRoute, createStatsRoute } from "workbench-shared/workbench/navigation/workbench-route";
import { useWorkbenchProjectNavigation } from "../../../workbench/navigation/use-workbench-project-navigation";
import IconButton from "../../ui/IconButton";
import { useWorkbenchSearch } from "../search/workbench-search-context";
import { GearIcon, SearchIcon, StatsIcon } from "../workbench-icons";
import WorkbenchConnectionSpinner from "../WorkbenchConnectionSpinner";
import useGitRuntimes from "../../../workbench/app/use-git-runtimes";
import WorkbenchCornerBadge from "./WorkbenchCornerBadge";

export default function WorkbenchSidebarHeader() {
  const search = useWorkbenchSearch();
  const projectHref = useWorkbenchProjectNavigation();
  const gitAttention = useGitRuntimes().attention.size > 0;
  return (
    <header className="z-10 col-start-1 row-start-1 grid min-w-0 grid-cols-[1fr_auto_auto_auto] items-center gap-1 pt-3 pb-2 pl-5 pr-2">
      <span className="flex min-w-0 items-center gap-2 text-xl font-semibold leading-tight text-text">
        <span className="min-w-0 truncate">workbench</span>
        <WorkbenchConnectionSpinner />
      </span>
      <IconButton label="Open workspace search" display="hover-border" onClick={() => search.open()} type="button">
        <SearchIcon size={20} />
      </IconButton>
      <IconButton as="a" label="Open statistics" display="hover-border" href={projectHref(createStatsRoute(null))}>
        <StatsIcon size={20} />
      </IconButton>
      <IconButton as="a" label={gitAttention ? "Open settings: a machine's Git needs fixing" : "Open settings"} display="hover-border"
        href={projectHref(createSettingsRoute(""))}>
        <WorkbenchCornerBadge icon={<GearIcon size={20} />} shown={gitAttention}
          badge={<span className="size-full rounded-full bg-danger" />} />
      </IconButton>
    </header>
  );
}
