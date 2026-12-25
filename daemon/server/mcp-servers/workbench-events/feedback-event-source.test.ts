/*
 * No production exports. Tests protect feedback events: with a threshold, one event per crossing, re-arming only once the sum drops
 * back below, and a fired cursor surviving a reconnect so a restart does not fire again; without one, one event per newly filed report
 * other than the subscriber's own, resuming from the last delivered id.
 */
import assert from "node:assert/strict";
import test from "node:test";
import feedbackEventSource from "./feedback-event-source";
import { createTestEventEnvironment, recordEventStream, settleEvents } from "./workbench-event-test-environment";

const sum = (total: number) => ({ total, count: Math.ceil(total), reports: [] });

test("feedback fires once per crossing of its threshold and re-arms only after dropping below", async () => {
  const fixture = createTestEventEnvironment();
  const stream = recordEventStream(feedbackEventSource, { threshold: 2 }, fixture.environment);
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
  const stream = recordEventStream(feedbackEventSource, { threshold: 2 }, fixture.environment, { cursor: "fired" });
  await settleEvents();
  assert.equal(stream.events.length, 0);
  assert.deepEqual(stream.cursors, ["fired"]);
  stream.stop();
  await stream.done;
});

const filed = (id: number, threadId: string | null = "other") => ({
  id, title: `report ${id}`, category: "bug" as const, channel: "project" as const, importance: 0.5, threadId,
});

test("without a threshold feedback fires once per report filed after subscribing, skipping the subscriber's own", async () => {
  const fixture = createTestEventEnvironment();
  fixture.fileFeedback(filed(1), false);
  const stream = recordEventStream(feedbackEventSource, { subscriber: "me" }, fixture.environment);
  await settleEvents();
  assert.deepEqual(stream.cursors, ["1"], "reports standing at subscribe time are the baseline");
  fixture.fileFeedback(filed(2));
  fixture.fileFeedback(filed(3, "me"));
  fixture.fileFeedback(filed(4), false);
  fixture.fileFeedback(filed(5, null));
  await settleEvents();
  assert.deepEqual(stream.events.map(event => (event.data as { report: { id: number } }).report.id), [2, 4, 5],
    "each new report fires once, a burst fires each, and the subscriber's own is skipped");
  assert.deepEqual(stream.cursors, ["1", "2", "4", "5"]);
  stream.stop();
  await stream.done;
});

test("a per-report feed resuming from its cursor delivers the reports filed while it was away", async () => {
  const fixture = createTestEventEnvironment();
  for (const id of [1, 2, 3]) fixture.fileFeedback(filed(id), false);
  const stream = recordEventStream(feedbackEventSource, {}, fixture.environment, { cursor: "1" });
  await settleEvents();
  assert.deepEqual(stream.events.map(event => (event.data as { report: { id: number } }).report.id), [2, 3]);
  stream.stop();
  await stream.done;
});

test("feedback needs a thread inside a project", async () => {
  const fixture = createTestEventEnvironment();
  const stream = recordEventStream(feedbackEventSource, { threshold: 2 }, fixture.environment, { projectId: null });
  await assert.rejects(stream.done, /inside a project/u);
});
