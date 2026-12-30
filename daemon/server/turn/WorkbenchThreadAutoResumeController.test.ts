/*
 * No production exports. Regression wards for when threads auto resume: attribution (and reporting usage limits whatever the
 * settings), waiting, spreading, re-gating, due compaction, attended-only providers resuming only past usage limits, giving up, and a
 * recorded usage limit ending once quota reads open again.
 */
import assert from "node:assert/strict";
import { formatProcessLog } from "workbench-shared/process/process-log";
import type { WorkbenchHarness } from "workbench-shared/types";
import { test } from "node:test";
import { WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchAccountLimits, WorkbenchRateLimitSnapshot } from "workbench-shared/workbench/provider/provider-account";
import type { ThreadAutoCompactCause } from "workbench-shared/workbench/settings/thread-auto-compact";
import type { ThreadAutoResumeSettings } from "workbench-shared/workbench/settings/thread-auto-resume";
import type { WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import WorkbenchThreadAutoResumeController, { countEndedAlike, type AutoResumeThread } from "./WorkbenchThreadAutoResumeController";

const MINUTE = 60_000;
const START = 1_000_000_000;
const turnId = WorkbenchTurnIdSchema.parse("turn");
const failed = (resumeAt?: number): WorkbenchThreadLifecycle => ({
  kind: "needsAttention", reason: "providerFailed", settled: false, turnId, error: "boom", ...(resumeAt === undefined ? {} : { resumeAt }),
});
const reconnecting: WorkbenchThreadLifecycle = {
  kind: "needsAttention", reason: "providerFailed", settled: false, turnId, error: "boom", resumeWhenReachable: true,
};
const interrupted: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "interrupted", settled: false, turnId };
const question: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "pendingInput", requestKey: "key", settled: false, turnId };

function quota(limitId: string, usedPercent: number, resetsAt: number | null): WorkbenchRateLimitSnapshot {
  return {
    limitId, limitName: null, extraCredits: null, extraUsage: false, capped: false, stale: false,
    windows: [{ key: "5h", label: "5h", usedPercent, durationMins: 300, resetsAt, refill: null }],
  };
}

function capped(resetsAt: number | null): WorkbenchAccountLimits {
  return { sources: [{ rateLimits: quota("codex", 100, resetsAt), identity: null }], preferredLimitId: null, limitIdByModelProvider: null };
}

