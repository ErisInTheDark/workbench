/*
 * Exports:
 * - default ThreadEventSubscriptionPanel: the MCP event subscriptions a thread holds, by title when they have one, with their settings and delivery details, each removable, with a hold-to-confirm
 *   remove for all of them, saying when they are paused; without `onRemove` it is the read-only list the live status tooltip shows.
 */
"use client";

import { useState } from "react";
import { WorkbenchThreadEventSubscription } from "workbench-shared/workbench/thread/thread-event-subscription";
import { WorkbenchThreadEventHold } from "workbench-shared/workbench/thread/thread-event-hold";
import IconButton from "../../ui/IconButton";
import PrimaryButton from "../../ui/PrimaryButton";
import { CalendarClockIcon, XIcon } from "../workbench-icons";
import { tooltip } from "../../ui/tooltip-attributes";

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
  if (!subscriptions.length) return null;
  const subscriptionCount = `${subscriptions.length} ${subscriptions.length === 1 ? "subscription" : "subscriptions"}`;
  const remove =async (selected: readonly WorkbenchThreadEventSubscription[]) => {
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
    <ul aria-label="Event subscriptions" className="m-0 list-none space-y-0.5 p-0">
      {subscriptions.map(subscription => {
        const pending = removing.has(subscription.id);
        return <li className={`flex min-w-0 items-center gap-2 px-2 ${pending ? "opacity-60" : ""}`} key={subscription.id}>
          <CalendarClockIcon className="shrink-0 text-fg/muted" size={14} />
          <div className="min-w-0 flex-1 py-1">
            {subscription.title ? <p className="m-0 truncate text-[0.86em] font-medium text-text">{subscription.title}</p> : null}
            <p className={`m-0 truncate ${subscription.title ? "text-[0.72em] text-fg/muted" : "text-[0.86em] text-text"}`}>
              <span className="font-medium">{subscription.server}</span>{" "}
              <span className="font-mono text-[0.92em]">{WorkbenchThreadEventSubscription.eventLabel(subscription)}</span>
            </p>
            <p className="m-0 text-[0.72em] text-fg/muted">
              up to {subscription.maxPerHour} an hour{subscription.keepAwake ? " · keeps the daemon awake" : ""}
            </p>
            {subscription.filter ? (
              <p className="m-0 truncate font-mono text-[0.72em] text-fg/muted" {...tooltip(subscription.filter, { whenClipped: true })}>filter: {subscription.filter}</p>
            ) : null}
            {subscription.deliveryDetails ? (
              <p className="m-0 truncate text-[0.72em] text-fg/muted" {...tooltip(subscription.deliveryDetails, { whenClipped: true })}>
                details: {subscription.deliveryDetails}
              </p>
            ) : null}
          </div>
          {onRemove ? (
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
        </li>;
      })}
    </ul>
    {error ? <p className="m-0 px-2 text-[0.74em] text-danger" role="alert">{error}</p> : null}
  </div>;
}
