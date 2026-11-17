/*
 * No production exports. Tests protect bundled workers: messages posted before the bundle arrives are answered in order,
 * shared TypeScript and packages both load, stacks name the TypeScript source, and a failed build surfaces as the
 * worker's error.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import test from "node:test";

import startBundledWorker from "./bundled-worker";

test("a bundled worker answers messages posted before its bundle arrived, in order, with source-mapped stacks", async () => {
  const worker = startBundledWorker(new URL("./bundled-worker-fixture.ts", import.meta.url));
  try {
    const answers: string[] = [];
    const done = new Promise<void>((resolve) => {
      worker.on("message", (answer: string) => {
        answers.push(answer);
        if (answers.length === 3) resolve();
      });
    });
    worker.postMessage("first");
    worker.postMessage("second");
    worker.postMessage("stack");
    await done;
    assert.deepEqual(answers.slice(0, 2), ["first:function", "second:function"]);
    assert.match(answers[2]!, /bundled-worker-fixture\.ts:\d+/u, "stacks name the TypeScript source, not the bundle");
  } finally { await worker.terminate(); }
});

test("a worker whose entry fails to bundle reports the failure as its error", async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-bundled-worker-"));
  context.after(async () => await fs.rm(directory, { recursive: true, force: true }));
  const entry = path.join(directory, "broken.ts");
  await fs.writeFile(entry, "export const broken = ;\n");
  const worker = startBundledWorker(pathToFileURL(entry));
  const [error] = await once(worker, "error") as [Error];
  assert.match(error.message, /broken\.ts/u);
});
