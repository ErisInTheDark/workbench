/*
 * Exports:
 * - WorkbenchThreadEventSubscriptionSchema/WorkbenchThreadEventSubscription: one MCP event subscription a thread holds, as thread views show it.
 * - WORKBENCH_EVENT_SUBSCRIBER_ARGUMENTS: argument keys Workbench's own events add naming their subscriber.
 * - WorkbenchThreadEventSubscription: label helpers: the event with its arguments, and the one-line summary of a thread's whole list.
 */
import { z } from "workbench-shared/schema";

export const WorkbenchThreadEventSubscriptionSchema = z.object({
  id: z.uuid(),
  server: z.string().min(1),
  event: z.string().min(1),
  /** Canonical arguments JSON object. */
  arguments: z.string(),
  maxPerHour: z.number().int().positive(),
  /** It keeps the daemon awake; otherwise it listens only while the daemon is. */
  keepAwake: z.boolean(),
  /** Command run as the thread on each batch; exit 0 sleeps through it. */
  filter: z.string().nullable(),
}).strict();
export type WorkbenchThreadEventSubscription = z.infer<typeof WorkbenchThreadEventSubscriptionSchema>;

/**
 * Arguments Workbench's own events add at subscribe time naming the subscribing thread, so a script runs as its own subscriber and
 * proposal events skip the subscriber's own; labels leave them out.
 */
export const WORKBENCH_EVENT_SUBSCRIBER_ARGUMENTS = ["subscriber", "thread"] as const;

/** Argument values read best bare: `{"channel":"1180"}` shows as `channel 1180`; anything nested stays JSON. */
function argumentsLabel(json: string) {
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return json; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json;
  return Object.entries(parsed)
    .filter(([key]) => !(WORKBENCH_EVENT_SUBSCRIBER_ARGUMENTS as readonly string[]).includes(key))
    .map(([key, value]) => `${key} ${typeof value === "string" ? value : JSON.stringify(value)}`).join(", ");
}

/** `message.mention · channel 1180`; the event alone when it has no arguments. */
function eventLabel(subscription: Pick<WorkbenchThreadEventSubscription, "event" | "arguments">) {
  const args = argumentsLabel(subscription.arguments);
  return args && args !== "{}" ? `${subscription.event} · ${args}` : subscription.event;
}

/** The live status line: the first subscription, then how many more. */
function summary(subscriptions: readonly WorkbenchThreadEventSubscription[]) {
  const [first, ...rest] = subscriptions;
  if (!first) return null;
  return `Listening to ${first.server} ${eventLabel(first)}${rest.length ? ` · +${rest.length} more` : ""}`;
}

export const WorkbenchThreadEventSubscription = { eventLabel, summary };
