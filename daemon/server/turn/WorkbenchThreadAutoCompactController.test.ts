/* Exports: none. Protect conjunctive idle compaction, message ordering, queued user messages, generation handoff, overlap and failures. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { THREAD_AUTO_COMPACT_DEFAULTS, type ThreadAutoCompactCause, type ThreadAutoCompactRules } from "workbench-shared/workbench/settings/thread-auto-compact";
import type { ThreadPayload } from "workbench-shared/types";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import WorkbenchThreadAdmissionController from "../thread/WorkbenchThreadAdmissionController";
import WorkbenchThreadAutoCompactController, {
  type QueuedMessageDelivery, type ThreadAutoCompactEvidence,
} from "./WorkbenchThreadAutoCompactController";
import WorkbenchThreadCompactionController, {
  type CompactionQueueHandoff, type QueuedThreadMessage,
} from "./WorkbenchThreadCompactionController";

/** Compaction stands in as the fake provider's `compactNow`, so tests see when it runs relative to admissions. */
const compaction = {
  compactInsideAdmission: async <T>(
    _threadId: string,
    provider: { threads: object },
    _ticket: unknown,
    options: { signal?: AbortSignal; then?: () => Promise<T> } = {},
  ) => {
    await (provider.threads as { compactNow(): Promise<void> }).compactNow();
    return await options.then?.();
  },
  enqueue: async () => false,
  adopt: async () => {},
  retireStranded: async () => {},
};

function fixture() {
  let now = 30 * 60_000;
  let rules: ThreadAutoCompactRules = { ...THREAD_AUTO_COMPACT_DEFAULTS.opencode };
  let evidence: ThreadAutoCompactEvidence | null = {
    harness: "opencode", nextHarness: null, activityAt: 0, contextTokens: 200_000,
  };
  let active = false;
  let waitingOnInput = false;
  let nativeActive = false;
  const status = () => active ? "active" : waitingOnInput ? "active:waitingOnUserInput" : "idle";
  let latest: Turn | null = { id: "turn", status: "interrupted" } as Turn;
  let compact = async () => { calls.push("compact"); };
  const calls: string[] = [];
  const publications: Array<ThreadAutoCompactCause | null> = [];
  const scheduled: Array<{ callback: () => void; delayMs: number }> = [];
  let settingsReads = 0;
  let publicationListener = () => {};
  const prefix = { stale: false, known: false, exactChecks: 0 };
  const admission = new WorkbenchThreadAdmissionController();
  const owner = new WorkbenchThreadAutoCompactController(admission, compaction, {
    readSettings: async () => {
      settingsReads += 1;
      return { ...THREAD_AUTO_COMPACT_DEFAULTS, opencode: rules };
    },
    readEvidence: async () => evidence,
    readRuntime: async () => ({
      latestTurn: latest,
      status: status(),
      turnLive: active || nativeActive,
    }),
    publish: (_target, cause) => {
      publications.push(cause);
      publicationListener();
    },
    schedule: (callback, delayMs) => {
      const timer = { callback, delayMs };
      scheduled.push(timer);
      return timer;
    },
    cancel: (timer) => {
      const index = scheduled.findIndex(candidate => candidate === timer);
      if (index >= 0) scheduled.splice(index, 1);
    },
    prefixStale: async () => {
      prefix.exactChecks += 1;
      if (prefix.stale) prefix.known = true;
      return prefix.stale;
    },
    knownPrefixStale: () => prefix.known,
    now: () => now,
    log: () => {},
  });
  const provider = { threads: {
    read: async () => ({ status: status() }) as ThreadPayload,
    latestTurn: async () => latest,
    isTurnLive: async () => active || nativeActive,
    compactNow: async () => compact(),
  } };
  return {
    owner, admission, provider, calls, publications, scheduled, prefix,
    settingsReads: () => settingsReads,
    onPublication: (listener: () => void) => { publicationListener = listener; },
    now: (next: number) => { now = next; },
    settings: (next: { enabled?: boolean; idleMinutes?: number }) => {
      rules = {
        ...rules, enabled: next.enabled ?? rules.enabled,
        idle: rules.idle && { ...rules.idle, minutes: next.idleMinutes ?? rules.idle.minutes },
      };
    },
    evidence: (
      next: Omit<ThreadAutoCompactEvidence, "harness" | "nextHarness"> & Partial<Pick<ThreadAutoCompactEvidence, "nextHarness">> | null,
      harness: ThreadAutoCompactEvidence["harness"] = "opencode",
    ) => {
      evidence = next && { harness, nextHarness: null, ...next };
    },
    active: () => { active = true; },
    inactive: () => { active = false; },
    waitingOnInput: () => { waitingOnInput = true; },
    nativeActive: () => { nativeActive = true; },
    latest: (status: Turn["status"] | null) => { latest = status === null ? null : { id: "turn", status } as Turn; },
    compact: (next: () => Promise<void>) => { compact = next; },
    admit: async () => { calls.push("admit"); active = true; return "started"; },
  };
}

