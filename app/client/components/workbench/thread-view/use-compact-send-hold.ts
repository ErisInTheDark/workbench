/*
 * Exports:
 * - COMPACT_SEND_HOLD_MS: how long Enter must be held, at the normal confirm mode, before releasing it sends a
 *   compact-first message.
 * - useCompactSendHoldMs: that hold's length under the confirm mode.
 * - default useCompactSendHold: track an Enter hold that confirms a compact-first send or answer, reporting when it holds;
 *   in modifier mode, count refused plain Enters and give its send button the matching modifier confirmation.
 */
"use client";

import { useCallback, useContext, useEffect, useRef, useState } from "react";

import { HoldConfirmModeContext, holdConfirmDurationMs } from "../../ui/hold-confirm-mode";

export const COMPACT_SEND_HOLD_MS = 1_000;

export function useCompactSendHoldMs() {
  return holdConfirmDurationMs(useContext(HoldConfirmModeContext), COMPACT_SEND_HOLD_MS);
}

/**
 * Key event timestamps decide completion, so progress bars drawn from `holding` or `onHoldingChange` stay visual only.
 * The hold cancels once it is no longer `armed` (shift skips compaction, input empties, compaction stops being due) and on
 * unmount. `sendButton` spreads onto the send button: while armed in modifier mode it needs the same modifier click and
 * wiggles its diamond on each refused Enter.
 */
export default function useCompactSendHold(armed: boolean, onHoldingChange?: (holding: boolean) => void) {
  const mode = useContext(HoldConfirmModeContext);
  const durationMs = useCompactSendHoldMs();
  const startedAtRef = useRef<number | null>(null);
  const [holding, setHolding] = useState(false);
  const [nudges, setNudges] = useState(0);

  const cancel = useCallback(() => {
    if (startedAtRef.current === null) return;
    startedAtRef.current = null;
    setHolding(false);
    onHoldingChange?.(false);
  }, [onHoldingChange]);

  useEffect(() => {
    if (!armed) cancel();
  }, [armed, cancel]);
  useEffect(() => cancel, [cancel]);

  const begin = (timeStamp: number) => {
    if (!armed || startedAtRef.current !== null) return;
    startedAtRef.current = timeStamp;
    setHolding(true);
    onHoldingChange?.(true);
  };

  /** Ends the hold; true when it was held long enough to send. */
  const release = (timeStamp: number) => {
    const startedAt = startedAtRef.current;
    if (startedAt === null) return false;
    cancel();
    return timeStamp - startedAt >= durationMs;
  };

  const modifierConfirms = mode === "modifier";
  const nudge = () => setNudges(count => count + 1);
  const sendButton = armed && modifierConfirms ? { holdToConfirmMs: durationMs, remoteConfirm: { nudges } } : {};

  return { begin, cancel, durationMs, holding, modifierConfirms, nudge, release, sendButton };
}
