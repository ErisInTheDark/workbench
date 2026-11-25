/*
 * Exports:
 * - SIDEBAR_HOLD_IDLE_MS: how long a resting pointer over the sidebar keeps holding placement.
 * - sidebarPointerHold: whether a pointer holds sidebar placement now, and how long until that hold ends on its own.
 */

export const SIDEBAR_HOLD_IDLE_MS = 1_000;

/** A pointer over the sidebar holds placement while it has moved within the idle window; touches never hover. */
export function sidebarPointerHold(input: { inside: boolean; lastMoveAt: number | null; now: number }) {
  if (!input.inside || input.lastMoveAt === null) return { held: false, releaseInMs: null } as const;
  const remaining = SIDEBAR_HOLD_IDLE_MS - (input.now - input.lastMoveAt);
  return remaining > 0 ? { held: true, releaseInMs: remaining } as const : { held: false, releaseInMs: null } as const;
}
