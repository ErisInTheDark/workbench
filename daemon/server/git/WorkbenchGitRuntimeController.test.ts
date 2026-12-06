/* No exports. Protect the machine Git status: one upgrade at a time, reported while it runs, and its outcome always reaches Settings. */
import assert from "node:assert/strict";
import { test } from "node:test";

import WorkbenchGitRuntimeController from "./WorkbenchGitRuntimeController";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function controller(options: { platform?: NodeJS.Platform; winget?: boolean } = {}) {
  let installed = "git version 2.47.1.windows.1";
  const upgrades: Array<ReturnType<typeof deferred>> = [];
  const runtime = new WorkbenchGitRuntimeController({
    platform: options.platform ?? "win32",
    probeGit: async () => installed,
    probeWinget: async () => options.winget ?? true,
    runUpgrade: async () => {
      const upgrade = deferred();
      upgrades.push(upgrade);
      await upgrade.promise;
    },
    log: () => {},
  });
  const changes: string[] = [];
  runtime.subscribe(() => changes.push(runtime.read()?.state ?? "none"));
  return { runtime, upgrades, changes, install: (version: string) => { installed = `git version ${version}`; } };
}

async function settled(changes: string[], count: number) {
  while (changes.length < count) await new Promise(resolve => setImmediate(resolve));
}

test("an outdated Git upgrades once however often it is asked, and the new version clears it", async () => {
  const { runtime, upgrades, changes, install } = controller();
  assert.deepEqual(await runtime.recheck(), { state: "outdated", version: "2.47.1.windows.1", platform: "win32", upgrade: "winget" });

  assert.equal((await runtime.startUpgrade()).state, "upgrading");
  assert.equal((await runtime.startUpgrade()).state, "upgrading");
  assert.equal((await runtime.recheck()).state, "upgrading");
  assert.equal(upgrades.length, 1);

  install("2.56.1.windows.2");
  upgrades[0]!.resolve();
  await settled(changes, 3);
  assert.deepEqual(runtime.read(), { state: "ready", version: "2.56.1.windows.2" });
  assert.deepEqual(changes, ["outdated", "upgrading", "ready"]);
});

test("a failed upgrade reports why and can be retried", async () => {
  const { runtime, upgrades, changes } = controller();
  await runtime.recheck();
  await runtime.startUpgrade();
  upgrades[0]!.reject(new Error("winget could not upgrade Git: the administrator prompt was declined."));
  await settled(changes, 3);
  assert.deepEqual(runtime.read(), {
    state: "failed", version: "2.47.1.windows.1", platform: "win32", upgrade: "winget",
    error: "winget could not upgrade Git: the administrator prompt was declined.",
  });
  assert.equal((await runtime.startUpgrade()).state, "upgrading");
  assert.equal(upgrades.length, 2);
});

test("machines Workbench cannot upgrade report outdated Git without offering an upgrade", async () => {
  for (const options of [{ platform: "linux" as const }, { platform: "win32" as const, winget: false }]) {
    const { runtime } = controller(options);
    const status = await runtime.recheck();
    assert.equal(status.state === "outdated" ? status.upgrade : status.state, null);
    await assert.rejects(runtime.startUpgrade(), /cannot upgrade Git/u);
  }
});
