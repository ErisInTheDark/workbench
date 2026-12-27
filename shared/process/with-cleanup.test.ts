/* No exports. Tests protect that cleanup always runs and its failure never hides the work's own outcome. */
import assert from "node:assert/strict";
import test from "node:test";
import { withCleanup } from "./with-cleanup.mjs";

const fail = (message: string) => async () => { throw new Error(message); };

test("work succeeds and cleanup succeeds: the work's result", async () => {
  let failed: boolean | null = null;
  assert.equal(await withCleanup(async () => 7, async workFailed => { failed = workFailed; }, "cleanup failed"), 7);
  assert.equal(failed, false);
});

test("work succeeds and cleanup fails: the cleanup failure", async () => {
  await assert.rejects(withCleanup(async () => 7, fail("close"), "cleanup failed"), { message: "close" });
});

test("work fails and cleanup succeeds: the work failure", async () => {
  let failed: boolean | null = null;
  await assert.rejects(withCleanup(fail("work"), async workFailed => { failed = workFailed; }, "cleanup failed"), { message: "work" });
  assert.equal(failed, true);
});

test("work fails and cleanup fails: both, the work failure first and as cause", async () => {
  await assert.rejects(withCleanup(fail("work"), fail("close"), "cleanup failed"), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, "cleanup failed");
    assert.deepEqual(error.errors.map((item: Error) => item.message), ["work", "close"]);
    assert.equal((error.cause as Error).message, "work");
    return true;
  });
});
