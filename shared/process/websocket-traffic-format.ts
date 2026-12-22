/*
 * Exports:
 * - boundWebSocketLogText: strip control characters and cap untrusted log text.
 * - dimWebSocketDetail: style secondary transport details grey.
 * - formatWebSocketBytes: use consistent B/KB/MB units for requests and event traffic.
 * - formatWebSocketEventSummary: render one bounded traffic window line without payloads.
 * - WebSocketQuietTraffic/formatWebSocketQuietSummary: one line totalling routine traffic over a rollup period.
 * - WebSocketSubjectWindow/webSocketSubjectKey/formatWebSocketSubjectSummary: roll related subject frames into one line,
 *   named by their cause when one is known.
 * - WebSocketExchangeWindow/formatWebSocketExchangeSummary: one line per request cause with its reply and echoes.
 * - threadEventSubject: the thread a provider event names, as a log subject.
 */
const ANSI_DIM = "\u001b[2m";
const ANSI_RESET = "\u001b[0m";

export function boundWebSocketLogText(value: string, limit = 160) {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, limit);
}

export function dimWebSocketDetail(value: string) {
  return `${ANSI_DIM}${value}${ANSI_RESET}`;
}

export function formatWebSocketBytes(value: number) {
  if (value < 1_024) return `${Math.max(0, Math.round(value))}B`;
  if (value < 1_024 * 1_024) return `${(value / 1_024).toFixed(1)}KB`;
  return `${(value / 1_024 / 1_024).toFixed(1)}MB`;
}

/** Routine traffic too small to log window by window, totalled per direction over one rollup period. */
export interface WebSocketQuietTraffic {
  seconds: number;
  in: { count: number; bytes: number };
  out: { count: number; bytes: number };
  /** Labels by bytes carried, heaviest first. */
  heaviest: ReadonlyArray<readonly [label: string, bytes: number]>;
}

export function formatWebSocketQuietSummary(traffic: WebSocketQuietTraffic) {
  const totals = (["out", "in"] as const).filter(direction => traffic[direction].count)
    .map(direction => `${direction} ${traffic[direction].count} (${formatWebSocketBytes(traffic[direction].bytes)})`).join(", ");
  const heaviest = traffic.heaviest.slice(0, 3).map(([label, bytes]) => `${boundWebSocketLogText(label, 80)} ${formatWebSocketBytes(bytes)}`);
  return ` WS routine traffic ${totals} ${dimWebSocketDetail(`(${traffic.seconds}s; heaviest: ${heaviest.join(", ")})`)}`;
}

export function formatWebSocketEventSummary(direction: "in" | "out", label: string, count: number, bytes: number) {
  return ` WS ${direction} ${boundWebSocketLogText(label)} ${dimWebSocketDetail(`(count: ${count}, ${direction}: ${formatWebSocketBytes(bytes)})`)}`;
}

/** What related frames carried during one window, including every thread or project id prefix they named. */
export interface WebSocketSubjectWindow {
  direction: "in" | "out";
  subjects: Set<string>;
  /** Event kinds in arrival order, e.g. `codex:item/started` or a workspace observation kind. */
  kinds: Set<string>;
  fields: Set<string>;
  /** Distinct connections the frames went to; logged only when more than one. */
  connections: Set<string>;
  count: number;
  bytes: number;
  /** What the frames meant (`draft saved`), when a cause registry named it. */
  cause?: string;
}

/** One request/reply exchange cause and the echoes it caused, e.g. a saved draft. */
export interface WebSocketExchangeWindow {
  cause: string;
  subjects: Set<string>;
  count: number;
  inBytes: number;
  replyBytes: number;
  echoBytes: number;
}

/** `WS 5de07ba4 draft saved x3 (in: 1.7KB, reply: 5.1KB, echo: 2.5KB)`. Log lines stay ASCII: the host pipe mangles the rest. */
export function formatWebSocketExchangeSummary(window: WebSocketExchangeWindow) {
  const subjects = [...window.subjects];
  const named = subjects.length > 3 ? `${subjects.slice(0, 3).join(", ")} +${subjects.length - 3} ` : subjects.length ? `${subjects.join(", ")} ` : "";
  const sizes = [`in: ${formatWebSocketBytes(window.inBytes)}`, `reply: ${formatWebSocketBytes(window.replyBytes)}`,
    ...window.echoBytes ? [`echo: ${formatWebSocketBytes(window.echoBytes)}`] : []];
  return ` WS ${boundWebSocketLogText(`${named}${window.cause}`, 320)} x${window.count} ${dimWebSocketDetail(`(${sizes.join(", ")})`)}`;
}

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** The thread a provider event names (`threadId` or `thread.id`), as a subject; null when it names none. */
export function threadEventSubject(params: unknown): { subjects: string[]; fields: string[] } | null {
  if (!params || typeof params !== "object") return null;
  const values = params as { threadId?: unknown; thread?: { id?: unknown } | null };
  const threadId = typeof values.threadId === "string" ? values.threadId
    : typeof values.thread?.id === "string" ? values.thread.id : null;
  return threadId && THREAD_ID.test(threadId) ? { subjects: [threadId.slice(0, 8)], fields: [] } : null;
}

/** A named cause keys its own window per subject set, so each line says one thing happened to those threads. */
export function webSocketSubjectKey(direction: "in" | "out", subjects: readonly string[], group?: string, cause?: string) {
  if (cause) return `${direction}:cause:${cause}:${subjects.join(",")}`;
  return group ? `${direction}:group:${group}` : `${direction}:subjects:${subjects.join(",")}`;
}

/**
 * One line per subject window. A cause reads as what happened and which views heard it
 * (`WS out 5de07ba4 draft saved -> appState (count: 1, out: 616B)`); otherwise the kinds and fields that changed
 * (`WS out c6c7f1bd: thread, summaries [-waitingFor, status] (count: 3, out: 1.3KB)`).
 */
export function formatWebSocketSubjectSummary(window: WebSocketSubjectWindow) {
  const namedSubjects = [...window.subjects];
  const subjects = namedSubjects.length > 3
    ? `${namedSubjects.slice(0, 3).join(", ")} +${namedSubjects.length - 3}` : namedSubjects.join(", ");
  const kinds = [...window.kinds];
  const fields = [...window.fields];
  const kindList = `${kinds.slice(0, 6).join(", ")}${kinds.length > 6 ? ", ..." : ""}`;
  const label = window.cause ? `${subjects} ${window.cause} -> ${kindList}`
    : `${subjects}: ${kindList}` + (fields.length ? ` [${fields.slice(0, 8).join(", ")}${fields.length > 8 ? ", ..." : ""}]` : "");
  const tabs = window.connections.size > 1 ? `, to: ${window.connections.size}` : "";
  return ` WS ${window.direction} ${boundWebSocketLogText(label, 320)} ${dimWebSocketDetail(
    `(count: ${window.count}${tabs}, ${window.direction}: ${formatWebSocketBytes(window.bytes)})`)}`;
}
