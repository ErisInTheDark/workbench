/*
 * Exports:
 * - ThreadTimelineActivity: how one call spent its time, classified without provider shapes.
 * - ThreadTimelineCall: one recorded call as the analysis sees it.
 * - ThreadTimelineEvent: one ordered call, input, mode, compaction or output fact.
 * - ThreadTimelineTurn: one turn's admission, saved profile, observed model and cumulative usage.
 * - ThreadTimelineTurnSummary: one turn's saved profile, observed model and usage delta.
 * - ThreadTimelineResponse: one model response's recorded request, first-output and completion times and its token usage.
 * - ThreadTimelineWindow: one selected context window's index and turn range.
 * - ThreadTimelineFacts: one bounded repository read, ready for analysis.
 * - ThreadTimelineStep: calls one recorded model response issued, with that response's first-output latency, context and
 *   what its output and results added to the next request.
 * - ThreadTimelineLatency: first-output and generation percentiles over timed responses, with the untimed count.
 * - ThreadTimelineTotals: measured work and usage totals with explicit missing-evidence counts.
 * - ThreadTimelinePhase: work between two conversation boundaries, with its own wall time.
 * - ThreadTimelineWaste: one waste finding.
 * - ThreadTimelineAnalysis: wait-excluded timing, steps, phases, per-turn attribution, totals and waste.
 * - analyseThreadTimeline: group calls into recorded steps and derive phases, totals and waste.
 * - renderThreadTimeline: a bounded text report of one analysis, leading with the steps that grew context most.
 */
import path from "node:path";
import { formatDuration } from "workbench-shared/workbench/format-duration";
import type { ModelResponseUsage } from "workbench-shared/workbench/thread/thread-context-usage";
import type { WorkbenchHarness } from "workbench-shared/types";
import type { TurnProfileSnapshot } from "../database/thread-state/WorkbenchTurnProfileRepository.ts";
import { usageDelta, type WorkbenchCumulativeTokenUsage } from "workbench-shared/workbench/stats/workbench-stats-usage";
import { estimateUsageCost } from "../stats/token-cost.ts";
import { timelineTime, type ThreadTimelineTiming } from "./timeline-time.ts";

export type ThreadTimelineActivity = "read" | "edit" | "shell" | "tool";

export interface ThreadTimelineCall {
  /** What the call spent its time on; edits count as edits, not reads. */
  activity: ThreadTimelineActivity;
  command: string | null;
  endedAt: number;
  ok: boolean;
  /** Paths the call read or changed; empty when it names none. */
  paths: readonly string[];
  /** The read range the call named, such as `40-80`; null for an unbounded read. */
  range: string | null;
  startedAt: number;
  /** Its parent's shell policy stopped it. */
  stoppedByPolicy: boolean;
  tool: string;
  longWait?: boolean;
  timingKnown?: boolean;
}

export interface ThreadTimelineEvent {
  at: number;
  /** `output` is model text or reasoning, which bounds the window without splitting a phase. */
  kind: "call" | "input" | "mode" | "compaction" | "output" | "wait";
  label?: string;
  /** The mode a `mode` event entered. */
  mode?: string;
  modelResponse: string | null;
  /** When the item stopped, for events that carry no call. */
  endsAt?: number;
  position: number;
  call?: ThreadTimelineCall;
  turnId: string;
  turnIndex: number;
}

export interface ThreadTimelineTurn {
  admittedAt: number;
  endedAt: number;
  model: string | null;
  modelIsMixed?: boolean;
  provider: WorkbenchHarness;
  /** The provider session the turn ran in; each compaction starts a new one, so it names the turn's context window. */
  session: string;
  turnId: string;
  turnIndex: number;
  /** Cumulative thread usage as the turn ended; null when the turn reported none. */
  usage: WorkbenchCumulativeTokenUsage | null;
  profile?: TurnProfileSnapshot["profile"] | null;
  profileSource?: TurnProfileSnapshot["profileSource"] | null;
}

export interface ThreadTimelineTurnSummary extends Omit<ThreadTimelineTurn, "usage"> {
  profile: TurnProfileSnapshot["profile"] | null;
  profileSource: TurnProfileSnapshot["profileSource"] | null;
  modelIsMixed: boolean;
  tokens: { input: number; output: number; freshInput: number; cachedInput: number; cacheWriteInput: number } | null;
  costUsd: number | null;
}

