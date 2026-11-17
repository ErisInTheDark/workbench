/*
 * Exports:
 * - SHELL_AUDIT_SCOPES/ShellAuditInputSchema/ShellAuditInput: what `shell_audit` reads: whose commands, which view, window and page.
 * - ShellAuditSource: one place answering slices of an audit, such as this daemon's database or a child's daemon.
 * - ShellAuditPage/readShellAudit: one page across every source, merging longest-first pages or trend buckets, with what it could not cover.
 * - renderShellAudit: a page as the text its caller reads.
 */
import { createHash } from "node:crypto";
import { z } from "workbench-shared/schema";
import { formatDuration } from "workbench-shared/workbench/format-duration";
import type { RemoteCommandAuditQuery, RemoteCommandAuditResult } from "workbench-shared/workbench/network/network-remote-calls";
import { compileShellPattern } from "../lib/workbench/subagent/subagent-shell-policy";

export const SHELL_AUDIT_SCOPES = ["thread", "subagents", "project"] as const;
const BUCKETS = { hour: 3_600_000, day: 86_400_000 } as const;
const COMMAND_CHARS = 160;
const text = z.string().trim().min(1);

export const ShellAuditInputSchema = z.object({
  scope: z.enum(SHELL_AUDIT_SCOPES).default("thread").describe("thread: your own commands; subagents: your children's; project: every thread's in your project on this daemon."),
  names: z.array(text).max(50).optional().describe("subagents scope only: just these children."),
  view: z.enum(["longest", "trend"]).default("longest").describe("longest: finished commands, slowest first; trend: one pattern's run times per time bucket, newest first."),
  pattern: z.string().trim().min(1).max(500).optional().describe("Case-insensitive JS regex over the command; required for trend."),
  bucket: z.enum(["hour", "day"]).default("day").describe("trend only."),
  since: z.number().int().nonnegative().optional().describe("Epoch milliseconds."),
  until: z.number().int().nonnegative().optional().describe("Epoch milliseconds."),
  limit: z.number().int().min(1).max(50).default(20),
  cursor: text.max(4000).optional(),
}).strict().superRefine((input, context) => {
  const fail = (message: string) => context.addIssue({ code: "custom", message });
  if (input.view === "trend" && !input.pattern) fail("trend needs a pattern.");
  if (input.names && input.scope !== "subagents") fail("names needs the subagents scope.");
  if (input.since !== undefined && input.until !== undefined && input.since > input.until) fail("since must not follow until.");
  if (input.pattern === undefined) return;
  try { compileShellPattern(input.pattern); } catch (error) { fail(error instanceof Error ? error.message : String(error)); }
});
export type ShellAuditInput = z.output<typeof ShellAuditInputSchema>;

export interface ShellAuditSource {
  /** Stable across pages of one audit, so the cursor can keep each source's offset. */
  key: string;
  /** Names the source when it cannot answer. */
  label: string;
  read(query: RemoteCommandAuditQuery): Promise<RemoteCommandAuditResult>;
}

const CursorSchema = z.object({
  version: z.literal(1),
  signature: z.string(),
  /** The first page's end of window, so later pages page the same commands. */
  until: z.number().int().nonnegative(),
  offsets: z.record(z.string(), z.number().int().nonnegative()),
}).strict();
type Cursor = z.infer<typeof CursorSchema>;

function signature(input: ShellAuditInput) {
  const { cursor: _cursor, limit: _limit, until: _until, ...selection } = input;
  return createHash("sha256").update(JSON.stringify(selection)).digest("hex");
}

function readCursor(input: ShellAuditInput, now: number): Cursor {
  if (!input.cursor) return { version: 1, signature: signature(input), until: input.until ?? now, offsets: {} };
  let cursor: Cursor;
  try {
    cursor = CursorSchema.parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")));
  } catch {
    throw new Error("Invalid shell audit cursor.");
  }
  if (cursor.signature !== signature(input)) throw new Error("This cursor belongs to a shell audit with other filters.");
  return cursor;
}

