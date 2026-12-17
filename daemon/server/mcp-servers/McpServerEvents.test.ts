/*
 * No production exports. Tests protect MCP event subscriptions: one feed per distinct server, folder, event and arguments shared by
 * every subscribed thread, repeats dropped, events batched while a delivery runs, the hourly limit, failed and crash-interrupted
 * deliveries, held threads' events waiting for release, coalescing events read as their newest and a count, threads that are gone, subscriptions their server ends or that complete, filters that let a thread sleep through a
 * batch or wake it, which subscriptions keep the daemon awake, delivery details riding with batches and surviving renewal, edits
 * changing a subscription in place or moving it to a new feed only once the server accepts it, ids resolving only among the
 * caller's own subscriptions, and user pauses dropping or holding events as each subscription asked, keeping nobody awake and
 * notifying without waking.
 */
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { compileWorkbenchDatabaseStatement, type WorkbenchDatabaseRow } from "workbench-shared/database/workbench-database-statements";
import { renderCreateTable } from "workbench-shared/database/schema/schema-definition";
import databaseReleases from "workbench-shared/workbench/database/schema/releases";
import { installWorkbenchDatabaseSchema } from "../database/workbench-database-schema";
import {
  mcpEventFeeds, mcpEventNotices, mcpEventReceipts, mcpEventSubscriptions, mcpServers,
} from "../lib/workbench/database/schema/mcp-server-schema";
import { WorkbenchEventDelivery } from "workbench-shared/workbench/thread/thread-event-delivery";
import McpServerEvents, { type McpServerEventsOptions } from "./McpServerEvents";
import {
  McpEventSubscriptionCompletedError, McpEventSubscriptionTerminatedError, type McpEventRequest, type McpEventStreamListener,
  type McpServerEventsPort,
} from "./McpServerConnection";

const settle = async () => { for (let round = 0; round < 30; round += 1) await new Promise(resolve => setImmediate(resolve)); };

