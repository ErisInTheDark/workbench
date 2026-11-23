/* No exports. Protect that editing an undelivered answer restores a draft that submits the same answers. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { questionnaireDraftResponse, questionnaireResponseDraft } from "./questionnaire-draft-response";

const request = {
  questions: [
    { id: "route", header: "", question: "", allowOther: true, isSecret: false, options: [{ label: "approve", description: "" }, { label: "revise", description: "" }] },
    { id: "notes", header: "", question: "", allowOther: true, isSecret: false, options: [] },
    { id: "skipped", header: "", question: "", allowOther: true, isSecret: false, options: [{ label: "yes", description: "" }] },
  ],
};

test("a restored draft submits the answers it was restored from", () => {
  const response = { answers: { route: { answers: ["approve", "but use /review"] }, notes: { answers: ["ship it"] }, skipped: { answers: [] } } };
  const draft = questionnaireResponseDraft(request, response, 5);
  assert.deepEqual(questionnaireDraftResponse(request, draft), response);
});

test("questions the response never answered restore empty", () => {
  const draft = questionnaireResponseDraft(request, { answers: { route: { answers: ["revise"] } } }, 5);
  assert.deepEqual(questionnaireDraftResponse(request, draft).answers, {
    route: { answers: ["revise"] }, notes: { answers: [] }, skipped: { answers: [] },
  });
});
