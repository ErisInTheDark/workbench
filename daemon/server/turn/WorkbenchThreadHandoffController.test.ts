/*
 * No production exports. Tests protect agent-driven compaction: reminders and force by context pressure, the handoff built from the
 * agent's tools (or defaults when its turn just ends), completion recorded before the turn stops, the move to a fresh session with a
 * continuation only when the agent was stopped mid-task, a hidden compaction turn completing only at its own end however late the
 * provider reports it, failure of a hidden compaction turn, that compaction work turns are known, and the cold-cache route that never
 * replays the old session and recovers on the fresh one.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import {
  isRecoveredCompactionHandoff, splitCompactionHandoff, type CompactionHandoffSection,
} from "workbench-shared/workbench/thread/thread-compaction-handoff";
import type { WorkbenchTranscriptContextCompactionObservation } from "../database/transcript/workbench-transcript-types";
import WorkbenchThreadHandoffController, { type WorkbenchThreadHandoffPorts } from "./WorkbenchThreadHandoffController";

const threadId = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000001");

/** One named section's parts, as a display reads them. */
function section(text: string, name: CompactionHandoffSection) {
  const found = splitCompactionHandoff(text).find(block => block.kind === "section" && block.name === name);
  return found?.kind === "section" ? found.parts : [];
}
const sectionText = (text: string, name: CompactionHandoffSection) =>
  section(text, name).map(part => part.text).join("\n");
const liveTurn = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000002");
const workTurn = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000003");

function fixture({ fullTokens = 1_000_000, selectedTokens = null as number | null, reportsWorkTurn = true, cold = false } = {}) {
  const events: string[] = [];
  const waiters = new Map<string, Array<() => void>>();
  const log = (entry: string) => {
    events.push(entry);
    for (const wake of waiters.get(entry) ?? []) wake();
  };
  /** Resolves once `event` has happened. */
  const until = (event: string) => events.includes(event) ? Promise.resolve()
    : new Promise<void>(resolve => { waiters.set(event, [...waiters.get(event) ?? [], resolve]); });
  const records: WorkbenchTranscriptContextCompactionObservation[] = [];
  const offers: string[] = [];
  const narratives: Array<{ from: string | null; maxPages: number }> = [];
  let latest: { id: typeof liveTurn; live: boolean } | null = { id: liveTurn, live: true };
  const queued: Array<Promise<void>> = [];
  const openings: string[] = [];
  const ports: WorkbenchThreadHandoffPorts = {
    isCurrent: () => true,
    latestTurn: async () => latest,
    interrupt: async () => {
      log("interrupt");
      if (latest) latest = { ...latest, live: false };
    },
    replaceSession: async () => { log("replaceSession"); },
    cacheCold: async () => cold,
    observeFreshSession: async () => { log("freshSession"); },
    revealTools: async (_threadId, toolIds) => `revealed ${toolIds.join(",")}`,
    startCompactionTurn: async (_threadId, input) => {
      openings.push(input[0]?.type === "text" ? input[0].text : "");
      log(`startCompactionTurn:${input[0]?.type === "text" && input[0].text.startsWith("<wb:compaction-request>")}`);
      if (reportsWorkTurn) latest = { id: workTurn, live: true };
      return workTurn;
    },
    continueTurn: async (_threadId, input, after) => {
      log(`continue after ${after === liveTurn ? "live" : after === workTurn ? "work" : after}:${input[0]?.type === "text" && input[0].text.startsWith("<wb:compaction-continue>")}`);
    },
    compact: async () => { log("compact"); },
    queueBehind: async (_threadId, done) => {
      log("queue opened");
      queued.push(done.then(() => { log("queue delivered"); }, () => { log("queue failed"); }));
      await done.catch(() => {});
    },
    offer: async (_threadId, text) => { offers.push(text); },
    record: async observation => {
      records.push(observation);
      log(`record:${observation.phase}`);
    },
    instruction: async (_threadId, path) => path.endsWith("recovered-handoff.md") ? "Recover.\n\n{narrative}\n\n{state}"
      : path.endsWith("handoff.md") ? "Compacted.\n\n{narrative}\n\n{results}\n\n{notes}\n\n{state}"
      : path.endsWith("reminder.md") ? "at {context.tokens} of {window.tokens}, forced at {force.tokens}" : `body of ${path}`,
    narrative: async (_threadId, start) => { narratives.push(start); return "<user-message>ship it</user-message>"; },
    threadState: async () => "Mode: Implement.",
    readResult: async (_threadId, itemId) => {
      if (itemId === "missing") throw new Error("no such item");
      return itemId === "huge" ? "x".repeat(50_000) : `output of ${itemId}`;
    },
    readWindow: async () => ({ fullTokens, selectedTokens }),
    now: () => 1,
    itemId: () => "00000000-0000-4000-8000-000000000009",
    log: entry => { log(`log:${entry.subject}`); },
  };
  const owner = new WorkbenchThreadHandoffController(ports);
  return {
    owner, ports, events, records, offers, narratives, openings, until,
    settled: () => Promise.all(queued),
    endTurn: (state: "completed" | "interrupted" | "failed", turnId = latest?.id ?? liveTurn) => {
      if (latest) latest = { ...latest, live: false };
      return owner.observeTurnSettled({ threadId, turnId, state });
    },
  };
}

