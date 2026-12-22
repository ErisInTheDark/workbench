/*
 * Exports:
 * - WebSocketEventSubject: the threads one event is about, for subject-grouped lines.
 * - WorkbenchWebSocketEventLogOptions: clock, scheduler and log ports.
 * - default WorkbenchWebSocketEventLog: aggregate traffic logs per subject (and cause, when known) when events name one,
 *   else per event type, inner event detail and direction; heartbeats are never logged, and routine windows (quick small
 *   request replies included) roll into one line a minute naming the heaviest traffic.
 */
import type { WorkbenchHarness } from "workbench-shared/types";
import { WORKBENCH_EVENT_STREAM_ACK_METHOD } from "workbench-shared/workbench/websocket-stream";
import { webSocketMethodLabel } from "./websocket-log-format";
import {
  formatWebSocketEventSummary, formatWebSocketSubjectSummary, webSocketSubjectKey, type WebSocketSubjectWindow,
} from "workbench-shared/process/websocket-traffic-format";
import WebSocketRoutineTraffic, { ROUTINE_WEBSOCKET_WINDOW_BYTES } from "workbench-shared/process/websocket-routine-traffic";

/** The threads an event is about; `kind` replaces the method label in the subject line (e.g. an observation kind). */
export interface WebSocketEventSubject {
  subjects: readonly string[];
  fields: readonly string[];
  kind?: string;
  /** Stable traffic class whose changing subjects share one bounded log window. */
  group?: string;
  /** What the event meant (`observationDeltaCause`); a named cause gets its own line per subject set. */
  cause?: string;
  /** A routine tick that carries no news; never logged. */
  heartbeat?: boolean;
}

type Timer = ReturnType<typeof setTimeout>;
const DEFAULT_WINDOW_MS = 2_000;
const FREQUENT_OUTBOUND_WINDOW_MS = 10_000;
const FREQUENT_OUTBOUND_LABELS = new Set([
  "codex:item/started",
  "codex:item/completed",
  "codex:item/fileChange/patchUpdated",
  "codex:hook/started",
  "codex:hook/completed",
  "codex:item/reasoning/summaryPartAdded",
  "codex:item/reasoning/summaryTextDelta",
  "codex:thread/tokenUsage/updated",
  "codex:account/rateLimits/updated",
  "wb:thread-state/updated",
]);
const EXCLUDED_EVENTS = new Set([
  `in:${webSocketMethodLabel("workbench", WORKBENCH_EVENT_STREAM_ACK_METHOD)}`,
]);

interface EventWindow {
  bytes: number;
  count: number;
  deadline: number;
  direction: "in" | "out";
  label: string;
  windowMs: number;
}

export interface WorkbenchWebSocketEventLogOptions {
  clearTimeout?: (timer: Timer) => void;
  now?: () => number;
  /** Windows carrying fewer bytes join the periodic routine traffic line; 0 logs every window. */
  quietBelowBytes?: number;
  setTimeout?: (callback: () => void, delayMs: number) => Timer;
  writeLine?: (line: string) => void;
}

export default class WorkbenchWebSocketEventLog {
  private readonly cancel: NonNullable<WorkbenchWebSocketEventLogOptions["clearTimeout"]>;
  private state: "active" | "suspended" | "disposed" = "active";
  private readonly now: NonNullable<WorkbenchWebSocketEventLogOptions["now"]>;
  private readonly quietBelowBytes: number;
  private readonly routine = new WebSocketRoutineTraffic();
  private readonly schedule: NonNullable<WorkbenchWebSocketEventLogOptions["setTimeout"]>;
  private timer: Timer | null = null;
  private timerDeadline: number | null = null;
  private readonly windows = new Map<string, EventWindow>();
  private readonly subjectWindows = new Map<string, WebSocketSubjectWindow & { deadline: number }>();
  private readonly writeLine: NonNullable<WorkbenchWebSocketEventLogOptions["writeLine"]>;

  constructor({
    clearTimeout: cancel = clearTimeout,
    now = Date.now,
    quietBelowBytes = ROUTINE_WEBSOCKET_WINDOW_BYTES,
    setTimeout: schedule = setTimeout,
    writeLine = (line) => process.stdout.write(`${line}\n`),
  }: WorkbenchWebSocketEventLogOptions = {}) {
    this.cancel = cancel;
    this.now = now;
    this.quietBelowBytes = quietBelowBytes;
    this.schedule = schedule;
    this.writeLine = writeLine;
  }

  /**
   * `detail` names the event inside an envelope; each detail rolls up in its own window. Events naming `subject`
   * threads instead roll up per subject set, so everything one thread did in a window reads as one line.
   */
  record(
    direction: "in" | "out", harness: WorkbenchHarness | "unknown" | "workbench", method: string, bytes: number,
    detail: string | null = null, subject: WebSocketEventSubject | null = null,
  ) {
    this.recordLabelled(direction, webSocketMethodLabel(harness, method), bytes, detail, subject);
  }

  /** A quick request and its reply, under the request's own label, as routine traffic. */
  recordReply(label: string, bytes: number) {
    this.recordLabelled("in", label, bytes, null, null);
  }

