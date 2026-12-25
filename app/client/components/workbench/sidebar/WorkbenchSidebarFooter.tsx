/*
 * Exports:
 * - default WorkbenchSidebarFooter: the sidebar's footer: one-signal threads, git and explorer pills that switch the panel
 *   above them, their signals easing in and out (the threads pill also carries the app's presence pip, set by press-drag
 *   or right-click), then the reload pill with this device's next reload action. Hover cards list the threads waiting on
 *   you and what git has waiting, and warm each other. An underline at the screen's edge and a glow slide to whichever
 *   pill picked the shown panel; a fainter one follows hover.
 */
"use client";

import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";

import type { PresentationDraftReference } from "workbench-shared/state/workbench-presentation-state";
import type { WorkbenchAppRuntimeStore, WorkbenchDaemonRuntimeStore, WorkbenchLogicalProjectSummary } from "workbench-shared/types";
import type { ProjectLocationReference } from "workbench-shared/workbench/project/project-location";
import { useGitPeerState } from "../../../workbench/git/WorkbenchGitPeerState";
import useUserAvailability from "../../../workbench/app/use-user-availability";
import IconButton, { iconButtonClassName } from "../../ui/IconButton";
import PressDragMenu from "../../ui/PressDragMenu";
import StateTooltip from "../../ui/StateTooltip";
import TooltipWarmSection from "../../ui/TooltipWarmSection";
import { swapMotionClassName } from "../../../tailwind/enter-motion-classes";
import { useWorkingTree, useWorkingTreeSnapshot } from "../git/WorkbenchWorkingTreeProvider";
import { useLocalReloadDevice, useReloadSources, useRemoteReloadDevices } from "../reload/use-reload-devices";
import WorkbenchReloadFooterPill from "../reload/WorkbenchReloadFooterPill";
import { useWorkbenchClientController } from "../workbench-client-context";
import { ArrowUpIcon, ComputerIcon, DraftThreadIcon, FolderOpenIcon, GitGraphIcon, NeedsAttentionThreadIcon, type IconProps } from "../workbench-icons";
import WorkbenchThreadSummaryRow from "../WorkbenchThreadSummaryRow";
import { useWorkbenchWorkspace } from "../WorkbenchWorkspaceContext";
import { sidebarPanelTab, type WorkbenchSidebarPanel } from "./sidebar-panel";
import WorkbenchAvailabilityGlyph from "./WorkbenchAvailabilityGlyph";
import WorkbenchCornerBadge, { SIDEBAR_TAB_ICON_SIZE } from "./WorkbenchCornerBadge";
import usePanelTabIndicators, { panelTabIndicatorClassName } from "./use-panel-tab-indicators";
import { getWorkbenchThreadStatusClassName } from "../workbench-thread-status-colors";

const NO_SUBSCRIPTION = () => () => undefined;
const ATTENTION = getWorkbenchThreadStatusClassName("needs-attention-active");

const PILL_CONTENT = "inline-flex items-center gap-0.5 px-1.5 text-[0.8rem]";

const WAITING_SHOWN = 5;

type WaitingThread = WorkbenchLogicalProjectSummary["unsettledThreads"][number];

const PRESENCE = {
  available: { label: "Available", detail: "Agents may ask you questions" },
  away: { label: "Away", detail: "Agents keep working without asking" },
} as const;

function Pill ({ id, label, tooltip, panel, onPanel, children }: {
  id: WorkbenchSidebarPanel; label: string; tooltip?: ReactNode; panel: WorkbenchSidebarPanel;
  onPanel: (panel: WorkbenchSidebarPanel) => void; children: ReactNode;
}) {
  return (
    <IconButton
      {...sidebarPanelTab(id)}
      aria-pressed={panel === id}
      display="bare"
      label={label}
      tooltip={tooltip}
      onClick={() => onPanel(id)}
      shape="pill"
      size="small"
    >
      <span className={PILL_CONTENT}>{children}</span>
    </IconButton>
  );
}

/** The newest waiting threads as links, then how many more wait. */
function WaitingThreads ({ threads }: { threads: WaitingThread[] }) {
  if (!threads.length) return null;
  return (
    <div className="-mx-1.5 flex min-w-0 flex-col">
      {threads.slice(0, WAITING_SHOWN).map(({ entry, location }) => (
        <WorkbenchThreadSummaryRow key={`${location.daemonId}:${entry.threadId}`} projectId={location.projectId} thread={entry} />
      ))}
      {threads.length > WAITING_SHOWN ? <p className="m-0 px-1.5 text-[0.76rem] text-fg/muted">{threads.length - WAITING_SHOWN} more</p> : null}
    </div>
  );
}

