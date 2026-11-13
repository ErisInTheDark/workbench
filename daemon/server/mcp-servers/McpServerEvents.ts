/*
 * Exports:
 * - McpEventSubscription: one thread's standing subscription as stored.
 * - McpEventFeedTarget: what one upstream feed listens to: server, folder, event, canonical arguments and delivery mode.
 * - McpServerEventsOptions: database, server events, delivery, text presentation and clock ports.
 * - canonicalMcpEventArguments: arguments JSON with object keys sorted, so equal arguments name one feed.
 * - default McpServerEvents: owner of MCP event subscriptions: runs one feed per distinct server, folder, event and arguments and fans
 *   its events out to every subscribed thread; stores each event before delivery, drops repeats, batches a thread's pending events into
 *   one untrusted message per server, removes subscriptions over their hourly limit or ended by their server, and on start resumes
 *   feeds from their cursors, delivers what was pending and drops what a crash interrupted mid-delivery. User removals never wake a
 *   thread: they leave notices its next input carries, through `contextSource`.
 */
import { randomUUID } from "node:crypto";
import { logProcess, type ProcessLogPort } from "workbench-shared/process/process-log";
import {
  deleteRows, insertRow, selectRows, updateRows, upsertRow,
  type WorkbenchDatabaseMutation, type WorkbenchDatabaseQuery, type WorkbenchDatabaseRow,
} from "workbench-shared/database/workbench-database-statements";
import type { SelectRow } from "workbench-shared/database/schema/schema-definition";
import {
  mcpEventFeeds, mcpEventReceipts, mcpEventRemovalNotices, mcpEventSubscriptions,
} from "../lib/workbench/database/schema/mcp-server-schema";
import type { WorkbenchAgentContextSource } from "../agent/WorkbenchAgentContextController";
import McpEventFeed, { type McpEventFeedBatch, type McpEventFeedOptions } from "./McpEventFeed";
import type { McpServerEventsPort } from "./McpServerConnection";

type SubscriptionRow = SelectRow<typeof mcpEventSubscriptions>;
type ReceiptRow = SelectRow<typeof mcpEventReceipts>;

export interface McpEventSubscription {
  id: string;
  serverId: string;
  folderProjectId: string | null;
  threadId: string;
  event: string;
  /** Canonical arguments JSON. */
  arguments: string;
  maxPerHour: number;
}

export interface McpEventFeedTarget {
  serverId: string;
  folderProjectId: string | null;
  event: string;
  arguments: string;
  delivery: "push" | "poll";
}

export interface McpServerEventsOptions {
  database: {
    executeTransaction(statements: readonly WorkbenchDatabaseMutation[]): Promise<{ changes: number }>;
    query<Row extends WorkbenchDatabaseRow>(statement: WorkbenchDatabaseQuery<Row>): Promise<Row[]>;
  };
  /** The server's events over its live connection in that folder, connecting it when needed. */
  events(serverId: string, folderProjectId: string | null): Promise<McpServerEventsPort>;
  /** The server's current name; null once it was removed. */
  serverName(serverId: string): Promise<string | null>;
  /** Deliver one message of a server's events to a thread; rejects when it was neither admitted nor held. */
  deliver(threadId: string, input: { server: string; message: string; userVisibleSimpleVersion: string }): Promise<void>;
  /** The text as the thread should read it: oversized text spills to a file the thread can open. */
  present(threadId: string, text: string): Promise<string>;
  /** Whether the thread still exists unsettled; subscriptions of any other thread are removed. */
  isLive(threadId: string): Promise<boolean>;
  /** These threads' subscriptions changed, so their views and listening state follow. */
  changed?(threadIds: readonly string[]): void;
  log?: ProcessLogPort;
  now?: () => number;
  /** Feed timing, for tests. */
  wait?: McpEventFeedOptions["wait"];
}

const HOUR_MS = 60 * 60_000;
const DEDUPE_MS = 24 * HOUR_MS;