export interface ThreadTimelineResponse {
  completedAt: number | null;
  firstOutputAt: number | null;
  modelResponse: string;
  /** When the harness was ready to call the model; includes local pre-request work, so it is not pure provider latency. */
  requestedAt: number | null;
  turnId: string;
  /** The response's own tokens; its input is the whole context it was sent. Null when the provider never reported it. */
  usage: ModelResponseUsage | null;
}

/** One context window a read selected: its index back from the current one and its turn range. */
export interface ThreadTimelineWindow {
  index: number;
  firstTurnIndex: number;
  lastTurnIndex: number;
}

export interface ThreadTimelineFacts {
  /** Cumulative usage of the last turn before the window, so the first window turn prices only its own work. */
  baselineUsage: WorkbenchCumulativeTokenUsage | null;
  compactions: number;
  /** Latest reported context measurement; null when the provider never reported one. */
  context: { used: number; window: number } | null;
  /** The thread's project root, so paths inside it render relative. */
  cwd: string | null;
  events: readonly ThreadTimelineEvent[];
  /** Turns whose stored payload expired, so their items are absent rather than empty. */
  expiredTurns: number;
  harness: WorkbenchHarness | null;
  /** Since when (epoch ms) current work has waited on a model request with no output; null otherwise or for a past read. */
  modelWait: { since: number } | null;
  /** Recorded model response timing for the window's turns; responses the provider never timed are absent. */
  responses: readonly ThreadTimelineResponse[];
  threadId: string;
  title: string;
  /** Older items exist beyond this bounded window. */
  truncated: boolean;
  turns: readonly ThreadTimelineTurn[];
  /** The context window this read selected; null for a read by time alone. */
  window: ThreadTimelineWindow | null;
}

export interface ThreadTimelineStep {
  calls: ThreadTimelineCall[];
  endedAt: number;
  /** Request to first output of the response that issued these calls; null when either end is unknown. */
  firstOutputMs: number | null;
  /** Context the issuing response was sent; null when unreported. */
  inputTokens: number | null;
  /**
   * How much bigger the next request in the same session was: this response's output, its calls' results and any input
   * arriving before that request. Null when either side is unreported or the session ended.
   */
  addedTokens: number | null;
  modelResponse: string | null;
  /** Working time since earlier-starting steps ended, excluding waits and turn gaps; null for the earliest step. */
  thinkMs: number | null;
  startedAt: number;
  /** Working time from first call start to last call end, with overlaps counted once. */
  toolsMs: number;
  turnId: string;
}

export interface ThreadTimelineLatency {
  /** Recorded responses, timed or not. */
  responses: number;
  /** Responses with both a request start and a first output; the rest stay out of the percentiles. */
  timed: number;
  firstOutput: { p50Ms: number; p90Ms: number } | null;
  /** First output to completion, for responses with both. */
  generate: { p50Ms: number; p90Ms: number } | null;
}

export interface ThreadTimelineTotals {
  calls: number;
  costUsd: number | null;
  edits: number;
  latency: ThreadTimelineLatency;
  steps: number;
  thinkMs: number;
  tokens: { input: number; output: number };
  toolsMs: number;
  /** Turns whose tokens had no recorded model, so no price could be attached. */
  unpricedTurns: number;
  unrecorded: number;
  /** Turns that reported no usage at all. */
  unreportedTurns: number;
}

export interface ThreadTimelinePhase {
  timing: ThreadTimelineTiming;
  beginsWith: string;
  calls: number;
  costUsd: number | null;
  edits: number;
  steps: number;
  thinkMs: number;
  tokens: { input: number; output: number };
  toolsMs: number;
  startedAt: number;
  wallMs: number;
}

export type ThreadTimelineWaste =
  | { afterCompaction: number; count: number; kind: "reread"; path: string; range: string | null }
  | { endedAt: number; kind: "burst"; startedAt: number; steps: number }
  | { command: string; count: number; kind: "rerun"; totalMs: number }
  | { commands: string[]; count: number; kind: "policy" }
  | { durationMs: number; kind: "tail"; steps: number };

