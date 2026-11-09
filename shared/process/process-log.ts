/*
 * Exports:
 * - ProcessLogSource: the subsystem column every daemon and app log line starts with.
 * - ProcessLogStatus: a status word; its tone colours it, picks the log level, and its timing says how a duration reads.
 * - ProcessLogEntry: one structured log line.
 * - formatLogDuration: render a duration as `812ms` or `1.2s`.
 * - boundLogText: strip control characters from untrusted text and cap it.
 * - processLogPrefix: the start of every line from one source.
 * - formatProcessLog: render an entry as ` SOURCE subject status [in 1.2s] (detail)`; error and trace lines follow, each
 *   repeating ` SOURCE subject`.
 * - plainProcessLog: formatProcessLog without terminal styling.
 * - ProcessLogPort: an injectable entry sink.
 * - processLogTone: whether a status reads as good, plain, a notice or a failure.
 * - logProcess: write an entry to the process log, at the level its status tone implies.
 */
import { dim, green, red, stripTerminalStyle, yellow } from "./terminal-style.ts";

export type ProcessLogSource =
  | "APP" | "APPROVAL" | "BROWSE" | "CLAUDE" | "CLI" | "CLIENT" | "CODEX" | "DAEMON" | "DB" | "EXEC" | "GIT" | "HOST" | "HTTP" | "LEASE"
  | "LOOP" | "MCP" | "MEM" | "OPENCODE" | "PROJECT" | "PROVIDER" | "RELOAD" | "SKILL" | "STATS" | "SUBAGENT" | "THREAD"
  | "TRANSCRIPT" | "UPDATE" | "VIS" | "VOICE" | "WS";

type Tone = "good" | "plain" | "notice" | "bad";
/** How a duration follows the status: `ok in 1.2s`, `pending after 2.0s`, `behind for 3.0s`, `blocked 2.4s`. */
type Timing = "in" | "after" | "for" | "bare";

const STATUSES = {
  ok: { tone: "good", timing: "in" },
  ready: { tone: "good", timing: "in" },
  started: { tone: "good", timing: "in" },
  // Something went wrong first, so recovering is worth noticing.
  recovered: { tone: "notice", timing: "in" },
  restored: { tone: "good", timing: "in" },
  // Stored data needed fixing first, so it is worth noticing like a recovery.
  repaired: { tone: "notice", timing: "in" },
  reloaded: { tone: "good", timing: "in" },
  connected: { tone: "good", timing: "in" },
  disconnected: { tone: "plain", timing: "in" },
  admitted: { tone: "plain", timing: "in" },
  kept: { tone: "plain", timing: "in" },
  merged: { tone: "notice", timing: "in" },
  retired: { tone: "plain", timing: "in" },
  copying: { tone: "notice", timing: "after" },
  pending: { tone: "notice", timing: "after" },
  waiting: { tone: "notice", timing: "after" },
  behind: { tone: "notice", timing: "for" },
  blocked: { tone: "notice", timing: "bare" },
  slow: { tone: "notice", timing: "in" },
  retrying: { tone: "notice", timing: "after" },
  skipped: { tone: "notice", timing: "in" },
  cancelled: { tone: "notice", timing: "in" },
  interrupted: { tone: "notice", timing: "after" },
  deferred: { tone: "notice", timing: "in" },
  oversized: { tone: "notice", timing: "in" },
  stale: { tone: "notice", timing: "in" },
  degraded: { tone: "notice", timing: "in" },
  unavailable: { tone: "notice", timing: "in" },
  warning: { tone: "notice", timing: "in" },
  aborted: { tone: "notice", timing: "in" },
  closed: { tone: "notice", timing: "in" },
  replaced: { tone: "plain", timing: "in" },
  "send-error": { tone: "bad", timing: "in" },
  failed: { tone: "bad", timing: "in" },
  error: { tone: "bad", timing: "in" },
  exited: { tone: "bad", timing: "in" },
  refused: { tone: "bad", timing: "in" },
  rejected: { tone: "bad", timing: "in" },
  invalid: { tone: "bad", timing: "in" },
  timeout: { tone: "bad", timing: "after" },
  // An outcome nobody can confirm is as bad as a failure: the caller must not retry blindly.
  unknown: { tone: "bad", timing: "in" },
  lost: { tone: "bad", timing: "in" },
} as const satisfies Record<string, { tone: Tone; timing: Timing }>;

export type ProcessLogStatus = keyof typeof STATUSES;

