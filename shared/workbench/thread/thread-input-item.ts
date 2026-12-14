/*
 * Keywords: user input, optimistic, steer, delivery, metadata.
 * Exports:
 * - WorkbenchInputStateSchema/WorkbenchInputState: explicit input presentation truth.
 * - getWorkbenchInputState: read admitted Workbench input metadata.
 * - withWorkbenchInputState: project an owner's input state without changing item identity.
 */
import { z } from "workbench-shared/schema";

const delivery = z.enum(["pending", "sent", "failed", "interrupted"]);

export const WorkbenchInputStateSchema = z.discriminatedUnion("kind", [
  // `uploading`: the input's files are still travelling to the thread, so nothing is sent yet.
  z.object({ kind: z.literal("optimistic"), placement: z.enum(["initial", "steer"]), status: z.enum(["uploading", ...delivery.options]) }),
  z.object({ kind: z.literal("steer"), status: delivery }),
]);

export type WorkbenchInputState = z.infer<typeof WorkbenchInputStateSchema>;

type WorkbenchInputItem = { type: "userMessage"; workbenchInput?: WorkbenchInputState };

export function getWorkbenchInputState(item: { type: string }): WorkbenchInputState | null {
  return item.type === "userMessage" ? (item as WorkbenchInputItem).workbenchInput ?? null : null;
}

export function withWorkbenchInputState<Item extends { type: "userMessage" }>(item: Item, state: WorkbenchInputState): Item {
  return { ...item, workbenchInput: state };
}
