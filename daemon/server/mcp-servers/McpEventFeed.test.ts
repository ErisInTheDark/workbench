/*
 * No production exports. Tests protect one event feed's lifetime: batches stored in order before its cursor moves, a silent stream
 * reopened from the stored cursor after three granted heartbeats (or the default window) unless its source sends no heartbeats, one capped backoff, a refused first attempt versus a resumed
 * feed, termination, and poll pacing.
 */
import assert from "node:assert/strict";
import test from "node:test";
import McpEventFeed, { MCP_EVENT_FEED_TIMING, type McpEventFeedBatch, type McpEventFeedOptions } from "./McpEventFeed";
import {
  McpEventSubscriptionTerminatedError, type McpEventRequest, type McpEventStreamListener, type McpServerEventsPort,
} from "./McpServerConnection";

/** Lets every pending promise chain run; no time passes. */
const settle = async () => { for (let round = 0; round < 20; round += 1) await new Promise(resolve => setImmediate(resolve)); };

function fakeClock() {
  let now = 0;
  const timers: { at: number; resolve: () => void }[] = [];
  const waits: number[] = [];
  const wait: NonNullable<McpEventFeedOptions["wait"]> = (ms, signal) => new Promise<void>((resolve, reject) => {
    waits.push(ms);
    if (signal.aborted) return reject(signal.reason);
    const timer = { at: now + ms, resolve };
    timers.push(timer);
    signal.addEventListener("abort", () => {
      timers.splice(timers.indexOf(timer), 1);
      reject(signal.reason);
    }, { once: true });
  });
  return {
    now: () => now,
    wait,
    /** Waits other than the stream watchdog's: backoffs and poll pauses. */
    pauses: () => waits.filter(ms => ms !== MCP_EVENT_FEED_TIMING.silenceMs),
    async advance(ms: number) {
      now += ms;
      for (const timer of timers.filter(entry => entry.at <= now)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.resolve();
      }
      await settle();
    },
  };
}

function fakeServer() {
  const streams: { request: McpEventRequest; listener: McpEventStreamListener; signal: AbortSignal; end: () => void; fail: (error: Error) => void }[] = [];
  const polls: McpEventRequest[] = [];
  const pollResults: Awaited<ReturnType<McpServerEventsPort["poll"]>>[] = [];
  const port: McpServerEventsPort = {
    list: async () => [],
    poll: async request => {
      polls.push(request);
      const next = pollResults.shift();
      if (!next) throw new Error("poll failed");
      return next;
    },
    stream: (request, listener, signal) => new Promise<void>((resolve, reject) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      streams.push({ request, listener, signal, end: resolve, fail: reject });
    }),
  };
  return { port, streams, polls, pollResults };
}

const occurrence = (eventId: string, cursor: string) => ({ eventId, name: "message.mention", timestamp: "t", data: {}, cursor });

function feed(server: ReturnType<typeof fakeServer>, clock: ReturnType<typeof fakeClock>, options: Partial<McpEventFeedOptions> = {}) {
  const stored: McpEventFeedBatch[] = [];
  const failures: unknown[] = [];
  const terminations: Error[] = [];
  const instance = new McpEventFeed({
    events: async () => server.port,
    subscription: { name: "message.mention", arguments: { channel: "1" } },
    delivery: "push",
    cursor: "stored",
    receive: async batch => { stored.push(batch); },
    terminated: error => { terminations.push(error); },
    failed: error => { failures.push(error); },
    now: clock.now,
    wait: clock.wait,
    ...options,
  }).start();
  return { instance, stored, failures, terminations };
}

test("a push feed confirms on the server's acceptance and stores each batch in order before its cursor moves", async () => {
  const server = fakeServer();
  const clock = fakeClock();
  const { instance, stored } = feed(server, clock, {
    receive: async batch => {
      assert.equal(instance.cursor, stored.at(-1)?.cursor ?? "stored", "the cursor waits for the batch before it to be stored");
      stored.push(batch);
    },
  });
  await settle();
  assert.equal(server.streams[0]?.request.cursor, "stored");
  server.streams[0]!.listener.active({ cursor: "c0", truncated: true });
  await instance.ready;
  server.streams[0]!.listener.event(occurrence("e1", "c1"));
  server.streams[0]!.listener.heartbeat("c2");
  await settle();
  assert.deepEqual(stored.map(batch => [batch.occurrences.map(event => event.eventId), batch.cursor, batch.truncated]), [
    [[], "c0", true], [["e1"], "c1", false], [[], "c2", false],
  ]);
  assert.equal(instance.cursor, "c2");
  await instance.stop();
});

test("a silent stream is dead: it reopens from the last stored cursor after the backoff", async () => {
  const server = fakeServer();
  const clock = fakeClock();
  const { instance, failures } = feed(server, clock);
  await settle();
  server.streams[0]!.listener.active({ cursor: "c0", truncated: false });
  server.streams[0]!.listener.event(occurrence("e1", "c1"));
  await settle();
  await clock.advance(MCP_EVENT_FEED_TIMING.silenceMs - 1);
  assert.equal(server.streams[0]!.signal.aborted, false, "a heartbeat interval of quiet is not death");
  await clock.advance(1);
  assert.equal(server.streams[0]!.signal.aborted, true);
  assert.match(String(failures[0]), /silent/u);
  assert.equal(server.streams.length, 1, "no reconnect before the backoff");
  await clock.advance(MCP_EVENT_FEED_TIMING.backoffBaseMs);
  assert.equal(server.streams[1]?.request.cursor, "c1");
  await instance.stop();
});

