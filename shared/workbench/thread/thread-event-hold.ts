/*
 * Exports:
 * - WorkbenchThreadEventHold: why a thread's MCP events wait instead of starting its turns (stopped, or waiting out a usage limit),
 *   and how views say so.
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

/** The live status line: the listening summary, or what is paused and why. */
function summary(subscriptions: readonly WorkbenchThreadEventSubscription[], hold: Hold | null) {
  if (!hold) return WorkbenchThreadEventSubscription.summary(subscriptions);
  const [first, ...rest] = subscriptions;
  if (!first) return null;
  return `${label(hold)}: ${first.server} ${WorkbenchThreadEventSubscription.eventLabel(first)}${rest.length ? ` · +${rest.length} more` : ""}`;
}

export type WorkbenchThreadEventHold = Hold;
export const WorkbenchThreadEventHold = { of, label, summary };
