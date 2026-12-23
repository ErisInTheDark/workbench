/*
 * No production exports. Tests protect halting a stopped or out-of-usage thread's subagents: which children stop and which stay,
 * idle children's own children halting, remote children stopping on their daemons, failures staying scoped, and the parent's notice.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchSubagentRelationship } from "workbench-shared/types";
import { DaemonIdSchema, ProjectIdSchema, WorkbenchThreadIdSchema, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { WorkbenchThreadLifecycle, WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import WorkbenchSubagentHalt from "./WorkbenchSubagentHalt";

const id = (value: string) => WorkbenchThreadIdSchema.parse(value);
const projectId = ProjectIdSchema.parse("project");
const turnId = "turn" as never;
const otherDaemon = DaemonIdSchema.parse("6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b");

const working: WorkbenchThreadLifecycle = { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working", turnId } };
const completed: WorkbenchThreadLifecycle = { kind: "completed", reason: "userCompleted", settled: false };
const settled: WorkbenchThreadLifecycle = { kind: "completed", reason: "userCompleted", settled: true };
const stopped: WorkbenchThreadLifecycle = { kind: "stopped", reason: "userMarkedStopped", settled: false };
const asking: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "pendingInput", requestKey: "key", settled: false, turnId };
const outOfUsage: WorkbenchThreadLifecycle = {
  kind: "needsAttention", reason: "providerFailed", settled: false, turnId, error: "limit", resumeAt: 1,
};

interface Child {
  name: string;
  lifecycle: WorkbenchThreadLifecycle;
  listening?: boolean;
  forwarded?: boolean;
  /** Its daemon's hostname, when it lives elsewhere. */
  daemon?: string;
  children?: Record<string, Child>;
}

function family(tree: Record<string, Child>, options: { remoteStops?: readonly string[]; failRemote?: boolean; failStop?: string } = {}) {
  const children = new Map<WorkbenchThreadId, WorkbenchSubagentRelationship[]>();
  const entries = new Map<WorkbenchThreadId, WorkbenchThreadSidebarEntry>();
  const listening = new Set<WorkbenchThreadId>();
  const visit = (parent: WorkbenchThreadId, branch: Record<string, Child>) => {
    for (const [key, child] of Object.entries(branch)) {
      const threadId = id(key);
      children.set(parent, [...children.get(parent) ?? [], {
        createdAt: 1, cwd: "/p", directSubagentIndex: 0, name: child.name, parentThreadId: parent, profileId: "p", profileName: "P",
        projectId, threadId, title: child.name, updatedAt: 1,
        ...child.daemon ? { location: { daemonId: otherDaemon, hostname: child.daemon, projectId, settledAt: null } } : {},
      }]);
      if (!child.daemon) entries.set(threadId, { entryKind: "subagent", threadId, lifecycle: child.lifecycle, forwarded: child.forwarded ?? false } as never);
      if (child.listening) listening.add(threadId);
      visit(threadId, child.children ?? {});
    }
  };
  visit(id("root"), tree);
  const stops: string[] = [];
  const remote: string[] = [];
  const notices = new Map<string, string>();
  const logged: string[] = [];
  const halt: WorkbenchSubagentHalt = new WorkbenchSubagentHalt({
    children: async parent => children.get(parent) ?? [],
    entry: async threadId => entries.get(threadId) ?? null,
    listening: threadId => listening.has(threadId),
    // Like the real stop, a stopped thread's own children halt with it.
    stop: async threadId => {
      if (threadId === options.failStop) throw new Error("stop failed");
      stops.push(threadId);
      await halt.haltChildren(threadId, "ancestorStopped");
    },
    haltRemote: async (_parent, records) => {
      if (options.failRemote) throw new Error("unreachable");
      remote.push(...records.map(record => record.threadId));
      return (options.remoteStops ?? []).map(id);
    },
    notify: async (threadId, text) => { notices.set(threadId, text); },
    log: entry => { logged.push(entry.subject ?? ""); },
  });
  return { halt, stops, remote, notices, logged };
}

test("a stopped thread stops its working, auto-resuming and listening children, leaving finished, asking, locked and settled ones", async () => {
  const f = family({
    busy: { name: "busy", lifecycle: working },
    limited: { name: "limited", lifecycle: outOfUsage },
    ears: { name: "ears", lifecycle: completed, listening: true },
    done: { name: "done", lifecycle: completed },
    question: { name: "question", lifecycle: asking, listening: true },
    locked: { name: "locked", lifecycle: working, forwarded: true },
    gone: { name: "gone", lifecycle: settled, listening: true },
    already: { name: "already", lifecycle: stopped, listening: true },
  });
  await f.halt.haltChildren(id("root"), "userStopped");
  assert.deepEqual(f.stops, ["busy", "limited", "ears"]);
  assert.equal(f.notices.get("root"),
    "Notice: The user stopped this thread, so Workbench stopped these subagents of this thread: busy, limited, ears. "
    + "They stay stopped until you message them; message them to get them moving again if required.");
});

test("working grandchildren stop under a stopped child and under an idle one, and each parent hears of its own", async () => {
  const f = family({
    lead: { name: "lead", lifecycle: working, children: { worker: { name: "worker", lifecycle: working } } },
    idle: { name: "idle", lifecycle: completed, children: { helper: { name: "helper", lifecycle: working } } },
  });
  await f.halt.haltChildren(id("root"), "outOfUsage");
  assert.deepEqual(f.stops, ["lead", "worker", "helper"]);
  assert.match(f.notices.get("root")!, /^Notice: This thread ran out of usage, so Workbench stopped these subagents of this thread: lead\. /u);
  assert.match(f.notices.get("lead")!, /A thread above this one stopped[\s\S]*: worker\. /u);
  assert.match(f.notices.get("idle")!, /: helper\. /u, "the idle child is the one that must message its stopped child");
});

test("remote children halt on their daemons, and only those they stopped are named", async () => {
  const f = family({
    near: { name: "near", lifecycle: working },
    far: { name: "far", lifecycle: working, daemon: "other" },
    quiet: { name: "quiet", lifecycle: completed, daemon: "other" },
  }, { remoteStops: ["far", "stranger"] });
  await f.halt.haltChildren(id("root"), "parentStopped");
  assert.deepEqual(f.remote, ["far", "quiet"]);
  assert.match(f.notices.get("root")!, /^Notice: Your parent stopped this thread, so Workbench stopped these subagents of this thread: near, far\. /u);
});

test("a child or daemon failing to halt never keeps the rest running or unnamed, and nothing stopped means no notice", async () => {
  const f = family({
    broken: { name: "broken", lifecycle: working },
    fine: { name: "fine", lifecycle: working },
    far: { name: "far", lifecycle: working, daemon: "other" },
  }, { failStop: "broken", failRemote: true });
  await f.halt.haltChildren(id("root"), "userStopped");
  assert.deepEqual(f.stops, ["fine"]);
  assert.deepEqual(f.logged, ["broken subagent halt", "root subagent halt"]);
  assert.match(f.notices.get("root")!, /: fine\. /u);

  const quiet = family({ done: { name: "done", lifecycle: completed } });
  await quiet.halt.haltChildren(id("root"), "userStopped");
  assert.equal(quiet.notices.size, 0);
});
