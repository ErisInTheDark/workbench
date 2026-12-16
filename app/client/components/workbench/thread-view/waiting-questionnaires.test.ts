/*
 * No production exports. Tests protect which questionnaires the composer pages as open or kept, page order and fallback, the lead-in
 * a waited question marks, and what a kept answer sends.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchQuestionnaireDraft } from "workbench-shared/types";
import type { WorkbenchBackgroundQuestionnaire } from "workbench-shared/workbench/thread/thread-state";
import { buildWorkbenchQuestionnaireRequest } from "workbench-shared/workbench/thread/thread-questionnaire-request";
import {
  PENDING_QUESTIONNAIRE_PAGE, composerQuestionnairePages, keptQuestionnaireMessage, latestAgentMessageItemId, questionnaireTodo,
  sortWaitingQuestionnaires,
} from "./waiting-questionnaires";

const questions = [
  { id: "db", header: "Database", question: "Which database?", options: [{ label: "Postgres", description: "" }] },
  { id: "notes", header: "Notes", question: "Anything else?", options: [] },
];
const source = { askedAfterItemId: "lead-in", questions };
const asked = (requestKey: string, waiting = false): WorkbenchBackgroundQuestionnaire => ({
  id: 1, requestKey, request: buildWorkbenchQuestionnaireRequest({ id: requestKey, questions, waiting }), askedAfterItemId: "lead-in", createdAt: 1, waiting,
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
    ],
  });
  assert.deepEqual(sorted.open.map(({ requestKey }) => requestKey), ["open"]);
  assert.deepEqual(sorted.kept.map(({ requestKey }) => requestKey), ["typed", "image"]);
  assert.deepEqual(sorted.kept[0]!.request.questions.map(({ question }) => question), ["Which database?", "Anything else?"]);
  assert.equal(sorted.kept[0]!.askedAfterItemId, "lead-in");
  assert.deepEqual(sorted.stale, ["picked"]);
});

test("a blocking questionnaire's draft, which keeps no questions, stays while it is pending and is stale once it is gone", () => {
  const sorted = sortWaitingQuestionnaires({
    background: [],
    pendingRequestKey: "waited",
    submitted: none,
    drafts: [
      { requestKey: "waited", value: draft({ source: null, customValues: { notes: "typing" } }) },
      { requestKey: "withdrawn", value: draft({ source: null, customValues: { notes: "how is it still not" } }) },
    ],
  });
  assert.deepEqual([sorted.open, sorted.kept, sorted.stale], [[], [], ["withdrawn"]]);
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

test("the composer pages what the agent waits on first, keeps the reader's page while it lasts, else falls back to the first", () => {
  const itemKeys = ["a", "b"];
  assert.deepEqual(composerQuestionnairePages({ hasPending: true, itemKeys, chosenPage: "b" }),
    { pages: [PENDING_QUESTIONNAIRE_PAGE, "a", "b"], shown: "b", index: 2 }, "a pending question never hides the others");
  assert.equal(composerQuestionnairePages({ hasPending: true, itemKeys, chosenPage: "answered" }).shown, PENDING_QUESTIONNAIRE_PAGE);
  assert.equal(composerQuestionnairePages({ hasPending: false, itemKeys, chosenPage: PENDING_QUESTIONNAIRE_PAGE }).shown, "a");
  assert.deepEqual(composerQuestionnairePages({ hasPending: false, itemKeys: [], chosenPage: null }), { pages: [], shown: null, index: -1 });
});

test("a kept reaction question is still a reaction question", () => {
  const reaction = buildWorkbenchQuestionnaireRequest({ id: "r", questions: [{ question: "Right call?", options: null, reaction: true }], waiting: false }).questions;
  const sorted = sortWaitingQuestionnaires({
    background: [], pendingRequestKey: null, submitted: none,
    drafts: [{ requestKey: "kept", value: draft({ source: { askedAfterItemId: null, questions: reaction }, customValues: { "question-1": "hmm" } }) }],
  });
  assert.deepEqual(sorted.kept[0]!.request.questions.map(question => question.reaction ?? false), [true]);
});

test("the lead-in is the agent's newest words, even in an earlier turn than the newest", () => {
  const turns = [
    { items: [{ type: "agentMessage", id: "old" }, { type: "agentMessage", id: "newest" }, { type: "dynamicToolCall", id: "call" }] },
    { items: [{ type: "userMessage", id: "steer" }] },
  ];
  assert.equal(latestAgentMessageItemId(turns), "newest");
  assert.equal(latestAgentMessageItemId([]), null);
});

test("a kept answer is sent quoting each question it answers, and becomes a titled todo", () => {
  const request = buildWorkbenchQuestionnaireRequest({ id: "kept", questions, waiting: false });
  const response = { answers: { db: { answers: ["Postgres", "custom pool"] }, notes: { answers: [" "] } } };
  assert.equal(keptQuestionnaireMessage(request, response), "> Which database?\n\nPostgres, custom pool");
  assert.equal(questionnaireTodo(request, response), `${request.title} — Which database? Postgres, custom pool\nAnything else?`,
    "every question stays, so the todo says what was asked");
  assert.equal(questionnaireTodo(request, { answers: {} }), `${request.title} — Which database?\nAnything else?`, "unanswered still names them");
});
