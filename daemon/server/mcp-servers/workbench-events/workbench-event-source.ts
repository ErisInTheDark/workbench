/*
 * Exports:
 * - WorkbenchEventThread: what event sources read of one thread: project, title, lifecycle and arc proposals.
 * - WorkbenchEventScriptResult: one sandboxed script run's exit code and combined output.
 * - WorkbenchEventEnvironment: clock, thread, feedback and sandbox ports Workbench's own event sources watch.
 * - WorkbenchEventStream: what one source stream gets: its folder, cursor, listener and lifetime.
 * - WorkbenchEventPresentation: what a subscription's arguments mean to the person approving it.
 * - WorkbenchEventFormerName: a pre-rename name stored subscriptions may still use, until its expiry date.
 * - WorkbenchEventSource: one Workbench event type: its listing, former names, whether undelivered events coalesce, subscribe-time
 *   validation and normalisation, presentation and stream.
 * - defineWorkbenchEventSource: declare a source from zod argument and payload schemas, which it lists and validates with.
 * - WorkbenchEventDurationSchema: a duration such as 90s, 15m, 2h or 1d.
 * - parseWorkbenchEventDuration: "90s"/"15m"/"2h"/"1d" as milliseconds.
 * - workbenchEventDurationBetween: a duration schema bounded by two durations, naming the argument when out of range.
 * - WorkbenchEventIntervalSchema: a repeat interval, a duration from 30s to 1d.
 * - waitUntil: resolve at a time however far away, in timer-sized steps.
 * - untilAborted: resolve once a signal aborts.
 */
