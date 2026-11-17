/*
 * Exports:
 * - default timerEventSource: `timer`, one event at an absolute time or after a delay made absolute at subscribe time; fires at once when
 *   already due, such as after the daemon slept through it, then ends.
 */
import { z } from "workbench-shared/schema";
import { McpEventSubscriptionCompletedError } from "../McpServerConnection";
import {
  defineWorkbenchEventSource, parseWorkbenchEventDuration, waitUntil, WorkbenchEventDurationSchema,
} from "./workbench-event-source";

const TimerArgumentsSchema = z.object({
  at: z.string().datetime({ offset: true }).optional().describe("When to fire, as an ISO timestamp."),
  in: WorkbenchEventDurationSchema.optional().describe("Fire after this long, such as 90s, 15m, 2h or 1d."),
}).strict().refine(args => (args.at === undefined) !== (args.in === undefined), "Give exactly one of at or in.");

export default defineWorkbenchEventSource({
  name: "timer",
  description: "Fires once at a time or after a delay, then ends. Fires late, on wake, when the daemon slept through it without keepAwake.",
  arguments: TimerArgumentsSchema,
  payload: z.object({ at: z.string(), firedAt: z.string() }),
  normalize: (args, _caller, now) => args.in === undefined ? args : { at: new Date(now + parseWorkbenchEventDuration(args.in)).toISOString() },
  stream: async (args, { cursor, listener, signal }, environment) => {
    const at = args.at === undefined ? environment.now() + parseWorkbenchEventDuration(args.in!) : Date.parse(args.at);
    listener.active({ cursor, truncated: false });
    await waitUntil(at, environment, signal);
    const firedAt = new Date(environment.now()).toISOString();
    const due = new Date(at).toISOString();
    listener.event({ eventId: `timer:${due}`, name: "timer", timestamp: firedAt, data: { at: due, firedAt }, cursor: null });
    throw new McpEventSubscriptionCompletedError("The timer fired.");
  },
});
