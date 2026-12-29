/*
 * Exports:
 * - AgentStepStatusSchema/AgentStepStatus: where one step of an agent's own checklist stands.
 * - AgentStepSchema/AgentStep: one checklist step, its title and status.
 * - AgentStepsArgumentsSchema/AgentStepsArguments: a steps update's arguments as Workbench records them, provider-neutral.
 * - AgentStepsState: a turn's checklist as its last update left it, with the update that last changed each step.
 * - AGENT_STEPS_TOOL: the provider tool item Workbench records steps updates as.
 * - readAgentSteps: a transcript item's steps update arguments; null for any other item or unreadable arguments.
 * - AGENT_FOCUS_TOOL/readAgentFocus: the provider tool item an agent's one-line focus updates record as, and the focus it names.
 * - summariseAgentSteps: how many steps are done, and the step being worked on (else the next pending one).
 * - diffAgentSteps: what one update changed against the list it replaced: added, re-statused and dropped steps.
 * - reportAgentStepChanges: the part of that diff worth a transcript line (starting a step is left out).
 * - advanceAgentSteps: record one update against the turn's checklist, moving each reported step's link to that update.
 */
import { z } from "workbench-shared/schema";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";

export const AgentStepStatusSchema = z.enum(["pending", "inProgress", "completed", "skipped", "failed"]);
export type AgentStepStatus = z.infer<typeof AgentStepStatusSchema>;

export const AgentStepSchema = z.object({ title: z.string(), status: AgentStepStatusSchema });
export type AgentStep = z.infer<typeof AgentStepSchema>;

/**
 * `previous` is the list this update replaced, so the transcript can say what changed; absent on a turn's first update.
 * `changedAt` names, per step title, the update item that last changed it, so the newest update alone links every step back.
 */
export const AgentStepsArgumentsSchema = z.object({
  steps: z.array(AgentStepSchema),
  previous: z.array(AgentStepSchema).optional(),
  changedAt: z.record(z.string(), z.string()),
}).loose();
export type AgentStepsArguments = z.infer<typeof AgentStepsArgumentsSchema>;

export interface AgentStepsState { steps: readonly AgentStep[]; changedAt: Readonly<Record<string, string>> }

export const AGENT_STEPS_TOOL = { namespace: "antigravity", tool: "update_steps" } as const;

export function readAgentSteps(item: ThreadItem): AgentStepsArguments | null {
  if (item.type !== "dynamicToolCall" || item.namespace !== AGENT_STEPS_TOOL.namespace || item.tool !== AGENT_STEPS_TOOL.tool) return null;
  const parsed = AgentStepsArgumentsSchema.safeParse(item.arguments);
  return parsed.success && parsed.data.steps.length ? parsed.data : null;
}

export const AGENT_FOCUS_TOOL = { namespace: "antigravity", tool: "update_focus" } as const;

export function readAgentFocus(item: ThreadItem): string | null {
  if (item.type !== "dynamicToolCall" || item.namespace !== AGENT_FOCUS_TOOL.namespace || item.tool !== AGENT_FOCUS_TOOL.tool) return null;
  const args = item.arguments;
  const focus = args && typeof args === "object" && !Array.isArray(args) ? args.focus : null;
  return typeof focus === "string" && focus.trim() ? focus.trim() : null;
}

/** Steps whose status changed since the previous list, and steps it newly lists; a first update lists every step as added. */
export function diffAgentSteps(previous: readonly AgentStep[] | undefined, steps: readonly AgentStep[]) {
  const before = new Map((previous ?? []).map(step => [step.title, step.status]));
  return {
    added: previous ? steps.filter(step => !before.has(step.title)) : [...steps],
    changed: previous ? steps.filter(step => before.has(step.title) && before.get(step.title) !== step.status) : [],
    removed: (previous ?? []).filter(step => !steps.some(next => next.title === step.title)),
  };
}

/**
 * What an update changed worth telling the reader: starting a step is left out, since the live status already shows
 * where the agent is. `any` is false for an update that only started a step; a first update always counts.
 */
export function reportAgentStepChanges(previous: readonly AgentStep[] | undefined, steps: readonly AgentStep[]) {
  const { added, changed, removed } = diffAgentSteps(previous, steps);
  const moved = [...changed.filter(step => step.status !== "inProgress"), ...added];
  return { added, moved, removed, any: !previous || moved.length + removed.length > 0 };
}

export function advanceAgentSteps(state: AgentStepsState | null, steps: readonly AgentStep[], itemId: string) {
  const previous = state ? [...state.steps] : undefined;
  const changedAt: Record<string, string> = {};
  for (const step of steps) {
    const linked = state?.changedAt[step.title];
    if (linked) changedAt[step.title] = linked;
  }
  for (const step of reportAgentStepChanges(previous, steps).moved) changedAt[step.title] = itemId;
  const args: AgentStepsArguments = { steps: [...steps], ...(previous ? { previous } : {}), changedAt };
  return { arguments: args, state: { steps: args.steps, changedAt } satisfies AgentStepsState };
}

export function summariseAgentSteps(steps: readonly AgentStep[]) {
  const done = steps.filter(step => step.status === "completed").length;
  const current = steps.find(step => step.status === "inProgress") ?? steps.find(step => step.status === "pending") ?? null;
  return { done, total: steps.length, current };
}