test("inactive completed, failed and interrupted turns compact at both exact thresholds before admission", async () => {
  for (const status of ["completed", "failed", "interrupted"] as const) {
    const f = fixture();
    f.latest(status);
    assert.equal(await f.owner.run("thread", f.provider, f.admit), "started");
    assert.deepEqual(f.calls, ["compact", "admit"]);
    await f.owner.dispose();
  }
});

test("a turn that ends over the turn-end threshold compacts before the next message without waiting for idle", async () => {
  const f = fixture();
  f.latest("completed");
  f.evidence({ activityAt: 30 * 60_000, contextTokens: 500_000 });
  assert.equal(await f.owner.observe({ harness: "opencode", threadId: "thread" }), "tooMuchContext", "the composer learns at once");
  assert.equal(await f.owner.run("thread", f.provider, f.admit), "started");
  assert.deepEqual(f.calls, ["compact", "admit"]);
  assert.equal(f.prefix.exactChecks, 0, "a due turn-end needs no prefix rebuild");
  await f.owner.dispose();
});

test("a provider without an idle rule compacts only over its turn-end threshold, never on idle or a stale prefix", async () => {
  const f = fixture();
  f.now(10 * 60 * 60_000);
  f.prefix.stale = true;
  f.evidence({ activityAt: 0, contextTokens: 475_000 }, "codex");
  await f.owner.run("thread", f.provider, f.admit);
  assert.deepEqual(f.calls, ["admit"]);
  f.inactive();
  f.evidence({ activityAt: 0, contextTokens: 500_000 }, "codex");
  await f.owner.run("thread", f.provider, f.admit);
  assert.deepEqual(f.calls, ["admit", "compact", "admit"]);
  await f.owner.dispose();
});

test("a cache is cold once idle past its lifetime at any size, or on a prefix found stale exactly, for every provider", async () => {
  const f = fixture();
  f.evidence({ activityAt: 0, contextTokens: 1_000 });
  assert.equal(await f.owner.cacheCold("thread"), true, "idle past the lifetime, however small");
  assert.equal(f.prefix.exactChecks, 0, "an expired cache needs no prefix rebuild");
  f.evidence({ activityAt: 29 * 60_000, contextTokens: 1_000 });
  assert.equal(await f.owner.cacheCold("thread"), false);
  f.evidence({ activityAt: 0, contextTokens: 600_000 }, "codex");
  assert.equal(await f.owner.cacheCold("thread"), false, "a cache that never expires never goes cold by time");
  f.prefix.stale = true;
  assert.equal(await f.owner.cacheCold("thread"), true);
  f.evidence({ activityAt: 29 * 60_000, contextTokens: 1_000 });
  assert.equal(await f.owner.cacheCold("thread"), true);
  f.evidence(null);
  assert.equal(await f.owner.cacheCold("thread"), false);
  await f.owner.dispose();
});

