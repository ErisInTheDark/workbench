/*
 * Exports:
 * - SubagentSettleReadinessPorts: lifecycle reads, parent message waits and stops a settle readiness wait needs.
 * - awaitSubagentSettleReadiness: stop children waiting for their parent's message, then wait until each is Completed or
 *   Stopped; returns those still working at the deadline.
 */
import type { ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";

const POLL_INTERVAL_MS = 1_000;
// Stop and turn completion reach thread state asynchronously; a settle issued right after can observe stale non-terminal
// state. The deadline still fails fast for a genuinely working child instead of waiting open-ended.
const SETTLE_READY_TIMEOUT_MS = 30_000;

export interface SubagentSettleReadinessPorts {
  getEntry(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<WorkbenchThreadSidebarEntry | null>;
  isWaitingFor(callerThreadId: WorkbenchThreadId, senderThreadId: WorkbenchThreadId): boolean;
  stopThread(threadId: WorkbenchThreadId): Promise<void>;
  /** Throws when the owner can no longer finish the wait, checked after each poll. */
  assertActive?(): void;
}

interface SettleCandidate {
  projectId: ProjectId;
  threadId: WorkbenchThreadId;
  parentThreadId: WorkbenchThreadId;
}

function isTerminal(entry: WorkbenchThreadSidebarEntry | null) {
  return entry?.entryKind === "subagent" && (entry.lifecycle.kind === "completed" || entry.lifecycle.kind === "stopped");
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * A child waiting for its parent's message can never finish while that parent is settling it, so settling stops it; each
 * poll rechecks, because a working child may start waiting mid-settle.
 */
export async function awaitSubagentSettleReadiness<Candidate extends SettleCandidate>(
  children: readonly Candidate[],
  ports: SubagentSettleReadinessPorts,
  signal: AbortSignal,
): Promise<Candidate[]> {
  const deadline = Date.now() + SETTLE_READY_TIMEOUT_MS;
  const stopped = new Set<WorkbenchThreadId>();
  const unfinished = async (candidates: readonly Candidate[]) => {
    const entries = await Promise.all(candidates.map(child => ports.getEntry(child.projectId, child.threadId)));
    return candidates.filter((_child, index) => !isTerminal(entries[index]!));
  };
  let working = [...children];
  while (true) {
    working = await unfinished(working);
    const parked = working.filter(child => !stopped.has(child.threadId) && ports.isWaitingFor(child.threadId, child.parentThreadId));
    for (const child of parked) {
      stopped.add(child.threadId);
      await ports.stopThread(child.threadId);
    }
    if (parked.length) working = await unfinished(working);
    if (!working.length || Date.now() >= deadline) return working;
    await delay(POLL_INTERVAL_MS, signal);
    ports.assertActive?.();
  }
}