test("reminders start at the notice threshold and the force threshold stops the turn to compact between turns", async () => {
  const f = fixture({ selectedTokens: 400_000 });
  await f.owner.observeUsage({ threadId, contextTokens: 399_999, modelContextWindow: null });
  assert.deepEqual(f.offers, []);
  await f.owner.observeUsage({ threadId, contextTokens: 400_000, modelContextWindow: null });
  await f.owner.observeUsage({ threadId, contextTokens: 410_000, modelContextWindow: null });
  assert.equal(f.offers.length, 2, "every step past the notice repeats the reminder");
  assert.match(f.offers[0]!, /^<wb:compaction-reminder>\nat 400000 of 1000000, forced at 950000/u);

  await f.owner.observeUsage({ threadId, contextTokens: 950_000, modelContextWindow: null });
  await f.until("continue after live:true");
  assert.deepEqual(f.events, ["interrupt", "compact", "continue after live:true"]);
});

test("a live compaction carries included results verbatim, notes and state, and completes before the turn stops", async () => {
  const f = fixture();
  assert.equal(f.owner.isCompacting(threadId), false);
  assert.match(await f.owner.start(threadId), /body of wb\/compaction\/procedure\.md/u);
  assert.deepEqual(f.events, ["record:started", "queue opened"]);
  assert.equal(f.owner.isCompacting(threadId), true);
  await f.owner.observeUsage({ threadId, contextTokens: 960_000, modelContextWindow: null });
  assert.deepEqual(f.offers, [], "a started compaction is neither reminded nor forced");

  await f.owner.include(threadId, ["item-1", "item-2"]);
  await assert.rejects(f.owner.include(threadId, ["huge"]), /cap is 40000/u);
  await assert.rejects(f.owner.include(threadId, ["missing"]), /no such item/u);
  f.owner.note(threadId, "the flake is in the retry loop; see item-2");
  await f.owner.finish(threadId, "ref:abc");
  assert.equal(f.owner.isCompacting(threadId), true, "until the fresh session takes over");
  await f.settled();
  assert.equal(f.owner.isCompacting(threadId), false);

  assert.deepEqual(f.events, [
    "record:started", "queue opened", "record:completed", "interrupt", "replaceSession", "freshSession", "queue delivered",
    "continue after live:true",
  ]);
  assert.deepEqual(f.narratives, [{ from: "ref:abc", maxPages: 10 }]);
  const handoff = f.records.at(-1)!.handoff!;
  assert.equal(handoff.narrativeFrom, "ref:abc");
  assert.deepEqual(section(handoff.text, "results"), [
    { kind: "result", itemId: "item-1", text: "output of item-1" },
    { kind: "result", itemId: "item-2", text: "output of item-2" },
  ]);
  assert.equal(sectionText(handoff.text, "notes"), "the flake is in the retry loop; see item-2");
  assert.equal(sectionText(handoff.text, "state"), "Mode: Implement.");
});

test("a live compaction whose turn just ends completes with the default narrative and does not restart the work", async () => {
  const f = fixture();
  await f.owner.start(threadId);
  await f.endTurn("completed");
  await f.settled();
  assert.deepEqual(f.narratives, [{ from: null, maxPages: 5 }]);
  assert.deepEqual(f.events, ["record:started", "queue opened", "record:completed", "replaceSession", "freshSession", "queue delivered"]);
});

test("tools refuse before compaction starts or once it is finishing", async () => {
  const f = fixture();
  await assert.rejects(f.owner.include(threadId, ["item-1"]), /compaction_start first/u);
  assert.throws(() => f.owner.note(threadId, "early"), /compaction_start first/u);
  await f.owner.start(threadId);
  await f.owner.finish(threadId, null);
  assert.throws(() => f.owner.note(threadId, "late"), /compaction_start first|already finishing/u);
});

