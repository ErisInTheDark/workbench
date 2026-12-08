/*
 * Exports:
 * - default createMcpEventFilter: runs a subscription's filter as its thread on one batch, which a scratch JSON file named by
 *   WB_EVENTS_FILE holds for the run.
 */
import createThreadJsonScriptRunner from "../exec/thread-json-script";
import type { McpServerEventsOptions } from "./McpServerEvents";

export default function createMcpEventFilter(
  ports: Parameters<typeof createThreadJsonScriptRunner>[0],
): NonNullable<McpServerEventsOptions["filter"]> {
  const run = createThreadJsonScriptRunner(ports);
  return async (threadId, command, batch) => await run(threadId, command, { variable: "WB_EVENTS_FILE", json: batch });
}
