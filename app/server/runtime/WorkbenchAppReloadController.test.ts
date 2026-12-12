/*
 * No production exports. Tests protect response-first reload, native process-restart admission and live dependency installs.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { InstallationRepairJournal } from "workbench-shared/workbench/installation-update";

import WorkbenchAppReloadController from "./WorkbenchAppReloadController.ts";

test("starts an ordinary reload only after its admission is acknowledged", async () => {
  const events: string[] = [];
  const scheduled: Array<() => void> = [];
  const dirt = {
    beginReload: (scopes: readonly string[]) => events.push(`begin:${scopes.join(",")}`),
    completeReload: (scopes: readonly string[]) => events.push(`complete:${scopes.join(",")}`),
    failReload: () => events.push("fail"),
  };
  const controller = new WorkbenchAppReloadController({
    dirt: dirt as never,
    execute: async (scopes) => { events.push(`execute:${scopes.join(",")}`); return scopes; },
    now: () => 10,
    processScope: "client:process",
    schedule: (callback) => scheduled.push(callback),
  });
  const admission = controller.admit(["client:http"]);
  assert.equal(admission.response.state, "running");
  assert.equal(events.length, 0);
  const completion = admission.start();
  assert.equal(events.length, 0);
  scheduled.shift()?.();
  await completion;
  assert.deepEqual(events, ["begin:client:http", "execute:client:http", "complete:client:http"]);
});

test("keeps process restart exclusive and cancellable before acknowledgement", async () => {
  const events: string[] = [];
  const scheduled: Array<() => void> = [];
  const controller = new WorkbenchAppReloadController({
    dirt: {
      beginReload: () => { throw new Error("process restart must not mutate the outgoing dirt owner"); },
    } as never,
    execute: async () => { throw new Error("process restart must not enter the node reload graph"); },
    now: () => 20,
    processScope: "client:process",
    schedule: (callback) => scheduled.push(callback),
  });
  assert.throws(
    () => controller.admit(["client:process", "client:http"], () => {}),
    /must be requested by itself/u,
  );
  assert.throws(
    () => controller.admit(["client:process"]),
    /desktop tray/u,
  );

  const cancelled = controller.admit(["client:process"], () => {
    events.push("restart");
  });
  cancelled.cancel();
  await assert.rejects(cancelled.start(), /no longer active/u);
  assert.equal(events.length, 0);

  const admission = controller.admit(["client:process"], () => {
    events.push("restart");
  });
  assert.deepEqual(admission.response, {
    appliedScopes: [],
    completedAt: 20,
    error: null,
    ok: true,
    queuedScopes: ["client:process"],
    requestedScopes: ["client:process"],
    startedAt: 20,
    state: "succeeded",
  });
  const completion = admission.start();
  assert.equal(events.length, 0);
  scheduled.shift()?.();
  await completion;
  assert.deepEqual(events, ["restart"]);
});

test("a resumed reload owner reports failed replacement and accepts another batch", async () => {
  const events: string[] = [];
  let attempts = 0;
  const controller = new WorkbenchAppReloadController({
    dirt: {
      beginReload: () => events.push("begin"),
      completeReload: () => events.push("complete"),
      failReload: () => events.push("fail"),
    } as never,
    execute: async (scopes) => {
      if (++attempts === 1) {
        controller.detachForReload();
        controller.resumeAfterFailedReload();
        throw new Error("candidate rejected");
      }
      return scopes;
    },
    schedule: (callback) => callback(),
  });
  await assert.rejects(controller.admit(["client:http"]).start(), /candidate rejected/u);
  await controller.admit(["client:http"]).start();
  assert.deepEqual(events, ["begin", "fail", "begin", "complete"]);
});

const journal = (phase: InstallationRepairJournal["phase"]): InstallationRepairJournal => ({
  version: 1, id: "3a343847-c6cf-4c35-97f0-71873090a8da", phase, fromSha: null, toSha: "b".repeat(40),
  logPath: "/repo/.workbench/logs/update.log", lastError: phase === "done" ? null : "vp failed", createdAt: 1, updatedAt: 1, failure: null,
});

test("install persists its journal, then installs beside the running app without restarting it", async () => {
  const events: string[] = [];
  const controller = new WorkbenchAppReloadController({
    dirt: {} as never, execute: async () => [],
    repositoryRootPath: "/repo",
    prepareInstall: async fromSha => { events.push(`journal:${fromSha}`); },
    runInstall: async () => { events.push("install"); return journal("done"); },
    schedule: callback => callback(),
  });
  assert.throws(() => controller.admit(["client:install", "client:http"], () => {}), /by itself/u);
  const admission = controller.admit(["client:install"], () => { events.push("restart"); }, { installFromSha: "a".repeat(40) });
  assert.equal(admission.response.state, "running");
  assert.deepEqual(events, []);
  await admission.start();
  assert.deepEqual(events, [`journal:${"a".repeat(40)}`, "install"]);
});

test("a failed preparation or an unfinished install fails the admission and never restarts", async () => {
  for (const fails of ["prepare", "stranded", "installing"] as const) {
    let installed = false;
    const controller = new WorkbenchAppReloadController({
      dirt: {} as never, execute: async () => [], repositoryRootPath: "/repo",
      prepareInstall: async () => { if (fails === "prepare") throw new Error("journal failed"); },
      runInstall: async () => { installed = true; return journal(fails === "prepare" ? "done" : fails); },
      schedule: callback => callback(),
    });
    await assert.rejects(controller.admit(["client:install"], () => assert.fail("installs never restart")).start(), /failed|did not finish/u);
    assert.equal(installed, fails !== "prepare");
  }
});

test("install owns reload admission until the install completes", async () => {
  let release!: () => void;
  let installing!: () => void;
  const finished = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { installing = resolve; });
  const controller = new WorkbenchAppReloadController({
    dirt: {} as never, execute: async () => [], repositoryRootPath: "/repo",
    prepareInstall: async () => {},
    runInstall: async () => { installing(); await finished; return journal("done"); },
    schedule: callback => callback(),
  });
  const completion = controller.admit(["client:install"]).start();
  await entered;
  assert.throws(() => controller.admit(["client:http"]), /already active/u);
  release();
  await completion;
});
