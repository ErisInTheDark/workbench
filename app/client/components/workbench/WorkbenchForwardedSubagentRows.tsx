/*
 * Exports:
 * - default WorkbenchForwardedSubagentRows: a top-level row grouped with every forwarded descendant it holds, at any depth, in
 *   any folder or on any daemon, flat under it (walked through their summaries), their details read from the subagent tab
 *   details setting; those not needing attention can tuck behind a centred toggle that opens upward and remembers being
 *   opened. The holder, each row and the parent's styling ease in and out as subagents come, go or change place. Each row
 *   opens the subagent's own view and carries the shared subagent menu (status, unforward, promote, settle); a task slice's
 *   run wears its pennant instead and only copies its id.
 */
"use client";

import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { createLogicalExistingThreadRoute, isWorkbenchThreadTargetSelected } from "workbench-shared/workbench/navigation/workbench-route";
import {
  getThreadEntryRouteTarget, getWorkbenchThreadSettlementHold, gitArcPreventsThreadSettlement, type WorkbenchThreadRouteTarget,
} from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchThreadSidebarThreadRow } from "workbench-shared/workbench/thread/thread-sidebar-row";
import { useWorkbenchProjectNavigation } from "../../workbench/navigation/use-workbench-project-navigation";
import { forwardedSubagentTree } from "../../workbench/thread/forwarded-subagent-tree";
import { useControlState } from "../ui/control-state";
import { fittingCount } from "../ui/fitting-count";
import { subagentMenuItems, TaskSliceRunMark } from "./subagent-menu-items";
import { threadStatusControlGroup } from "./thread-lifecycle-controls";
import { getThreadStopIntent } from "./thread-row-actions";
import { useThread } from "./use-thread";
import { useWorkbenchClientController } from "./workbench-client-context";
import WorkbenchThreadListItem from "./WorkbenchThreadListItem";
import WorkbenchThreadSidebarActionsProvider from "./WorkbenchThreadSidebarActions";
import { describeThreadEntry } from "./thread-entry-presentation";

const NONE: readonly string[] = [];

type SubagentRow = Extract<WorkbenchThreadSidebarThreadRow, { entryKind: "subagent" }>;
type Located = NonNullable<ReturnType<typeof useThread.summary>>;
type Forwarded = Located & { summary: Located["summary"] & { row: SubagentRow } };

/**
 * Items as shown: the current ones, plus ones just removed, kept at their old place while they ease out. `done` drops a
 * leaving item once its exit transition ends.
 */
function usePresence<Item>(items: readonly Item[], keyOf: (item: Item) => string) {
  const [leaving, setLeaving] = useState<ReadonlyMap<string, { item: Item; after: string | null }>>(new Map());
  const previous = useRef<readonly Item[]>(items);
  const keys = new Set(items.map(keyOf));
  if (previous.current !== items) {
    const removed = previous.current.flatMap((item, index) => keys.has(keyOf(item)) ? [] : [{
      item, after: index ? keyOf(previous.current[index - 1]!) : null,
    }]);
    const kept = [...leaving].filter(([key]) => !keys.has(key));
    previous.current = items;
    if (removed.length || kept.length !== leaving.size) {
      setLeaving(new Map([...kept, ...removed.map(entry => [keyOf(entry.item), entry] as const)]));
    }
  }
  const shown: Array<{ item: Item; key: string; leaving: boolean }> = items.map(item => ({ item, key: keyOf(item), leaving: false }));
  for (const [key, { item, after }] of leaving) {
    if (keys.has(key)) continue;
    const at = after === null ? 0 : shown.findIndex(entry => entry.key === after) + 1;
    shown.splice(at > 0 || after === null ? at : shown.length, 0, { item, key, leaving: true });
  }
  const done = (key: string) => setLeaving(current => {
    if (!current.has(key)) return current;
    const next = new Map(current);
    next.delete(key);
    return next;
  });
  return { shown, done };
}

/**
 * Eases an element's height and opacity in when it mounts and out while it leaves, on the surface rhythm; clips only
 * while moving, so fades and tails reaching outside it show once it rests.
 */
