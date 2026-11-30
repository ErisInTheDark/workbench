/*
 * Exports:
 * - MCP_EVENT_SCRIPT_TIMEOUT_MS: how long one event filter or script run may take.
 * - default createMcpEventFilter: runs a subscription's filter as its thread on one batch, which a scratch JSON file named by
 *   WB_EVENTS_FILE holds for the run.
 */
import createThreadJsonScriptRunner, { THREAD_JSON_SCRIPT_TIMEOUT_MS } from "../exec/thread-json-script";
import type { McpServerEventsOptions } from "./McpServerEvents";

export const MCP_EVENT_SCRIPT_TIMEOUT_MS = THREAD_JSON_SCRIPT_TIMEOUT_MS;

export default function createMcpEventFilter(
  ports: Parameters<typeof createThreadJsonScriptRunner>[0],
): NonNullable<McpServerEventsOptions["filter"]> {
  const run = createThreadJsonScriptRunner(ports);
  return async (threadId, command, batch) => await run(threadId, command, { variable: "WB_EVENTS_FILE", json: batch });
}
