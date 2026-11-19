/*
 * Exports:
 * - readClaudeSessionLatestStop: the newest refused main-conversation response in a Claude session log, with the category and
 *   explanation Claude's API gave in `stop_details`.
 */
import type { WorkbenchTaskSliceStop } from "workbench-shared/workbench/thread/thread-task-slice";
import type ClaudeSessionLog from "./claude-session-log";

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function record(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Refusals at or after `since` only; null when the log is missing or holds none. Lines that are not JSON, or not refusals, are skipped. */
export async function readClaudeSessionLatestStop(
  log: Pick<ClaudeSessionLog, "locate" | "lines">,
  sessionId: string,
  since: number,
  signal: AbortSignal,
): Promise<WorkbenchTaskSliceStop | null> {
  const file = await log.locate(sessionId);
  if (!file) return null;
  let latest: WorkbenchTaskSliceStop | null = null;
  for await (const line of log.lines(file)) {
    signal.throwIfAborted();
    if (!line.includes("\"refusal\"")) continue;
    let parsed: Record<string, unknown> | null;
    try { parsed = record(JSON.parse(line)); } catch { continue; }
    if (!parsed || parsed.type !== "assistant" || parsed.isSidechain === true) continue;
    const occurredAt = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) : Number.NaN;
    if (!Number.isFinite(occurredAt) || occurredAt < since) continue;
    const message = record(parsed.message);
    if (message?.stop_reason !== "refusal") continue;
    const details = record(message.stop_details);
    latest = { provider: "Claude", category: text(details?.category), explanation: text(details?.explanation) };
  }
  return latest;
}
