/*
 * Exports:
 * - SubagentTabPlacement: the folder owner label a tab shows for a child running in another folder.
 * - SubagentTab/SubagentTabLink: one subagent tab and its link: status icon, lock, coloured name, claim badge (minus details its
 *   status hides per the thread details setting), hover tooltip and
 *   copy id/lock/settle menu, dragging its id into the composer; also shown wherever else a single subagent stands for its thread.
 * - default ThreadAgentTabs: render stably ordered agent tabs with a message board tab, Lock controls, status icons, folder labels, thread tooltips, claim badges,
 *   settled-history disclosure, and file drops landing in each unsettled tab's thread draft.
 */
import { Fragment, type MouseEvent, type ReactNode } from "react";

import type { ThreadPayload, WorkbenchHarness, WorkbenchSubagentSummary } from "workbench-shared/types";
import type { RelatedThread } from "../../../workbench/thread/ThreadStore";
import { ProjectIdSchema, ThreadReferenceSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import { ThreadDetails } from "workbench-shared/workbench/settings/thread-details";
import { getWorkbenchGitArcClaimCounts } from "workbench-shared/workbench/thread/thread-git-arc-counts";
import {
  getWorkbenchThreadSettlementHold, gitArcPreventsThreadSettlement, type WorkbenchThreadLifecycle,
} from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchLocationOwner } from "../../../WorkbenchClient";
import type { WorkbenchThreadProject } from "../../../workbench/WorkbenchThreadClient";
import { WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID } from "../../../workbench/layout/workbench-drag";
import ContextMenuCapability from "../ContextMenuCapability";
import { copyIdMenuItem } from "../copy-id-menu-item";
import Draggable, { type DraggableSourceProps } from "../drag/Draggable";
import WorkbenchThreadOwnerLabel from "../WorkbenchThreadOwnerLabel";
import { useWorkbenchComposerDraftPresence } from "../WorkbenchComposerDraftPresenceProvider";
import WorkbenchThreadEntryBadge from "../WorkbenchThreadEntryBadge";
import { threadHoverTooltip } from "../thread-hover-tooltip";
import { CompletedThreadIcon, LockIcon, MessagesCircleIcon, NeedsAttentionThreadIcon, RestoreThreadIcon, SettleThreadIcon, StoppedThreadIcon, UnlockIcon, WorkingThreadIcon } from "../workbench-icons";
import { getThreadAgentAccentHue } from "../../../workbench/thread/thread-subagents";
import type { IdentityAccentStyle } from "../../../workbench/identity-accent-color";
import { useSettings } from "../use-settings";
import { useThread } from "../use-thread";
import useReferenceLanding from "../use-reference-landing";
import { useWorkbenchShellError } from "../workbench-shell-error-context";
import ThreadFileDropTarget from "../ThreadFileDropTarget";
import Tabs, { Tab, type TabUnderline } from "../../ui/Tabs";
import ThreadAgentName from "./ThreadAgentName";
import { tooltip } from "../../ui/tooltip-attributes";

export interface SubagentTabPlacement {
  owner: WorkbenchLocationOwner;
  project: WorkbenchThreadProject | null;
}

export interface SubagentTab {
  id: string;
  isPinned: boolean;
  isLoading: boolean;
  /** Where a child in another folder runs; null in the parent's own folder. */
  placement: SubagentTabPlacement | null;
  subagent: WorkbenchSubagentSummary | null;
  suffix: string;
  thread: RelatedThread | null;
}

function joinClasses (...values: Array<string | false | null | undefined>) {
  return values.filter(Boolean).join(" ");
}

function handleThreadLinkClick(event: MouseEvent<HTMLAnchorElement>, onSelect: () => void) {
  if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  onSelect();
}

const MAIN_UNDERLINE: TabUnderline = { className: "border-[color-mix(in_srgb,var(--text)_35%,transparent)]" };

/** An agent tab drags its thread's id into the composer. */
function ThreadIdDraggable({ children, label, threadId }: {
  children: (props: DraggableSourceProps) => ReactNode;
  label: string;
  threadId: string;
}) {
  return (
    <Draggable dropTargetIds={[WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID]} label={label} payload={{ threadId, type: "thread" }}>
      {children}
    </Draggable>
  );
}

