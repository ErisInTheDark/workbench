/*
 * Exports:
 * - GitArcWaitSchema/GitArcWait: current claim owners blocking a live plan wait.
 */
import { z } from "workbench-shared/schema";
import { WorkbenchThreadIdSchema } from "../identity";

export const GitArcWaitSchema = z.object({
  owners: z.array(z.object({
    threadId: WorkbenchThreadIdSchema,
    paths: z.array(z.string().min(1)).min(1),
  })).min(1),
});
export type GitArcWait = z.infer<typeof GitArcWaitSchema>;