  private recordLabelled(
    direction: "in" | "out", methodLabel: string, bytes: number, detail: string | null, subject: WebSocketEventSubject | null,
  ) {
    if (this.state !== "active") return;
    if (EXCLUDED_EVENTS.has(`${direction}:${methodLabel}`) || subject?.heartbeat) return;
    if (subject?.subjects.length) {
      this.recordSubject(direction, subject.kind ?? methodLabel, subject, bytes);
      return;
    }
    const label = detail ? `${methodLabel} ${detail}` : methodLabel;
    const key = `${direction}:${label}`;
    const now = this.now();
    const window = this.windows.get(key) ?? {
      bytes: 0,
      count: 0,
      deadline: now,
      direction,
      label,
      windowMs: direction === "out" && FREQUENT_OUTBOUND_LABELS.has(methodLabel)
        ? FREQUENT_OUTBOUND_WINDOW_MS
        : DEFAULT_WINDOW_MS,
    };
    window.bytes += bytes;
    window.count += 1;
    this.windows.set(key, window);
    if (window.deadline <= now) {
      this.flush(window);
      window.deadline = now + window.windowMs;
    }
    this.scheduleNext();
  }

  /** A subject window opens on its first event and logs once when its window ends. */
  private recordSubject(direction: "in" | "out", kind: string, subject: WebSocketEventSubject, bytes: number) {
    const key = webSocketSubjectKey(direction, subject.subjects, subject.group, subject.cause);
    const window = this.subjectWindows.get(key) ?? {
      direction, subjects: new Set<string>(), kinds: new Set<string>(), fields: new Set<string>(),
      connections: new Set<string>(), count: 0, bytes: 0, deadline: this.now() + DEFAULT_WINDOW_MS,
      ...subject.cause ? { cause: subject.cause } : {},
    };
    for (const named of subject.subjects) window.subjects.add(named);
    window.kinds.add(kind);
    for (const field of subject.fields) window.fields.add(field);
    window.count += 1;
    window.bytes += bytes;
    this.subjectWindows.set(key, window);
    this.scheduleNext();
  }

  dispose() {
    if (this.state === "disposed") return;
    this.state = "disposed";
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = null;
    this.timerDeadline = null;
    for (const window of this.windows.values()) this.flush(window);
    this.windows.clear();
    for (const window of this.subjectWindows.values()) this.flushSubject(window);
    this.subjectWindows.clear();
    this.flushQuiet();
  }

  suspend() {
    if (this.state === "disposed") throw new Error("WebSocket event log is disposed.");
    this.state = "suspended";
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = null;
    this.timerDeadline = null;
  }

  resumeAfterFailedReload() {
    if (this.state === "disposed") throw new Error("WebSocket event log is disposed.");
    this.state = "active";
    this.scheduleNext();
  }

  private scheduleNext() {
    if ((!this.windows.size && !this.subjectWindows.size && this.routine.deadline === null) || this.state !== "active") return;
    let deadline = this.routine.deadline ?? Infinity;
    for (const window of this.windows.values()) deadline = Math.min(deadline, window.deadline);
    for (const window of this.subjectWindows.values()) deadline = Math.min(deadline, window.deadline);
    if (this.timer !== null) {
      if (this.timerDeadline !== null && this.timerDeadline <= deadline) return;
      this.cancel(this.timer);
      this.timer = null;
      this.timerDeadline = null;
    }
    const timer = this.schedule(() => {
      if (this.timer !== timer || this.state !== "active") return;
      this.timer = null;
      this.timerDeadline = null;
      const now = this.now();
      for (const [key, window] of this.windows) {
        if (window.deadline > now) continue;
        if (window.count === 0) {
          this.windows.delete(key);
        } else {
          this.flush(window);
          window.deadline = now + window.windowMs;
        }
      }
      for (const [key, window] of this.subjectWindows) {
        if (window.deadline > now) continue;
        this.subjectWindows.delete(key);
        this.flushSubject(window);
      }
      if ((this.routine.deadline ?? Infinity) <= now) this.flushQuiet();
      this.scheduleNext();
    }, Math.max(0, deadline - this.now()));
    this.timer = timer;
    this.timerDeadline = deadline;
  }

  private flush(window: EventWindow) {
    if (window.count === 0) return;
    if (window.bytes < this.quietBelowBytes) this.fold(window.direction, window.label, window.count, window.bytes);
    else this.writeLine(formatWebSocketEventSummary(window.direction, window.label, window.count, window.bytes));
    window.count = 0;
    window.bytes = 0;
  }

  private flushSubject(window: WebSocketSubjectWindow) {
    if (window.bytes >= this.quietBelowBytes) {
      this.writeLine(formatWebSocketSubjectSummary(window));
      return;
    }
    const [kind] = window.kinds;
    this.fold(window.direction, `${[...window.subjects].slice(0, 3).join(", ")}: ${window.cause ?? kind ?? "traffic"}`, window.count, window.bytes);
  }

  private fold(direction: "in" | "out", label: string, count: number, bytes: number) {
    this.routine.add(direction, label, count, bytes, this.now());
  }

  private flushQuiet() {
    const line = this.routine.take(this.now());
    if (line) this.writeLine(line);
  }
}
