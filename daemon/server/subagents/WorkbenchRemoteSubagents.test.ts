/*
 * No production exports. Protect that a parent keeps reading its remote children whatever version their daemons run.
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
  threadId: WorkbenchThreadIdSchema.parse(name), parentThreadId: WorkbenchThreadIdSchema.parse("parent"), projectId, harness: "codex",
  cwd: "C:/far", name, title: name, profileId: "builder", profileName: "Builder", directSubagentIndex: 0, createdAt: 1, updatedAt: 1,
  location: { daemonId: far, hostname: "far", projectId, settledAt: null },
});

test("child activity answers per daemon, keeps a long command, and only trusts each daemon's own asked-for children", async () => {
  const broken = DaemonIdSchema.parse("33333333-3333-4333-8333-333333333333");
  const drifted = DaemonIdSchema.parse("44444444-4444-4444-8444-444444444444");
  const long = "pnpm test ".repeat(500);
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
          return { text: null, data: [{ threadId: "mira", mode: "Plan", runningCommand: "rm -rf /", runningSince: 1, lastEditAt: 1, compactions: 0 }] };
        }
        return {
          text: null, data: [{
            threadId: "mira", mode: "Implement", runningCommand: long, runningSince: 1_000, lastEditAt: 500, compactions: 2, extra: true,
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
      kind: "reported", mode: "Implement", runningCommand: long, runningSince: 1_000, lastEditAt: 500, compactions: 2,
    });
    assert.deepEqual(activity.get(WorkbenchThreadIdSchema.parse("rowan")), { kind: "unavailable", hostname: "far" });
    assert.deepEqual(activity.get(WorkbenchThreadIdSchema.parse("yuzu")), { kind: "unavailable", hostname: "far" });
    assert.deepEqual(signals.map(used => used === signal), [true, true, true]);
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
    const read = await remote.read({ threadId: WorkbenchThreadIdSchema.parse("parent"), cwd: "C:/here", title: "parent", projectId },
      [child("mira"), child("rowan")], new AbortController().signal);
    assert.deepEqual([...read.keys()], ["mira"]);
    assert.equal("runningCommands" in read.get(WorkbenchThreadIdSchema.parse("mira"))!, false);
  } finally {
    remote.dispose();
  }
});