test("a stale prefix makes a recently active thread due, found exactly only by sends and remembered for observation", async () => {
  const f = fixture();
  f.evidence({ activityAt: 29 * 60_000, contextTokens: 200_000 });
  assert.equal(await f.owner.observe({ harness: "claude", threadId: "thread" }), null);
  f.prefix.stale = true;
  assert.equal(await f.owner.observe({ harness: "claude", threadId: "thread" }), null, "observation never rebuilds");
  assert.equal(f.prefix.exactChecks, 0);
  assert.equal(await f.owner.run("thread", f.provider, f.admit), "started");
  assert.deepEqual(f.calls, ["compact", "admit"], "the send checked exactly and compacted first");
  assert.equal(f.prefix.exactChecks, 1);
  await f.owner.dispose();

  const small = fixture();
  small.evidence({ activityAt: 29 * 60_000, contextTokens: 1_000 });
  small.prefix.stale = true;
  await small.owner.run("thread", small.provider, small.admit);
  assert.deepEqual(small.calls, ["admit"], "below the token threshold a stale prefix changes nothing");
  assert.equal(small.prefix.exactChecks, 0, "and is never rebuilt");
  await small.owner.dispose();
});

test("a send that expected no compaction bounces undelivered and the thread starts reporting it; expected or unstated sends compact", async () => {
  const bounced = fixture();
  bounced.evidence({ activityAt: 29 * 60_000, contextTokens: 200_000 });
  assert.equal(await bounced.owner.observe({ harness: "claude", threadId: "thread" }), null);
  bounced.prefix.stale = true;
  const delivered: string[] = [];
  const deliver: QueuedMessageDelivery = async () => {
    delivered.push("deliver");
    return { kind: "started", turn: { id: "turn", status: "inProgress" } as Turn };
  };
  const message: QueuedThreadMessage = { clientMessageId: "m", input: [], intent: "continue" };
  assert.deepEqual(await bounced.owner.submit("thread", bounced.provider, message, deliver, { expectAutoCompact: false }), { kind: "autoCompactDue" });
  assert.deepEqual([bounced.calls, delivered], [[], []], "nothing compacted or delivered");
  assert.deepEqual(bounced.publications, ["noCache"], "the composer learns compaction is due");
  await assert.rejects(bounced.owner.run("thread", bounced.provider, bounced.admit, { expectAutoCompact: false }), { name: "AutoCompactDueError" });
  assert.deepEqual(bounced.calls, []);
  assert.equal(await bounced.owner.run("thread", bounced.provider, bounced.admit, { expectAutoCompact: true }), "started");
  assert.deepEqual(bounced.calls, ["compact", "admit"], "the deliberate resend compacts first");
  await bounced.owner.dispose();

  const unstated = fixture();
  assert.equal(await unstated.owner.run("thread", unstated.provider, unstated.admit), "started");
  assert.deepEqual(unstated.calls, ["compact", "admit"], "agents and older senders never bounce");
  await unstated.owner.dispose();
});

test("a holding send keeps a due thread uncompacted and returns its hold inside admission; a thread not due admits", async () => {
  const due = fixture();
  assert.equal(await due.owner.observe({ harness: "opencode", threadId: "thread" }), "noCache");
  const hold = async () => { due.calls.push("hold"); return "held"; };
  assert.equal(await due.owner.run("thread", due.provider, due.admit, { hold }), "held");
  assert.deepEqual(due.calls, ["hold"], "nothing compacted or admitted");
  await due.owner.dispose();

  const idle = fixture();
  idle.evidence({ activityAt: 30 * 60_000, contextTokens: 1_000 });
  assert.equal(await idle.owner.run("thread", idle.provider, idle.admit, {
    hold: async () => { idle.calls.push("hold"); return "held"; },
  }), "started");
  assert.deepEqual(idle.calls, ["admit"], "with nothing due the message goes straight in");
  await idle.owner.dispose();
});