/** Time only moves through `advance`, which fires due timers and lets their passes finish. */
function harness(options: {
  threads: Record<string, WorkbenchThreadLifecycle>; limits?: WorkbenchAccountLimits | null; statuses?: readonly string[];
  enabled?: boolean; expiredCache?: ThreadAutoResumeSettings["expiredCache"]; cacheExpiresAt?: number; dueCause?: ThreadAutoCompactCause;
  /** Each thread's applied model; threads run on OpenCode when any model is given. */
  models?: Record<string, string>;
  /** Threads holding MCP event subscriptions. */
  listening?: readonly string[];
  /** Threads on a provider other than the default. */
  harnesses?: Record<string, WorkbenchHarness>;
}) {
  let now = START;
  const threads = new Map(Object.entries(options.threads).map(([id, lifecycle]) => [id, { lifecycle }]));
  const resumed: string[] = [];
  const held: string[] = [];
  const outOfUsage: string[] = [];
  const usageLimits = new Map<string, number>();
  const onFailed = new Map<string, () => void>();
  const timers = new Set<{ at: number; run: () => void }>();
  const warnings: string[] = [];
  const state = {
    limits: options.limits ?? null, expiredCache: options.expiredCache ?? "compact",
    readThreadFailure: null as Error | null,
    reachable: true as boolean | null | Error,
    probes: 0,
  };
  const read = (id: string): AutoResumeThread | null => {
    const thread = threads.get(id);
    const harness = options.harnesses?.[id] ?? (options.models ? "opencode" : "claude");
    return thread ? { harness, threadId: WorkbenchThreadIdSchema.parse(id), ...thread } : null;
  };
  const controller = new WorkbenchThreadAutoResumeController({
    readSettings: async () => ({ enabled: options.enabled ?? true, expiredCache: state.expiredCache }),
    listening: id => options.listening?.includes(id) ?? false,
    listThreads: async () => [...threads.keys()].map(id => read(id)!),
    readThread: async id => {
      if (state.readThreadFailure) throw state.readThreadFailure;
      return read(id);
    },
    readLimits: async () => state.limits,
    readModel: async thread => options.models?.[thread.threadId] ?? null,
    cacheExpiredBy: async (_id, at) => options.cacheExpiresAt !== undefined && at >= options.cacheExpiresAt,
    reachable: async () => {
      state.probes += 1;
      if (state.reachable instanceof Error) throw state.reachable;
      return state.reachable;
    },
    readTurnStatuses: async () => options.statuses ?? ["failed"],
    outOfUsage: thread => { outOfUsage.push(thread.threadId); },
    setResume: async (thread, _turn, resume) => {
      const { resumeAt: _at, resumeWhenReachable: _reachable, ...lifecycle } = thread.lifecycle as Extract<WorkbenchThreadLifecycle, { reason: "providerFailed" }>;
      threads.get(thread.threadId)!.lifecycle = resume === null ? lifecycle
        : resume === "whenReachable" ? { ...lifecycle, resumeWhenReachable: true } : { ...lifecycle, resumeAt: resume };
    },
    recordUsageLimit: async (thread, limitedUntil) => {
      usageLimits.set(thread.threadId, Math.max(usageLimits.get(thread.threadId) ?? 0, limitedUntil));
    },
    clearUsageLimits: async harness => {
      for (const id of [...usageLimits.keys()]) if (read(id)?.harness === harness) usageLimits.delete(id);
    },
    readUsageLimit: async id => (usageLimits.get(id) ?? 0) > now ? read(id)?.harness ?? null : null,
    clearThreadUsageLimit: async (id, harness) => { if (read(id)?.harness === harness) usageLimits.delete(id); },
    resume: async (thread, _turn, outcome) => {
      onFailed.set(thread.threadId, outcome.onFailed);
      if (options.dueCause && outcome.whenCompactionDue(options.dueCause) === "hold") {
        held.push(thread.threadId);
        await outcome.onHeld();
        return;
      }
      resumed.push(thread.threadId);
      threads.get(thread.threadId)!.lifecycle = { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working", turnId } };
    },
    schedule: (run, delayMs) => { const timer = { at: now + delayMs, run }; timers.add(timer); return timer; },
    cancel: timer => { timers.delete(timer as { at: number; run: () => void }); },
    now: () => now,
    log: entry => { warnings.push(formatProcessLog(entry)); },
  });
  const settle = async () => { for (let index = 0; index < 20; index += 1) await new Promise(resolve => { setImmediate(resolve); }); };
  return {
    controller, resumed, held, outOfUsage, usageLimits, threads, onFailed, settle, state, warnings,
    fail(id: string, usageLimit?: { resumeAt: number | null }) {
      threads.get(id)!.lifecycle = failed();
      controller.observe({ turnStarted: null, displayLabel: null, lifecycle: {
        threadId: WorkbenchThreadIdSchema.parse(id),
        event: { kind: "turnCompleted", status: "failed", turnId, error: "boom", ...(usageLimit ? { usageLimit } : {}) },
      } });
    },
    failTransiently(id: string) {
      threads.get(id)!.lifecycle = failed();
      controller.observe({ turnStarted: null, displayLabel: null, lifecycle: {
        threadId: WorkbenchThreadIdSchema.parse(id), event: { kind: "turnCompleted", status: "failed", turnId, error: "boom", transient: true },
      } });
    },
    async advance(ms: number) {
      const end = now + ms;
      await settle();
      for (;;) {
        const due = [...timers].filter(timer => timer.at <= end).sort((left, right) => left.at - right.at)[0];
        if (!due) break;
        now = Math.max(now, due.at);
        timers.delete(due);
        due.run();
        await settle();
      }
      now = end;
    },
    now: () => now,
  };
}

test("a failure at the usage cap waits for the latest reset, whatever the error said", async () => {
  const resetAt = START + 300 * MINUTE;
  const run = harness({ threads: { a: failed() }, limits: capped(resetAt) });
  run.fail("a");
  await run.advance(299 * MINUTE);
  assert.deepEqual(run.threads.get("a")!.lifecycle, failed(resetAt));
  assert.deepEqual(run.resumed, []);
  run.state.limits = null;
  await run.advance(2 * MINUTE);
  assert.deepEqual(run.resumed, ["a"]);
});

test("a stated usage-limit wait ends once the thread's quota reads open again, never on an unreadable or still-capped read", async () => {
  const resetAt = START + 300 * MINUTE;
  const run = harness({ threads: { a: failed() }, limits: capped(resetAt) });
  run.fail("a", { resumeAt: resetAt });
  await run.settle();
  assert.equal(await run.controller.limitedProvider("a"), "claude");
  run.state.limits = null;
  assert.equal(await run.controller.limitedProvider("a"), "claude", "an unreadable quota keeps the wait");
  const extraUsage = { ...quota("codex", 100, resetAt), extraUsage: true };
  run.state.limits = { sources: [{ rateLimits: extraUsage, identity: null }], preferredLimitId: null, limitIdByModelProvider: null };
  assert.equal(await run.controller.limitedProvider("a"), null);
  assert.equal(run.usageLimits.has("a"), false);
});

test("a failure below the cap with no provider word stays a plain thread error", async () => {
  const run = harness({ threads: { a: failed() } });
  run.fail("a");
  await run.advance(600 * MINUTE);
  assert.deepEqual(run.threads.get("a")!.lifecycle, failed());
  assert.deepEqual(run.resumed, []);
  assert.equal(run.controller.hasPendingWork(), false);
});

test("the provider's word arms a failure when limits cannot answer, backing off without a reset", async () => {
  const run = harness({ threads: { a: failed() } });
  run.fail("a", { resumeAt: null });
  await run.advance(4 * MINUTE);
  assert.deepEqual(run.resumed, []);
  await run.advance(2 * MINUTE);
  assert.deepEqual(run.resumed, ["a"]);
});

test("only usage-limit failures report running out of usage, by the provider's word or the cap, even with auto resume off", async () => {
  const off = harness({ threads: { word: failed(), plain: failed(), outage: failed(), stale: failed() }, enabled: false });
  off.fail("word", { resumeAt: START + MINUTE });
  off.fail("plain");
  off.failTransiently("outage");
  off.controller.observe({ turnStarted: null, displayLabel: null, lifecycle: {
    threadId: WorkbenchThreadIdSchema.parse("stale"),
    event: { kind: "turnCompleted", status: "failed", turnId: WorkbenchTurnIdSchema.parse("older"), usageLimit: { resumeAt: null } },
  } });
  await off.settle();
  assert.deepEqual(off.outOfUsage, ["word"], "a turn that is no longer the thread's latest reports nothing");
  assert.deepEqual(off.resumed, []);

  const gaveUp = harness({ threads: { a: failed() }, limits: capped(START + MINUTE), statuses: Array<string>(7).fill("failed") });
  gaveUp.fail("a");
  await gaveUp.settle();
  assert.deepEqual(gaveUp.outOfUsage, ["a"], "reported even once auto resume gave up on it");
  assert.equal(gaveUp.controller.hasPendingWork(), false);
});

test("a thread holding a question is never armed or resumed", async () => {
  const run = harness({ threads: { a: question }, limits: capped(START + MINUTE) });
  await run.controller.start();
  run.controller.observe({ turnStarted: null, displayLabel: null, lifecycle: {
    threadId: WorkbenchThreadIdSchema.parse("a"), event: { kind: "turnCompleted", status: "failed", turnId, usageLimit: { resumeAt: START + MINUTE } },
  } });
  await run.advance(60 * MINUTE);
  assert.deepEqual(run.resumed, []);
  assert.deepEqual(run.threads.get("a")!.lifecycle, question);
});

test("a question arriving while armed ends the wait", async () => {
  const run = harness({ threads: { a: failed(START + 10 * MINUTE) } });
  await run.controller.start();
  run.threads.get("a")!.lifecycle = question;
  await run.advance(30 * MINUTE);
  assert.deepEqual(run.resumed, []);
  assert.equal(run.controller.hasPendingWork(), false);
});

test("a stop before the reset cancels the resume", async () => {
  const run = harness({ threads: { a: failed(START + 10 * MINUTE) } });
  await run.controller.start();
  assert.equal(run.controller.hasPendingWork(), true);
  run.threads.get("a")!.lifecycle = { kind: "stopped", reason: "userMarkedStopped", settled: false };
  await run.advance(30 * MINUTE);
  assert.deepEqual(run.resumed, []);
});

test("many waiting threads resume spaced apart, and one failing on the limit re-gates the rest", async () => {
  const resetAt = START + 10 * MINUTE;
  const run = harness({ threads: { a: failed(resetAt), b: failed(resetAt), c: failed(resetAt) } });
  await run.controller.start();
  await run.advance(10.5 * MINUTE + 1_000);
  assert.equal(run.resumed.length, 1);
  const later = run.now() + 120 * MINUTE;
  run.fail(run.resumed[0], { resumeAt: later });
  await run.advance(MINUTE);
  assert.equal(run.resumed.length, 1);
  const waiting = ["a", "b", "c"].filter(id => id !== run.resumed[0]);
  for (const id of waiting) assert.deepEqual(run.threads.get(id)!.lifecycle, failed(later), "peers show the moved time");
  await run.advance(119.5 * MINUTE + 1_000);
  assert.equal(run.resumed.length, 2);
  await run.advance(15_000);
  assert.equal(run.resumed.length, 3);
});

test("each thread waits on the quota its own model spends, and a limit failure re-gates only that quota's peers", async () => {
  const commandCodeReset = START + 300 * MINUTE;
  const run = harness({
    threads: { go: failed(), commandCode: failed(), goPeer: failed(START + MINUTE) },
    models: { go: "opencode-go/kimi", commandCode: "commandcode/claude-sonnet-5-5", goPeer: "opencode-go/glm" },
    limits: {
      sources: [
        { rateLimits: quota("opencode-go", 10, null), identity: null },
        { rateLimits: quota("commandcode", 100, commandCodeReset), identity: null },
      ],
      preferredLimitId: "opencode-go",
      limitIdByModelProvider: { "opencode-go": "opencode-go", commandcode: "commandcode" },
    },
  });
  run.fail("go");
  run.fail("commandCode");
  await run.advance(MINUTE);
  assert.deepEqual(run.threads.get("go")!.lifecycle, failed(), "Go below its cap is a plain error");
  assert.deepEqual(run.threads.get("commandCode")!.lifecycle, failed(commandCodeReset), "Command Code waits for its own reset");
  await run.controller.start();
  await run.advance(MINUTE);
  assert.deepEqual(run.resumed, ["goPeer"], "the Command Code cap never holds a Go thread");
});

test("a spent model allowance holds only threads on the models that spend it", async () => {
  const reset = START + 300 * MINUTE;
  const rateLimits = quota("claude", 10, null);
  rateLimits.windows.push({ key: "weekly-fable", label: "Fable", usedPercent: 100, durationMins: 10_080, resetsAt: reset, refill: null, models: "Fable" });
  const run = harness({
    threads: { sonnet: failed(), fable: failed(), sonnetPeer: failed(START + MINUTE) },
    models: { sonnet: "claude-sonnet-5", fable: "claude-fable-5-2", sonnetPeer: "claude-sonnet-5" },
    limits: { sources: [{ rateLimits, identity: null }], preferredLimitId: null, limitIdByModelProvider: null },
  });
  run.fail("sonnet");
  run.fail("fable");
  await run.advance(MINUTE);
  assert.deepEqual(run.outOfUsage, ["fable"]);
  assert.deepEqual(run.threads.get("sonnet")!.lifecycle, failed(), "Sonnet does not spend Fable's allowance, so its failure is a plain error");
  assert.deepEqual(run.threads.get("fable")!.lifecycle, failed(reset));
  await run.controller.start();
  await run.advance(MINUTE);
  assert.deepEqual(run.resumed, ["sonnetPeer"], "Fable's cap never holds a Sonnet thread");
});

test("a process death resumes after its grace, past any split-second stop", async () => {
  const run = harness({ threads: { a: interrupted, b: interrupted } });
  await run.controller.start();
  run.threads.get("b")!.lifecycle = { kind: "stopped", reason: "userMarkedStopped", settled: false };
  await run.advance(10_000);
  assert.deepEqual(run.resumed, []);
  await run.advance(10_000);
  assert.deepEqual(run.resumed, ["a"]);
});

test("a thread held for its user is left exactly as it was, and an overdue promise is withdrawn", async () => {
  const dead = harness({ threads: { a: interrupted }, expiredCache: "wait", dueCause: "noCache" });
  await dead.controller.start();
  await dead.advance(MINUTE);
  assert.deepEqual([dead.held, dead.resumed], [["a"], []]);
  assert.deepEqual(dead.threads.get("a")!.lifecycle, interrupted);
  assert.equal(dead.controller.hasPendingWork(), false);

  const limited = harness({ threads: { a: failed(START + MINUTE) }, expiredCache: "wait", dueCause: "noCache" });
  await limited.controller.start();
  await limited.advance(2 * MINUTE);
  assert.deepEqual(limited.held, ["a"]);
  assert.deepEqual(limited.threads.get("a")!.lifecycle, failed(), "the card stops promising a time");
});

test("compaction due for size alone never holds a resume, whatever the expired-cache setting", async () => {
  const run = harness({ threads: { a: interrupted }, expiredCache: "wait", dueCause: "tooMuchContext" });
  await run.controller.start();
  await run.advance(MINUTE);
  assert.deepEqual([run.held, run.resumed], [[], ["a"]]);
});

test("waiting for its user, a limited thread whose cache will expire before the reset promises nothing", async () => {
  const resetAt = START + 300 * MINUTE;
  const waiting = harness({ threads: { a: failed() }, limits: capped(resetAt), expiredCache: "wait", cacheExpiresAt: START + 60 * MINUTE });
  waiting.fail("a");
  await waiting.advance(600 * MINUTE);
  assert.deepEqual(waiting.threads.get("a")!.lifecycle, failed());
  assert.deepEqual(waiting.resumed, []);
  assert.equal(waiting.controller.hasPendingWork(), false);

  const warm = harness({ threads: { a: failed() }, limits: capped(resetAt), expiredCache: "wait", cacheExpiresAt: resetAt + 60 * MINUTE });
  warm.fail("a");
  await warm.advance(MINUTE);
  assert.deepEqual(warm.threads.get("a")!.lifecycle, failed(resetAt), "a cache outlasting the reset keeps the promise");

  const compacting = harness({ threads: { a: failed() }, limits: capped(resetAt), cacheExpiresAt: START + 60 * MINUTE });
  compacting.fail("a");
  await compacting.advance(MINUTE);
  assert.deepEqual(compacting.threads.get("a")!.lifecycle, failed(resetAt), "set to compact, the wait never matters");
});

test("a new setting applies to threads it had left alone once start runs again", async () => {
  const run = harness({ threads: { a: interrupted }, expiredCache: "wait", dueCause: "noCache" });
  await run.controller.start();
  await run.advance(MINUTE);
  assert.deepEqual(run.held, ["a"]);
  run.state.expiredCache = "compact";
  await run.controller.start();
  await run.advance(MINUTE);
  assert.deepEqual(run.resumed, ["a"]);
});

test("a failing pass waits before trying again instead of spinning", async () => {
  const run = harness({ threads: { a: interrupted } });
  await run.controller.start();
  run.state.readThreadFailure = new Error("Database request retired by a Workbench reload; retry it.");
  await run.advance(30_000);
  assert.ok(run.warnings.length >= 1 && run.warnings.length <= 3, `${run.warnings.length} failed passes in 30s`);
  run.state.readThreadFailure = null;
  await run.advance(30_000);
  assert.deepEqual(run.resumed, ["a"]);
});

test("turning the setting off leaves armed threads alone", async () => {
  const run = harness({ threads: { a: failed(START), b: interrupted }, enabled: false });
  await run.controller.start();
  await run.advance(MINUTE);
  assert.deepEqual(run.resumed, []);
});

test("a thread listening for MCP events resumes and compacts whatever the settings say; others keep them", async () => {
  const run = harness({ threads: { a: interrupted, b: interrupted }, enabled: false, listening: ["a"] });
  await run.controller.start();
  await run.advance(MINUTE);
  assert.deepEqual(run.resumed, ["a"]);

  const cold = harness({ threads: { a: interrupted, b: interrupted }, expiredCache: "wait", dueCause: "noCache", listening: ["a"] });
  await cold.controller.start();
  await cold.advance(MINUTE);
  assert.deepEqual([cold.resumed, cold.held], [["a"], ["b"]]);

  const limited = harness({ threads: { a: failed(), b: failed() }, enabled: false, limits: capped(START + MINUTE), listening: ["a"] });
  limited.fail("a");
  limited.fail("b");
  await limited.advance(5 * MINUTE);
  assert.deepEqual(limited.resumed, ["a"]);
});

test("an attended-only provider's thread resumes itself only past a usage limit, where the inbox decides; others resume as ever", async () => {
  const harnesses = { a: "antigravity", c: "antigravity" } as const;
  const run = harness({ threads: { a: interrupted, b: interrupted, c: interrupted }, listening: ["c"], harnesses });
  await run.controller.start();
  await run.advance(MINUTE);
  assert.deepEqual(run.resumed, ["b"], "an interrupted attended-only thread never resumes, listening or not");

  const transient = harness({ threads: { a: failed() }, harnesses });
  transient.failTransiently("a");
  await transient.advance(10 * MINUTE);
  assert.deepEqual(transient.resumed, [], "nor does a transient failure");

  const limited = harness({ threads: { a: failed(), b: failed() }, limits: capped(START + MINUTE), harnesses });
  limited.fail("a", { resumeAt: START + MINUTE });
  limited.fail("b", { resumeAt: START + MINUTE });
  await limited.advance(10 * MINUTE);
  assert.deepEqual([...limited.resumed].sort(), ["a", "b"], "a usage limit arms it, and its resume carries only the user's held messages");
});

test("repeated endings give up: a crash loop stops, and so does a limit that never lifts", async () => {
  const crashing = harness({ threads: { a: interrupted }, statuses: ["completed", "interrupted", "interrupted", "interrupted", "interrupted"] });
  await crashing.controller.start();
  await crashing.advance(MINUTE);
  assert.deepEqual(crashing.resumed, []);

  const limited = harness({ threads: { a: failed() }, limits: capped(START + MINUTE), statuses: Array.from({ length: 7 }, () => "failed") });
  limited.fail("a");
  await limited.advance(10 * MINUTE);
  assert.deepEqual(limited.threads.get("a")!.lifecycle, failed());
  assert.deepEqual(limited.resumed, []);
});

test("a resume that never ran tries again later", async () => {
  const run = harness({ threads: { a: interrupted } });
  await run.controller.start();
  await run.advance(MINUTE);
  assert.deepEqual(run.resumed, ["a"]);
  run.threads.get("a")!.lifecycle = interrupted;
  run.onFailed.get("a")!();
  await run.advance(6 * MINUTE);
  assert.deepEqual(run.resumed, ["a", "a"]);
});

test("a transient failure waits out a long outage without spending turns, then resumes once its provider is reachable", async () => {
  const run = harness({ threads: { a: failed() } });
  run.state.reachable = false;
  run.failTransiently("a");
  await run.advance(120 * MINUTE);
  assert.deepEqual(run.resumed, []);
  assert.deepEqual(run.threads.get("a")!.lifecycle, reconnecting, "the card says it will resume");
  assert.ok(run.state.probes >= 200, `asked ${run.state.probes} times while offline`);
  run.state.reachable = true;
  await run.advance(MINUTE);
  assert.deepEqual(run.resumed, ["a"]);
});

test("a reachable provider failing again backs off, then gives up as a plain thread error", async () => {
  const again = harness({ threads: { a: failed() }, statuses: ["failed", "failed", "failed"] });
  again.failTransiently("a");
  await again.advance(1.9 * MINUTE);
  assert.deepEqual(again.resumed, [], "the third failure in a row waits two minutes");
  await again.advance(0.2 * MINUTE);
  assert.deepEqual(again.resumed, ["a"]);

  const spent = harness({ threads: { a: failed() }, statuses: Array.from({ length: 6 }, () => "failed") });
  spent.failTransiently("a");
  await spent.advance(60 * MINUTE);
  assert.deepEqual(spent.resumed, []);
  assert.deepEqual(spent.threads.get("a")!.lifecycle, failed());
  assert.equal(spent.controller.hasPendingWork(), false);
});

test("a provider that cannot probe is resumed on the backoff alone, and a failing probe never strands the thread", async () => {
  const blind = harness({ threads: { a: failed() } });
  blind.state.reachable = null;
  blind.failTransiently("a");
  await blind.advance(MINUTE);
  assert.deepEqual(blind.resumed, ["a"]);

  const broken = harness({ threads: { a: failed() } });
  broken.state.reachable = new Error("probe crashed");
  broken.failTransiently("a");
  await broken.advance(MINUTE);
  assert.deepEqual(broken.resumed, ["a"]);
  assert.equal(broken.warnings.length, 1);
});

test("a thread waiting for reachability survives a restart, and a held or disabled one stops promising", async () => {
  const restarted = harness({ threads: { a: reconnecting } });
  await restarted.controller.start();
  await restarted.advance(MINUTE);
  assert.deepEqual(restarted.resumed, ["a"]);

  const held = harness({ threads: { a: reconnecting }, expiredCache: "wait", dueCause: "noCache" });
  await held.controller.start();
  await held.advance(MINUTE);
  assert.deepEqual(held.held, ["a"]);
  assert.deepEqual(held.threads.get("a")!.lifecycle, failed());

  const disabled = harness({ threads: { a: reconnecting }, enabled: false });
  await disabled.controller.start();
  await disabled.advance(MINUTE);
  assert.deepEqual(disabled.resumed, []);
  assert.deepEqual(disabled.threads.get("a")!.lifecycle, failed());
});

test("a usage-limit reset is recorded even when auto resume is off, gives up, or is held", async () => {
  const resetAt = START + 300 * MINUTE;
  const off = harness({ threads: { a: failed() }, limits: capped(resetAt), enabled: false });
  off.fail("a");
  await off.settle();
  assert.equal(off.usageLimits.get("a"), resetAt);

  const gaveUp = harness({ threads: { a: failed() }, limits: capped(resetAt), statuses: Array<string>(7).fill("failed") });
  gaveUp.fail("a");
  await gaveUp.settle();
  assert.equal(gaveUp.usageLimits.get("a"), resetAt);

  const waiting = harness({ threads: { a: failed() }, limits: capped(resetAt), expiredCache: "wait", cacheExpiresAt: START + 60 * MINUTE });
  waiting.fail("a");
  await waiting.settle();
  assert.equal(waiting.usageLimits.get("a"), resetAt);

  const moved = harness({ threads: { a: failed(START + 10 * MINUTE), b: failed(START + 10 * MINUTE) } });
  await moved.controller.start();
  await moved.advance(10.5 * MINUTE + 1_000);
  const later = moved.now() + 120 * MINUTE;
  moved.fail(moved.resumed[0], { resumeAt: later });
  await moved.advance(MINUTE);
  const peer = ["a", "b"].find(id => id !== moved.resumed[0])!;
  assert.equal(moved.usageLimits.get(peer), later);

  const movedToLaterReset = harness({ threads: { a: failed() }, limits: capped(START + 10 * MINUTE) });
  movedToLaterReset.fail("a");
  movedToLaterReset.state.limits = capped(START + 120 * MINUTE);
  await movedToLaterReset.advance(11 * MINUTE);
  assert.equal(movedToLaterReset.usageLimits.get("a"), START + 120 * MINUTE);
  assert.deepEqual(movedToLaterReset.resumed, []);
  movedToLaterReset.state.limits = null;
  movedToLaterReset.controller.accountChanged("claude");
  await movedToLaterReset.settle();
  assert.equal(movedToLaterReset.usageLimits.has("a"), false, "another account may have quota");
});

test("a usage limit with no stated reset records no window, even when it re-gates its peers", async () => {
  const guessed = harness({ threads: { a: failed() } });
  guessed.fail("a", { resumeAt: null });
  await guessed.settle();
  assert.equal(guessed.threads.get("a")!.lifecycle.kind, "needsAttention");
  assert.ok("resumeAt" in guessed.threads.get("a")!.lifecycle, "auto resume still retries on its own guess");
  assert.equal(guessed.usageLimits.size, 0);

  const peers = harness({ threads: { a: failed(START + 10 * MINUTE), b: failed(START + 10 * MINUTE) } });
  await peers.controller.start();
  await peers.advance(10.5 * MINUTE + 1_000);
  peers.fail(peers.resumed[0], { resumeAt: null });
  await peers.advance(MINUTE);
  assert.equal(peers.usageLimits.size, 0);
});

test("countEndedAlike counts only the unbroken latest run", () => {
  assert.equal(countEndedAlike(["failed", "completed", "failed", "failed"], "failed"), 2);
  assert.equal(countEndedAlike(["completed"], "failed"), 0);
  assert.equal(countEndedAlike([], "interrupted"), 0);
});
