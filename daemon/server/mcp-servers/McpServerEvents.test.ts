/*
 * No production exports. Tests protect MCP event subscriptions: one feed per distinct server, folder, event and arguments shared by
 * every subscribed thread, repeats dropped, events batched while a delivery runs, the hourly limit, failed and crash-interrupted
 * deliveries, threads that are gone, and subscriptions their server ends.
 */
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { compileWorkbenchDatabaseStatement, type WorkbenchDatabaseRow } from "workbench-shared/database/workbench-database-statements";
import { renderCreateTable } from "workbench-shared/database/schema/schema-definition";
import {
  mcpEventFeeds, mcpEventReceipts, mcpEventRemovalNotices, mcpEventSubscriptions, mcpServers,
} from "../lib/workbench/database/schema/mcp-server-schema";
import McpServerEvents, { type McpServerEventsOptions } from "./McpServerEvents";
import { McpEventSubscriptionTerminatedError, type McpEventRequest, type McpEventStreamListener, type McpServerEventsPort } from "./McpServerConnection";

const settle = async () => { for (let round = 0; round < 30; round += 1) await new Promise(resolve => setImmediate(resolve)); };

function setup(options: Partial<McpServerEventsOptions> & { beforeWrite?: () => Promise<void> } = {}) {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  const tables = Object.fromEntries([mcpServers, mcpEventSubscriptions, mcpEventFeeds, mcpEventReceipts, mcpEventRemovalNotices]
    .map(table => [table.name, table] as const));
  for (const table of Object.values(tables)) database.exec(renderCreateTable(table));
  database.prepare("INSERT INTO mcp_servers (id, name, transport, allow_all, created_at) VALUES ('discord-id', 'discord', 'cli', 0, 1)").run();
  const port: McpServerEventsOptions["database"] = {
    query: async <Row extends WorkbenchDatabaseRow>(query: Parameters<McpServerEventsOptions["database"]["query"]>[0]) => {
      const compiled = compileWorkbenchDatabaseStatement(tables, query);
      return database.prepare(compiled.sql).all(...compiled.parameters) as Row[];
    },
    executeTransaction: async statements => {
      if (statements.some(statement => statement.kind === "insert" && statement.tableName === "mcp_event_subscriptions")) await options.beforeWrite?.();
      return database.transaction(() => {
        let changes = 0;
        for (const statement of statements) {
          const compiled = compileWorkbenchDatabaseStatement(tables, statement);
          changes += database.prepare(compiled.sql).run(...compiled.parameters).changes;
        }
        return { changes };
      })();
    },
  };
  const streams: { request: McpEventRequest; listener: McpEventStreamListener; signal: AbortSignal; fail: (error: Error) => void }[] = [];
  const server: McpServerEventsPort = {
    list: async () => [],
    poll: async () => { throw new Error("push only"); },
    stream: (request, listener, signal) => new Promise<void>((resolve, reject) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      // Like a real connection, an ended stream's notifications no longer reach its listener.
      const live = <Args extends unknown[]>(deliver: (...args: Args) => void) => (...args: Args) => { if (!signal.aborted) deliver(...args); };
      streams.push({
        request, signal, fail: reject,
        listener: { active: live(listener.active), event: live(listener.event), heartbeat: live(listener.heartbeat), error: live(listener.error) },
      });
    }),
  };
  const delivered: { threadId: string; message: string }[] = [];
  const logged: string[] = [];
  const live = new Set(["t1", "t2"]);
  let now = 1_000_000;
  const { beforeWrite: _gate, ...overrides } = options;
  const create = () => new McpServerEvents({
    database: port,
    log: entry => { logged.push(`${entry.subject} ${entry.status}`); },
    events: async () => server,
    serverName: async () => "discord",
    deliver: async (threadId, input) => { delivered.push({ threadId, message: input.message }); },
    present: async (_threadId, text) => text,
    isLive: async threadId => live.has(threadId),
    now: () => now,
    // Feeds never back off within these tests.
    wait: (_ms, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    ...overrides,
  });
  return {
    database, streams, delivered, logged, live, create,
    advance: (ms: number) => { now += ms; },
    close: () => database.close(),
  };
}

const event = (eventId: string, data: Record<string, unknown> = {}) => ({ eventId, name: "message.mention", timestamp: "2026-11-13T00:00:00Z", data, cursor: `after-${eventId}` });

