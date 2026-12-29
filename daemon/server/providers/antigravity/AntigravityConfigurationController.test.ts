/*
 * No production exports. Tests protect how often Workbench launches `agy usage`: every reader within t3code's 5 minute interval
 * shares one run, a failed run included, an account change or the interval's end reads again, and a missing runtime keeps nothing.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type AntigravitySessionHost from "./AntigravitySessionHost";
import AntigravityConfigurationController from "./AntigravityConfigurationController";

function harness(exitCode = 1) {
  let now = 0;
  const runs: string[][] = [];
  const runtime = { installed: true };
  const configuration = new AntigravityConfigurationController({
    sessions: {} as AntigravitySessionHost,
    resolveExecutable: () => {
      if (!runtime.installed) throw new Error("Antigravity is not installed.");
      return "agy";
    },
    prepareHome: async () => "/view",
    logRoot: "/logs",
    now: () => now,
    runCommand: async (_executable, command, args) => {
      runs.push([command, ...args]);
      return { exitCode, stdout: "", stderr: exitCode ? "Please sign in to view account usage" : "" };
    },
  });
  return { configuration, runs, runtime, advance: (ms: number) => { now += ms; } };
}

test("a read before the runtime is installed keeps nothing, so the first read after installing runs", async () => {
  const { configuration, runs, runtime } = harness();
  runtime.installed = false;
  await assert.rejects(configuration.readUsage(), /not installed/u);
  runtime.installed = true;
  await configuration.readUsage().catch(() => undefined);
  assert.equal(runs.length, 1);
});

test("readers within the interval share one agy usage run, a failed one included", async () => {
  const { configuration, runs, advance } = harness();
  await configuration.readUsage().catch(() => undefined);
  advance(15_000);
  await configuration.readUsage().catch(() => undefined);
  await configuration.accountLimits().catch(() => undefined);
  assert.equal(runs.length, 1);
  advance(5 * 60_000);
  await configuration.readUsage().catch(() => undefined);
  assert.equal(runs.length, 2);
});

test("an account change reads usage again at once", async () => {
  const { configuration, runs } = harness();
  await configuration.readUsage().catch(() => undefined);
  configuration.accountChanged();
  await configuration.readUsage().catch(() => undefined);
  assert.equal(runs.length, 2);
});
