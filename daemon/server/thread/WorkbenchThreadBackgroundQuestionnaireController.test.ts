/*
 * No production exports. Tests protect who may ask in the background, replayed asks, cancelling, waiting, the re-tell after compaction,
 * and reaction asks: never blocking, capped, never waited on.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { NativeThreadIdSchema } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import type { WorkbenchBackgroundQuestionnaire, WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import { installWorkbenchDatabaseSchema } from "../database/workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../database/thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchThreadBackgroundQuestionnaireStore from "../database/questionnaires/WorkbenchThreadBackgroundQuestionnaireStore";
import WorkbenchThreadBackgroundQuestionnaireController from "./WorkbenchThreadBackgroundQuestionnaireController";

type Entry = { entryKind: "thread" | "subagent"; lifecycle: WorkbenchThreadLifecycle };

const working = { agent: { agentStatus: "working" }, kind: "working", reason: "acceptedIntent", settled: false } as const;

async function fixture(context: TestContext, entry: Entry = { entryKind: "thread", lifecycle: working }) {
  const temporary = await WorkbenchTemporaryDirectory.create("background-questionnaires-");
  const database = new Database(path.join(temporary.path, "state.sqlite"));
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  context.after(async () => { database.close(); await temporary.dispose(); });
  const threadId = new WorkbenchThreadIdentityRepository(database).observe({
    native: { harness: "claude", nativeLocation: temporary.path, nativeThreadId: NativeThreadIdSchema.parse("one") },
    projectId: testProjectIds.fixture, projectRoot: temporary.path, title: "one", createdAt: 1, updatedAt: 1, activityAt: 1,
  }).threadId;
  const store = new WorkbenchThreadBackgroundQuestionnaireStore(database);
  const published: WorkbenchBackgroundQuestionnaire[][] = [];
  const controller = new WorkbenchThreadBackgroundQuestionnaireController({
    store: async command => store.execute(command),
    thread: async () => ({ threadId, entry }),
    latestNarrativeItemId: async () => "lead-in",
    changed: (_thread, questionnaires) => { published.push(questionnaires); },
    now: () => 9,
  });
  return { controller, threadId, published };
}

const questions = [{ question: "Which database?", options: [{ label: "Postgres", description: "" }] }];

test("an ask remembers the agent's lead-in, publishes the list, and a replayed ask with the same key asks nothing new", async context => {
  const { controller, threadId, published } = await fixture(context);
  const { added: asked } = await controller.ask({ threadId, requestKey: "mcp:a", questions });
  assert.equal(asked.id, 1);
  assert.equal(asked.askedAfterItemId, "lead-in");
  assert.deepEqual(published.at(-1)?.map(({ id }) => id), [1]);
  assert.deepEqual((await controller.ask({ threadId, requestKey: "mcp:a", questions })).added, asked);
  assert.deepEqual((await controller.read(threadId)).map(({ requestKey }) => requestKey), ["mcp:a"]);
});

test("subagents and turns that already reported a status cannot ask in the background", async context => {
  const subagent = await fixture(context, { entryKind: "subagent", lifecycle: working } as Entry);
  await assert.rejects(subagent.controller.ask({ threadId: subagent.threadId, requestKey: "mcp:a", questions }), /messages its parent/u);
  const reported = await fixture(context, {
    entryKind: "thread", lifecycle: { ...working, agent: { agentStatus: "completed" } },
  });
  await assert.rejects(reported.controller.ask({ threadId: reported.threadId, requestKey: "mcp:a", questions }), /already reported status completed/u);
  assert.deepEqual(await reported.controller.read(reported.threadId), []);
});

test("waiting marks the questionnaire it names; cancelling reports unknown ids before the cancelled ones", async context => {
  const { controller, threadId } = await fixture(context);
  await controller.ask({ threadId, requestKey: "mcp:a", questions });
  await controller.ask({ threadId, requestKey: "mcp:b", questions });
  assert.equal((await controller.beginWait(threadId, 2)).requestKey, "mcp:b");
  assert.deepEqual((await controller.read(threadId)).map(({ waiting }) => waiting), [false, true]);
  await assert.rejects(controller.beginWait(threadId, 7), /No open background questionnaire 7/u);
  assert.equal(await controller.renderCancel(threadId, [7, 1]), "No open background questionnaire 7 on this thread.\nCancelled background questionnaire 1.\n");
  assert.deepEqual((await controller.read(threadId)).map(({ id }) => id), [2]);
});

test("after compaction the fresh session is told once which questionnaires are still open", async context => {
  const { controller, threadId } = await fixture(context);
  await controller.ask({ threadId, requestKey: "mcp:a", questions });
  const target = { harness: "claude" as const, threadId };
  assert.deepEqual(await controller.contextSource.collect(target, "start", new AbortController().signal), [], "the asking session knows it");
  await controller.observeCompaction(threadId);
  const [told] = await controller.contextSource.collect(target, "start", new AbortController().signal);
  assert.match(told!.text, /- 1: Which database\?/u);
  await told!.admitted!();
  assert.deepEqual(await controller.contextSource.collect(target, "start", new AbortController().signal), []);
});

test("reaction asks never block status, survive a reported status, cannot be waited on, and keep only the newest five open", async context => {
  const { controller, threadId } = await fixture(context, { entryKind: "thread", lifecycle: { ...working, agent: { agentStatus: "completed" } } });
  for (const key of ["a", "b", "c", "d", "e"]) await controller.renderReactionAsk({ threadId, requestKey: `mcp:${key}`, question: `Call ${key}?` });
  assert.match(await controller.renderReactionAsk({ threadId, requestKey: "mcp:f", question: "Call f?" }), /Dropped the oldest unanswered reaction ask 1\./u);
  assert.deepEqual((await controller.read(threadId)).map(({ id }) => id), [2, 3, 4, 5, 6]);
  assert.deepEqual(await controller.readBlocking(threadId), []);
  await assert.rejects(controller.beginWait(threadId, 2), /never waited on/u);
});