test("an admission choosing by cause compacts, admits or holds what its cause says, and finds a changed prefix exactly", async () => {
  const hold = async () => "held";
  const cold = fixture();
  assert.equal(await cold.owner.run("thread", cold.provider, cold.admit, { hold, whenDue: () => "compact" }), "started");
  assert.deepEqual(cold.calls, ["compact", "admit"], "choosing compact wins over having a hold");
  await cold.owner.dispose();

  const big = fixture();
  big.evidence({ activityAt: 30 * 60_000, contextTokens: 500_000 });
  const causes: ThreadAutoCompactCause[] = [];
  assert.equal(await big.owner.run("thread", big.provider, big.admit, { hold, whenDue: cause => { causes.push(cause); return "admit"; } }), "started");
  assert.deepEqual([causes, big.calls], [["tooMuchContext"], ["admit"]], "goes straight in without compacting");
  await big.owner.dispose();

  const waiting = fixture();
  assert.equal(await waiting.owner.run("thread", waiting.provider, waiting.admit, { hold, whenDue: () => "hold" }), "held");
  assert.deepEqual(waiting.calls, [], "nothing compacted or admitted");
  await waiting.owner.dispose();

  const stale = fixture();
  stale.evidence({ activityAt: 30 * 60_000, contextTokens: 500_000 });
  stale.prefix.stale = true;
  const seen: ThreadAutoCompactCause[] = [];
  await stale.owner.run("thread", stale.provider, stale.admit, { whenDue: cause => { seen.push(cause); return "admit"; } });
  assert.deepEqual(seen, ["noCache"], "a big thread whose prefix changed is cold, though it was already due for size");
  await stale.owner.dispose();
});

test("a big thread's reported cause turns to expired cache when its cache runs out", async () => {
  const f = fixture();
  f.evidence({ activityAt: 30 * 60_000, contextTokens: 500_000 });
  assert.equal(await f.owner.observe({ harness: "opencode", threadId: "thread" }), "tooMuchContext");
  const published = Promise.withResolvers<void>();
  f.onPublication(() => published.resolve());
  f.now(60 * 60_000);
  f.scheduled.shift()?.callback();
  await published.promise;
  assert.deepEqual(f.publications, ["noCache"]);
  await f.owner.dispose();
});

test("a held questionnaire compacts before its answer, while a live one stays ineligible", async () => {
  const held = fixture();
  held.waitingOnInput();
  assert.equal(await held.owner.observe({ harness: "claude", threadId: "thread" }), "noCache");
  assert.equal(await held.owner.run("thread", held.provider, held.admit), "started");
  assert.deepEqual(held.calls, ["compact", "admit"]);
  await held.owner.dispose();

  const live = fixture();
  live.waitingOnInput();
  live.nativeActive();
  assert.equal(await live.owner.observe({ harness: "claude", threadId: "thread" }), null);
  await live.owner.run("thread", live.provider, live.admit);
  assert.deepEqual(live.calls, ["admit"]);
  await live.owner.dispose();
});

test("observing many threads decides from supplied facts with one settings read and no per-thread port reads", async () => {
  let settingsReads = 0;
  const owner = new WorkbenchThreadAutoCompactController(new WorkbenchThreadAdmissionController(), compaction, {
    readSettings: async () => { settingsReads += 1; return THREAD_AUTO_COMPACT_DEFAULTS; },
    readEvidence: async () => { throw new Error("Supplied evidence is never reread."); },
    readRuntime: async () => { throw new Error("Supplied runtime is never reread."); },
    publish: () => {},
    schedule: () => ({}),
    cancel: () => {},
    now: () => 30 * 60_000,
    log: () => {},
  });
  const settled = { latestTurn: { id: "turn" }, status: "idle", turnLive: false };
  const decisions = await owner.observeMany([
    { target: { harness: "opencode", threadId: "due" }, evidence: { harness: "opencode", nextHarness: null, activityAt: 0, contextTokens: 200_000 }, runtime: settled },
    { target: { harness: "opencode", threadId: "small" }, evidence: { harness: "opencode", nextHarness: null, activityAt: 0, contextTokens: 10 }, runtime: settled },
    { target: { harness: "opencode", threadId: "live" }, evidence: { harness: "opencode", nextHarness: null, activityAt: 0, contextTokens: 200_000 },
      runtime: { ...settled, status: "active", turnLive: true } },
  ]);
  assert.deepEqual(Object.fromEntries(decisions), { due: "noCache", small: null, live: null });
  assert.equal(settingsReads, 1);
  await owner.dispose();
});

