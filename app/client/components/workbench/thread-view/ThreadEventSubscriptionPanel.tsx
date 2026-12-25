/*
 * Exports:
 * - default ThreadEventSubscriptionPanel: the MCP event subscriptions a thread holds, listening and paused rows each under a divider
 *   heading carrying its own bulk buttons (pause all and hold-to-confirm remove all, resume all), saying why events wait while the
 *   thread holds them. Each row is its subscription card (heading and limits) that opens on its heading into a card showing what
 *   it wakes on, its filter and notes, with pause or resume and a hold-to-confirm remove. Rows keep their places against changes
 *   the user did not make while the pointer is in the panel and move under their heading once it leaves; the user's own pause
 *   and resume move rows at once. Without `onRemove` and `onPause` it is the read-only list the live
 *   status tooltip shows.
 */
"use client";

import { useState, type PointerEvent, type ReactNode } from "react";
import type { WorkbenchThreadEventSubscription } from "workbench-shared/workbench/thread/thread-event-subscription";
import { WorkbenchThreadEventHold } from "workbench-shared/workbench/thread/thread-event-hold";
import Disclosure from "../../ui/Disclosure";
import { HOLD_CONFIRM_MS } from "../../ui/hold-confirm-mode";
import DividerHeading from "../../ui/DividerHeading";
import IconButton from "../../ui/IconButton";
import PrimaryButton from "../../ui/PrimaryButton";
import useSidebarMotion from "../sidebar/use-sidebar-motion";
import { PauseIcon, PlayIcon, Trash2Icon } from "../workbench-icons";
import { EventSubscriptionPlacement, type EventSubscriptionPlaces } from "./event-subscription-placement";
import McpSubscriptionCard, { McpSubscription } from "./McpSubscriptionCard";


type Subscription = WorkbenchThreadEventSubscription;

/** A divider heading with the buttons acting on its rows. */
function SectionHeading({ label, children }: { label: string; children?: ReactNode }) {
  return <span className="flex min-w-0 items-center gap-2">
    <DividerHeading className="min-w-0 flex-1 py-1">{label}</DividerHeading>
    {children ? <span className="flex items-center gap-2">{children}</span> : null}
  </span>;
}

function RowList({ label, children }: { label: string; children: ReactNode }) {
  return <ul aria-label={label} className="m-0 flex list-none flex-col p-0">{children}</ul>;
}

