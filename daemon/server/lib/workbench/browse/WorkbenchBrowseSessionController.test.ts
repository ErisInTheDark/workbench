/*
 * No production exports. Node tests protect bounded non-destructive Browse session observation, aggregate listing, the
 * per-thread open limit and settled-thread cleanup.
 */
import assert from "node:assert/strict";
import test from "node:test";

import WorkbenchBrowseSessionController from "./WorkbenchBrowseSessionController.ts";
import type { WorkbenchBrowseSessionRecord } from "./WorkbenchBrowseSessionRegistry.ts";
import type { BrowseJsonValue } from "./actions/session-actions.ts";

const record: WorkbenchBrowseSessionRecord = {
  cwd: "C:/projects/alpha",
  lastActionAt: "2026-08-15T00:00:00.000Z",
  mode: "headless",
  name: "research",
  projectId: "alpha",
  projectRootPath: "C:/projects/alpha",
  threadId: "thread-1",
};

function createHarness(inspectStatus: (session: string, timeoutMs: number, signal?: AbortSignal) => Promise<BrowseJsonValue>) {
  const inspectCalls: Array<{ session: string; timeoutMs: number }> = [];
  let commandStatusCalls = 0;
  const runtime = {
    inspectStatus: async (session: string, timeoutMs: number, signal?: AbortSignal) => {
      inspectCalls.push({ session, timeoutMs });
      return await inspectStatus(session, timeoutMs, signal);
    },
    isRunning: async () => true,
    listRuntimeSessionNames: async () => ["research"],
    readRuntimePid: async () => 777,
    resolveExecutionContext: async () => ({
      cwd: "C:/projects/alpha",
      owningRootPath: "C:/projects/alpha",
      projectId: "alpha",
      projectRootPath: "C:/projects/alpha",
      workspaceRoots: [{ id: "alpha", name: "alpha", rootPath: "C:/projects/alpha" }],
      workspaceRootPaths: ["C:/projects/alpha"],
    }),
    status: async () => {
      commandStatusCalls += 1;
      throw new Error("command-owned status must not be used for listing");
    },
    stop: async () => ({ stopped: true }),
  };
  const registry = {
    forget: async () => undefined,
    list: async () => [record],
    listByProjectId: async () => [record],
    listByThreadId: async () => [record],
    listOwnedThreadIds: async () => ["thread-1"],
    remember: async () => undefined,
  };
  const controller = new WorkbenchBrowseSessionController({
    profileStore: { forgetPersistentSession: async () => null },
    registry,
    runtime,
  });
  return {
    controller,
    get commandStatusCalls() { return commandStatusCalls; },
    inspectCalls,
  };
}

/** A catalogue and runtime held in memory: `running` names live daemons, `stopped` records each stop. */
function createCatalogue(records: Array<Pick<WorkbenchBrowseSessionRecord, "name" | "threadId">>, running: Iterable<string>) {
  const rows = new Map(records.map(row => [row.name, { ...record, ...row }]));
  const live = new Set(running);
  const stopped: string[] = [];
  const controller = new WorkbenchBrowseSessionController({
    profileStore: { forgetPersistentSession: async () => null },
    registry: {
      forget: async (name: string) => { rows.delete(name); },
      list: async () => [...rows.values()],
      listByProjectId: async () => [...rows.values()],
      listByThreadId: async (threadId: string) => [...rows.values()].filter(row => row.threadId === threadId),
      listOwnedThreadIds: async () => [...new Set([...rows.values()].flatMap(row => row.threadId ? [row.threadId] : []))],
      remember: async (input: Omit<WorkbenchBrowseSessionRecord, "lastActionAt">) => { rows.set(input.name, { ...record, ...input }); },
    },
    runtime: {
      inspectStatus: async () => null,
      isRunning: async (name: string) => live.has(name),
      listRuntimeSessionNames: async () => [],
      readRuntimePid: async () => null,
      resolveExecutionContext: async () => { throw new Error("unexpected project resolution"); },
      stop: async (name: string) => {
        stopped.push(name);
        return { stopped: live.delete(name) };
      },
    },
  });
  return { controller, rows, stopped };
}

function opening(name: string, threadId = "thread-1") {
  return { cwd: null, mode: null, name, projectId: null, projectRootPath: null, threadId };
}