test("observed thread publishes when its daemon-owned idle deadline becomes due", async () => {
  const f = fixture();
  f.now(29 * 60_000);
  assert.equal(await f.owner.observe({ harness: "codex", threadId: "thread" }), null);
  assert.equal(f.scheduled.length, 1);
  assert.deepEqual(f.publications, []);

  const published = Promise.withResolvers<void>();
  f.onPublication(() => published.resolve());
  f.now(30 * 60_000);
  f.scheduled.shift()?.callback();
  await published.promise;

  assert.deepEqual(f.publications, ["noCache"]);
  assert.equal(f.scheduled.length, 0);
  await f.owner.dispose();
});

test("observed status replaces its deadline and fences a cancelled callback", async () => {
  const f = fixture();
  f.now(10 * 60_000);
  assert.equal(await f.owner.observe({ harness: "codex", threadId: "thread" }), null);
  const cancelled = f.scheduled[0]!;
  assert.equal(cancelled.delayMs, 20 * 60_000);

  f.settings({ idleMinutes: 40 });
  await f.owner.refreshObserved(["thread"]);
  assert.equal(f.scheduled.length, 1);
  assert.equal(f.scheduled[0]?.delayMs, 30 * 60_000);
  cancelled.callback();
  assert.equal(f.scheduled.length, 1);
  assert.deepEqual(f.publications, []);

  const published = Promise.withResolvers<void>();
  f.onPublication(() => published.resolve());
  f.now(40 * 60_000);
  f.scheduled.shift()?.callback();
  await published.promise;
  assert.deepEqual(f.publications, ["noCache"]);
  await f.owner.dispose();
});

test("observed active, natively live and turnless threads remain ineligible", async () => {
  for (const configure of [
    (f: ReturnType<typeof fixture>) => f.active(),
    (f: ReturnType<typeof fixture>) => f.nativeActive(),
    (f: ReturnType<typeof fixture>) => f.latest(null),
  ]) {
    const f = fixture();
    configure(f);
    assert.equal(await f.owner.observe({ harness: "codex", threadId: "thread" }), null);
    assert.deepEqual(f.publications, []);
    await f.owner.dispose();
  }
});

test("disposing observed status cancels its deadline", async () => {
  const f = fixture();
  f.now(29 * 60_000);
  assert.equal(await f.owner.observe({ harness: "codex", threadId: "thread" }), null);
  assert.equal(f.scheduled.length, 1);
  await f.owner.dispose();
  assert.equal(f.scheduled.length, 0);
  assert.equal(f.owner.hasPendingWork(), false);
});

test("explicit bypass skips compaction without changing the next ordinary admission", async () => {
  const f = fixture();
  assert.equal(await f.owner.run("thread", f.provider, f.admit, { skipAutoCompact: true }), "started");
  assert.deepEqual(f.calls, ["admit"]);
  assert.equal(f.settingsReads(), 0);
  f.settings({ enabled: true });
  f.inactive();
  f.latest("completed");
  assert.equal(await f.owner.run("thread", f.provider, f.admit), "started");
  assert.deepEqual(f.calls, ["admit", "compact", "admit"]);
  assert.equal(f.settingsReads(), 1);
  await f.owner.dispose();
});

test("a staged provider switch compacts whatever the rules and measurements say, even for a skipping send, but never into a live turn", async () => {
  const f = fixture();
  f.settings({ enabled: false });
  f.latest("completed");
  f.evidence({ activityAt: 30 * 60_000, contextTokens: null, nextHarness: "codex" });
  assert.equal(await f.owner.observe({ harness: "opencode", threadId: "thread" }), "providerSwitch");
  assert.equal(await f.owner.run("thread", f.provider, f.admit, { skipAutoCompact: true }), "started");
  assert.deepEqual(f.calls, ["compact", "admit"]);
  assert.equal(await f.owner.observe({ harness: "opencode", threadId: "thread" }), null, "a live turn keeps its steers on the old provider");
  f.inactive();
  f.evidence({ activityAt: 30 * 60_000, contextTokens: null, nextHarness: "opencode" });
  assert.equal(await f.owner.observe({ harness: "opencode", threadId: "thread" }), null, "a selection on the running provider is no switch");
  await f.owner.dispose();
});