test("a stream whose server granted a heartbeat interval is dead only after three of them pass in silence", async () => {
  const server = fakeServer();
  const clock = fakeClock();
  const { instance, failures } = feed(server, clock);
  await settle();
  server.streams[0]!.listener.active({ cursor: "c0", truncated: false, heartbeatMs: 90_000 });
  await settle();
  await clock.advance(3 * 90_000 - 1);
  assert.equal(server.streams[0]!.signal.aborted, false, "a slow granted heartbeat is not death at the default window");
  await clock.advance(1);
  assert.equal(server.streams[0]!.signal.aborted, true);
  assert.match(String(failures[0]), /silent/u);
  await instance.stop();
});

test("a stream from an in-process source, which sends no heartbeats, is never treated as dead for being quiet", async () => {
  const server = fakeServer();
  const clock = fakeClock();
  const { instance, failures } = feed(server, clock, { events: async () => ({ ...server.port, heartbeats: false }) });
  await settle();
  server.streams[0]!.listener.active({ cursor: "c0", truncated: false });
  await settle();
  await clock.advance(10 * MCP_EVENT_FEED_TIMING.silenceMs);
  assert.equal(server.streams[0]!.signal.aborted, false);
  assert.deepEqual(failures, []);
  await instance.stop();
});

test("retries back off from 5 seconds, doubling to at most 5 minutes", async () => {
  const server = fakeServer();
  const clock = fakeClock();
  const { instance } = feed(server, clock, { accepted: true });
  for (let attempt = 0; attempt < 9; attempt += 1) {
    await settle();
    server.streams.at(-1)!.fail(new Error("connection closed"));
    await settle();
    await clock.advance(MCP_EVENT_FEED_TIMING.backoffMaxMs);
  }
  assert.deepEqual(clock.pauses(), [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
  await instance.stop();
});

test("a refused first attempt rejects the subscription and stops; a feed accepted before keeps retrying", async () => {
  const server = fakeServer();
  const clock = fakeClock();
  const fresh = feed(server, clock);
  await settle();
  server.streams[0]!.fail(new Error("Invalid params"));
  await assert.rejects(fresh.instance.ready, /Invalid params/u);
  await clock.advance(MCP_EVENT_FEED_TIMING.backoffMaxMs);
  assert.equal(server.streams.length, 1, "a refused subscription never retries");

  const resumed = feed(server, clock, { accepted: true });
  await settle();
  server.streams[1]!.fail(new Error("not running yet"));
  await settle();
  await clock.advance(MCP_EVENT_FEED_TIMING.backoffBaseMs);
  assert.equal(server.streams.length, 3);
  assert.equal(resumed.failures.length, 1);
  await resumed.instance.stop();
});

test("a subscription the server terminates stops the feed and reports why", async () => {
  const server = fakeServer();
  const clock = fakeClock();
  const { instance, terminations } = feed(server, clock);
  await settle();
  server.streams[0]!.listener.active({ cursor: null, truncated: false });
  await instance.ready;
  server.streams[0]!.fail(new McpEventSubscriptionTerminatedError("revoked"));
  await settle();
  assert.deepEqual(terminations.map(error => error.message), ["revoked"]);
  await clock.advance(MCP_EVENT_FEED_TIMING.backoffMaxMs);
  assert.equal(server.streams.length, 1);
});

test("polling follows the server's pace, never faster than the floor, and drains a backlog at once", async () => {
  const server = fakeServer();
  const clock = fakeClock();
  const batch = (cursor: string, extra: { hasMore?: boolean; nextPollMs?: number }) => ({
    events: [occurrence(`at-${cursor}`, cursor)], cursor, truncated: false, hasMore: extra.hasMore ?? false, ...extra,
  });
  server.pollResults.push(batch("p1", { hasMore: true }), batch("p2", { nextPollMs: 10 }), batch("p3", {}));
  const { instance, stored } = feed(server, clock, { delivery: "poll" });
  await instance.ready;
  await settle();
  await clock.advance(0);
  assert.deepEqual(server.polls.map(poll => poll.cursor), ["stored", "p1"], "a backlog is polled again at once");
  await clock.advance(MCP_EVENT_FEED_TIMING.pollFloorMs - 1);
  assert.equal(server.polls.length, 2, "a 10 ms pace is held to the floor");
  await clock.advance(1);
  assert.deepEqual(server.polls.map(poll => poll.cursor), ["stored", "p1", "p2"]);
  assert.deepEqual(clock.pauses().slice(0, 3), [0, MCP_EVENT_FEED_TIMING.pollFloorMs, MCP_EVENT_FEED_TIMING.pollDefaultMs]);
  assert.deepEqual(stored.map(entry => entry.cursor), ["p1", "p2", "p3"]);
  await instance.stop();
});
