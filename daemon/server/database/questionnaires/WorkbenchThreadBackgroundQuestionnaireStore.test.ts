/*
 * No production exports. Tests protect background questionnaire round trips (reaction questions included), per-thread serials, no cap
 * on open asks, scoped removal, re-tell marks, answers waiting for delivery and old reaction asks surviving the move of their flag
 * onto their question.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { NativeThreadIdSchema } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { buildWorkbenchQuestionnaireRequest } from "workbench-shared/workbench/thread/thread-questionnaire-request";
import databaseReleases from "workbench-shared/workbench/database/schema/releases";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchThreadBackgroundQuestionnaireStore from "./WorkbenchThreadBackgroundQuestionnaireStore";

async function fixture(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("background-questionnaire-store-");
  const database = new Database(path.join(temporary.path, "state.sqlite"));
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  context.after(async () => { database.close(); await temporary.dispose(); });
  const identities = new WorkbenchThreadIdentityRepository(database);
  const [threadId, otherThreadId] = ["one", "two"].map(native => identities.observe({
    native: { harness: "claude", nativeLocation: temporary.path, nativeThreadId: NativeThreadIdSchema.parse(native) },
    projectId: testProjectIds.fixture, projectRoot: temporary.path,
    title: native, createdAt: 1, updatedAt: 1, activityAt: 1,
  }).threadId);
  return { store: new WorkbenchThreadBackgroundQuestionnaireStore(database), threadId: threadId!, otherThreadId: otherThreadId! };
}

const questions = buildWorkbenchQuestionnaireRequest({ id: "key", questions: [
  { header: "Database", id: "db", question: "Which database?", options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite", description: "" }] },
  { header: "Notes", question: "Anything else?", options: [] },
], waiting: false }).questions;

test("an asked questionnaire reads back with the same request it was asked with, numbered within its thread", async context => {
  const { store, threadId, otherThreadId } = await fixture(context);
  const first = store.execute({ kind: "ask", threadId, requestKey: "mcp:a", questions, askedAfterItemId: "item-7", at: 5 }).added!;
  const foreign = store.execute({ kind: "ask", threadId: otherThreadId, requestKey: "mcp:b", questions, askedAfterItemId: null, at: 6 }).added!;
  const second = store.execute({ kind: "ask", threadId, requestKey: "mcp:c", questions: questions.slice(1), askedAfterItemId: null, at: 7 }).added!;

  assert.deepEqual(first, {
    id: 1, requestKey: "mcp:a", askedAfterItemId: "item-7", createdAt: 5, waiting: false,
    request: buildWorkbenchQuestionnaireRequest({ id: "mcp:a", questions, waiting: false }),
  });
  assert.equal(foreign.id, 1, "each thread numbers its own questionnaires");
  assert.equal(second.id, 2);
  assert.deepEqual(second.request.questions.map(question => question.question), ["Anything else?"]);
  assert.deepEqual(
    Object.fromEntries([...store.readMany([threadId, otherThreadId])].map(([thread, list]) => [thread, list.map(({ requestKey }) => requestKey)])),
    { [threadId]: ["mcp:a", "mcp:c"], [otherThreadId]: ["mcp:b"] },
  );
});

test("removal, waiting and clearing touch only the commanded thread's questionnaires", async context => {
  const { store, threadId, otherThreadId } = await fixture(context);
  store.execute({ kind: "ask", threadId, requestKey: "mcp:a", questions, askedAfterItemId: null, at: 1 });
  store.execute({ kind: "ask", threadId, requestKey: "mcp:b", questions, askedAfterItemId: null, at: 2 });
  store.execute({ kind: "ask", threadId: otherThreadId, requestKey: "mcp:c", questions, askedAfterItemId: null, at: 3 });

  const removed = store.execute({ kind: "remove", threadId, ids: [1, 99] });
  assert.deepEqual(removed.removed.map(({ requestKey }) => requestKey), ["mcp:a"]);
  assert.deepEqual(removed.questionnaires.map(({ requestKey }) => requestKey), ["mcp:b"]);
  assert.deepEqual(store.execute({ kind: "removeKey", threadId, requestKey: "mcp:c" }).removed, [], "another thread's key is not this thread's");

  assert.equal(removed.questionnaires[0]!.request.summary, "", "the agent is not paused on a questionnaire it does not wait on");
  const waiting = store.execute({ kind: "setWaiting", threadId, id: 2, waiting: true }).questionnaires[0]!;
  assert.equal(waiting.waiting, true);
  assert.ok(waiting.request.summary.trim(), "once waited on, the agent is paused on it");
  assert.deepEqual(store.execute({ kind: "clear", threadId }).questionnaires, []);
  assert.deepEqual(store.execute({ kind: "list", threadId: otherThreadId }).questionnaires.map(({ requestKey }) => requestKey), ["mcp:c"]);
});

test("a thread never reuses an id, even after its asks are answered or cleared", async context => {
  const { store, threadId, otherThreadId } = await fixture(context);
  const ask = (thread: string, requestKey: string) => store.execute({ kind: "ask", threadId: thread, requestKey, questions, askedAfterItemId: null, at: 1 }).added!.id;
  assert.equal(ask(threadId, "mcp:a"), 1);
  store.execute({ kind: "removeKey", threadId, requestKey: "mcp:a" });
  assert.equal(ask(threadId, "mcp:b"), 2, "an answered ask's id stays spent");
  store.execute({ kind: "clear", threadId });
  assert.equal(ask(threadId, "mcp:c"), 3, "clearing spends nothing back");
  assert.equal(ask(otherThreadId, "mcp:d"), 1, "each thread counts its own");
});

test("only a fresh session needs telling, until it acknowledges", async context => {
  const { store, threadId } = await fixture(context);
  assert.deepEqual(store.execute({ kind: "ask", threadId, requestKey: "mcp:a", questions, askedAfterItemId: null, at: 1 }).retell, []);
  store.execute({ kind: "ask", threadId, requestKey: "mcp:b", questions, askedAfterItemId: null, at: 2 });
  assert.deepEqual(store.execute({ kind: "markRetell", threadId }).retell, [1, 2]);
  store.execute({ kind: "ask", threadId, requestKey: "mcp:c", questions, askedAfterItemId: null, at: 3 });
  assert.deepEqual(store.execute({ kind: "acknowledgeRetell", threadId, ids: [1, 2] }).retell, []);
});

test("reaction questions read back as reaction questions beside ordinary ones, and no number of open asks drops any", async context => {
  const { store, threadId } = await fixture(context);
  const mixed = buildWorkbenchQuestionnaireRequest({ id: "key", questions: [
    { question: "Kept the pager in the header?", options: null, reaction: true }, ...questions,
  ], waiting: false }).questions;
  const keys = Array.from({ length: 8 }, (_, index) => `mcp:${index}`);
  for (const [index, requestKey] of keys.entries()) {
    store.execute({ kind: "ask", threadId, requestKey, questions: mixed, askedAfterItemId: null, at: index });
  }
  const open = store.readMany([threadId]).get(threadId)!;
  assert.deepEqual(open.map(({ requestKey }) => requestKey), keys);
  assert.deepEqual(open[0]!.request, buildWorkbenchQuestionnaireRequest({ id: "mcp:0", questions: mixed, waiting: false }));
  assert.deepEqual(open[0]!.request.questions.map(question => question.reaction ?? false), [true, false, false]);
});

test("an answer waits in its questionnaire, out of counts and retells, until delivery takes it or a reopen clears it", async context => {
  const { store, threadId } = await fixture(context);
  store.execute({ kind: "ask", threadId, requestKey: "mcp:a", questions, askedAfterItemId: "lead", at: 1 });
  store.execute({ kind: "ask", threadId, requestKey: "mcp:b", questions, askedAfterItemId: null, at: 2 });
  store.execute({ kind: "markRetell", threadId });
  const response = { answers: { db: { answers: ["Postgres", "SQLite"] } } };
  const delegate = { threadId: "personal", title: "Personal" };

  const answered = store.execute({ kind: "answer", threadId, requestKey: "mcp:a", response, delegate, at: 9 });
  assert.deepEqual(answered.questionnaires[0]!.answer, { response, delegate, answeredAt: 9 });
  assert.deepEqual(answered.retell, [2], "an answered ask asks the agent nothing");
  assert.deepEqual(store.openCounts(), { [threadId]: 1 });

  assert.deepEqual(store.takeAnswered(threadId, [2]), [], "an open ask's answer cannot have been delivered");
  const reopened = store.execute({ kind: "reopen", threadId, requestKey: "mcp:a" }).questionnaires[0]!;
  assert.equal(reopened.answer, undefined);
  assert.deepEqual(store.openCounts(), { [threadId]: 2 });

  store.execute({ kind: "answer", threadId, requestKey: "mcp:a", response: { answers: { db: { answers: ["SQLite"] } } }, delegate: null, at: 10 });
  const [taken] = store.takeAnswered(threadId, [1, 2]);
  assert.deepEqual({ requestKey: taken!.requestKey, askedAfterItemId: taken!.askedAfterItemId, answer: taken!.answer }, {
    requestKey: "mcp:a", askedAfterItemId: "lead", answer: { response: { answers: { db: { answers: ["SQLite"] } } }, answeredAt: 10 },
  });
  assert.deepEqual(store.execute({ kind: "list", threadId }).questionnaires.map(({ requestKey }) => requestKey), ["mcp:b"]);
  assert.deepEqual(store.takeAnswered(threadId, [1]), [], "a delivered answer is taken once");
});

test("reaction asks stored before reactions became questions keep their question a reaction", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("background-questionnaire-migration-");
  const database = new Database(path.join(temporary.path, "state.sqlite"));
  context.after(async () => { database.close(); await temporary.dispose(); });
  installWorkbenchDatabaseSchema(database, { targetVersion: databaseReleases.threadReactionQuestions.version - 1 });
  const threadId = new WorkbenchThreadIdentityRepository(database).observe({
    native: { harness: "claude", nativeLocation: temporary.path, nativeThreadId: NativeThreadIdSchema.parse("old") },
    projectId: testProjectIds.fixture, projectRoot: temporary.path, title: "old", createdAt: 1, updatedAt: 1, activityAt: 1,
  }).threadId;
  const insert = (id: number, reaction: 0 | 1) => {
    database.prepare(`INSERT INTO workbench_thread_background_questionnaires
      (thread_id, id, request_key, asked_after_item_id, created_at, waiting, retell, reaction) VALUES (?, ?, ?, NULL, 1, 0, 0, ?)`)
      .run(threadId, id, `mcp:${id}`, reaction);
    database.prepare(`INSERT INTO workbench_thread_background_questionnaire_questions
      (thread_id, questionnaire_id, position, question_id, header, question) VALUES (?, ?, 0, 'q', '', 'Sure?')`).run(threadId, id);
  };
  insert(1, 1);
  insert(2, 0);
  installWorkbenchDatabaseSchema(database);
  const open = new WorkbenchThreadBackgroundQuestionnaireStore(database).readMany([threadId]).get(threadId)!;
  assert.deepEqual(open.map(({ request }) => request.questions[0]!.reaction ?? false), [true, false]);
});
