/*
 * Exports:
 * - default GitObjectReadSession: own operation-scoped Git object streams, operation-scoped fact memos, and deterministic disposal.
 * - GitObjectReadScope: a shared scope that separate steps of one long operation re-enter until its owner closes it.
 * - GitObjectReadResult: object identity and optional raw contents; null means missing.
 * - GitObjectReadProcess: injectable process boundary for protocol/lifecycle tests.
 * Notable members: yieldSlice lets loops whose size grows with ref count hand the event loop back between bounded slices;
 * detached runs queue-owned work in a fresh scope independent of the request that started it; read answers full-id
 * reads of already found objects from GitImmutableObjects and bills the rest to the current tracked operations.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { logProcess } from "workbench-shared/process/process-log";
import type { Readable, Writable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import operationUsage from "../../operation-usage";
import GitImmutableObjects, { isFullGitObjectId } from "./GitImmutableObjects";
import { gitProcesses } from "./GitProcessHost";
import { machineGitEnvironment } from "./machine-git-worktrees";

export type GitObjectReadResult = {
  objectId: string;
  type: string;
  size: number;
  contents: Buffer | null;
} | null;

export interface GitObjectReadProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  once(event: "close", listener: (code: number | null) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  kill(): unknown;
}
type Request = {
  expression: string;
  mode: "contents" | "info";
  resolve: (result: GitObjectReadResult) => void;
  reject: (error: Error) => void;
};
type Scope = { readers: Map<string, GitObjectReadSession>; memos: Map<string, Promise<unknown>>; closed: boolean };
type State = { kind: "open" | "closing" | "closed" } | { kind: "failed"; error: Error };

const scopes = new AsyncLocalStorage<Scope>();

function startGit(root: string): GitObjectReadProcess {
  return gitProcesses.open({ args: ["cat-file", "--batch-command"], cwd: root, env: { ...process.env, ...machineGitEnvironment(root) } });
}

/** A scope several separate steps of one long operation re-enter; its owner closes it once. */
export interface GitObjectReadScope {
  close(): Promise<void>;
}

async function closeReaders(scope: Scope) {
  const cleanup = await Promise.allSettled([...scope.readers.values()].map((reader) => reader.close()));
  scope.readers.clear();
  return cleanup.flatMap((entry) => entry.status === "rejected" ? [entry.reason as unknown] : []);
}

const sharedScopes = new WeakMap<GitObjectReadScope, Scope>();

/** Synchronous work a ref-scaling loop may run before handing the event loop back. */
const SLICE_BUDGET_MS = 16;
let sliceStartedAt = performance.now();

export default class GitObjectReadSession {
  /**
   * Yields one macrotask once the current synchronous slice exceeds its budget. Arc metadata loops scale with a
   * thread's ref history, so they call this per item to keep any single event-loop block bounded.
   */
  static async yieldSlice() {
    if (performance.now() - sliceStartedAt < SLICE_BUDGET_MS) return;
    await nextTurn();
    sliceStartedAt = performance.now();
  }

  /** Opens a scope that `run` can re-enter across steps that yield in between, such as per-layer gate holds. */
  static share(): GitObjectReadScope {
    const scope: Scope = { readers: new Map(), memos: new Map(), closed: false };
    const handle: GitObjectReadScope = {
      close: async () => {
        if (scope.closed) return;
        scope.closed = true;
        const failures = await closeReaders(scope);
        if (failures.length) throw new AggregateError(failures, "Git object-reader cleanup failed.");
      },
    };
    sharedScopes.set(handle, scope);
    return handle;
  }

