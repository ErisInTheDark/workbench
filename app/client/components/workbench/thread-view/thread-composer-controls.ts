/*
 * Exports:
 * - getThreadComposerEnterAction: distinguish send, held or modifier-confirmed compact-first send, its refused plain Enter,
 *   and alt-send (shift-mode) shortcuts from newline and composition input.
 * - getQuestionnaireEnterAction: distinguish a questionnaire's last-answer submit, held or modifier-confirmed compact-first
 *   submit and its refused plain Enter from other Enter input.
 * - ThreadComposerStopAction: what the composer's stop control can do.
 * - getThreadComposerStopControlState: derive the settle/snooze/stop action a click (or Shift-click) takes, every action
 *   available (its menu), visibility, and availability.
 */

export type ThreadComposerStopAction = "settle" | "snooze" | "stop";

/**
 * `holdsToCompact`: the plain send would compact context first, so Enter must be held to confirm it instead, or, when
 * `modifierConfirms`, pressed with the confirm `modifier`; a plain Enter then nudges.
 */
export function getThreadComposerEnterAction(input: {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  modifier: boolean;
  isComposing: boolean;
  isMobile: boolean;
  holdsToCompact?: boolean;
  modifierConfirms?: boolean;
}): "send" | "compactHold" | "nudge" | "alt" | null {
  if (input.key !== "Enter" || input.isComposing || input.isMobile) return null;
  if (input.shiftKey) return input.ctrlKey ? "alt" : null;
  if (!input.holdsToCompact) return "send";
  if (!input.modifierConfirms) return "compactHold";
  return input.modifier ? "send" : "nudge";
}

/**
 * `modified`: Shift, Alt or a modifier other than the confirm `modifier`; modified Enter keeps its editing meaning, and
 * so does the confirm modifier unless it confirms a compact-first submit. Otherwise as for the composer.
 */
export function getQuestionnaireEnterAction(input: {
  key: string;
  modified: boolean;
  modifier: boolean;
  isComposing: boolean;
  isMobile: boolean;
  holdsToCompact: boolean;
  modifierConfirms: boolean;
}): "submit" | "compactHold" | "nudge" | null {
  if (input.key !== "Enter" || input.modified || input.isComposing || input.isMobile) return null;
  const confirmsByModifier = input.holdsToCompact && input.modifierConfirms;
  if (input.modifier) return confirmsByModifier ? "submit" : null;
  return confirmsByModifier ? "nudge" : input.holdsToCompact ? "compactHold" : "submit";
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
