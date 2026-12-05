/*
 * Exports:
 * - WORKBENCH_REACTIONS/WorkbenchReactionId: the fixed reaction set, in display order; a reaction ask's options carry these ids as labels.
 * - WORKBENCH_REACTION_GROUPS: groups allowing one pick each.
 * - WorkbenchReaction: one reaction's user-facing label and what it tells the agent.
 * - WorkbenchReactions: label/guidance lookup both ways, id guard, reading a response's picks and note, one-pick toggling and reaction ask options.
 */
import type { WorkbenchUserInputOption, WorkbenchUserInputResponse } from "../../types.ts";

export const WORKBENCH_REACTIONS = ["perfect", "up", "down", "never", "confused", "defer"] as const;
export type WorkbenchReactionId = typeof WORKBENCH_REACTIONS[number];

export const WORKBENCH_REACTION_GROUPS: readonly (readonly WorkbenchReactionId[])[] = [
  ["perfect", "up", "down", "never"], ["confused"], ["defer"],
];

export interface WorkbenchReaction {
  label: string;
  guidance: string;
}

const NOTE_IT = "If you keep task notes, record it there as";

const REACTIONS: Record<WorkbenchReactionId, WorkbenchReaction> = {
  perfect: { label: "Perfect", guidance: `your call was exactly right. ${NOTE_IT} settled and tell the user you did.` },
  up: { label: "Looks good", guidance: "your call was right; keep it." },
  down: { label: "Try again", guidance: "your call was wrong; rethink it and redo the work." },
  never: { label: "Absolutely not", guidance: `never do this. ${NOTE_IT} a hard rule and tell the user you did.` },
  confused: {
    label: "Huh?",
    guidance: "either you left out context or what you said doesn't make sense. Work out which is more likely, and only come back once you're confident you've fixed both.",
  },
  defer: { label: "Defer", guidance: "leave this for later; don't act on it now." },
};

export const WorkbenchReactions = {
  get(id: WorkbenchReactionId): WorkbenchReaction {
    return REACTIONS[id];
  },

  is(value: string): value is WorkbenchReactionId {
    return WORKBENCH_REACTIONS.some(reaction => reaction === value);
  },

  fromLabel(label: string): WorkbenchReactionId | null {
    return WORKBENCH_REACTIONS.find(id => REACTIONS[id].label === label) ?? null;
  },

  /** A response's picked reactions in display order, and the note: every answer that is no reaction. */
  read(response: WorkbenchUserInputResponse): { picked: WorkbenchReactionId[]; note: string } {
    const values = Object.values(response.answers).flatMap(answer => answer.answers);
    return {
      picked: WORKBENCH_REACTIONS.filter(reaction => values.includes(reaction)),
      note: values.filter(value => !WorkbenchReactions.is(value)).map(value => value.trim()).filter(Boolean).join("\n\n"),
    };
  },

  /** Picking a reaction drops the other picks of its group; picking it again clears it. */
  toggle(picked: readonly string[], id: WorkbenchReactionId): string[] {
    if (picked.includes(id)) return picked.filter(value => value !== id);
    const partners: readonly string[] = WORKBENCH_REACTION_GROUPS.find(group => group.includes(id)) ?? [];
    return [...picked.filter(value => !partners.includes(value)), id];
  },

  options(): WorkbenchUserInputOption[] {
    return WORKBENCH_REACTIONS.map(id => ({ label: id, description: REACTIONS[id].label }));
  },
};
