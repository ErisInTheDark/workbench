/*
 * No exports. Worker entry: stream the `.heapsnapshot` file in workerData, summarise it and post a HeapSnapshotWorkerMessage.
 */
import { createReadStream } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

import type { HeapSnapshotWorkerMessage } from "./browse-recordings";
import { HeapSnapshotReader, summarizeHeapSnapshot } from "./heap-snapshot-summary";

const port = parentPort;
if (!port) throw new Error("heap-snapshot-worker must run inside a worker thread.");

async function summarize(path: string) {
  const reader = new HeapSnapshotReader();
  for await (const chunk of createReadStream(path, { encoding: "utf8" })) reader.write(chunk as string);
  return summarizeHeapSnapshot(reader.finish());
}

// Bundled workers compile as CommonJS, which has no top-level await.
void summarize((workerData as { path: string }).path).then(
  (summary): HeapSnapshotWorkerMessage => ({ kind: "completed", summary }),
  (error: unknown): HeapSnapshotWorkerMessage => ({ kind: "failed", message: error instanceof Error ? error.message : String(error) }),
).then((message) => port.postMessage(message));