export interface ProcessLogEntry {
  source: ProcessLogSource;
  /** What the line is about: an operation, method, thread or process. */
  subject?: string;
  status: ProcessLogStatus;
  elapsedMs?: number;
  /** Secondary facts, rendered dim in parentheses. */
  detail?: string | null;
  /** The failure itself, on following lines that repeat source and subject: its message in red, first frames, each cause. */
  error?: unknown;
  /** Other multi-line evidence, such as call sites, on following dim lines that repeat source and subject. */
  trace?: string | null;
}

const SUBJECT_LIMIT = 320;
const DETAIL_LIMIT = 600;
const LINE_LIMIT = 1_000;
const STACK_FRAMES = 4;
const MAX_CAUSE_DEPTH = 4;
const PAINT: Record<Tone, (value: string) => string> = { good: green, plain: value => value, notice: yellow, bad: red };

export function formatLogDuration(durationMs: number) {
  const duration = Math.max(0, durationMs);
  return duration < 1_000 ? `${Math.round(duration)}ms` : `${(duration / 1_000).toFixed(1)}s`;
}

export function boundLogText(value: string, limit = SUBJECT_LIMIT) {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ").trim().slice(0, limit);
}

/** What every line from `source` starts with, for readers that pick one subsystem's lines out of the log. */
export function processLogPrefix(source: ProcessLogSource) {
  return ` ${source} `;
}

/** An error's lines: each message line red, its first stack frames dim, then each cause and aggregated error the same way. */
function errorLines(error: unknown, depth: number, seen: Set<unknown>): string[] {
  if (depth > MAX_CAUSE_DEPTH || seen.has(error)) return [];
  seen.add(error);
  const label = depth ? "cause: " : "";
  const messageLines = (text: string) => text.split(/\r?\n/u).map(line => boundLogText(line, LINE_LIMIT)).filter(Boolean)
    .map((line, index) => red(`${index ? "" : label}${line}`));
  if (!(error instanceof Error)) return messageLines(typeof error === "string" ? error : `non-Error ${typeof error}`);
  const stack = (error.stack ?? "").split(/\r?\n/u);
  const firstFrame = stack.findIndex(line => /^\s+at /u.test(line));
  const message = firstFrame > 0 ? stack.slice(0, firstFrame).join("\n") : error.message || error.name;
  const frames = firstFrame < 0 ? [] : stack.slice(firstFrame, firstFrame + STACK_FRAMES).map(frame => dim(boundLogText(frame, LINE_LIMIT)));
  const nested = [...error.cause !== undefined ? [error.cause] : [], ...error instanceof AggregateError ? error.errors : []];
  return [...messageLines(message), ...frames, ...nested.flatMap(cause => errorLines(cause, depth + 1, seen))];
}

export function formatProcessLog({ source, subject, status, elapsedMs, detail, error, trace }: ProcessLogEntry) {
  const { tone, timing } = STATUSES[status];
  const duration = elapsedMs === undefined ? "" : timing === "bare"
    ? ` ${formatLogDuration(elapsedMs)}` : ` ${timing} ${formatLogDuration(elapsedMs)}`;
  const bounded = detail ? boundLogText(detail, DETAIL_LIMIT) : "";
  // Every line repeats the source and subject, so filtering the log by either keeps an error's evidence with it.
  const prefix = [` ${source}`, ...subject ? [boundLogText(subject)] : []].join(" ");
  const line = [prefix, `${PAINT[tone](status)}${duration}`, ...bounded ? [dim(`(${bounded})`)] : []].join(" ");
  const beneath = [
    ...error === undefined ? [] : errorLines(error, 0, new Set()),
    ...(trace ?? "").split(/\r?\n/u).map(text => boundLogText(text, LINE_LIMIT)).filter(Boolean).map(dim),
  ];
  return [line, ...beneath.map(text => `${prefix} ${text}`)].join("\n");
}

/** formatProcessLog without terminal styling, for sinks that are not terminals. */
export function plainProcessLog(entry: ProcessLogEntry) {
  return stripTerminalStyle(formatProcessLog(entry));
}

/** Where an owner sends its log entries; production passes `logProcess`, tests a recorder. */
export type ProcessLogPort = (entry: ProcessLogEntry) => void;

export function processLogTone(status: ProcessLogStatus) {
  return STATUSES[status].tone;
}

export function logProcess(entry: ProcessLogEntry) {
  const line = formatProcessLog(entry);
  const tone = processLogTone(entry.status);
  if (tone === "bad") console.error(line);
  else if (tone === "notice") console.warn(line);
  else console.info(line);
}
