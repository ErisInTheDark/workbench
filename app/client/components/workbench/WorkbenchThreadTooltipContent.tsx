/*
 * Exports:
 * - ThreadTooltipSection: one flush tooltip section under a hairline; `bleed` spans the tooltip surface's padding for edge-to-edge notices.
 * - ThreadTooltipProposals: a thread's pending proposal cards as one tooltip section.
 * - default ThreadTooltipContent: render thread title (after a subagent's coloured name, or the thread's own agent name) with its title history beneath, status, then caller sections and active claim paths (leased from the thread observation) grouped per coloured, titled subagent, without exposing stashed paths.
 */
"use client";

import type { ComponentProps, ComponentType, ReactNode } from "react";

import type { ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import ClaimedPathsPanel from "./ClaimedPathsPanel";
import ThreadGitArcProposalList from "./thread-view/ThreadGitArcProposalList";
import ThreadAgentName, { ThreadAgentNamedTitle } from "./thread-view/ThreadAgentName";
import type { WorkbenchThreadRouteTarget } from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchSubagentClaims } from "./use-workbench-subagent-claims";
import { useThread } from "./use-thread";
import { SnoozedThreadIcon, type IconProps } from "./workbench-icons";
import WorkbenchRelativeTime from "./WorkbenchRelativeTime";
import WorkbenchThreadTitleHistory from "./WorkbenchThreadTitleHistory";

/** Sections sit flush between hairlines; only a questionnaire keeps its own card above them. */
export function ThreadTooltipSection({ bleed = false, className = "", ...section }: ComponentProps<"section"> & {
  /** Spans the tooltip surface's `px-3`, so a notice's bar sits on the tooltip edge. */
  bleed?: boolean;
}) {
  return <section {...section} className={`min-w-0 border-t border-fg/10 pt-2 ${bleed ? "-mx-3" : ""} ${className}`} />;
}

/** A thread's pending proposal cards as a tooltip section, at the thread's text size. */
export function ThreadTooltipProposals(props: ComponentProps<typeof ThreadGitArcProposalList>) {
  return (
    <ThreadTooltipSection aria-label="Commit proposals" className="!pt-0" data-thread-tooltip-proposal="commit">
      <div className="-mx-3 text-transcript">
        <ThreadGitArcProposalList {...props} />
      </div>
    </ThreadTooltipSection>
  );
}

/** Rows only count claims; the open tooltip leases the thread, whose observation carries the paths. */
function ClaimedFiles({ ownName, projectId, subagentClaims, target, withOwn }: {
  ownName?: string;
  projectId: ProjectId;
  subagentClaims: readonly WorkbenchSubagentClaims[];
  target: WorkbenchThreadRouteTarget;
  withOwn: boolean;
}) {
  const thread = useThread(projectId, target);
  if (!thread.entry) {
    return (
      <ThreadTooltipSection aria-label="Claimed files">
        <p className="m-0 text-[0.76rem] text-fg/muted">{thread.status === "failed" ? "Claimed files are unavailable." : "Loading claimed files…"}</p>
      </ThreadTooltipSection>
    );
  }
  const ownClaims = withOwn ? thread.entry.gitArc?.claimedPaths ?? [] : [];
  const children = subagentClaims.flatMap(child => {
    const paths = thread.subagentClaimPaths[child.threadId];
    return paths?.length ? [{ child, paths }] : [];
  });
  if (!ownClaims.length && !children.length) return null;
  return (
    <ThreadTooltipSection aria-label="Claimed files" className="flex flex-col gap-2">
      {ownClaims.length ? (
        <ClaimedPathsPanel label={children.length ? ownName ? <ThreadAgentName thread={{ agentNickname: ownName }} /> : "Main agent" : undefined} paths={ownClaims} projectId={projectId} />
      ) : null}
      {children.map(({ child, paths }) => (
        <ClaimedPathsPanel
          key={child.threadId}
          label={<ThreadAgentName subagent={child} thread={null} />}
          paths={paths}
          projectId={projectId}
          title={child.title}
        />
      ))}
    </ThreadTooltipSection>
  );
}

export default function ThreadTooltipContent({
  activityAt,
  agentName,
  claimCount,
  claimsTarget,
  extraDetails,
  Icon,
  projectId,
  snoozed,
  status,
  statusClassName,
  stashed,
  subagentClaims = [],
  title,
  identity,
  ownName,
}: {
  activityAt: number;
  /** Shown before the title, e.g. a coloured subagent name. */
  agentName?: ReactNode;
  /** The thread's own agent name, when it has named itself. */
  ownName?: string;
  /** The row's live claim count; stashed-only arcs show none. */
  claimCount: number;
  /** The thread whose observation lists the claimed paths; absent shows no paths. */
  claimsTarget?: WorkbenchThreadRouteTarget | null;
  /** Caller sections between the status line and claims, as a questionnaire card and `ThreadTooltipSection`s. */
  extraDetails?: ReactNode;
  Icon: ComponentType<IconProps>;
  projectId: ProjectId;
  snoozed: boolean;
  status: string;
  statusClassName: string;
  stashed: boolean;
  /** Direct children's active claims, listed per subagent below the thread's own. */
  subagentClaims?: readonly WorkbenchSubagentClaims[];
  title: string;
  identity?: { threadId: WorkbenchThreadId };
}) {
  const withOwn = !stashed && claimCount > 0;
  return (
    <div data-thread-project-file-link-boundary="true" className="flex max-h-full min-w-0 max-w-[min(28rem,calc(100vw-2rem))] flex-col gap-2">
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="m-0 truncate text-[0.9rem] font-medium leading-[1.45] text-text">
          {agentName ? <>{agentName}{" "}</> : null}
          {!agentName && ownName ? <ThreadAgentNamedTitle name={ownName} title={title} /> : title}
        </p>
        {identity ? <WorkbenchThreadTitleHistory key={`${projectId}:${identity.threadId}`} projectId={projectId} threadId={identity.threadId} /> : null}
      </div>
      <div className="flex min-w-0 items-center gap-1.5 text-[0.76rem] text-fg/muted">
        <Icon className={`shrink-0 ${statusClassName}`} size={14} />
        <span className={`min-w-0 truncate ${statusClassName}`}>{status}</span>
        <span className="ml-auto" />
        {snoozed ? <span className="inline-flex size-4 shrink-0 items-center justify-center" aria-label="Snoozed"><SnoozedThreadIcon size={16} /></span> : null}
        <WorkbenchRelativeTime className="shrink-0" timestampMs={activityAt} />
      </div>
      {extraDetails}
      {claimsTarget && (withOwn || subagentClaims.length) ? (
        <ClaimedFiles ownName={ownName} projectId={projectId} subagentClaims={subagentClaims} target={claimsTarget} withOwn={withOwn} />
      ) : null}
    </div>
  );
}