test("either unmet threshold, missing evidence or turn, disabled policy and live executions leave admission unchanged", async () => {
  for (const configure of [
    (f: ReturnType<typeof fixture>) => f.settings({ enabled: false }),
    (f: ReturnType<typeof fixture>) => f.evidence(null),
    (f: ReturnType<typeof fixture>) => f.evidence({ activityAt: 1, contextTokens: 200_000 }),
    (f: ReturnType<typeof fixture>) => f.evidence({ activityAt: 0, contextTokens: 199_999 }),
    (f: ReturnType<typeof fixture>) => f.evidence({ activityAt: 0, contextTokens: null }),
    (f: ReturnType<typeof fixture>) => f.latest(null),
    (f: ReturnType<typeof fixture>) => f.active(),
    (f: ReturnType<typeof fixture>) => f.nativeActive(),
  ]) {
    const f = fixture();
    configure(f);
    await f.owner.run("thread", f.provider, f.admit);
    assert.deepEqual(f.calls, ["admit"]);
    await f.owner.dispose();
  }
});

test("overlapping messages wait for compaction and the first admission, then recheck runtime truth", async () => {
  const f = fixture();
  const started = Promise.withResolvers<void>();
  const completion = Promise.withResolvers<void>();
  f.compact(async () => { f.calls.push("compact"); started.resolve(); await completion.promise; });
  const first = f.owner.run("thread", f.provider, f.admit);
  await Promise.race([started.promise, first.then(() => assert.fail("admission finished before compaction started"))]);
  const second = f.owner.run("thread", f.provider, f.admit);
  assert.deepEqual(f.calls, ["compact"]);
  completion.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(f.calls, ["compact", "admit", "admit"]);
  await f.owner.dispose();
});

test("compaction failure rejects the message without starting a turn, and later admissions still work", async () => {
  const f = fixture();
  f.compact(async () => { throw new Error("compact failed"); });
  await assert.rejects(f.owner.run("thread", f.provider, f.admit), /compact failed/);
  assert.deepEqual(f.calls, []);
  f.settings({ enabled: false });
  await f.owner.run("thread", f.provider, f.admit);
  assert.deepEqual(f.calls, ["admit"]);
  await f.owner.dispose();
});

test("runtime drain rejects queued messages without admitting them after the earlier operation settles", async () => {
  const f = fixture();
  f.settings({ enabled: false });
  const admitted = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  const first = f.owner.run("thread", f.provider, async () => {
    admitted.resolve();
    await settled.promise;
  });
  await admitted.promise;
  const next = f.owner.run("thread", f.provider, f.admit);
  const rejected = assert.rejects(next, /reloading/);
  assert.equal(f.admission.hasPendingWork(), true);
  f.owner.beginRuntimeDrain();
  f.admission.beginRuntimeDrain();
  settled.resolve();
  await first;
  await rejected;
  await f.owner.dispose();
  await f.admission.dispose();
  assert.deepEqual(f.calls, []);
  assert.equal(f.admission.hasPendingWork(), false);
});

const queueThreadId = "00000000-0000-4000-8000-000000000011";

/** A due thread whose compaction stays open until released, with the real compaction queue. */
function queueFixture(due = true) {
  const admission = new WorkbenchThreadAdmissionController();
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<QueuedThreadMessage>();
  const direct: QueuedThreadMessage[] = [];
  const compaction = new WorkbenchThreadCompactionController(admission, {
    compactInTurn: async () => { entered.resolve(); await release.promise; },
    record: async () => ({ changedThreadIds: [] }),
    now: () => 1,
  });
  const owner = new WorkbenchThreadAutoCompactController(admission, compaction, {
    readSettings: async () => THREAD_AUTO_COMPACT_DEFAULTS,
    readEvidence: async () => ({ harness: "opencode", nextHarness: null, activityAt: 0, contextTokens: due ? 200_000 : 0 }),
    readRuntime: async () => ({ latestTurn: null, status: "idle", turnLive: false }),
    publish: () => {},
    now: () => 30 * 60_000,
    log: () => {},
  });
  const provider = { threads: {
    read: async () => ({ status: "idle" }) as ThreadPayload,
    latestTurn: async () => ({ id: "00000000-0000-4000-8000-000000000012" }) as Turn,
    isTurnLive: async () => false,
  } };
  const deliver: QueuedMessageDelivery = async (message, options) => {
    if (options.admission) delivered.resolve(message);
    else direct.push(message);
    return { kind: "steered" as const, turnId: "turn" };
  };
  const message = (clientMessageId: string): QueuedThreadMessage => ({
    clientMessageId, intent: "continue", input: [{ type: "text", text: clientMessageId, text_elements: [] }],
  });
  return { owner, provider, deliver, message, direct, entered: entered.promise, delivered: delivered.promise, release: release.resolve };
}