export interface ThreadTimelineAnalysis {
  timing: ThreadTimelineTiming;
  compactions: number;
  context: { used: number; window: number } | null;
  /** Context the window's first and last reported requests were sent; null without a selected window or usage. */
  contextSpan: { first: number; last: number } | null;
  cwd: string | null;
  expiredTurns: number;
  harness: WorkbenchHarness | null;
  modelWait: ThreadTimelineFacts["modelWait"];
  phases: ThreadTimelinePhase[];
  steps: ThreadTimelineStep[];
  threadId: string;
  title: string;
  totals: ThreadTimelineTotals;
  turns: ThreadTimelineTurnSummary[];
  truncated: boolean;
  wallMs: number;
  waste: ThreadTimelineWaste[];
  window: ThreadTimelineWindow | null;
}

const MINIMUM_RERUN_MS = 20_000;
const MINIMUM_TAIL_MS = 5 * 60_000;
const BURST_STEPS = 4;

const emptyTokens = () => ({ input: 0, output: 0 });

function normaliseCommand(command: string) {
  return command.replace(/\s+/gu, " ").trim();
}

function priceTurn(turn: ThreadTimelineTurn, usage: WorkbenchCumulativeTokenUsage) {
  const cost = estimateUsageCost(usage, {
    model: turn.model, occurredAt: turn.endedAt, provider: turn.provider, serviceTier: null,
  }, "subscription");
  return { ...cost, input: usage.inputTokens, output: usage.outputTokens };
}

/**
 * Calls grouped by the (turn, model response) that issued them, in the order each group's first call appears.
 * A call with no recorded response cannot prove it shares one, so it is always its own step.
 */
function groupSteps(events: readonly ThreadTimelineEvent[]): ThreadTimelineStep[] {
  const groups = new Map<string, { response: string | null; turnId: string; calls: ThreadTimelineCall[] }>();
  let unrecorded = 0;
  for (const event of events) {
    const call = event.call;
    if (event.kind !== "call" || !call) continue;
    const key = event.modelResponse === null
      ? `\0unrecorded:${unrecorded++}`
      : `${event.turnId}\0${event.modelResponse}`;
    const group = groups.get(key) ?? { response: event.modelResponse, turnId: event.turnId, calls: [] };
    group.calls.push(call);
    groups.set(key, group);
  }
  const steps: ThreadTimelineStep[] = [...groups.values()].map(group => {
    const startedAt = Math.min(...group.calls.map(call => call.startedAt));
    const endedAt = Math.max(...group.calls.map(call => call.endedAt));
    return {
      addedTokens: null, calls: group.calls, endedAt, firstOutputMs: null, inputTokens: null, modelResponse: group.response,
      startedAt, thinkMs: null, toolsMs: Math.max(0, endedAt - startedAt), turnId: group.turnId,
    };
  });
  // Late admission can differ from execution order; measure gaps without reordering canonical steps.
  let previousEnd: number | null = null;
  for (const step of [...steps].sort((left, right) => left.startedAt - right.startedAt)) {
    step.thinkMs = previousEnd === null ? null : Math.max(0, step.startedAt - previousEnd);
    previousEnd = Math.max(previousEnd ?? step.endedAt, step.endedAt);
  }
  return steps;
}

function countEdits(calls: readonly ThreadTimelineCall[]) {
  return calls.filter(call => call.activity === "edit").length;
}

function span(from: number | null, to: number | null) {
  return from === null || to === null ? null : Math.max(0, to - from);
}

/** Nearest-rank percentiles; null when nothing was measured, so an empty sample never reads as zero. */
function percentiles(values: readonly number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const at = (fraction: number) => sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)]!;
  return { p50Ms: at(0.5), p90Ms: at(0.9) };
}

/**
 * Each reported response's context, and how much bigger the next reported request in the same session was. A new session
 * starts from a fresh context, so growth never crosses one.
 */
function readContextGrowth(facts: Pick<ThreadTimelineFacts, "responses" | "turns">) {
  const sessions = new Map(facts.turns.map(turn => [turn.turnId, turn.session]));
  const reported = facts.responses.filter(response => response.usage !== null);
  const growth = new Map<string, { input: number; added: number | null }>();
  reported.forEach((response, index) => {
    const next = reported[index + 1];
    const sameSession = next !== undefined && sessions.get(next.turnId) === sessions.get(response.turnId);
    growth.set(`${response.turnId}\0${response.modelResponse}`, {
      input: response.usage!.inputTokens,
      added: sameSession ? next.usage!.inputTokens - response.usage!.inputTokens : null,
    });
  });
  return growth;
}

