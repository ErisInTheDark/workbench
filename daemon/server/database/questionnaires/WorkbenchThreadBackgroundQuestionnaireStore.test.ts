/*
 * No production exports. Tests protect background questionnaire round trips, per-thread serials, scoped removal, re-tell marks and
 * answered reaction asks staying out of open lists until acknowledged.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { NativeThreadIdSchema } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { buildWorkbenchQuestionnaireRequest } from "workbench-shared/workbench/thread/thread-questionnaire-request";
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
] }).questions;

test("an asked questionnaire reads back with the same request it was asked with, numbered within its thread", async context => {
  const { store, threadId, otherThreadId } = await fixture(context);
  const first = store.execute({ kind: "ask", threadId, requestKey: "mcp:a", questions, askedAfterItemId: "item-7", at: 5 }).added!;
  const foreign = store.execute({ kind: "ask", threadId: otherThreadId, requestKey: "mcp:b", questions, askedAfterItemId: null, at: 6 }).added!;
  const second = store.execute({ kind: "ask", threadId, requestKey: "mcp:c", questions: questions.slice(1), askedAfterItemId: null, at: 7 }).added!;

  assert.deepEqual(first, {
    id: 1, requestKey: "mcp:a", askedAfterItemId: "item-7", createdAt: 5, waiting: false,
    request: buildWorkbenchQuestionnaireRequest({ id: "mcp:a", questions }),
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

  assert.equal(store.execute({ kind: "setWaiting", threadId, id: 2, waiting: true }).questionnaires[0]!.waiting, true);
  assert.deepEqual(store.execute({ kind: "clear", threadId }).questionnaires, []);
  assert.deepEqual(store.execute({ kind: "list", threadId: otherThreadId }).questionnaires.map(({ requestKey }) => requestKey), ["mcp:c"]);
});

test("only a fresh session needs telling, until it acknowledges", async context => {
  const { store, threadId } = await fixture(context);
  assert.deepEqual(store.execute({ kind: "ask", threadId, requestKey: "mcp:a", questions, askedAfterItemId: null, at: 1 }).retell, []);
  store.execute({ kind: "ask", threadId, requestKey: "mcp:b", questions, askedAfterItemId: null, at: 2 });
  assert.deepEqual(store.execute({ kind: "markRetell", threadId }).retell, [1, 2]);
  store.execute({ kind: "ask", threadId, requestKey: "mcp:c", questions, askedAfterItemId: null, at: 3 });
  assert.deepEqual(store.execute({ kind: "acknowledgeRetell", threadId, ids: [1, 2] }).retell, []);
});

test("a reaction ask reads back as one, beside ordinary asks", async context => {
  const { store, threadId } = await fixture(context);
  store.execute({ kind: "ask", threadId, requestKey: "mcp:a", questions, askedAfterItemId: null, at: 1, reaction: true });
  store.execute({ kind: "ask", threadId, requestKey: "mcp:b", questions, askedAfterItemId: null, at: 2 });
  assert.deepEqual([...store.readMany([threadId]).get(threadId)!].map(({ request }) => request.reaction ?? false), [true, false]);
});