const PRESENCE_CLASS_NAME = `
  grid [transition:grid-template-rows_var(--transition-duration-surface)_var(--ease-surface),opacity_var(--transition-duration-surface)_var(--ease-surface)]
  motion-reduce:[transition:none]
`;
const PRESENT_CLASS_NAME = "grid-rows-[1fr] opacity-100 starting:(grid-rows-[0fr] opacity-0)";
const LEAVING_CLASS_NAME = "pointer-events-none grid-rows-[0fr] opacity-0";
const PRESENCE_BODY_CLASS_NAME = `
  min-h-0 overflow-visible [transition:overflow_0s_linear_var(--transition-duration-surface)] [transition-behavior:allow-discrete]
  starting:overflow-clip
`;

function Presence({ children, className = "", leaving, onLeft }: {
  children: ReactNode;
  className?: string;
  leaving: boolean;
  onLeft: () => void;
}) {
  return (
    <li
      className={`m-0 list-none ${PRESENCE_CLASS_NAME} ${leaving ? LEAVING_CLASS_NAME : PRESENT_CLASS_NAME} ${className}`}
      onTransitionEnd={event => { if (leaving && event.target === event.currentTarget) onLeft(); }}
    >
      <div className={`${PRESENCE_BODY_CLASS_NAME} ${leaving ? "overflow-clip" : ""}`}>{children}</div>
    </li>
  );
}

/** The agent's name, in the row's text colour. */
function AgentLabel({ row }: { row: SubagentRow }) {
  return <span className="font-medium">{row.name}</span>;
}

function ForwardedSubagentRow({ currentTarget, forwarded }: {
  currentTarget: WorkbenchThreadRouteTarget | null;
  forwarded: Forwarded;
}) {
  const projectHref = useWorkbenchProjectNavigation();
  const controls = useWorkbenchClientController().controls;
  const actions = WorkbenchThreadSidebarActionsProvider.useActions();
  const { row, facts } = forwarded.summary;
  const projectId = forwarded.location.projectId;
  const target = getThreadEntryRouteTarget(row);
  const settleable = (row.lifecycle.kind === "completed" || row.lifecycle.kind === "stopped")
    && !gitArcPreventsThreadSettlement(row.gitArc) && !getWorkbenchThreadSettlementHold(facts);
  const runsTaskSlice = Boolean(facts.runsTaskSlice);
  const act = (intent: Parameters<NonNullable<typeof controls>["threadAction"]>[1], failure: string) => {
    if (!controls) return;
    void controls.threadAction(row.threadId, intent).catch((error: unknown) => {
      actions.reportError(error instanceof Error ? error.message.slice(0, 500) : failure);
    });
  };
  const update = (method: "workbench/thread-state/forward/set" | "workbench/thread-state/settle" | "workbench/thread-state/restore", forwarded?: boolean) => {
    if (!controls) return;
    const request = method === "workbench/thread-state/forward/set"
      ? { method, forwarded: Boolean(forwarded), projectId, threadId: row.threadId }
      : { method, projectId, threadId: row.threadId };
    void controls.updateThreadState(request).catch((error: unknown) => {
      actions.reportError(error instanceof Error ? error.message.slice(0, 500) : "The subagent could not be changed.");
    });
  };
  return (
    <ul className="m-0 p-0">
      <WorkbenchThreadListItem
        compact
        contextMenu={{
          id: `forwarded-subagent:${row.threadId}`,
          label: `Subagent actions for ${row.title}`,
          placementScope: "thread-list",
          items: subagentMenuItems({
            forwarded: true, runsTaskSlice, settleable, settled: false, threadId: row.threadId,
            onForward: next => update("workbench/thread-state/forward/set", next),
            onPromote: () => act({ kind: "promote" }, "The subagent could not be promoted."),
            onSettlement: settled => update(settled ? "workbench/thread-state/settle" : "workbench/thread-state/restore"),
            status: threadStatusControlGroup({
              entry: row,
              onStatus: status => act({ kind: "status", status }, "The subagent's status could not be saved."),
              onStop: () => act(getThreadStopIntent(row), "The subagent could not be stopped."),
            }),
          }),
        }}
        detailsSurface="subagentTabs"
        entry={row}
        href={projectHref(createLogicalExistingThreadRoute(null, target))}
        projectId={projectId}
        selected={isWorkbenchThreadTargetSelected(target, currentTarget)}
        statusLeading={runsTaskSlice ? <span className="inline-flex items-center gap-1"><AgentLabel row={row} /><TaskSliceRunMark size={12} /></span>
          : <AgentLabel row={row} />}
      />
    </ul>
  );
}

