/*
 * No production exports. Tests protect accumulated feedback events: one event per crossing of the threshold, re-arming only once the
 * sum drops back below, and a fired cursor surviving a reconnect so a restart does not fire again.
 */
import assert from "node:assert/strict";
import test from "node:test";
import feedbackAccumulatedEventSource from "./feedback-event-source";
import { createTestEventEnvironment, recordEventStream, settleEvents } from "./workbench-event-test-environment";

const sum = (total: number) => ({ total, count: Math.ceil(total), reports: [] });

test("feedback fires once per crossing of its threshold and re-arms only after dropping below", async () => {
  const fixture = createTestEventEnvironment();
  const stream = recordEventStream(feedbackAccumulatedEventSource, { threshold: 2 }, fixture.environment);
  await settleEvents();
  fixture.setFeedback(sum(1.5));
  await settleEvents();
  assert.equal(stream.events.length, 0);
  fixture.setFeedback(sum(2.2));
  await settleEvents();
  fixture.setFeedback(sum(3));
  await settleEvents();
  assert.equal(stream.events.length, 1, "staying above the threshold does not fire again");
  assert.deepEqual(stream.events[0]!.data, { threshold: 2, total: 2.2, count: 3, reports: [] });
  fixture.setFeedback(sum(0.5));
  await settleEvents();
  fixture.setFeedback(sum(2));
  await settleEvents();
  assert.equal(stream.events.length, 2);
  assert.deepEqual(stream.cursors, ["armed", "fired", "armed", "fired"]);
  stream.stop();
  await stream.done;
});

test("a feed resuming from a fired cursor stays quiet until the sum drops below", async () => {
  const fixture = createTestEventEnvironment();
  fixture.setFeedback(sum(5));
  const stream = recordEventStream(feedbackAccumulatedEventSource, { threshold: 2 }, fixture.environment, { cursor: "fired" });
  await settleEvents();
  assert.equal(stream.events.length, 0);
  assert.deepEqual(stream.cursors, ["fired"]);
  stream.stop();
  await stream.done;
});

test("feedback needs a thread inside a project", async () => {
  const fixture = createTestEventEnvironment();
  const stream = recordEventStream(feedbackAccumulatedEventSource, { threshold: 2 }, fixture.environment, { projectId: null });
  await assert.rejects(stream.done, /inside a project/u);
});
