/*
 * Exports:
 * - WORKBENCH_APPROVAL_DECISION_QUESTION_ID: stable approval decision question id. Keywords: questionnaire, approval, decision.
 * - WORKBENCH_APPROVAL_ALLOW_ONCE_LABEL/WORKBENCH_APPROVAL_ALLOW_SESSION_LABEL/WORKBENCH_APPROVAL_DECLINE_LABEL: shared approval option vocabulary. Keywords: questionnaire, approval, labels.
 * - WORKBENCH_APPROVAL_NOTE_TAG_WRAPPER: UI-hidden accepted/declined context around custom approval notes. Keywords: approval, note, tag, wrapper.
 * - isWorkbenchApprovalDecisionQuestion: detect Workbench approval option questions. Keywords: questionnaire, approval, options.
 * - isWorkbenchApprovalRequest: detect fixed-option Workbench approval requests. Keywords: questionnaire, approval, guard.
 * - isWorkbenchPermissionRequest: detect permission questionnaires (MCP and network grants).
 * - isWorkbenchUserDecisionRequest: whether only the user may answer a request (an approval or permission); a subagent's go to its parent to forward or deny.
 * - hasWorkbenchApprovalDecisionSelection: confirm an approval response chose an approval option. Keywords: questionnaire, approval, validation.
 * - getWorkbenchApprovalSupplementalSteerText: extract custom approval text that should be sent as steer. Keywords: questionnaire, approval, custom text, steer.
 */

import type {
  WorkbenchUserInputQuestion,
  WorkbenchUserInputRequest,
  WorkbenchUserInputResponse,
} from "../../types.ts";
import { defineTagWrapper } from "./tag-wrapper.ts";

export const WORKBENCH_APPROVAL_DECISION_QUESTION_ID = "decision";
export const WORKBENCH_APPROVAL_NOTE_TAG_WRAPPER = defineTagWrapper("wb:run-outside-sandbox:note", {
  attributes: ["type"] as const,
});

export const WORKBENCH_APPROVAL_ALLOW_ONCE_LABEL = "Allow once";
export const WORKBENCH_APPROVAL_ALLOW_SESSION_LABEL = "Allow for session";
export const WORKBENCH_APPROVAL_DECLINE_LABEL = "Decline";

const WORKBENCH_APPROVAL_ACCEPT_LABELS = new Set([
  WORKBENCH_APPROVAL_ALLOW_ONCE_LABEL,
  WORKBENCH_APPROVAL_ALLOW_SESSION_LABEL,
]);
const WORKBENCH_APPROVAL_OPTION_LABELS = new Set([
  ...WORKBENCH_APPROVAL_ACCEPT_LABELS,
  WORKBENCH_APPROVAL_DECLINE_LABEL,
]);

function isWorkbenchApprovalOptionLabel(value: string) {
  return WORKBENCH_APPROVAL_OPTION_LABELS.has(value);
}

function getAnswerValues(
  response: WorkbenchUserInputResponse,
  questionId: string,
) {
  return response.answers[questionId]?.answers ?? [];
}

function getCustomAnswerValues(
  question: WorkbenchUserInputQuestion,
  response: WorkbenchUserInputResponse,
) {
  const optionLabels = new Set(question.options.map((option) => option.label));
  return getAnswerValues(response, question.id)
    .map((answer) => answer.trim())
    .filter((answer) => answer && !optionLabels.has(answer));
}

export function isWorkbenchApprovalDecisionQuestion(question: WorkbenchUserInputQuestion) {
  return question.id === WORKBENCH_APPROVAL_DECISION_QUESTION_ID
    && question.options.some((option) => isWorkbenchApprovalOptionLabel(option.label));
}

export function isWorkbenchApprovalRequest(request: WorkbenchUserInputRequest) {
  return request.questions.some(isWorkbenchApprovalDecisionQuestion);
}

export function isWorkbenchPermissionRequest(request: WorkbenchUserInputRequest) {
  return request.permission !== undefined;
}

export function isWorkbenchUserDecisionRequest(request: WorkbenchUserInputRequest) {
  return isWorkbenchApprovalRequest(request) || isWorkbenchPermissionRequest(request);
}

export function hasWorkbenchApprovalDecisionSelection(
  request: WorkbenchUserInputRequest,
  response: WorkbenchUserInputResponse,
) {
  return readOfferedApprovalDecision(request, response) !== null;
}

function readOfferedApprovalDecision(request: WorkbenchUserInputRequest, response: WorkbenchUserInputResponse) {
  const selections = request.questions.filter(isWorkbenchApprovalDecisionQuestion).flatMap(question => {
    const labels = new Set(question.options.map(option => option.label));
    return getAnswerValues(response, question.id).filter(answer => labels.has(answer));
  });
  return selections.length === 1 ? selections[0]! : null;
}

export function getWorkbenchApprovalSupplementalSteerText(
  request: WorkbenchUserInputRequest,
  response: WorkbenchUserInputResponse,
) {
  if (!isWorkbenchApprovalRequest(request)) {
    return null;
  }

  const customAnswers = request.questions.flatMap((question) => getCustomAnswerValues(question, response));
  if (!customAnswers.length) return null;
  const decision = readOfferedApprovalDecision(request, response);
  const type = decision === WORKBENCH_APPROVAL_DECLINE_LABEL
    ? "declined"
    : decision !== null
      ? "accepted"
      : null;
  return type
    ? WORKBENCH_APPROVAL_NOTE_TAG_WRAPPER.wrap(customAnswers.join("\n\n"), { type })
    : null;
}