  static async run<T>(callback: () => Promise<T>, shared?: GitObjectReadScope): Promise<T> {
    if (shared) {
      const scope = sharedScopes.get(shared)!;
      if (scope.closed) throw new Error("Git object read scope is closed.");
      return await scopes.run(scope, async () => {
        try {
          return await callback();
        } catch (error) {
          // A failed step may leave a stream mid-protocol; later steps start fresh readers.
          const cause = error instanceof Error ? error : new Error(String(error));
          for (const reader of scope.readers.values()) reader.abort(cause);
          const failures = (await closeReaders(scope)).filter(reason => reason !== cause);
          if (failures.length) throw new AggregateError([error, ...failures], "Git operation and object-reader cleanup failed.");
          throw error;
        }
      });
    }
    const current = scopes.getStore();
    if (current) {
      if (current.closed) throw new Error("Git object read scope is closed.");
      return await callback();
    }
    const scope: Scope = { readers: new Map(), memos: new Map(), closed: false };
    return await scopes.run(scope, async () => {
      let result: T;
      try {
        result = await callback();
      } catch (error) {
        scope.closed = true;
        const cause = error instanceof Error ? error : new Error(String(error));
        for (const reader of scope.readers.values()) reader.abort(cause);
        const cleanup = await Promise.allSettled([...scope.readers.values()].map((reader) => reader.close()));
        const failures = cleanup.flatMap((entry) => entry.status === "rejected" && entry.reason !== cause ? [entry.reason] : []);
        if (failures.length) throw new AggregateError([error, ...failures], "Git operation and object-reader cleanup failed.");
        throw error;
      }
      scope.closed = true;
      const cleanup = await Promise.allSettled([...scope.readers.values()].map((reader) => reader.close()));
      const failures = cleanup.flatMap((entry) => entry.status === "rejected" ? [entry.reason] : []);
      if (failures.length) throw new AggregateError(failures, "Git object-reader cleanup failed.");
      return result;
    });
  }

  /**
   * Runs `callback` in a fresh scope of its own, ignoring any scope the caller's async context inherited. Work owned by a
   * longer-lived queue (not the request that happened to start it) uses this, since that request's scope may close first.
   */
  static async detached<T>(callback: () => Promise<T>): Promise<T> {
    return await scopes.exit(async () => await GitObjectReadSession.run(callback));
  }

  /** Shares one computation of a fact that cannot change within the current operation; outside one, computes fresh. */
  static async memo<T>(key: string, compute: () => Promise<T>): Promise<T> {
    const scope = scopes.getStore();
    if (!scope || scope.closed) return await compute();
    let entry = scope.memos.get(key) as Promise<T> | undefined;
    if (!entry) {
      entry = compute();
      scope.memos.set(key, entry);
      // A failed computation is retried by the next caller instead of replaying the failure.
      entry.catch(() => { if (scope.memos.get(key) === entry) scope.memos.delete(key); });
    }
    return await entry;
  }

  /** Drops the current operation's memos whose keys start with `prefix`, after the facts behind them changed. */
  static forget(prefix: string) {
    const scope = scopes.getStore();
    if (!scope) return;
    for (const key of scope.memos.keys()) if (key.startsWith(prefix)) scope.memos.delete(key);
  }

  /** Full-id reads of objects any earlier operation found are answered from memory; only the rest reach `cat-file`. */
  static async read(root: string, expressions: string[], mode: Request["mode"] = "contents"): Promise<GitObjectReadResult[]> {
    return await this.run(async () => {
      const cache = GitImmutableObjects.shared;
      const results = expressions.map(expression => isFullGitObjectId(expression) ? cache.get(root, expression, mode) : null);
      const misses = expressions.flatMap((expression, index) => results[index] ? [] : [{ expression, index }]);
      if (!misses.length) return results;
      const scope = scopes.getStore()!;
      let reader = scope.readers.get(root);
      if (!reader) {
        reader = new GitObjectReadSession(root);
        scope.readers.set(root, reader);
      }
      const recording = operationUsage.capture();
      const startedAt = performance.now();
      const read = await reader.read(misses.map(({ expression }) => expression), mode);
      recording.objectRead(misses.length, performance.now() - startedAt);
      misses.forEach(({ expression, index }, position) => {
        const object = read[position] ?? null;
        results[index] = object;
        if (object && isFullGitObjectId(expression)) cache.remember(root, expression, object);
      });
      return results;
    });
  }

  private readonly child: GitObjectReadProcess;
  private readonly closed: Promise<void>;
  private state: State = { kind: "open" };
  private readonly pending: Request[] = [];
  private header = Buffer.alloc(0);
  private payload: { result: NonNullable<GitObjectReadResult>; chunks: Buffer[]; remaining: number } | null = null;
  private stderr = "";

