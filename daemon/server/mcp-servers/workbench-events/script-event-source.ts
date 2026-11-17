/*
 * Exports:
 * - default scriptEventSource: `script`, runs a command as the subscribing thread in its sandbox on an interval; exit 0 means all quiet,
 *   and any other outcome, including failing to run, fires with the exit code and output.
 */
import { z } from "workbench-shared/schema";
import { defineWorkbenchEventSource, parseWorkbenchEventDuration, WorkbenchEventDurationSchema } from "./workbench-event-source";

const MIN_INTERVAL_MS = 30_000;
const MAX_INTERVAL_MS = 86_400_000;

const ScriptArgumentsSchema = z.object({
  command: z.string().min(1).max(4000).describe("Shell command run in this thread's sandbox: its folder writable, no network."),
  every: WorkbenchEventDurationSchema.refine(value => {
    const ms = parseWorkbenchEventDuration(value);
    return ms >= MIN_INTERVAL_MS && ms <= MAX_INTERVAL_MS;
  }, "every must be from 30s to 1d.").describe("How often to run it, such as 5m."),
  /** Set at subscribe time: scripts run as their own subscriber, never as another thread sharing the feed. */
  thread: z.string().min(1).optional(),
}).strict();

export default defineWorkbenchEventSource({
  name: "script",
  description: "Runs command as this thread in its sandbox every interval. Exit 0 means nothing to report; any other exit, or failing to run, fires with the exit code and output.",
  arguments: ScriptArgumentsSchema,
  payload: z.object({ exitCode: z.number().nullable(), output: z.string() }),
  normalize: (args, caller) => ({ ...args, thread: caller.threadId }),
  stream: async (args, { cursor, listener, signal }, environment) => {
    if (!args.thread) throw new Error("script subscriptions run as their subscriber.");
    const interval = parseWorkbenchEventDuration(args.every);
    listener.active({ cursor, truncated: false });
    while (!signal.aborted) {
      try {
        await environment.wait(interval, signal);
      } catch {
        return;
      }
      let outcome: { exitCode: number | null; output: string };
      try {
        outcome = await environment.runScript(args.thread, args.command, signal);
      } catch (error) {
        if (signal.aborted) return;
        outcome = { exitCode: null, output: error instanceof Error ? error.message : String(error) };
      }
      if (outcome.exitCode === 0) continue;
      const ranAt = new Date(environment.now()).toISOString();
      listener.event({ eventId: `script:${ranAt}`, name: "script", timestamp: ranAt, cursor: null, data: outcome });
    }
  },
});