test("a send that makes compaction due returns queued at once and heads the merged delivery", async () => {
  const f = queueFixture();
  assert.deepEqual(await f.owner.submit(queueThreadId, f.provider, f.message("first"), f.deliver), { kind: "queued" });
  await f.entered;
  assert.deepEqual(await f.owner.submit(queueThreadId, f.provider, f.message("second"), f.deliver), { kind: "queued" },
    "a running compaction absorbs follow-ups without waiting on admission");
  f.release();
  const merged = await f.delivered;
  assert.deepEqual(merged.input.map(part => part.type === "text" ? part.text : part.type), ["first", "second"]);
  assert.deepEqual(f.direct, []);
  await f.owner.dispose();
});

test("a queued message cut off by a generation swap is delivered by the replacement generation", async () => {
  /** The first final state any copy of the held message reaches. */
  const settled = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const provider = { threads: {
    read: async () => ({ status: "idle" }) as ThreadPayload,
    latestTurn: async () => ({ id: "00000000-0000-4000-8000-000000000012" }) as Turn,
    isTurnLive: async () => false,
  } };
  const delivered = Promise.withResolvers<{ generation: string; message: QueuedThreadMessage }>();
  const generation = (name: string, handoff?: (threadId: string, handoff: CompactionQueueHandoff) => Promise<void>) => {
    const admission = new WorkbenchThreadAdmissionController();
    const compaction = new WorkbenchThreadCompactionController(admission, {
      compactInTurn: async () => { entered.resolve(); await release.promise; },
      record: async entries => {
        for (const entry of entries) {
          if (entry.kind === "steer" && entry.entry.status !== "pending") settled.resolve(entry.entry.status);
        }
        return { changedThreadIds: [] };
      },
      now: () => 1,
      ...(handoff ? { handoff } : {}),
    });
    const owner = new WorkbenchThreadAutoCompactController(admission, compaction, {
      readSettings: async () => THREAD_AUTO_COMPACT_DEFAULTS,
      readEvidence: async () => ({ harness: "opencode", nextHarness: null, activityAt: 0, contextTokens: 200_000 }),
      readRuntime: async () => ({ latestTurn: null, status: "idle", turnLive: false }),
      publish: () => {},
      now: () => 30 * 60_000,
      log: () => {},
    });
    const deliver: QueuedMessageDelivery = async (message, options) => {
      assert.ok(options.admission && admission.admits(queueThreadId, options.admission), "queued delivery holds its admission");
      delivered.resolve({ generation: name, message });
      return { kind: "steered", turnId: "turn" };
    };
    return { admission, compaction, deliver, owner };
  };
  const replacement = generation("replacement");
  const retiring = generation("retiring", (threadId, handoff) => replacement.owner.adopt(threadId, provider, handoff, replacement.deliver));
  const first: QueuedThreadMessage = { clientMessageId: "first", intent: "continue", input: [{ type: "text", text: "first", text_elements: [] }] };

  assert.deepEqual(await retiring.owner.submit(queueThreadId, provider, first, retiring.deliver), { kind: "queued" });
  await entered.promise;
  // The host retires the old core while its compaction still runs.
  retiring.compaction.beginRuntimeDrain();
  retiring.admission.beginRuntimeDrain();
  retiring.owner.beginRuntimeDrain();
  release.resolve();

  assert.equal(await settled.promise, "dismissed", "the message is delivered, never left undelivered");
  const { generation: by, message } = await delivered.promise;
  assert.equal(by, "replacement");
  assert.deepEqual(message.input.map(part => part.type === "text" ? part.text : part.type), ["first"]);
  await replacement.owner.dispose();
  await retiring.owner.dispose();
});

