/*
 * No production exports. Tests protect who may ask in the background, which message an ask follows, replayed asks, cancelling, waiting,
 * answers awaiting delivery and the re-tell after compaction.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { NativeThreadIdSchema } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import type { WorkbenchThreadRecallKind } from "workbench-shared/types";
import type { WorkbenchBackgroundQuestionnaire, WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import { installWorkbenchDatabaseSchema } from "../database/workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../database/thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchThreadBackgroundQuestionnaireStore from "../database/questionnaires/WorkbenchThreadBackgroundQuestionnaireStore";
import WorkbenchThreadBackgroundQuestionnaireController from "./WorkbenchThreadBackgroundQuestionnaireController";

type Entry = { entryKind: "thread" | "subagent"; lifecycle: WorkbenchThreadLifecycle };

const working = { agent: { agentStatus: "working" }, kind: "working", reason: "acceptedIntent", settled: false } as const;

/** The thread's narrative records, oldest first, as the history query would read them. */
type NarrativeRecord = { itemId: string; kind: WorkbenchThreadRecallKind };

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
  const narrative: NarrativeRecord[] = [{ itemId: "lead-in", kind: "commentary" }];
  const controller = new WorkbenchThreadBackgroundQuestionnaireController({
    store: async command => store.execute(command),
    thread: async () => ({ threadId, entry }),
    readNarrativeRecord: async (_thread, query) => ("ref" in query
      ? narrative.find(record => record.itemId === query.ref)
      : narrative.findLast(record => query.latestOf.includes(record.kind))) ?? null,
    changed: (_thread, questionnaires) => { published.push(questionnaires); },
    now: () => 9,
  });
  return { controller, threadId, published, narrative };
}

const questions = [{ question: "Which database?", options: [{ label: "Postgres", description: "" }] }];

test("an ask remembers the agent's lead-in, publishes the list, and a replayed ask with the same key asks nothing new", async context => {
  const { controller, threadId, published } = await fixture(context);
  const asked = await controller.ask({ threadId, requestKey: "mcp:a", questions });
  assert.equal(asked.id, 1);
  assert.equal(asked.askedAfterItemId, "lead-in");
  assert.deepEqual(published.at(-1)?.map(({ id }) => id), [1]);
  assert.deepEqual(await controller.ask({ threadId, requestKey: "mcp:a", questions }), asked);
  assert.deepEqual((await controller.read(threadId)).map(({ requestKey }) => requestKey), ["mcp:a"]);
});

test("an ask follows the agent's own message, so proofs filed between stay out of its link", async context => {
  const { controller, threadId, narrative } = await fixture(context);
  narrative.push({ itemId: "proofs", kind: "proof-of-work" });
  assert.equal((await controller.ask({ threadId, requestKey: "mcp:a", questions })).askedAfterItemId, "lead-in");
  narrative.push({ itemId: "steer", kind: "user-steer" });
  await assert.rejects(controller.ask({ threadId, requestKey: "mcp:b", questions }), /follows the message that explains it/u, "the user spoke last");
});

test("context links an ask to the agent message it names, and refuses anything else", async context => {
  const { controller, threadId, narrative } = await fixture(context);
  narrative.push({ itemId: "summary", kind: "commentary" }, { itemId: "steer", kind: "user-steer" });
  assert.equal((await controller.ask({ threadId, requestKey: "mcp:a", questions, context: "lead-in" })).askedAfterItemId, "lead-in");
  await assert.rejects(controller.ask({ threadId, requestKey: "mcp:b", questions, context: "steer" }), /names none of your messages/u);
  await assert.rejects(controller.ask({ threadId, requestKey: "mcp:c", questions, context: "gone" }), /names none of your messages/u);
});

test("subagents cannot ask in the background; a turn that already reported its status still can", async context => {
  const subagent = await fixture(context, { entryKind: "subagent", lifecycle: working } as Entry);
  await assert.rejects(subagent.controller.ask({ threadId: subagent.threadId, requestKey: "mcp:a", questions }), /messages its parent/u);
  const reported = await fixture(context, {
    entryKind: "thread", lifecycle: { ...working, agent: { agentStatus: "completed" } },
  });
  await reported.controller.ask({ threadId: reported.threadId, requestKey: "mcp:a", questions });
  assert.deepEqual((await reported.controller.read(reported.threadId)).map(({ id }) => id), [1]);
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

test("an answered questionnaire asks the agent nothing more: it cannot be waited on, cancelled or retold until reopened", async context => {
  const { controller, threadId, published } = await fixture(context);
  await controller.ask({ threadId, requestKey: "mcp:a", questions });
  await controller.ask({ threadId, requestKey: "mcp:b", questions });
  await controller.answer(threadId, "mcp:a", { answers: { q: { answers: ["Postgres"] } } }, null);
  assert.deepEqual(published.at(-1)?.map(({ answer }) => answer?.answeredAt ?? null), [9, null], "observers learn it is answered");
  await assert.rejects(controller.beginWait(threadId, 1), /answer arrives as a message/u);
  assert.equal(await controller.renderCancel(threadId, [1, 2]),
    "Background questionnaire 1: Already answered; the answer arrives as a message.\nCancelled background questionnaire 2.\n");
  await controller.observeCompaction(threadId);
  assert.deepEqual(await controller.contextSource.collect({ harness: "claude", threadId }, "start", new AbortController().signal), []);
  await controller.reopen(threadId, "mcp:a");
  const [told] = await controller.contextSource.collect({ harness: "claude", threadId }, "start", new AbortController().signal);
  assert.match(told!.text, /- 1: Which database\?/u, "reopened, it asks again");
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
