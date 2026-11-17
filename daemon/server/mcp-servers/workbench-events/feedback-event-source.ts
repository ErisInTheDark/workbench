/*
 * Exports:
 * - default feedbackAccumulatedEventSource: `feedback.accumulated`, one event each time the summed importance of the project's open,
 *   unaddressed feedback crosses a threshold; it re-arms once the sum drops below, and its cursor remembers which side it was on.
 */
import { z } from "workbench-shared/schema";
import { defineWorkbenchEventSource, untilAborted } from "./workbench-event-source";

const ARMED = "armed";
const FIRED = "fired";

const FeedbackArgumentsSchema = z.object({
  threshold: z.number().positive().describe("Summed importance (each report 0 to 1) to cross."),
  channel: z.enum(["project", "wb", "any"]).default("project").describe("Which feedback channel counts."),
}).strict();

export default defineWorkbenchEventSource({
  name: "feedback.accumulated",
  description: "Fires when the summed importance of this project's open feedback that no thread addresses crosses threshold; fires again only after it drops below.",
  arguments: FeedbackArgumentsSchema,
  payload: z.object({
    threshold: z.number(), total: z.number(), count: z.number(),
    reports: z.array(z.object({ id: z.number(), title: z.string(), category: z.string(), importance: z.number() })),
  }),
  stream: async (args, { projectId, cursor, listener, signal }, environment) => {
    if (projectId === null) throw new Error("feedback.accumulated needs a thread inside a project.");
    const channel = args.channel === "any" ? null : args.channel;
    let armed = cursor !== FIRED;
    // Checks run one at a time, so each sees the side the previous one left.
    let checking = Promise.resolve();
    const check = () => {
      checking = checking.then(async () => {
        if (signal.aborted) return;
        const feedback = await environment.untriagedFeedback(projectId, channel);
        if (armed && feedback.total >= args.threshold) {
          armed = false;
          const firedAt = new Date(environment.now()).toISOString();
          listener.event({
            eventId: `feedback.accumulated:${firedAt}`, name: "feedback.accumulated", timestamp: firedAt, cursor: FIRED,
            data: { threshold: args.threshold, ...feedback },
          });
        } else if (!armed && feedback.total < args.threshold) {
          armed = true;
          listener.heartbeat(ARMED);
        }
      }).catch(error => listener.error(error instanceof Error ? error.message : String(error)));
    };
    const stop = environment.feedbackChanges(check);
    try {
      listener.active({ cursor: armed ? ARMED : FIRED, truncated: false });
      check();
      await untilAborted(signal);
      await checking;
    } finally {
      stop();
    }
  },
});
