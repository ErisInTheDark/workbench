/*
 * Exports:
 * - WorkbenchThreadStatusTone/WorkbenchThreadStatusControlTone: shared visual tone contracts for thread lifecycle presentation; `asking`
 *   marks a thread whose background questionnaires wait on the user, `claims` one waiting for other threads' claims.
 * - getNeedsAttentionThreadStatusTone: map attention urgency to amber or purple.
 * - getWorkbenchThreadStatusClassName/getWorkbenchThreadStatusControlClassName: own shared text and context-control color classes.
 */
import { claimOverlapTone } from "./thread-view/claim-overlap-tone";

export type WorkbenchThreadStatusTone =
  | "asking" | "claims" | "completed" | "needs-attention" | "needs-attention-active" | "stopped" | "waiting" | "working";
export type WorkbenchThreadStatusControlTone = Exclude<WorkbenchThreadStatusTone, "asking" | "claims" | "waiting" | "working">;

export function getNeedsAttentionThreadStatusTone(highPriority: boolean): "needs-attention" | "needs-attention-active" {
  return highPriority ? "needs-attention-active" : "needs-attention";
}

export function getWorkbenchThreadStatusClassName(tone: WorkbenchThreadStatusTone) {
  if (tone === "working") return "text-sky-600 dark:text-sky-300";
  if (tone === "claims") return claimOverlapTone.text;
  if (tone === "waiting" || tone === "stopped") return "text-fg/muted";
  if (tone === "needs-attention-active") return "text-thread-attention";
  if (tone === "needs-attention" || tone === "asking") return "text-thread-attention-secondary";
  return "text-emerald-600 dark:text-emerald-300";
}

export function getWorkbenchThreadStatusControlClassName(tone: WorkbenchThreadStatusControlTone | undefined) {
  if (tone === "needs-attention-active") return "!text-thread-attention hover:!text-thread-attention focus-visible:!text-thread-attention";
  if (tone === "needs-attention") return "!text-thread-attention-secondary hover:!text-thread-attention-secondary focus-visible:!text-thread-attention-secondary";
  if (tone === "completed") return "!text-emerald-600 hover:!text-emerald-600 focus-visible:!text-emerald-600 dark:!text-emerald-300 dark:hover:!text-emerald-300 dark:focus-visible:!text-emerald-300";
  if (tone === "stopped") return "!text-fg/muted hover:!text-fg/muted focus-visible:!text-fg/muted";
  return "";
}
