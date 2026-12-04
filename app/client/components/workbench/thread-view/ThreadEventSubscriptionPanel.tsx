/*
 * Exports:
 * - default ThreadEventSubscriptionPanel: the MCP event subscriptions a thread holds, each a flush row of its subscription card
 *   (heading and limits) that opens on its heading into a card showing what it wakes on, its filter and notes, and removable, with a hold-to-confirm remove for all
 *   of them, saying when they are paused; without `onRemove` it is the read-only list the live status tooltip shows.
 */
"use client";

import { useState } from "react";
import type { WorkbenchThreadEventSubscription } from "workbench-shared/workbench/thread/thread-event-subscription";
import { WorkbenchThreadEventHold } from "workbench-shared/workbench/thread/thread-event-hold";
import IconButton from "../../ui/IconButton";
import PrimaryButton from "../../ui/PrimaryButton";
import { XIcon } from "../workbench-icons";
import McpSubscriptionCard, { McpSubscription } from "./McpSubscriptionCard";

const BULK_HOLD_MS = 700;

export default function ThreadEventSubscriptionPanel({ hold = null, onRemove, subscriptions }: {
  /** Why the thread's events wait instead of starting its turns, if they do. */
  hold?: WorkbenchThreadEventHold | null;
  /** Absent where the list is only read, such as the live status tooltip. */
  onRemove?(subscription: WorkbenchThreadEventSubscription): Promise<void>;
  subscriptions: readonly WorkbenchThreadEventSubscription[];
}) {
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  if (!subscriptions.length) return null;
  const subscriptionCount = `${subscriptions.length} ${subscriptions.length === 1 ? "subscription" : "subscriptions"}`;
  const remove = async (selected: readonly WorkbenchThreadEventSubscription[]) => {
    if (!onRemove) return;
    const ids = selected.map(subscription => subscription.id);
    setRemoving(current => new Set([...current, ...ids]));
    setError("");
    try {
      for (const subscription of selected) await onRemove(subscription);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The subscription could not be removed.");
    } finally {
      setRemoving(current => {
        const next = new Set(current);
        for (const id of ids) next.delete(id);
        return next;
      });
    }
  };
  return <div className="space-y-1 px-2 py-2" data-thread-event-subscriptions="true">
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2">
      <p className="m-0 min-w-0 text-[0.72em] text-fg/muted">
        {hold
          ? `${WorkbenchThreadEventHold.label(hold)}: events from ${subscriptionCount} wait until this thread ${hold === "stopped" ? "is messaged" : "resumes"}`
          : `Events start this thread's turns from ${subscriptionCount}`}
      </p>
      {onRemove && subscriptions.length > 1 ? (
        <PrimaryButton
          disabled={removing.size > 0}
          holdToConfirmMs={BULK_HOLD_MS}
          onClick={() => void remove(subscriptions)}
          shape="compact"
        >
          <XIcon className="mr-1.5" size={14} />Remove all
        </PrimaryButton>
      ) : null}
    </div>
    <ul aria-label="Event subscriptions" className="m-0 flex list-none flex-col p-0">
      {subscriptions.map(subscription => {
        const pending = removing.has(subscription.id);
        return <li
          className={`
            min-w-0
            ${open.has(subscription.id)
              // The card reaches past the row by its extra padding, so an opening row's words stay where they were.
              ? "-mx-1.5 my-1 rounded-[0.9rem] bg-recess px-3.5 py-3"
              : "px-2 py-1.5"}
            ${pending ? "opacity-60" : ""}
          `}
          key={subscription.id}
        >
          <McpSubscriptionCard
            flush
            action={onRemove ? (
              <IconButton
                disabled={pending}
                display="hover-border"
                label="Remove subscription"
                onClick={() => void remove([subscription])}
                pendingHalo={pending}
                size="small"
              >
                <XIcon size={16} />
              </IconButton>
            ) : null}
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
      })}
    </ul>
    {error ? <p className="m-0 px-2 text-[0.74em] text-danger" role="alert">{error}</p> : null}
  </div>;
}
