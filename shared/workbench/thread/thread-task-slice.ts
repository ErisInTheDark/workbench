/*
 * Exports:
 * - WorkbenchTaskSliceStopSchema/WorkbenchTaskSliceStop: why the provider stopped the agent's response, as the provider reported it.
 * - WorkbenchTaskSliceStateSchema/WorkbenchTaskSliceState: a slice waiting on the user, or how it ended.
 * - WorkbenchTaskSliceSchema/WorkbenchTaskSlice: a task an agent sliced up to the user after a provider stop: the brief, the paths it
 *   holds away from the agent, the locked subagent running it now, and how it ended.
 * - isWorkbenchTaskSlicePending: whether a slice still waits on the user.
 */
import { z } from "workbench-shared/schema";
import { WorkbenchThreadIdSchema } from "../identity.ts";

export const WorkbenchTaskSliceStopSchema = z.object({
  provider: z.string().min(1),
  /** The provider's own category, such as `cyber`; open-ended. */
  category: z.string().min(1).nullable(),
  /** Display-only prose; never parsed. */
  explanation: z.string().min(1).nullable(),
}).strict();
export type WorkbenchTaskSliceStop = z.infer<typeof WorkbenchTaskSliceStopSchema>;

export const WorkbenchTaskSliceStateSchema = z.enum(["pending", "completed", "doneByUser", "dropped"]);
export type WorkbenchTaskSliceState = z.infer<typeof WorkbenchTaskSliceStateSchema>;

export const WorkbenchTaskSliceSchema = z.object({
  id: z.string().uuid(),
  threadId: WorkbenchThreadIdSchema,
  title: z.string().min(1),
  brief: z.string().min(1),
  claims: z.array(z.string().min(1)),
  stop: WorkbenchTaskSliceStopSchema.nullable(),
  state: WorkbenchTaskSliceStateSchema,
  /** The locked subagent working on it now; a stopped run leaves the slice. */
  runThreadId: WorkbenchThreadIdSchema.nullable(),
  /** The run whose completion resolved it. */
  completedByThreadId: WorkbenchThreadIdSchema.nullable(),
  createdAt: z.number().int().nonnegative(),
}).strict();
export type WorkbenchTaskSlice = z.infer<typeof WorkbenchTaskSliceSchema>;

export function isWorkbenchTaskSlicePending(slice: Pick<WorkbenchTaskSlice, "state">) {
  return slice.state === "pending";
}
