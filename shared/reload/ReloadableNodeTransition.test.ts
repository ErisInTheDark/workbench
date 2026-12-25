/*
 * No exports. Controlled deadlines prove force-drain and phase fencing without wall-clock timers.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import ReloadableNodeTransition from "./ReloadableNodeTransition";
import { formatProcessLog } from "../process/process-log";
import { stripTerminalStyle } from "../process/terminal-style";

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

test("failed lifecycle steps log phase and nested cause without changing the thrown error", async () => {
  const logs: string[] = [];
  const deadline = signal();
  const transition = new ReloadableNodeTransition(
    { cancel() {}, expired: deadline.promise }, 30_000, () => "", entry => logs.push(formatProcessLog(entry)),
  );
  const failure = new Error("service failed", { cause: new Error("spawn denied") });
  try {
    await assert.rejects(transition.step("harness:fixture: resume", () => { throw failure; }), error => error === failure);
    assert.equal(logs.length, 1);
    for (const detail of ["harness:fixture", "resume", "service failed", "spawn denied"]) {
      assert.ok(logs[0]!.includes(detail));
    }
  } finally { transition.finish(); }
});

test("one grace budget forces every remaining wait without cancelling the transition", async () => {
  const deadline = signal();
  const pending = signal();
  const entered = signal();
  const forced: string[] = [];
  const transition = new ReloadableNodeTransition(
    { cancel: () => undefined, expired: deadline.promise }, 30_000, () => "pending read", () => undefined,
  );
  const first = transition.drain("first drain", async () => { entered.resolve(); await pending.promise; }, () => { forced.push("first"); });
  await entered.promise;
  deadline.resolve();
  await first;
  await transition.drain("second drain", async () => { assert.fail("an expired grace must not start another wait"); }, () => { forced.push("second"); });
  assert.deepEqual(forced, ["first", "second"]);
  assert.equal(await transition.step("candidate", () => "ready"), "ready");
  pending.resolve();
  transition.finish();
});

test("failed diagnostics cannot prevent forced retirement", async () => {
  const deadline = signal();
  const pending = signal();
  let forced = false;
  const transition = new ReloadableNodeTransition(
    { cancel: () => undefined, expired: deadline.promise }, 30_000,
    () => { throw new Error("diagnostic owner failed"); }, () => undefined,
  );
  const draining = transition.drain("drain", () => pending.promise, () => { forced = true; });
  deadline.resolve();
  await draining;
  assert.equal(forced, true);
  pending.resolve();
  transition.finish();
});

test("finishing logs one timeline of slow steps with their reported sub-phases, forced drains included", async () => {
  let now = 0;
  const logs: string[] = [];
  const deadline = signal();
  const pending = signal();
  const transition = new ReloadableNodeTransition(
    { cancel() {}, expired: deadline.promise }, 30_000, () => "", (entry) => { logs.push(formatProcessLog(entry)); }, () => now,
  );
  await transition.step("load graph", () => { now += 7_000; });
  await transition.step("server:core: detach", () => { now += 20; });
  const draining = transition.drain("feature graph: drain", () => pending.promise, () => undefined);
  now += 30_000;
  deadline.resolve();
  await draining;
  await transition.step("server:database: start", (report) => {
    now += 400;
    report("worker");
    now += 41_000;
    report("readers");
    now += 60;
    report("thread identities");
    now += 6_700;
  });
  pending.resolve();
  logs.length = 0;
  transition.finish();
  transition.finish();
  assert.deepEqual(logs.map(line => stripTerminalStyle(line)), [
    " RELOAD timeline ok in 85.2s (load graph 7.0s; feature graph: drain 30.0s forced; server:database: start 48.2s [worker 41.0s, thread identities 6.7s])",
  ]);
});

test("a failed reload still logs its timeline as failed", async () => {
  const logs: string[] = [];
  const transition = new ReloadableNodeTransition(
    { cancel() {}, expired: new Promise(() => undefined) }, 30_000, () => "", (entry) => { logs.push(formatProcessLog(entry)); }, () => 0,
  );
  transition.finish({ failed: true });
  assert.deepEqual(logs.map(line => stripTerminalStyle(line)), [" RELOAD timeline failed in 0ms"]);
});

test("a finished phase reporter cannot replace the current blocked operation", async () => {
  const deadline = signal();
  const pending = signal();
  const logs: string[] = [];
  let retiredReport!: (phase: string) => void;
  const transition = new ReloadableNodeTransition(
    { cancel: () => undefined, expired: deadline.promise }, 30_000, () => "", (entry) => { logs.push(formatProcessLog(entry)); },
  );
  await transition.step("previous", (report) => { retiredReport = report; });
  const starting = transition.step("current", async (report) => {
    report("database readiness");
    retiredReport("retired dependency");
    await pending.promise;
  });
  deadline.resolve();
  await deadline.promise;
  assert.ok(logs.some((message) => message.includes("database readiness")));
  assert.ok(logs.every((message) => !message.includes("retired dependency")));
  pending.resolve();
  await starting;
  transition.finish();
});
