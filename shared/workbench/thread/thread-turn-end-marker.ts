/*
 * Exports:
 * - WORKBENCH_TURN_END_MARKER: reserved marker Claude ends turns with, because its harness re-prompts after an empty final.
 * - stripWorkbenchTurnEndMarker: remove the reserved trailing marker from displayed agent text.
 * - isVisibleWorkbenchAgentMessageText: recognize agent text that is neither blank nor the reserved turn-end marker.
 * Import-free, so the Claude harness depends on nothing that core recovery rules change.
 */

export const WORKBENCH_TURN_END_MARKER = "<wb:end />";

export function stripWorkbenchTurnEndMarker(text: string): string {
  const trimmed = text.trimEnd();
  return trimmed.endsWith(WORKBENCH_TURN_END_MARKER)
    ? trimmed.slice(0, -WORKBENCH_TURN_END_MARKER.length).trimEnd()
    : text;
}

export function isVisibleWorkbenchAgentMessageText(text: string) {
  return Boolean(stripWorkbenchTurnEndMarker(text).trim());
}
