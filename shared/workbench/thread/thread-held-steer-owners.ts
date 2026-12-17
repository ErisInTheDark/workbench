/*
 * Exports:
 * - HeldSteerOwner: which Workbench owner a held steer's entry key names.
 * - HELD_STEER_ENTRY_PREFIXES: the entry-key prefix of each Workbench-owned hold.
 * - heldSteerEntryKey: the entry key an owner records a hold under.
 * - heldSteerOwner: the Workbench owner of a hold, or null for provider-owned holds.
 * - isQuestionnaireAnswerHold: holds carrying an admitted questionnaire answer.
 * - createQuestionnaireAnswerHoldInput/readQuestionnaireAnswerHoldInput: encode and read an answer hold's response and the input sent beside it.
 */
import { z } from "workbench-shared/schema";
import type { UserInput } from "./workbench-thread-items.ts";
import type { WorkbenchUserInputRequest, WorkbenchUserInputResponse } from "../../types.ts";
import { WorkbenchUserInputRequestSchema, WorkbenchUserInputResponseSchema } from "./thread-state.ts";
import { conformToZodSchema } from "../zod-schema-conformer.ts";

const AnswerHoldSchema = z.object({ request: WorkbenchUserInputRequestSchema, response: WorkbenchUserInputResponseSchema });

/**
 * `admission`: received, not yet routed. `answer`: an admitted questionnaire answer. `compaction`: waiting in a compaction queue.
 * `questionnaire`: a virtual steer for a held questionnaire's continuation. `agentHold`: an agent message kept for the user's next turn.
 * `reactionHold`: a reaction kept for the thread's next input.
 * `usageLimit`: sent while the thread waits out a known usage-limit reset time.
 */
export type HeldSteerOwner = "admission" | "answer" | "compaction" | "questionnaire" | "agentHold" | "reactionHold" | "usageLimit";

export const HELD_STEER_ENTRY_PREFIXES = {
  admission: "admission:",
  answer: "answer:",
  compaction: "compaction:",
  questionnaire: "questionnaire:",
  agentHold: "agent-hold:",
  reactionHold: "reaction-hold:",
  usageLimit: "usage-limit:",
} as const satisfies Record<HeldSteerOwner, string>;

export function heldSteerEntryKey(owner: HeldSteerOwner, id: string) {
  return `${HELD_STEER_ENTRY_PREFIXES[owner]}${id}`;
}

export function heldSteerOwner(entry: { entryKey: string }): HeldSteerOwner | null {
  for (const [owner, prefix] of Object.entries(HELD_STEER_ENTRY_PREFIXES) as [HeldSteerOwner, string][]) {
    if (entry.entryKey.startsWith(prefix)) return owner;
  }
  return null;
}

export function isQuestionnaireAnswerHold(entry: { entryKey: string }) {
  return heldSteerOwner(entry) === "answer";
}

/** The questions and the response lead as JSON text, so the hold shows the answer whatever became of its questionnaire; other input follows. */
export function createQuestionnaireAnswerHoldInput(
  request: WorkbenchUserInputRequest, response: WorkbenchUserInputResponse, supplementalInput: readonly UserInput[],
): UserInput[] {
  return [{ type: "text", text: JSON.stringify({ request, response }), text_elements: [] }, ...supplementalInput];
}

export function readQuestionnaireAnswerHoldInput(input: readonly UserInput[]) {
  const [first, ...supplementalInput] = input;
  if (first?.type !== "text" || !first.text.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(first.text);
  } catch {
    return null;
  }
  const answer = conformToZodSchema(AnswerHoldSchema, parsed);
  return answer.success ? { request: answer.data.request, response: answer.data.response, supplementalInput } : null;
}
