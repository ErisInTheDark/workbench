/*
 * Exports:
 * - getThreadComposerEnterAction: distinguish send, held compact-first send and alt-send (shift-mode) shortcuts from newline
 *   and composition input.
 * - getQuestionnaireEnterAction: distinguish a questionnaire's last-answer submit and held compact-first submit from other
 *   Enter input.
 * - ThreadComposerStopAction: what the composer's stop control can do.
 * - getThreadComposerStopControlState: derive the settle/snooze/stop action a click (or Shift-click) takes, every action
 *   available (its menu), visibility, and availability.
 */

export type ThreadComposerStopAction = "settle" | "snooze" | "stop";

/** `holdsToCompact`: the plain send would compact context first, so Enter must be held to confirm it instead. */
export function getThreadComposerEnterAction(input: {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  isComposing: boolean;
  isMobile: boolean;
  holdsToCompact?: boolean;
}): "send" | "compactHold" | "alt" | null {
  if (input.key !== "Enter" || input.isComposing || input.isMobile) return null;
  if (!input.shiftKey) return input.holdsToCompact ? "compactHold" : "send";
  return input.ctrlKey ? "alt" : null;
}

/** Modified Enter keeps its editing meaning; `holdsToCompact` as for the composer. */
export function getQuestionnaireEnterAction(input: {
  key: string;
  modified: boolean;
  isComposing: boolean;
  isMobile: boolean;
  holdsToCompact: boolean;
}): "submit" | "compactHold" | null {
  if (input.key !== "Enter" || input.modified || input.isComposing || input.isMobile) return null;
  return input.holdsToCompact ? "compactHold" : "submit";
}

export function getThreadComposerStopControlState ({
  hasPendingUserInputRequest,
  isActiveThread,
  isCommentMode,
  isStopping,
  canSnooze = false,
  canSettle = false,
  isApprovalBlocked = false,
  shiftKey = false,
  snoozed = false,
}: {
  hasPendingUserInputRequest: boolean;
  isActiveThread: boolean;
  isCommentMode: boolean;
  isStopping: boolean;
  canSnooze?: boolean;
  canSettle?: boolean;
  isApprovalBlocked?: boolean;
  shiftKey?: boolean;
  snoozed?: boolean;
}) {
  const canStop = isActiveThread || hasPendingUserInputRequest;
  const snoozeAvailable = canSnooze && !snoozed && !isApprovalBlocked;
  const settleAvailable = canSettle && !canStop && !isApprovalBlocked;
  const action: ThreadComposerStopAction = settleAvailable && (!shiftKey || !snoozeAvailable) ? "settle"
    : snoozeAvailable && (!shiftKey || !canStop) ? "snooze" : "stop";
  const actions = ([["settle", settleAvailable], ["snooze", snoozeAvailable], ["stop", canStop]] as const)
    .flatMap(([candidate, available]): ThreadComposerStopAction[] => available ? [candidate] : []);
  return {
    action,
    actions,
    disabled: (!canStop && !snoozeAvailable && !settleAvailable) || isStopping,
    visible: !isCommentMode && (canStop || snoozeAvailable || settleAvailable || isStopping),
  };
}
