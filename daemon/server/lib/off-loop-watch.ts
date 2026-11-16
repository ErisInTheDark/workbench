/*
 * Exports:
 * - default watchOffLoop: `fs.watch` hosted on one shared worker thread, delivering each worker turn's changed names per watch.
 */
import { Worker } from "node:worker_threads";

type WorkerRequest = { kind: "watch"; id: number; target: string; recursive: boolean } | { kind: "close"; id: number };
type WorkerEvent =
  | { kind: "watching"; id: number }
  | { kind: "changed"; id: number; names: (string | null)[] }
  | { kind: "failed"; id: number; message: string };

/** Past this many names in one worker turn, a watch hears one unnamed change instead. */
const NAMES_PER_TURN = 1_000;

/**
 * Plain CommonJS so it runs before any TypeScript loader exists in the worker. Platform change handling (on Windows, the
 * recursive ReadDirectoryChanges processing) can hold its thread for seconds; here that thread is never the daemon's.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { watch } = require("node:fs");
const watchers = new Map();
const pending = new Map();
let flushing = false;
const flush = () => {
  flushing = false;
  for (const [id, names] of pending) parentPort.postMessage({ kind: "changed", id, names: names === null ? [null] : [...names] });
  pending.clear();
};
parentPort.on("message", request => {
  if (request.kind === "close") {
    watchers.get(request.id)?.close();
    watchers.delete(request.id);
    pending.delete(request.id);
    return;
  }
  try {
    const watcher = watch(request.target, { recursive: request.recursive }, (_event, filename) => {
      if (!watchers.has(request.id)) return;
      const names = pending.has(request.id) ? pending.get(request.id) : new Set();
      if (names !== null) {
        if (filename === null || names.size >= workerData.namesPerTurn) pending.set(request.id, null);
        else pending.set(request.id, names.add(String(filename)));
      }
      if (!flushing) { flushing = true; setImmediate(flush); }
    });
    watcher.on("error", error => {
      watcher.close();
      watchers.delete(request.id);
      parentPort.postMessage({ kind: "failed", id: request.id, message: String(error && error.message || error) });
    });
    watchers.set(request.id, watcher);
    parentPort.postMessage({ kind: "watching", id: request.id });
  } catch (error) {
    parentPort.postMessage({ kind: "failed", id: request.id, message: String(error && error.message || error) });
  }
});
`;

interface Watch {
  changed(name: string | null): void;
  failed(error: Error): void;
  watching(): void;
}

const watches = new Map<number, Watch>();
let worker: Worker | null = null;
let nextId = 0;

function ensureWorker() {
  if (worker) return worker;
  const started = new Worker(WORKER_SOURCE, { eval: true, workerData: { namesPerTurn: NAMES_PER_TURN } });
  started.unref();
  started.on("message", (event: WorkerEvent) => {
    const watch = watches.get(event.id);
    if (!watch) return;
    if (event.kind === "watching") {
      watch.watching();
      return;
    }
    if (event.kind === "failed") {
      watches.delete(event.id);
      watch.failed(new Error(event.message));
      stopWhenIdle();
      return;
    }
    for (const name of event.names) watch.changed(name);
  });
  // A dead worker can no longer vouch for any tree, so every watch hears that it failed.
  started.on("error", (error: Error) => {
    if (worker === started) worker = null;
    const failed = [...watches.values()];
    watches.clear();
    for (const watch of failed) watch.failed(error);
  });
  worker = started;
  return started;
}

function stopWhenIdle() {
  if (watches.size || !worker) return;
  void worker.terminate();
  worker = null;
}

function post(request: WorkerRequest) {
  ensureWorker().postMessage(request);
}

/**
 * Watch `target` like `fs.watch`, off the daemon's event loop. `changed` receives each name changed during one worker turn
 * once, relative to `target`; null means something changed without a usable name. Failures, including a missing target,
 * arrive through `failed`, after which the watch is gone. `ready` settles once changes are being watched (or the watch
 * failed); `close` ends the watch.
 */
export default function watchOffLoop(
  target: string,
  options: { recursive: boolean },
  changed: (name: string | null) => void,
  failed: (error: Error) => void,
) {
  const id = ++nextId;
  const ready = Promise.withResolvers<void>();
  watches.set(id, {
    changed,
    failed: error => { ready.resolve(); failed(error); },
    watching: () => ready.resolve(),
  });
  post({ kind: "watch", id, target, recursive: options.recursive });
  return {
    ready: ready.promise,
    close: () => {
      ready.resolve();
      if (!watches.delete(id)) return;
      worker?.postMessage({ kind: "close", id } satisfies WorkerRequest);
      stopWhenIdle();
    },
  };
}
