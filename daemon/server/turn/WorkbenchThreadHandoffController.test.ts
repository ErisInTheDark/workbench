/*
 * No production exports. Tests protect agent-driven compaction: one notice, paced warnings, kept results and force by context pressure, the handoff built from the
 * agent's tools (or defaults when its turn just ends), completion recorded before the turn stops, the move to a fresh session with a
 * continuation only when the agent was stopped mid-task, a hidden compaction turn completing only at its own end however late the
 * provider reports it, a failed or interrupted hidden compaction turn resuming once then recovering, a stop failing the compaction,
 * restart context only for the open hidden turn, that compaction work turns are known, the cold-cache route that never replays the
 * old session and recovers on the fresh one, and the move to the selection's provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import {
  isRecoveredCompactionHandoff, splitCompactionHandoff, type CompactionHandoffSection,
} from "workbench-shared/workbench/thread/thread-compaction-handoff";
import type { ContextCompactionProviderSwitch } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchTranscriptContextCompactionObservation } from "../database/transcript/workbench-transcript-types";
import WorkbenchHeldTurnEnds from "./WorkbenchHeldTurnEnds";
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

const resumeTurn = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000004");
const recoveryTurn = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000005");
const providerSwitch: ContextCompactionProviderSwitch = {
  from: { harness: "claude", name: "Deep Claude", agentPath: null, agentLabel: null, model: "opus", modelLabel: "Opus", reasoningEffort: "high", serviceTier: null },
  to: { harness: "codex", name: "", agentPath: null, agentLabel: null, model: "gpt", modelLabel: "GPT", reasoningEffort: "medium", serviceTier: "fast" },
};

function fixture({
  fullTokens = 1_000_000, selectedTokens = null as number | null, reportsWorkTurn = true, cold = false, switching = false,
  compactFails = false, continues = true, native = false,
} = {}) {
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
  const keptApplied: boolean[] = [];
  const replacedOn: string[] = [];
  const startedTurns = [workTurn, resumeTurn, recoveryTurn];
  let starts = 0;
  let isCold = cold;
  const heldEnds = new WorkbenchHeldTurnEnds(entry => { log(`log:${entry.subject}`); });
  const ports: WorkbenchThreadHandoffPorts = {
    isCurrent: () => true,
    heldEnds,
    latestTurn: async () => latest,
    interrupt: async () => {
      log("interrupt");
      if (latest) latest = { ...latest, live: false };
    },
    replaceSession: async (_threadId, provider) => {
      replacedOn.push(provider);
      log("replaceSession");
    },
    readSwitch: async () => switching ? { target: "codex", providerSwitch } : { target: "claude", providerSwitch: null },
    replayUnavailable: async () => isCold,
    nativeCompaction: async () => native ? { harness: "antigravity", input: [{ type: "text", text: "/compact", text_elements: [] }] } : null,
    observeFreshSession: async () => { log("freshSession"); },
    revealTools: async (_threadId, toolIds) => `revealed ${toolIds.join(",")}`,
    startCompactionTurn: async (startedThreadId, input) => {
      openings.push(input[0]?.type === "text" ? input[0].text : "");
      keptApplied.push(owner.keepsAppliedProfile(startedThreadId));
      log(`startCompactionTurn:${input[0]?.type === "text" && input[0].text.startsWith("<wb:compaction-request>")}`);
      const turnId = startedTurns[starts++] ?? workTurn;
      if (reportsWorkTurn) latest = { id: turnId, live: true };
      return turnId;
    },
    continueTurn: async (_threadId, input, after) => {
      log(`continue after ${after === liveTurn ? "live" : after === workTurn ? "work" : after}:${input[0]?.type === "text" && input[0].text.startsWith("<wb:compaction-continue>")}`);
      return continues;
    },
    compact: async () => {
      log("compact");
      if (compactFails) throw new Error("compaction failed");
    },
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
      : path.endsWith("notice.md") ? "notice: {used.tokens} used, {left.tokens} left, edge {edge.tokens}"
      : path.endsWith("warning.md") ? "warning: {used.tokens} used, {left.tokens} left, edge {edge.tokens}"
      : path.endsWith("procedure.md") ? `body of ${path}; starts at {narrative.start}` : `body of ${path}`,
    narrative: async (_threadId, start) => {
      narratives.push(start);
      return { text: "<user-message>ship it</user-message>", startRef: "named-start", start: "`ref:named-start`" };
    },
    threadState: async () => "Mode: Implement.",
    readResult: async (_threadId, itemId) => {
      if (itemId === "missing") throw new Error("no such item");
      return itemId === "huge" ? "x".repeat(50_000) : `output of ${itemId}`;
    },
    readWindowSource: async () => ({
      models: [{ id: "model", maxContextWindowTokens: fullTokens, contextWindow: null }],
      selection: { model: "model", contextWindowTokens: selectedTokens },
    }),
    now: () => 1,
    itemId: () => "00000000-0000-4000-8000-000000000009",
    log: entry => { log(`log:${entry.subject}`); },
  };
  const owner = new WorkbenchThreadHandoffController(ports);
  return {
    owner, ports, events, records, offers, narratives, openings, keptApplied, until, replacedOn,
    /** The hidden turn's start is recorded and its opening has finished, so turn ends reach the session directly. */
    opened: async () => {
      await until("record:started");
      await new Promise(resolve => setImmediate(resolve));
    },
    cold: (next: boolean) => { isCold = next; },
    settled: () => Promise.all(queued),
    endTurn: (state: "completed" | "interrupted" | "failed", turnId = latest?.id ?? liveTurn) => {
      if (latest) latest = { ...latest, live: false };
      return owner.observeTurnSettled({ threadId, turnId, state });
    },
    /** Offer a turn's end as the daemon does; `applied` counts how often a held end was applied after all. */
    ends: () => {
      const offered = { applied: 0 };
      return {
        offered,
        hold: (turnId = liveTurn) => heldEnds.hold(threadId, turnId, async () => { offered.applied += 1; log("end applied"); }),
      };
    },
    idle: async () => {
      while (owner.hasPendingWork()) await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test("one notice, then a warning per new 10k mark, and the selected window stops the turn to compact", async () => {
  const f = fixture({ selectedTokens: 400_000 });
  const observe = (contextTokens: number) => f.owner.observeUsage({ threadId, contextTokens, modelContextWindow: null });
  await observe(349_999);
  assert.equal(f.offers.length, 0);
  assert.equal(f.owner.keepsResults(threadId), false);
  for (const tokens of [350_000, 360_000, 369_999]) await observe(tokens);
  assert.deepEqual(f.offers, ["<wb:compaction-reminder>\nnotice: 350000 used, 50000 left, edge 400000\n</wb:compaction-reminder>"]);
  assert.equal(f.owner.keepsResults(threadId), true, "past the notice, large results are kept short");
  for (const tokens of [370_000, 375_000, 380_000, 395_000]) await observe(tokens);
  assert.deepEqual(f.offers.slice(1).map(offer => offer.split("\n")[1]), [
    "warning: 370000 used, 30000 left, edge 400000",
    "warning: 380000 used, 20000 left, edge 400000",
    "warning: 395000 used, 5000 left, edge 400000",
  ]);

  await observe(400_000);
  await f.until("continue after live:true");
  assert.deepEqual(f.events, ["interrupt", "compact", "continue after live:true"]);
});

test("context falling below the notice re-arms it and stops keeping results short", async () => {
  const f = fixture({ selectedTokens: 400_000 });
  const observe = (contextTokens: number) => f.owner.observeUsage({ threadId, contextTokens, modelContextWindow: null });
  await observe(375_000);
  assert.deepEqual(f.offers.map(offer => offer.split("\n")[1]?.split(":")[0]), ["warning"], "a step past the warning line skips the notice");
  await observe(20_000);
  assert.equal(f.owner.keepsResults(threadId), false);
  await observe(350_000);
  assert.equal(f.offers.length, 2);
  assert.match(f.offers[1], /notice: 350000 used/u);
});

test("a smaller window the provider reports for the step forces before the catalogue's full window would", async () => {
  const f = fixture({ fullTokens: 1_000_000 });
  await f.owner.observeUsage({ threadId, contextTokens: 450_000, modelContextWindow: 475_000 });
  await f.until("continue after live:true");
  assert.deepEqual(f.events, ["interrupt", "compact", "continue after live:true"]);
});

test("a live compaction carries included results verbatim, notes and state, and completes before the turn stops", async () => {
  const f = fixture();
  assert.equal(f.owner.isCompacting(threadId), false);
  assert.match(await f.owner.start(threadId), /body of wb\/compaction\/procedure\.md; starts at `ref:named-start`/u);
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
  assert.deepEqual(f.narratives, [{ from: null, maxPages: 5 }, { from: "ref:abc", maxPages: 10 }], "the agent's choice wins over the named start");
  const handoff = f.records.at(-1)!.handoff!;
  assert.equal(handoff.narrativeFrom, "ref:abc");
  assert.deepEqual(section(handoff.text, "results"), [
    { kind: "result", itemId: "item-1", text: "output of item-1" },
    { kind: "result", itemId: "item-2", text: "output of item-2" },
  ]);
  assert.equal(sectionText(handoff.text, "notes"), "the flake is in the retry loop; see item-2");
  assert.equal(sectionText(handoff.text, "state"), "Mode: Implement.");
});

test("a live compaction whose turn just ends keeps the narrative start it named and does not restart the work", async () => {
  const f = fixture();
  await f.owner.start(threadId);
  await f.endTurn("completed");
  await f.settled();
  assert.deepEqual(f.narratives, [{ from: null, maxPages: 5 }, { from: "named-start", maxPages: 10 }]);
  assert.equal(f.records.at(-1)!.handoff!.narrativeFrom, null, "the handoff records only the agent's own choice");
  assert.deepEqual(f.events, ["record:started", "queue opened", "record:completed", "replaceSession", "freshSession", "queue delivered"]);
});

test("tools refuse with no compaction running, before a hidden turn's compaction starts, or once it is finishing", async () => {
  const f = fixture();
  await assert.rejects(f.owner.include(threadId, ["item-1"]), /No compaction is running/u);
  assert.throws(() => f.owner.note(threadId, "early"), /No compaction is running/u);
  await f.owner.start(threadId);
  await f.owner.finish(threadId, null);
  assert.throws(() => f.owner.note(threadId, "late"), /already finishing/u);
  await f.settled();
  await assert.rejects(f.owner.finish(threadId, null), /already finished/u, "a rerun after completion never asks to start another");

  const hidden = fixture();
  const work = hidden.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  await hidden.opened();
  await assert.rejects(hidden.owner.finish(threadId, null), /compaction_start first/u);
  await hidden.owner.start(threadId);
  await hidden.owner.finish(threadId, null);
  await work;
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

test("a hidden compaction turn that ends without the tools still hands off", async () => {
  const quiet = fixture();
  const quietWork = quiet.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  await quiet.until("record:started");
  await quiet.endTurn("completed", workTurn);
  await quietWork;
  assert.ok(quiet.records.at(-1)?.handoff, "a mechanical handoff carries narrative and state");
});

test("a failed or interrupted hidden compaction turn resumes once on a warm cache, keeping what the agent recorded", async () => {
  for (const ending of ["failed", "interrupted"] as const) {
    const f = fixture();
    const work = f.owner.compactInTurn(threadId, Object.freeze({ threadId }));
    await f.opened();
    await f.owner.start(threadId);
    f.owner.note(threadId, "recorded before the turn ended");
    await f.endTurn(ending, workTurn);
    assert.match(f.openings[1] ?? "", /body of wb\/compaction\/resume\.md/u, ending);
    assert.equal(f.owner.isCompactionTurn(threadId, resumeTurn), true, "the resume turn is compaction work too");
    assert.equal(f.events.includes("replaceSession"), false, "a resume stays on the warm session");
    await f.endTurn("completed", resumeTurn);
    await work;
    const completed = f.records.at(-1)!;
    assert.deepEqual([completed.phase, completed.turnId], ["completed", workTurn], "the item stays on its own turn");
    assert.equal(sectionText(completed.handoff!.text, "notes"), "recorded before the turn ended");
    assert.deepEqual(f.events.filter(event => event === "replaceSession"), ["replaceSession"]);
  }
});

test("a stop fails an open compaction, keeps the thread's session, and a later turn end changes nothing", async () => {
  for (const mode of ["turn", "live"] as const) {
    const f = fixture();
    const work = mode === "turn" ? f.owner.compactInTurn(threadId, Object.freeze({ threadId })) : null;
    const rejected = work ? assert.rejects(work, { name: "WorkbenchCompactionStoppedError" }) : null;
    if (work) await f.opened();
    else await f.owner.start(threadId);
    await f.owner.stop(threadId);
    await f.endTurn("interrupted", mode === "turn" ? workTurn : liveTurn);
    await rejected;
    await f.settled();
    assert.equal(f.owner.isCompacting(threadId), false, mode);
    assert.equal(f.records.at(-1)!.phase, "failed", mode);
    assert.equal(f.openings.length, mode === "turn" ? 1 : 0, "a stopped compaction never resumes");
    assert.equal(f.events.includes("replaceSession"), false, "the thread stays on its session");
    if (mode === "live") assert.equal(f.events.includes("queue delivered"), false);
  }
});

test("a provider restart notice adds compaction context only for the open hidden compaction turn", async () => {
  const f = fixture();
  assert.equal(await f.owner.restartNotice(threadId, workTurn), null, "no compaction open");
  const work = f.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  await f.opened();
  assert.equal(await f.owner.restartNotice(threadId, workTurn), "body of wb/compaction/restarted.md");
  assert.equal(await f.owner.restartNotice(threadId, liveTurn), null, "another turn of the thread");
  await f.endTurn("completed", workTurn);
  await work;
  assert.equal(await f.owner.restartNotice(threadId, workTurn), null, "compaction finished");
});

test("a hidden compaction turn failing again, or once the cache is cold, recovers context on the fresh session", async () => {
  for (const route of ["twice", "cold"] as const) {
    const f = fixture();
    const work = f.owner.compactInTurn(threadId, Object.freeze({ threadId }));
    await f.opened();
    if (route === "cold") f.cold(true);
    await f.endTurn("failed", workTurn);
    if (route === "twice") await f.endTurn("failed", resumeTurn);
    const recovering = f.records.at(-1)!;
    assert.equal(recovering.phase, "started");
    assert.equal(recovering.turnId, workTurn, "the same item turns into a recovery");
    assert.ok(recovering.handoff && isRecoveredCompactionHandoff(recovering.handoff.text) && recovering.handoffDelivered);
    assert.ok(f.openings.at(-1)!.includes(recovering.handoff.text), "the recovery turn opens with the Workbench-built handoff");
    assert.ok(f.events.indexOf("freshSession") < f.events.lastIndexOf("startCompactionTurn:true"), "recovery runs on the fresh session");
    await f.endTurn("completed", route === "twice" ? recoveryTurn : resumeTurn);
    await work;
    assert.equal(f.records.at(-1)!.phase, "completed");
    assert.deepEqual(f.events.filter(event => event === "replaceSession"), ["replaceSession"], route);
  }
});

test("hidden turns on the warm session keep the applied profile; recovery turns on the fresh session resolve the selection", async () => {
  const warm = fixture();
  const warmWork = warm.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  await warm.opened();
  assert.equal(warm.owner.keepsAppliedProfile(threadId), false, "only while the hidden turn starts");
  await warm.endTurn("failed", workTurn);
  await warm.endTurn("failed", resumeTurn);
  await warm.endTurn("completed", recoveryTurn);
  await warmWork;
  assert.deepEqual(warm.keptApplied, [true, true, false], "work and resume stay warm; the recovery runs on the fresh session");

  const cold = fixture({ cold: true });
  const coldWork = cold.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  await cold.until("record:started");
  await cold.endTurn("completed", workTurn);
  await coldWork;
  assert.deepEqual(cold.keptApplied, [false]);
});

test("a recovery after a failed compaction turn that cannot start leaves its handoff pending on the same item", async () => {
  const f = fixture();
  const work = f.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  await f.opened();
  f.cold(true);
  const start = f.ports.startCompactionTurn;
  f.ports.startCompactionTurn = async () => { throw new Error("provider refused"); };
  await f.endTurn("failed", workTurn);
  await work;
  f.ports.startCompactionTurn = start;
  assert.deepEqual(f.records.map(record => [record.phase, record.turnId]),
    [["started", workTurn], ["started", workTurn], ["completed", workTurn]]);
  assert.ok(f.records[1].handoff && !f.records[1].handoffDelivered, "the next admission delivers it");
  assert.equal(f.owner.isCompacting(threadId), false);
});

test("a compaction moves the thread to its selection's provider and records both applied profiles", async () => {
  for (const cold of [false, true]) {
    const f = fixture({ switching: true, cold });
    const work = f.owner.compactInTurn(threadId, Object.freeze({ threadId }));
    await f.until("record:started");
    assert.deepEqual(f.records[0].providerSwitch, providerSwitch);
    if (!cold) {
      await f.owner.start(threadId);
      await f.owner.finish(threadId, null);
    } else await f.endTurn("completed", workTurn);
    await work;
    assert.deepEqual(f.replacedOn, ["codex"], cold ? "a cold switch recovers on the new provider" : "the warm handoff moves to it");
  }
  const live = fixture({ switching: true });
  await live.owner.start(threadId);
  await live.owner.finish(threadId, null);
  await live.settled();
  assert.deepEqual(live.replacedOn, ["codex"], "a live compaction switches too");
  assert.deepEqual(live.records[0].providerSwitch, providerSwitch);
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
  const opening = f.openings[0];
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
  assert.ok(f.records[0].handoff && !f.records[0].handoffDelivered);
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
  const window = Promise.withResolvers<Awaited<ReturnType<WorkbenchThreadHandoffPorts["readWindowSource"]>>>();
  f.ports.readWindowSource = async () => { entered.resolve(); return window.promise; };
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
  current.ports.readWindowSource = async () => { throw new Error("metadata unavailable"); };
  await assert.rejects(current.owner.observeUsage({ threadId, contextTokens: 950_000, modelContextWindow: null }), /metadata unavailable/u);
});

test("graph retirement stops pending pressure reads before owner disposal", async () => {
  for (const outcome of ["resolved", "rejected"] as const) {
    const f = fixture();
    let current = true;
    f.ports.isCurrent = () => current;
    const window = Promise.withResolvers<Awaited<ReturnType<WorkbenchThreadHandoffPorts["readWindowSource"]>>>();
    f.ports.readWindowSource = () => window.promise;
    const checking = f.owner.observeUsage({ threadId, contextTokens: 910_000, modelContextWindow: 1_000_000 });
    current = false;
    if (outcome === "resolved") window.resolve(null);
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

/** Force compaction, offering the stopped turn's end as the provider reports it during the interrupt. */
async function forceHoldingEnd(f: ReturnType<typeof fixture>) {
  const ends = f.ends();
  const interrupt = f.ports.interrupt;
  let held: boolean | null = null;
  f.ports.interrupt = async id => {
    await interrupt(id);
    held = ends.hold();
  };
  await f.owner.observeUsage({ threadId, contextTokens: 1_000_000, modelContextWindow: null });
  await f.idle();
  await new Promise(resolve => setImmediate(resolve));
  return { held, ends };
}

test("a forced compaction's stopped turn ends without moving the thread once the work continues", async () => {
  const f = fixture();
  const { held, ends } = await forceHoldingEnd(f);
  assert.equal(held, true, "the stopped turn's end waits");
  assert.ok(f.events.includes("continue after live:true"));
  assert.equal(ends.hold(), true, "a late repeat is dropped too");
  assert.equal(ends.offered.applied, 0);
});

test("a forced compaction that fails, or whose continuation is held, applies the stopped turn's end once", async () => {
  for (const options of [{ compactFails: true }, { continues: false }]) {
    const f = fixture(options);
    const { held, ends } = await forceHoldingEnd(f);
    assert.equal(held, true);
    assert.equal(ends.offered.applied, 1, JSON.stringify(options));
  }
});

test("a live compaction holds its turn's end; a stop, or the turn ending by itself, applies it", async () => {
  const stopped = fixture();
  await stopped.owner.start(threadId);
  const stoppedEnds = stopped.ends();
  assert.equal(stoppedEnds.hold(), true);
  await stopped.owner.stop(threadId);
  await stopped.settled();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stoppedEnds.offered.applied, 1);

  const ended = fixture();
  await ended.owner.start(threadId);
  const endedEnds = ended.ends();
  assert.equal(endedEnds.hold(), true);
  await ended.endTurn("completed");
  await ended.idle();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(endedEnds.offered.applied, 1);
  assert.ok(ended.events.indexOf("freshSession") < ended.events.indexOf("end applied"), "applied once the fresh session is in place");

  const finished = fixture();
  await finished.owner.start(threadId);
  const finishedEnds = finished.ends();
  await finished.owner.finish(threadId, null);
  assert.equal(finishedEnds.hold(), true);
  await finished.idle();
  assert.equal(finishedEnds.offered.applied, 0, "the continuation carries the finished compaction's work");
});

test("a turn no compaction is stopping ends normally", () => {
  const f = fixture();
  assert.equal(f.ends().hold(workTurn), false);
});

test("a provider's own compaction runs its command as a hidden turn and keeps the session", async () => {
  const f = fixture({ native: true });
  const work = f.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  await f.until("record:started");
  assert.deepEqual(f.openings, ["/compact"]);
  assert.deepEqual(f.records[0].inPlace, { harness: "antigravity" }, "shows as the provider's own compaction from its start");
  assert.equal(f.owner.isCompactionTurn(threadId, workTurn), true);
  await assert.rejects(f.owner.start(threadId), /compacting this session itself/u);
  await f.endTurn("completed", workTurn);
  await work;
  assert.deepEqual(f.events, ["startCompactionTurn:false", "record:started", "record:completed"], "no handoff, interrupt or fresh session");
  assert.deepEqual(f.records.at(-1)?.inPlace, { harness: "antigravity" });
  assert.equal(f.records.at(-1)?.handoff, undefined);
  assert.equal(f.owner.isCompacting(threadId), false);
});

test("a provider's own compaction that ends early fails without a resume or recovery", async () => {
  for (const ending of ["failed", "interrupted"] as const) {
    const f = fixture({ native: true, cold: true });
    const work = f.owner.compactInTurn(threadId, Object.freeze({ threadId }));
    const rejected = assert.rejects(work);
    await f.until("record:started");
    await f.endTurn(ending, workTurn);
    await rejected;
    assert.equal(f.records.at(-1)?.phase, "failed", ending);
    assert.equal(f.openings.length, 1, "never resumed");
    assert.equal(f.events.includes("replaceSession"), false, "the cold cache never moves a native compaction");
  }
});

test("a provider switch compacts through Workbench's handoff even when the provider compacts itself", async () => {
  const f = fixture({ native: true, switching: true });
  const work = f.owner.compactInTurn(threadId, Object.freeze({ threadId }));
  await f.until("record:started");
  await f.owner.start(threadId);
  await f.owner.finish(threadId, null);
  await work;
  assert.deepEqual(f.replacedOn, ["codex"]);
  assert.ok(f.records.at(-1)?.handoff);
});

test("a thread whose provider compacts itself gets no compaction notices, refuses compaction_start, and is never forced", async () => {
  const f = fixture({ native: true, selectedTokens: 400_000 });
  for (const tokens of [350_000, 380_000]) await f.owner.observeUsage({ threadId, contextTokens: tokens, modelContextWindow: null });
  assert.deepEqual(f.offers, []);
  await assert.rejects(f.owner.start(threadId), /compacts this session itself/u);
  await f.owner.observeUsage({ threadId, contextTokens: 400_000, modelContextWindow: null });
  await f.owner.observeUsage({ threadId, contextTokens: 420_000, modelContextWindow: null });
  assert.deepEqual(f.events, [], "its turn is neither interrupted nor compacted nor continued");
});
