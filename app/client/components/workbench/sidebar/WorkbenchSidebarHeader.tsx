/*
 * Exports:
 * - default WorkbenchSidebarHeader: the sidebar's fixed header: the workbench name with its connection spinner, workspace
 *   search, statistics and settings.
 */
"use client";

import { createSettingsRoute, createStatsRoute } from "workbench-shared/workbench/navigation/workbench-route";
import { useWorkbenchProjectNavigation } from "../../../workbench/navigation/use-workbench-project-navigation";
import IconButton from "../../ui/IconButton";
import { useWorkbenchSearch } from "../search/workbench-search-context";
import { GearIcon, SearchIcon, StatsIcon } from "../workbench-icons";
import WorkbenchConnectionSpinner from "../WorkbenchConnectionSpinner";

export default function WorkbenchSidebarHeader() {
  const search = useWorkbenchSearch();
  const projectHref = useWorkbenchProjectNavigation();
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
      <IconButton as="a" label="Open settings" display="hover-border" href={projectHref(createSettingsRoute(""))}>
        <GearIcon size={20} />
      </IconButton>
    </header>
  );
}
