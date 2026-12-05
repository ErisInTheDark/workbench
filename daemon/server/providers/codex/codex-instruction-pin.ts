/*
 * Exports:
 * - WORKBENCH_INSTRUCTION_PIN_FIELD: private Codex request field carrying instructions built before Codex assigned the thread an id.
 * - readCreationInstructionPin: that field's pin, or null when the request carries none.
 */
import type { JsonRpcRequest } from "../../bridge-types";
import type { WorkbenchInstructionPin } from "../../thread/WorkbenchThreadInstructionPins";

export const WORKBENCH_INSTRUCTION_PIN_FIELD = "workbenchInstructionPin";

/** Only instruction augmentation writes this field, from a builder result, so its shape needs telling apart from absence, not validating. */
export function readCreationInstructionPin(message: JsonRpcRequest): WorkbenchInstructionPin | null {
  const value = message[WORKBENCH_INSTRUCTION_PIN_FIELD];
  return value && typeof value === "object" && "base" in value && Array.isArray(value.base) && "prefix" in value
    ? value as WorkbenchInstructionPin : null;
}