/** The threads tab carrying the app's presence: click shows threads, press-drag or right-click sets available or away. */
function PresenceThreadsPill ({ waitingThreads, panel, onPanel }: {
  waitingThreads: WaitingThread[]; panel: WorkbenchSidebarPanel; onPanel: (panel: WorkbenchSidebarPanel) => void;
}) {
  const availability = useUserAvailability();
  const waiting = waitingThreads.length;
  const label = waiting ? `Threads: ${waiting} waiting on you` : "Threads";
  const glyph = (size: IconProps["size"], className = "") => waiting
    ? <NeedsAttentionThreadIcon className={`${ATTENTION} ${className}`} key="waiting" size={size} />
    : <DraftThreadIcon className={className} key="idle" size={size} />;
  const icon = glyph(SIDEBAR_TAB_ICON_SIZE, swapMotionClassName);
  const waitingState = waiting ? [{ icon: glyph(14), label: `${waiting} waiting on you` }] : [];
  const list = <WaitingThreads threads={waitingThreads} />;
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
  if (!availability.known) {
    return <Pill id="threads" label={label} onPanel={onPanel} panel={panel}
      tooltip={waiting ? <StateTooltip states={waitingState} title="Threads">{list}</StateTooltip> : undefined}>{icon}</Pill>;
  }
  const presence = PRESENCE[availability.away ? "away" : "available"];
  return (
    <PressDragMenu
      align="start"
      items={[
        option(false, PRESENCE.available.label, PRESENCE.available.detail),
        option(true, PRESENCE.away.label, PRESENCE.away.detail),
      ]}
      label={`${label} (${availability.away ? "away" : "available"}); drag or right-click to change`}
      tooltip={<StateTooltip
        states={[{ icon: <WorkbenchAvailabilityGlyph away={availability.away} className="size-3.5" />, ...presence }, ...waitingState]}
        title="Threads"
      >{list}</StateTooltip>}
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

/** Threads waiting on you across the selected projects, newest first. */
function useWaitingThreads (projectIds: readonly string[]) {
  const facts = useWorkbenchClientController().mounted?.projectFacts ?? null;
  const data = useSyncExternalStore(facts?.subscribe ?? NO_SUBSCRIPTION, () => facts?.getData());
  return useMemo(() => projectIds
    .flatMap(id => data?.summaries[id]?.unsettledThreads ?? [])
    .filter(({ entry }) => entry.status === "needsAttentionActive")
    .sort((left, right) => right.entry.activityAt - left.entry.activityAt), [data, projectIds]);
}

/** What the browsed folder has waiting: unclaimed changes, commits its upstream lacks, and commits each peer lacks. */
function useGitWork (location: ProjectLocationReference | null) {
  const tree = useWorkingTree();
  useEffect(() => location ? tree.acquireDemand("summary") : undefined, [location, tree]);
  const summary = useWorkingTreeSnapshot().summary;
  const { snapshot } = useGitPeerState(useWorkbenchWorkspace(), location);
  if (!location) return null;
  const unclaimed = summary.repositories.reduce((total, repository) => total + (repository.unclaimed ?? (repository.dirty ? 1 : 0)), 0);
  const upstream = snapshot.data?.upstream?.ahead ? { name: snapshot.data.upstream.name, ahead: snapshot.data.upstream.ahead } : null;
  const peers = (snapshot.data?.peers ?? []).filter(peer => peer.state === "current" && peer.ahead > 0);
  return unclaimed || upstream || peers.length ? { unclaimed, upstream, peers } : null;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function GitWorkTooltip ({ work }: { work: NonNullable<ReturnType<typeof useGitWork>> }) {
  const commits = (count: number) => plural(count, "commit", "commits");
  return (
    <StateTooltip title="Git" states={[
      ...work.unclaimed ? [{
        icon: <span className="size-2 rounded-full bg-accent" />, label: plural(work.unclaimed, "unclaimed change", "unclaimed changes"),
      }] : [],
      ...work.upstream ? [{
        icon: <ArrowUpIcon className="text-fg/muted" size={14} />, label: `${commits(work.upstream.ahead)} to push`, detail: work.upstream.name,
      }] : [],
      ...work.peers.map(peer => ({ icon: <ComputerIcon className="text-fg/muted" size={14} />, label: `${commits(peer.ahead)} ${peer.hostname} lacks` })),
    ]} />
  );
}

export default function WorkbenchSidebarFooter ({
  panel, onPanel, projectIds, location, appRuntime, daemonRuntime, onAskAgent,
}: {
  panel: WorkbenchSidebarPanel;
  onPanel: (panel: WorkbenchSidebarPanel) => void;
  /** The selected projects whose threads count. */
  projectIds: readonly string[];
  /** The browsed folder whose git state counts. */
  location: ProjectLocationReference | null;
  appRuntime: WorkbenchAppRuntimeStore | null;
  daemonRuntime: WorkbenchDaemonRuntimeStore | null;
  onAskAgent: (projectId: string, references: readonly PresentationDraftReference[]) => void;
}) {
  const waiting = useWaitingThreads(projectIds);
  const gitWork = useGitWork(location);
  const gitHasWork = gitWork !== null;
  const sources = useReloadSources(appRuntime);
  const local = useLocalReloadDevice({ appRuntime, daemonRuntime, sources, onAskAgent });
  const remotes = useRemoteReloadDevices({ appRuntime, sources });
  const iconSize = SIDEBAR_TAB_ICON_SIZE;
  const shared = { panel, onPanel };
  const indicators = usePanelTabIndicators(panel);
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
      <TooltipWarmSection>
      <PresenceThreadsPill {...shared} waitingThreads={waiting} />
      <Pill {...shared} id="git" label={gitHasWork ? "Git: changes to claim, push or send" : "Git"}
        tooltip={gitWork ? <GitWorkTooltip work={gitWork} /> : undefined}>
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
      </TooltipWarmSection>
    </footer>
  );
}
