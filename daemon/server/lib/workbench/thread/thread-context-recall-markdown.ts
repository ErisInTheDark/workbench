/*
 * Exports:
 * - ThreadRecallWalk: which way a history page reads from its anchor.
 * - threadRecallTurnCommand: the exact command reading one turn.
 * - threadRecallAroundCommand: the exact command reading one record with its neighbours.
 * - ThreadRecallPage: a rendered page's Markdown and the structured result describing what it shows.
 * - renderThreadRecallHistory: fit one chronological narrative window into the response budget, splitting an oversized
 *   record at newline-preferred offsets, with exact older/newer continuation commands and adjacent-turn links.
 * - ThreadRecallNarrativeReach: why a handoff narrative starts where it does.
 * - ThreadRecallNarrative: a handoff narrative's text, its first record's ref, and one line naming that start, why, and the commands
 *   listing records after and before it.
 * - renderThreadRecallNarrative: render whole narrative records, unbudgeted, with the command reading older narrative, the failure that
 *   ended the walk early, and its start line.
 * - renderThreadRecallSearch: render ranked search hits with match evidence and one exact `--around` command per hit.
 */
import {
  WORKBENCH_THREAD_RECALL_MAX_RESPONSE_CHARACTERS,
  type WorkbenchThreadRecallKind,
} from "workbench-shared/types";
import type { ThreadRecallResult } from "workbench-shared/workbench/thread/thread-recall-result";
import type { HistoryPage, HistoryRecord } from "../../../database/history/history-query-contract.ts";

const MIN_PREFERRED_CHUNK_CHARACTERS = 1_000;
const SEARCH_CHROME_CHARACTERS = 3_000;
const SEARCH_HIT_CHROME_CHARACTERS = 300;

export type ThreadRecallWalk =
  | { direction: "latest" }
  | { direction: "before" | "after" | "around"; ref: string; offset: number | null };

interface Chunk { record: HistoryRecord; start: number; end: number }

export interface ThreadRecallPage { text: string; result: ThreadRecallResult }

function commandValue(value: string) {
  return /^[A-Za-z0-9_./:@+-]+$/u.test(value) ? value : JSON.stringify(value);
}

function kindFlags(kinds: readonly WorkbenchThreadRecallKind[] | null) {
  return (kinds ?? []).map(kind => ` --kind ${kind}`).join("");
}

function historyCommand(threadId: string, kinds: readonly WorkbenchThreadRecallKind[] | null, { anchor, turn }: { anchor?: { flag: string; ref: string }; turn?: string | null } = {}) {
  return `wb thread recall --thread ${commandValue(threadId)}${kindFlags(kinds)}${turn ? ` --turn ${commandValue(turn)}` : ""}${anchor ? ` --${anchor.flag} ${commandValue(anchor.ref)}` : ""}`;
}

/** The command that reads one turn, recovering it when retention expired it. */
export function threadRecallTurnCommand(threadId: string, turn: string) {
  return historyCommand(threadId, null, { turn });
}

/** The command that reads one record with its neighbours. */
export function threadRecallAroundCommand(threadId: string, ref: string) {
  return historyCommand(threadId, null, { anchor: { flag: "around", ref } });
}

