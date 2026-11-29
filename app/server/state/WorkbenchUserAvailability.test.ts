/*
 * No exports. Tests protect that availability subscribers (daemon presence resends, browser observations) wake only when away flips.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import WorkbenchTemporaryDirectory from "../../../shared/WorkbenchTemporaryDirectory";

import WorkbenchAppStateRepository from "./WorkbenchAppStateRepository.ts";
import WorkbenchBrowserStateRegistry from "./WorkbenchBrowserStateRegistry.ts";
import WorkbenchUserAvailability from "./WorkbenchUserAvailability.ts";

test("availability subscribers wake only when away flips", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-user-availability-");
  const shared = new WorkbenchAppStateRepository({ databasePath: path.join(temporary.path, "app-state.sqlite3") });
  await shared.start();
  const registry = new WorkbenchBrowserStateRegistry(shared);
  registry.start();
  context.after(async () => {
    await registry.close();
    await shared.close();
    await temporary.dispose();
  });
  const availability = new WorkbenchUserAvailability(registry);
  let wakes = 0;
  const stop = availability.subscribe(() => { wakes++; });

  await registry.mutate({ action: "put", record: { kind: "globalPreference", preference: { key: "theme", value: "winter" } } });
  assert.equal(wakes, 0, "unrelated shared writes must not resend presence");
  await availability.setAway(true);
  assert.equal(wakes, 1);
  await availability.setAway(true);
  assert.equal(wakes, 1, "rewriting the same value is not a change");
  await availability.setAway(false);
  assert.equal(wakes, 2);

  stop();
  await availability.setAway(true);
  assert.equal(wakes, 2);
});