test("opening another session warns about the thread's open ones and registers before the open runs", async () => {
  const { controller, rows } = createCatalogue([{ name: "font", threadId: "thread-1" }], ["font"]);
  const admission = await controller.admitOpen(opening("font2"));
  assert.equal(admission.admitted, true);
  assert.match(admission.admitted ? admission.warning ?? "" : "", /font are still open/u);
  assert.equal(rows.get("font2")?.threadId, "thread-1");
});

test("a thread at its limit cannot open another session until it stops one", async () => {
  const { controller, rows } = createCatalogue(
    ["a", "b", "c"].map(name => ({ name, threadId: "thread-1" })),
    ["a", "b", "c"],
  );
  const refused = await controller.admitOpen(opening("d"));
  assert.equal(refused.admitted, false);
  assert.match(refused.admitted ? "" : refused.error, /already has 3 open sessions \(a, b, c\)/u);
  assert.equal(rows.has("d"), false);
});

test("navigating a running session, vis checks and other threads' sessions never count or warn", async () => {
  const { controller } = createCatalogue([
    { name: "a", threadId: "thread-1" }, { name: "b", threadId: "thread-1" }, { name: "c", threadId: "thread-1" },
    { name: "vis-12345678", threadId: "thread-1" }, { name: "theirs", threadId: "thread-2" },
  ], ["a", "b", "c", "vis-12345678", "theirs"]);
  assert.deepEqual(await controller.admitOpen(opening("a")), { admitted: true, warning: null });
  assert.deepEqual(await controller.admitOpen(opening("vis-87654321")), { admitted: true, warning: null });
  const other = await controller.admitOpen(opening("mine", "thread-2"));
  assert.match(other.admitted ? other.warning ?? "" : "", /sessions theirs are/u);
});

test("recorded sessions that no longer serve are retired instead of counted", async () => {
  const { controller, rows, stopped } = createCatalogue(
    ["a", "b", "c"].map(name => ({ name, threadId: "thread-1" })),
    ["a"],
  );
  const admission = await controller.admitOpen(opening("d"));
  assert.equal(admission.admitted, true);
  assert.deepEqual(stopped, ["b", "c"]);
  assert.deepEqual([...rows.keys()].sort(), ["a", "d"]);
});

test("a settled thread loses every session it owns, vis checks included, and nobody else's", async () => {
  const { controller, rows, stopped } = createCatalogue([
    { name: "a", threadId: "thread-1" }, { name: "vis-12345678", threadId: "thread-1" }, { name: "theirs", threadId: "thread-2" },
  ], ["a", "vis-12345678", "theirs"]);
  await controller.stopSettledThreadSessions(async threadId => threadId === "thread-1" ? true : threadId === "thread-2" ? null : false);
  assert.deepEqual(stopped, ["a", "vis-12345678"]);
  assert.deepEqual([...rows.keys()], ["theirs"]);
});

test("session listing uses observational status and clamps its probe to one second", async () => {
  const harness = createHarness(async () => ({ browserConnected: true, initialized: true, pid: 123 }));

  const response = await harness.controller.listSessions({ projectId: "alpha", timeoutMs: 5_000 });

  assert.deepEqual(harness.inspectCalls, [{ session: "research", timeoutMs: 1_000 }]);
  assert.equal(harness.commandStatusCalls, 0);
  assert.equal(response.sessions[0]?.state, "running");
});

test("session listing honors a smaller caller probe budget", async () => {
  const harness = createHarness(async () => null);

  await harness.controller.listSessions({ projectId: "alpha", timeoutMs: 250 });

  assert.deepEqual(harness.inspectCalls, [{ session: "research", timeoutMs: 250 }]);
});

test("a failed observational probe becomes one session error and preserves PID fallback", async () => {
  const harness = createHarness(async () => { throw new Error("daemon observation timed out"); });

  const response = await harness.controller.listSessions({ projectId: "alpha" });

  assert.equal(response.sessions.length, 1);
  assert.equal(response.sessions[0]?.pid, 777);
  assert.equal(response.sessions[0]?.state, "stale");
  assert.match(response.sessions[0]?.statusError ?? "", /observation timed out/u);
  assert.equal(harness.commandStatusCalls, 0);
});
