/* No production exports. Protect route supersession, partial reads and quiet retries. */
import assert from "node:assert/strict";
import test from "node:test";
import {
  createHomeRoute, createLogicalProjectRoute,
} from "workbench-shared/workbench/navigation/workbench-route";
import WorkbenchNavigationController from "./WorkbenchNavigationController";

const projectId = "00000000-0000-4000-8000-000000000001";

test("pending facts render progress, then the same route can become ready without an error latch", async () => {
  let available = false;
  const route = createLogicalProjectRoute(projectId);
  const navigation = new WorkbenchNavigationController(route, {
    load: async () => available ? { ok: true } : { ok: false, pending: true },
  });
  await navigation.applyRoute(route);
  assert.equal(navigation.getSnapshot().phase, "loading");
  assert.equal(navigation.getSnapshot().error, null);
  available = true;
  await navigation.applyRoute(route);
  assert.equal(navigation.getSnapshot().phase, "ready");
  navigation.dispose();
});

test("retrying a failed route as sources change publishes nothing until its outcome changes", async () => {
  let result: { ok: boolean; error?: string } = { ok: false, error: "The thread does not belong to the linked project." };
  const route = createLogicalProjectRoute(projectId);
  const navigation = new WorkbenchNavigationController(route, { load: async () => result });
  await navigation.applyRoute(route);
  const failed = navigation.getSnapshot();
  let published = 0;
  navigation.subscribe(() => { published += 1; });
  await navigation.applyRoute(route);
  await navigation.applyRoute(route);
  assert.equal(published, 0);
  assert.equal(navigation.getSnapshot(), failed);
  result = { ok: true };
  await navigation.applyRoute(route);
  assert.equal(published, 1);
  assert.equal(navigation.getSnapshot().phase, "ready");
  navigation.dispose();
});

test("a superseded route is cancelled and its late failure cannot replace a newer view", async () => {
  const pending = Promise.withResolvers<{ ok: false; error: string }>();
  const first = Promise.withResolvers<AbortSignal>();
  const navigation = new WorkbenchNavigationController(createHomeRoute(), {
    load: async (route, context) => {
      if (route.view === "home") { first.resolve(context.signal); return pending.promise; }
      return { ok: true };
    },
  });
  const old = navigation.applyRoute(createHomeRoute());
  const next = createLogicalProjectRoute(projectId);
  await navigation.applyRoute(next);
  assert.ok((await first.promise).aborted);
  pending.resolve({ ok: false, error: "old source unavailable" });
  await old;
  assert.equal(navigation.getSnapshot().route, next);
  assert.equal(navigation.getSnapshot().error, null);
  navigation.dispose();
});
