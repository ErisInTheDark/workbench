/*
 * Exports:
 * - default WorkbenchSidebarFooter: the sidebar's footer: one-signal threads, git and explorer pills that switch the panel
 *   above them, their signals easing in and out (the threads pill also carries the app's presence pip, set by press-drag
 *   or right-click), then the reload pill with this device's next reload action. An underline at the screen's edge and a
 *   glow slide to whichever pill picked the shown panel; a fainter one follows hover.
 */
"use client";

import { useEffect, useSyncExternalStore, type ReactNode } from "react";

import type { PresentationDraftReference } from "workbench-shared/state/workbench-presentation-state";
import type { WorkbenchAppRuntimeStore, WorkbenchDaemonRuntimeStore } from "workbench-shared/types";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { useGitPeerState } from "../../../workbench/git/WorkbenchGitPeerState";
import useUserAvailability from "../../../workbench/app/use-user-availability";
import IconButton, { iconButtonClassName } from "../../ui/IconButton";
import PressDragMenu from "../../ui/PressDragMenu";
import { swapMotionClassName } from "../../../tailwind/enter-motion-classes";
import { useWorkingTree, useWorkingTreeSnapshot } from "../git/WorkbenchWorkingTreeProvider";
import { useLocalReloadDevice, useReloadSources, useRemoteReloadDevices } from "../reload/use-reload-devices";
import WorkbenchReloadFooterPill from "../reload/WorkbenchReloadFooterPill";
import { useWorkbenchClientController } from "../workbench-client-context";
import { DraftThreadIcon, FolderOpenIcon, GitGraphIcon, NeedsAttentionThreadIcon } from "../workbench-icons";
import { useWorkbenchWorkspace } from "../WorkbenchWorkspaceContext";
import { sidebarPanelTab, type WorkbenchSidebarPanel } from "./sidebar-panel";
import WorkbenchAvailabilityGlyph from "./WorkbenchAvailabilityGlyph";
import WorkbenchCornerBadge, { SIDEBAR_TAB_ICON_SIZE } from "./WorkbenchCornerBadge";
import usePanelTabIndicators, { panelTabIndicatorClassName } from "./use-panel-tab-indicators";

const NO_SUBSCRIPTION = () => () => undefined;
const ATTENTION = "text-amber-600 dark:text-amber-300";

const PILL_CONTENT = "inline-flex items-center gap-0.5 px-1.5 text-[0.8rem]";

function Pill ({ id, label, panel, onPanel, children }: {
  id: WorkbenchSidebarPanel; label: string; panel: WorkbenchSidebarPanel;
  onPanel (panel: WorkbenchSidebarPanel): void; children: ReactNode;
}) {
  return (
    <IconButton
      {...sidebarPanelTab(id)}
      aria-pressed={panel === id}
      display="bare"
      label={label}
      onClick={() => onPanel(id)}
      shape="pill"
      size="small"
    >
      <span className={PILL_CONTENT}>{children}</span>
    </IconButton>
  );
}

/** The threads tab carrying the app's presence: click shows threads, press-drag or right-click sets available or away. */
function PresenceThreadsPill ({ label, panel, onPanel, icon }: {
  label: string; panel: WorkbenchSidebarPanel; onPanel (panel: WorkbenchSidebarPanel): void;
  /** The glyph the presence pip is cut into. */
  icon: ReactNode;
}) {
  const availability = useUserAvailability();
  const option = (away: boolean, name: string, hint: string) => ({
    id: away ? "away" : "available",
    checked: availability.away === away,
    content: <span className="flex items-center gap-2.5">
      <WorkbenchAvailabilityGlyph away={away} />
      <span className="min-w-0">
        <span className="block font-semibold text-text">{name}</span>
        <span className="block text-xs text-fg/muted">{hint}</span>
      </span>
    </span>,
  });
  // Until presence is known the tab stays a plain panel switch.
  if (!availability.known) return <Pill id="threads" label={label} onPanel={onPanel} panel={panel}>{icon}</Pill>;
  return (
    <PressDragMenu
      align="start"
      items={[
        option(false, "Available", "Agents may ask you questions"),
        option(true, "Away", "Agents keep working without asking"),
      ]}
      label={`${label} (${availability.away ? "away" : "available"}); drag or right-click to change`}
      onActivate={() => onPanel("threads")}
      onSelect={id => availability.setAway(id === "away")}
      triggerAppearance="plain"
      triggerAttributes={{ ...sidebarPanelTab("threads"), "aria-pressed": panel === "threads" }}
      triggerClassName={iconButtonClassName({ shape: "pill", size: "small", display: "bare" })}
    >
      <span className={PILL_CONTENT}>
        <WorkbenchCornerBadge
          badge={<WorkbenchAvailabilityGlyph away={availability.away} className="size-full" pip />}
          icon={icon}
        />
      </span>
    </PressDragMenu>
  );
}

