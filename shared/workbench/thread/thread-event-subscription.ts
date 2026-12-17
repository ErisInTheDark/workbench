/*
 * Exports:
 * - WorkbenchThreadEventSubscriptionSchema/WorkbenchThreadEventSubscription: one MCP event subscription a thread holds, as thread views show it.
 * - WorkbenchEventPresentationSchema/WorkbenchEventPresentation: what the arguments of one of Workbench's own events mean.
 * - WorkbenchEventSubscriptionIdSchema: a subscription id as agents give it: its short form or the whole id.
 * - WORKBENCH_EVENT_SUBSCRIBER_ARGUMENTS: argument keys Workbench's own events add naming their subscriber.
 * - WorkbenchThreadEventSubscription: label helpers: the short id agents use, the event with its arguments, and the one-line summary
 *   of a thread's whole list.
 */
import { z } from "workbench-shared/schema";

const SHORT_ID_LENGTH = 8;

export const WorkbenchEventSubscriptionIdSchema = z.string().trim().toLowerCase()
  .regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/u, "Give the subscription's 8-character id, or its whole id.");

/** What the arguments of one of Workbench's own events mean, so views draw commands, times and threads instead of raw JSON. */
export const WorkbenchEventPresentationSchema = z.object({
  /** Shell command run as the subscriber on each interval. */
  command: z.string().min(1).optional(),
  /** Repeat interval, such as 20m. */
  every: z.string().min(1).optional(),
  /** Longest one run of that command may take, such as 15m. */
  timeout: z.string().min(1).optional(),
  /** One-shot ISO time. */
  at: z.string().min(1).optional(),
  /** Threads the event watches. */
  threads: z.array(z.string().min(1)).optional(),
}).strict();
export type WorkbenchEventPresentation = z.infer<typeof WorkbenchEventPresentationSchema>;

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
  /** The subscriber's own text delivered with each batch; absent from daemons that predate it. */
  deliveryDetails: z.string().nullable().optional(),
  /** The subscriber's short name for it; null on older subscriptions, absent from daemons that predate titles. */
  title: z.string().nullable().optional(),
  /** The event's description as the user approved it; absent on older subscriptions and from daemons that predate it. */
  description: z.string().optional(),
  /** Present on Workbench's own events. */
  presentation: WorkbenchEventPresentationSchema.optional(),
  /** The user paused it: its events start no turns until resumed. Absent means running. */
  paused: z.literal(true).optional(),
  /** Events arriving while paused wait for resume instead of dropping. */
  holdWhilePaused: z.literal(true).optional(),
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

/** The id agents read and give back: unique enough within one thread's subscriptions. */
function shortId(id: string) {
  return id.slice(0, SHORT_ID_LENGTH);
}

export const WorkbenchThreadEventSubscription = { shortId, eventLabel, summary };
