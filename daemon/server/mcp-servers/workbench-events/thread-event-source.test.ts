/*
 * No production exports. Tests protect thread completion events: which lifecycles count as at rest, any versus all, threads already at
 * rest or gone, and the event ending its subscription.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import { McpEventSubscriptionCompletedError } from "../McpServerConnection";
import threadsDoneEventSource, { threadRestState } from "./thread-event-source";
import { createTestEventEnvironment, recordEventStream, settleEvents } from "./workbench-event-test-environment";

const working = { agent: {}, kind: "working", reason: "acceptedIntent", settled: false } as WorkbenchThreadLifecycle;
const completed = { agent: { agentStatus: "completed" }, kind: "completed", reason: "agentCompleted", settled: false } as WorkbenchThreadLifecycle;
const blocked = { agent: { agentStatus: "blocked" }, kind: "needsAttention", reason: "agentBlocked", settled: false } as WorkbenchThreadLifecycle;

const thread = (threadId: string, lifecycle: WorkbenchThreadLifecycle) => ({ threadId, projectId: "project-a", title: threadId, lifecycle, proposals: [] });

test("turns that resume by themselves still count as working; every other rest names how it stopped", () => {
  assert.equal(threadRestState(working), "working");
  assert.equal(threadRestState({ kind: "needsAttention", reason: "interrupted", settled: false, turnId: "turn" } as WorkbenchThreadLifecycle), "working");
  assert.equal(threadRestState({ kind: "needsAttention", reason: "providerFailed", settled: false, turnId: "turn", error: "limit", resumeAt: 5 } as WorkbenchThreadLifecycle), "working");
  assert.equal(threadRestState({ kind: "needsAttention", reason: "providerFailed", settled: false, turnId: "turn", error: "boom" } as WorkbenchThreadLifecycle), "failed");
  assert.equal(threadRestState(blocked), "blocked");
  assert.equal(threadRestState({ ...completed, settled: true } as WorkbenchThreadLifecycle), "settled");
  assert.equal(threadRestState(null), "gone");
});

test("mode any fires on the first thread to rest, naming every thread's state, then ends", async () => {
  const fixture = createTestEventEnvironment();
  fixture.setThread(thread("a", working), false);
  fixture.setThread(thread("b", working), false);
  const stream = recordEventStream(threadsDoneEventSource, { threads: ["a", "b"], mode: "any" }, fixture.environment);
  await settleEvents();
  assert.equal(stream.isActive(), true);
  assert.equal(stream.events.length, 0);
  fixture.setThread(thread("b", blocked));
  await assert.rejects(stream.done, McpEventSubscriptionCompletedError);
  assert.deepEqual(stream.events[0]!.data, {
    mode: "any", threads: [{ threadId: "a", title: "a", state: "working" }, { threadId: "b", title: "b", state: "blocked" }],
  });
});

test("mode all waits for every thread, and counts ones already at rest or gone", async () => {
  const fixture = createTestEventEnvironment();
  fixture.setThread(thread("a", completed), false);
  fixture.setThread(thread("b", working), false);
  const stream = recordEventStream(threadsDoneEventSource, { threads: ["a", "b", "gone"], mode: "all" }, fixture.environment);
  await settleEvents();
  assert.equal(stream.events.length, 0);
  fixture.setThread(thread("b", completed));
  await assert.rejects(stream.done, McpEventSubscriptionCompletedError);
  assert.deepEqual(stream.events[0]!.data.threads, [
    { threadId: "a", title: "a", state: "completed" }, { threadId: "b", title: "b", state: "completed" },
    { threadId: "gone", title: null, state: "gone" },
  ]);
});

test("threads already at rest when subscribing fire at once", async () => {
  const fixture = createTestEventEnvironment();
  fixture.setThread(thread("a", completed), false);
  const stream = recordEventStream(threadsDoneEventSource, { threads: ["a"] }, fixture.environment);
  await assert.rejects(stream.done, McpEventSubscriptionCompletedError);
  assert.equal(stream.events.length, 1);
});
