/*
 * Exports:
 * - default timerEventSource: `timer`, one event at an absolute time or after a delay made absolute at subscribe time, firing at once
 *   when already due, such as after the daemon slept through it, then ending; or a recurring event every interval on slots anchored at
 *   subscribe time, firing once for slots it slept through and resuming after the last slot it reported. Its events coalesce:
 *   a thread receives only the newest it missed, with a count.
 */
import { z } from "workbench-shared/schema";
import { McpEventSubscriptionCompletedError } from "../McpServerConnection";
import {
  defineWorkbenchEventSource, parseWorkbenchEventDuration, waitUntil, WorkbenchEventDurationSchema, WorkbenchEventIntervalSchema,
  type WorkbenchEventEnvironment, type WorkbenchEventStream,
} from "./workbench-event-source";

const TimerArgumentsSchema = z.object({
  at: z.string().datetime({ offset: true }).optional().describe("When to fire, as an ISO timestamp."),
  in: WorkbenchEventDurationSchema.optional().describe("Fire after this long, such as 90s, 15m, 2h or 1d."),
  every: WorkbenchEventIntervalSchema.optional().describe("Fire repeatedly this often, from 30s to 1d, until unsubscribed."),
  /** Set at subscribe time: the anchor recurring slots count from. */
  from: z.string().datetime({ offset: true }).optional(),
}).strict()
  .refine(args => [args.at, args.in, args.every].filter(value => value !== undefined).length === 1, "Give exactly one of at, in or every.")
  .refine(args => args.from === undefined || args.every !== undefined, "from belongs to every.");
type TimerArguments = z.infer<typeof TimerArgumentsSchema>;

function fire(listener: WorkbenchEventStream["listener"], environment: WorkbenchEventEnvironment, at: number, cursor: string | null) {
  const firedAt = new Date(environment.now()).toISOString();
  const due = new Date(at).toISOString();
  listener.event({ eventId: `timer:${due}`, name: "timer", timestamp: firedAt, data: { at: due, firedAt }, cursor });
}

async function once(at: number, { listener, signal }: WorkbenchEventStream, environment: WorkbenchEventEnvironment) {
  await waitUntil(at, environment, signal);
  fire(listener, environment, at, null);
  throw new McpEventSubscriptionCompletedError("The timer fired.");
}

/** Each event's cursor is its slot, so a resumed stream starts after the last slot it reported. */
async function recurring(from: number, every: number, { cursor, listener, signal }: WorkbenchEventStream, environment: WorkbenchEventEnvironment) {
  let due = (cursor === null ? from : Date.parse(cursor)) + every;
  for (;;) {
    if (environment.now() < due) {
      try {
        await waitUntil(due, environment, signal);
      } catch {
        return;
      }
    }
    const slot = from + Math.floor((environment.now() - from) / every) * every;
    fire(listener, environment, slot, new Date(slot).toISOString());
    due = slot + every;
  }
}

function normalize(args: TimerArguments, now: number): TimerArguments {
  if (args.in !== undefined) return { at: new Date(now + parseWorkbenchEventDuration(args.in)).toISOString() };
  if (args.every !== undefined && args.from === undefined) return { every: args.every, from: new Date(now).toISOString() };
  return args;
}

export default defineWorkbenchEventSource({
  name: "timer",
  description: "Fires once at a time or after a delay, then ends; or every interval until unsubscribed. Fires late, on wake, when the daemon slept through it without keepAwake. Firings missed while the thread could not take them arrive as the newest with a count.",
  arguments: TimerArgumentsSchema,
  payload: z.object({ at: z.string(), firedAt: z.string() }),
  coalesce: true,
  normalize: (args, _caller, now) => normalize(args, now),
  present: args => args.every !== undefined ? { every: args.every } : args.at !== undefined ? { at: args.at } : {},
  stream: async (args, stream, environment) => {
    stream.listener.active({ cursor: stream.cursor, truncated: false });
    if (args.every !== undefined) {
      const every = parseWorkbenchEventDuration(args.every);
      await recurring(args.from === undefined ? environment.now() : Date.parse(args.from), every, stream, environment);
      return;
    }
    await once(args.at === undefined ? environment.now() + parseWorkbenchEventDuration(args.in!) : Date.parse(args.at), stream, environment);
  },
});
