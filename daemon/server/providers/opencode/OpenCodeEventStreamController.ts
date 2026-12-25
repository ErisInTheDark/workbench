/*
 * Exports:
 * - OpenCodeEventStreamControllerOptions: provider event stream, activity baseline and reconnect ports.
 * - default OpenCodeEventStreamController: own one reconnecting OpenCode event subscription; a session's event failure rebaselines only that session.
 */
import type { OpenCodeEvent } from "@opencode/client";
import type { ProcessLogPort } from "workbench-shared/process/process-log";

export interface OpenCodeEventStreamControllerOptions {
  subscribe(signal: AbortSignal): AsyncIterable<OpenCodeEvent>;
  onEvent(event: OpenCodeEvent): Promise<void>;
  /** Baseline native activity: every session after connecting, or `sessionID` alone after its event failed. */
  reconcile(input: { signal: AbortSignal; wasTouched: (sessionID: string) => boolean; sessionID?: string }): Promise<void>;
  waitBeforeRetry(signal: AbortSignal): Promise<void>;
  log: ProcessLogPort;
}

function supersedesActivitySnapshot(event: OpenCodeEvent) {
  return event.type === "session.inbox.delivered"
    || event.type === "session.execution.started"
    || event.type === "session.execution.succeeded"
    || event.type === "session.execution.failed"
    || event.type === "session.execution.interrupted"
    || event.type === "session.status" && event.data.status.type !== "idle"
    || event.type === "session.usage.updated";
}

export default class OpenCodeEventStreamController {
  private readonly lifetime = new AbortController();
  private running: Promise<void> | null = null;
  private readonly baselines = new Set<Promise<void>>();
  private pendingEvents = 0;
  private readyConnection: AbortSignal | null = null;
  private readonly readiness = new Set<{
    resolve(signal: AbortSignal): void;
    reject(error: Error): void;
  }>();

  constructor(private readonly options: OpenCodeEventStreamControllerOptions) {}

  start() {
    if (this.lifetime.signal.aborted || this.running) return;
    const running = this.run();
    this.running = running;
    void running.then(
      () => { if (this.running === running) this.running = null; },
      error => {
        if (!this.lifetime.signal.aborted) this.fail("event owner", error);
        if (this.running === running) this.running = null;
      },
    );
  }

  hasPendingWork() {
    return this.pendingEvents > 0 || this.baselines.size > 0 || this.readiness.size > 0;
  }