function ThreadLifecycleStatusIcon({ accentChromaPercent, lifecycle, subagent }: { accentChromaPercent?: number; lifecycle: WorkbenchThreadLifecycle | null; subagent?: WorkbenchSubagentSummary | null }) {
  const Icon = lifecycle?.kind === "needsAttention" ? NeedsAttentionThreadIcon : lifecycle?.kind === "stopped" ? StoppedThreadIcon : lifecycle?.kind === "working" ? WorkingThreadIcon : CompletedThreadIcon;
  const accentStyle: IdentityAccentStyle | undefined = subagent && lifecycle?.kind !== "stopped" ? {
    "--identity-hue": getThreadAgentAccentHue(subagent),
    "--hue-chroma": `${accentChromaPercent ?? 90}%`,
  } : undefined;
  return (
    <span
      className={joinClasses(
        "inline-flex shrink-0",
        lifecycle?.kind === "stopped" ? "text-red-600 dark:text-red-300" : subagent && "text-hue-(--identity-hue)",
      )}
      style={accentStyle}
    >
      <Icon size={16} />
    </span>
  );
}

/** One subagent tab with its sidebar-equivalent claim badge and hover tooltip. */
export function SubagentTabLink({
  fallbackHarness,
  href,
  onFiles,
  onSelect,
  onTogglePin,
  onToggleSettlement,
  projectId,
  selected,
  tab,
}: {
  /** The parent's provider, shown until the child's summary names its own. */
  fallbackHarness: WorkbenchHarness;
  href: string | undefined;
  /** Lands files dropped on the tab in its thread's draft; absent where tabs take no drops. */
  onFiles?: (files: readonly File[]) => void;
  onSelect: () => void;
  onTogglePin: () => void;
  onToggleSettlement: (settled: boolean) => void;
  projectId: string;
  selected: boolean;
  tab: SubagentTab;
}) {
  const settled = Boolean(tab.subagent?.lifecycle?.settled);
  const parsedProjectId = ProjectIdSchema.safeParse(projectId).data ?? null;
  const threadId = WorkbenchThreadIdSchema.parse(tab.id);
  const summary = useThread.summary(threadId)?.summary ?? null;
  const harness = summary?.row.provider ?? fallbackHarness;
  // Live claims and thread-owned holds keep a child from settling, so the option is absent, matching thread rows.
  const settleable = (tab.subagent?.lifecycle?.kind === "completed" || tab.subagent?.lifecycle?.kind === "stopped")
    && !gitArcPreventsThreadSettlement(summary?.row.gitArc) && !getWorkbenchThreadSettlementHold(summary?.facts);
  const composerDraft = useWorkbenchComposerDraftPresence(projectId, tab.id);
  const { claimed: claimedCount, stashed: stashedCount } = getWorkbenchGitArcClaimCounts(summary?.row.gitArc);
  const hiddenDetails = ThreadDetails.hiddenFor(useSettings().get("threadDetailsHidden"), "subagentTabs",
    ThreadDetails.statusOf(tab.subagent?.lifecycle?.kind ?? null));
  const accentChromaPercent = selected ? 90 : 55;
  return (
    <ContextMenuCapability
      menu={{
        id: `subagent-tab:${tab.id}`,
        label: "Subagent tab actions",
        items: [
          copyIdMenuItem(tab.id),
          ...(!settled ? [{
            icon: tab.isPinned ? <UnlockIcon size={16} /> : <LockIcon size={16} />,
            id: tab.isPinned ? "unlock" : "lock",
            label: tab.isPinned ? "Unlock subagent" : "Lock subagent",
            onSelect: onTogglePin,
          }] : []),
          ...(settled ? [{
            icon: <RestoreThreadIcon size={16} />,
            id: "restore",
            label: "Restore subagent",
            onSelect: () => onToggleSettlement(false),
          }] : settleable ? [{
            icon: <SettleThreadIcon size={16} />,
            id: "settle",
            label: "Settle subagent",
            onSelect: () => onToggleSettlement(true),
          }] : []),
        ],
      }}
    >
        <ThreadIdDraggable label={tab.subagent?.name ?? "Subagent"} threadId={tab.id}>
          {(drag) => (
            <Tab
              {...drag}
              {...threadHoverTooltip({
                agentName: tab.subagent ? <ThreadAgentName subagent={tab.subagent} thread={tab.thread} /> : undefined,
                placement: "top",
                thread: parsedProjectId ? { projectId: parsedProjectId, threadId } : null,
                title: tab.subagent?.title ?? tab.subagent?.name ?? "Subagent",
              })}
              aria-busy={tab.isLoading}
              aria-label={`${tab.subagent?.name ?? "Subagent"}, ${tab.subagent?.lifecycle?.kind ?? "unknown"}${settled ? ", settled" : ""}${tab.isPinned ? ", locked" : ""}`}
              as="a"
              href={href}
              onClick={(event) => handleThreadLinkClick(event, onSelect)}
              selected={selected}
              underline={tab.subagent ? {
                className: "border-hue-(--identity-hue)/35",
                style: { "--identity-hue": getThreadAgentAccentHue(tab.subagent) },
              } : undefined}
              variant="inline"
            >
              {onFiles && !settled ? <ThreadFileDropTarget onDrop={onFiles} selectionPriority={300} /> : null}
              <ThreadLifecycleStatusIcon accentChromaPercent={accentChromaPercent} lifecycle={tab.subagent?.lifecycle ?? null} subagent={tab.subagent} />
              {tab.isPinned ? <LockIcon className="shrink-0" size={16} /> : null}
              <ThreadAgentName accentChromaPercent={accentChromaPercent} subagent={tab.subagent} thread={tab.thread} />
              {tab.suffix ? <span className="text-fg/muted">{tab.suffix}</span> : null}
              {tab.placement ? <WorkbenchThreadOwnerLabel owner={tab.placement.owner} project={tab.placement.project} /> : null}
              <span className="text-[0.72rem] font-normal text-fg/muted empty:hidden">
                <WorkbenchThreadEntryBadge claimedCount={claimedCount} draftFileCount={composerDraft.fileCount}
                  hasComposerDraft={composerDraft.hasComposerDraft} hidden={hiddenDetails} stashedCount={stashedCount}
                  requiredTodoCount={summary?.facts.requiredTodoCount ?? 0} />
              </span>
            </Tab>
          )}
        </ThreadIdDraggable>
    </ContextMenuCapability>
  );
}