test("a send with nothing to compact is delivered inside the admission that decided so, without deciding twice", async () => {
  const f = queueFixture(false);
  assert.deepEqual(await f.owner.submit(queueThreadId, f.provider, f.message("direct"), f.deliver), { kind: "steered", turnId: "turn" });
  assert.equal((await f.delivered).clientMessageId, "direct");
  assert.deepEqual(f.direct, []);
  await f.owner.dispose();
});

test("an admission that finds compaction due joins the queue first and returns its queued result at once", async () => {
  const f = queueFixture();
  let admitted = false;
  const result = await f.owner.run(queueThreadId, f.provider, async () => { admitted = true; return "admitted"; }, {
    queueWhenDue: { message: f.message("trigger"), deliver: f.deliver, queued: "queued" },
  });
  assert.equal(result, "queued");
  await f.entered;
  assert.deepEqual(await f.owner.submit(queueThreadId, f.provider, f.message("sibling"), f.deliver), { kind: "queued" });
  f.release();
  const merged = await f.delivered;
  assert.deepEqual(merged.input.map(part => part.type === "text" ? part.text : part.type), ["trigger", "sibling"],
    "the trigger and everything queued open the fresh session together");
  assert.equal(admitted, false);
  await f.owner.dispose();
});

test("an admission with a queue fallback admits normally when nothing is due", async () => {
  const f = queueFixture(false);
  assert.equal(await f.owner.run(queueThreadId, f.provider, async () => "admitted", {
    queueWhenDue: { message: f.message("trigger"), deliver: f.deliver, queued: "queued" },
  }), "admitted");
  await f.owner.dispose();
});

test("beforeAdmission answers inside the lane before compaction, delivery and refresh", async () => {
  const f = fixture();
  let decided = false;
  const calls: string[] = [];
  const result = await f.owner.run("thread", f.provider, async () => { decided = true; return "admitted"; }, {
    beforeAdmission: async () => { calls.push("before"); return "preempted"; },
  });
  assert.equal(result, "preempted");
  assert.deepEqual(calls, ["before"]);
  assert.equal(decided, false);
  assert.deepEqual(f.calls, []);
  const submitted = await f.owner.submit("thread", f.provider, { clientMessageId: "m", input: [], intent: "continue" },
    async () => { calls.push("deliver"); return { kind: "steered", turnId: "turn" }; },
    { beforeAdmission: async () => { calls.push("before"); return { kind: "queued" }; } });
  assert.deepEqual(submitted, { kind: "queued" });
  assert.deepEqual(calls, ["before", "before"]);
  await f.owner.dispose();
});

test("a badge-less send's bounce check finds a stale prefix observation never published, and publishes it", async () => {
  const f = fixture();
  f.evidence({ activityAt: 29 * 60_000, contextTokens: 200_000 });
  assert.equal(await f.owner.observe({ harness: "claude", threadId: "thread" }), null);
  assert.equal(await f.owner.bounceCause("thread"), null, "a fresh prefix bounces nothing");
  assert.deepEqual(f.publications, []);
  f.prefix.stale = true;
  assert.equal(await f.owner.observe({ harness: "claude", threadId: "thread" }), null, "observation alone never finds it");
  assert.equal(await f.owner.bounceCause("thread"), "noCache");
  assert.deepEqual(f.publications, ["noCache"], "the composer learns compaction is due");
  assert.deepEqual(f.calls, [], "nothing compacted");
  await f.owner.dispose();

  const unobserved = fixture();
  unobserved.evidence({ activityAt: 29 * 60_000, contextTokens: 200_000 });
  unobserved.prefix.stale = true;
  assert.equal(await unobserved.owner.bounceCause("thread"), "noCache", "a thread not yet observed is still checked");
  await unobserved.owner.dispose();
});