  async waitForConnection(signal: AbortSignal): Promise<AbortSignal> {
    signal = AbortSignal.any([signal, this.lifetime.signal]);
    signal.throwIfAborted();
    if (this.readyConnection && !this.readyConnection.aborted) return this.readyConnection;
    return new Promise<AbortSignal>((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener("abort", cancel);
        this.readiness.delete(waiter);
      };
      const waiter = {
        resolve: (connection: AbortSignal) => { cleanup(); resolve(connection); },
        reject: (error: Error) => { cleanup(); reject(error); },
      };
      const cancel = () => { cleanup(); reject(signal.reason); };
      this.readiness.add(waiter);
      signal.addEventListener("abort", cancel, { once: true });
      this.start();
    });
  }

  async dispose() {
    this.lifetime.abort(new Error("OpenCode event stream disposed."));
    await this.running;
    await Promise.allSettled([...this.baselines]);
  }

  private async run() {
    while (!this.lifetime.signal.aborted) {
      const connection = new AbortController();
      const cancel = () => connection.abort(this.lifetime.signal.reason);
      this.lifetime.signal.addEventListener("abort", cancel, { once: true });
      connection.signal.addEventListener("abort", () => {
        if (this.readyConnection === connection.signal) this.readyConnection = null;
        for (const waiter of this.readiness) waiter.reject(new Error("OpenCode event connection ended before readiness."));
      }, { once: true });
      /** Sessions with newer events than each running snapshot; a fenced snapshot must not apply over them. */
      const fences = new Set<Set<string>>();
      const rebaselining = new Set<string>();
      let connected = false;
      let queued = 0;
      let work = Promise.resolve();
      const rebaseline = (sessionID: string) => {
        if (rebaselining.has(sessionID)) return;
        rebaselining.add(sessionID);
        this.pendingEvents++;
        work = work.then(async () => {
          const observed = new Set<string>();
          fences.add(observed);
          try {
            if (connection.signal.aborted) return;
            await this.options.reconcile({ signal: connection.signal, wasTouched: id => observed.has(id), sessionID });
          } catch (error) {
            if (!connection.signal.aborted) this.fail(`session ${sessionID} rebaseline`, error);
          } finally {
            fences.delete(observed);
            rebaselining.delete(sessionID);
            this.pendingEvents--;
          }
        });
      };
      try {
        for await (const event of this.options.subscribe(connection.signal)) {
          if (connection.signal.aborted) break;
          if (event.type === "server.connected") {
            connected = true;
            const observed = new Set<string>();
            fences.add(observed);
            const baseline = this.options.reconcile({
              signal: connection.signal,
              wasTouched: sessionID => observed.has(sessionID),
            }).then(() => {
              if (connection.signal.aborted) return;
              this.readyConnection = connection.signal;
              for (const waiter of this.readiness) waiter.resolve(connection.signal);
            }).catch(error => {
              if (!connection.signal.aborted) {
                this.fail("activity reconciliation", error);
                connection.abort(new Error("OpenCode activity reconciliation failed."));
              }
            }).finally(() => {
              fences.delete(observed);
              this.baselines.delete(baseline);
            });
            this.baselines.add(baseline);
            work = work.then(() => baseline);
            continue;
          }
          if (!connected) throw new Error("OpenCode event stream did not start with server.connected.");
          const sessionID = "data" in event && event.data && "sessionID" in event.data
            ? event.data.sessionID : null;
          if (typeof sessionID === "string" && supersedesActivitySnapshot(event)) {
            for (const fence of fences) fence.add(sessionID);
          }
          if (++queued > 4096) throw new Error("OpenCode event reconciliation queue exceeded capacity.");
          this.pendingEvents++;
          work = work.then(async () => {
            try {
              if (connection.signal.aborted) return;
              await this.options.onEvent(event);
            } catch (error) {
              if (!connection.signal.aborted) {
                this.fail(typeof sessionID === "string" ? `session ${sessionID} event reconciliation` : "event reconciliation", error);
                // Other sessions keep their stream; only a session-less failure needs a fresh connection baseline.
                if (typeof sessionID === "string") rebaseline(sessionID);
                else connection.abort(new Error("OpenCode event reconciliation failed."));
              }
            } finally {
              queued--;
              this.pendingEvents--;
            }
          });
        }
        await work;
        if (!connection.signal.aborted) {
          this.options.log({ source: "OPENCODE", subject: "event stream", status: "closed", detail: connected ? "unexpectedly" : "before connection" });
        }
      } catch (error) {
        if (!connection.signal.aborted) this.fail("event stream", error);
      } finally {
        connection.abort(new Error("OpenCode event connection ended."));
        this.lifetime.signal.removeEventListener("abort", cancel);
        await work;
        await Promise.allSettled([...this.baselines]);
      }
      if (this.lifetime.signal.aborted) break;
      try {
        await this.options.waitBeforeRetry(this.lifetime.signal);
      } catch (error) {
        if (!this.lifetime.signal.aborted) this.fail("event reconnect wait", error);
        break;
      }
    }
  }

  /** Only the error's name: OpenCode failures can quote session content. */
  private fail(subject: string, error: unknown) {
    this.options.log({ source: "OPENCODE", subject, status: "failed", detail: error instanceof Error ? error.name.slice(0, 80) : "unknown error" });
  }
}
