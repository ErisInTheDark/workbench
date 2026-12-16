/*
 * Exports:
 * - WorkbenchQuestionnaireInputQuestion: loose questionnaire question accepted from model or wire input. Keywords: questionnaire, input, repair.
 * - repairQuestionnaireQuestion: fill missing question identity and clean options into the durable question shape; a reaction question takes the fixed reaction set.
 * - buildWorkbenchQuestionnaireRequest: assemble a durable questionnaire request, optionally about one permission subject, from loose input under shared presentation policy; only a request the agent waits on says it is paused.
 * - buildWorkbenchApprovalRequest: assemble the fixed approval decision request from shared approval vocabulary. Keywords: questionnaire, approval, request.
 */

import type {
  WorkbenchUserInputApprovalContext,
  WorkbenchUserInputOption,
  WorkbenchUserInputQuestion,
  WorkbenchUserInputRequest,
} from "../../types.ts";
import type { WorkbenchPermissionSubject } from "./thread-permission-subject.ts";
import { WorkbenchReactions } from "./thread-reactions.ts";
import { getQuestionnaireTitle } from "./thread-questionnaire-transcript.ts";
import {
  WORKBENCH_APPROVAL_ALLOW_ONCE_LABEL,
  WORKBENCH_APPROVAL_ALLOW_SESSION_LABEL,
  WORKBENCH_APPROVAL_DECISION_QUESTION_ID,
  WORKBENCH_APPROVAL_DECLINE_LABEL,
} from "./thread-user-input-requests.ts";

const QUESTIONNAIRE_SUBMIT_LABEL = "Submit";
const QUESTIONNAIRE_WAITING_SUMMARY = "The agent is paused until you provide a response.";
const QUESTIONNAIRE_FALLBACK_TITLE = "Questionnaire";

export type WorkbenchQuestionnaireInputQuestion = {
  allowOther?: boolean;
  header?: string | null;
  id?: string | null;
  isSecret?: boolean;
  options: readonly WorkbenchUserInputOption[] | null;
  question?: string | null;
  /** Its options are the fixed reaction set, whatever `options` says. */
  reaction?: boolean;
};

function normalizeQuestionId(value: string | null | undefined, index: number) {
  const sanitized = (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized || `question-${index + 1}`;
}

function repairQuestionOptions(options: readonly WorkbenchUserInputOption[] | null): WorkbenchUserInputOption[] {
  return (options ?? []).flatMap((option) => {
    const label = option.label.trim();
    return label ? [{ description: option.description.trim(), label }] : [];
  });
}

function createFallbackQuestion(): WorkbenchUserInputQuestion {
  return {
    allowOther: true,
    header: "Question 1",
    id: "question-1",
    isSecret: false,
    options: [],
    question: "How should the agent continue?",
  };
}

export function repairQuestionnaireQuestion(
  index: number,
  input: WorkbenchQuestionnaireInputQuestion,
): WorkbenchUserInputQuestion | null {
  const options = input.reaction ? WorkbenchReactions.options() : repairQuestionOptions(input.options);
  const header = input.header?.trim() ?? "";
  const questionText = input.question?.trim() ?? "";
  if (!header && !questionText && !input.reaction && !options.length) return null;
  return {
    allowOther: input.reaction ? true : input.allowOther ?? true,
    header,
    id: normalizeQuestionId(input.id, index),
    isSecret: input.reaction ? false : input.isSecret ?? false,
    options,
    question: questionText || header || `Question ${index + 1}`,
    ...(input.reaction ? { reaction: true as const } : {}),
  };
}

export function buildWorkbenchQuestionnaireRequest(input: {
  id: string;
  questions: readonly WorkbenchQuestionnaireInputQuestion[];
  permission?: WorkbenchPermissionSubject | undefined;
  /** The agent is blocked on the answer; only then may the request say it is paused. */
  waiting: boolean;
}): WorkbenchUserInputRequest {
  const questions = input.questions
    .map((question, index) => repairQuestionnaireQuestion(index, question))
    .filter((question): question is WorkbenchUserInputQuestion => question !== null);
  const repaired = questions.length ? questions : [createFallbackQuestion()];
  return {
    id: input.id,
    ...(input.permission ? { permission: input.permission } : {}),
    questions: repaired,
    submitLabel: QUESTIONNAIRE_SUBMIT_LABEL,
    summary: input.waiting && repaired.length > 1 ? QUESTIONNAIRE_WAITING_SUMMARY : "",
    title: getQuestionnaireTitle({ title: QUESTIONNAIRE_FALLBACK_TITLE, questions: repaired }),
  };
}

export function buildWorkbenchApprovalRequest(input: {
  actionLabel: string;
  allowSession?: boolean;
  approval?: WorkbenchUserInputApprovalContext;
  details: Array<string | null>;
  id: string;
  prompt: string;
  /** Extra accepting choices, offered between the allow options and Decline. */
  rememberOptions?: readonly WorkbenchUserInputOption[];
  summary?: string;
  title: string;
}): WorkbenchUserInputRequest {
  return {
    id: input.id,
    ...(input.approval ? { approval: input.approval } : {}),
    questions: [{
      allowOther: false,
      header: "Approval",
      id: WORKBENCH_APPROVAL_DECISION_QUESTION_ID,
      isSecret: false,
      options: [
        {
          description: `Approve this ${input.actionLabel} just for the current action.`,
          label: WORKBENCH_APPROVAL_ALLOW_ONCE_LABEL,
        },
        ...(input.allowSession ?? true ? [{
          description: `Approve this ${input.actionLabel} for the rest of the session.`,
          label: WORKBENCH_APPROVAL_ALLOW_SESSION_LABEL,
        }] : []),
        ...input.rememberOptions ?? [],
        {
          description: `Do not approve this ${input.actionLabel}.`,
          label: WORKBENCH_APPROVAL_DECLINE_LABEL,
        },
      ],
      question: [input.prompt, ...input.details.filter((value): value is string => Boolean(value?.trim()))].join("\n\n"),
    }],
    submitLabel: QUESTIONNAIRE_SUBMIT_LABEL,
    summary: input.summary ?? "",
    title: input.title,
  };
}
