/*
 * No production exports. Protect that a parent keeps reading its remote children whatever version their daemons run.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkbenchSubagentRelationship } from "workbench-shared/types";
import { DaemonIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import WorkbenchRemoteSubagents from "./WorkbenchRemoteSubagents";

const far = DaemonIdSchema.parse("22222222-2222-4222-8222-222222222222");
const projectId = ProjectIdSchema.parse("project");
const child = (name: string): WorkbenchSubagentRelationship => ({
  threadId: WorkbenchThreadIdSchema.parse(name), parentThreadId: WorkbenchThreadIdSchema.parse("parent"), projectId, harness: "codex",
  cwd: "C:/far", name, title: name, profileId: "builder", profileName: "Builder", directSubagentIndex: 0, createdAt: 1, updatedAt: 1,
  location: { daemonId: far, hostname: "far", projectId, settledAt: null },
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
