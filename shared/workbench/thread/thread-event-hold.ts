/*
 * Exports:
 * - WorkbenchThreadEventHold: why a thread's MCP events wait instead of starting its turns (stopped, or waiting out a usage limit),
 *   and how views say so, leaving out subscriptions the user paused.
 */
import { getWorkbenchAutoResumeCause, type WorkbenchThreadLifecycle } from "./thread-state.ts";
import { WorkbenchThreadEventSubscription } from "./thread-event-subscription.ts";

type Hold = "stopped" | "usageLimit";

/** Events wait while the thread is stopped or waits out a usage limit; they flow again once its lifecycle leaves either. */
function of(lifecycle: WorkbenchThreadLifecycle | null): Hold | null {
  if (lifecycle?.kind === "stopped") return "stopped";
  return getWorkbenchAutoResumeCause(lifecycle) === "usageLimit" ? "usageLimit" : null;
}

function label(hold: Hold) {
  return hold === "stopped" ? "Paused while stopped" : "Paused until usage resets";
}

/**
 * The live status line over the subscriptions the user has not paused: the listening summary, or what waits and why; with every
 * one paused, says so.
 */
function summary(subscriptions: readonly WorkbenchThreadEventSubscription[], hold: Hold | null) {
  if (!subscriptions.length) return null;
  const running = subscriptions.filter(subscription => !subscription.paused);
  if (!running.length) return "All event subscriptions paused";
  if (!hold) return WorkbenchThreadEventSubscription.summary(running);
  const [first, ...rest] = running;
  return `${label(hold)}: ${first!.server} ${WorkbenchThreadEventSubscription.eventLabel(first!)}${rest.length ? ` · +${rest.length} more` : ""}`;
}

export type WorkbenchThreadEventHold = Hold;
export const WorkbenchThreadEventHold = { of, label, summary };
