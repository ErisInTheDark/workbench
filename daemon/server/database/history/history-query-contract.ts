/*
 * Exports:
 * - HISTORY_ITEM_KINDS/HistoryItemKind: item kinds shared by --kind filters, stats counts and item headers.
 * - HISTORY_NARRATIVE_KINDS/HistoryNarrativeKind: the user-visible conversation kinds Thread Recall reads.
 * - HISTORY_QUERY_ACTIONS: the stored-history actions.
 * - HistoryQuerySchema/HistoryQuery: validate one history query over either view.
 * - HISTORY_SINGLE_THREAD_ACTIONS: actions that read exactly one thread.
 * - HISTORY_SCOPES/HistoryScope: how far a managed caller's query reaches without named threads.
 * - HistoryCommandFieldsSchema/HistoryCommandField: every command option, unrefined, for per-action tool schemas.
 * - HistoryCommandQuerySchema/HistoryCommandQuery: add explicit exact-turn provider recovery, scope and all-project reach to CLI queries,
 *   whose single thread may be left to the caller's own.
 * - HistoryField/HistoryRow/HistoryRecord/HistorySearchSummary/HistoryPage: bounded results shared by worker and front-ends.
 * - HISTORY_RECORD_PARTS/HistoryRecordPart: the derived-record suffixes one item's narrative records carry, `:<kind><index>`.
 * - historyRecordRef: the ref of one item's record, or of one of its parts; the only way refs gain a suffix.
 * - readHistoryAnchor: split a `ref[@offset]` anchor into its item id, derived-record suffix and character offset; accepts every
 *   suffix historyRecordRef mints.
 * - HistoryQueryError: expected invalid query or stale-reference failure, recognisable across reload generations.
 */
import { z } from "workbench-shared/schema";
import { WORKBENCH_THREAD_RECALL_KINDS, type WorkbenchThreadRecallKind } from "workbench-shared/types";
import { ProviderKeySchema } from "workbench-shared/workbench/provider/provider-key";
import { ProofOfWorkChecklistSchema } from "workbench-shared/workbench/thread/proof-of-work";

const text = z.string().min(1).max(4096);
export const HISTORY_ITEM_KINDS = [
  "user-message", "user-steer", "agent-message", "commentary", "final-answer", "plan", "reasoning", "process", "tool",
  "collaboration", "tool-output", "file-change", "web-search", "questionnaire", "approval", "compaction", "unknown", "proof-of-work",
] as const;
export type HistoryItemKind = typeof HISTORY_ITEM_KINDS[number];
export const HISTORY_NARRATIVE_KINDS = WORKBENCH_THREAD_RECALL_KINDS satisfies readonly HistoryItemKind[];
export type HistoryNarrativeKind = WorkbenchThreadRecallKind;
export const HISTORY_QUERY_ACTIONS = ["projects", "threads", "turns", "search", "read", "show", "stats", "timeline", "instructions"] as const;

const queryFields = {
  view: z.enum(["items", "narrative"]).default("items"),
  threads: z.array(text).max(50).default([]),
  project: text.nullable().default(null),
  harness: ProviderKeySchema.nullable().default(null),
  turn: text.nullable().default(null),
  kinds: z.array(z.enum(HISTORY_ITEM_KINDS)).default([]),
  phase: z.enum(["commentary", "finalAnswer", "unknown"]).nullable().default(null),
  tool: text.nullable().default(null),
  file: text.nullable().default(null),
  since: z.number().int().nonnegative().nullable().default(null),
  until: z.number().int().nonnegative().nullable().default(null),
  archived: z.boolean().nullable().default(null),
  settled: z.boolean().nullable().default(null),
  /** Words match in any order, "quoted phrases" exactly, -word excludes. */
  query: z.string().trim().min(1).max(500).nullable().default(null),
  opaque: z.boolean().default(false),
  item: text.nullable().default(null),
  before: text.nullable().default(null),
  after: text.nullable().default(null),
  around: text.nullable().default(null),
  context: z.number().int().min(0).max(50).default(5),
  limit: z.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(16000).nullable().default(null),
  json: z.boolean().default(false),
  /** Timeline only: totals, phases and waste without one row per step. */
  summary: z.boolean().default(false),
  /** Timeline only: one context window, counted back from 0, the current provider session. */
  window: z.number().int().nonnegative().nullable().default(null)
    .describe("Read one context window: 0 is the current one, 1 the one before the latest compaction"),
  /** Instructions only: print the rebuilt instruction text after its token breakdown. */
  text: z.boolean().default(false),
};