test("a hidden compaction turn is a known work turn, and resolves once the thread has a fresh session", async () => {
  const f = fixture();
  let resolved = false;
  const work = f.owner.compactInTurn(threadId, Object.freeze({ threadId })).then(() => { resolved = true; });
  await f.until("startCompactionTurn:true");
  assert.equal(f.owner.isCompacting(threadId), true, "while the hidden turn opens");
  await f.until("record:started");
  assert.equal(f.owner.isCompactionTurn(threadId, workTurn), true);
  assert.equal(f.owner.isCompactionTurn(threadId, liveTurn), false);
  await f.owner.start(threadId);
  await f.owner.finish(threadId, null);
  await work;
  assert.equal(resolved, true);
  assert.deepEqual(f.events, ["startCompactionTurn:true", "record:started", "record:completed", "interrupt", "replaceSession", "freshSession"]);
  assert.equal(f.owner.isCompactionTurn(threadId, workTurn), false);
  assert.equal(f.owner.isCompacting(threadId), false);
});

test("a hidden compaction turn waits for its own end, even before the provider reports it running", async () => {
  const f = fixture({ reportsWorkTurn: false });
  const work = f.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  await f.until("record:started");
  await f.owner.start(threadId);
  f.owner.note(threadId, "the provider was slow to report this turn");
  await f.endTurn("completed", workTurn);
  await work;
  assert.equal(sectionText(f.records.at(-1)!.handoff!.text, "notes"), "the provider was slow to report this turn");
});

test("a hidden compaction turn that ends without the tools still hands off, and one that fails fails the compaction", async () => {
  const quiet = fixture();
  const quietWork = quiet.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  await quiet.until("record:started");
  await quiet.endTurn("completed", workTurn);
  await quietWork;
  assert.ok(quiet.records.at(-1)?.handoff, "a mechanical handoff carries narrative and state");

  const failing = fixture();
  const failingWork = failing.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  await failing.until("record:started");
  await failing.endTurn("failed", workTurn);
  await assert.rejects(failingWork, /compaction turn failed/u);
  assert.equal(failing.records.at(-1)?.phase, "failed");
  assert.equal(failing.events.includes("replaceSession"), false, "the old session stays");
});

test("a cold cache moves to the fresh session before its hidden turn, which recovers from a Workbench-built handoff", async () => {
  const f = fixture({ cold: true });
  const work = f.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  await f.until("record:started");
  assert.deepEqual(f.events, ["replaceSession", "freshSession", "startCompactionTurn:true", "record:started"],
    "the cold session is never replayed, and the fresh one is reset before its first input");
  const started = f.records.at(-1)!;
  assert.ok(started.handoff && isRecoveredCompactionHandoff(started.handoff.text), "the item shows as recovery from its start");
  assert.equal(started.handoffDelivered, true, "the recovery turn's opening already carried it, so it is never pending");
  assert.equal(sectionText(started.handoff.text, "narrative"), "<user-message>ship it</user-message>");
  assert.equal(sectionText(started.handoff.text, "state"), "Mode: Implement.");
  const opening = f.openings[0]!;
  assert.ok(opening.includes("body of wb/compaction/recover.md") && opening.includes(started.handoff.text));
  assert.ok(opening.includes("revealed transcript_read,transcript_search,transcript_show,compaction_finish"),
    "the recovery opening reveals the tools recovery needs");

  assert.match(await f.owner.start(threadId), /body of wb\/compaction\/recover\.md/u);
  await assert.rejects(f.owner.include(threadId, ["item-1"]), /recovers context/u);
  assert.match(await f.owner.finish(threadId, null), /Context recovered/u);
  await work;
  assert.deepEqual(f.events.slice(4), ["record:completed", "interrupt"], "finishing stops the recovery turn without another session swap");
  assert.equal(f.records.at(-1)!.handoff, undefined);

  const quiet = fixture({ cold: true });
  const quietWork = quiet.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  await quiet.until("record:started");
  await quiet.endTurn("completed", workTurn);
  await quietWork;
  assert.deepEqual(quiet.events, ["replaceSession", "freshSession", "startCompactionTurn:true", "record:started", "record:completed"]);
});

test("a cold compaction whose recovery turn cannot start leaves its handoff pending for the fresh session's next admission", async () => {
  const f = fixture({ cold: true });
  f.ports.startCompactionTurn = async () => { throw new Error("provider refused"); };
  await f.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  assert.deepEqual(f.records.map(record => [record.phase, record.turnId]), [["started", liveTurn], ["completed", liveTurn]]);
  assert.ok(f.records[0]!.handoff && !f.records[0]!.handoffDelivered);
  assert.equal(f.events.includes("interrupt"), false);
  assert.equal(f.owner.hasPendingWork(), false);
});

