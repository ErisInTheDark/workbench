/*
 * Exports:
 * - ThreadRecallResultSchema/ThreadRecallResult: a Thread Recall page's shown record kinds and search match counts, carried to
 *   its transcript row beside the agent-facing Markdown.
 * - readThreadRecallResult: a call's structured recall result, or null when absent or another shape.
 */
import { z } from "workbench-shared/schema";
import { WORKBENCH_THREAD_RECALL_KINDS } from "workbench-shared/types";

const count = z.number().int().nonnegative();

export const ThreadRecallResultSchema = z.object({
  /** One entry per record the page shows, in page order. */
  recordKinds: z.array(z.enum(WORKBENCH_THREAD_RECALL_KINDS)),
  /** Search pages only: hits holding every term and hits holding some. */
  matches: z.object({ complete: count, partial: count }).strict().nullable(),
}).strict();
export type ThreadRecallResult = z.infer<typeof ThreadRecallResultSchema>;

export function readThreadRecallResult(value: unknown): ThreadRecallResult | null {
  if (value === null || value === undefined) return null;
  const parsed = ThreadRecallResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
