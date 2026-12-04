/*
 * Exports:
 * - THREAD_MOMENT_KINDS/ThreadMomentKind: the key places a thread records.
 * - ThreadMomentSchema/ThreadMoment: one key place, anchored on a transcript item, with its one-line summary.
 * - ThreadMomentsUpdateSchema/ThreadMomentsUpdate: a thread's whole moment list, or its changes since the last update.
 * - compareThreadMoments: transcript order, a turn's ending after everything else at its item.
 * - applyThreadMomentsUpdate: fold an update into an ordered list.
 * - summarizeThreadMoment: the first meaningful line of a moment's source text.
 */
import { z } from "workbench-shared/schema";

export const THREAD_MOMENT_KINDS = ["userMessage", "userSteer", "questionnaireAnswer", "plan", "completed", "stopped"] as const;
export type ThreadMomentKind = typeof THREAD_MOMENT_KINDS[number];

export const ThreadMomentSchema = z.object({
  id: z.number().int(),
  kind: z.enum(THREAD_MOMENT_KINDS),
  /** The transcript item the moment sits at; a turn's ending sits at the turn's last item. */
  itemId: z.string().min(1),
  turnIndex: z.number().int(),
  itemPosition: z.number(),
  summary: z.string(),
}).strict();
export type ThreadMoment = z.infer<typeof ThreadMomentSchema>;

export const ThreadMomentsUpdateSchema = z.object({
  kind: z.literal("moments"),
  threadId: z.string().min(1),
  /** The list replaces everything known; otherwise it adds to or replaces by id. */
  reset: z.boolean(),
  moments: z.array(ThreadMomentSchema),
  removedIds: z.array(z.number().int()),
}).strict();
export type ThreadMomentsUpdate = z.infer<typeof ThreadMomentsUpdateSchema>;

const SUMMARY_LENGTH = 160;

function endsTurn(moment: Pick<ThreadMoment, "kind">) {
  return moment.kind === "completed" || moment.kind === "stopped";
}

export function compareThreadMoments(left: ThreadMoment, right: ThreadMoment) {
  return left.turnIndex - right.turnIndex || left.itemPosition - right.itemPosition
    || Number(endsTurn(left)) - Number(endsTurn(right)) || left.id - right.id;
}

export function applyThreadMomentsUpdate(previous: readonly ThreadMoment[], update: ThreadMomentsUpdate): ThreadMoment[] {
  const replaced = new Set([...update.removedIds, ...update.moments.map(moment => moment.id)]);
  return [...(update.reset ? [] : previous.filter(moment => !replaced.has(moment.id))), ...update.moments].sort(compareThreadMoments);
}

export function summarizeThreadMoment(text: string) {
  const line = text.split(/\r?\n/u).map(candidate => candidate.replace(/^[#>*\-\s]+/u, "").trim()).find(Boolean) ?? "";
  return line.length > SUMMARY_LENGTH ? `${line.slice(0, SUMMARY_LENGTH - 1).trimEnd()}…` : line;
}
