/*
 * Exports:
 * - default useThreadSubagentTabs: a thread's subagent tab strip: stable tab order, settled tabs revealed tier by tier (and
 *   listed by the family observation only that far back), labels (placing children
 *   in other folders by folder address, with their host only off this thread's daemon), forward/settle/link actions (a
 *   forwarded child's tab links to its own view), and, in a forwarded child's own view, a leading tab back to its parent.
 */
"use client";

import { useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

import type { WorkbenchHarness, WorkbenchSubagentSummary } from "workbench-shared/types";
import { ThreadReferenceSchema } from "workbench-shared/workbench/identity";
import { createLogicalExistingThreadRoute, createThreadRoute } from "workbench-shared/workbench/navigation/workbench-route";
import type { WorkbenchThreadRouteTarget, WorkbenchThreadStateRequest } from "workbench-shared/workbench/thread/thread-state";
import { useWorkbenchProjectNavigation } from "../../../workbench/navigation/use-workbench-project-navigation";
import type { RelatedThread } from "../../../workbench/thread/ThreadStore";
import {
  getSubagentSummary,
  getSubagentTabLayout,
  getSubagentThreadIds,
  getThreadAgentTabLabel,
  reconcileSubagentTabOrder,
} from "../../../workbench/thread/thread-subagents";
import ThreadSubagentTabMemory, { ThreadSubagentTabMemoryContext } from "../../../workbench/thread/ThreadSubagentTabMemory";
import {
  groupSettledSubagentTiers, nextSettledSubagentTier, settledSubagentsSince,
} from "../../../workbench/thread/thread-subagent-settled-tiers";
import { useThread } from "../use-thread";
import { ProjectFolderAddress } from "workbench-shared/workbench/project/project-folder-address";
import { useProjects } from "../use-projects";
import { useWorkbenchClientController } from "../workbench-client-context";
import ThreadAgentTabs, { type SubagentTabPlacement } from "./ThreadAgentTabs";

/**
 * Order and reveal persist in the shell's memory: the whole thread surface remounts on every tab switch. Tabs keep their
 * slot across activity; only new or unsettled children move to the front.
 */
export default function useThreadSubagentTabs ({
  activeThreadId,
  getThreadHref,
  isMessageBoardOpen,
  onOpenMessageBoard,
  onSelectThread,
  projectId,
  relatedThreadsById,
  subagents,
  thread,
  updateThreadState,
}: {
  activeThreadId: string;
  getThreadHref?: (target: WorkbenchThreadRouteTarget) => string | undefined;
  isMessageBoardOpen: boolean;
  onOpenMessageBoard: () => void;
  onSelectThread: (threadId: string) => void;
  projectId: string;
  relatedThreadsById: Readonly<Record<string, RelatedThread | undefined>>;
  /** The root thread's direct subagents, sorted. */
  subagents: readonly WorkbenchSubagentSummary[];
  thread: { harness: WorkbenchHarness; id: string };
  updateThreadState: (request: WorkbenchThreadStateRequest) => Promise<unknown>;
}): ReactNode {
  const projectHref = useWorkbenchProjectNavigation();
  const shellMemory = useContext(ThreadSubagentTabMemoryContext);
  const [localMemory] = useState(() => new ThreadSubagentTabMemory());
  const memory = shellMemory ?? localMemory;
  const [settledState, setSettledState] = useState(() => ({
    threadId: thread.id, reveal: memory.read(thread.id).settledReveal,
  }));
  const settledReveal = settledState.threadId === thread.id ? settledState.reveal : memory.read(thread.id).settledReveal;
  // The family observation lists settled subagents only as far back as the strip reveals them.
  const rootTarget = useMemo<WorkbenchThreadRouteTarget>(() => ({
    kind: "provider", threadId: ThreadReferenceSchema.parse(thread.id),
  }), [thread.id]);
  const root = useThread(projectId, rootTarget);
  const showSettledSince = root.actions.showSettledSubagentsSince;
  useEffect(() => {
    if (settledReveal) showSettledSince(settledSubagentsSince(settledReveal));
  }, [settledReveal, showSettledSince]);
  const settledSubagents = useMemo(() => subagents.filter((subagent) => subagent.lifecycle?.settled), [subagents]);
  const settledSections = useMemo(
    () => groupSettledSubagentTiers(settledSubagents, settledReveal ?? { tier: 0, revealedAt: 0 }),
    [settledReveal, settledSubagents],
  );
  const revealedCount = settledSections.reduce((total, section) => total + section.subagents.length, 0);
  const nextSettledTier = nextSettledSubagentTier(settledReveal?.tier ?? 0, root.olderSettledSubagents, settledSubagents.length - revealedCount);
  const hasSettledSubagents = settledSections.length > 0 || nextSettledTier !== null;
  const order = useMemo(
    () => reconcileSubagentTabOrder(memory.read(thread.id).order, subagents),
    [memory, subagents, thread.id],
  );
  useEffect(() => {
    memory.write(thread.id, { order });
  }, [memory, order, thread.id]);
  const visibleThreadIds = useMemo(() => {
    const revealedThreadIds = new Set<string>(settledSections.flatMap(section => section.subagents.map(subagent => subagent.threadId)));
    if (activeThreadId !== thread.id) revealedThreadIds.add(activeThreadId);
    return getSubagentThreadIds(getSubagentTabLayout(subagents, { order: order.order, revealedThreadIds }).visible);
  }, [activeThreadId, order, settledSections, subagents, thread.id]);

  const client = useWorkbenchClientController();
  const projects = useProjects();
  const tabs = useMemo(() => {
    const mounted = client.mounted;
    const parentDaemonId = mounted?.threadOwnerFor(thread.id)?.daemonId ?? null;
    const placementFor = (subagent: WorkbenchSubagentSummary | null): SubagentTabPlacement | null => {
      const location = subagent?.location;
      if (!location || !mounted) return null;
      const owner = mounted.locationOwnerFor(location);
      const project = projects.flatMap(item => item.locations)
        .find(item => item.target.daemonId === location.daemonId && item.target.projectId === location.projectId)?.project ?? null;
      return {
        owner: { ...owner, displayPath: ProjectFolderAddress.displayPath(owner.displayPath, owner.hostname, location.daemonId !== parentDaemonId) },
        project,
      };
    };
    const labelFor = (threadId: string) => getThreadAgentTabLabel(relatedThreadsById[threadId], getSubagentSummary(subagents, threadId));
    const labelCounts = new Map<string, number>();
    for (const threadId of visibleThreadIds) {
      const label = labelFor(threadId);
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
    const usedLabels = new Map<string, number>();
    return visibleThreadIds.map((threadId) => {
      const label = labelFor(threadId);
      const nextCount = (usedLabels.get(label) ?? 0) + 1;
      usedLabels.set(label, nextCount);
      const subagent = getSubagentSummary(subagents, threadId);
      return {
        id: threadId,
        isLoading: !relatedThreadsById[threadId],
        isForwarded: Boolean(subagent?.forwarded),
        placement: placementFor(subagent),
        subagent,
        suffix: (labelCounts.get(label) ?? 0) > 1 ? ` ${nextCount}` : "",
        thread: relatedThreadsById[threadId] ?? null,
      };
    });
  }, [client, projects, relatedThreadsById, subagents, thread.id, visibleThreadIds]);

  /** Shows tiers up to `tier`, measured from now; 0 hides every settled tab again. */
  const revealSettledTier = useCallback((tier: number) => {
    const reveal = { tier, revealedAt: Date.now() };
    memory.write(thread.id, { settledReveal: reveal });
    setSettledState({ threadId: thread.id, reveal });
  }, [memory, thread.id]);
  const settledTabSections = useMemo(() => settledSections.map(section => ({
    label: section.label, tier: section.tier,
    tabIds: new Set(section.subagents.map(subagent => subagent.threadId)),
  })), [settledSections]);

  const getTabHref = useCallback((threadId: string) => {
    // A forwarded child opens as its own view, wherever it runs, so its tab is a plain link there.
    if (getSubagentSummary(subagents, threadId)?.forwarded) {
      return projectHref(createLogicalExistingThreadRoute(null, { kind: "provider", threadId: ThreadReferenceSchema.parse(threadId) }));
    }
    const target: WorkbenchThreadRouteTarget = threadId === thread.id
      ? { kind: "provider", threadId: ThreadReferenceSchema.parse(thread.id) }
      : {
        kind: "subagent",
        parentThreadId: ThreadReferenceSchema.parse(thread.id),
        threadId: ThreadReferenceSchema.parse(threadId),
      };
    return getThreadHref?.(target) ?? projectHref(createThreadRoute(projectId, target));
  }, [getThreadHref, projectHref, projectId, subagents, thread.id]);
  // A forwarded child's own view leads with a tab back to the parent it works for.
  const parentThreadId = root.entry?.entryKind === "subagent" && root.entry.forwarded ? root.entry.parentThreadId : null;

  const toggleForward = useCallback((threadId: string) => {
    const subagent = getSubagentSummary(subagents, threadId);
    if (!subagent) return;
    void updateThreadState({
      threadId: subagent.threadId,
      method: "workbench/thread-state/forward/set",
      forwarded: !subagent.forwarded,
      projectId: subagent.projectId,
    });
  }, [subagents, updateThreadState]);

  const toggleSettlement = useCallback((threadId: string, settled: boolean) => {
    const subagent = getSubagentSummary(subagents, threadId);
    if (!subagent) return;
    void updateThreadState({
      threadId: subagent.threadId,
      method: settled ? "workbench/thread-state/settle" : "workbench/thread-state/restore",
      projectId: subagent.projectId,
    });
  }, [subagents, updateThreadState]);

  if (!tabs.length && !hasSettledSubagents && !parentThreadId) return null;
  return (
    <ThreadAgentTabs
      activeThreadId={activeThreadId}
      getThreadHref={getTabHref}
      hasSettledSubagents={hasSettledSubagents}
      isMessageBoardOpen={isMessageBoardOpen}
      mainThreadHarness={thread.harness}
      mainThreadId={thread.id}
      nextSettledTier={nextSettledTier}
      onOpenMessageBoard={onOpenMessageBoard}
      onRevealSettledTier={revealSettledTier}
      forwardedFromThreadId={parentThreadId}
      settledSections={settledTabSections}
      onSelectThread={onSelectThread}
      onToggleForward={toggleForward}
      onToggleSettlement={toggleSettlement}
      projectId={projectId}
      tabs={tabs}
    />
  );
}
