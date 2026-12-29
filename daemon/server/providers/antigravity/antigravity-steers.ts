/*
 * Exports:
 * - AntigravitySteerState: the queued steers agy has not read yet and whether a model reply is streaming.
 * - antigravitySteerQueued: queue a steer sent now, noting whether it must wait for the reply in flight.
 * - antigravitySteerBoundary: the steers one session update shows agy has read, and the state after it.
 */
import type { AcpSessionUpdate } from "./acp-protocol";

interface QueuedSteer<T> {
  steer: T;
  /** Sent while a reply streamed: agy finishes that reply before it reads the steer. */
  afterReply: boolean;
}

export interface AntigravitySteerState<T> {
  queued: QueuedSteer<T>[];
  replyOpen: boolean;
}

export function antigravitySteerQueued<T>(state: AntigravitySteerState<T>, steer: T): AntigravitySteerState<T> {
  return { ...state, queued: [...state.queued, { steer, afterReply: state.replyOpen }] };
}

/**
 * agy reads a queued prompt only when its next model step starts, and ends each reply with `usage_update` (t3code
 * AntigravityProtocol.ts `createAntigravityPromptSteerBoundary`); it announces no read. So a steer lands at the first text or
 * thought of a step begun after it, or at that step's `usage_update` when the step streams none.
 */
export function antigravitySteerBoundary<T>(state: AntigravitySteerState<T>, update: AcpSessionUpdate) {
  const streams = update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk";
  const ends = update.sessionUpdate === "usage_update";
  if (!streams && !ends) return { state, delivered: [] as T[] };
  const delivered = state.queued.filter(entry => !entry.afterReply).map(entry => entry.steer);
  const waiting = state.queued.filter(entry => entry.afterReply).map(entry => ({ ...entry, afterReply: !ends }));
  return { state: { queued: waiting, replyOpen: streams }, delivered };
}
