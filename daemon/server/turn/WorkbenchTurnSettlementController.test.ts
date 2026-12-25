/* No production exports. Tests protect orphaned-turn settlement on stop, on a new turn, and on a cold daemon start, including stale-lifecycle repair, abandoned-hold retirement and stalled providers. */
import assert from "node:assert/strict";
import { formatProcessLog } from "workbench-shared/process/process-log";
import { stripTerminalStyle } from "workbench-shared/process/terminal-style";
import { test } from "node:test";
import { NativeThreadIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import WorkbenchTurnSettlementController, { type WorkbenchTurnSettlementOwners } from "./WorkbenchTurnSettlementController";

const projectId = ProjectIdSchema.parse("project");
const workingLifecycle = { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working" } } as WorkbenchThreadLifecycle;
const questionnaireLifecycle = { kind: "needsAttention", reason: "pendingInput", requestKey: "question", settled: false } as WorkbenchThreadLifecycle;
const idleLifecycle = { kind: "completed", reason: "providerInactive", settled: false } as WorkbenchThreadLifecycle;

function fixture({
  live = new Set<string>(), working = ["zombie", "running"], statuses = new Map<string, string>(),
  lifecycles: threadLifecycles = new Map<string, WorkbenchThreadLifecycle>(),
  turns = new Map<string, Array<{ id: string; status: string }>>(),
  isTurnLive = async (threadId: string) => live.has(threadId),
  abandoned = [] as string[],
} = {}) {
  const recorded: unknown[] = [];
  const lifecycles: unknown[] = [];
  const warnings: string[] = [];
  const settlements: string[] = [];
  const owners: WorkbenchTurnSettlementOwners = {
    providers: { get: () => ({ threads: { isTurnLive } }) as never },
    identities: { resolve: async ({ threadId }) => ({
      projectId, projectRoot: "C:/project", threadId: WorkbenchThreadIdSchema.parse(threadId),
      bindings: [{ harness: "claude", nativeLocation: "C:/project", nativeThreadId: NativeThreadIdSchema.parse(`native-${threadId}`), pending: false, turnIndex: 0 }],
    }) },
    transcripts: {
      // Like the real reader: the latest page loads only the newest turn's body; turnHistory lists every turn.
      readPage: async ({ threadId }) => {
        const all = turns.get(threadId) ?? [{ id: `${threadId}-turn`, status: statuses.get(threadId) ?? "inProgress" }];
        return { thread: {
          turns: all.slice(-1),
          turnHistory: all.map(turn => ({ turnId: turn.id, status: turn.status })),
        } } as never;
      },
      storedTurnSettlement: async (threadId, turnId) => {
        settlements.push(`${threadId}:${turnId}`);
        return [{ kind: "turn", turnId, state: "interrupted" }] as never;
      },
    },
    transcript: { record: async observations => { recorded.push(...observations); return undefined as never; } },
    observe: async (_harness, facts) => { lifecycles.push(facts.lifecycle); },
    listThreadLifecycles: async () => [
      ...working.map(threadId => ({ threadId, lifecycle: workingLifecycle })),
      ...[...threadLifecycles].map(([threadId, lifecycle]) => ({ threadId, lifecycle })),
    ],
    readAbandonedHoldThreadIds: async () => abandoned,
    log: entry => { warnings.push(stripTerminalStyle(formatProcessLog(entry))); },
  };
  return { controller: new WorkbenchTurnSettlementController(owners), owners, recorded, lifecycles, warnings, settlements };
}

test("stop settles a turn its provider no longer runs, and leaves live turns alone", async () => {
  const orphan = fixture();
  assert.equal(await orphan.controller.settleIfOrphaned("zombie", "zombie-turn"), true);
  assert.deepEqual(orphan.recorded, [{ kind: "turn", turnId: "zombie-turn", state: "interrupted" }]);
  assert.deepEqual(orphan.lifecycles, [{ threadId: "zombie", event: { kind: "turnCompleted", turnId: "zombie-turn", status: "interrupted" } }]);

  const live = fixture({ live: new Set(["running"]) });
  assert.equal(await live.controller.settleIfOrphaned("running", "running-turn"), false);
  assert.deepEqual([live.recorded, live.lifecycles, live.settlements], [[], [], []]);
});

test("an already-settled turn still has its stale working lifecycle published as interrupted", async () => {
  const f = fixture();
  f.owners.transcripts.storedTurnSettlement = async () => [];
  assert.equal(await f.controller.settleIfOrphaned("zombie", "zombie-turn"), true);
  assert.deepEqual(f.recorded, []);
  assert.equal(f.lifecycles.length, 1);
});

test("the cold sweep settles only dead working turns, once, and reports per-thread failures without stopping", async () => {
  const f = fixture({ live: new Set(["running"]), working: ["broken", "zombie", "running"] });
  const read = f.owners.transcripts.readPage;
  f.owners.transcripts.readPage = async input => {
    if (input.threadId === "broken") throw new Error("history unavailable");
    return read(input);
  };
  const first = f.controller.startColdSweep();
  assert.equal(f.controller.startColdSweep(), first);
  await first;
  assert.deepEqual(f.settlements, ["zombie:zombie-turn"]);
  assert.equal(f.warnings.filter(line => /broken.*history unavailable/u.test(line)).length, 1);
  assert.equal(f.warnings.filter(line => /orphaned turn settled/u.test(line)).length, 1);
  assert.equal(f.warnings.filter(line => /orphaned turn sweep started \(3 working thread\(s\)\)/u.test(line)).length, 1);
  assert.equal(f.warnings.filter(line => /1 settled, 0 republished, 1 still running, 1 failed/u.test(line)).length, 1);
});

test("the cold sweep publishes a working thread's already-ended turn with its stored status, without settling it again", async () => {
  const f = fixture({ working: ["ended", "finished"], statuses: new Map([["ended", "interrupted"], ["finished", "completed"]]) });
  await f.controller.startColdSweep();
  assert.deepEqual(f.settlements, []);
  assert.deepEqual(f.lifecycles, [
    { threadId: "ended", event: { kind: "turnCompleted", turnId: "ended-turn", status: "interrupted" } },
    { threadId: "finished", event: { kind: "turnCompleted", turnId: "finished-turn", status: "completed" } },
  ]);
});

test("the cold sweep settles a dead turn whose thread waits on a questionnaire, but leaves idle threads alone", async () => {
  const f = fixture({ working: [], lifecycles: new Map([["asking", questionnaireLifecycle], ["idle", idleLifecycle]]) });
  await f.controller.startColdSweep();
  assert.deepEqual(f.settlements, ["asking:asking-turn"]);
});

test("the cold sweep settles every older turn still marked running, not only the newest", async () => {
  const f = fixture({ working: ["stacked"], turns: new Map([["stacked", [
    { id: "old", status: "inProgress" }, { id: "done", status: "completed" }, { id: "older-dead", status: "inProgress" },
    { id: "newest", status: "inProgress" },
  ]]]) });
  await f.controller.startColdSweep();
  assert.deepEqual(f.settlements, ["stacked:old", "stacked:older-dead", "stacked:newest"]);
});

test("a new turn settles the earlier turns still marked running, without asking the provider, and never itself", async () => {
  const f = fixture({
    isTurnLive: async () => assert.fail("a newer turn already proves older runtimes are gone"),
    turns: new Map([["parent", [
      { id: "dead", status: "inProgress" }, { id: "ended", status: "interrupted" }, { id: "also-dead", status: "inProgress" },
      { id: "new", status: "inProgress" }, { id: "later", status: "inProgress" },
    ]]]),
  });
  await f.controller.settleSuperseded("parent", "new");
  assert.deepEqual(f.settlements, ["parent:dead", "parent:also-dead"]);
  assert.deepEqual(f.lifecycles, [
    { threadId: "parent", event: { kind: "turnCompleted", turnId: "dead", status: "interrupted" } },
    { threadId: "parent", event: { kind: "turnCompleted", turnId: "also-dead", status: "interrupted" } },
  ]);
  await f.controller.settleSuperseded("parent", "unknown");
  assert.equal(f.settlements.length, 2, "an unloaded turn supersedes nothing");
});

test("a provider whose liveness check never answers does not hold other threads' settlement back", async () => {
  const f = fixture({
    working: ["stalled", "zombie"],
    isTurnLive: threadId => threadId === "stalled" ? new Promise<boolean>(() => undefined) : Promise.resolve(false),
  });
  void f.controller.startColdSweep();
  for (let turn = 0; turn < 20 && !f.lifecycles.length; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.settlements, ["zombie:zombie-turn"]);
  assert.equal(f.lifecycles.length, 1);
});

test("the cold sweep retires abandoned holds on any thread, past one thread's failure and a stalled provider", async () => {
  const f = fixture({
    working: ["stalled"], abandoned: ["idle-a", "broken", "idle-b"],
    isTurnLive: () => new Promise<boolean>(() => undefined),
  });
  const before = Date.now();
  f.owners.transcript.record = async observations => {
    if (observations.some(observation => "threadId" in observation && observation.threadId === "broken")) throw new Error("disk gone");
    f.recorded.push(...observations);
    return undefined as never;
  };
  void f.controller.startColdSweep();
  for (let turn = 0; turn < 20 && !f.warnings.some(line => /abandoned hold sweep (ok|degraded)/u.test(line)); turn++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  const retired = f.recorded as Array<{ kind: string; threadId: string; before: number }>;
  assert.deepEqual(retired.map(({ kind, threadId }) => `${kind}:${threadId}`), ["abandonedHolds:idle-a", "abandonedHolds:idle-b"]);
  assert.ok(retired.every(observation => observation.before >= before && observation.before === retired[0]!.before));
  assert.equal(f.warnings.filter(line => /broken.*disk gone/u.test(line)).length, 1);
});

test("retirement stops the sweep from settling anything further", async () => {
  const f = fixture({ working: ["zombie", "another"] });
  const read = f.owners.transcripts.readPage;
  f.owners.transcripts.readPage = async input => {
    await f.controller.dispose();
    return read(input);
  };
  await f.controller.startColdSweep();
  assert.deepEqual([f.settlements, f.lifecycles], [[], []]);
});
