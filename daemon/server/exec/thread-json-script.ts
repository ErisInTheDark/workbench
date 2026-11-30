/*
 * Exports:
 * - THREAD_JSON_SCRIPT_TIMEOUT_MS: how long one run may take.
 * - ThreadJsonScriptRunner: runs a command as a thread with one JSON payload in a scratch file, returning its exit code and output.
 * - default createThreadJsonScriptRunner: bind a runner to thread resolution, a scratch directory and the sandbox runner; each payload
 *   file exists only for its run, named by the environment variable the caller chooses.
 */
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { runThreadShellCommand, type ThreadSandboxRunner } from "./thread-sandbox-runner";

export const THREAD_JSON_SCRIPT_TIMEOUT_MS = 60_000;
// The run's own deadline ends it first; this only frees the daemon side if the runner never answers.
const ABANDON_AFTER_MS = THREAD_JSON_SCRIPT_TIMEOUT_MS + 30_000;

export type ThreadJsonScriptRunner = (
  threadId: string, command: string, payload: { variable: string; json: string },
) => ReturnType<typeof runThreadShellCommand>;

export default function createThreadJsonScriptRunner(ports: {
  scratchDirectory: string;
  /** The thread and the folder its agent works in; null once it is gone. */
  thread(threadId: string): Promise<{ threadId: string; cwd: string } | null>;
  run: ThreadSandboxRunner;
}): ThreadJsonScriptRunner {
  return async (threadId, command, payload) => {
    const thread = await ports.thread(threadId);
    if (!thread) throw new Error("The thread is gone.");
    await mkdir(ports.scratchDirectory, { recursive: true });
    const file = path.join(ports.scratchDirectory, `${randomUUID()}.json`);
    await writeFile(file, payload.json, "utf8");
    try {
      return await runThreadShellCommand(ports.run, thread, command, {
        env: { [payload.variable]: file }, timeoutMs: THREAD_JSON_SCRIPT_TIMEOUT_MS,
      }, AbortSignal.timeout(ABANDON_AFTER_MS));
    } finally {
      await rm(file, { force: true });
    }
  };
}