const HistoryQueryObjectSchema = z.object({
  action: z.enum(HISTORY_QUERY_ACTIONS),
  ...queryFields,
  /** Checklists whose proofs the narrative view leaves out; set by Thread Recall from the thread's instructions, never a command option. */
  hiddenChecklists: z.array(ProofOfWorkChecklistSchema).default([]),
}).strict();

/** Single-thread actions need their thread only once scoping has filled it; commands may still leave it to the caller's own. */
export const HISTORY_SINGLE_THREAD_ACTIONS = ["read", "show", "turns", "timeline", "instructions"] as const;

function checkHistoryQuery(
  query: z.output<typeof HistoryQueryObjectSchema>, context: z.RefinementCtx, threads: "resolved" | "optional",
) {
  const fail = (message: string) => context.addIssue({ code: "custom", message });
  const singleThread = (HISTORY_SINGLE_THREAD_ACTIONS as readonly string[]).includes(query.action);
  if (singleThread && (threads === "resolved" ? query.threads.length !== 1 : query.threads.length > 1)) fail("Pass exactly one --thread <wb-thread-id>.");
  if (query.action !== "timeline" && query.summary) fail("--summary is only valid for timeline.");
  if (query.action !== "timeline" && query.window !== null) fail("--window is only valid for timeline.");
  if (query.window !== null && (query.since !== null || query.until !== null)) fail("--window selects its own range; drop --since and --until.");
  if (query.action !== "instructions" && query.text) fail("--text is only valid for instructions.");
  if (query.action === "show" && !query.item) fail("--item is required.");
  if (query.action === "search" && !query.query) fail("--query is required.");
  if (query.since !== null && query.until !== null && query.since > query.until) fail("--since must not follow --until.");
  const anchors = [query.before, query.after, query.around].filter(Boolean).length;
  if (anchors && query.action !== "read") fail("--before, --after and --around are only valid for read.");
  if (anchors > 1) fail("Pass at most one of --before, --after and --around.");
  if (query.item && query.action !== "show") fail("--item is only valid for show.");
  if (threads === "resolved" && query.turn && !query.threads.length) fail("--turn requires --thread.");
  if (query.view === "narrative") {
    if (!["read", "search"].includes(query.action)) fail("The narrative view only reads and searches.");
    if (query.threads.length !== 1) fail("The narrative view reads exactly one thread.");
    const itemFilters = [query.project, query.harness, query.phase, query.tool, query.file, query.since, query.until, query.archived, query.settled];
    if (itemFilters.some(value => value !== null) || query.opaque) fail("The narrative view filters only by thread, turn and kind.");
  }
  if (query.view === "narrative" && query.kinds.some(kind => !(HISTORY_NARRATIVE_KINDS as readonly string[]).includes(kind))) {
    fail(`Narrative kinds are: ${HISTORY_NARRATIVE_KINDS.join(", ")}.`);
  }
}

export const HistoryQuerySchema = HistoryQueryObjectSchema.superRefine((query, context) => checkHistoryQuery(query, context, "resolved"));
export type HistoryQuery = z.output<typeof HistoryQuerySchema>;

/** How far a managed caller's query reaches without named threads; widening is always explicit. */
export const HISTORY_SCOPES = ["thread", "subagents", "project"] as const;
export type HistoryScope = typeof HISTORY_SCOPES[number];

const MACHINE_SCOPE_ONLY = "only threads at the Workbench repository root or on this machine's daemon project";
const commandFields = {
  provider: z.boolean().default(false),
  allProjects: z.boolean().default(false).describe(`Read every project; ${MACHINE_SCOPE_ONLY}`),
  scope: z.enum(HISTORY_SCOPES).nullable().default(null)
    .describe("Without thread ids: thread (default) reads your own thread, subagents adds your direct subagents, project your whole project; not with threads, project or allProjects"),
};
/** Every command option without `action` or cross-field rules, so each action's tool can pick its own. */
export const HistoryCommandFieldsSchema = z.object({
  ...queryFields,
  ...commandFields,
  threads: queryFields.threads.describe("Exact Workbench thread ids; any thread Thread Recall can reach. Without ids, scope decides"),
  project: queryFields.project.describe(`Read this project; ${MACHINE_SCOPE_ONLY}`),
}).strict();
export type HistoryCommandField = keyof typeof HistoryCommandFieldsSchema.shape;

