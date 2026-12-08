/*
 * Exports:
 * - default scriptEventSource: `script`, runs a command as the subscribing thread in its sandbox on a fixed schedule, slots anchored
 *   where its stream starts; exit 0 means all quiet, and any other outcome, including failing to run or reaching its timeout, fires
 *   with the exit code and output.
 */
import { z } from "workbench-shared/schema";
import {
  defineWorkbenchEventSource, parseWorkbenchEventDuration, waitUntil, workbenchEventDurationBetween, WorkbenchEventIntervalSchema,
  type WorkbenchEventEnvironment, type WorkbenchEventScriptResult,
} from "./workbench-event-source";

const DEFAULT_TIMEOUT = "1m";

const ScriptArgumentsSchema = z.object({
  command: z.string().min(1).max(4000).describe("Shell command run in this thread's sandbox: its folder writable, no network."),
  every: WorkbenchEventIntervalSchema.describe("How often to start it, such as 1h."),
  timeout: workbenchEventDurationBetween("timeout", "10s", "1d").optional()
    .describe(`How long one run may take before it is stopped, at most every; defaults to ${DEFAULT_TIMEOUT}, or every when shorter.`),
  /** Set at subscribe time: scripts run as their own subscriber, never as another thread sharing the feed. */
  thread: z.string().min(1).optional(),
}).strict()
  .refine(args => args.timeout === undefined || parseWorkbenchEventDuration(args.timeout) <= parseWorkbenchEventDuration(args.every),
    "timeout must not exceed every.");
type ScriptArguments = z.infer<typeof ScriptArgumentsSchema>;

/** Stored arguments leave the default out, so subscribing again with the same arguments names the same feed. */
function effectiveTimeout(args: ScriptArguments) {
  if (args.timeout !== undefined) return args.timeout;
  return parseWorkbenchEventDuration(DEFAULT_TIMEOUT) <= parseWorkbenchEventDuration(args.every) ? DEFAULT_TIMEOUT : args.every;
}

type ScriptOutcome = { exitCode: number | null; output: string; timedOut?: true };

/** One run, stopped once it reaches `timeout`; null when the subscription ended during it. */
async function runOnce(
  args: ScriptArguments & { thread: string }, timeout: string, environment: WorkbenchEventEnvironment, signal: AbortSignal,
): Promise<ScriptOutcome | null> {
  const run = new AbortController();
  const stop = () => run.abort(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  const timeoutMessage = `Timed out after ${timeout} and was stopped.`;
  let timedOut = false;
  environment.wait(parseWorkbenchEventDuration(timeout), run.signal).then(() => {
    timedOut = true;
    run.abort(new Error(timeoutMessage));
  }, () => undefined);
  try {
    let outcome: WorkbenchEventScriptResult | null = null;
    let failure = "";
    try {
      outcome = await environment.runScript(args.thread, args.command, run.signal);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (signal.aborted) return null;
    if (timedOut) return { exitCode: null, timedOut: true, output: [timeoutMessage, outcome?.output ?? ""].filter(Boolean).join("\n") };
    return outcome ?? { exitCode: null, output: failure };
  } finally {
    signal.removeEventListener("abort", stop);
    run.abort();
  }
}

export default defineWorkbenchEventSource({
  name: "script",
  description: "Runs command as this thread in its sandbox on a fixed schedule, every interval. Exit 0 means nothing to report; any other exit, or failing to run, fires with the exit code and output. A run is stopped at timeout (default 1m, never more than every) and fires with timedOut and what it printed. Change every or timeout with mcp_edit_subscription; subscribing with different arguments starts a second runner.",
  arguments: ScriptArgumentsSchema,
  payload: z.object({ exitCode: z.number().nullable(), output: z.string(), timedOut: z.literal(true).optional() }),
  normalize: (args, caller) => ({ ...args, thread: caller.threadId }),
  present: args => ({ command: args.command, every: args.every, timeout: effectiveTimeout(args) }),
  stream: async (args, { cursor, listener, signal }, environment) => {
    const thread = args.thread;
    if (!thread) throw new Error("script subscriptions run as their subscriber.");
    const interval = parseWorkbenchEventDuration(args.every);
    const timeout = effectiveTimeout(args);
    listener.active({ cursor, truncated: false });
    let due = environment.now() + interval;
    while (!signal.aborted) {
      try {
        await waitUntil(due, environment, signal);
      } catch {
        return;
      }
      const outcome = await runOnce({ ...args, thread }, timeout, environment, signal);
      if (!outcome) return;
      due = Math.max(due + interval, environment.now());
      if (outcome.exitCode === 0) continue;
      const ranAt = new Date(environment.now()).toISOString();
      listener.event({ eventId: `script:${ranAt}`, name: "script", timestamp: ranAt, cursor: null, data: outcome });
    }
  },
});