/** Space between tucked names, in px; matches `gap-x-2`. */
const NAME_GAP = 8;

/** One tucked subagent's status icon and name, like its tab. */
function TuckedChip({ summary }: { summary: Forwarded["summary"] }) {
  const { Icon, statusClassName } = describeThreadEntry(summary.row, { facts: summary.facts });
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <Icon className={statusClassName} size={12} />
      <AgentLabel row={summary.row} />
    </span>
  );
}

/**
 * The tucked rows' toggle label: as many names as fit one line, then "+N" for the rest. An invisible copy of every name
 * measures them, so the line recounts whenever the toggle's width or the names change.
 */
function TuckedSummary({ tucked }: { tucked: readonly Forwarded[] }) {
  const lineRef = useRef<HTMLSpanElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const moreRef = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState(tucked.length);
  // The names' text, so a rename or a status change recounts while an unchanged rerender does not.
  const names = tucked.map(({ summary }) => `${summary.row.threadId}:${summary.row.name}:${summary.row.title}`).join("\n");
  useLayoutEffect(() => {
    const line = lineRef.current, measure = measureRef.current, moreLabel = moreRef.current;
    if (!line || !measure || !moreLabel) return;
    const count = () => {
      const widths = [...measure.children].map(child => child.getBoundingClientRect().width);
      // "+N" widens by a digit at most, so measuring the widest label it can show keeps every count in room.
      const more = moreLabel.getBoundingClientRect().width;
      setShown(fittingCount(widths, NAME_GAP, line.getBoundingClientRect().width, () => more));
    };
    count();
    const observer = new ResizeObserver(count);
    observer.observe(line);
    observer.observe(measure);
    return () => observer.disconnect();
  }, [names]);
  const rest = tucked.length - shown;
  return (
    <span className="relative flex min-w-0 items-center justify-center overflow-hidden whitespace-nowrap" ref={lineRef}>
      <span aria-hidden className="invisible absolute flex gap-x-2" ref={measureRef}>
        {tucked.map(({ summary }) => <TuckedChip key={summary.row.threadId} summary={summary} />)}
      </span>
      <span aria-hidden className="invisible absolute" ref={moreRef}>+{tucked.length}</span>
      <span className="flex items-center gap-x-2">
        {tucked.slice(0, shown).map(({ summary }) => <TuckedChip key={summary.row.threadId} summary={summary} />)}
        {rest > 0 ? <span className="shrink-0">{shown ? `+${rest}` : `${rest} more`}</span> : null}
      </span>
    </span>
  );
}

/**
 * The holder: a faint fill under the parent, inset from its sides and rounded at the bottom, with a soft inset shadow
 * falling from the parent. Shadows darken in both themes; the text colour turns light in dark mode and would glow.
 */
const HOLDER_CLASS_NAME = `
  relative mx-4 rounded-b-[0.9rem] bg-fg/4 px-2 pt-0 pb-1
  shadow-[inset_0_6px_6px_-6px_rgb(0_0_0/0.18)] dark:shadow-[inset_0_6px_6px_-6px_rgb(0_0_0/0.6)]
`;
/** A holding parent's border, drawn as an inset shadow so it never shifts the row. */
const PARENT_BORDER_SHADOW = "inset 0 0 0 1px color-mix(in srgb, var(--text) 10%, transparent)";
/** Parent styling eases on and off with its first and last forwarded subagent. */
const PARENT_MOTION_CLASS_NAME = `
  [transition:background-color_var(--transition-duration-surface)_var(--ease-surface),box-shadow_var(--transition-duration-surface)_var(--ease-surface),border-radius_var(--transition-duration-surface)_var(--ease-surface)]
  motion-reduce:[transition:none]
`;

/**
 * Every forwarded descendant this top-level thread holds, at any depth, in tree order. Each round leases the summaries the
 * walk visited and walks again once they arrive, until no new thread appears.
 */
