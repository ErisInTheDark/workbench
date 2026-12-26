/*
 * Exports:
 * - AGENT_NAME_RULE: the allowed-character rule names agents choose follow, for tool descriptions and refusals.
 * - AGENT_NAME_ERROR: the refusal message when a chosen agent name breaks that rule.
 * - WorkbenchAgentNameSchema: one Workbench agent name as stored and referenced, trimmed; Workbench-given names may hold spaces.
 * - isChoosableAgentName: whether an agent may choose this name for itself or a new subagent: letters only in any script.
 * - ChoosableAgentNameSchema: a name an agent picks for a new subagent, refused unless choosable.
 * - SETTLED_AGENT_NAME_HOLD_MS: how long a settled thread's name still blocks chosen names close to it.
 * - AGENT_NAME_CLASH_RULE: when a chosen name clashes with a held one, for tool descriptions and refusals.
 * - AgentNameOrigin: who picks a new name: an agent (checked against near and recently settled names) or Workbench (exact, live).
 * - AgentNameHolder: a name in the new name's scope, with when its thread settled (null while unsettled).
 * - clashingAgentName: the holder's name a new name clashes with, if any.
 */
import { z } from "workbench-shared/schema";

export const AGENT_NAME_RULE = "letters only (any language), with no spaces, digits or punctuation";
export const AGENT_NAME_ERROR = `Agent names are ${AGENT_NAME_RULE}.`;
export const WorkbenchAgentNameSchema = z.string().trim().min(1);

export function isChoosableAgentName(name: string) {
  return /^\p{L}[\p{L}\p{M}]*$/u.test(name.trim());
}

export const ChoosableAgentNameSchema = WorkbenchAgentNameSchema.refine(isChoosableAgentName, AGENT_NAME_ERROR);

export const SETTLED_AGENT_NAME_HOLD_MS = 7 * 24 * 60 * 60 * 1000;
export const AGENT_NAME_CLASH_RULE = "too close to (containing, inside, or one letter off) a name another holds or settled within a week";

export type AgentNameOrigin = { kind: "chosen"; at: number } | { kind: "given" };

export interface AgentNameHolder {
  name: string;
  settledAt: number | null;
}

const letters = (name: string) => Array.from(name.trim().normalize("NFC").toLocaleLowerCase());

function oneEditApart(left: readonly string[], right: readonly string[]) {
  const [short, long] = left.length <= right.length ? [left, right] : [right, left];
  if (long.length - short.length > 1) return false;
  let index = 0;
  while (index < short.length && short[index] === long[index]) index++;
  const skip = short.length === long.length ? 1 : 0;
  return short.slice(index + skip).join("") === long.slice(index + 1).join("");
}

function close(left: readonly string[], right: readonly string[]) {
  const a = left.join("");
  const b = right.join("");
  return a.includes(b) || b.includes(a) || oneEditApart(left, right);
}

export function clashingAgentName(name: string, holders: readonly AgentNameHolder[], origin: AgentNameOrigin) {
  const wanted = letters(name);
  return holders.find(holder => {
    const held = letters(holder.name);
    if (origin.kind === "given") return holder.settledAt === null && held.join("") === wanted.join("");
    const holding = holder.settledAt === null || holder.settledAt > origin.at - SETTLED_AGENT_NAME_HOLD_MS;
    return holding && close(wanted, held);
  })?.name;
}
