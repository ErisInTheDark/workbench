/*
 * Exports:
 * - getQuestionnaireTitle: derive the full title from a sole question, including saved requests with stale titles. Keywords: questionnaire, title, single, recovery.
 * - normalizeQuestionnaireSummaryLabel: collapse whitespace for compact labels. Keywords: questionnaire, label, whitespace.
 * - truncateQuestionnaireSummaryLabel: bound compact labels without truncating the full title. Keywords: questionnaire, label, truncation.
 * - getSingleQuestionnaireSummaryLabel/getQuestionnaireTopicLabel: derive compact readable labels for questionnaire requests. Keywords: questionnaire, summary, label.
 * - getQuestionnairePromptText/getQuestionnaireAnswerMarkdown: convert questionnaire prompts and answers (reaction picks by label) into readable Markdown text.
 * - QuestionnaireTranscriptPair/buildQuestionnaireTranscriptPairs: prompt/answer transcript pairs for client rendering, a reaction
 *   question's picks apart from its note.
 */

import type {
  WorkbenchUserInputQuestion,
  WorkbenchUserInputRequest,
  WorkbenchUserInputResponse,
} from "../../types.ts";
import { WorkbenchReactions, type WorkbenchReactionId } from "./thread-reactions.ts";

export function getQuestionnaireTitle(request: {
  title: string;
  questions: readonly Pick<WorkbenchUserInputQuestion, "question">[];
}) {
  const questionText = request.questions[0]?.question.trim() ?? "";
  return (request.questions.length === 1 ? questionText : "")
    || request.title.trim();
}

export function normalizeQuestionnaireSummaryLabel(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

export function truncateQuestionnaireSummaryLabel(value: string) {
  const normalizedValue = normalizeQuestionnaireSummaryLabel(value);
  return normalizedValue.length > 80 ? `${normalizedValue.slice(0, 77).trimEnd()}...` : normalizedValue;
}

export function getSingleQuestionnaireSummaryLabel(request: WorkbenchUserInputRequest) {
  return truncateQuestionnaireSummaryLabel(
    getQuestionnaireTitle(request) || request.questions[0]?.question.trim() || "User input request",
  );
}

export function getQuestionnaireTopicLabel(question: WorkbenchUserInputQuestion, index: number) {
  const header = normalizeQuestionnaireSummaryLabel(question.header).replace(/[?.!:]+$/u, "");
  if (header) {
    return header.toLowerCase();
  }

  return truncateQuestionnaireSummaryLabel(question.question || `question ${index + 1}`).toLowerCase();
}

export function getQuestionnairePromptText(request: WorkbenchUserInputRequest, question: WorkbenchUserInputQuestion, index: number) {
  const questionText = question.question.trim();
  if (request.questions.length === 1) {
    const singleSummaryLabel = getSingleQuestionnaireSummaryLabel(request);
    if (questionText && singleSummaryLabel === truncateQuestionnaireSummaryLabel(questionText)) {
      return "";
    }
  }

  return questionText
    || normalizeQuestionnaireSummaryLabel(question.header)
    || `Question ${index + 1}`;
}

export function getQuestionnaireAnswerMarkdown(question: WorkbenchUserInputQuestion, response: WorkbenchUserInputResponse) {
  const answers = response.answers[question.id]?.answers
    .map((answer) => answer.trim())
    .filter(Boolean) ?? [];
  if (!answers.length) {
    return "";
  }
  if (question.reaction) {
    const { picked, note } = WorkbenchReactions.read(answers);
    return [picked.map(id => WorkbenchReactions.get(id).label).join(" · "), note].filter(Boolean).join("\n\n");
  }

  const optionDescriptionsByLabel = new Map(question.options.map((option) => [option.label, option.description.trim()]));
  return answers.map((answer) => {
    const description = optionDescriptionsByLabel.get(answer);
    if (typeof description === "string") {
      return description ? `### ${answer}\n\n${description}` : answer;
    }

    return answer;
  }).join("\n\n");
}

/** One answered question; a reaction question's picks come apart from its note, which is all its bubble holds. */
export interface QuestionnaireTranscriptPair {
  /** The whole answer, as copied. */
  answerMarkdown: string;
  promptText: string;
  reaction?: { picked: WorkbenchReactionId[]; note: string };
}

export function buildQuestionnaireTranscriptPairs(
  request: WorkbenchUserInputRequest, response: WorkbenchUserInputResponse | null,
): QuestionnaireTranscriptPair[] {
  if (!response) {
    return [];
  }

  return request.questions.flatMap((question, index) => {
    const answerMarkdown = getQuestionnaireAnswerMarkdown(question, response);
    if (!answerMarkdown) return [];
    const promptText = getQuestionnairePromptText(request, question, index);
    return [question.reaction
      ? { answerMarkdown, promptText, reaction: WorkbenchReactions.read(response.answers[question.id]?.answers ?? []) }
      : { answerMarkdown, promptText }];
  });
}
