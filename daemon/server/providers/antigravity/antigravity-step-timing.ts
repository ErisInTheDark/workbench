/*
 * Exports:
 * - AntigravityStepTiming: when agy last updated and the pause before its current step, if one has begun.
 * - AntigravityStepPause: the span agy spent between its last update and a step's first output.
 * - antigravityStepTimingStart: timing for a turn begun at a moment, before any update.
 * - antigravityStepTiming: advance timing by one session update, returning the step's pause at its reply end.
 */
import type { AcpSessionUpdate } from "./acp-protocol";

export interface AntigravityStepPause {
  from: number;
  to: number;
}

export interface AntigravityStepTiming {
  lastUpdateAt: number;
  /** The pause before the step under way, set at its first output; null until a step begins after a reply end. */
  pause: AntigravityStepPause | null;
}

export function antigravityStepTimingStart(startedAt: number): AntigravityStepTiming {
  return { lastUpdateAt: startedAt, pause: null };
}

/**
 * Each agy reply ends with `usage_update`, its tools reporting after it; the next step's first text, thought or tool call
 * starts its output. agy announces no compaction, so a compaction it ran shows as this pause between steps.
 */
export function antigravityStepTiming(state: AntigravityStepTiming, update: AcpSessionUpdate, now: number) {
  if (update.sessionUpdate === "usage_update") {
    return { state: { lastUpdateAt: now, pause: null }, window: state.pause ?? { from: state.lastUpdateAt, to: now } };
  }
  const outputs = update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk"
    || update.sessionUpdate === "tool_call";
  const pause = state.pause ?? (outputs ? { from: state.lastUpdateAt, to: now } : null);
  return { state: { lastUpdateAt: now, pause }, window: null };
}
