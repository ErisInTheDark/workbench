/*
 * Exports:
 * - THREAD_DETAIL_IDS/ThreadDetailId: the details a thread display can show beside its status: row indicators and the activity time.
 * - THREAD_DETAIL_STATUSES/ThreadDetailStatus: status groups configured separately; waiting counts as working, stopped as finished.
 * - THREAD_DETAIL_SURFACES/ThreadDetailSurface: the displays configured separately: sidebar rows, subagent tabs and closed
 *   sidebar folders.
 * - ThreadDetailHidden: one hidden detail for one surface and status.
 * - DEFAULT_HIDDEN_THREAD_DETAILS: what a fresh install hides.
 * - ThreadDetails (namespace): which details a surface and status can show, a lifecycle's status group, normalise stored
 *   lists, read one display's hidden set and toggle one entry.
 */

export const THREAD_DETAIL_IDS = [
  "questionnaires", "draft", "draftFiles", "heldAgentMessages", "todos", "feedback", "proposals", "claims", "stash", "time",
] as const;
export type ThreadDetailId = typeof THREAD_DETAIL_IDS[number];

export const THREAD_DETAIL_STATUSES = ["working", "needsAttention", "finished"] as const;
export type ThreadDetailStatus = typeof THREAD_DETAIL_STATUSES[number];

export const THREAD_DETAIL_SURFACES = ["rows", "subagentTabs", "folders"] as const;
export type ThreadDetailSurface = typeof THREAD_DETAIL_SURFACES[number];

export interface ThreadDetailHidden {
  surface: ThreadDetailSurface;
  status: ThreadDetailStatus;
  detail: ThreadDetailId;
}

/** Subagent tabs draw only these details. */
const TAB_DETAILS: ReadonlySet<ThreadDetailId> = new Set(["draft", "draftFiles", "todos", "claims", "stash"]);

const hide = (surface: ThreadDetailSurface, status: ThreadDetailStatus, details: readonly ThreadDetailId[]) =>
  details.map(detail => ({ surface, status, detail }));

export const DEFAULT_HIDDEN_THREAD_DETAILS: readonly ThreadDetailHidden[] = Object.freeze([
  ...hide("rows", "working", ["stash", "heldAgentMessages", "todos"]),
  ...hide("rows", "needsAttention", ["todos", "proposals", "stash"]),
  ...hide("rows", "finished", ["heldAgentMessages", "claims", "stash"]),
  ...hide("subagentTabs", "working", ["stash"]),
  ...hide("subagentTabs", "needsAttention", ["stash"]),
  ...hide("folders", "working", ["stash", "draft", "todos"]),
  ...hide("folders", "needsAttention", ["draft", "todos", "stash"]),
  ...hide("folders", "finished", ["feedback", "stash"]),
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isOneOf = <Value extends string>(values: readonly Value[], value: unknown): value is Value =>
  values.some(candidate => candidate === value);

export const ThreadDetails = {
  /** Whether a display ever draws this detail for this status; the setting offers only these. */
  canShow(surface: ThreadDetailSurface, status: ThreadDetailStatus, detail: ThreadDetailId) {
    if (surface === "subagentTabs" && !TAB_DETAILS.has(detail)) return false;
    // A closed folder sums its threads' details; a draft's files stay with the draft row.
    if (surface === "folders" && detail === "draftFiles") return false;
    // Rows show addressed feedback only once work is done.
    return detail !== "feedback" || status === "finished";
  },

  /** The usable list from stored or edited data: known, showable and unique entries only. */
  normalize(value: unknown): ThreadDetailHidden[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const hidden: ThreadDetailHidden[] = [];
    for (const candidate of value) {
      if (!isRecord(candidate)) continue;
      const { detail, status, surface } = candidate;
      if (!isOneOf(THREAD_DETAIL_SURFACES, surface) || !isOneOf(THREAD_DETAIL_STATUSES, status) || !isOneOf(THREAD_DETAIL_IDS, detail)) continue;
      const key = `${surface}:${status}:${detail}`;
      if (seen.has(key) || !ThreadDetails.canShow(surface, status, detail)) continue;
      seen.add(key);
      hidden.push({ detail, status, surface });
    }
    return hidden;
  },

  /** The status group a thread lifecycle shows under; waiting is a working thread, a stopped one is finished. */
  statusOf(lifecycle: "working" | "needsAttention" | "completed" | "stopped" | null): ThreadDetailStatus | null {
    if (!lifecycle) return null;
    return lifecycle === "working" ? "working" : lifecycle === "needsAttention" ? "needsAttention" : "finished";
  },

  /** One display's hidden details for one status; a display with no status hides nothing. */
  hiddenFor(hidden: readonly ThreadDetailHidden[], surface: ThreadDetailSurface, status: ThreadDetailStatus | null): ReadonlySet<ThreadDetailId> {
    return new Set(status ? hidden.filter(entry => entry.surface === surface && entry.status === status).map(entry => entry.detail) : []);
  },

  /** Hide or show one detail for one display and status. */
  toggle(hidden: readonly ThreadDetailHidden[], entry: ThreadDetailHidden): ThreadDetailHidden[] {
    const same = (candidate: ThreadDetailHidden) =>
      candidate.surface === entry.surface && candidate.status === entry.status && candidate.detail === entry.detail;
    return hidden.some(same) ? hidden.filter(candidate => !same(candidate)) : [...hidden, entry];
  },
};