  constructor(root: string, start: (root: string) => GitObjectReadProcess = startGit) {
    try {
      this.child = start(root);
    } catch (error) {
      logProcess({ source: "GIT", subject: `object reader for ${root}`, status: "failed", detail: "spawn", error });
      throw error;
    }
    this.closed = new Promise<void>((resolve) => {
      this.child.once("close", (code: number | null) => {
        if (this.state.kind !== "failed") {
          if (code !== 0 || this.state.kind !== "closing" || this.pending.length || this.header.length || this.payload) {
            this.fail("closed", new Error(`Git object stream closed unexpectedly (exit ${code}).${this.stderr ? ` ${this.stderr}` : ""}`), false);
          } else this.state = { kind: "closed" };
        }
        resolve();
      });
    });
    this.child.once("error", (error: Error) => this.fail("process", error));
    this.child.stdin.on("error", (error: Error) => this.fail("stdin", error));
    this.child.stdout.on("error", (error: Error) => this.fail("stdout", error));
    this.child.stderr.on("error", (error: Error) => this.fail("stderr", error));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8").replace(/[\u0000-\u001f\u007f-\u009f]/gu, "?")).slice(0, 500);
    });
    this.child.stdout.on("data", (chunk: Buffer) => {
      try {
        this.consume(chunk);
      } catch (error) {
        this.fail("protocol", error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async read(expressions: string[], mode: Request["mode"] = "contents"): Promise<GitObjectReadResult[]> {
    if (this.state.kind !== "open") throw this.state.kind === "failed" ? this.state.error : new Error("Git object stream is closed.");
    if (expressions.some((value) => !value.trim() || /[\r\n]/u.test(value))) {
      throw new Error("A valid Git object expression is required.");
    }
    if (!expressions.length) return [];
    const results = expressions.map((expression) => new Promise<GitObjectReadResult>((resolve, reject) => {
      this.pending.push({ expression, mode, resolve, reject });
    }));
    const completed = Promise.all(results);
    try {
      this.child.stdin.write(expressions.map((expression) => `${mode} ${expression}\n`).join(""), (error) => {
        if (error) this.fail("stdin", error);
      });
    } catch (error) {
      this.fail("stdin", error instanceof Error ? error : new Error(String(error)));
    }
    return await completed;
  }

  async close() {
    if (this.state.kind === "open") {
      this.state = { kind: "closing" };
      try {
        this.child.stdin.end();
      } catch (error) {
        this.fail("stdin", error instanceof Error ? error : new Error(String(error)));
      }
    }
    await this.closed;
    if (this.state.kind === "failed") throw this.state.error;
  }

  private abort(error: Error) {
    if (this.state.kind === "closed" || this.state.kind === "failed") return;
    this.state = { kind: "failed", error };
    for (const request of this.pending.splice(0)) request.reject(error);
    this.header = Buffer.alloc(0);
    this.payload = null;
    this.child.kill();
  }

  private fail(stage: string, error: Error, kill = true) {
    if (this.state.kind === "failed" || this.state.kind === "closed") return;
    logProcess({ source: "GIT", subject: "object reader", status: "failed", detail: stage, error });
    this.state = { kind: "failed", error };
    for (const request of this.pending.splice(0)) request.reject(error);
    this.header = Buffer.alloc(0);
    this.payload = null;
    if (kill) this.child.kill();
  }

  private consume(chunk: Buffer) {
    if (this.state.kind === "failed" || this.state.kind === "closed") return;
    let offset = 0;
    while (offset < chunk.length) {
      const request = this.pending[0];
      if (!request) throw new Error("Git object stream returned an unsolicited response.");
      if (this.payload) {
        const take = Math.min(this.payload.remaining, chunk.length - offset);
        if (take) {
          this.payload.chunks.push(chunk.subarray(offset, offset + take));
          this.payload.remaining -= take;
          offset += take;
        }
        if (this.payload.remaining || offset === chunk.length) return;
        if (chunk[offset++] !== 0x0a) throw new Error("Git cat-file batch payload terminator is missing.");
        const { result, chunks } = this.payload;
        this.payload = null;
        this.pending.shift();
        request.resolve({ ...result, contents: Buffer.concat(chunks, result.size) });
        continue;
      }
      const end = chunk.indexOf(0x0a, offset);
      if (end < 0) {
        this.header = Buffer.concat([this.header, chunk.subarray(offset)]);
        return;
      }
      const header = Buffer.concat([this.header, chunk.subarray(offset, end)]).toString("utf8");
      this.header = Buffer.alloc(0);
      offset = end + 1;
      if (header === `${request.expression} missing`) {
        this.pending.shift();
        request.resolve(null);
        continue;
      }
      const match = /^([a-f0-9]+) (\S+) (\d+)$/iu.exec(header);
      const size = match ? Number(match[3]) : NaN;
      if (!match || !Number.isSafeInteger(size) || size < 0) throw new Error("Git cat-file returned an invalid object header.");
      const result = { objectId: match[1]!, type: match[2]!, size, contents: null };
      if (request.mode === "info") {
        this.pending.shift();
        request.resolve(result);
      } else {
        this.payload = { result, chunks: [], remaining: size };
      }
    }
  }
}
