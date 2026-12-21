/*
 * Exports:
 * - WorkbenchThreadRecallControllerRequest/WorkbenchThreadRecallControllerOptions: platform-neutral Thread Recall request and history ports.
 * - default WorkbenchThreadRecallController: read or search one thread's narrative through the history engine, recovering
 *   missing turns of the read window and any named expired turn from the provider once per request, and render bounded Markdown
 *   with its structured result; and read a compaction handoff's narrative back to a named record or the latest brief, naming where
 *   it starts and why, keeping its newer pages when an older one fails to read.
 */
import { describeErrorCauseChain } from "workbench-shared/process/error-cause-chain";
import { z } from "workbench-shared/schema";
import { WORKBENCH_THREAD_RECALL_KINDS, type WorkbenchThreadRecallKind } from "workbench-shared/types";
import type { ProofOfWorkChecklist } from "workbench-shared/workbench/thread/proof-of-work";
import type { ThreadRecallResult } from "workbench-shared/workbench/thread/thread-recall-result";
import {
  HistoryQuerySchema,
  readHistoryAnchor,
  type HistoryPage,
  type HistoryQuery,
  type HistoryRecord,
} from "../../../database/history/history-query-contract.ts";
import {
  renderThreadRecallHistory, renderThreadRecallNarrative, renderThreadRecallSearch, threadRecallTurnCommand, type ThreadRecallNarrativeReach,
  type ThreadRecallWalk,
} from "./thread-context-recall-markdown.ts";

/** Recovery reads providers turn by turn; a page recovers at most this many, newest first, and reports the rest. */
const MAX_RECOVERED_TURNS = 2;
const DEFAULT_SEARCH_LIMIT = 10;

export interface WorkbenchThreadRecallControllerRequest {
  body?: unknown;
  method: "GET" | "POST";
  /** Asked by a thread on another daemon. */
  relayed?: boolean;
  searchParams: URLSearchParams;
  threadId: string;
}

export interface WorkbenchThreadRecallControllerOptions {
  queryHistory(query: HistoryQuery): Promise<HistoryPage>;
  /** A null turn bootstraps a thread with no stored history. */
  materializeTurn(threadId: string, turnId: string | null, signal: AbortSignal): Promise<void>;
  /** The stored thread's canonical id and project root, or null when the thread has no stored history yet. */
  readThread(threadId: string): Promise<{ id: string; projectRoot: string } | null>;
  /** Checklists the thread's instructions hide; their proofs never reach recall. */
  readHiddenChecklists(threadId: string): Promise<readonly ProofOfWorkChecklist[]>;
  resolveProjectFromCwd(cwd: string): Promise<void>;
}

function readString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function readKinds(values: readonly string[]) {
  if (!values.length) return null;
  const kinds = [...new Set(values.map(readString))];
  if (kinds.some(kind => !(WORKBENCH_THREAD_RECALL_KINDS as readonly string[]).includes(kind))) {
    throw new Error(`kinds must use only: ${WORKBENCH_THREAD_RECALL_KINDS.join(", ")}.`);
  }
  return kinds as WorkbenchThreadRecallKind[];
}

const SearchBodySchema = z.object({
  action: z.literal("search"),
  query: z.string().trim().min(1).max(500),
  kinds: z.array(z.enum(WORKBENCH_THREAD_RECALL_KINDS)).min(1).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().min(1).max(16_000).optional(),
}).strict();