function escapeAttribute(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeClosingTagLine(value: string, tagName: string) {
  const closingTag = `</${tagName}>`;
  return value.replace(/\r\n?/gu, "\n").split("\n").map(line => (
    line.trim() === closingTag ? line.replace(closingTag, `&lt;/${tagName}&gt;`) : line
  )).join("\n");
}

function recordTag(record: HistoryRecord, text: string, range?: { start: number; end: number }) {
  const total = record.text.length;
  const rangeAttributes = range && (range.start > 0 || range.end < total)
    ? ` start="${range.start}" end="${range.end}" total="${total}"`
    : "";
  return [
    `<${record.kind} id="${escapeAttribute(`ref:${record.ref}`)}" turn="${escapeAttribute(record.turnId ?? "")}"${record.retained ? " retained=\"true\"" : ""}${rangeAttributes}>`,
    escapeClosingTagLine(text, record.kind),
    `</${record.kind}>`,
  ].join("\n");
}

function join(parts: readonly string[]) {
  return parts.map(part => part.trim()).filter(Boolean).join("\n\n");
}

function header(walk: ThreadRecallWalk, kinds: readonly WorkbenchThreadRecallKind[] | null, threadId: string, turn: string | null, warnings: readonly string[]) {
  const kindLine = `Kinds: ${kinds?.join(", ") ?? "all"}${turn ? `\n\nTurn: ${turn}` : ""}`;
  const notes = warnings.map(warning => `Warning: ${warning}`);
  if (walk.direction === "latest") {
    return join([
      "# Thread Recall History",
      "Newest filtered narrative evidence. Older entries may be completed, rejected, or superseded; they are not automatically the current task.",
      kindLine, ...notes,
    ]);
  }
  return join([
    walk.direction === "before" ? "# Thread Recall History — Historical Page" : "# Thread Recall Context",
    "WARNING: Newer thread evidence may be omitted from this page. Do not infer the current objective or approval state from this page alone.",
    kindLine, `Return to newest: \`${historyCommand(threadId, kinds, { turn })}\``, ...notes,
  ]);
}

/**
 * The cut keeping the most text between a fixed edge `from` and a movable edge searched toward `to`, preferring
 * a line boundary when that still keeps a useful amount.
 */
function cut(text: string, from: number, to: number, fits: (offset: number) => boolean) {
  const forward = to > from;
  let lower = Math.min(from, to);
  let upper = Math.max(from, to);
  let best = from;
  while (lower <= upper) {
    const midpoint = Math.floor((lower + upper) / 2);
    if (fits(midpoint)) {
      best = midpoint;
      if (forward) lower = midpoint + 1; else upper = midpoint - 1;
    } else if (forward) upper = midpoint - 1; else lower = midpoint + 1;
  }
  if (best === from) throw new Error("Thread Recall could not fit record content inside the safe response budget.");
  if (forward) {
    const newline = text.lastIndexOf("\n", best - 1);
    return newline >= from && newline + 1 - from >= MIN_PREFERRED_CHUNK_CHARACTERS ? newline + 1 : best;
  }
  const newline = text.indexOf("\n", best);
  return newline >= best && from - (newline + 1) >= MIN_PREFERRED_CHUNK_CHARACTERS ? newline + 1 : best;
}

export function renderThreadRecallHistory({ kinds, page, threadId, turn, walk, warnings }: {
  kinds: readonly WorkbenchThreadRecallKind[] | null;
  page: Pick<HistoryPage, "records" | "older" | "newer" | "turnNeighbours">;
  threadId: string;
  turn: string | null;
  walk: ThreadRecallWalk;
  warnings: readonly string[];
}): ThreadRecallPage {
  const records = page.records;
  const anchorIndex = walk.direction === "latest" ? -1 : records.findIndex(record => record.ref === walk.ref);
  let chunks: Chunk[] = records.map(record => ({ record, start: 0, end: record.text.length }));
  // A split record re-read by its `ref@offset` continuation shows only the side not yet shown.
  if (walk.direction !== "latest" && walk.offset !== null && anchorIndex >= 0) {
    const anchor = chunks[anchorIndex]!;
    chunks[anchorIndex] = walk.direction === "before" ? { ...anchor, end: Math.min(walk.offset, anchor.end) } : { ...anchor, start: Math.min(walk.offset, anchor.end) };
  }
  let older = page.older;
  let newer = page.newer;
  const render = (shown: readonly Chunk[]) => {
    const first = shown[0];
    const last = shown.at(-1);
    const olderRef = first && first.start > 0 ? `${first.record.ref}@${first.start}` : first && older ? first.record.ref : null;
    const newerRef = last && last.end < last.record.text.length ? `${last.record.ref}@${last.end}` : last && newer ? last.record.ref : null;
    const adjacentTurn = (label: string, id: string | null | undefined) => id ? [`${label} turn: \`${historyCommand(threadId, kinds, { turn: id })}\``] : [];
    return join([
      header(walk, kinds, threadId, turn, warnings),
      ...(olderRef ? [`Older: \`${historyCommand(threadId, kinds, { turn, anchor: { flag: "before", ref: olderRef } })}\``] : adjacentTurn("Older", page.turnNeighbours?.older)),
      ...(shown.length ? shown.map(chunk => recordTag(chunk.record, chunk.record.text.slice(chunk.start, chunk.end), chunk)) : ["No records in this window."]),
      ...(newerRef ? ["---", `Newer: \`${historyCommand(threadId, kinds, { turn, anchor: { flag: "after", ref: newerRef } })}\``] : adjacentTurn("Newer", page.turnNeighbours?.newer)),
    ]);
  };
  const fits = (shown: readonly Chunk[]) => render(shown).length <= WORKBENCH_THREAD_RECALL_MAX_RESPONSE_CHARACTERS;
  // Keep the anchor's side: newest-first walks drop the oldest records, forward walks the newest, context its farther end.
  const keepNewest = walk.direction === "latest" || walk.direction === "before";
  while (chunks.length > 1 && !fits(chunks)) {
    const anchor = walk.direction === "around" ? chunks.findIndex(chunk => chunk.record.ref === walk.ref) : -1;
    const dropOldest = walk.direction === "around" ? anchor < 0 || anchor > chunks.length - 1 - anchor : keepNewest;
    if (dropOldest) { chunks = chunks.slice(1); older = true; } else { chunks = chunks.slice(0, -1); newer = true; }
  }
  if (chunks.length === 1 && !fits(chunks)) {
    const only = chunks[0]!;
    chunks = keepNewest
      ? [{ ...only, start: cut(only.record.text, only.end, only.start, start => fits([{ ...only, start }])) }]
      : [{ ...only, end: cut(only.record.text, only.start, only.end, end => fits([{ ...only, end }])) }];
  }
  return { text: render(chunks), result: { recordKinds: chunks.map(chunk => chunk.record.kind), matches: null } };
}

export type ThreadRecallNarrativeReach = "brief" | "chosen" | "capped" | "beginning" | "unreadable";

export interface ThreadRecallNarrative { text: string; startRef: string | null; start: string }

const EXCERPT_CHARACTERS = 100;

function narrativeReason(reach: ThreadRecallNarrativeReach, maxPages: number) {
  switch (reach) {
    case "brief": return "your latest brief with the proofs filed before it";
    case "chosen": return "the record you chose";
    case "capped": return `the oldest record ${maxPages} recall pages reach; no brief or chosen start within them`;
    case "beginning": return "the thread's first visible record; no brief or chosen start found";
    case "unreadable": return "the oldest record recall could read before older history failed to read";
  }
}

function excerpt(text: string) {
  const line = text.split("\n").map(part => part.trim()).find(Boolean) ?? "";
  return line.length > EXCERPT_CHARACTERS ? `${line.slice(0, EXCERPT_CHARACTERS - 3)}...` : line;
}

/**
 * Whole records in order, with the command reading what precedes them when older narrative exists, the failure that ended the walk
 * early, and the line naming their start.
 */
export function renderThreadRecallNarrative({ records, threadId, older, reach, maxPages, unreadable = null }: {
  records: readonly HistoryRecord[];
  threadId: string;
  older: boolean;
  reach: ThreadRecallNarrativeReach;
  maxPages: number;
  unreadable?: string | null;
}): ThreadRecallNarrative {
  const first = records[0];
  const before = first ? historyCommand(threadId, null, { anchor: { flag: "before", ref: first.ref } }) : null;
  const text = join([
    ...(unreadable ? [`Older narrative failed to read, so records before this point are missing: ${unreadable}`] : []),
    ...(before && older ? [`Older: \`${before}\``] : []),
    ...records.map(record => recordTag(record, record.text)),
  ]);
  if (!first) return { text, startRef: null, start: "nothing yet: this thread has no visible history." };
  const start = [
    `\`ref:${first.ref}\` (${first.kind}: ${JSON.stringify(excerpt(first.text))}), ${narrativeReason(reach, maxPages)}.`,
    ...(records.length > 1 ? [`Later records: \`${historyCommand(threadId, null, { anchor: { flag: "after", ref: first.ref } })}\`.`] : []),
    ...(older ? [`Earlier records: \`${before}\`.`] : []),
  ].join(" ");
  return { text, startRef: first.ref, start };
}

function searchCommand(threadId: string, query: string, kinds: readonly WorkbenchThreadRecallKind[] | null, limit: number, cursor: string) {
  return `wb thread recall search --thread ${commandValue(threadId)} --query ${commandValue(query)}${kindFlags(kinds)} --limit ${limit} --cursor ${commandValue(cursor)}`;
}

export function renderThreadRecallSearch({ kinds, limit, page, query, threadId }: {
  kinds: readonly WorkbenchThreadRecallKind[] | null;
  limit: number;
  page: Pick<HistoryPage, "records" | "nextCursor" | "search" | "coverage">;
  query: string;
  threadId: string;
}): ThreadRecallPage {
  const summary = page.search!;
  const perHit = Math.floor((WORKBENCH_THREAD_RECALL_MAX_RESPONSE_CHARACTERS - SEARCH_CHROME_CHARACTERS) / Math.max(1, page.records.length)) - SEARCH_HIT_CHROME_CHARACTERS;
  const excerpt = (text: string) => text.length > perHit ? `${text.slice(0, Math.max(0, perHit - 3))}...` : text;
  const markdown = join([
    "# Thread Recall Search",
    `Query: \`${query.replaceAll("`", "\\`")}\` (words in any order)`,
    `Kinds: ${kinds?.join(", ") ?? "all"}`,
    `Matches: ${summary.complete.toLocaleString("en-US")} with every term · ${summary.partial.toLocaleString("en-US")} with some; best first.`,
    `Terms: ${summary.terms.map(term => `${term.term} ${term.hits}`).join(" · ")}`,
    ...(summary.indexed < 1 ? [`Index still building (${Math.floor(summary.indexed * 100)}%); some older records are not searchable yet.`] : []),
    ...(page.coverage.expiredTurns ? [`${page.coverage.expiredTurns} turn(s) expired by retention; search sees only their retained text.`] : []),
    ...summary.corrections.map(correction => `Searched \`${correction.to}\` for \`${correction.from}\`, which matched nothing.`),
    ...(page.records.length ? [] : ["No records match. Try fewer or different words."]),
    ...page.records.flatMap(record => [
      recordTag(record, excerpt(record.excerpt ?? record.text)),
      `Context: \`${historyCommand(threadId, null, { anchor: { flag: "around", ref: record.ref } })}\``,
    ]),
    ...(page.nextCursor ? ["---", `More: \`${searchCommand(threadId, query, kinds, limit, page.nextCursor)}\``] : []),
  ]);
  if (markdown.length > WORKBENCH_THREAD_RECALL_MAX_RESPONSE_CHARACTERS) {
    throw new Error("Thread Recall search page exceeds the safe response budget.");
  }
  return {
    text: markdown,
    result: { recordKinds: page.records.map(record => record.kind), matches: { complete: summary.complete, partial: summary.partial } },
  };
}