function readLatency(responses: readonly ThreadTimelineResponse[]): ThreadTimelineLatency {
  const firstOutput = responses.flatMap(response => span(response.requestedAt, response.firstOutputAt) ?? []);
  const generate = responses.flatMap(response => span(response.firstOutputAt, response.completedAt) ?? []);
  return {
    responses: responses.length, timed: firstOutput.length,
    firstOutput: percentiles(firstOutput), generate: percentiles(generate),
  };
}

export function analyseThreadTimeline(facts: ThreadTimelineFacts): ThreadTimelineAnalysis {
  const steps = groupSteps(facts.events);
  const responseTiming = new Map(facts.responses.map(response => [`${response.turnId}\0${response.modelResponse}`, response]));
  const growth = readContextGrowth(facts);
  for (const step of steps) {
    const key = `${step.turnId}\0${step.modelResponse}`;
    const response = step.modelResponse === null ? undefined : responseTiming.get(key);
    step.firstOutputMs = response ? span(response.requestedAt, response.firstOutputAt) : null;
    const context = step.modelResponse === null ? undefined : growth.get(key);
    step.inputTokens = context?.input ?? null;
    step.addedTokens = context?.added ?? null;
  }
  const windowInputs = facts.window ? facts.responses.flatMap(response => response.usage ? [response.usage.inputTokens] : []) : [];
  const contextSpan = windowInputs.length ? { first: windowInputs[0]!, last: windowInputs.at(-1)! } : null;
  const calls = facts.events.flatMap(event => event.call ? [event.call] : []);
  const wallStart = facts.events.length
    ? facts.events.reduce((earliest, event) => Math.min(earliest, event.call?.startedAt ?? event.at), Number.POSITIVE_INFINITY)
    : facts.turns[0]?.endedAt ?? 0;
  const wallEnd = facts.events.reduce(
    (latest, event) => Math.max(latest, event.call?.endedAt ?? event.endsAt ?? event.at), wallStart,
  );
  const wallMs = Number.isFinite(wallStart) ? Math.max(0, wallEnd - wallStart) : 0;
  const time = timelineTime(facts, wallStart, wallEnd);

  // One phase per boundary, in order: a boundary that starts no work still shows its own empty phase.
  const starts: Array<{ label: string; startedAt: number }> = [{ label: "start", startedAt: wallStart }];
  const boundaries = facts.events
    .filter(event => event.kind === "mode")
    .map(event => ({ at: event.at, label: event.label ?? event.kind, position: event.position }))
    .concat(facts.turns.map(turn => ({ at: turn.admittedAt, label: "turn start", position: -1 })))
    .filter(boundary => boundary.at >= wallStart && boundary.at <= wallEnd)
    .sort((left, right) => left.at - right.at || left.position - right.position);
  for (const boundary of boundaries) {
    const last = starts.at(-1)!;
    if (boundary.at < last.startedAt) continue;
    if (boundary.at === last.startedAt && starts.length === 1) {
      // Opening the window is itself work starting, so its first boundary names the phase.
      last.label = boundary.label;
      continue;
    }
    if (boundary.at === last.startedAt) continue;
    starts.push({ label: boundary.label, startedAt: boundary.at });
  }
  const phases: ThreadTimelinePhase[] = starts.map((start, index) => ({
    timing: time.summary(start.startedAt, starts[index + 1]?.startedAt ?? wallEnd),
    beginsWith: start.label,
    calls: 0,
    costUsd: 0,
    edits: 0,
    steps: 0,
    thinkMs: 0,
    tokens: emptyTokens(),
    toolsMs: 0,
    startedAt: start.startedAt,
    wallMs: Math.max(0, (starts[index + 1]?.startedAt ?? wallEnd) - start.startedAt),
  }));
  const phaseAt = (at: number) => {
    let index = 0;
    for (let candidate = 0; candidate < phases.length; candidate += 1) {
      if (phases[candidate]!.startedAt > at) break;
      index = candidate;
    }
    return phases[index]!;
  };
  /** Splits one real interval across the phases it passes through, so no time is counted twice or hidden. */
  const allocate = (start: number, end: number, add: (phase: ThreadTimelinePhase, from: number, to: number) => void) => {
    for (let index = 0; index < phases.length; index += 1) {
      const phase = phases[index]!;
      const from = Math.max(start, phase.startedAt);
      const to = Math.min(end, phases[index + 1]?.startedAt ?? wallEnd);
      if (to > from) add(phase, from, to);
    }
  };
  const toolSpans = new Map<ThreadTimelinePhase, Array<[number, number]>>();
  for (const step of steps) {
    phaseAt(step.startedAt).steps += 1;
    const thinkStart = step.thinkMs === null ? step.startedAt : Math.max(wallStart, step.startedAt - step.thinkMs);
    allocate(thinkStart, step.startedAt, (owner, from, to) => { owner.thinkMs += time.measure([[from, to]]); });
    // A whole batch span, so a response's own gaps count as tool time; the union keeps overlaps single.
    allocate(step.startedAt, step.endedAt, (owner, from, to) => {
      const spans = toolSpans.get(owner) ?? [];
      spans.push([from, to]);
      toolSpans.set(owner, spans);
    });
  }
  for (const call of calls) {
    const phase = phaseAt(call.startedAt);
    phase.calls += 1;
    if (call.activity === "edit") phase.edits += 1;
  }
  for (const [phase, spans] of toolSpans) phase.toolsMs = time.measure(spans);
  for (const step of steps) {
    step.thinkMs = step.thinkMs === null ? null : time.measure([[step.startedAt - step.thinkMs, step.startedAt]]);
    step.toolsMs = time.measure([[step.startedAt, step.endedAt]]);
  }
  const toolsMs = time.measure(steps.map(step => [step.startedAt, step.endedAt] as const));
  const thinkMs = steps.reduce((total, step) => total + (step.thinkMs ?? 0), 0);

  // Cost: per-turn deltas attributed where the turn ended. The window's first turn prices against the
  // last snapshot before the window, so older work never leaks into a bounded read.
  const tokens = emptyTokens();
  let costUsd: number | null = null;
  let unpricedTurns = 0;
  let unreportedTurns = 0;
  let previous: WorkbenchCumulativeTokenUsage | undefined = facts.baselineUsage ?? undefined;
  const turns: ThreadTimelineTurnSummary[] = [];
  for (const turn of facts.turns) {
    const { usage: _usage, ...identity } = turn;
    const summary: ThreadTimelineTurnSummary = {
      ...identity, profile: turn.profile ?? null, profileSource: turn.profileSource ?? null, modelIsMixed: turn.modelIsMixed ?? false,
      tokens: null, costUsd: null,
    };
    turns.push(summary);
    if (!turn.usage) { unreportedTurns += 1; continue; }
    const delta = usageDelta(turn.usage, previous);
    previous = turn.usage;
    const priced = priceTurn(turn, delta);
    summary.tokens = {
      input: priced.input, output: priced.output, freshInput: priced.freshInput,
      cachedInput: priced.cachedInput, cacheWriteInput: priced.cacheWriteInput,
    };
    summary.costUsd = priced.estimate?.totalUsd ?? null;
    const phase = phaseAt(turn.endedAt);
    tokens.input += priced.input;
    tokens.output += priced.output;
    phase.tokens.input += priced.input;
    phase.tokens.output += priced.output;
    if (!priced.estimate) {
      unpricedTurns += 1;
      phase.costUsd = null;
      continue;
    }
    costUsd = (costUsd ?? 0) + priced.estimate.totalUsd;
    if (phase.costUsd !== null) phase.costUsd += priced.estimate.totalUsd;
  }

  return {
    timing: time.summary(),
    compactions: facts.compactions,
    context: facts.context,
    contextSpan,
    cwd: facts.cwd,
    expiredTurns: facts.expiredTurns,
    harness: facts.harness,
    modelWait: facts.modelWait,
    phases: phases.filter(phase => phase.wallMs > 0 || phase.steps > 0 || phase.calls > 0 || phase.tokens.input > 0),
    steps,
    threadId: facts.threadId,
    title: facts.title,
    turns,
    totals: {
      calls: calls.length, costUsd, edits: countEdits(calls), latency: readLatency(facts.responses),
      steps: steps.length, thinkMs, tokens, toolsMs, unpricedTurns,
      unrecorded: steps.filter(step => step.modelResponse === null).length,
      unreportedTurns,
    },
    truncated: facts.truncated,
    wallMs,
    waste: readWaste(facts.events, steps, time.measure),
    window: facts.window,
  };
}