function issues(error: z.ZodError) {
  return error.issues.map(issue => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ");
}

function expiredWarning(query: HistoryQuery, expired: readonly string[], relayed: boolean) {
  const shown = `${expired.length} turn(s) in this window expired by retention; only their retained user and assistant text shows.`;
  if (relayed) return `${shown} Only their own daemon can recover them.`;
  if (query.turn) return shown;
  return `${shown} Naming a turn recovers it: \`${threadRecallTurnCommand(query.threads[0]!, expired[0]!)}\``;
}

/** Where the latest brief's narrative starts: its plan record, after the proofs of work filed just before it; -1 without a brief. */
function briefStart(records: readonly HistoryRecord[]) {
  let index = records.findLastIndex(record => record.kind === "plan");
  if (index < 0) return -1;
  while (index > 0 && records[index - 1]!.kind === "proof-of-work") index -= 1;
  return index;
}

export default class WorkbenchThreadRecallController {
  constructor(private readonly options: WorkbenchThreadRecallControllerOptions) {}

  /** Bootstrap a thread with no stored history, resolve its project like any agent endpoint, and return its stored id and hidden checklists. */
  async #prepare(threadId: string, signal: AbortSignal) {
    let stored = await this.options.readThread(threadId);
    if (stored === null) {
      await this.options.materializeTurn(threadId, null, signal);
      signal.throwIfAborted();
      stored = await this.options.readThread(threadId);
    }
    if (stored === null) throw new Error(`Thread Recall could not materialize thread ${threadId}.`);
    await this.options.resolveProjectFromCwd(stored.projectRoot);
    signal.throwIfAborted();
    const hiddenChecklists = [...await this.options.readHiddenChecklists(stored.id)];
    signal.throwIfAborted();
    return { hiddenChecklists, storedId: stored.id };
  }

  /**
   * Read once; when the window holds never-materialised turns, recover the newest few from the provider and read
   * again. A retention-expired turn recovers only when named, by a local caller: provider recovery can load a whole
   * native session, so walks never trigger it and another daemon's caller cannot.
   */
  async #readWindow(query: HistoryQuery, relayed: boolean, signal: AbortSignal) {
    const page = await this.options.queryHistory(query);
    const failures: string[] = [];
    let current = page;
    const recoverable = [...page.gaps.slice(0, MAX_RECOVERED_TURNS), ...(query.turn && !relayed ? page.expired : [])];
    if (recoverable.length) {
      for (const turnId of recoverable) {
        try {
          await this.options.materializeTurn(query.threads[0]!, turnId, signal);
        } catch (error) {
          if (signal.aborted) throw error;
          failures.push(`turn ${turnId}: ${describeErrorCauseChain(error, 300)}`);
        }
        signal.throwIfAborted();
      }
      current = await this.options.queryHistory(query);
    }
    const warnings = [
      ...failures.map(failure => `Provider recovery failed for ${failure}.`),
      ...(current.gaps.length ? [`${current.gaps.length} turn(s) in this window are not stored locally yet.`] : []),
      ...(current.expired.length ? [expiredWarning(query, current.expired, relayed)] : []),
    ];
    return { page: current, warnings };
  }

  /** Validate the whole request before any history or provider work. */
  #historyRequest(threadId: string, searchParams: URLSearchParams) {
    const kinds = readKinds(searchParams.getAll("kind"));
    const anchors = (["before", "after", "around"] as const).flatMap(direction => {
      const value = readString(searchParams.get(direction));
      return value ? [{ direction, value }] : [];
    });
    if (anchors.length > 1) throw new Error("Pass at most one of before, after and around.");
    const anchor = anchors[0];
    let walk: ThreadRecallWalk = { direction: "latest" };
    if (anchor) {
      const parsed = readHistoryAnchor(anchor.value);
      walk = { direction: anchor.direction, offset: parsed.offset, ref: parsed.part ? `${parsed.itemId}:${parsed.part}` : parsed.itemId };
    }
    const query = HistoryQuerySchema.parse({
      action: "read", view: "narrative", threads: [threadId], kinds: kinds ?? [], turn: readString(searchParams.get("turn")) || null,
      ...(anchor ? { [anchor.direction]: anchor.value } : {}),
    });
    return { kinds, query, walk };
  }

  #searchRequest(threadId: string, body: unknown) {
    const parsed = SearchBodySchema.safeParse(body);
    if (!parsed.success) throw new Error(`Invalid Thread Recall search: ${issues(parsed.error)}`);
    const limit = parsed.data.limit ?? DEFAULT_SEARCH_LIMIT;
    const kinds = parsed.data.kinds ?? null;
    const query = HistoryQuerySchema.parse({
      action: "search", view: "narrative", threads: [threadId], query: parsed.data.query, kinds: kinds ?? [], limit,
      ...(parsed.data.cursor ? { cursor: parsed.data.cursor } : {}),
    });
    return { kinds, limit, query, text: parsed.data.query };
  }

  /**
   * Newest narrative pages back to the record `from` names, or by default back to the latest brief and the proofs of work filed just
   * before it, reading at most `maxPages` pages; without either start it is simply the newest pages. Also names that start and why.
   * An older page that fails to read ends the walk with the newer pages and names the failure, so a handoff never depends on it.
   * Never recovers turns.
   */
  async narrative(threadId: string, start: { from: string | null; maxPages: number }, signal: AbortSignal) {
    const { hiddenChecklists, storedId } = await this.#prepare(threadId, signal);
    const query = HistoryQuerySchema.parse({ action: "read", view: "narrative", threads: [storedId], kinds: [], turn: null });
    const from = start.from?.replace(/^ref:/u, "").trim() || null;
    let records: HistoryRecord[] = [];
    let older = false;
    let reach: ThreadRecallNarrativeReach = "capped";
    let unreadable: string | null = null;
    for (let page = 0; page < start.maxPages; page += 1) {
      const before = records[0]?.itemId;
      let read: HistoryPage;
      try {
        read = await this.options.queryHistory({ ...query, hiddenChecklists, ...(before ? { before } : {}) });
      } catch (error) {
        if (signal.aborted || !before) throw error;
        unreadable = describeErrorCauseChain(error, 300);
        reach = "unreadable";
        break;
      }
      signal.throwIfAborted();
      records = [...read.records, ...records];
      older = read.older && read.records.length > 0;
      const cut = from ? records.findIndex(record => record.ref === from) : briefStart(records);
      // A brief whose proofs reach this page's edge may have more on the page before it.
      if (cut > 0 || (cut === 0 && (from !== null || !older))) {
        records = records.slice(cut);
        older = older || cut > 0;
        reach = from ? "chosen" : "brief";
        break;
      }
      if (!older) {
        reach = "beginning";
        break;
      }
    }
    return renderThreadRecallNarrative({ records, threadId: storedId, older, reach, maxPages: start.maxPages, unreadable });
  }

  /** One page as agent-facing Markdown and its structured result; rejects invalid requests before any history work. */
  async execute(request: WorkbenchThreadRecallControllerRequest, signal: AbortSignal): Promise<{ text: string; structuredContent: ThreadRecallResult }> {
    const threadId = readString(request.threadId);
    if (!threadId) throw new Error("Thread Recall requires a threadId.");
    signal.throwIfAborted();
    const page = request.method === "GET"
      ? await this.#history(threadId, request, signal)
      : await this.#search(threadId, await request.body, signal);
    return { text: page.text, structuredContent: page.result };
  }

  async #history(threadId: string, request: WorkbenchThreadRecallControllerRequest, signal: AbortSignal) {
    const { kinds, query, walk } = this.#historyRequest(threadId, request.searchParams);
    const { hiddenChecklists, storedId } = await this.#prepare(threadId, signal);
    const { page, warnings } = await this.#readWindow({ ...query, hiddenChecklists, threads: [storedId] }, request.relayed ?? false, signal);
    return renderThreadRecallHistory({ kinds, page, threadId: storedId, turn: query.turn, walk, warnings });
  }

  async #search(threadId: string, body: unknown, signal: AbortSignal) {
    const { kinds, limit, query, text } = this.#searchRequest(threadId, body);
    const { hiddenChecklists, storedId } = await this.#prepare(threadId, signal);
    const page = await this.options.queryHistory({ ...query, hiddenChecklists, threads: [storedId] });
    return renderThreadRecallSearch({ kinds, limit, page, query: text, threadId: storedId });
  }
}
