/*
 * Exports:
 * - AGENT_NAME_RULE: the allowed-character rule agent names follow, for tool descriptions and refusals.
 * - AGENT_NAME_ERROR: the refusal message when an agent name breaks that rule.
 * - WorkbenchAgentNameSchema: one Workbench agent name, trimmed and letters-only in any script.
 */
import { z } from "workbench-shared/schema";

export const AGENT_NAME_RULE = "letters only (any language), with no spaces, digits or punctuation";
export const AGENT_NAME_ERROR = `Agent names are ${AGENT_NAME_RULE}.`;
export const WorkbenchAgentNameSchema = z.string().trim().min(1)
  .regex(/^\p{L}[\p{L}\p{M}]*$/u, AGENT_NAME_ERROR);
