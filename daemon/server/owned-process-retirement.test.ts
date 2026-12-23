/* No production exports. Protect owned-process retirement against killing processes that reused a recorded pid. */
import assert from "node:assert/strict";
import test from "node:test";
import { readLinuxProcessStartedAt, retireProcessTreeStartedBy } from "./owned-process-retirement";

function windowsProcessStartedAt(startedAt: number | null) {
  const retired: number[] = [];
  return {
    retired,
    options: {
      platform: "win32" as const,
      runPowerShell: async () => startedAt === null ? "" : `${startedAt}\r\n`,
      retireTree: async (pid: number) => { retired.push(pid); },
    },
  };
}

test("a recorded pid whose process started by the time it was recorded is retired", async () => {
  const { retired, options } = windowsProcessStartedAt(1_000);
  assert.equal(await retireProcessTreeStartedBy(123, 5_000, options), true);
  assert.deepEqual(retired, [123]);
});

test("a reused pid whose process started after it was recorded, or a gone process, is left alone", async () => {
  for (const startedAt of [60_000, null]) {
    const { retired, options } = windowsProcessStartedAt(startedAt);
    assert.equal(await retireProcessTreeStartedBy(123, 5_000, options), false);
    assert.deepEqual(retired, []);
  }
});

test("Linux process start comes from procfs ticks after boot, past a comm containing spaces and parentheses", () => {
  const stat = "1234 (node (x) y) S 1 1234 1234 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 11 0 5000 1000";
  assert.equal(readLinuxProcessStartedAt(stat, "cpu 1 2 3\nbtime 1700000000\nprocesses 9"), (1_700_000_000 + 50) * 1_000);
  assert.equal(readLinuxProcessStartedAt(stat, "cpu 1 2 3"), null);
});
