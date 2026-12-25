/*
 * Exports:
 * - default feedbackEventSource: `feedback`, one event per report filed in the project after subscribing (skipping the subscriber's
 *   own; its cursor is the last delivered id), or with a threshold one event each time the summed importance of the project's open,
 *   unaddressed feedback crosses it, re-arming once the sum drops below (its cursor remembers which side it was on). Former name
 *   `feedback.accumulated` keeps working until 2027-01-25.
 */
import { z } from "workbench-shared/schema";
import type { WorkbenchFeedbackChannel } from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import type { McpEventStreamListener } from "../McpServerConnection";
import {
  defineWorkbenchEventSource, untilAborted, type WorkbenchEventEnvironment, type WorkbenchEventStream,
} from "./workbench-event-source";

const NAME = "feedback";
const ARMED = "armed";
const FIRED = "fired";

const FeedbackArgumentsSchema = z.object({
  threshold: z.number().positive().optional()
    .describe("Instead of firing per report, fire when summed importance (each report 0 to 1) crosses this."),
  channel: z.enum(["project", "wb", "any"]).default("project").describe("Which feedback channel counts."),
  /** Set at subscribe time without a threshold, so per-report events skip the subscriber's own reports. */
  subscriber: z.string().min(1).optional(),
}).strict();

type FeedbackArguments = z.infer<typeof FeedbackArgumentsSchema>;

const ReportSchema = z.object({ id: z.number(), title: z.string(), category: z.string(), importance: z.number() });

interface FeedbackStream extends WorkbenchEventStream {
  projectId: string;
  channel: WorkbenchFeedbackChannel | null;
}

/** Runs checks one at a time, so each sees the state the previous one left; a failed check reports to the listener. */
function serialChecks(listener: McpEventStreamListener, signal: AbortSignal) {
  let chain = Promise.resolve();
  return {
    run: (check: () => Promise<void>) => {
      chain = chain.then(async () => { if (!signal.aborted) await check(); })
        .catch(error => listener.error(error instanceof Error ? error.message : String(error)));
    },
    settled: () => chain,
  };
}

async function watch(stream: FeedbackStream, environment: WorkbenchEventEnvironment, start: (checks: ReturnType<typeof serialChecks>) => () => void) {
  const checks = serialChecks(stream.listener, stream.signal);
  const check = start(checks);
  const stop = environment.feedbackChanges(check);
  try {
    check();
    await untilAborted(stream.signal);
    await checks.settled();
  } finally {
    stop();
  }
}

async function crossings(threshold: number, stream: FeedbackStream, environment: WorkbenchEventEnvironment) {
  const { listener } = stream;
  let armed = stream.cursor !== FIRED;
  await watch(stream, environment, checks => {
    listener.active({ cursor: armed ? ARMED : FIRED, truncated: false });
    return () => checks.run(async () => {
      const feedback = await environment.untriagedFeedback(stream.projectId, stream.channel);
      if (armed && feedback.total >= threshold) {
        armed = false;
        const firedAt = new Date(environment.now()).toISOString();
        listener.event({ eventId: `${NAME}:${firedAt}`, name: NAME, timestamp: firedAt, cursor: FIRED, data: { threshold, ...feedback } });
      } else if (!armed && feedback.total < threshold) {
        armed = true;
        listener.heartbeat(ARMED);
      }
    });
  });
}

function deliveredId(cursor: string | null) {
  const id = cursor === null ? Number.NaN : Number(cursor);
  return Number.isSafeInteger(id) && id >= 0 ? id : null;
}

async function filings(args: FeedbackArguments, stream: FeedbackStream, environment: WorkbenchEventEnvironment) {
  const { listener } = stream;
  let after = deliveredId(stream.cursor);
  await watch(stream, environment, checks => {
    // Queued before any change can queue a check, so the baseline is read first.
    checks.run(async () => {
      after ??= (await environment.filedFeedback(stream.projectId, stream.channel, null)).latestId ?? 0;
      listener.active({ cursor: String(after), truncated: false });
    });
    return () => checks.run(async () => {
      if (after === null) return;
      for (const report of (await environment.filedFeedback(stream.projectId, stream.channel, after)).reports) {
        after = report.id;
        if (report.threadId === args.subscriber) continue;
        listener.event({
          eventId: `${NAME}:${report.id}`, name: NAME, timestamp: new Date(environment.now()).toISOString(), cursor: String(report.id),
          data: { report },
        });
      }
    });
  });
}

export default defineWorkbenchEventSource({
  name: NAME,
  formerNames: [{ name: "feedback.accumulated", until: "2027-01-25" }],
  description: "Fires for each report filed in this project while subscribed, skipping this thread's own. With threshold, instead fires when the summed importance of open feedback no thread addresses crosses it, and again only after it drops below.",
  arguments: FeedbackArgumentsSchema,
  payload: z.union([
    z.object({ report: ReportSchema.extend({ channel: z.string(), threadId: z.string().nullable() }) }),
    z.object({ threshold: z.number(), total: z.number(), count: z.number(), reports: z.array(ReportSchema) }),
  ]),
  // Threshold feeds stay shared across subscribers, so only per-report ones record who subscribed.
  normalize: (args, caller) => args.threshold === undefined ? { ...args, subscriber: caller.threadId } : args,
  stream: async (args, stream, environment) => {
    if (stream.projectId === null) throw new Error(`${NAME} needs a thread inside a project.`);
    const feedback = { ...stream, projectId: stream.projectId, channel: args.channel === "any" ? null : args.channel };
    if (args.threshold === undefined) await filings(args, feedback, environment);
    else await crossings(args.threshold, feedback, environment);
  },
});
