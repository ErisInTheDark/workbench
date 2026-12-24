/*
 * Exports:
 * - AGENT_NAME_RULE: the allowed-character rule names agents choose follow, for tool descriptions and refusals.
 * - AGENT_NAME_ERROR: the refusal message when a chosen agent name breaks that rule.
 * - WorkbenchAgentNameSchema: one Workbench agent name as stored and referenced, trimmed; Workbench-given names may hold spaces.
 * - isChoosableAgentName: whether an agent may choose this name for itself or a new subagent: letters only in any script.
 * - ChoosableAgentNameSchema: a name an agent picks for a new subagent, refused unless choosable.
 */
import { z } from "workbench-shared/schema";

export const AGENT_NAME_RULE = "letters only (any language), with no spaces, digits or punctuation";
export const AGENT_NAME_ERROR = `Agent names are ${AGENT_NAME_RULE}.`;
export const WorkbenchAgentNameSchema = z.string().trim().min(1);

export function isChoosableAgentName(name: string) {
  return /^\p{L}[\p{L}\p{M}]*$/u.test(name.trim());
}

export const ChoosableAgentNameSchema = WorkbenchAgentNameSchema.refine(isChoosableAgentName, AGENT_NAME_ERROR);
