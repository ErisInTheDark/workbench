/*
 * No production exports. Tests protect timers: a delay is stored as an absolute time, a timer fires once when due and then ends,
 * fires at once when already overdue, and waits out delays longer than one Node timer can hold; a recurring timer keeps an anchored
 * rhythm and fires once for slots it slept through.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { McpEventSubscriptionCompletedError } from "../McpServerConnection";
import timerEventSource from "./timer-event-source";
import { createTestEventEnvironment, recordEventStream, settleEvents } from "./workbench-event-test-environment";

test("a delay is stored as the absolute time it ends, so restarts and sleeps never reset it", () => {
  const { environment } = createTestEventEnvironment();
  assert.deepEqual(timerEventSource.accept({ in: "2h" }, { threadId: "t1" }, environment.now()), { at: "2026-11-14T02:00:00.000Z" });
  assert.throws(() => timerEventSource.accept({}, { threadId: "t1" }, environment.now()), /exactly one of at, in or every/u);
  assert.throws(() => timerEventSource.accept({ in: "soon" }, { threadId: "t1" }, environment.now()), /90s or 2h/u);
});

test("a timer fires once when due, then ends its subscription", async () => {
  const fixture = createTestEventEnvironment();
  const stream = recordEventStream(timerEventSource, { at: "2026-11-14T01:00:00.000Z" }, fixture.environment);
  await settleEvents();
  assert.equal(stream.isActive(), true);
  fixture.advance(59 * 60_000);
  await settleEvents();
  assert.equal(stream.events.length, 0);
  fixture.advance(60_000);
  await assert.rejects(stream.done, McpEventSubscriptionCompletedError);
  assert.equal(stream.events.length, 1);
  assert.deepEqual(stream.events[0]!.data, { at: "2026-11-14T01:00:00.000Z", firedAt: "2026-11-14T01:00:00.000Z" });
});

test("an overdue timer, such as one the daemon slept through, fires at once", async () => {
  const fixture = createTestEventEnvironment();
  const stream = recordEventStream(timerEventSource, { at: "2026-11-13T23:00:00.000Z" }, fixture.environment);
  await assert.rejects(stream.done, McpEventSubscriptionCompletedError);
  assert.equal(stream.events[0]?.data.firedAt, "2026-11-14T00:00:00.000Z");
});

test("a timer further off than one Node timer can hold waits in steps until it is due", async () => {
  const fixture = createTestEventEnvironment();
  const stream = recordEventStream(timerEventSource, { at: "2026-12-31T00:00:00.000Z" }, fixture.environment);
  await settleEvents();
  assert.deepEqual(fixture.pendingDelays(), [2_147_483_647]);
  fixture.advance(2_147_483_647);
  await settleEvents();
  assert.equal(stream.events.length, 0);
  fixture.advance(60 * 86_400_000);
  await assert.rejects(stream.done, McpEventSubscriptionCompletedError);
  assert.equal(stream.events.length, 1);
});

test("a recurring timer is anchored at subscribe time and rejects mixing or out-of-range intervals", () => {
  const { environment } = createTestEventEnvironment();
  assert.deepEqual(
    timerEventSource.accept({ every: "20m" }, { threadId: "t1" }, environment.now()),
    { every: "20m", from: "2026-11-14T00:00:00.000Z" },
  );
  assert.throws(() => timerEventSource.accept({ every: "20m", in: "5m" }, { threadId: "t1" }, environment.now()), /exactly one of at, in or every/u);
  assert.throws(() => timerEventSource.accept({ every: "5s" }, { threadId: "t1" }, environment.now()), /30s to 1d/u);
});

test("a recurring timer fires on every slot and stays subscribed", async () => {
  const fixture = createTestEventEnvironment();
  const stream = recordEventStream(timerEventSource, { every: "20m", from: "2026-11-14T00:00:00.000Z" }, fixture.environment);
  await settleEvents();
  fixture.advance(20 * 60_000);
  await settleEvents();
  fixture.advance(20 * 60_000);
  await settleEvents();
  assert.equal(stream.isActive(), true);
  assert.deepEqual(stream.events.map(event => event.data.at), ["2026-11-14T00:20:00.000Z", "2026-11-14T00:40:00.000Z"]);
});

test("a recurring timer that slept through several slots fires once, then keeps its rhythm", async () => {
  const fixture = createTestEventEnvironment();
  const stream = recordEventStream(timerEventSource, { every: "20m", from: "2026-11-13T22:55:00.000Z" }, fixture.environment);
  await settleEvents();
  assert.deepEqual(stream.events.map(event => event.data.at), ["2026-11-13T23:55:00.000Z"]);
  fixture.advance(15 * 60_000);
  await settleEvents();
  assert.deepEqual(stream.events.map(event => event.data.at), ["2026-11-13T23:55:00.000Z", "2026-11-14T00:15:00.000Z"]);
});

test("a resumed recurring timer does not refire the last slot it reported", async () => {
  const fixture = createTestEventEnvironment();
  const stream = recordEventStream(
    timerEventSource, { every: "20m", from: "2026-11-13T22:55:00.000Z" }, fixture.environment, { cursor: "2026-11-13T23:55:00.000Z" },
  );
  await settleEvents();
  assert.equal(stream.events.length, 0);
  fixture.advance(15 * 60_000);
  await settleEvents();
  assert.deepEqual(stream.events.map(event => [event.data.at, event.cursor]), [["2026-11-14T00:15:00.000Z", "2026-11-14T00:15:00.000Z"]]);
});
