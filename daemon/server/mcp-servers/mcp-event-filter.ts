/*
 * Exports:
 * - MCP_EVENT_SCRIPT_TIMEOUT_MS: how long one event filter or script run may take.
 * - default createMcpEventFilter: runs a subscription's filter as its thread on one batch, which a scratch JSON file named by
 *   WB_EVENTS_FILE holds for the run.
 */
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { runThreadShellCommand, type ThreadSandboxRunner } from "../exec/thread-sandbox-runner";
import type { McpServerEventsOptions } from "./McpServerEvents";

export const MCP_EVENT_SCRIPT_TIMEOUT_MS = 60_000;
// The run's own deadline ends it first; this only frees the daemon side if the runner never answers.
const ABANDON_AFTER_MS = MCP_EVENT_SCRIPT_TIMEOUT_MS + 30_000;

export default function createMcpEventFilter(ports: {
  /** Where batches wait for their filter; each file goes once its run ends. */
  scratchDirectory: string;
  /** The thread and the folder its agent works in; null once it is gone. */
  thread(threadId: string): Promise<{ threadId: string; cwd: string } | null>;
  run: ThreadSandboxRunner;
}): NonNullable<McpServerEventsOptions["filter"]> {
  return async (threadId, command, batch) => {
    const thread = await ports.thread(threadId);
    if (!thread) throw new Error("The subscribing thread is gone.");
    await mkdir(ports.scratchDirectory, { recursive: true });
    const file = path.join(ports.scratchDirectory, `${randomUUID()}.json`);
    await writeFile(file, batch, "utf8");
    try {
      return await runThreadShellCommand(ports.run, thread, command, {
        env: { WB_EVENTS_FILE: file }, timeoutMs: MCP_EVENT_SCRIPT_TIMEOUT_MS,
      }, AbortSignal.timeout(ABANDON_AFTER_MS));
    } finally {
      await rm(file, { force: true });
    }
  };
}
