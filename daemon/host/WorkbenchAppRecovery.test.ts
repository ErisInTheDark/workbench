/*
 * No production exports. Protect when the host relaunches a vanished app and when it must leave a quit app alone.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchServiceEndpoint } from "../../shared/http/workbench-service.ts";
import { plainProcessLog } from "../../shared/process/process-log.ts";
import WorkbenchAppRecovery, { RECOVERY_LAUNCH_LIMIT, RECOVERY_WINDOW_MS, type WorkbenchAppRecoveryOptions } from "./WorkbenchAppRecovery.ts";

const published: WorkbenchServiceEndpoint = {
  version: 1, instanceId: "11111111-1111-4111-8111-111111111111", pid: 4321,
  origin: "http://127.0.0.1:3002", token: "a".repeat(64),
};

function fixture(overrides: Partial<WorkbenchAppRecoveryOptions> = {}) {
  const state = { publication: published as WorkbenchServiceEndpoint | null, reachable: false, repair: false, now: 0, launches: 0, verifies: 0 };
  const logs: string[] = [];
  const recovery = new WorkbenchAppRecovery({
    readPublication: async () => state.publication,
    verify: async () => { state.verifies++; if (!state.reachable) throw new Error("unreachable"); },
    repairPending: async () => state.repair,
    launch: async () => { state.launches++; },
    now: () => state.now,
    log: entry => logs.push(plainProcessLog(entry)),
    ...overrides,
  });
  const lose = async () => { recovery.appSessionLost(); await recovery.idle(); };
  return { recovery, state, logs, lose };
}

test("a vanished app is relaunched once per loss", async () => {
  const f = fixture();
  await f.lose();
  assert.equal(f.state.launches, 1);
  assert.match(f.logs.join("\n"), /relaunching the tray/u);
});

test("a quit app, a reachable app and a repairing installation are left alone", async () => {
  const quit = fixture();
  quit.state.publication = null;
  await quit.lose();
  assert.equal(quit.state.launches, 0);
  assert.deepEqual(quit.logs, []);

  const alive = fixture();
  alive.state.reachable = true;
  await alive.lose();
  assert.equal(alive.state.launches, 0);

  const repairing = fixture();
  repairing.state.repair = true;
  await repairing.lose();
  assert.equal(repairing.state.launches, 0);
  assert.equal(repairing.state.verifies, 0);
});

test("relaunches stop at the crash-loop cap until its window passes", async () => {
  const f = fixture();
  for (let attempt = 0; attempt <= RECOVERY_LAUNCH_LIMIT; attempt++) await f.lose();
  assert.equal(f.state.launches, RECOVERY_LAUNCH_LIMIT);
  assert.match(f.logs.at(-1)!, /gave up/u);
  f.state.now = RECOVERY_WINDOW_MS;
  await f.lose();
  assert.equal(f.state.launches, RECOVERY_LAUNCH_LIMIT + 1);
});

test("losses during a check fold into one more check", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  const f = fixture({
    verify: async () => {
      f.state.verifies++;
      if (first) { first = false; await held; }
      throw new Error("unreachable");
    },
  });
  f.recovery.appSessionLost();
  f.recovery.appSessionLost();
  f.recovery.appSessionLost();
  release();
  await f.recovery.idle();
  assert.equal(f.state.verifies, 2);
  assert.equal(f.state.launches, 2);
});

test("a host that cannot start the tray reports it instead of launching", async () => {
  const f = fixture({ launch: null });
  await f.lose();
  assert.match(f.logs.join("\n"), /cannot start the tray/u);
});