/** Subscribe, letting the server accept a new stream the way it would. */
async function subscribe(fixture: ReturnType<typeof setup>, events: McpServerEvents, threadId: string, args: Record<string, unknown>, maxPerHour = 10) {
  const before = fixture.streams.length;
  const pending = events.subscribe({ serverId: "discord-id", folderProjectId: null, event: "message.mention", delivery: "push", threadId, arguments: args, maxPerHour });
  await settle();
  if (fixture.streams.length > before) fixture.streams.at(-1)!.listener.active({ cursor: "c0", truncated: false });
  return await pending;
}

test("threads subscribing with equal arguments share one feed, each hears an event once, and a replayed event is dropped", async () => {
  const fixture = setup();
  const events = fixture.create();
  try {
    await subscribe(fixture, events, "t1", { channel: "1", mentions: true });
    await subscribe(fixture, events, "t2", { mentions: true, channel: "1" });
    assert.equal(fixture.streams.length, 1, "argument order does not split the feed");
    await subscribe(fixture, events, "t2", { channel: "2" });
    assert.equal(fixture.streams.length, 2);

    fixture.streams[0]!.listener.event(event("m1", { text: "hi" }));
    await settle();
    fixture.streams[0]!.listener.event(event("m1", { text: "hi" }));
    await settle();
    assert.deepEqual(fixture.delivered.map(entry => entry.threadId).sort(), ["t1", "t2"]);
    assert.match(fixture.delivered[0]!.message, /1 event from discord[\s\S]*"m1"[\s\S]*"text":"hi"/u);
    assert.equal(fixture.database.prepare("SELECT cursor FROM mcp_event_feeds").all().length, 2);
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("a user removal never wakes its thread: the notice waits for the thread's next input and goes once admitted", async () => {
  const changed: string[][] = [];
  const fixture = setup({ changed: threadIds => { changed.push([...threadIds]); } });
  const events = fixture.create();
  const target = { harness: "codex", threadId: "t1" } as never;
  const collect = () => events.contextSource.collect(target, "input" as never, new AbortController().signal);
  try {
    const { subscription } = await subscribe(fixture, events, "t1", { channel: "1" });
    await subscribe(fixture, events, "t2", { channel: "1" });
    assert.equal(await events.removeByUser({ subscriptionId: subscription.id }), 1);
    await settle();
    assert.deepEqual(fixture.delivered, []);
    assert.equal(fixture.streams[0]!.signal.aborted, false, "t2 still listens on the shared feed");
    assert.equal(await events.listening("t1"), false);
    assert.deepEqual(changed.at(-1), ["t1"]);

    const [notice] = await collect();
    assert.match(notice!.text, /removed[\s\S]*discord message\.mention \{"channel":"1"\}/u);
    assert.equal((await collect()).length, 1, "an input that was not admitted leaves the notice for the next one");
    await notice!.admitted?.();
    assert.deepEqual(await collect(), []);

    assert.equal(await events.removeByUser({ serverId: "discord-id" }), 1, "the settings kill switch is a user removal too");
    assert.equal(fixture.streams[0]!.signal.aborted, true, "the feed stops with its last subscription");
    assert.equal((await events.contextSource.collect({ harness: "codex", threadId: "t2" } as never, "input" as never, new AbortController().signal)).length, 1);
    assert.deepEqual(fixture.delivered, []);
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("a new feed's first batch, stored before its subscription is, keeps the feed running", async () => {
  let release!: () => void;
  const stored = new Promise<void>(resolve => { release = resolve; });
  const fixture = setup({ beforeWrite: async () => await stored });
  const events = fixture.create();
  try {
    const pending = events.subscribe({
      serverId: "discord-id", folderProjectId: null, event: "message.mention", delivery: "push", threadId: "t1", arguments: {}, maxPerHour: 3,
    });
    await settle();
    fixture.streams[0]!.listener.active({ cursor: "c0", truncated: false });
    await settle();
    release();
    await pending;
    assert.equal(fixture.streams[0]!.signal.aborted, false);
    fixture.streams[0]!.listener.event(event("m1"));
    await settle();
    assert.equal(fixture.delivered.length, 1);
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("events arriving while a delivery runs go out together as the next single message", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sent: string[] = [];
  const fixture = setup({ deliver: async (_threadId, input) => { sent.push(input.message); if (sent.length === 1) await gate; } });
  const events = fixture.create();
  try {
    await subscribe(fixture, events, "t1", {});
    const listener = fixture.streams[0]!.listener;
    listener.event(event("m1"));
    await settle();
    listener.event(event("m2"));
    listener.event(event("m3"));
    await settle();
    assert.equal(sent.length, 1);
    release();
    await settle();
    assert.equal(sent.length, 2);
    assert.match(sent[1]!, /^2 events from discord/u);
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("a subscription over its hourly limit delivers what fits, then is removed with a note saying why", async () => {
  const fixture = setup();
  const events = fixture.create();
  try {
    await subscribe(fixture, events, "t1", {}, 2);
    fixture.streams[0]!.listener.event(event("m1"));
    await settle();
    fixture.advance(30 * 60_000);
    fixture.streams[0]!.listener.event(event("m2"));
    fixture.streams[0]!.listener.event(event("m3"));
    await settle();
    const text = fixture.delivered.map(entry => entry.message).join("\n");
    assert.match(text, /"m1"[\s\S]*"m2"/u);
    assert.doesNotMatch(text, /"m3"/u);
    assert.match(text, /more than 2 events in an hour/u);
    assert.deepEqual(await events.list({ threadId: "t1" }), []);
    assert.equal(fixture.streams[0]!.signal.aborted, true, "a feed nobody subscribes to stops");
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("a failed delivery keeps its events pending for the next one", async () => {
  let failing = true;
  const sent: string[] = [];
  const fixture = setup({ deliver: async (_threadId, input) => { if (failing) throw new Error("draining"); sent.push(input.message); } });
  const events = fixture.create();
  try {
    await subscribe(fixture, events, "t1", {});
    fixture.streams[0]!.listener.event(event("m1"));
    await settle();
    failing = false;
    fixture.streams[0]!.listener.event(event("m2"));
    await settle();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /^2 events from discord[\s\S]*"m1"[\s\S]*"m2"/u);
    assert.deepEqual(fixture.logged, ["event delivery to t1 failed"]);
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("on start, pending events are delivered and feeds resume, while deliveries a crash interrupted are dropped, never repeated", async () => {
  const fixture = setup();
  const first = fixture.create();
  await subscribe(fixture, first, "t1", {});
  await first.dispose();
  const [subscription] = fixture.database.prepare("SELECT id FROM mcp_event_subscriptions").all() as { id: string }[];
  const receipt = fixture.database.prepare(`
    INSERT INTO mcp_event_receipts (subscription_id, event_id, state, occurred_at, data, received_at) VALUES (?, ?, ?, 't', '{}', 1)
  `);
  receipt.run(subscription!.id, "interrupted", "dispatching");
  receipt.run(subscription!.id, "waiting", "pending");
  const second = fixture.create();
  try {
    await second.start();
    await settle();
    assert.equal(fixture.delivered.length, 1);
    assert.match(fixture.delivered[0]!.message, /"waiting"/u);
    assert.doesNotMatch(fixture.delivered[0]!.message, /"interrupted"/u);
    assert.equal(fixture.streams.at(-1)?.request.cursor, "c0", "the feed resumes from its stored cursor");
    fixture.streams.at(-1)!.listener.event(event("interrupted"));
    await settle();
    assert.equal(fixture.delivered.length, 1, "the dropped event stays known, so a replay of it is not delivered");
    assert.deepEqual(fixture.logged, ["event delivery interrupted by restart lost"]);
  } finally {
    await second.dispose();
    fixture.close();
  }
});

test("a thread that is gone loses its subscriptions, and one the server ends is removed with a note", async () => {
  const fixture = setup();
  const events = fixture.create();
  try {
    await subscribe(fixture, events, "t1", { channel: "gone" });
    await subscribe(fixture, events, "t2", { channel: "ended" });
    fixture.live.delete("t1");
    fixture.streams[0]!.listener.event(event("m1"));
    await settle();
    assert.deepEqual(await events.list({ threadId: "t1" }), []);
    assert.equal(fixture.streams[0]!.signal.aborted, true);
    assert.equal(fixture.delivered.length, 0);

    fixture.streams[1]!.fail(new McpEventSubscriptionTerminatedError("The server ended the subscription: Forbidden (-32024)"));
    await settle();
    assert.deepEqual(await events.list({ threadId: "t2" }), []);
    assert.match(fixture.delivered[0]!.message, /Forbidden[\s\S]*was removed/u);
    assert.equal(events.holdsAny(), false);
  } finally {
    await events.dispose();
    fixture.close();
  }
});
