/*
 * No production exports. Protect recorded-response step grouping, phase allocation, waste flags and cost attribution.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  analyseThreadTimeline,
  renderThreadTimeline,
  type ThreadTimelineCall,
  type ThreadTimelineEvent,
  type ThreadTimelineFacts,
} from "./thread-timeline";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

function call(
  turn: string,
  response: string | null,
  at: number,
  tool: string,
  extra: Partial<ThreadTimelineCall> = {},
): ThreadTimelineEvent {
  return {
    at,
    kind: "call",
    modelResponse: response,
    position: at,
    turnId: turn,
    turnIndex: Number(turn.replace(/\D/gu, "")),
    call: {
      activity: "read", command: null, endedAt: at + 100, ok: true, paths: ["a.ts"], range: null, startedAt: at,
      stoppedByPolicy: false, tool,
      ...extra,
    },
  };
}

function input(turn: string, at: number, label: string, kind: ThreadTimelineEvent["kind"] = "input"): ThreadTimelineEvent {
  return {
    at, kind, label, modelResponse: null, position: at, turnId: turn, turnIndex: Number(turn.replace(/\D/gu, "")),
  };
}

function output(turn: string, at: number, endsAt: number): ThreadTimelineEvent {
  return {
    at, endsAt, kind: "output", modelResponse: null, position: at, turnId: turn, turnIndex: Number(turn.replace(/\D/gu, "")),
  };
}

function facts(events: readonly ThreadTimelineEvent[], overrides: Partial<ThreadTimelineFacts> = {}): ThreadTimelineFacts {
  return {
    baselineUsage: null, compactions: 0, context: null, cwd: null, events, expiredTurns: 0, harness: "opencode",
    modelWait: null, responses: [], threadId: "thread", title: "Lovage", truncated: false, turns: [], window: null, ...overrides,
  };
}

test("first-output latency covers only responses with both ends, and each step carries its own response's latency", () => {
  const response = (modelResponse: string, requestedAt: number | null, firstOutputAt: number | null, completedAt: number | null) => ({
    completedAt, firstOutputAt, modelResponse, requestedAt, turnId: "t1", usage: null,
  });
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 12 * SECOND, "read"),
    call("t1", "r2", 40 * SECOND, "read"),
    call("t1", "r3", 70 * SECOND, "read"),
  ], {
    responses: [
      response("r1", 0, 10 * SECOND, 12 * SECOND),
      response("r2", 13 * SECOND, 38 * SECOND, 40 * SECOND),
      response("r3", null, 69 * SECOND, 70 * SECOND),
      response("r4", 71 * SECOND, null, null),
    ],
  }));
  assert.deepEqual(analysis.totals.latency, {
    responses: 4, timed: 2,
    firstOutput: { p50Ms: 10 * SECOND, p90Ms: 25 * SECOND },
    generate: { p50Ms: 2 * SECOND, p90Ms: 2 * SECOND },
  });
  assert.deepEqual(analysis.steps.map(step => step.firstOutputMs), [10 * SECOND, 25 * SECOND, null]);
});

test("a window with no recorded responses reports no latency rather than zero", () => {
  const analysis = analyseThreadTimeline(facts([call("t1", "r1", SECOND, "read")]));
  assert.deepEqual(analysis.totals.latency, { responses: 0, timed: 0, firstOutput: null, generate: null });
  assert.equal(analysis.steps[0]!.firstOutputMs, null);
});

test("calls sharing one recorded response are one step, separate responses split, each unrecorded call stands alone", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 1 * SECOND, "read", { paths: ["a.ts"] }),
    call("t1", "r1", 2 * SECOND, "read", { paths: ["b.ts"] }),
    call("t1", null, 3 * SECOND, "read", { paths: ["c.ts"] }),
    call("t1", null, 4 * SECOND, "read", { paths: ["d.ts"] }),
    call("t1", "r2", 5 * SECOND, "read", { paths: ["e.ts"] }),
    call("t1", "r2", 6 * SECOND, "read", { paths: ["f.ts"] }),
  ]));
  assert.deepEqual(analysis.steps.map(step => [step.modelResponse, step.calls.length]), [
    ["r1", 2], [null, 1], [null, 1], ["r2", 2],
  ]);
  assert.equal(analysis.totals.steps, 4);
  assert.equal(analysis.totals.calls, 6);
  assert.equal(analysis.totals.unrecorded, 2, "unrecorded calls are counted, never guessed into a neighbour");
});

test("an unrecorded call between two calls of one response never splits or merges the recorded ones", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 1 * SECOND, "read", { paths: ["a.ts"] }),
    call("t1", null, 2 * SECOND, "read", { paths: ["b.ts"] }),
    call("t1", "r1", 3 * SECOND, "read", { paths: ["c.ts"] }),
  ]));
  assert.deepEqual(analysis.steps.map(step => [step.modelResponse, step.calls.length]), [
    ["r1", 2], [null, 1],
  ], "identity is the recorded key, so the unrecorded call is its own step and neither neighbour splits");
});

test("think time excludes overlapping work even when canonical order differs from execution order", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 10 * SECOND, "read", { endedAt: 12 * SECOND }),
    call("t1", "r2", 20 * SECOND, "read", { endedAt: 21 * SECOND }),
    call("t1", "r3", 19 * SECOND, "read", { endedAt: 22 * SECOND }),
  ]));
  assert.deepEqual(analysis.steps.map(step => step.modelResponse), ["r1", "r2", "r3"],
    "timestamp arithmetic must not reorder the canonical steps");
  assert.deepEqual(analysis.steps.map(step => step.thinkMs), [null, 0, 7 * SECOND]);
  assert.equal(analysis.totals.thinkMs, 7 * SECOND);
  assert.deepEqual(analysis.steps.map(step => step.toolsMs), [2 * SECOND, SECOND, 3 * SECOND]);
  assert.ok(analysis.phases.every(phase => phase.thinkMs + phase.toolsMs <= phase.wallMs),
    "the same interval cannot be both thinking and tool execution");
});

test("step tools span first start to last end, so a response's own gaps count once", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 1 * SECOND, "shell", { activity: "shell", endedAt: 2 * SECOND }),
    call("t1", "r1", 5 * SECOND, "shell", { activity: "shell", endedAt: 6 * SECOND }),
  ]));
  assert.equal(analysis.steps.length, 1);
  assert.equal(analysis.steps[0]?.toolsMs, 5 * SECOND, "the batch's own gap is tool time, not hidden work");
  assert.equal(analysis.totals.toolsMs, 5 * SECOND);
});

test("one recorded response split by a phase boundary is one step, and phase time is clipped to the phase interval", () => {
  const analysis = analyseThreadTimeline(facts([
    input("t1", 0, "parent message"),
    call("t1", "r1", 1 * SECOND, "edit", { activity: "edit", endedAt: 10 * SECOND, paths: ["a.ts"] }),
    input("t1", 2 * SECOND, "mode Implement", "mode"),
    call("t1", "r2", 20 * SECOND, "read", { endedAt: 21 * SECOND }),
  ]));
  assert.equal(analysis.steps.length, 2, "one recorded response is one step even across a phase boundary");
  assert.deepEqual(analysis.phases.map(phase => [phase.startedAt, phase.steps]), [
    [0, 1], [2 * SECOND, 1],
  ]);
  assert.equal(analysis.phases.reduce((sum, phase) => sum + phase.steps, 0), analysis.totals.steps);
  assert.deepEqual(analysis.phases.map(phase => phase.toolsMs), [SECOND, 9 * SECOND], "a short phase reports only its own share of a crossing call");
  assert.equal(analysis.phases.reduce((sum, phase) => sum + phase.toolsMs, 0), 10 * SECOND);
  assert.equal(analysis.totals.toolsMs, 10 * SECOND, "the wall span is counted once, not once per phase");
  assert.deepEqual(analysis.phases.map(phase => phase.wallMs), [2 * SECOND, 19 * SECOND]);
  assert.equal(analysis.totals.edits, 1);
});

test("a call counts in the phase it started in, not the phase holding its step", () => {
  const analysis = analyseThreadTimeline(facts([
    input("t1", 0, "parent message"),
    call("t1", "r1", 1 * SECOND, "read", { endedAt: 2 * SECOND }),
    input("t1", 3 * SECOND, "mode Implement", "mode"),
    call("t1", "r1", 4 * SECOND, "edit", { activity: "edit", endedAt: 5 * SECOND, paths: ["a.ts"] }),
  ]));
  assert.equal(analysis.steps.length, 1, "one recorded response stays one step");
  assert.deepEqual(analysis.phases.map(phase => [phase.steps, phase.calls, phase.edits]), [[1, 1, 0], [0, 1, 1]]);
});

test("a boundary that starts no work still shows its own empty phase", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 1 * SECOND, "read"),
    input("t1", 5 * SECOND, "mode Review", "mode"),
    call("t1", "r2", 6 * SECOND, "read"),
  ]));
  assert.deepEqual(analysis.phases.map(phase => phase.beginsWith), ["start", "mode Review"]);
  assert.deepEqual(analysis.phases.map(phase => phase.steps), [1, 1]);
});

test("overlapping single-call steps never double count total tool time", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", null, 1 * SECOND, "shell", { activity: "shell", command: "one", endedAt: 9 * SECOND }),
    call("t1", null, 2 * SECOND, "shell", { activity: "shell", command: "two", endedAt: 8 * SECOND }),
  ]));
  assert.equal(analysis.steps.length, 2, "unrecorded calls stay separate steps");
  assert.equal(analysis.totals.toolsMs, 8 * SECOND, "shared wall time is measured once");
  assert.equal(analysis.phases.reduce((sum, phase) => sum + phase.toolsMs, 0), 8 * SECOND);
});

test("a short nested call never creates think time inside a longer earlier span", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", SECOND, "shell", { endedAt: 10 * SECOND }),
    call("t1", null, 2 * SECOND, "tool", { endedAt: 3 * SECOND }),
    call("t1", "r2", 12 * SECOND, "shell", { endedAt: 13 * SECOND }),
  ]));
  assert.equal(analysis.totals.thinkMs, 2 * SECOND);
});

test("usage without classified events still renders a finite report", () => {
  const analysis = analyseThreadTimeline(facts([], {
    turns: [{
      admittedAt: 0, endedAt: SECOND, model: null, provider: "codex", session: "s1", turnId: "t1", turnIndex: 1,
      usage: {
        inputTokens: 10, cachedInputTokens: 0, cacheWriteInputTokens: 0,
        outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 10,
      },
    }],
  }));
  assert.ok(analysis.phases.every(phase => Number.isFinite(phase.startedAt)));
  assert.doesNotThrow(() => renderThreadTimeline(analysis, { summary: true }));
});

test("rereads need the same path and range with no edit to that path; an edit elsewhere does not clear it", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 1 * SECOND, "read", { paths: ["a.ts"] }),
    call("t1", "r2", 2 * SECOND, "read", { paths: ["a.ts"] }),
    call("t1", "r3", 3 * SECOND, "read", { paths: ["a.ts"], range: "40-80" }),
    call("t1", "r4", 4 * SECOND, "read", { paths: ["a.ts"], range: "40-80" }),
    call("t1", "r5", 5 * SECOND, "edit", { activity: "edit", paths: ["b.ts"] }),
    call("t1", "r6", 6 * SECOND, "read", { paths: ["a.ts"] }),
    call("t1", "r7", 7 * SECOND, "edit", { activity: "edit", paths: ["a.ts"] }),
    call("t1", "r8", 8 * SECOND, "read", { paths: ["a.ts"] }),
  ]));
  const rereads = analysis.waste.filter(flag => flag.kind === "reread");
  assert.deepEqual(rereads, [
    { kind: "reread", path: "a.ts", range: null, count: 3, afterCompaction: 0 },
    { kind: "reread", path: "a.ts", range: "40-80", count: 2, afterCompaction: 0 },
  ], "an edit to another path leaves the reread standing, and an edit to this path restarts the count");
});

test("a reread after a compaction is counted separately", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 1 * SECOND, "read", { paths: ["a.ts"] }),
    input("t1", 2 * SECOND, "compaction", "compaction"),
    call("t1", "r2", 3 * SECOND, "read", { paths: ["a.ts"] }),
  ]));
  assert.deepEqual(analysis.waste.find(flag => flag.kind === "reread"), {
    kind: "reread", path: "a.ts", range: null, count: 2, afterCompaction: 1,
  });
});

test("a reread after a compaction survives unrelated reads in between", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 1 * SECOND, "read", { paths: ["a.ts"] }),
    input("t1", 2 * SECOND, "compaction", "compaction"),
    call("t1", "r2", 3 * SECOND, "read", { paths: ["b.ts"] }),
    call("t1", "r3", 4 * SECOND, "read", { paths: ["a.ts"] }),
  ]));
  assert.deepEqual(analysis.waste.filter(flag => flag.kind === "reread"), [
    { kind: "reread", path: "a.ts", range: null, count: 2, afterCompaction: 1 },
  ]);
});

test("bursts count only recorded steps making exactly one read; batched and unrecorded steps break the run", () => {
  const reads = Array.from({ length: 4 }, (_, index) => call("t1", `r${index}`, (index + 1) * SECOND, "read"));
  const burst = analyseThreadTimeline(facts(reads));
  assert.deepEqual(burst.waste.filter(flag => flag.kind === "burst"), [{
    kind: "burst", steps: 4, startedAt: SECOND, endedAt: 4 * SECOND + 100,
  }]);

  const batched = analyseThreadTimeline(facts([
    ...reads.slice(0, 2),
    call("t1", "batch", 3 * SECOND, "read"),
    call("t1", "batch", 3 * SECOND, "read", { paths: ["b.ts"] }),
    ...reads.slice(2),
  ]));
  assert.deepEqual(batched.waste.filter(flag => flag.kind === "burst"), []);

  const unrecorded = analyseThreadTimeline(facts([
    ...reads.slice(0, 2),
    call("t1", null, 3 * SECOND, "read"),
    call("t1", null, 4 * SECOND, "read"),
  ]));
  assert.deepEqual(unrecorded.waste.filter(flag => flag.kind === "burst"), []);
});

test("reruns need a normalised command of at least twenty seconds and no edit anywhere between", () => {
  const shell = (at: number, command: string, durationMs: number) => call("t1", `r${at}`, at, "shell", {
    activity: "shell", command, endedAt: at + durationMs,
  });
  const analysis = analyseThreadTimeline(facts([
    shell(1 * SECOND, "pnpm  test -- a.test.ts", 30 * SECOND),
    shell(2 * MINUTE, "pnpm test --  a.test.ts", 20 * SECOND),
    shell(4 * MINUTE, "pnpm test -- b.test.ts", 5 * SECOND),
    shell(5 * MINUTE, "pnpm test -- b.test.ts", 30 * SECOND),
    call("t1", "r5", 6 * MINUTE, "edit", { activity: "edit", paths: ["a.ts"] }),
    shell(7 * MINUTE, "pnpm test -- b.test.ts", 30 * SECOND),
  ]));
  assert.deepEqual(analysis.waste.filter(flag => flag.kind === "rerun"), [{
    kind: "rerun", command: "pnpm test -- a.test.ts", count: 2, totalMs: 50 * SECOND,
  }], "short reruns and reruns an edit cleared stay unflagged");
});

test("an edit clears command history, so a command seen either side of it never pairs", () => {
  const shell = (at: number, command: string) => call("t1", `r${at}`, at, "shell", {
    activity: "shell", command, endedAt: at + 30 * SECOND,
  });
  const analysis = analyseThreadTimeline(facts([
    shell(1 * SECOND, "pnpm test a"),
    call("t1", "r2", 2 * MINUTE, "edit", { activity: "edit", paths: ["a.ts"] }),
    call("t1", "r3", 3 * MINUTE, "read", { paths: ["b.ts"] }),
    shell(4 * MINUTE, "pnpm test a"),
  ]));
  assert.deepEqual(analysis.waste.filter(flag => flag.kind === "rerun"), []);
});

test("a long tail after the last edit names its time and later steps", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 1 * SECOND, "edit", { activity: "edit", endedAt: SECOND }),
    call("t1", "r2", 10 * MINUTE, "read"),
    call("t1", "r3", 11 * MINUTE, "read"),
  ]));
  assert.deepEqual(analysis.waste.find(flag => flag.kind === "tail"), {
    kind: "tail", durationMs: 11 * MINUTE + 100 - SECOND, steps: 2,
  });
});

test("model output after the last tool extends the wall and the tail", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 1 * SECOND, "edit", { activity: "edit", endedAt: SECOND }),
    call("t1", "r2", 10 * MINUTE, "read", { endedAt: 10 * MINUTE + SECOND }),
    output("t1", 10 * MINUTE + SECOND, 20 * MINUTE),
  ]));
  assert.equal(analysis.wallMs, 20 * MINUTE - SECOND, "final model work is part of the measured window");
  assert.deepEqual(analysis.waste.find(flag => flag.kind === "tail"), {
    kind: "tail", durationMs: 20 * MINUTE - SECOND, steps: 1,
  });
});

test("policy stops are counted where execution recorded them", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 1 * SECOND, "shell", { activity: "shell", command: "pnpm test", stoppedByPolicy: true }),
    call("t1", "r2", 2 * SECOND, "shell", { activity: "shell", command: "pnpm build", stoppedByPolicy: true }),
  ]));
  assert.deepEqual(analysis.waste.find(flag => flag.kind === "policy"), {
    kind: "policy", count: 2, commands: ["pnpm test", "pnpm build"],
  });
});

test("turn cost lands in the phase where the turn ends, and missing usage stays visible", () => {
  const cumulative = (totalTokens: number) => ({
    cacheWriteInputTokens: 0, cachedInputTokens: 0, inputTokens: totalTokens, outputTokens: 0,
    reasoningOutputTokens: 0, totalTokens,
  });
  const analysis = analyseThreadTimeline(facts([
    input("t1", 0, "parent message"),
    call("t1", "r1", 1 * SECOND, "read"),
    input("t2", 5 * SECOND, "mode Implement", "mode"),
    call("t2", "r2", 6 * SECOND, "read"),
  ], {
    turns: [
      { admittedAt: 0, endedAt: 2 * SECOND, model: "claude-sonnet-4-5", provider: "claude", session: "s1", turnId: "t1", turnIndex: 0, usage: cumulative(1_000) },
      { admittedAt: 5 * SECOND, endedAt: 7 * SECOND, model: null, provider: "claude", session: "s1", turnId: "t2", turnIndex: 1, usage: cumulative(3_000) },
    ],
  }));
  assert.equal(analysis.totals.tokens.input, 3_000);
  assert.equal(analysis.phases[0]?.tokens.input, 1_000);
  assert.equal(analysis.phases[1]?.tokens.input, 2_000);
  assert.ok((analysis.phases[0]?.costUsd ?? 0) > 0, "a recorded model is priced");
  assert.equal(analysis.phases[1]?.costUsd, null, "tokens without a recorded model stay unpriced");
  assert.equal(analysis.totals.unpricedTurns, 1);
  assert.deepEqual(Reflect.get(analysis, "turns"), [
    {
      admittedAt: 0, endedAt: 2 * SECOND, model: "claude-sonnet-4-5", provider: "claude", session: "s1",
      turnId: "t1", turnIndex: 0, profile: null, profileSource: null, modelIsMixed: false,
      tokens: { input: 1_000, output: 0, freshInput: 1_000, cachedInput: 0, cacheWriteInput: 0 }, costUsd: analysis.phases[0]!.costUsd,
    },
    {
      admittedAt: 5 * SECOND, endedAt: 7 * SECOND, model: null, provider: "claude", session: "s1",
      turnId: "t2", turnIndex: 1, profile: null, profileSource: null, modelIsMixed: false,
      tokens: { input: 2_000, output: 0, freshInput: 2_000, cachedInput: 0, cacheWriteInput: 0 }, costUsd: null,
    },
  ], "each turn keeps its own observed model and usage delta instead of inheriting the final model");
});

test("a bounded window prices only its own turns, using the baseline from before the window", () => {
  const cumulative = (totalTokens: number) => ({
    cacheWriteInputTokens: 0, cachedInputTokens: 0, inputTokens: totalTokens, outputTokens: 0,
    reasoningOutputTokens: 0, totalTokens,
  });
  const analysis = analyseThreadTimeline(facts([
    call("t9", "r1", 1 * SECOND, "read"),
  ], {
    baselineUsage: cumulative(90_000),
    turns: [
      { admittedAt: 0, endedAt: 2 * SECOND, model: "claude-sonnet-4-5", provider: "claude", session: "s1", turnId: "t9", turnIndex: 9, usage: cumulative(95_000) },
      { admittedAt: 2 * SECOND, endedAt: 3 * SECOND, model: null, provider: "claude", session: "s1", turnId: "t10", turnIndex: 10, usage: null },
    ],
  }));
  assert.equal(analysis.totals.tokens.input, 5_000, "older work never leaks into a bounded window");
  assert.equal(analysis.totals.unreportedTurns, 1, "a turn with no usage is reported, not priced");
});

test("saved selections stay distinct from observed billing models and missing usage", () => {
  const profile = {
    kind: "profile" as const, profileId: "deliberate",
    settings: {
      harness: "codex", model: "selected-model", reasoningEffort: "high",
      serviceTier: null, agentPath: null, contextWindowTokens: 200_000,
    },
  };
  const turn = {
    admittedAt: 0, endedAt: SECOND, model: "observed-model", provider: "codex", session: "s1",
    turnId: "t1", turnIndex: 0, usage: null, profile, profileSource: "inherited" as const, modelIsMixed: true,
  };
  const analysis = analyseThreadTimeline(facts([output("t1", 0, SECOND)], { turns: [turn] }));
  assert.deepEqual(Reflect.get(analysis, "turns"), [{
    admittedAt: 0, endedAt: SECOND, model: "observed-model", provider: "codex", session: "s1",
    turnId: "t1", turnIndex: 0, profile, profileSource: "inherited", modelIsMixed: true, tokens: null, costUsd: null,
  }], "an inherited selection is not evidence of the billed model or of zero token use");
});

test("work time removes turn gaps and overlapping long waits without changing elapsed time", () => {
  const analysis = analyseThreadTimeline(facts([
    input("t1", 0, "start"),
    call("t1", "r1", SECOND, "subagent_wait", { endedAt: 6 * SECOND, longWait: true, timingKnown: true }),
    call("t1", "r1", 2 * SECOND, "git_arc_wait", { endedAt: 5 * SECOND, longWait: true, timingKnown: true }),
    input("t2", 20 * SECOND, "mode Implement", "mode"),
    call("t2", "r2", 21 * SECOND, "read", { endedAt: 22 * SECOND }),
    output("t2", 24 * SECOND, 25 * SECOND),
  ], {
    turns: [
      { admittedAt: 0, endedAt: 10 * SECOND, model: null, provider: "claude", session: "s1", turnId: "t1", turnIndex: 0, usage: null },
      { admittedAt: 20 * SECOND, endedAt: 25 * SECOND, model: null, provider: "claude", session: "s1", turnId: "t2", turnIndex: 1, usage: null },
    ],
  }));
  assert.equal(analysis.wallMs, 25 * SECOND);
  assert.deepEqual(Reflect.get(analysis, "timing"), {
    workMs: 10 * SECOND, waitMs: 5 * SECOND, idleMs: 10 * SECOND, unmeasuredWaits: 0,
  });
  assert.equal(analysis.totals.toolsMs, SECOND);
  assert.equal(analysis.steps[1]?.thinkMs, 5 * SECOND, "the gap between turns is not thinking");
});

test("turn token categories expose cache deltas rather than cumulative cached input", () => {
  const analysis = analyseThreadTimeline(facts([output("t1", 0, SECOND)], {
    baselineUsage: {
      inputTokens: 100, cachedInputTokens: 60, cacheWriteInputTokens: 10,
      outputTokens: 10, reasoningOutputTokens: 2, totalTokens: 110,
    },
    turns: [{
      admittedAt: 0, endedAt: SECOND, model: null, provider: "opencode", session: "s1", turnId: "t1", turnIndex: 1,
      usage: {
        inputTokens: 300, cachedInputTokens: 160, cacheWriteInputTokens: 30,
        outputTokens: 50, reasoningOutputTokens: 8, totalTokens: 350,
      },
    }],
  }));
  assert.deepEqual(analysis.turns[0]?.tokens, {
    input: 200, output: 40, freshInput: 80, cachedInput: 100, cacheWriteInput: 20,
  });
});

test("each step is credited with how much its output and results grew the next request, never across a new session", () => {
  const response = (turnId: string, modelResponse: string, at: number, inputTokens: number | null) => ({
    completedAt: at + 500, firstOutputAt: at, modelResponse, requestedAt: at - 500, turnId,
    usage: inputTokens === null ? null : { inputTokens, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 10 },
  });
  const turn = (turnId: string, turnIndex: number, session: string) => ({
    admittedAt: turnIndex * 10 * SECOND, endedAt: turnIndex * 10 * SECOND + 9 * SECOND, model: null, provider: "claude", session,
    turnId, turnIndex, usage: null,
  });
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 1 * SECOND, "read"),
    call("t1", "r2", 2 * SECOND, "shell", { activity: "shell", paths: [], command: "pnpm test" }),
    call("t1", "r3", 3 * SECOND, "read"),
    call("t2", "r4", 11 * SECOND, "read"),
  ], {
    responses: [
      response("t1", "r1", 1 * SECOND, 10_000),
      response("t1", "r2", 2 * SECOND, 12_000),
      response("t1", "r3", 3 * SECOND, 52_000),
      // A fresh session after compaction starts small; that drop is no step's doing.
      response("t2", "r4", 11 * SECOND, 4_000),
    ],
    turns: [turn("t1", 0, "before"), turn("t2", 1, "after")],
  }));
  assert.deepEqual(analysis.steps.map(step => [step.inputTokens, step.addedTokens]), [
    [10_000, 2_000], [12_000, 40_000], [52_000, null], [4_000, null],
  ]);
  const report = renderThreadTimeline(analysis, { summary: true });
  const growth = report.slice(report.indexOf("context growth"));
  assert.ok(growth.indexOf("+40k") >= 0 && growth.indexOf("+40k") < growth.indexOf("+2k"), "the biggest growth leads");
  assert.match(growth, /shell pnpm test/u);
});

test("a selected window reports the context its first and last requests were sent", () => {
  const usage = (inputTokens: number) => ({ inputTokens, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0 });
  const analysis = analyseThreadTimeline(facts([call("t3", "r1", SECOND, "read")], {
    window: { index: 1, firstTurnIndex: 3, lastTurnIndex: 5 },
    responses: [
      { completedAt: 2, firstOutputAt: 1, modelResponse: "r1", requestedAt: 0, turnId: "t3", usage: usage(12_000) },
      { completedAt: 4, firstOutputAt: 3, modelResponse: "r2", requestedAt: 2, turnId: "t5", usage: usage(180_000) },
    ],
  }));
  assert.deepEqual(analysis.contextSpan, { first: 12_000, last: 180_000 });
  assert.match(renderThreadTimeline(analysis, { summary: true }), /context window 1: turns 3-5, context 12k -> 180k/u);
});

test("step rows name each tool in full and show project paths relative to the thread's project", () => {
  const report = renderThreadTimeline(analyseThreadTimeline(facts([
    call("t1", "r1", SECOND, "transcript_timeline", { paths: [] }),
    call("t1", "r1", SECOND, "Read", { paths: ["C:\\repo\\daemon\\server\\x.ts", "D:\\elsewhere\\y.ts"] }),
  ], { cwd: "C:/repo" })), { summary: false });
  assert.match(report, /transcript_timeline/u);
  assert.match(report, /daemon\/server\/x\.ts, D:\\elsewhere\\y\.ts/u);
});

test("a long wait after the last edit is not a wasted-work tail", () => {
  const analysis = analyseThreadTimeline(facts([
    call("t1", "r1", 0, "edit", { activity: "edit", endedAt: SECOND }),
    call("t1", "r2", SECOND, "git_arc_wait", {
      endedAt: 20 * MINUTE, longWait: true, timingKnown: true,
    }),
    output("t1", 20 * MINUTE, 20 * MINUTE + SECOND),
  ], {
    turns: [{
      admittedAt: 0, endedAt: 20 * MINUTE + SECOND, model: null, provider: "claude", session: "s1", turnId: "t1", turnIndex: 0, usage: null,
    }],
  }));
  assert.equal(analysis.timing.workMs, 2 * SECOND);
  assert.equal(analysis.waste.some(flag => flag.kind === "tail"), false);
});