/** Threads waiting on you across the selected projects. */
function useWaitingThreads (projectIds: readonly string[]) {
  const facts = useWorkbenchClientController().mounted?.projectFacts ?? null;
  return useSyncExternalStore(facts?.subscribe ?? NO_SUBSCRIPTION, () => projectIds.reduce((total, id) =>
    total + (facts?.getSummary(id)?.counts.needsAttentionActive ?? 0), 0));
}

/** Whether the browsed folder has unclaimed changes, unpushed commits or commits a peer lacks. */
function useGitHasWork (location: ProjectLocationReference | null) {
  const tree = useWorkingTree();
  useEffect(() => location ? tree.acquireDemand("summary") : undefined, [location, tree]);
  const summary = useWorkingTreeSnapshot().summary;
  const { snapshot } = useGitPeerState(useWorkbenchWorkspace(), location);
  if (!location) return false;
  return summary.repositories.some(repository => (repository.unclaimed ?? (repository.dirty ? 1 : 0)) > 0)
    || (snapshot.data?.upstream?.ahead ?? 0) > 0
    || (snapshot.data?.peers ?? []).some(peer => peer.state === "current" && peer.ahead > 0);
}

export default function WorkbenchSidebarFooter ({
  panel, onPanel, projectIds, location, appRuntime, daemonRuntime, onAskAgent,
}: {
  panel: WorkbenchSidebarPanel;
  onPanel (panel: WorkbenchSidebarPanel): void;
  /** The selected projects whose threads count. */
  projectIds: readonly string[];
  /** The browsed folder whose git state counts. */
  location: ProjectLocationReference | null;
  appRuntime: WorkbenchAppRuntimeStore | null;
  daemonRuntime: WorkbenchDaemonRuntimeStore | null;
  onAskAgent (projectId: string, references: readonly PresentationDraftReference[]): void;
}) {
  const waiting = useWaitingThreads(projectIds);
  const gitHasWork = useGitHasWork(location);
  const sources = useReloadSources(appRuntime);
  const local = useLocalReloadDevice({ appRuntime, daemonRuntime, sources, onAskAgent });
  const remotes = useRemoteReloadDevices({ appRuntime, sources });
  const iconSize = SIDEBAR_TAB_ICON_SIZE;
  const shared = { panel, onPanel };
  const indicators = usePanelTabIndicators(panel);
  const threadsLabel = waiting ? `Threads: ${waiting} waiting on you` : "Threads";
  const threadsIcon = waiting
    ? <NeedsAttentionThreadIcon className={`${ATTENTION} ${swapMotionClassName}`} key="waiting" size={iconSize} />
    : <DraftThreadIcon className={swapMotionClassName} key="idle" size={iconSize} />;
  return (
    <footer
      className={`
        relative z-10 col-start-1 row-start-3 flex min-w-0 items-center gap-0.5 pl-3 pr-4
        pt-2 pb-[calc(0.5rem+min(0.75rem,var(--workbench-safe-area-bottom,0px)))]
      `}
      onPointerLeave={indicators.onPointerLeave}
      onPointerMove={indicators.onPointerMove}
      ref={indicators.footer}
    >
      <span aria-hidden="true" className={`${panelTabIndicatorClassName} opacity-45`} data-shown="false" ref={indicators.hovered} />
      <span aria-hidden="true" className={panelTabIndicatorClassName} data-shown="false" ref={indicators.picked} />
      <PresenceThreadsPill {...shared} icon={threadsIcon} label={threadsLabel} />
      <Pill {...shared} id="git" label={gitHasWork ? "Git: changes to claim, push or send" : "Git"}>
        <WorkbenchCornerBadge
          badge={<span className="size-full rounded-full bg-accent" />}
          icon={<GitGraphIcon size={iconSize} />}
          shown={gitHasWork}
        />
      </Pill>
      <Pill {...shared} id="explorer" label="Explorer"><FolderOpenIcon size={iconSize} /></Pill>
      <span className="ml-auto flex min-w-0 justify-end">
        <WorkbenchReloadFooterPill
          local={local}
          onOpen={() => onPanel("reload")}
          pressed={panel === "reload"}
          remotes={remotes}
          tabOutOfDate={sources.tabOutOfDate && !sources.pullRunning}
        />
      </span>
    </footer>
  );
}
