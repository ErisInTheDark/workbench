/*
 * Exports:
 * - COMPACTION_EDGE_HEADROOM_TOKENS: room kept below the model's full window for the compaction itself.
 * - COMPACTION_NOTICE_DISTANCE/COMPACTION_WARNING_DISTANCE/COMPACTION_WARNING_STEP_TOKENS: where the notice and warnings start, and their pace.
 * - COMPACTION_KEPT_RESULT_TOKENS: past the notice, the largest single result an agent receives whole.
 * - CompactionPressure/readCompactionPressure: whether one model step's context needs nothing, a notice, a warning, or a forced compaction.
 * - CompactionWindow/readCompactionWindow: a thread's hard window edge and its selected window, from its model and selection.
 * - COMPACTION_NARRATIVE_PAGES: recall page caps for the default and an agent-chosen narrative start.
 * - COMPACTION_INCLUDED_RESULT_CHARACTERS: total verbatim tool result text one handoff may carry.
 * - COMPACTION_TOOL_TIMEOUT_MS/compactionShellTimeoutMs/COMPACTION_TOOL_STOP_TEXT: how long a compacting thread's tools and shells may run,
 *   and what a stopped tool tells its agent.
 * - ContextCompactionHandoffSchema/ContextCompactionHandoff: the handoff a completed compaction delivers to its fresh native session.
 * - COMPACTION_HANDOFF_SECTIONS/CompactionHandoffSection/wrapCompactionHandoffSection: the named sections a handoff's slots fill.
 * - CompactionHandoffPart/CompactionHandoffBlock/wrapCompactionResult/splitCompactionHandoff: one included tool result in handoff text,
 *   and handoff text split into prose, sections and included results for display.
 * - wrapCompactionHandoff/wrapCompactionReminder: reserved wrappers around instruction-rendered handoff and reminder text.
 * - wrapCompactionRecovery/isRecoveredCompactionHandoff: the handoff Workbench builds itself when the provider's cache went cold, whose
 *   fresh session recovers context instead of receiving an agent-written handoff, and recognising it.
 * - createCompactionRequestInput/createCompactionContinueInput: hidden openings of a compaction turn and of a continuation turn.
 * - isWorkbenchCompactionRequestInput/isWorkbenchCompactionContinueInput: recognise those hidden openings.
 */
import { z } from "workbench-shared/schema";
import type { WorkbenchModelOption } from "../provider/provider-model.ts";
import type { UserInput } from "./workbench-thread-items.ts";
import { defineTagWrapper } from "./tag-wrapper.ts";

/** Room the compaction itself needs below the full window: one step's overshoot plus the compaction work, each about 12k at p99. */
export const COMPACTION_EDGE_HEADROOM_TOKENS = 30_000;
/** How far below the edge the notice and the warnings start: a share of the edge held inside a band. */
export const COMPACTION_NOTICE_DISTANCE = { share: 0.1, minTokens: 50_000, maxTokens: 100_000 } as const;
export const COMPACTION_WARNING_DISTANCE = { share: 0.05, minTokens: 30_000, maxTokens: 50_000 } as const;
export const COMPACTION_WARNING_STEP_TOKENS = 10_000;
/** Past the notice, a single result larger than this reaches the agent cut short. */
export const COMPACTION_KEPT_RESULT_TOKENS = 10_000;

export type CompactionWindow = { fullTokens: number; selectedTokens: number | null };
/** `mark` is 0 for the notice and counts warning steps after it, so each mark is told once. */
export type CompactionPressure =
  | { kind: "none" }
  | { kind: "force" }
  | { kind: "notice" | "warning"; mark: number; usedTokens: number; leftTokens: number; edgeTokens: number };

function distance(edge: number, band: typeof COMPACTION_NOTICE_DISTANCE | typeof COMPACTION_WARNING_DISTANCE) {
  return Math.min(band.maxTokens, Math.max(band.minTokens, Math.round(edge * band.share)));
}

/** Workbench compacts by force at the selected window, kept clear of the full window's edge; notice and warnings come before it. */
export function readCompactionPressure(contextTokens: number, window: CompactionWindow): CompactionPressure {
  if (!Number.isFinite(contextTokens) || window.fullTokens <= 0) return { kind: "none" };
  const edge = Math.min(window.selectedTokens ?? window.fullTokens, window.fullTokens - COMPACTION_EDGE_HEADROOM_TOKENS);
  if (contextTokens >= edge) return { kind: "force" };
  const warningAt = edge - distance(edge, COMPACTION_WARNING_DISTANCE);
  const noticeAt = edge - distance(edge, COMPACTION_NOTICE_DISTANCE);
  if (contextTokens < noticeAt) return { kind: "none" };
  const told = { usedTokens: contextTokens, leftTokens: edge - contextTokens, edgeTokens: edge };
  if (contextTokens < warningAt) return { kind: "notice", mark: 0, ...told };
  return { kind: "warning", mark: 1 + Math.floor((contextTokens - warningAt) / COMPACTION_WARNING_STEP_TOKENS), ...told };
}