export default function ThreadEventSubscriptionPanel({ hold = null, onRemove, onPause, subscriptions }: {
  /** Why the thread's events wait instead of starting its turns, if they do. */
  hold?: WorkbenchThreadEventHold | null;
  /** Absent where the list is only read, such as the live status tooltip. */
  onRemove?: (subscription: Subscription) => Promise<void>;
  /** Pauses or resumes one subscription; absent where the list is only read. */
  onPause?: (subscription: Subscription, paused: boolean) => Promise<void>;
  subscriptions: readonly Subscription[];
}) {
  const motion = useSidebarMotion();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  /** Where rows stood when the pointer came in: changes the user did not make wait for it to leave before moving rows. */
  const [held, setHeld] = useState<EventSubscriptionPlaces | null>(null);
  if (!subscriptions.length) return null;
  const placed = EventSubscriptionPlacement.place(subscriptions, held);
  const running = subscriptions.filter(subscription => !subscription.paused);
  const paused = subscriptions.filter(subscription => subscription.paused);
  const holdPlaces = (event: PointerEvent) => {
    if (event.pointerType !== "touch") setHeld(current => current ?? EventSubscriptionPlacement.hold(subscriptions));
  };
  /** `undo` gets the ids whose request failed or never ran, so rows already moved for them go back. */
  const run = async (
    selected: readonly Subscription[],
    act: (subscription: Subscription) => Promise<void>,
    failure: string,
    undo?: (ids: readonly string[]) => void,
  ) => {
    const ids = selected.map(subscription => subscription.id);
    const done = new Set<string>();
    setBusy(current => new Set([...current, ...ids]));
    setError("");
    try {
      for (const subscription of selected) {
        await act(subscription);
        done.add(subscription.id);
      }
    } catch (caught) {
      undo?.(ids.filter(id => !done.has(id)));
      setError(caught instanceof Error ? caught.message : failure);
    } finally {
      setBusy(current => {
        const next = new Set(current);
        for (const id of ids) next.delete(id);
        return next;
      });
    }
  };
  const remove = (selected: readonly Subscription[]) => onRemove
    ? void run(selected, onRemove, "The subscription could not be removed.") : undefined;
  const pause = (selected: readonly Subscription[], next: boolean) => {
    if (!onPause) return;
    const move = (ids: readonly string[], paused: boolean) =>
      setHeld(current => current && EventSubscriptionPlacement.adopt(current, ids, paused));
    move(selected.map(subscription => subscription.id), next);
    void run(
      selected,
      subscription => onPause(subscription, next),
      `The subscription could not be ${next ? "paused" : "resumed"}.`,
      undone => move(undone, !next),
    );
  };
  const pauseAll = onPause && running.length ? (
    <PrimaryButton disabled={busy.size > 0} onClick={() => pause(running, true)} shape="compact">
      <PauseIcon className="mr-1.5" size={14} />Pause all
    </PrimaryButton>
  ) : null;
  const resumeAll = onPause && paused.length ? (
    <PrimaryButton disabled={busy.size > 0} onClick={() => pause(paused, false)} shape="compact">
      <PlayIcon className="mr-1.5" size={14} />Resume all
    </PrimaryButton>
  ) : null;
  const removeAll = onRemove && subscriptions.length > 1 ? (
    <PrimaryButton disabled={busy.size > 0} holdToConfirmMs={HOLD_CONFIRM_MS.quick} onClick={() => remove(subscriptions)} shape="compact" tone="danger">
      <Trash2Icon className="mr-1.5" size={14} />Remove all
    </PrimaryButton>
  ) : null;
  const row = (subscription: Subscription) => {
    const pending = busy.has(subscription.id);
    const isPaused = subscription.paused === true;
    return <li
      {...motion.motionKey(subscription.id)}
      className={`
        relative isolate min-w-0 px-2
        ${open.has(subscription.id)
          // The card reaches past the row instead of the row widening, so its words stay put and list motion sees no move.
          ? "py-4 before:(absolute -inset-x-1.5 inset-y-1 -z-10 rounded-[0.9rem] bg-recess content-[''])"
          : "py-1.5"}
        ${pending ? "opacity-60" : ""}
      `}
      key={subscription.id}
    >
      <McpSubscriptionCard
        flush
        action={onPause || onRemove ? <span className="flex items-center gap-0.5">
          {onPause ? <IconButton
            disabled={pending}
            display="hover-border"
            label={isPaused ? "Resume subscription" : "Pause subscription"}
            onClick={() => pause([subscription], !isPaused)}
            pendingHalo={pending}
            size="small"
          >
            {isPaused ? <PlayIcon size={14} /> : <PauseIcon size={14} />}
          </IconButton> : null}
          {onRemove ? <IconButton
            disabled={pending}
            display="hover-border"
            holdToConfirmMs={HOLD_CONFIRM_MS.quick}
            label="Remove subscription"
            onClick={() => remove([subscription])}
            pendingHalo={pending}
            size="small"
            tone="danger"
          >
            <Trash2Icon size={14} />
          </IconButton> : null}
        </span> : null}
        agents={null}
        disclosure={{
          open: open.has(subscription.id),
          onToggle: () => setOpen(current => {
            const next = new Set(current);
            if (!next.delete(subscription.id)) next.add(subscription.id);
            return next;
          }),
        }}
        subscription={McpSubscription.ofThread(subscription)}
      />
    </li>;
  };
  // The first section's heading carries the panel's buttons; paused rows under listening ones fold away under their own.
  const pausedRows = <RowList label="Paused event subscriptions">{placed.paused.map(row)}</RowList>;
  return <div
    className="space-y-1 px-2 py-2"
    data-thread-event-subscriptions="true"
    onPointerEnter={holdPlaces}
    onPointerLeave={() => setHeld(null)}
  >
    {hold ? <p className="m-0 px-2 text-[0.72em] text-fg/muted">
      <span className="font-semibold text-text">{WorkbenchThreadEventHold.label(hold)}</span>
      {" · "}events wait until this thread {hold === "stopped" ? "is messaged" : "resumes"}
    </p> : null}
    <div className="relative min-w-0" ref={motion.container}>
      <div aria-hidden className="pointer-events-none absolute inset-0 z-20" ref={motion.overlay} />
      {placed.listening.length ? <>
        <div className="pl-2 pr-1"><SectionHeading label="Listening">{pauseAll}{removeAll}</SectionHeading></div>
        <RowList label="Listening event subscriptions">{placed.listening.map(row)}</RowList>
      </> : null}
      {placed.paused.length && placed.listening.length ? <div {...motion.motionKey("paused-section")}>
        <Disclosure
          animated
          className="mt-2"
          defaultOpen
          keepMounted
          summary={<SectionHeading label="Paused">{resumeAll}</SectionHeading>}
          summaryClassName="pl-2 pr-1"
        >{pausedRows}</Disclosure>
      </div> : placed.paused.length ? <>
        <div className="pl-2 pr-1"><SectionHeading label="Paused">{resumeAll}{removeAll}</SectionHeading></div>
        {pausedRows}
      </> : null}
    </div>
    {error ? <p className="m-0 px-2 text-[0.74em] text-danger" role="alert">{error}</p> : null}
  </div>;
}