function readWaste(
  events: readonly ThreadTimelineEvent[], steps: readonly ThreadTimelineStep[],
  measure: (spans: readonly (readonly [number, number])[]) => number,
): ThreadTimelineWaste[] {
  const waste: ThreadTimelineWaste[] = [];
  const calls = events.flatMap(event => event.call ? [event.call] : []);

  // Rereads: the same path and range again with no edit to that path between. Each path keeps its own
  // history, so an edit elsewhere cannot hide a reread here, and a compaction marks the next one.
  const readings = new Map<string, { compactionIndex: number; count: number }>();
  const findings = new Map<string, { afterCompaction: number; count: number }>();
  let compactionIndex = 0;
  for (const event of events) {
    if (event.kind === "compaction") { compactionIndex += 1; continue; }
    const call = event.call;
    if (!call) continue;
    if (call.activity === "edit") {
      for (const path of call.paths) {
        for (const key of [...readings.keys()]) if (key.startsWith(`${path}\0`)) readings.delete(key);
      }
      continue;
    }
    if (call.activity !== "read") continue;
    for (const path of call.paths) {
      const key = `${path}\0${call.range ?? ""}`;
      const previous = readings.get(key);
      const count = (previous?.count ?? 0) + 1;
      readings.set(key, { compactionIndex, count });
      if (count < 2) continue;
      const entry = findings.get(key) ?? { afterCompaction: 0, count: 0 };
      entry.count = count;
      if (previous && previous.compactionIndex !== compactionIndex) entry.afterCompaction += 1;
      findings.set(key, entry);
    }
  }
  for (const [key, entry] of findings) {
    const [path, range] = key.split("\0") as [string, string];
    waste.push({ afterCompaction: entry.afterCompaction, count: entry.count, kind: "reread", path, range: range || null });
  }

  // Bursts: consecutive recorded steps that each made exactly one read. An unrecorded step is never a burst member.
  let run: ThreadTimelineStep[] = [];
  const flushRun = () => {
    if (run.length >= BURST_STEPS) {
      waste.push({ endedAt: run.at(-1)!.endedAt, kind: "burst", startedAt: run[0]!.startedAt, steps: run.length });
    }
    run = [];
  };
  for (const step of steps) {
    const singleRead = step.modelResponse !== null
      && step.calls.length === 1 && step.calls[0]!.activity === "read";
    if (singleRead) run.push(step);
    else flushRun();
  }
  flushRun();

  // Reruns: the same normalised command at least the threshold, with no edit anywhere between. An edit
  // closes the current run, so later commands start fresh while earlier pairs still count.
  const reruns = new Map<string, { count: number; totalMs: number }>();
  const report = () => {
    for (const [command, entry] of [...reruns].sort((left, right) => right[1].totalMs - left[1].totalMs)) {
      if (entry.count > 1) waste.push({ command, count: entry.count, kind: "rerun", totalMs: entry.totalMs });
    }
    reruns.clear();
  };
  for (const event of events) {
    const call = event.call;
    if (!call) continue;
    if (call.activity === "edit") { report(); continue; }
    if (call.activity !== "shell" || !call.command) continue;
    const durationMs = call.endedAt - call.startedAt;
    if (durationMs < MINIMUM_RERUN_MS) continue;
    const command = normaliseCommand(call.command);
    const entry = reruns.get(command) ?? { count: 0, totalMs: 0 };
    entry.count += 1;
    entry.totalMs += durationMs;
    reruns.set(command, entry);
  }
  report();

  // Policy stops are recorded by execution, so the analysis never re-derives them from failure text.
  const stopped = calls.filter(call => call.stoppedByPolicy && call.command);
  if (stopped.length) waste.push({ commands: stopped.map(call => call.command!), count: stopped.length, kind: "policy" });

  // Tail: work after the last edit, up to the last stored end, including final model output.
  const lastEdit = events.reduce((latest, event) => event.call?.activity === "edit" ? event.call.endedAt : latest, Number.NEGATIVE_INFINITY);
  if (Number.isFinite(lastEdit)) {
    const lastAt = events.reduce((latest, event) => Math.max(latest, event.call?.endedAt ?? event.endsAt ?? event.at), lastEdit);
    const durationMs = measure([[lastEdit, lastAt]]);
    if (durationMs > MINIMUM_TAIL_MS) {
      waste.push({ durationMs, kind: "tail", steps: steps.filter(step => step.startedAt > lastEdit).length });
    }
  }
  return waste;
}