export default function ThreadAgentTabs ({
  activeThreadId,
  hasSettledSubagents,
  getThreadHref,
  isMessageBoardOpen,
  mainThreadHarness,
  mainThreadId,
  nextSettledTier,
  onOpenMessageBoard,
  onRevealSettledTier,
  onSelectThread,
  onTogglePin,
  onToggleSettlement,
  projectId,
  settledSections,
  tabs,
}: {
  activeThreadId: string;
  getThreadHref: (threadId: string) => string | undefined;
  hasSettledSubagents: boolean;
  isMessageBoardOpen: boolean;
  mainThreadHarness: ThreadPayload["harness"];
  mainThreadId: string;
  /** The tier the `…` reveals next; null once nothing older remains. */
  nextSettledTier: { label: string; tier: number } | null;
  onOpenMessageBoard: () => void;
  /** Shows settled tiers up to `tier`; a section's label hides it and every older one. */
  onRevealSettledTier: (tier: number) => void;
  /** Revealed settled tiers, newest first, with the tabs each holds. */
  settledSections: ReadonlyArray<{ label: string; tier: number; tabIds: ReadonlySet<string> }>;
  onSelectThread: (threadId: string) => void;
  onTogglePin: (threadId: string) => void;
  onToggleSettlement: (threadId: string, settled: boolean) => void;
  projectId: string;
  tabs: readonly SubagentTab[];
}) {
  const mainThread = useThread(projectId, { kind: "provider", threadId: ThreadReferenceSchema.parse(mainThreadId) });
  const mainThreadLifecycle = mainThread.entry?.lifecycle ?? null;
  const mainName = mainThread.entry?.entryKind === "thread" ? mainThread.entry.name ?? null : null;
  const landing = useReferenceLanding();
  const reportError = useWorkbenchShellError();
  if (!tabs.length && !hasSettledSubagents) return null;
  const parentThreadId = ThreadReferenceSchema.parse(mainThreadId);
  const landFiles = (target: Parameters<typeof landing.onFiles>[1]) => (files: readonly File[]) => {
    void landing.onFiles(projectId, target, files).catch((error: unknown) => {
      reportError?.(error instanceof Error ? error.message.slice(0, 500) : "Unable to attach those files.");
    });
  };
  const unsettledTabs = tabs.filter((tab) => !tab.subagent?.lifecycle?.settled);
  const settledTabs = tabs.filter((tab) => tab.subagent?.lifecycle?.settled);
  const renderTab = (tab: SubagentTab) => (
    <SubagentTabLink
      fallbackHarness={mainThreadHarness}
      href={getThreadHref(tab.id)}
      key={tab.id}
      onFiles={landFiles({ kind: "subagent", parentThreadId, threadId: ThreadReferenceSchema.parse(tab.id) })}
      onSelect={() => onSelectThread(tab.id)}
      onTogglePin={() => onTogglePin(tab.id)}
      onToggleSettlement={(settled) => onToggleSettlement(tab.id, settled)}
      projectId={projectId}
      selected={!isMessageBoardOpen && activeThreadId === tab.id}
      tab={tab}
    />
  );
  return (
    <Tabs className="flex flex-wrap items-center gap-0.5" label="Agents">
      <ThreadIdDraggable label={mainThread.entry?.title ?? "Main agent"} threadId={mainThreadId}>
        {(drag) => (
          <Tab
            {...drag}
            as="a"
            href={getThreadHref(mainThreadId)}
            onClick={(event) => handleThreadLinkClick(event, () => onSelectThread(mainThreadId))}
            selected={activeThreadId === mainThreadId && !isMessageBoardOpen}
            underline={MAIN_UNDERLINE}
            variant="inline"
          >
            {mainThreadLifecycle?.settled ? null : (
              <ThreadFileDropTarget onDrop={landFiles({ kind: "provider", threadId: parentThreadId })} selectionPriority={300} />
            )}
            <ThreadLifecycleStatusIcon lifecycle={mainThreadLifecycle} />
            {mainName ? <ThreadAgentName thread={{ agentNickname: mainName }} /> : <span>Main agent</span>}
          </Tab>
        )}
      </ThreadIdDraggable>
      <Tab
        aria-label="Subagent message board"
        as="button"
        onClick={onOpenMessageBoard}
        selected={isMessageBoardOpen}
        {...tooltip("Subagent message board")}
        underline={MAIN_UNDERLINE}
        variant="inline"
      >
        <MessagesCircleIcon size={16} />
      </Tab>
      {unsettledTabs.map(renderTab)}
      {settledSections.map(section => (
        <Fragment key={section.tier}>
          <Tab
            aria-expanded
            aria-label={`Hide settled subagents from ${section.label.toLowerCase()} and older`}
            as="button"
            className="text-[0.78em] text-fg/muted"
            onClick={() => onRevealSettledTier(section.tier - 1)}
            {...tooltip(`Hide settled subagents from ${section.label.toLowerCase()} and older`)}
            variant="inline"
          >
            {section.label}
          </Tab>
          {settledTabs.filter(tab => section.tabIds.has(tab.id)).map(renderTab)}
        </Fragment>
      ))}
      {/* An opened settled tab outside the revealed tiers stays reachable. */}
      {settledTabs.filter(tab => !settledSections.some(section => section.tabIds.has(tab.id))).map(renderTab)}
      {nextSettledTier ? (
        <Tab
          aria-expanded={false}
          aria-label={`Show settled subagents from ${nextSettledTier.label.toLowerCase()}`}
          as="button"
          onClick={() => onRevealSettledTier(nextSettledTier.tier)}
          {...tooltip(`Show settled subagents from ${nextSettledTier.label.toLowerCase()}`)}
          variant="inline"
        >
          <span aria-hidden="true" className="block relative -mt-2 py-1">&hellip;</span>
        </Tab>
      ) : null}
    </Tabs>
  );
}
