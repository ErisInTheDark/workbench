/*
 * Exports:
 * - questionnaireDraftResponse: the answers a questionnaire draft submits, question by question.
 * - questionnaireResponseDraft: the draft that submits an earlier response again, for editing an undelivered answer.
 */
import type {
  WorkbenchQuestionnaireDraft, WorkbenchUserInputRequest, WorkbenchUserInputResponse,
} from "workbench-shared/types";

type DraftValues = Pick<WorkbenchQuestionnaireDraft, "customValues" | "selectedValues">;

/** Chosen options first, then the typed answer. */
export function questionnaireDraftResponse(request: Pick<WorkbenchUserInputRequest, "questions">, draft: DraftValues): WorkbenchUserInputResponse {
  return {
    answers: Object.fromEntries(request.questions.map(question => {
      const customValue = draft.customValues[question.id]?.trim();
      return [question.id, { answers: [...draft.selectedValues[question.id] ?? [], ...(customValue ? [customValue] : [])] }];
    })),
  };
}

/** Answers matching an option label select it; the rest become the typed answer. */
export function questionnaireResponseDraft(
  request: Pick<WorkbenchUserInputRequest, "questions">, response: WorkbenchUserInputResponse, updatedAt: number,
): WorkbenchQuestionnaireDraft {
  const selectedValues: Record<string, string[]> = {};
  const customValues: Record<string, string> = {};
  for (const question of request.questions) {
    const answers = response.answers[question.id]?.answers ?? [];
    const labels = new Set(question.options.map(option => option.label));
    const selected = answers.filter(answer => labels.has(answer));
    const typed = answers.filter(answer => !labels.has(answer)).join("\n\n");
    if (selected.length) selectedValues[question.id] = selected;
    if (typed) customValues[question.id] = typed;
  }
  return { attachments: [], customValues, selectedValues, updatedAt };
}
