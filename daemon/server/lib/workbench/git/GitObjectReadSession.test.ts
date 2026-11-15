/*
 * No production exports. Regression wards cover detached queue work, cross-operation reuse of found objects, and billing
 * reads to the operation that made them.
 */
import assert from "node:assert/strict";
import test from "node:test";

import operationUsage from "../../operation-usage";
import GitObjectReadSession from "./GitObjectReadSession";
import GitObjectStore from "./GitObjectStore";

test("work resumed after its starting operation closed reads only through a detached scope", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let inherited!: Promise<unknown>;
  let detached!: Promise<unknown>;
  await GitObjectReadSession.run(async () => {
    inherited = gate.then(async () => await GitObjectReadSession.read(process.cwd(), ["HEAD"], "info"));
    detached = gate.then(async () => await GitObjectReadSession.detached(async () => (
      await GitObjectReadSession.read(process.cwd(), ["HEAD"], "info")
    )));
  });
  release();
  await assert.rejects(inherited, /read scope is closed/u);
  const [head] = await detached as Awaited<ReturnType<typeof GitObjectReadSession.read>>;
  assert.equal(head?.type, "commit");
});

test("object reads bill the tracked operation that made them, and remembered objects bill nothing", async () => {
  const [head] = await GitObjectReadSession.read(process.cwd(), ["HEAD"], "info");
  const commit = head!.objectId;
  const { usage, completion } = operationUsage.track("reads", async () => {
    await GitObjectReadSession.read(process.cwd(), [`${commit}^{tree}`], "info");
    await GitObjectReadSession.read(process.cwd(), [commit], "info");
    await GitObjectReadSession.read(process.cwd(), [commit], "info");
  });
  await completion;
  assert.equal(usage.objects.count, 2);
});

test("a commit found by full id is read from the store once across operations, while names keep reaching it", async (context) => {
  const root = process.cwd();
  const [head] = await GitObjectReadSession.run(async () => await GitObjectReadSession.read(root, ["HEAD"], "info"));
  assert.equal(head?.type, "commit");
  const commit = head!.objectId;
  const [first] = await GitObjectReadSession.run(async () => await GitObjectReadSession.read(root, [commit]));
  const read = context.mock.method(GitObjectStore.prototype, "read");
  const [again] = await GitObjectReadSession.run(async () => await GitObjectReadSession.read(root, [commit]));
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(again?.contents, first?.contents);
  await GitObjectReadSession.run(async () => await GitObjectReadSession.read(root, ["HEAD"], "info"));
  assert.equal(read.mock.callCount(), 1);
});
