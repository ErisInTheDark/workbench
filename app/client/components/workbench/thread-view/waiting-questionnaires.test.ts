/* No production exports. Tests protect which questionnaires the status row shows as open, kept or pinned, and what a kept answer sends. */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchQuestionnaireDraft } from "workbench-shared/types";
import type { WorkbenchBackgroundQuestionnaire } from "workbench-shared/workbench/thread/thread-state";
import { buildWorkbenchQuestionnaireRequest } from "workbench-shared/workbench/thread/thread-questionnaire-request";
import {
  keptQuestionnaireMessage, keptQuestionnaireTodo, sortWaitingQuestionnaires, splitPinnedQuestionnaire,
} from "./waiting-questionnaires";

const questions = [
  { id: "db", header: "Database", question: "Which database?", options: [{ label: "Postgres", description: "" }] },
  { id: "notes", header: "Notes", question: "Anything else?", options: [] },
];
const source = { askedAfterItemId: "lead-in", questions };
const asked = (requestKey: string, waiting = false): WorkbenchBackgroundQuestionnaire => ({
  id: 1, requestKey, request: buildWorkbenchQuestionnaireRequest({ id: requestKey, questions }), askedAfterItemId: "lead-in", createdAt: 1, waiting,
});
const draft = (values: Partial<WorkbenchQuestionnaireDraft>): WorkbenchQuestionnaireDraft => ({
  attachments: [], customValues: {}, selectedValues: {}, source, updatedAt: 1, ...values,
});
const none = new Set<string>();

test("a draft is kept only once its questionnaire is gone, and only for typed words or attachments", () => {
  const sorted = sortWaitingQuestionnaires({
    background: [asked("open")],
    pendingRequestKey: null,
    submitted: none,
    drafts: [
      { requestKey: "open", value: draft({ customValues: { notes: "still open" } }) },
      { requestKey: "typed", value: draft({ customValues: { notes: "use WAL" } }) },
      { requestKey: "image", value: draft({ attachments: [{ id: "a", url: "data:image/png;base64,AA==" }] }) },
      { requestKey: "picked", value: draft({ selectedValues: { db: ["Postgres"] }, customValues: { notes: "  " } }) },
      { requestKey: "composer", value: draft({ source: null, customValues: { notes: "not a status-row draft" } }) },
    ],
  });
  assert.deepEqual(sorted.open.map(({ requestKey }) => requestKey), ["open"]);
  assert.deepEqual(sorted.kept.map(({ requestKey }) => requestKey), ["typed", "image"]);
  assert.deepEqual(sorted.kept[0]!.request.questions.map(({ question }) => question), ["Which database?", "Anything else?"]);
  assert.equal(sorted.kept[0]!.askedAfterItemId, "lead-in");
  assert.deepEqual(sorted.stale, ["picked"]);
});

test("a questionnaire the thread waits on, or whose answer is on its way, is neither open in the row nor kept", () => {
  const sorted = sortWaitingQuestionnaires({
    background: [asked("waited", true)],
    pendingRequestKey: "waited",
    submitted: new Set(["sent"]),
    drafts: [
      { requestKey: "waited", value: draft({ customValues: { notes: "typing" } }) },
      { requestKey: "sent", value: draft({ customValues: { notes: "answered" } }) },
    ],
  });
  assert.deepEqual([sorted.open, sorted.kept, sorted.stale], [[], [], []]);
});

test("a questionnaire whose wait never took hold stays open in the row", () => {
  const sorted = sortWaitingQuestionnaires({ background: [asked("away", true)], pendingRequestKey: null, submitted: none, drafts: [] });
  assert.deepEqual(sorted.open.map(({ requestKey }) => requestKey), ["away"]);
});

test("a pinned question leaves the panel for the composer unless a pending one holds it, and a gone question unpins", () => {
  const items = [{ key: "a" }, { key: "b" }];
  const pinned = splitPinnedQuestionnaire(items, "b", false);
  assert.deepEqual([pinned.panel, pinned.pinned], [[{ key: "a" }], { key: "b" }]);
  assert.deepEqual(splitPinnedQuestionnaire(items, "b", true), { panel: items, pinned: null });
  assert.deepEqual(splitPinnedQuestionnaire(items, "answered", false), { panel: items, pinned: null });
});

test("a kept answer is sent quoting each question it answers, and becomes a titled todo", () => {
  const request = buildWorkbenchQuestionnaireRequest({ id: "kept", questions });
  const response = { answers: { db: { answers: ["Postgres", "custom pool"] }, notes: { answers: [" "] } } };
  assert.equal(keptQuestionnaireMessage(request, response), "> Which database?\n\nPostgres, custom pool");
  assert.equal(keptQuestionnaireTodo(request, response), `${request.title} — Which database? Postgres, custom pool`);
});
