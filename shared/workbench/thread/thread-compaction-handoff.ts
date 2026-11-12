/*
 * Exports:
 * - COMPACTION_NOTICE_HEADROOM_TOKENS/COMPACTION_FORCE_HEADROOM_TOKENS: context headroom below the model's full window.
 * - CompactionPressure/readCompactionPressure: whether one model step's context needs nothing, a compaction reminder, or a forced compaction.
 * - COMPACTION_NARRATIVE_PAGES: recall page caps for the default and an agent-chosen narrative start.
 * - COMPACTION_INCLUDED_RESULT_CHARACTERS: total verbatim tool result text one handoff may carry.
 * - ContextCompactionHandoffSchema/ContextCompactionHandoff: the handoff a completed compaction delivers to its fresh native session.
 * - CompactionHandoffPart/wrapCompactionResult/splitCompactionHandoff: one included tool result in handoff text, and handoff text split
 *   into prose and included results for display.
 * - wrapCompactionHandoff/wrapCompactionReminder: reserved wrappers around instruction-rendered handoff and reminder text.
 * - wrapCompactionRecovery/isRecoveredCompactionHandoff: the handoff Workbench builds itself when the provider's cache went cold, whose
 *   fresh session recovers context instead of receiving an agent-written handoff, and recognising it.
 * - createCompactionRequestInput/createCompactionContinueInput: hidden openings of a compaction turn and of a continuation turn.
 * - isWorkbenchCompactionRequestInput/isWorkbenchCompactionContinueInput: recognise those hidden openings.
 */
import { z } from "zod";
import type { UserInput } from "./workbench-thread-items.ts";
import { defineTagWrapper } from "./tag-wrapper.ts";

export const COMPACTION_NOTICE_HEADROOM_TOKENS = 100_000;
export const COMPACTION_FORCE_HEADROOM_TOKENS = 50_000;

export type CompactionPressure = "none" | "notice" | "force";

/** Reminders start at the lower of the selected window and 100k below the full window; 50k below it Workbench compacts by force. */
export function readCompactionPressure(contextTokens: number, window: { fullTokens: number; selectedTokens: number | null }): CompactionPressure {
  if (!Number.isFinite(contextTokens) || window.fullTokens <= 0) return "none";
  const forceAt = window.fullTokens - COMPACTION_FORCE_HEADROOM_TOKENS;
  const noticeAt = Math.min(window.fullTokens - COMPACTION_NOTICE_HEADROOM_TOKENS, window.selectedTokens ?? window.fullTokens);
  if (contextTokens >= forceAt) return "force";
  return contextTokens >= noticeAt ? "notice" : "none";
}

export const COMPACTION_NARRATIVE_PAGES = { default: 5, explicit: 10 } as const;
export const COMPACTION_INCLUDED_RESULT_CHARACTERS = 40_000;

export const ContextCompactionHandoffSchema = z.object({
  /** The recall reference the agent chose to start from; null when the default start applied. */
  narrativeFrom: z.string().nullable(),
  /** Exactly what the fresh session receives. */
  text: z.string(),
});
export type ContextCompactionHandoff = z.infer<typeof ContextCompactionHandoffSchema>;

const HANDOFF_WRAPPER = defineTagWrapper("wb:compaction-handoff", { attributes: [] });
const RECOVERY_WRAPPER = defineTagWrapper("wb:compaction-recovery", { attributes: [] });
const RESULT_WRAPPER = defineTagWrapper("wb:tool-result", { attributes: ["id"] });
const REMINDER_WRAPPER = defineTagWrapper("wb:compaction-reminder", { attributes: [] });
const REQUEST_WRAPPER = defineTagWrapper("wb:compaction-request", { attributes: [] });
const CONTINUE_WRAPPER = defineTagWrapper("wb:compaction-continue", { attributes: [] });

export function wrapCompactionHandoff(body: string) {
  return HANDOFF_WRAPPER.wrap(body.trim(), {});
}

export function wrapCompactionRecovery(body: string) {
  return RECOVERY_WRAPPER.wrap(body.trim(), {});
}

export function isRecoveredCompactionHandoff(text: string) {
  return RECOVERY_WRAPPER.read(text) !== null;
}

export function wrapCompactionResult(itemId: string, text: string) {
  return RESULT_WRAPPER.wrap(text.trim(), { id: itemId });
}

export type CompactionHandoffPart = { kind: "text"; text: string } | { kind: "result"; itemId: string; text: string };

// Instruction templates may place results mid-line, so blocks are found anywhere, not only at line starts.
const RESULT_BLOCK = /<wb:tool-result id="[^"\n]*">\n[\s\S]*?\n<\/wb:tool-result>/gu;

/** Handoff text as prose and included results, in order; the parts join back to the handoff body. */
export function splitCompactionHandoff(text: string): CompactionHandoffPart[] {
  const body = RECOVERY_WRAPPER.read(text)?.body ?? HANDOFF_WRAPPER.unwrap(text);
  const parts: CompactionHandoffPart[] = [];
  let cursor = 0;
  for (const match of body.matchAll(RESULT_BLOCK)) {
    const result = RESULT_WRAPPER.read(match[0]);
    if (!result || match.index === undefined) continue;
    if (match.index > cursor) parts.push({ kind: "text", text: body.slice(cursor, match.index) });
    parts.push({ kind: "result", itemId: result.attributes.id, text: result.body });
    cursor = match.index + match[0].length;
  }
  if (cursor < body.length) parts.push({ kind: "text", text: body.slice(cursor) });
  return parts.filter(part => part.kind === "result" || part.text.trim());
}

export function wrapCompactionReminder(body: string) {
  return REMINDER_WRAPPER.wrap(body.trim(), {});
}

function hiddenInput(text: string): UserInput[] {
  return [{ type: "text", text, text_elements: [] }];
}

export function createCompactionRequestInput(body: string): UserInput[] {
  return hiddenInput(REQUEST_WRAPPER.wrap(body.trim(), {}));
}

export function createCompactionContinueInput(body: string): UserInput[] {
  return hiddenInput(CONTINUE_WRAPPER.wrap(body.trim(), {}));
}

function isOnly(input: readonly UserInput[], wrapper: typeof REQUEST_WRAPPER) {
  return input.length === 1 && input[0]?.type === "text" && wrapper.read(input[0].text) !== null;
}

export function isWorkbenchCompactionRequestInput(input: readonly UserInput[]) {
  return isOnly(input, REQUEST_WRAPPER);
}

export function isWorkbenchCompactionContinueInput(input: readonly UserInput[]) {
  return isOnly(input, CONTINUE_WRAPPER);
}
