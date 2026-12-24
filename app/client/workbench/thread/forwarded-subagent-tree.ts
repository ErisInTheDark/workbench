/*
 * Exports:
 * - forwardedSubagentTree: every unsettled forwarded descendant of a top-level thread, at any depth and on any daemon, in
 *   tree order, walked through each thread's summary facts; also every thread whose summary the walk needs read.
 */
import type { ThreadSummaryFacts } from "workbench-shared/workbench/thread/thread-summary";

/** The parts of a thread summary the walk reads. */
type TreeSummary = {
  facts: Pick<ThreadSummaryFacts, "forwardedSubagents" | "subagentsElsewhere">;
  row: { entryKind: string; forwarded?: boolean; lifecycle: { settled: boolean } };
};

/**
 * Walks from `rootThreadId` through each thread's forwarded children in its folder and children elsewhere, keeping those
 * whose own summary says forwarded and unsettled, and following only them. `read` gives a summary or null while unknown;
 * `needed` lists every thread visited, so a caller can lease the missing ones and walk again until nothing new appears.
 */
export function forwardedSubagentTree(rootThreadId: string, read: (threadId: string) => TreeSummary | null) {
  const needed = [rootThreadId];
  const seen = new Set(needed);
  const forwarded: string[] = [];
  const visit = (threadId: string) => {
    const facts = read(threadId)?.facts;
    for (const childId of [...facts?.forwardedSubagents ?? [], ...facts?.subagentsElsewhere ?? []]) {
      if (seen.has(childId)) continue;
      seen.add(childId);
      needed.push(childId);
      const row = read(childId)?.row;
      if (row?.entryKind !== "subagent" || !row.forwarded || row.lifecycle.settled) continue;
      forwarded.push(childId);
      visit(childId);
    }
  };
  visit(rootThreadId);
  return { forwarded, needed };
}
