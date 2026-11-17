/*
 * No production exports. Worker entry for bundled-worker.test.ts: answers each message using a workbench-shared module
 * (bundled) and a package (loaded by Node), and reports an error's stack when asked.
 */
import { parentPort } from "node:worker_threads";
import { z } from "workbench-shared/schema";
import { plainProcessLog } from "workbench-shared/process/process-log";

parentPort!.on("message", (message: string) => {
  if (message === "stack") {
    parentPort!.postMessage(new Error("fixture failure").stack ?? "");
    return;
  }
  parentPort!.postMessage(`${z.string().parse(message)}:${typeof plainProcessLog}`);
});