/** Arguments JSON with object keys sorted, so equal arguments name one feed. */
export function canonicalMcpEventArguments(value: unknown): string {
  const sorted = (entry: unknown): unknown => Array.isArray(entry) ? entry.map(sorted)
    : entry && typeof entry === "object"
      ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, item]) => [key, sorted(item)]))
      : entry;
  return JSON.stringify(sorted(value ?? {}));
}

function feedKey(target: Omit<McpEventFeedTarget, "delivery">) {
  return JSON.stringify([target.serverId, target.folderProjectId, target.event, target.arguments]);
}

function subscriptionOf(row: SubscriptionRow): McpEventSubscription {
  return {
    id: row.id, serverId: row.server_id, folderProjectId: row.folder_project_id, threadId: row.thread_id, event: row.event_name,
    arguments: row.arguments, maxPerHour: row.max_per_hour,
  };
}

function describe(subscription: Pick<McpEventSubscription, "event" | "arguments">) {
  return subscription.arguments === "{}" ? subscription.event : `${subscription.event} ${subscription.arguments}`;
}

interface LiveFeed {
  target: McpEventFeedTarget;
  feed: McpEventFeed;
  /** The last failure the feed reported while retrying; cleared by its next stored batch. */
  failure: string | null;
  /** Subscriptions waiting to be stored for this feed; until then it has none of its own yet must keep running. */
  joining: number;
}

export default class McpServerEvents {
  readonly #feeds = new Map<string, LiveFeed>();
  /** Each thread's deliveries run one at a time, in order. */
  readonly #lanes = new Map<string, Promise<void>>();
  #disposed = false;

  constructor(private readonly options: McpServerEventsOptions) {}