/**
 * The window a thread compacts within: the model's largest as the hard edge, and the selection (else the model's default) as where
 * Workbench compacts it. Null when the model's largest window is unknown.
 */
export function readCompactionWindow(
  model: Pick<WorkbenchModelOption, "maxContextWindowTokens" | "contextWindow">, selectedTokens: number | null,
): CompactionWindow | null {
  if (!model.maxContextWindowTokens) return null;
  return { fullTokens: model.maxContextWindowTokens, selectedTokens: selectedTokens ?? model.contextWindow?.defaultTokens ?? null };
}

export const COMPACTION_NARRATIVE_PAGES = { default: 5, explicit: 10 } as const;
export const COMPACTION_INCLUDED_RESULT_CHARACTERS = 40_000;
/** A compacting thread's tools stop after `default`; a shell's own timeout may stretch that to `max`. */
export const COMPACTION_TOOL_TIMEOUT_MS = { default: 5_000, max: 30_000 } as const;

export function compactionShellTimeoutMs(requested: number | undefined) {
  return Math.min(requested ?? COMPACTION_TOOL_TIMEOUT_MS.default, COMPACTION_TOOL_TIMEOUT_MS.max);
}

export const COMPACTION_TOOL_STOP_TEXT = `Stopped after ${COMPACTION_TOOL_TIMEOUT_MS.default / 1_000} s: tools run at most ${
  COMPACTION_TOOL_TIMEOUT_MS.default / 1_000} s while compacting (shell up to ${COMPACTION_TOOL_TIMEOUT_MS.max / 1_000} s via timeout_ms).`;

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
const SECTION_WRAPPER = defineTagWrapper("wb:handoff-section", { attributes: ["name"] });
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

export const COMPACTION_HANDOFF_SECTIONS = ["narrative", "results", "notes", "state"] as const;
export type CompactionHandoffSection = typeof COMPACTION_HANDOFF_SECTIONS[number];

/** One filled handoff slot, named so readers and displays tell sections apart without parsing headings the notes may also use. */
export function wrapCompactionHandoffSection(name: CompactionHandoffSection, body: string) {
  return SECTION_WRAPPER.wrap(body.trim() || "(none)", { name });
}

export type CompactionHandoffPart = { kind: "text"; text: string } | { kind: "result"; itemId: string; text: string };
export type CompactionHandoffBlock = CompactionHandoffPart | { kind: "section"; name: CompactionHandoffSection; parts: CompactionHandoffPart[] };

// Instruction templates may place blocks mid-line, so they are found anywhere, not only at line starts.
const RESULT_BLOCK = /<wb:tool-result id="[^"\n]*">\n[\s\S]*?\n<\/wb:tool-result>/gu;
const SECTION_BLOCK = /<wb:handoff-section name="[^"\n]*">\n[\s\S]*?\n<\/wb:handoff-section>/gu;

function splitBlocks<T>(body: string, pattern: RegExp, read: (block: string) => T | null, text: (slice: string) => T[]) {
  const blocks: T[] = [];
  let cursor = 0;
  for (const match of body.matchAll(pattern)) {
    const block = read(match[0]);
    if (!block || match.index === undefined) continue;
    if (match.index > cursor) blocks.push(...text(body.slice(cursor, match.index)));
    blocks.push(block);
    cursor = match.index + match[0].length;
  }
  if (cursor < body.length) blocks.push(...text(body.slice(cursor)));
  return blocks;
}

function splitResults(body: string): CompactionHandoffPart[] {
  return splitBlocks<CompactionHandoffPart>(body, RESULT_BLOCK, block => {
    const result = RESULT_WRAPPER.read(block);
    return result ? { kind: "result", itemId: result.attributes.id, text: result.body } : null;
  }, slice => slice.trim() ? [{ kind: "text", text: slice }] : []);
}

/** Handoff text as prose, named sections and included results, in order; handoffs from before sections are prose and results. */
export function splitCompactionHandoff(text: string): CompactionHandoffBlock[] {
  const body = RECOVERY_WRAPPER.read(text)?.body ?? HANDOFF_WRAPPER.unwrap(text);
  return splitBlocks<CompactionHandoffBlock>(body, SECTION_BLOCK, block => {
    const section = SECTION_WRAPPER.read(block);
    const name = COMPACTION_HANDOFF_SECTIONS.find(candidate => candidate === section?.attributes.name);
    return section && name ? { kind: "section", name, parts: splitResults(section.body) } : null;
  }, splitResults);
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
