/*
 * Exports:
 * - statsRequestHandlers: daemon handlers for history imports, rate-limit refresh, and setting agent feedback open, resolved or archived.
 */
import { z } from "zod";
import {
  WORKBENCH_STATS_FEEDBACK_ITEM_LIMIT, WorkbenchFeedbackStateSchema,
} from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import { defineDaemonRequestHandlers, InvalidParamsError } from "./daemon-request-handler";

const feedbackIds = z.array(z.number().int().positive()).min(1).max(WORKBENCH_STATS_FEEDBACK_ITEM_LIMIT);

export const statsRequestHandlers = defineDaemonRequestHandlers({
  "stats/import/start": async (params, { owners }) => {
    if (Object.keys(params).length) throw new InvalidParamsError("Stats import start does not accept parameters.");
    return await owners.stats.startImport();
  },
  "stats/rate-limits/refresh": async (_params, { owners }) => {
    await owners.stats.refreshRateLimits();
    return { ok: true };
  },
  "stats/feedback/state": async (params, { owners }) => {
    const input = z.object({ ids: feedbackIds, state: WorkbenchFeedbackStateSchema }).strict().safeParse(params);
    if (!input.success) throw new InvalidParamsError("Feedback state needs between 1 and 200 feedback ids and a state: open, resolved or archived.");
    return { changed: await owners.stats.setFeedbackState(input.data.ids, input.data.state) };
  },
});
