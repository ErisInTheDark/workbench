/*
 * Exports:
 * - statsDaemonRequests: daemon requests for rate-limit refresh and setting agent feedback open, resolved or archived.
 */
import { z } from "workbench-shared/schema";
import type { WorkbenchFeedbackState } from "../../stats/workbench-stats-feedback-contract.ts";
import { defineDaemonRequest } from "../define-daemon-request.ts";

export const statsDaemonRequests = {
  "stats/rate-limits/refresh": defineDaemonRequest<object, { ok: true }>()({
    route: "installation", result: z.object({ ok: z.literal(true) }).strict(),
  }),
  "stats/feedback/state": defineDaemonRequest<{ ids: number[]; state: WorkbenchFeedbackState }, { changed: number }>()({
    route: "installation", result: z.object({ changed: z.number().int().nonnegative() }).strict(),
  }),
};