function compact(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
}

function clock(at: number) {
  return new Date(at).toISOString().slice(11, 19);
}

function cost(value: number | null) {
  return value === null ? "unpriced" : `~$${value.toFixed(2)}`;
}

/** First output runs from the harness being ready to the first token, so it includes local pre-request work. */
function renderLatency(latency: ThreadTimelineLatency) {
  if (!latency.responses) return [];
  const unknown = latency.responses - latency.timed;
  const parts = [`model latency: ${latency.timed} of ${latency.responses} responses timed`
    + (unknown ? ` (${unknown} unknown)` : "")];
  if (latency.firstOutput) {
    parts.push(`first output p50 ${formatDuration(latency.firstOutput.p50Ms)} p90 ${formatDuration(latency.firstOutput.p90Ms)}`);
  }
  if (latency.generate) parts.push(`generate p50 ${formatDuration(latency.generate.p50Ms)} p90 ${formatDuration(latency.generate.p90Ms)}`);
  return [parts.join(" | ")];
}

/** A path inside the thread's project reads relative to it; anything else stays as recorded. */
function displayPath(value: string, cwd: string | null) {
  if (!cwd) return value;
  const paths = /^[A-Za-z]:[\\/]|^\\\\/u.test(cwd) ? path.win32 : path.posix;
  if (!paths.isAbsolute(value)) return value;
  const relative = paths.relative(cwd, value);
  return relative && !relative.startsWith("..") && !paths.isAbsolute(relative) ? relative.replaceAll("\\", "/") : value;
}