import { z } from "workbench-shared/schema";
import type { WorkbenchFeedbackChannel } from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import type { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";
import type { WorkbenchGitArcProposalState, WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchFiledFeedback, WorkbenchUntriagedFeedback } from "../../database/stats/WorkbenchFeedbackRepository";
import type { McpEventStreamListener } from "../McpServerConnection";
import type { McpEventType } from "../mcp-events-protocol";

export interface WorkbenchEventThread {
  threadId: string;
  projectId: string;
  title: string;
  lifecycle: WorkbenchThreadLifecycle;
  proposals: readonly WorkbenchGitArcProposalState[];
}

export interface WorkbenchEventScriptResult {
  /** Null when its signal stopped it. */
  exitCode: number | null;
  output: string;
}

export interface WorkbenchEventEnvironment {
  now(): number;
  /** Resolves after `ms`, or rejects when `signal` aborts. */
  wait(ms: number, signal: AbortSignal): Promise<void>;
  /** Null once the thread is gone. */
  thread(threadId: string): Promise<WorkbenchEventThread | null>;
  /** Every thread change as it is published; returns the listener's removal. */
  threadChanges(listener: (thread: WorkbenchEventThread) => void): () => void;
  projectThreads(projectId: string): Promise<WorkbenchEventThread[]>;
  untriagedFeedback(projectId: string, channel: WorkbenchFeedbackChannel | null): Promise<WorkbenchUntriagedFeedback>;
  /** Null `afterId` reads only the baseline. */
  filedFeedback(projectId: string, channel: WorkbenchFeedbackChannel | null, afterId: number | null): Promise<WorkbenchFiledFeedback>;
  /** After every feedback write; returns the listener's removal. */
  feedbackChanges(listener: () => void): () => void;
  /**
   * Run a shell command as the thread in its sandbox; once `signal` stops it, resolves with no exit code and what it printed. Rejects
   * only when it cannot run at all.
   */
  runScript(threadId: string, command: string, signal: AbortSignal): Promise<WorkbenchEventScriptResult>;
}

export interface WorkbenchEventStream {
  /** The subscribing thread's folder (daemon project); null outside any project. */
  projectId: string | null;
  cursor: string | null;
  listener: McpEventStreamListener;
  signal: AbortSignal;
}

/** What a subscription's stored arguments mean to the person approving it. */
export type WorkbenchEventPresentation = NonNullable<Extract<WorkbenchPermissionSubject, { kind: "mcpSubscription" }>["presentation"]>;

/** A name the event had before a rename; stored subscriptions under it keep streaming until `until` (ISO date), then it is unknown. */
export interface WorkbenchEventFormerName {
  name: string;
  until: string;
}

export interface WorkbenchEventSource {
  type: McpEventType;
  formerNames: readonly WorkbenchEventFormerName[];
  /** Its events carry nothing but their time, so a thread's undelivered ones collapse into the newest and a count. */
  coalesces: boolean;
  /** Validate subscribe arguments and return them as stored; throws a message for the agent when they are invalid. */
  accept(args: Record<string, unknown>, caller: { threadId: string }, now: number): Record<string, unknown>;
  /** What accepted arguments mean, for the permission request; null when the event and its description say it all. */
  present(args: Record<string, unknown>): WorkbenchEventPresentation | null;
  /** Holds until `signal` aborts or a one-shot source throws McpEventSubscriptionCompletedError after its event. */
  stream(args: Record<string, unknown>, stream: WorkbenchEventStream, environment: WorkbenchEventEnvironment): Promise<void>;
}

function parse<Schema extends z.ZodType>(schema: Schema, name: string, args: unknown): z.infer<Schema> {
  const parsed = schema.safeParse(args);
  if (!parsed.success) throw new Error(`Invalid ${name} arguments: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export function defineWorkbenchEventSource<Schema extends z.ZodType<Record<string, unknown>>>(source: {
  name: string;
  description: string;
  arguments: Schema;
  payload: z.ZodType;
  formerNames?: readonly WorkbenchEventFormerName[];
  coalesce?: true;
  /** Rewrites accepted arguments as stored, such as a relative time made absolute or the subscriber's own id added. */
  normalize?(args: z.infer<Schema>, caller: { threadId: string }, now: number): z.infer<Schema>;
  present?(args: z.infer<Schema>): WorkbenchEventPresentation;
  stream(args: z.infer<Schema>, stream: WorkbenchEventStream, environment: WorkbenchEventEnvironment): Promise<void>;
}): WorkbenchEventSource {
  return {
    type: {
      name: source.name, description: source.description, delivery: ["push"],
      inputSchema: z.toJSONSchema(source.arguments, { io: "input" }) as Record<string, unknown>,
      payloadSchema: z.toJSONSchema(source.payload) as Record<string, unknown>,
    },
    formerNames: source.formerNames ?? [],
    coalesces: source.coalesce ?? false,
    accept: (args, caller, now) => {
      const parsed = parse(source.arguments, source.name, args);
      return source.normalize ? source.normalize(parsed, caller, now) : parsed;
    },
    present: args => source.present ? source.present(parse(source.arguments, source.name, args)) : null,
    stream: async (args, stream, environment) => await source.stream(parse(source.arguments, source.name, args), stream, environment),
  };
}

const DURATION_UNITS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
export const WorkbenchEventDurationSchema = z.string().regex(/^\d+(?:s|m|h|d)$/u, "Use a whole number with s, m, h or d, such as 90s or 2h.");

export function parseWorkbenchEventDuration(value: string) {
  const unit = value.at(-1) as keyof typeof DURATION_UNITS;
  return Number(value.slice(0, -1)) * DURATION_UNITS[unit];
}

export function workbenchEventDurationBetween(name: string, min: string, max: string) {
  const [minMs, maxMs] = [parseWorkbenchEventDuration(min), parseWorkbenchEventDuration(max)];
  return WorkbenchEventDurationSchema.refine(value => {
    const ms = parseWorkbenchEventDuration(value);
    return ms >= minMs && ms <= maxMs;
  }, `${name} must be from ${min} to ${max}.`);
}

export const WorkbenchEventIntervalSchema = workbenchEventDurationBetween("every", "30s", "1d");

// Node timers overflow past this many milliseconds.
const MAX_TIMER_MS = 2_147_483_647;

export async function waitUntil(at: number, environment: Pick<WorkbenchEventEnvironment, "now" | "wait">, signal: AbortSignal) {
  for (let remaining = at - environment.now(); remaining > 0; remaining = at - environment.now()) {
    await environment.wait(Math.min(remaining, MAX_TIMER_MS), signal);
  }
}

export function untilAborted(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}