function encode(cursor: Cursor) {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function localTime(ms: number, zoneOffsetMs: number, withTime: boolean) {
  return new Date(ms + zoneOffsetMs).toISOString().slice(0, withTime ? 16 : 10).replace("T", " ");
}

function clip(command: string) {
  const line = command.replace(/\s+/gu, " ").trim();
  return line.length > COMMAND_CHARS ? `${line.slice(0, COMMAND_CHARS)}…` : line;
}

type Answer = { source: ShellAuditSource; result: RemoteCommandAuditResult } | { source: ShellAuditSource; failure: string };

async function ask(sources: readonly ShellAuditSource[], query: (source: ShellAuditSource) => RemoteCommandAuditQuery): Promise<Answer[]> {
  return await Promise.all(sources.map(async source => {
    try {
      return { source, result: await source.read(query(source)) };
    } catch (error) {
      return { source, failure: error instanceof Error ? error.message : String(error) };
    }
  }));
}

type Bucket = RemoteCommandAuditResult["buckets"][number];

export interface ShellAuditPage {
  rows: RemoteCommandAuditResult["rows"];
  buckets: Bucket[];
  notCovered: Array<{ label: string; failure: string }>;
  expiredTurns: number;
  nextCursor: string | null;
}

function page(answers: readonly Answer[], content: Pick<ShellAuditPage, "rows" | "buckets">, next: Cursor | null): ShellAuditPage {
  return {
    ...content,
    notCovered: answers.flatMap(answer => "failure" in answer ? [{ label: answer.source.label, failure: answer.failure }] : []),
    expiredTurns: answers.reduce((total, answer) => total + ("result" in answer ? answer.result.expiredTurns : 0), 0),
    nextCursor: next ? encode(next) : null,
  };
}

/**
 * One page of an audit. Longest pages merge each source's next slowest commands and advance each source past what it
 * contributed; trend pages sum every source's buckets, so averages stay exact across sources.
 */
export async function readShellAudit(input: ShellAuditInput, sources: readonly ShellAuditSource[], options: {
  now: number; zoneOffsetMs: number;
}): Promise<ShellAuditPage> {
  const cursor = readCursor(input, options.now);
  const window = { pattern: input.pattern ?? null, since: input.since ?? null, until: cursor.until };
  if (input.view === "longest") {
    const answers = await ask(sources, source => ({ view: "longest", ...window, offset: cursor.offsets[source.key] ?? 0, limit: input.limit }));
    const candidates = answers.flatMap(answer => "result" in answer ? answer.result.rows.map(row => ({ row, key: answer.source.key })) : []);
    const taken = [...candidates].sort((left, right) => right.row.durationMs - left.row.durationMs).slice(0, input.limit);
    const counts = new Map<string, number>();
    for (const { key } of taken) counts.set(key, (counts.get(key) ?? 0) + 1);
    // A source may hold more when it filled the page or gave rows this page left out.
    const more = answers.some(answer => "result" in answer
      && (answer.result.rows.length === input.limit || answer.result.rows.length > (counts.get(answer.source.key) ?? 0)));
    const offsets = Object.fromEntries(sources.map(source => [source.key, (cursor.offsets[source.key] ?? 0) + (counts.get(source.key) ?? 0)]));
    return page(answers, { rows: taken.map(({ row }) => row), buckets: [] }, more ? { ...cursor, offsets } : null);
  }
  const answers = await ask(sources, () => ({
    view: "trend", ...window, bucketMs: BUCKETS[input.bucket], zoneOffsetMs: options.zoneOffsetMs,
  }));
  const merged = new Map<number, Bucket>();
  for (const answer of answers) {
    if (!("result" in answer)) continue;
    for (const bucket of answer.result.buckets) {
      const into = merged.get(bucket.start);
      merged.set(bucket.start, into ? {
        start: bucket.start, count: into.count + bucket.count, sumMs: into.sumMs + bucket.sumMs,
        minMs: Math.min(into.minMs, bucket.minMs), maxMs: Math.max(into.maxMs, bucket.maxMs),
      } : bucket);
    }
  }
  const offset = cursor.offsets.buckets ?? 0;
  const ordered = [...merged.values()].sort((left, right) => right.start - left.start);
  const buckets = ordered.slice(offset, offset + input.limit);
  const more = ordered.length > offset + buckets.length;
  return page(answers, { rows: [], buckets }, more ? { ...cursor, offsets: { buckets: offset + buckets.length } } : null);
}

export function renderShellAudit(input: ShellAuditInput, audit: ShellAuditPage, options: {
  zoneOffsetMs: number; labelOf?: (row: ShellAuditPage["rows"][number]) => string;
}) {
  const lines = input.view === "longest"
    ? audit.rows.map(row => [
      formatDuration(row.durationMs).padStart(8),
      ...options.labelOf ? [options.labelOf(row)] : [],
      localTime(row.createdAt, options.zoneOffsetMs, true), row.state, clip(row.command),
    ].join("  "))
    : audit.buckets.map(bucket => [
      localTime(bucket.start, options.zoneOffsetMs, input.bucket === "hour"), `runs ${bucket.count}`, `min ${formatDuration(bucket.minMs)}`,
      `avg ${formatDuration(Math.round(bucket.sumMs / bucket.count))}`, `max ${formatDuration(bucket.maxMs)}`,
    ].join("  "));
  const expired = audit.expiredTurns;
  return [
    lines.length ? lines.join("\n") : "No finished commands match.",
    ...audit.notCovered.map(entry => `Not covered: ${entry.label}: ${entry.failure}`),
    ...expired ? [`${expired} turn${expired === 1 ? "" : "s"} expired from storage; their commands are not counted.`] : [],
    ...audit.nextCursor ? [`More: call again with cursor ${audit.nextCursor}`] : [],
  ].join("\n");
}
