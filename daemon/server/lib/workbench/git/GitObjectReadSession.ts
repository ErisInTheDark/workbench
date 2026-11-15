/*
 * Exports:
 * - default GitObjectReadSession: own operation-scoped Git object stores, operation-scoped fact memos, and deterministic
 *   disposal.
 * - GitObjectReadScope: a shared scope that separate steps of one long operation re-enter until its owner closes it.
 * Notable members: yieldSlice lets loops whose size grows with ref count hand the event loop back between bounded slices;
 * detached runs queue-owned work in a fresh scope independent of the request that started it; peek reads a memo without
 * computing it; read answers full-id
 * reads of already found objects from GitImmutableObjects and bills the rest to the current tracked operations.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";

import operationUsage from "../../operation-usage";
import GitImmutableObjects, { isFullGitObjectId } from "./GitImmutableObjects";
import GitObjectStore, { type GitObjectReadMode, type GitObjectReadResult } from "./GitObjectStore";

type Scope = { stores: Map<string, Promise<GitObjectStore>>; memos: Map<string, Promise<unknown>>; closed: boolean };

const scopes = new AsyncLocalStorage<Scope>();

/** A scope several separate steps of one long operation re-enter; its owner closes it once. */
export interface GitObjectReadScope {
  close(): Promise<void>;
}

function openScope(): Scope {
  return { stores: new Map(), memos: new Map(), closed: false };
}

/** Closes the scope's stores; a store that never opened already failed the read that wanted it. */
async function closeStores(scope: Scope) {
  scope.closed = true;
  const opened = await Promise.allSettled(scope.stores.values());
  scope.stores.clear();
  const cleanup = await Promise.allSettled(opened.flatMap(entry => entry.status === "fulfilled" ? [entry.value.close()] : []));
  return cleanup.flatMap(entry => entry.status === "rejected" ? [entry.reason as unknown] : []);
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
    const scope = openScope();
    const handle: GitObjectReadScope = {
      close: async () => {
        if (scope.closed) return;
        const failures = await closeStores(scope);
        if (failures.length) throw new AggregateError(failures, "Git object store cleanup failed.");
      },
    };
    sharedScopes.set(handle, scope);
    return handle;
  }

  static async run<T>(callback: () => Promise<T>, shared?: GitObjectReadScope): Promise<T> {
    if (shared) {
      const scope = sharedScopes.get(shared)!;
      if (scope.closed) throw new Error("Git object read scope is closed.");
      return await scopes.run(scope, callback);
    }
    const current = scopes.getStore();
    if (current) {
      if (current.closed) throw new Error("Git object read scope is closed.");
      return await callback();
    }
    const scope = openScope();
    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, value: await scopes.run(scope, callback) };
    } catch (error) {
      outcome = { ok: false, error };
    }
    const failures = await closeStores(scope);
    if (!outcome.ok) {
      if (failures.length) throw new AggregateError([outcome.error, ...failures], "Git operation and object store cleanup failed.");
      throw outcome.error;
    }
    if (failures.length) throw new AggregateError(failures, "Git object store cleanup failed.");
    return outcome.value;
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

  /** The current operation's memo under `key` if something already computed it; never computes. */
  static peek<T>(key: string): Promise<T> | undefined {
    const scope = scopes.getStore();
    return scope && !scope.closed ? scope.memos.get(key) as Promise<T> | undefined : undefined;
  }

  /** Drops the current operation's memos whose keys start with `prefix`, after the facts behind them changed. */
  static forget(prefix: string) {
    const scope = scopes.getStore();
    if (!scope) return;
    for (const key of scope.memos.keys()) if (key.startsWith(prefix)) scope.memos.delete(key);
  }

  /** Full-id reads of objects any earlier operation found are answered from memory; only the rest reach the store. */
  static async read(root: string, expressions: string[], mode: GitObjectReadMode = "contents"): Promise<GitObjectReadResult[]> {
    return await this.run(async () => {
      const cache = GitImmutableObjects.shared;
      const results = expressions.map(expression => isFullGitObjectId(expression) ? cache.get(root, expression, mode) : null);
      const misses = expressions.flatMap((expression, index) => results[index] ? [] : [{ expression, index }]);
      if (!misses.length) return results;
      const scope = scopes.getStore()!;
      let store = scope.stores.get(root);
      if (!store) {
        const opening = GitObjectStore.open(root);
        store = opening;
        scope.stores.set(root, opening);
        opening.catch(() => { if (scope.stores.get(root) === opening) scope.stores.delete(root); });
      }
      const finished = operationUsage.capture().objectReads(misses.length);
      let read: GitObjectReadResult[];
      try {
        read = await (await store).read(misses.map(({ expression }) => expression), mode);
      } finally {
        finished();
      }
      misses.forEach(({ expression, index }, position) => {
        const object = read[position] ?? null;
        results[index] = object;
        if (object && isFullGitObjectId(expression)) cache.remember(root, expression, object);
      });
      return results;
    });
  }
}