test("a replacement failure rejects hidden compaction instead of reporting success", async () => {
  const f = fixture();
  f.ports.replaceSession = async () => { throw new Error("replacement refused"); };
  const work = f.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  const rejected = assert.rejects(work, /replacement refused/u);
  await f.until("record:started");
  await f.owner.start(threadId);
  await f.owner.finish(threadId, null);
  await rejected;
  assert.equal(f.records.at(-1)?.phase, "failed");
  assert.equal(f.owner.hasPendingWork(), false);
});

test("a replacement failure fails the live message queue and never continues on the old session", async () => {
  const f = fixture();
  f.ports.replaceSession = async () => { throw new Error("replacement refused"); };
  await f.owner.start(threadId);
  await f.owner.finish(threadId, null);
  await f.settled();
  assert.ok(f.events.includes("queue failed"));
  assert.ok(!f.events.includes("queue delivered"));
  assert.ok(!f.events.some(event => event.startsWith("continue after")));
});

test("disposing during a session swap never delivers queued messages or starts a continuation afterward", async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const replacement = Promise.withResolvers<void>();
  f.ports.replaceSession = async () => {
    entered.resolve();
    await replacement.promise;
  };
  await f.owner.start(threadId);
  await f.owner.finish(threadId, null);
  await entered.promise;
  const disposing = f.owner.dispose();
  await f.until("queue failed");
  replacement.resolve();
  await disposing;
  assert.ok(!f.events.includes("queue delivered"));
  assert.ok(!f.events.some(event => event.startsWith("continue after")));
});

test("pressure checks hold pending work and ignore metadata failure only after their owner retires", async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const window = Promise.withResolvers<Awaited<ReturnType<WorkbenchThreadHandoffPorts["readWindow"]>>>();
  f.ports.readWindow = async () => { entered.resolve(); return window.promise; };
  const checking = f.owner.observeUsage({ threadId, contextTokens: 950_000, modelContextWindow: null });
  await entered.promise;
  const pending = f.owner.hasPendingWork();
  const disposing = f.owner.dispose();
  const settled = Promise.allSettled([checking, disposing]);
  window.reject(new Error("provider query closed"));
  const results = await settled;
  assert.equal(pending, true, "a generation must not look idle while its pressure read is pending");
  assert.ok(results.every(result => result.status === "fulfilled"), "retired provider reads must not surface as live failures");
  assert.deepEqual(f.events, []);

  const current = fixture();
  current.ports.readWindow = async () => { throw new Error("metadata unavailable"); };
  await assert.rejects(current.owner.observeUsage({ threadId, contextTokens: 950_000, modelContextWindow: null }), /metadata unavailable/u);
});

test("graph retirement stops pending pressure reads before owner disposal", async () => {
  for (const outcome of ["resolved", "rejected"] as const) {
    const f = fixture();
    let current = true;
    f.ports.isCurrent = () => current;
    const window = Promise.withResolvers<{ fullTokens: number; selectedTokens: null }>();
    f.ports.readWindow = () => window.promise;
    const checking = f.owner.observeUsage({ threadId, contextTokens: 910_000, modelContextWindow: 1_000_000 });
    current = false;
    if (outcome === "resolved") window.resolve({ fullTokens: 1_000_000, selectedTokens: null });
    else window.reject(new Error("provider shut down before core disposal"));
    const [result] = await Promise.allSettled([checking]);
    assert.equal(result.status, "fulfilled", "retired pressure work must stop without reporting a live failure");
    assert.deepEqual(f.offers, [], "retired pressure work must not inject into the provider");
    await f.owner.dispose();
  }
});

test("retirement while reading the retiring turn prevents any later interrupt or session replacement", async () => {
  const f = fixture();
  await f.owner.start(threadId);
  const entered = Promise.withResolvers<void>();
  const latest = Promise.withResolvers<{ id: typeof liveTurn; live: boolean }>();
  f.ports.latestTurn = async () => { entered.resolve(); return latest.promise; };
  await f.owner.finish(threadId, null);
  await entered.promise;
  const disposing = f.owner.dispose();
  await f.until("queue failed");
  latest.resolve({ id: liveTurn, live: true });
  await disposing;
  assert.ok(!f.events.includes("interrupt"));
  assert.ok(!f.events.includes("replaceSession"));
});