export const HistoryCommandQuerySchema = HistoryQueryObjectSchema.safeExtend(commandFields).superRefine((query, context) => {
  checkHistoryQuery(query, context, "optional");
  const fail = (message: string) => context.addIssue({ code: "custom", message });
  if (query.scope && (query.threads.length || query.project || query.allProjects)) {
    fail("--scope widens only from your own thread; drop it when naming --thread, --project or --all-projects.");
  }
  if (!query.provider) return;
  if (!["read", "search", "show"].includes(query.action)) fail("--provider is only valid for read, search and show.");
  if (query.threads.length > 1 || query.turn === null) fail("--provider requires exactly one thread and one --turn.");
});
export type HistoryCommandQuery = z.output<typeof HistoryCommandQuerySchema>;

export interface HistoryField {
  path: (string | number)[];
  value: string | number | boolean | null | [] | Record<string, never>;
  /** Present only when a string is abbreviated or split across pages. */
  offset?: number;
  length?: number;
}

/** One item, catalogue entry or stats summary in the items view. */
export interface HistoryRow {
  kind: string;
  id: string;
  threadId: string | null;
  turnId: string | null;
  projectId: string | null;
  title: string;
  createdAt: number | null;
  fields: HistoryField[];
  counts: Record<string, number>;
  /** Search hits only: compact text around the first matched term. */
  excerpt?: string;
}

/**
 * One user-visible conversation record in the narrative view. Derived plan records carry a `:plan<n>` ref suffix, agent messages a
 * user message carries `:agent<n>`.
 */
export interface HistoryRecord {
  ref: string;
  itemId: string;
  kind: HistoryNarrativeKind;
  threadId: string;
  turnId: string | null;
  text: string;
  /** Text kept from a retention-expired turn; its kind is inferred from the speaker. */
  retained: boolean;
  /** Search hits only: compact text around the first matched term. */
  excerpt?: string;
}

export interface HistorySearchSummary {
  /** Hits holding every term, then hits holding only some; phrase exactness is checked as pages fill. */
  complete: number;
  partial: number;
  terms: { term: string; hits: number }[];
  corrections: { from: string; to: string }[];
  /** Share of older history the background backfill has indexed, 0..1; below 1 some older items are not searchable yet. */
  indexed: number;
}

export interface HistoryPage {
  rows: HistoryRow[];
  records: HistoryRecord[];
  /** `expiredTurns`: turns whose payload retention removed; only an explicit provider recovery brings one back. */
  coverage: { threads: number; turns: number; materializedTurns: number; expiredTurns: number; items: number };
  nextCursor: string | null;
  /** Reads only: whether stored history continues beyond the returned window. */
  older: boolean;
  newer: boolean;
  /** Reads only: never-materialised turns inside the window, newest first. */
  gaps: string[];
  /** Reads only: retention-expired turns inside the window with nothing recovered; only explicit recovery restores them. */
  expired: string[];
  /** Turn-scoped narrative reads only: the turns on either side, so a walk continues past an empty or expired turn. */
  turnNeighbours: { older: string | null; newer: string | null } | null;
  search: HistorySearchSummary | null;
}

export const HISTORY_RECORD_PARTS = ["plan", "agent", "answer"] as const;

export interface HistoryRecordPart {
  kind: typeof HISTORY_RECORD_PARTS[number];
  index: number;
}

export function historyRecordRef(itemId: string, part?: HistoryRecordPart | null) {
  return part ? `${itemId}:${part.kind}${part.index}` : itemId;
}

const HISTORY_ANCHOR = new RegExp(`^([^:@]+)(?::((?:${HISTORY_RECORD_PARTS.join("|")})\\d+))?(?:@(\\d+))?$`, "u");

export function readHistoryAnchor(value: string) {
  const match = HISTORY_ANCHOR.exec(value);
  if (!match) throw new HistoryQueryError(`Invalid history reference: ${value.slice(0, 200)}`);
  return { itemId: match[1]!, part: match[2] ?? null, offset: match[3] === undefined ? null : Number(match[3]) };
}

export class HistoryQueryError extends Error {
  override readonly name = "HistoryQueryError";

  /** By name: a scoped reload leaves other nodes holding a different copy of this class. */
  static is(error: unknown): error is HistoryQueryError {
    return error instanceof Error && error.name === "HistoryQueryError";
  }
}