function setup(options: Partial<McpServerEventsOptions> & { beforeWrite?: () => Promise<void> } = {}) {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  const tables = Object.fromEntries([mcpServers, mcpEventSubscriptions, mcpEventFeeds, mcpEventReceipts, mcpEventNotices]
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
async function subscribe(
  fixture: ReturnType<typeof setup>, events: McpServerEvents, threadId: string, args: Record<string, unknown>, maxPerHour = 10,
  { keepAwake = false, holdWhilePaused = false, filter = null, deliveryDetails = null, title = null, eventDescription = "A mention." }: {
    keepAwake?: boolean; holdWhilePaused?: boolean; filter?: string | null; deliveryDetails?: string | null; title?: string | null;
    eventDescription?: string;
  } = {},
) {
  const before = fixture.streams.length;
  const pending = events.subscribe({
    serverId: "discord-id", folderProjectId: null, event: "message.mention", delivery: "push", threadId, arguments: args, maxPerHour,
    keepAwake, holdWhilePaused, filter, deliveryDetails, title, eventDescription,
  });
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

test("delivery details ride with each batch, survive renewal without them, and edits by short id reach the next batch", async () => {
  const fixture = setup();
  const events = fixture.create();
  try {
    const { subscription } = await subscribe(fixture, events, "t1", { channel: "1" }, 10, { deliveryDetails: "check CI on PR 42" });
    const shortId = subscription.id.slice(0, 8);
    fixture.streams[0]!.listener.event(event("m1"));
    await settle();
    const first = WorkbenchEventDelivery.read(fixture.delivered[0]!.message)!.batches[0]!;
    assert.deepEqual({ id: first.id, details: first.deliveryDetails, events: first.events.map(entry => entry.id) },
      { id: shortId, details: "check CI on PR 42", events: ["m1"] });

    await subscribe(fixture, events, "t1", { channel: "1" }, 20);
    await events.edit({ threadId: "t1", id: shortId.toUpperCase(), deliveryDetails: "  " });
    assert.equal((await events.list({ threadId: "t1" }))[0]!.deliveryDetails, null, "empty text clears");
    await subscribe(fixture, events, "t1", { channel: "1" }, 20, { deliveryDetails: "ping parent" });
    assert.equal((await events.list({ threadId: "t1" }))[0]!.deliveryDetails, "ping parent", "renewal with details replaces them");
    await events.edit({ threadId: "t1", id: subscription.id, deliveryDetails: "merge it", title: "Merge watch" });
    fixture.streams[0]!.listener.event(event("m2"));
    await settle();
    const second = WorkbenchEventDelivery.read(fixture.delivered[1]!.message)!.batches[0]!;
    assert.deepEqual({ title: second.title, details: second.deliveryDetails }, { title: "Merge watch", details: "merge it" });
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("renewing without delivery details keeps them", async () => {
  const fixture = setup();
  const events = fixture.create();
  try {
    await subscribe(fixture, events, "t1", { channel: "1" }, 10, { deliveryDetails: "check CI" });
    await subscribe(fixture, events, "t1", { channel: "1" }, 20);
    const [kept] = await events.list({ threadId: "t1" });
    assert.equal(kept!.maxPerHour, 20);
    assert.equal(kept!.deliveryDetails, "check CI");
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("a subscription keeps its title and the event description it was approved with; renewing retitles, edits return both", async () => {
  const fixture = setup();
  const events = fixture.create();
  try {
    await subscribe(fixture, events, "t1", { channel: "1" }, 10, { title: "Deploy failures", eventDescription: "A mention in a channel." });
    await subscribe(fixture, events, "t1", { channel: "1" }, 10);
    assert.equal((await events.list({ threadId: "t1" }))[0]!.title, "Deploy failures", "renewing without a title keeps it");
    const { subscription } = await subscribe(fixture, events, "t1", { channel: "1" }, 10, { title: "Deploy triage", eventDescription: "Mentions." });
    assert.equal(subscription.title, "Deploy triage");
    const edited = await events.edit({ threadId: "t1", id: subscription.id, deliveryDetails: "Triage it." });
    assert.deepEqual({ title: edited.title, eventDescription: edited.eventDescription, deliveryDetails: edited.deliveryDetails },
      { title: "Deploy triage", eventDescription: "Mentions.", deliveryDetails: "Triage it." });
  } finally {
    await events.dispose();
    fixture.close();
  }
});

/** Edit with new arguments, letting the server accept the stream they open the way it would. */
async function move(fixture: ReturnType<typeof setup>, events: McpServerEvents, input: Parameters<McpServerEvents["edit"]>[0]) {
  const before = fixture.streams.length;
  const pending = events.edit(input);
  await settle();
  if (fixture.streams.length > before) fixture.streams.at(-1)!.listener.active({ cursor: "c0", truncated: false });
  return await pending;
}

test("an edit changes limit, wakefulness and filter in place, and new arguments move the subscription to their feed under its id", async () => {
  const fixture = setup();
  const events = fixture.create();
  try {
    const { subscription } = await subscribe(fixture, events, "t1", { channel: "1" }, 10, { title: "Pings", deliveryDetails: "reply" });
    await subscribe(fixture, events, "t2", { channel: "1" });
    await events.edit({ threadId: "t1", id: subscription.id, maxPerHour: 4, keepAwake: true, filter: "node triage.mjs" });
    assert.equal(fixture.streams.length, 1, "settings alone open no feed");
    assert.equal(events.holdsAwake(), true);
    await events.edit({ threadId: "t1", id: subscription.id, filter: "" });

    const moved = await move(fixture, events, { threadId: "t1", id: subscription.id, arguments: { channel: "2" } });
    assert.deepEqual(
      { id: moved.id, arguments: moved.arguments, title: moved.title, details: moved.deliveryDetails, limit: moved.maxPerHour, filter: moved.filter },
      { id: subscription.id, arguments: "{\"channel\":\"2\"}", title: "Pings", details: "reply", limit: 4, filter: null },
    );
    assert.equal(fixture.streams[0]!.signal.aborted, false, "t2 still listens on the feed it left");
    fixture.streams[0]!.listener.event(event("old"));
    fixture.streams[1]!.listener.event(event("new"));
    await settle();
    assert.deepEqual(fixture.delivered.map(entry => [entry.threadId, WorkbenchEventDelivery.read(entry.message)!.batches[0]!.events[0]!.id]).sort(),
      [["t1", "new"], ["t2", "old"]]);

    await move(fixture, events, { threadId: "t1", id: subscription.id, arguments: { channel: "3" } });
    assert.equal(fixture.streams[1]!.signal.aborted, true, "a feed its last subscription left stops");
    assert.equal(events.holdsAwake(), true, "wakefulness follows the subscription to its new feed");
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("an edit whose new feed the server refuses, or that the thread already holds, leaves the subscription as it was", async () => {
  const fixture = setup();
  const events = fixture.create();
  try {
    const { subscription } = await subscribe(fixture, events, "t1", { channel: "1" });
    await subscribe(fixture, events, "t1", { channel: "2" });
    await assert.rejects(events.edit({ threadId: "t1", id: subscription.id, arguments: { channel: "2" } }), /already subscribes/u);

    const refused = events.edit({ threadId: "t1", id: subscription.id, arguments: { channel: "nope" }, maxPerHour: 99 });
    await settle();
    fixture.streams.at(-1)!.fail(new McpEventSubscriptionTerminatedError("The server refused the subscription."));
    await assert.rejects(refused, /refused/u);
    const [kept] = await events.list({ threadId: "t1" });
    assert.deepEqual({ arguments: kept!.arguments, limit: kept!.maxPerHour }, { arguments: "{\"channel\":\"1\"}", limit: 10 });
    assert.equal(fixture.streams[0]!.signal.aborted, false, "its own feed keeps running");
    fixture.streams[0]!.listener.event(event("m1"));
    await settle();
    assert.equal(fixture.delivered.length, 1);
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("ids resolve only among the caller's own subscriptions, and unknown ids reject before anything is removed", async () => {
  const fixture = setup();
  const events = fixture.create();
  try {
    const first = (await subscribe(fixture, events, "t1", { channel: "1" })).subscription;
    const second = (await subscribe(fixture, events, "t1", { channel: "2" })).subscription;
    const other = (await subscribe(fixture, events, "t2", { channel: "1" })).subscription;
    await assert.rejects(events.edit({ threadId: "t1", id: other.id.slice(0, 8), deliveryDetails: "x" }), /no subscription/u);
    await assert.rejects(events.unsubscribe({ threadId: "t1", ids: [first.id.slice(0, 8), "deadbeef"] }), /no subscription deadbeef/u);
    assert.equal((await events.list({ threadId: "t1" })).length, 2, "a rejected removal removes nothing");

    const removed = await events.unsubscribe({ threadId: "t1", ids: [first.id.slice(0, 8), first.id] });
    assert.deepEqual(removed.map(subscription => subscription.id), [first.id], "the same subscription named twice goes once");
    assert.deepEqual((await events.list({ threadId: "t1" })).map(subscription => subscription.id), [second.id]);
    assert.equal((await events.list({ threadId: "t2" })).length, 1);
    assert.equal(fixture.streams[0]!.signal.aborted, false, "t2 still listens on the shared feed");

    await events.unsubscribe({ threadId: "t1", serverId: "discord-id" });
    assert.deepEqual(await events.list({ threadId: "t1" }), []);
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
    assert.deepEqual(await events.list({ threadId: "t1" }), []);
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
      keepAwake: false, holdWhilePaused: false, filter: null, deliveryDetails: null, title: null, eventDescription: "A mention.",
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

test("a held thread's events and notes wait, survive a restart, and go out together once it is released", async () => {
  const held = new Set(["t1"]);
  const fixture = setup({ held: async threadId => held.has(threadId) });
  const first = fixture.create();
  await subscribe(fixture, first, "t1", {}, 10);
  fixture.streams[0]!.listener.event(event("m1"));
  await settle();
  first.release("t1");
  await settle();
  assert.equal(fixture.delivered.length, 0, "released while still held, nothing goes");
  await first.dispose();

  const second = fixture.create();
  try {
    await second.start();
    await settle();
    fixture.streams.at(-1)!.listener.active({ cursor: "c1", truncated: true });
    fixture.streams.at(-1)!.listener.event(event("m2"));
    await settle();
    assert.equal(fixture.delivered.length, 0);
    second.release("t2");
    held.delete("t1");
    second.release("t1");
    await settle();
    assert.equal(fixture.delivered.length, 1);
    assert.match(fixture.delivered[0]!.message, /^2 events from discord[\s\S]*"m1"[\s\S]*"m2"[\s\S]*may have missed events/u);
    second.release("t1");
    await settle();
    assert.equal(fixture.delivered.length, 1, "a release with nothing held sends nothing");
  } finally {
    await second.dispose();
    fixture.close();
  }
});

test("a coalescing event's held batch goes out as only its newest event with a count, and every event is delivered", async () => {
  const held = new Set(["t1"]);
  const fixture = setup({ held: async threadId => held.has(threadId), coalesces: () => true });
  const events = fixture.create();
  try {
    await subscribe(fixture, events, "t1", {}, 10);
    for (const id of ["m1", "m2", "m3"]) fixture.streams[0]!.listener.event(event(id));
    await settle();
    held.delete("t1");
    events.release("t1");
    await settle();
    assert.equal(fixture.delivered.length, 1);
    const message = fixture.delivered[0]!.message;
    assert.match(message, /2 earlier events[\s\S]*"m3"/u);
    assert.ok(!message.includes("\"m1\"") && !message.includes("\"m2\""), "earlier events are counted, not listed");
    assert.deepEqual(fixture.database.prepare("SELECT DISTINCT state FROM mcp_event_receipts").all(), [{ state: "delivered" }]);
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
    assert.equal(events.holdsAwake(), false);
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("upgrading keeps stored subscriptions, their receipts and removal notices, listening without keeping the daemon awake", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database, { targetVersion: databaseReleases.proposalSizes.version });
    database.prepare("INSERT INTO mcp_servers (id, name, transport, allow_all, created_at) VALUES ('discord-id', 'discord', 'cli', 0, 1)").run();
    database.prepare("INSERT INTO mcp_server_allowed (server_id, kind, name) VALUES ('discord-id', 'event', 'message.mention')").run();
    database.prepare("INSERT INTO mcp_server_allowed (server_id, kind, name) VALUES ('discord-id', 'tool', 'send')").run();
    database.prepare(`
      INSERT INTO mcp_event_subscriptions (id, server_id, folder_project_id, thread_id, event_name, arguments, feed_key, delivery, max_per_hour, created_at)
      VALUES ('s1', 'discord-id', NULL, 't1', 'message.mention', '{}', 'key', 'push', 3, 1)
    `).run();
    database.prepare(`
      INSERT INTO mcp_event_receipts (subscription_id, event_id, state, occurred_at, data, received_at) VALUES ('s1', 'm1', 'pending', 't', '{}', 1)
    `).run();
    database.prepare(`
      INSERT INTO mcp_event_removal_notices (id, thread_id, server_name, event_name, arguments, created_at) VALUES ('n1', 't1', 'discord', 'x', '{}', 1)
    `).run();

    installWorkbenchDatabaseSchema(database);

    assert.deepEqual(database.prepare("SELECT id, keep_awake, filter, title, event_description FROM mcp_event_subscriptions").all(),
      [{ id: "s1", keep_awake: 0, filter: null, title: null, event_description: null }]);
    assert.deepEqual(database.prepare("SELECT event_id FROM mcp_event_receipts").all(), [{ event_id: "m1" }]);
    assert.deepEqual(database.prepare("SELECT id, kind, detail FROM mcp_event_removal_notices").all(), [{ id: "n1", kind: "removed", detail: null }]);
    // Server-wide event always-allows became per-thread grants, so none survive; allowed tools stay.
    assert.deepEqual(database.prepare("SELECT server_id, name FROM mcp_server_allowed").all(), [{ server_id: "discord-id", name: "send" }]);
    database.prepare(`
      INSERT INTO mcp_event_subscriptions (id, server_id, thread_id, event_name, arguments, feed_key, delivery, max_per_hour, created_at)
      VALUES ('s2', 'wb', 't1', 'timer', '{}', 'wb-key', 'push', 3, 1)
    `).run();
  } finally {
    database.close();
  }
});

test("a one-shot subscription that completes delivers its event as the only message, then is gone", async () => {
  const fixture = setup();
  const events = fixture.create();
  try {
    await subscribe(fixture, events, "t1", {});
    fixture.streams[0]!.listener.event(event("fired"));
    fixture.streams[0]!.fail(new McpEventSubscriptionCompletedError("The timer fired."));
    await settle();
    assert.equal(fixture.delivered.length, 1);
    assert.match(fixture.delivered[0]!.message, /"fired"/u);
    assert.doesNotMatch(fixture.delivered[0]!.message, /removed|timer fired/u);
    assert.deepEqual(await events.list({ threadId: "t1" }), []);
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("a filter exiting 0 lets its thread sleep through the batch, which its next input then carries with the filter's output", async () => {
  const runs: { threadId: string; command: string; batch: string }[] = [];
  const fixture = setup({
    filter: async (threadId, command, batch) => { runs.push({ threadId, command, batch }); return { exitCode: 0, output: "just a greeting" }; },
  });
  const events = fixture.create();
  const collect = () => events.contextSource.collect({ harness: "codex", threadId: "t1" } as never, "input" as never, new AbortController().signal);
  try {
    await subscribe(fixture, events, "t1", { channel: "1" }, 10, { filter: "node triage.mjs" });
    fixture.streams[0]!.listener.event(event("m1", { text: "hi" }));
    await settle();
    assert.deepEqual(fixture.delivered, []);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.command, "node triage.mjs");
    assert.deepEqual(JSON.parse(runs[0]!.batch), {
      server: "discord", event: "message.mention", arguments: { channel: "1" }, deliveryDetails: null,
      events: [{ eventId: "m1", occurredAt: "2026-11-13T00:00:00Z", data: { text: "hi" } }],
    });

    const notices = await collect();
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.text, /sleep through[\s\S]*"m1"[\s\S]*"text":"hi"[\s\S]*filter exit 0\n> just a greeting/u);
    await notices[0]!.admitted?.();
    assert.deepEqual(await collect(), []);

    fixture.streams[0]!.listener.event(event("m1", { text: "hi" }));
    await settle();
    assert.equal(runs.length, 1, "a slept-through event still counts as seen, so its replay is dropped");
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("a filter exiting non-zero, or failing to run, wakes its thread with what it said", async () => {
  const outcomes = [
    async () => ({ exitCode: 1, output: "someone needs you" }),
    async () => { throw new Error("The sandbox refused the command."); },
  ];
  const fixture = setup({ filter: async () => await outcomes.shift()!() });
  const events = fixture.create();
  try {
    await subscribe(fixture, events, "t1", {}, 10, { filter: "node triage.mjs" });
    fixture.streams[0]!.listener.event(event("m1"));
    await settle();
    fixture.streams[0]!.listener.event(event("m2"));
    await settle();
    assert.equal(fixture.delivered.length, 2);
    assert.deepEqual(fixture.delivered.map(entry => WorkbenchEventDelivery.read(entry.message)!.batches[0]!.verdict),
      ["filter exit 1\nsomeone needs you", "filter could not run\nThe sandbox refused the command."]);
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("only a feed with a subscription asking to keep the daemon awake holds it awake", async () => {
  const fixture = setup();
  const events = fixture.create();
  try {
    await subscribe(fixture, events, "t1", { channel: "1" });
    assert.equal(events.holdsAwake(), false);
    await subscribe(fixture, events, "t2", { channel: "1" }, 10, { keepAwake: true });
    assert.equal(fixture.streams.length, 1, "both threads share the feed");
    assert.equal(events.holdsAwake(), true);
    await events.unsubscribe({ threadId: "t2", serverId: "discord-id" });
    assert.equal(events.holdsAwake(), false, "the remaining subscription listens only while the daemon is awake");
    await subscribe(fixture, events, "t1", { channel: "1" }, 10, { keepAwake: true });
    assert.equal(events.holdsAwake(), true, "subscribing again can ask to keep it awake");
  } finally {
    await events.dispose();
    fixture.close();
  }
});

const eventIds = (message: string) => WorkbenchEventDelivery.read(message)!.batches.flatMap(batch => batch.events.map(entry => entry.id));

test("a paused subscription that drops its events drops what was pending and stores nothing new, while its feed's other thread still hears them", async () => {
  const held = new Set(["t1"]);
  const fixture = setup({ held: async threadId => held.has(threadId) });
  const events = fixture.create();
  try {
    const { subscription } = await subscribe(fixture, events, "t1", { channel: "1" });
    await subscribe(fixture, events, "t2", { channel: "1" });
    fixture.streams[0]!.listener.event(event("m0"));
    await settle();
    assert.equal(await events.setPausedByUser({ subscriptionId: subscription.id, paused: true }), true);
    held.delete("t1");
    events.release("t1");
    fixture.streams[0]!.listener.event(event("m1"));
    await settle();
    assert.deepEqual(fixture.delivered.map(entry => [entry.threadId, eventIds(entry.message)]), [["t2", ["m0"]], ["t2", ["m1"]]]);
    assert.deepEqual(fixture.database.prepare("SELECT event_id FROM mcp_event_receipts WHERE subscription_id = ? AND state = 'pending'").all(subscription.id), []);
    assert.equal((await events.list({ threadId: "t1" }))[0]!.paused, true);

    await events.setPausedByUser({ subscriptionId: subscription.id, paused: false });
    fixture.streams[0]!.listener.event(event("m2"));
    await settle();
    assert.deepEqual(fixture.delivered.filter(entry => entry.threadId === "t1").map(entry => eventIds(entry.message)), [["m2"]],
      "resuming hears only what arrives after it");
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("a paused subscription asked to hold its events keeps them until resumed, then delivers them together", async () => {
  const fixture = setup();
  const events = fixture.create();
  try {
    const { subscription } = await subscribe(fixture, events, "t1", { channel: "1" }, 10, { holdWhilePaused: true });
    await events.setPausedByUser({ subscriptionId: subscription.id, paused: true });
    fixture.streams[0]!.listener.event(event("m1"));
    fixture.streams[0]!.listener.event(event("m2"));
    await settle();
    assert.equal(fixture.delivered.length, 0);
    await events.setPausedByUser({ subscriptionId: subscription.id, paused: false });
    await settle();
    assert.deepEqual(fixture.delivered.map(entry => eventIds(entry.message)), [["m1", "m2"]]);
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("a paused subscription keeps nobody awake, and subscribing again neither resumes it nor changes how it pauses unless asked", async () => {
  const fixture = setup();
  const events = fixture.create();
  try {
    const { subscription } = await subscribe(fixture, events, "t1", { channel: "1" }, 10, { keepAwake: true, holdWhilePaused: true });
    await events.setPausedByUser({ subscriptionId: subscription.id, paused: true });
    assert.equal(events.holdsAwake(), false);
    await subscribe(fixture, events, "t1", { channel: "1" }, 10, { keepAwake: true, holdWhilePaused: true });
    const [renewed] = await events.list({ threadId: "t1" });
    assert.deepEqual({ paused: renewed!.paused, hold: renewed!.holdWhilePaused }, { paused: true, hold: true });
    assert.equal(events.holdsAwake(), false);
    const edited = await events.edit({ threadId: "t1", id: subscription.id, holdWhilePaused: false });
    assert.deepEqual({ paused: edited.paused, hold: edited.holdWhilePaused }, { paused: true, hold: false });
    await events.setPausedByUser({ subscriptionId: subscription.id, paused: false });
    assert.equal(events.holdsAwake(), true);
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("pausing and resuming never wake the thread: each leaves a notice for its next input", async () => {
  const changed: string[][] = [];
  const fixture = setup({ changed: threadIds => { changed.push([...threadIds]); } });
  const events = fixture.create();
  const collect = () => events.contextSource.collect({ harness: "codex", threadId: "t1" } as never, "input" as never, new AbortController().signal);
  try {
    const { subscription } = await subscribe(fixture, events, "t1", { channel: "1" });
    await events.setPausedByUser({ subscriptionId: subscription.id, paused: true });
    await events.setPausedByUser({ subscriptionId: subscription.id, paused: true });
    await settle();
    assert.deepEqual(fixture.delivered, []);
    assert.deepEqual(changed.at(-1), ["t1"]);
    const [paused] = await collect();
    assert.match(paused!.text, /paused[\s\S]*discord message\.mention \{"channel":"1"\}/u);
    await paused!.admitted?.();
    assert.deepEqual(await collect(), [], "pausing what was already paused says nothing more");

    await events.setPausedByUser({ subscriptionId: subscription.id, paused: false });
    await settle();
    assert.deepEqual(fixture.delivered, []);
    assert.match((await collect())[0]!.text, /resumed[\s\S]*discord message\.mention/u);
    assert.equal(await events.setPausedByUser({ subscriptionId: "00000000-0000-4000-8000-000000000000", paused: true }), false);
  } finally {
    await events.dispose();
    fixture.close();
  }
});

test("upgrading keeps dropping paused events for Workbench's own subscriptions and holds them for other servers'", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database, { targetVersion: databaseReleases.threadUsageLimit.version });
    database.prepare("INSERT INTO mcp_servers (id, name, transport, allow_all, created_at) VALUES ('discord-id', 'discord', 'cli', 0, 1)").run();
    const insert = database.prepare(`
      INSERT INTO mcp_event_subscriptions (id, server_id, thread_id, event_name, arguments, feed_key, delivery, max_per_hour, created_at)
      VALUES (?, ?, 't1', 'e', '{}', ?, 'push', 3, 1)
    `);
    insert.run("s1", "discord-id", "k1");
    insert.run("s2", "wb", "k2");

    installWorkbenchDatabaseSchema(database);

    assert.deepEqual(database.prepare("SELECT id, paused, hold_while_paused FROM mcp_event_subscriptions ORDER BY id").all(),
      [{ id: "s1", paused: 0, hold_while_paused: 1 }, { id: "s2", paused: 0, hold_while_paused: 0 }]);
  } finally {
    database.close();
  }
});
