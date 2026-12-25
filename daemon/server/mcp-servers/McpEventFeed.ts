/*
 * Exports:
 * - McpEventFeedBatch: what one feed step received: occurrences, the cursor after them and whether events were skipped.
 * - McpEventFeedOptions: the server events surface, subscription, delivery mode, stored cursor, storage and outcome ports, and clock.
 * - MCP_EVENT_FEED_TIMING: watchdog, backoff and poll timings.
 * - waitAbortably: resolve after a delay, or reject when a signal aborts first.
 * - default McpEventFeed: the single owner of one upstream subscription's lifetime: holds its push stream or poll loop, persists
 *   every batch in order before moving its cursor, treats a stream silent for three granted heartbeats (60 s without a grant) as dead
 *   unless its port sends no heartbeats, and reconnects from its cursor with one capped backoff.
 */
import {
  McpEventSubscriptionTerminatedError, type McpEventRequest, type McpServerEventsPort,
} from "./McpServerConnection";
import type { McpEventOccurrence } from "./mcp-events-protocol";

export interface McpEventFeedBatch {
  occurrences: McpEventOccurrence[];
  cursor: string | null;
  truncated: boolean;
}

export interface McpEventFeedOptions {
  /** The server's events as its connection offers them now; a reconnect may bring a new connection. */
  events(): Promise<McpServerEventsPort>;
  subscription: Omit<McpEventRequest, "cursor">;
  delivery: "push" | "poll";
  cursor: string | null;
  /** The server accepted this subscription before, such as before a restart: failures retry from the start, never refuse it. */
  accepted?: boolean;
  /** Store one batch and the cursor after it; the feed waits for each before the next, so order and cursor stay consistent. */
  receive(batch: McpEventFeedBatch): Promise<void>;
  /** The server ended the subscription for good; the feed has stopped. */
  terminated(error: Error): void;
  /** A connected feed lost its stream or poll and will retry; for the server's settings card and logs. */
  failed(error: unknown): void;
  now?: () => number;
  /** Resolves after `ms`, or rejects when `signal` aborts. */
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export const MCP_EVENT_FEED_TIMING = Object.freeze({
  /** A stream with no event or heartbeat for this long is dead, until its server grants a heartbeat interval. */
  silenceMs: 60_000,
  /** A stream silent for this many granted heartbeat intervals is dead. */
  grantedHeartbeatsOfSilence: 3,
  backoffBaseMs: 5_000,
  backoffMaxMs: 5 * 60_000,
  /** Floors a server's `nextPollMs`, so a misbehaving server cannot induce a tight loop. */
  pollFloorMs: 1_000,
  pollDefaultMs: 30_000,
});

class StreamSilentError extends Error {}

export function waitAbortably(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

export default class McpEventFeed {
  readonly #lifetime = new AbortController();
  #cursor: string | null;
  #failures = 0;
  #confirm!: () => void;
  #refuse!: (error: unknown) => void;
  /** Settles once the server first accepts the subscription, or rejects when that first attempt fails; the feed then stops. */
  readonly ready = new Promise<void>((resolve, reject) => {
    this.#confirm = resolve;
    this.#refuse = reject;
  });
  #confirmed = false;
  #running: Promise<void> | null = null;

  constructor(private readonly options: McpEventFeedOptions) {
    this.#cursor = options.cursor;
    // A refused start is reported through `ready` alone.
    this.ready.catch(() => undefined);
    if (options.accepted) this.#confirmOnce();
  }

  get cursor() { return this.#cursor; }

  start() {
    this.#running ??= this.#run();
    return this;
  }

  async stop() {
    this.#lifetime.abort(new Error("The event feed stopped."));
    await this.#running;
  }

  async #run() {
    const signal = this.#lifetime.signal;
    while (!signal.aborted) {
      try {
        if (this.options.delivery === "push") await this.#streamOnce(signal);
        else await this.#pollUntilFailure(signal);
        if (signal.aborted) return;
        if (!this.#confirmed) throw new Error("The server ended the event stream before accepting it.");
        // The server ended its stream: reconnect promptly from the cursor.
        this.#failures = 0;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof McpEventSubscriptionTerminatedError) {
          this.#lifetime.abort(error);
          if (!this.#confirmed) this.#refuse(error);
          else this.options.terminated(error);
          return;
        }
        if (!this.#confirmed) {
          this.#lifetime.abort(error);
          this.#refuse(error);
          return;
        }
        this.#failures += 1;
        this.options.failed(error);
      }
      try {
        await this.#wait(this.#backoff(), signal);
      } catch {
        return;
      }
    }
  }

  #backoff() {
    const { backoffBaseMs, backoffMaxMs } = MCP_EVENT_FEED_TIMING;
    return this.#failures === 0 ? backoffBaseMs : Math.min(backoffMaxMs, backoffBaseMs * 2 ** (this.#failures - 1));
  }

  #confirmOnce() {
    if (this.#confirmed) return;
    this.#confirmed = true;
    this.#confirm();
  }

  async #store(batch: McpEventFeedBatch) {
    await this.options.receive(batch);
    this.#cursor = batch.cursor;
  }

  async #streamOnce(lifetime: AbortSignal) {
    const stream = new AbortController();
    const end = () => stream.abort(lifetime.reason);
    lifetime.addEventListener("abort", end, { once: true });
    let heardAt = this.#now();
    let silenceMs: number = MCP_EVENT_FEED_TIMING.silenceMs;
    // Batches are stored one at a time in arrival order; a failed store ends the stream so it resumes from the last stored cursor.
    let stored = Promise.resolve();
    let storeFailure: unknown = null;
    const store = (batch: McpEventFeedBatch) => {
      heardAt = this.#now();
      stored = stored.then(() => this.#store(batch)).catch(error => {
        storeFailure ??= error;
        stream.abort(error);
      });
    };
    // Also bounds connecting; in-process sources, which cannot go silent, switch it off once their port is known.
    let watched = true;
    const watchdog = (async () => {
      while (watched && !stream.signal.aborted) {
        const silentFor = this.#now() - heardAt;
        if (silentFor >= silenceMs) {
          stream.abort(new StreamSilentError(`The event stream was silent for ${Math.round(silentFor / 1000)} s.`));
          return;
        }
        await this.#wait(silenceMs - silentFor, stream.signal).catch(() => undefined);
      }
    })();
    // The store failure or the silence that aborted the stream explains its end better than the abort it caused.
    let streamEnd: { failed: false } | { failed: true; error: unknown } = { failed: false };
    try {
      const port = await this.options.events();
      if (port.heartbeats === false) watched = false;
      await port.stream({ ...this.options.subscription, cursor: this.#cursor }, {
        active: ({ cursor, truncated, heartbeatMs }) => {
          if (heartbeatMs !== undefined) silenceMs = heartbeatMs * MCP_EVENT_FEED_TIMING.grantedHeartbeatsOfSilence;
          this.#confirmOnce();
          store({ occurrences: [], cursor, truncated });
        },
        event: occurrence => store({ occurrences: [occurrence], cursor: occurrence.cursor, truncated: false }),
        heartbeat: cursor => store({ occurrences: [], cursor, truncated: false }),
        error: message => {
          heardAt = this.#now();
          this.options.failed(new Error(`The server reported: ${message}`));
        },
      }, stream.signal);
    } catch (error) {
      streamEnd = { failed: true, error };
    }
    const reason: unknown = stream.signal.reason;
    if (!stream.signal.aborted) stream.abort(new Error("The event stream ended."));
    lifetime.removeEventListener("abort", end);
    await watchdog;
    await stored;
    if (!lifetime.aborted) {
      if (storeFailure) throw storeFailure;
      if (reason instanceof StreamSilentError) throw reason;
    }
    if (streamEnd.failed) throw streamEnd.error;
  }

  async #pollUntilFailure(signal: AbortSignal) {
    for (;;) {
      const result = await (await this.options.events()).poll({ ...this.options.subscription, cursor: this.#cursor }, signal);
      this.#confirmOnce();
      this.#failures = 0;
      await this.#store({ occurrences: result.events, cursor: result.cursor, truncated: result.truncated });
      const { pollDefaultMs, pollFloorMs } = MCP_EVENT_FEED_TIMING;
      await this.#wait(result.hasMore ? 0 : Math.max(pollFloorMs, result.nextPollMs ?? pollDefaultMs), signal);
    }
  }

  #now() { return (this.options.now ?? Date.now)(); }

  #wait(ms: number, signal: AbortSignal) { return (this.options.wait ?? waitAbortably)(ms, signal); }
}