  /** Resume every stored subscription's feed, deliver what was pending, and drop deliveries a crash interrupted. */
  async start() {
    const receipts = await this.options.database.query(selectRows(mcpEventReceipts, { where: { state: "dispatching" } }));
    if (receipts.length) {
      this.#log({
        source: "MCP", subject: "event delivery interrupted by restart", status: "lost",
        detail: `${receipts.length} event${receipts.length === 1 ? "" : "s"} dropped rather than risk delivering twice`,
      });
      await this.options.database.executeTransaction(receipts.map(receipt => updateRows(mcpEventReceipts, { state: "delivered" }, {
        subscription_id: receipt.subscription_id, event_id: receipt.event_id,
      })));
    }
    const subscriptions = await this.options.database.query(selectRows(mcpEventSubscriptions));
    const cursors = new Map((await this.options.database.query(selectRows(mcpEventFeeds))).map(row => [row.feed_key, row.cursor]));
    for (const row of subscriptions) {
      if (this.#feeds.has(row.feed_key)) continue;
      // Already accepted before the restart, so a failed first attempt retries instead of refusing.
      this.#open(row.feed_key, {
        serverId: row.server_id, folderProjectId: row.folder_project_id, event: row.event_name, arguments: row.arguments, delivery: row.delivery,
      }, cursors.get(row.feed_key) ?? null, true);
    }
    const threads = [...new Set(subscriptions.map(row => row.thread_id))];
    for (const threadId of threads) this.#schedule(threadId, []);
    if (threads.length) this.options.changed?.(threads);
  }

  /** Whether the thread holds any subscription, so events start its turns. */
  async listening(threadId: string) {
    return (await this.options.database.query(selectRows(mcpEventSubscriptions, { where: { thread_id: threadId }, limit: 1 }))).length > 0;
  }

  /**
   * The user removed subscriptions: one by id, or all of a server's. Nothing wakes their threads; each learns of it at its next
   * input through `contextSource`. Returns how many went.
   */
  async removeByUser(selector: { subscriptionId: string } | { serverId: string }) {
    const removed = "serverId" in selector
      ? await this.list({ serverId: selector.serverId })
      : (await this.options.database.query(selectRows(mcpEventSubscriptions, { where: { id: selector.subscriptionId } }))).map(subscriptionOf);
    if (!removed.length) return 0;
    const names = new Map<string, string>();
    for (const serverId of new Set(removed.map(subscription => subscription.serverId))) {
      names.set(serverId, await this.options.serverName(serverId) ?? "mcp");
    }
    await this.#remove(removed, {
      notices: removed.map(subscription => insertRow(mcpEventRemovalNotices, {
        id: randomUUID(), thread_id: subscription.threadId, server_name: names.get(subscription.serverId)!, event_name: subscription.event,
        arguments: subscription.arguments, created_at: this.#now(),
      })),
    });
    return removed.length;
  }

  /** Removal notices join the thread's next input, and go once it was admitted. */
  readonly contextSource: WorkbenchAgentContextSource = {
    id: "mcp-event-removals",
    collect: async target => {
      const notices = await this.options.database.query(selectRows(mcpEventRemovalNotices, {
        where: { thread_id: target.threadId }, orderBy: [{ column: "created_at" }],
      }));
      if (!notices.length) return [];
      const lines = notices.map(notice => `- ${notice.server_name} ${describe({ event: notice.event_name, arguments: notice.arguments })}`);
      return [{
        text: [
          "Notice: The user removed these MCP event subscriptions of this thread; their events no longer start your turns. Do not subscribe to them again unless the user asks.",
          ...lines,
        ].join("\n"),
        admitted: async () => {
          await this.options.database.executeTransaction(notices.map(notice => deleteRows(mcpEventRemovalNotices, { id: notice.id })));
        },
      }];
    },
  };

  /** Subscriptions a thread holds, every subscription to one server, or every subscription. */
  async list(filter: { threadId: string } | { serverId: string } | { all: true }) {
    const where = "threadId" in filter ? { thread_id: filter.threadId } : "serverId" in filter ? { server_id: filter.serverId } : {};
    return (await this.options.database.query(selectRows(mcpEventSubscriptions, { where, orderBy: [{ column: "created_at" }] })))
      .map(subscriptionOf);
  }

  /**
   * Subscribe a thread, joining the feed other threads already share or opening one; a new feed must be accepted by the server first,
   * so a refused subscription stores nothing. Subscribing again with the same arguments only updates its hourly limit.
   */
  async subscribe(input: Omit<McpEventFeedTarget, "arguments"> & { threadId: string; arguments: Record<string, unknown>; maxPerHour: number }) {
    const target: McpEventFeedTarget = { ...input, arguments: canonicalMcpEventArguments(input.arguments) };
    const key = feedKey(target);
    const [existing] = await this.options.database.query(selectRows(mcpEventSubscriptions, { where: { thread_id: input.threadId, feed_key: key } }));
    if (existing) {
      await this.options.database.executeTransaction([updateRows(mcpEventSubscriptions, { max_per_hour: input.maxPerHour }, { id: existing.id })]);
      this.options.changed?.([input.threadId]);
      return { subscription: { ...subscriptionOf(existing), maxPerHour: input.maxPerHour }, renewed: true };
    }
    const live = this.#feeds.get(key) ?? this.#open(key, target, null, false);
    live.joining += 1;
    try {
      await live.feed.ready;
      const row = {
        id: randomUUID(), server_id: target.serverId, folder_project_id: target.folderProjectId, thread_id: input.threadId,
        event_name: target.event, arguments: target.arguments, feed_key: key, delivery: target.delivery, max_per_hour: input.maxPerHour,
        created_at: this.#now(),
      };
      await this.options.database.executeTransaction([insertRow(mcpEventSubscriptions, row)]);
      this.options.changed?.([input.threadId]);
      return { subscription: subscriptionOf(row), renewed: false };
    } catch (error) {
      if (this.#feeds.get(key) === live && live.joining === 1) {
        this.#feeds.delete(key);
        void live.feed.stop();
      }
      throw error;
    } finally {
      live.joining -= 1;
    }
  }

  /** Remove a thread's subscriptions to one server, optionally only one event, or one event with exactly these arguments. */
  async unsubscribe(input: { threadId: string; serverId: string; event?: string | undefined; arguments?: Record<string, unknown> | undefined }) {
    const canonical = input.arguments === undefined ? null : canonicalMcpEventArguments(input.arguments);
    const removed = (await this.list({ threadId: input.threadId })).filter(subscription => subscription.serverId === input.serverId
      && (input.event === undefined || subscription.event === input.event)
      && (canonical === null || subscription.arguments === canonical));
    await this.#remove(removed);
    return removed;
  }

  /** A thread settled or was deleted: its subscriptions and undelivered events go. */
  async removeThread(threadId: string) {
    await this.#remove(await this.list({ threadId }));
    await this.options.database.executeTransaction([deleteRows(mcpEventRemovalNotices, { thread_id: threadId })]);
  }

  /** Whether a live feed needs this server's connection in this folder kept open. */
  holds(serverId: string, folderProjectId: string | null) {
    return [...this.#feeds.values()].some(live => live.target.serverId === serverId && live.target.folderProjectId === folderProjectId);
  }

  /** Whether any feed is live, which keeps the daemon awake. */
  holdsAny() {
    return this.#feeds.size > 0;
  }

  /** The last failure any of this server's feeds reported while retrying; null when all are healthy. */
  failure(serverId: string) {
    return [...this.#feeds.values()].find(live => live.target.serverId === serverId && live.failure)?.failure ?? null;
  }

  async dispose() {
    this.#disposed = true;
    const feeds = [...this.#feeds.values()];
    this.#feeds.clear();
    await Promise.all(feeds.map(live => live.feed.stop()));
    await Promise.all([...this.#lanes.values()]);
  }

  #open(key: string, target: McpEventFeedTarget, cursor: string | null, accepted: boolean): LiveFeed {
    const live: LiveFeed = {
      target,
      failure: null,
      joining: 0,
      feed: new McpEventFeed({
        events: () => this.options.events(target.serverId, target.folderProjectId),
        subscription: { name: target.event, arguments: JSON.parse(target.arguments) as Record<string, unknown> },
        delivery: target.delivery,
        cursor,
        receive: async batch => {
          live.failure = null;
          await this.#receive(key, batch);
        },
        terminated: error => { void this.#terminated(key, error); },
        failed: error => {
          live.failure = error instanceof Error ? error.message : String(error);
          this.#log({ source: "MCP", subject: `event feed ${target.event}`, status: "retrying", detail: target.serverId, error });
        },
        accepted,
        ...this.options.now ? { now: this.options.now } : {},
        ...this.options.wait ? { wait: this.options.wait } : {},
      }),
    };
    this.#feeds.set(key, live);
    live.feed.start();
    return live;
  }

  /** Store one batch for every subscription sharing the feed, then deliver to the threads it reached. */
  async #receive(key: string, batch: McpEventFeedBatch) {
    const subscriptions = await this.options.database.query(selectRows(mcpEventSubscriptions, { where: { feed_key: key } }));
    const now = this.#now();
    const storeCursor = upsertRow(mcpEventFeeds, { feed_key: key, cursor: batch.cursor, updated_at: now }, {
      conflictColumns: ["feed_key"], updateColumns: ["cursor", "updated_at"],
    });
    if (!subscriptions.length) {
      // A feed still being joined starts its subscription from here; any other lost its subscriptions with their folder, such as
      // when the project was merged away.
      if (this.#feeds.get(key)?.joining) await this.options.database.executeTransaction([storeCursor]);
      else this.#stopUnused(key);
      return;
    }
    const receipts = await this.options.database.query(selectRows(mcpEventReceipts, {
      whereIn: { subscription_id: subscriptions.map(row => row.id) },
    }));
    const bySubscription = Map.groupBy(receipts, receipt => receipt.subscription_id);
    const statements: WorkbenchDatabaseMutation[] = [storeCursor];
    const notes = new Map<string, string[]>();
    const note = (threadId: string, text: string) => notes.set(threadId, [...notes.get(threadId) ?? [], text]);
    const overLimit: McpEventSubscription[] = [];
    for (const row of subscriptions) {
      const subscription = subscriptionOf(row);
      const kept = bySubscription.get(row.id) ?? [];
      for (const stale of kept.filter(receipt => receipt.state === "delivered" && now - receipt.received_at > DEDUPE_MS)) {
        statements.push(deleteRows(mcpEventReceipts, { subscription_id: row.id, event_id: stale.event_id }));
      }
      const seen = new Set(kept.map(receipt => receipt.event_id));
      const fresh = batch.occurrences.filter(occurrence => !seen.has(occurrence.eventId) && seen.add(occurrence.eventId));
      const room = Math.max(0, subscription.maxPerHour - kept.filter(receipt => now - receipt.received_at < HOUR_MS).length);
      for (const occurrence of fresh.slice(0, room)) {
        statements.push(insertRow(mcpEventReceipts, {
          subscription_id: row.id, event_id: occurrence.eventId, state: "pending", occurred_at: occurrence.timestamp,
          data: JSON.stringify(occurrence.data), received_at: now,
        }));
      }
      if (fresh.length > room) overLimit.push(subscription);
      if (batch.truncated) note(row.thread_id, `${describe(subscription)} may have missed events: the server resumed from a later point than this feed had reached.`);
    }
    await this.options.database.executeTransaction(statements);
    for (const subscription of overLimit) {
      note(subscription.threadId, `Removed the subscription to ${describe(subscription)}: it reported more than ${subscription.maxPerHour} events in an hour. Subscribe again with a higher --max-per-hour if that rate is expected.`);
    }
    // Over-limit subscriptions deliver what they kept before they go.
    for (const threadId of new Set(subscriptions.map(row => row.thread_id))) this.#schedule(threadId, notes.get(threadId) ?? []);
    if (overLimit.length) await this.#remove(overLimit, { afterDelivery: true });
  }

  async #terminated(key: string, error: Error) {
    const subscriptions = (await this.options.database.query(selectRows(mcpEventSubscriptions, { where: { feed_key: key } }))).map(subscriptionOf);
    for (const subscription of subscriptions) {
      this.#schedule(subscription.threadId, [`${error.message} The subscription to ${describe(subscription)} was removed.`]);
    }
    await this.#remove(subscriptions, { afterDelivery: true });
  }

  /** Delete subscriptions, stopping feeds no one subscribes to any more; `afterDelivery` lets their threads' queued deliveries run first. */
  async #remove(
    subscriptions: readonly McpEventSubscription[],
    { afterDelivery = false, notices = [] }: { afterDelivery?: boolean; notices?: readonly WorkbenchDatabaseMutation[] } = {},
  ) {
    if (!subscriptions.length) return;
    const threads = [...new Set(subscriptions.map(subscription => subscription.threadId))];
    if (afterDelivery) await Promise.all(threads.map(threadId => this.#lanes.get(threadId)));
    await this.options.database.executeTransaction([
      ...subscriptions.map(subscription => deleteRows(mcpEventSubscriptions, { id: subscription.id })), ...notices,
    ]);
    this.options.changed?.(threads);
    const keys = new Set(subscriptions.map(subscription => feedKey(subscription)));
    for (const key of keys) {
      const [still] = await this.options.database.query(selectRows(mcpEventSubscriptions, { where: { feed_key: key }, limit: 1 }));
      if (still || !this.#stopUnused(key)) continue;
      await this.options.database.executeTransaction([deleteRows(mcpEventFeeds, { feed_key: key })]);
    }
  }

  /** Stop a feed with no subscriptions unless one is being stored for it; whether it stopped. */
  #stopUnused(key: string) {
    const live = this.#feeds.get(key);
    if (live?.joining) return false;
    this.#feeds.delete(key);
    // Not awaited: this can run inside the feed's own batch, which its stop would wait on.
    void live?.feed.stop();
    return true;
  }

  #schedule(threadId: string, notes: readonly string[]) {
    if (this.#disposed) return;
    const lane = (this.#lanes.get(threadId) ?? Promise.resolve())
      .then(() => this.#deliver(threadId, notes))
      .catch(error => this.#log({
        source: "MCP", subject: `event delivery to ${threadId}`, status: "failed", detail: "kept pending for the next event", error,
      }));
    this.#lanes.set(threadId, lane);
    void lane.then(() => { if (this.#lanes.get(threadId) === lane) this.#lanes.delete(threadId); });
  }

  /** Send a thread its pending events, one message per server, with any notes; failed sends return their events to pending. */
  async #deliver(threadId: string, notes: readonly string[]) {
    const subscriptions = await this.list({ threadId });
    // A thread deleted or settled without its settle reaching us would otherwise keep its feeds running and its events pending.
    if (!await this.options.isLive(threadId)) {
      await this.#remove(subscriptions);
      return;
    }
    const pending = subscriptions.length ? await this.options.database.query(selectRows(mcpEventReceipts, {
      where: { state: "pending" }, whereIn: { subscription_id: subscriptions.map(subscription => subscription.id) },
      orderBy: [{ column: "received_at" }],
    })) : [];
    const byServer = Map.groupBy(pending, receipt => subscriptions.find(subscription => subscription.id === receipt.subscription_id)!.serverId);
    // Notes ride with the first server's events, or go alone when nothing is pending.
    const servers = byServer.size ? [...byServer.keys()] : notes.length ? [subscriptions[0]?.serverId ?? null] : [];
    for (const [index, serverId] of servers.entries()) {
      const receipts = serverId === null ? [] : byServer.get(serverId) ?? [];
      await this.#send(threadId, serverId, receipts, subscriptions, index === 0 ? notes : []);
    }
  }

  async #send(threadId: string, serverId: string | null, receipts: readonly ReceiptRow[], subscriptions: readonly McpEventSubscription[], notes: readonly string[]) {
    const server = (serverId === null ? null : await this.options.serverName(serverId)) ?? "mcp";
    const mark = (state: ReceiptRow["state"]) => this.options.database.executeTransaction(receipts.map(receipt => updateRows(mcpEventReceipts, { state }, {
      subscription_id: receipt.subscription_id, event_id: receipt.event_id,
    })));
    if (receipts.length) await mark("dispatching");
    const lines = receipts.map(receipt => {
      const subscription = subscriptions.find(candidate => candidate.id === receipt.subscription_id)!;
      return [`### ${describe(subscription)}`, `event ${JSON.stringify(receipt.event_id)} at ${receipt.occurred_at}`, "```json", receipt.data, "```"].join("\n");
    });
    const text = [
      ...receipts.length ? [`${receipts.length} event${receipts.length === 1 ? "" : "s"} from ${server}:`, ...lines] : [],
      ...notes.map(entry => `Note: ${entry}`),
    ].join("\n\n");
    try {
      await this.options.deliver(threadId, {
        server,
        message: await this.options.present(threadId, text),
        userVisibleSimpleVersion: receipts.length
          ? `${server} reported ${receipts.length} event${receipts.length === 1 ? "" : "s"}.`
          : `${server} sent a note about this thread's event subscriptions.`,
      });
    } catch (error) {
      if (receipts.length) await mark("pending");
      throw error;
    }
    if (receipts.length) await mark("delivered");
  }

  #now() { return (this.options.now ?? Date.now)(); }

  #log(entry: Parameters<ProcessLogPort>[0]) { (this.options.log ?? logProcess)(entry); }
}
