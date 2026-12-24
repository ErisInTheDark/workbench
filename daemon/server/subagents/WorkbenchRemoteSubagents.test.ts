/*
 * No production exports. Protect that a parent keeps reading its remote children whatever version their daemons run, that a
 * remote child's approvals and permission requests both reach its parent and take their answers back, that a child's daemon
 * stops a child waiting on its parent before settling it, and that a forwarded child's blocks and promotion reach only its own parents.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkbenchSubagentRelationship } from "workbench-shared/types";
import { DaemonIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { RemoteCall } from "workbench-shared/workbench/network/network-remote-calls";
import WorkbenchRemoteSubagents from "./WorkbenchRemoteSubagents";

const far = DaemonIdSchema.parse("22222222-2222-4222-8222-222222222222");
const projectId = ProjectIdSchema.parse("project");
const child = (name: string): WorkbenchSubagentRelationship => ({
  threadId: WorkbenchThreadIdSchema.parse(name), parentThreadId: WorkbenchThreadIdSchema.parse("parent"), projectId,
  cwd: "C:/far", name, title: name, profileId: "builder", profileName: "Builder", directSubagentIndex: 0, createdAt: 1, updatedAt: 1,
  location: { daemonId: far, hostname: "far", projectId, settledAt: null },
});

test("a child daemon refuses a remote subagent create with a special-character name", async () => {
  const remote = new WorkbenchRemoteSubagents({ threadState: { subscribe: () => () => {} } } as never);
  try {
    await assert.rejects(remote.createForRemoteParent(
      { daemonId: far, hostname: "far", threadId: WorkbenchThreadIdSchema.parse("parent"), title: "parent" },
      {
        kind: "subagentCreate", projectId, profileId: "builder", name: "sparkle-scout", title: "Title",
        message: "Message", userVisibleSimpleVersion: "Message.", directSubagentIndex: 0, siblings: [],
      },
    ), /Agent names are letters only/u);
  } finally {
    remote.dispose();
  }
});

test("child activity answers per daemon, keeps a long command, and only trusts each daemon's own asked-for children", async () => {
  const broken = DaemonIdSchema.parse("33333333-3333-4333-8333-333333333333");
  const drifted = DaemonIdSchema.parse("44444444-4444-4444-8444-444444444444");
  const calls = [{ itemId: "item-1", kind: "shell" as const, label: "pnpm test ".repeat(500), since: 1_000 }];
  const local = (daemonId: typeof far) => (record: WorkbenchSubagentRelationship): WorkbenchSubagentRelationship => ({
    ...record, location: { ...record.location!, daemonId },
  });
  const signals: AbortSignal[] = [];
  const remote = new WorkbenchRemoteSubagents({
    network: {
      family: async (_caller: unknown, daemonId: typeof far, _call: RemoteCall, signal: AbortSignal) => {
        signals.push(signal);
        if (daemonId === broken) throw new Error("Its daemon is older than the caller's.");
        if (daemonId === drifted) {
          return { text: null, data: [{ threadId: "mira", runningCalls: [], lastEditAt: 1 }] };
        }
        return {
          text: null, data: [{
            threadId: "mira", runningCalls: calls, lastEditAt: 500, extra: true,
          }],
        };
      },
    },
    store: { setRemoteSettled: async () => true },
    threadState: { subscribe: () => () => {} },
    log: () => {},
  } as never);
  const signal = new AbortController().signal;
  try {
    const activity = await remote.activity(
      { threadId: WorkbenchThreadIdSchema.parse("parent"), cwd: "C:/here", title: "parent", projectId },
      [child("mira"), local(broken)(child("rowan")), local(drifted)(child("yuzu"))], signal,
    );
    assert.deepEqual(activity.get(WorkbenchThreadIdSchema.parse("mira")), {
      kind: "reported", runningCalls: calls, lastEditAt: 500,
    });
    assert.deepEqual(activity.get(WorkbenchThreadIdSchema.parse("rowan")), { kind: "unavailable", hostname: "far" });
    assert.deepEqual(activity.get(WorkbenchThreadIdSchema.parse("yuzu")), { kind: "unavailable", hostname: "far" });
    assert.deepEqual(signals.map(used => used === signal), [true, true, true]);
  } finally {
    remote.dispose();
  }
});

test("a forwarded child elsewhere reaches only its own parents here: blocks are quiet notices, a promotion ends the relationship", async () => {
  const near = DaemonIdSchema.parse("55555555-5555-4555-8555-555555555555");
  const records = [child("mira"), { ...child("mira"), location: { ...child("mira").location!, daemonId: near } },
    { ...child("rowan"), location: { ...child("rowan").location!, settledAt: 5 } }];
  const removed: string[] = [];
  const notices: Array<{ threadId: string; text: string }> = [];
  const remote = new WorkbenchRemoteSubagents({
    store: {
      parentsOfRemoteChild: async () => [WorkbenchThreadIdSchema.parse("parent")],
      list: async () => ({ nextCursor: null, subagents: records }),
      remove: async (_parent: string, threadId: string) => { removed.push(threadId); },
    },
    resolveThread: async () => ({ projectId, harness: "codex" }),
    notice: (threadId: string, text: string) => { notices.push({ threadId, text }); },
    threadState: { subscribe: () => () => {} },
    log: () => {},
  } as never);
  const caller = (name: string) => ({ daemonId: far, hostname: "far", threadId: WorkbenchThreadIdSchema.parse(name), title: name });
  try {
    await remote.childBlocked(caller("mira"), "Which arrow?");
    assert.equal(notices.length, 1, "the same thread id on another daemon is another child");
    assert.equal(notices[0]!.threadId, "parent");
    assert.match(notices[0]!.text, /mira is blocked \(asks: "Which arrow\?"\)/u);
    await remote.childBlocked(caller("rowan"), null);
    assert.equal(notices.length, 1, "a settled child's record no longer speaks for it");

    await remote.childPromoted(caller("mira"));
    assert.deepEqual(removed, ["mira"]);
    assert.equal(notices.length, 2);
    assert.match(notices[1]!.text, /promoted your forwarded subagent mira/u);
  } finally {
    remote.dispose();
  }
});

test("child activity lets caller cancellation through instead of reporting it as an unavailable daemon", async () => {
  const abort = new AbortController();
  const remote = new WorkbenchRemoteSubagents({
    network: {
      family: async (_caller: unknown, _daemonId: unknown, _call: RemoteCall, _signal: AbortSignal) => {
        abort.abort(new Error("cancelled"));
        throw abort.signal.reason;
      },
    },
    store: { setRemoteSettled: async () => true },
    threadState: { subscribe: () => () => {} },
    log: () => {},
  } as never);
  try {
    await assert.rejects(
      remote.activity({ threadId: WorkbenchThreadIdSchema.parse("parent"), cwd: "C:/here", title: "parent", projectId },
        [child("mira")], abort.signal),
      /cancelled/u,
    );
  } finally {
    remote.dispose();
  }
});

test("a child daemon stops a child waiting for a message from its remote parent before settling it", async () => {
  const parent = WorkbenchThreadIdSchema.parse("parent");
  const mira = WorkbenchThreadIdSchema.parse("mira");
  let lifecycle: { kind: "working" | "stopped"; settled: boolean } = { kind: "working", settled: false };
  let parked = true;
  const events: string[] = [];
  const remote = new WorkbenchRemoteSubagents({
    resolveThread: async () => ({ projectId, harness: "codex" }),
    messageWaits: { isWaitingFor: (waiting: string, sender: string) => parked && waiting === mira && sender === parent },
    stopThread: async (threadId: string) => {
      events.push(`stop:${threadId}`);
      parked = false;
      lifecycle = { kind: "stopped", settled: false };
    },
    threadState: {
      getEntry: async () => ({ entryKind: "subagent", forwarded: false, lifecycle }),
      mutate: async () => {
        const accepted = lifecycle.kind === "stopped";
        events.push(`settle:${accepted}`);
        if (accepted) lifecycle = { ...lifecycle, settled: true };
        return { accepted };
      },
      subscribe: () => () => {},
    },
  } as never);
  try {
    assert.equal(await remote.settleChild(mira, parent, new AbortController().signal), "Settled.");
    assert.deepEqual(events, ["stop:mira", "settle:true"]);
  } finally {
    remote.dispose();
  }
});

test("a remote child's permission request reaches its parent beside approvals, and each answer goes back by its own call", async () => {
  const subject = {
    kind: "command", command: "pnpm install", cwd: "C:/far", commandActions: [], justification: null, networkTarget: null, rememberable: false,
  } as const;
  const request = {
    id: "workbench-mcp:sub", title: "MCP event", summary: "", submitLabel: "Send",
    permission: { kind: "mcpSubscription", server: "wb", event: "timer", description: "Ticks.", arguments: "{}", maxPerHour: 4 },
    questions: [{ id: "decision", header: "MCP event", question: "Resume.", isSecret: false, allowOther: false, options: [] }],
  } as const;
  const decided: unknown[] = [];
  const childSide = new WorkbenchRemoteSubagents({
    threadState: { subscribe: () => () => {} },
    decisions: {
      pendingFor: async () => [{ kind: "approval", requestKey: "a", subject }, { kind: "permission", requestKey: "p", request }],
      decide: async (input: unknown) => { decided.push(input); },
    },
  } as never);
  const sent: RemoteCall[] = [];
  const parentSide = new WorkbenchRemoteSubagents({
    network: {
      family: async (_caller: unknown, _daemonId: unknown, call: RemoteCall) => {
        sent.push(call);
        if (call.kind === "childApprovals") return { text: null, data: [...await childSide.approvalsOf(call.threadId), { kind: "unknown-later" }] };
        if (call.kind === "childApprovalDecide") await childSide.decideApprovalOf(call);
        if (call.kind === "childPermissionAnswer") await childSide.answerPermissionOf(call);
        return { text: "ok", data: null };
      },
    },
    store: { setRemoteSettled: async () => true },
    threadState: { subscribe: () => () => {} },
    log: () => {},
  } as never);
  const caller = { threadId: WorkbenchThreadIdSchema.parse("parent"), cwd: "C:/here", title: "parent", projectId };
  const signal = new AbortController().signal;
  try {
    const wire = await childSide.approvalsOf(WorkbenchThreadIdSchema.parse("mira"));
    assert.deepEqual(wire[0], { requestKey: "a", subject }, "approvals keep the shape older parents read");
    assert.deepEqual(await parentSide.decisions(caller, child("mira"), signal), [
      { kind: "approval", requestKey: "a", subject }, { kind: "permission", requestKey: "p", request },
    ]);
    const response = { answers: { decision: { answers: ["Approve"] } } };
    await parentSide.decide(caller, child("mira"), "p", { kind: "permission", response }, signal);
    await parentSide.decide(caller, child("mira"), "a", { kind: "approval", decision: { kind: "decline" } }, signal);
    assert.deepEqual(decided, [
      { threadId: "mira", requestKey: "p", answer: { kind: "permission", response } },
      { threadId: "mira", requestKey: "a", answer: { kind: "approval", decision: { kind: "decline" } } },
    ]);
  } finally {
    parentSide.dispose();
    childSide.dispose();
  }
});

test("a newer child daemon's extra row fields are ignored and one unreadable row drops alone", async () => {
  const rows = [
    {
      threadId: "mira", lifecycle: { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working" } },
      activityAt: 5, pinned: false, output: null, needsInteraction: false, runningCommands: [{ command: "pnpm test" }],
    },
    { threadId: "rowan", lifecycle: "garbled" },
  ];
  const remote = new WorkbenchRemoteSubagents({
    network: { family: async () => ({ text: null, data: rows }) },
    store: { setRemoteSettled: async () => true },
    threadState: { subscribe: () => () => {} },
  } as never);
  try {
    const read = await remote.read({ threadId: WorkbenchThreadIdSchema.parse("parent"), title: "parent" },
      [child("mira"), child("rowan")], new AbortController().signal);
    assert.deepEqual([...read.keys()], ["mira"]);
    assert.equal("runningCommands" in read.get(WorkbenchThreadIdSchema.parse("mira"))!, false);
  } finally {
    remote.dispose();
  }
});