function useForwardedDescendants(parentThreadId: string | null) {
  const [needed, setNeeded] = useState<readonly string[]>(parentThreadId ? [parentThreadId] : NONE);
  const located = useThread.summaries(needed);
  const byId = new Map(located.flatMap((entry, index) => entry ? [[needed[index]!, entry] as const] : []));
  const tree = parentThreadId ? forwardedSubagentTree(parentThreadId, threadId => byId.get(threadId)?.summary ?? null) : null;
  const nextNeeded = tree?.needed ?? NONE;
  if (nextNeeded.join("\n") !== needed.join("\n")) setNeeded(nextNeeded);
  return (tree?.forwarded ?? NONE).flatMap(threadId => byId.get(threadId) ?? []);
}

export default function WorkbenchForwardedSubagentRows({ currentTarget, parentThreadId, renderParent }: {
  currentTarget: WorkbenchThreadRouteTarget | null;
  parentThreadId: string | null;
  /** The parent's own row, given the classes and style its row container takes while it holds subagents. */
  renderParent: (container: { className: string; style?: CSSProperties }) => ReactNode;
}) {
  const located = useForwardedDescendants(parentThreadId);
  const [tuckOpen, setTuckOpen] = useControlState(`forwarded-tucked:${parentThreadId}`, false);
  const forwarded = located.filter((entry): entry is Forwarded => entry?.summary.row.entryKind === "subagent"
    && entry.summary.row.forwarded && !entry.summary.row.lifecycle.settled);
  const needsYou = ({ summary }: Forwarded) => summary.row.lifecycle.kind === "needsAttention";
  // A lone quiet subagent shows directly: a toggle hiding one row saves nothing.
  const quiet = forwarded.filter(entry => !needsYou(entry));
  const tucks = quiet.length > 1;
  const shownRows = tucks ? forwarded.filter(needsYou) : forwarded;
  const tucked = tucks ? quiet : [];
  const keyOf = (entry: Forwarded) => entry.summary.row.threadId;
  const holding = forwarded.length > 0;
  // Only the latest holder content eases out with it, so the last subagent leaving still shows while the holder closes.
  const lastHeld = useRef({ shownRows, tucked });
  if (holding) lastHeld.current = { shownRows, tucked };
  const held = lastHeld.current;
  const shownPresence = usePresence(holding ? shownRows : held.shownRows, keyOf);
  const tuckedPresence = usePresence(tuckOpen ? holding ? tucked : held.tucked : [], keyOf);
  const holderPresence = usePresence(holding ? ["holder"] : [], key => key);

  const parent = renderParent({
    className: `${PARENT_MOTION_CLASS_NAME} rounded-[0.8rem]`,
    style: { boxShadow: holding ? PARENT_BORDER_SHADOW : "none" },
  });

  const rows = (presence: ReturnType<typeof usePresence<Forwarded>>) => presence.shown.map(({ item, key, leaving }) => (
    <Presence key={key} leaving={leaving} onLeft={() => presence.done(key)}>
      <ForwardedSubagentRow currentTarget={currentTarget} forwarded={item} />
    </Presence>
  ));
  const holderContent = (
    <ul aria-label="Forwarded subagents" className="m-0 flex flex-col p-0">
      {rows(shownPresence)}
      {(holding ? tucked : held.tucked).length ? (
        <li className="m-0 list-none">
          {/* Opens upward: the tucked rows ease in above their toggle. */}
          <ul className="m-0 flex flex-col p-0">{rows(tuckedPresence)}</ul>
          <button
            aria-expanded={tuckOpen}
            className="w-full cursor-pointer rounded-md px-2 py-0.5 text-center text-[0.72rem] text-fg/muted hover:(bg-fg/5 text-text)"
            onClick={() => setTuckOpen(!tuckOpen)}
            type="button"
          >
            {tuckOpen ? "Show less" : <TuckedSummary tucked={holding ? tucked : held.tucked} />}
          </button>
        </li>
      ) : null}
    </ul>
  );
  const holder = holderPresence.shown.map(({ key, leaving }) => (
    <Presence key={key} leaving={leaving} onLeft={() => holderPresence.done(key)}>
      <div className={HOLDER_CLASS_NAME}>{holderContent}</div>
    </Presence>
  ));
  return (
    <li className="m-0 list-none">
      <ul className="relative m-0 flex flex-col p-0">
        {parent}
        {holder}
      </ul>
    </li>
  );
}