function callLabel(call: ThreadTimelineCall, cwd: string | null) {
  return call.paths.length ? call.paths.map(entry => displayPath(entry, cwd)).join(", ") : call.command ?? "";
}

const CONTEXT_GROWTH_STEPS = 5;
const GROWTH_LABEL_CHARS = 100;

function renderContextGrowth(analysis: ThreadTimelineAnalysis) {
  const growing = analysis.steps.filter(step => (step.addedTokens ?? 0) > 0)
    .sort((left, right) => right.addedTokens! - left.addedTokens!).slice(0, CONTEXT_GROWTH_STEPS);
  if (!growing.length) return [];
  return ["context growth (what each step's output and results added to the next request)", ...growing.map(step => {
    const calls = step.calls.map(call => `${call.tool} ${callLabel(call, analysis.cwd)}`.trim()).join("; ");
    return `  +${compact(step.addedTokens!).padEnd(5)} ${clock(step.startedAt)}  ${calls.length > GROWTH_LABEL_CHARS ? `${calls.slice(0, GROWTH_LABEL_CHARS)}...` : calls}`;
  })];
}

export function renderThreadTimeline(analysis: ThreadTimelineAnalysis, options: { summary: boolean; now?: number }) {
  const { totals } = analysis;
  const now = options.now ?? Date.now();
  const window = analysis.window;
  const lines = [
    `${analysis.title} | ${analysis.threadId.slice(0, 8)} | ${analysis.harness ?? "provider unrecorded"} | ${formatDuration(analysis.timing.workMs)} work | ${formatDuration(analysis.wallMs)} wall | `
      + `${totals.steps} steps / ${totals.calls} calls (${totals.unrecorded} unrecorded) | ${analysis.compactions} compactions | `
      + `${compact(totals.tokens.input)} in / ${compact(totals.tokens.output)} out | ${cost(totals.costUsd)}`
      + (analysis.context ? ` | context now ${compact(analysis.context.used)}/${compact(analysis.context.window)}` : " | context not reported"),
    ...window ? [`context window ${window.index}${window.index === 0 ? " (current)" : ""}: turns ${window.firstTurnIndex}-${window.lastTurnIndex}`
      + (analysis.contextSpan ? `, context ${compact(analysis.contextSpan.first)} -> ${compact(analysis.contextSpan.last)}` : ", context unreported")] : [],
    `excluded: ${formatDuration(analysis.timing.waitMs)} Workbench waits / ${formatDuration(analysis.timing.idleMs)} between-turn idle`,
    ...renderLatency(totals.latency),
    ...analysis.modelWait ? [`waiting for first output: ${formatDuration(now - analysis.modelWait.since)} (requested ${clock(analysis.modelWait.since)})`] : [],
    ...analysis.timing.unmeasuredWaits ? [`${analysis.timing.unmeasuredWaits} waits lack timing; work time may include them`] : [],
    ...analysis.truncated ? ["older items are outside this window"] : [],
    ...analysis.expiredTurns ? [`${analysis.expiredTurns} turns expired; their item history is unavailable`] : [],
    ...totals.unpricedTurns ? [`${totals.unpricedTurns} turns have no matching price; their tokens are unpriced`] : [],
    ...totals.unreportedTurns ? [`${totals.unreportedTurns} turns reported no usage at all`] : [],
  ];
  if (analysis.phases.length) {
    lines.push("phases", "  start(UTC)  work  wall  think  tools  steps calls edits  tokens  cost  begins with");
    for (const phase of analysis.phases) {
      lines.push("  " + [
        clock(phase.startedAt), formatDuration(phase.timing.workMs), formatDuration(phase.wallMs), formatDuration(phase.thinkMs), formatDuration(phase.toolsMs),
        phase.steps, phase.calls, phase.edits, compact(phase.tokens.input), cost(phase.costUsd), phase.beginsWith,
      ].join("  "));
    }
  }
  if (analysis.turns.length) {
    lines.push("turns", "  index  start(UTC)  wall  provider  usage model  saved model / effort / profile  source  tokens in/out (cached/write)  cost");
    for (const turn of analysis.turns) {
      const profile = turn.profile;
      const selection = profile
        ? [profile.settings.model, profile.settings.reasoningEffort ?? "default",
          profile.kind === "profile" ? profile.profileId : "custom"].join(" / ")
        : "unrecorded";
      lines.push("  " + [
        turn.turnIndex, clock(turn.admittedAt), formatDuration(Math.max(0, turn.endedAt - turn.admittedAt)),
        turn.provider, (turn.model ?? "unrecorded") + (turn.modelIsMixed ? " (mixed)" : ""), selection, turn.profileSource ?? "unrecorded",
        turn.tokens ? `${compact(turn.tokens.input)}/${compact(turn.tokens.output)} (${compact(turn.tokens.cachedInput)}/${compact(turn.tokens.cacheWriteInput)})` : "unreported", cost(turn.costUsd),
      ].join("  "));
    }
  }
  lines.push(...renderContextGrowth(analysis));
  if (analysis.waste.length) {
    lines.push("waste");
    for (const flag of analysis.waste) {
      switch (flag.kind) {
        case "reread":
          lines.push(`  reread  ${displayPath(flag.path, analysis.cwd)}${flag.range ? ` ${flag.range}` : ""} x${flag.count}`
            + (flag.afterCompaction ? ` (${flag.afterCompaction} after compaction)` : "") + " (same range re-read with no edit between)");
          break;
        case "burst":
          lines.push(`  burst   ${flag.steps} one-read steps in a row, ${clock(flag.startedAt)}-${clock(flag.endedAt)} (one batched step would do)`);
          break;
        case "rerun":
          lines.push(`  rerun   ${flag.command} x${flag.count}, ${formatDuration(flag.totalMs)} total, no edit between`);
          break;
        case "policy":
          lines.push(`  policy  ${flag.count} commands stopped by shell policy`);
          break;
        case "tail":
          lines.push(`  tail    ${formatDuration(flag.durationMs)} after the last edit, ${flag.steps} steps`);
          break;
      }
    }
  }
  if (!options.summary) {
    const toolWidth = Math.max(0, ...analysis.steps.flatMap(step => step.calls.map(call => call.tool.length)));
    for (const step of analysis.steps) {
      lines.push(
        `  ${clock(step.startedAt)}  first ${step.firstOutputMs === null ? "-" : formatDuration(step.firstOutputMs)}`
          + `  think ${step.thinkMs === null ? "-" : formatDuration(step.thinkMs)}  tools ${formatDuration(step.toolsMs)}`
          + (step.inputTokens === null ? "" : `  in ${compact(step.inputTokens)}`)
          + (step.addedTokens === null ? "" : `  adds ${step.addedTokens >= 0 ? "+" : "-"}${compact(Math.abs(step.addedTokens))}`)
          + (step.modelResponse === null ? "  response unrecorded" : ""),
      );
      for (const call of step.calls) {
        const label = callLabel(call, analysis.cwd);
        lines.push(`    ${call.tool.padEnd(toolWidth)} ${formatDuration(call.endedAt - call.startedAt).padStart(7)}${label ? `  ${label}` : ""}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}
