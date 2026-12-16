/*
 * Exports:
 * - PRE_MODE_DENIAL: why a tool is refused before the thread's first mode.
 * - describeModeToolDenial/describeModeEditDenial: why the current mode refuses a tool or file edits.
 * - describeCompactionEditDenial: why an unrecovered compaction refuses edits.
 * - describeCompactingToolDenial: why a long wait or user MCP server call is refused while the thread compacts.
 * - describeCoordinationWaitDenial: why a subagent wait after a settle is refused until the coordination checklist is filed.
 * - describeQuestionnaireDenial: why a questionnaire is refused until the current mode's `asks` checklist is filed.
 * - describeTriageSettleDenial: why a settle is refused until the triage checklist is filed.
 * - describeRefillWaitDenial: why a subagent wait is refused until a declared refill checklist is filed.
 * - isWorkflowDenialText: whether tool output carries any of these refusals, including inside a wrapper's own failure text.
 */
import {
  COORDINATION_CHECKLIST, describeCompactionRecovery, PRE_MODE_TOOLS, QUESTIONNAIRE_TOOL, REFILL_CHECKLIST, SUBAGENT_WAIT_TOOL, THREAD_STATE_TOOL,
  TRIAGE_CHECKLIST,
} from "./workflow-modes.ts";

export const PRE_MODE_DENIAL = `No mode entered yet; only ${[...PRE_MODE_TOOLS].join(", ")} run. Enter a mode with ${THREAD_STATE_TOOL} first.`;

export function describeModeToolDenial(mode: string, toolName: string) {
  return `${mode} mode denies ${toolName}. Switch modes with ${THREAD_STATE_TOOL} first.`;
}

export function describeModeEditDenial(mode: string, what: "file edits" | "edits to Git-visible files", paths: readonly string[]) {
  return `${mode} mode denies ${what}: ${paths.join(", ")}. Switch modes with ${THREAD_STATE_TOOL}, or list process documents in processDocuments.`;
}

export function describeCompactionEditDenial(owed: readonly string[]) {
  return `Context was compacted; edits need ${describeCompactionRecovery(owed)} first.`;
}

export function describeCompactingToolDenial(toolName: string) {
  return `This thread is compacting, so ${toolName} is refused: long waits and user MCP server calls wait until it ends, and so do messages to you. Finish with compaction_finish.`;
}

export function describeCoordinationWaitDenial(ids: readonly string[]) {
  return `${SUBAGENT_WAIT_TOOL} needs the ${COORDINATION_CHECKLIST} checklist (${ids.join(", ")}) filed after your latest settle. File it with ${THREAD_STATE_TOOL} first.`;
}

export function describeQuestionnaireDenial(mode: string, checklist: string, ids: readonly string[]) {
  return `${QUESTIONNAIRE_TOOL} needs the ${checklist} checklist (${ids.join(", ")}) filed after your previous questionnaire in ${mode} mode. File it with ${THREAD_STATE_TOOL} first.`;
}

export function describeTriageSettleDenial(toolName: string, ids: readonly string[]) {
  return `${toolName} needs the ${TRIAGE_CHECKLIST} checklist (${ids.join(", ")}) filed after your previous settle: one row per finding of each child you settle. File it with ${THREAD_STATE_TOOL} first.`;
}

export function describeRefillWaitDenial(ids: readonly string[]) {
  return `${SUBAGENT_WAIT_TOOL} needs the ${REFILL_CHECKLIST} checklist (${ids.join(", ")}) filed after your previous wait. File it with ${THREAD_STATE_TOOL} first.`;
}

const DENIAL_PATTERNS = [
  /(?:^|[\s:])[^\s:]+ mode denies \S/u,
  /No mode entered yet; only \S/u,
  /Context was compacted; edits need \S/u,
  /This thread is compacting, so \S+ is refused/u,
  /needs the \S+ checklist \([^)]*\) filed after your (?:latest settle|previous questionnaire|previous settle|previous wait)/u,
];

export function isWorkflowDenialText(text: string) {
  return DENIAL_PATTERNS.some(pattern => pattern.test(text));
}
