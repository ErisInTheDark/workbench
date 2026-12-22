/* Exports: none. Tests that Workbench run tokens prove only their own thread's live run. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { issueWorkbenchRunToken, isWorkbenchRunToken } from "./workbench-run-tokens";

test("a run token proves its own thread's run only while that run is live", () => {
  const run = issueWorkbenchRunToken("thread-a");
  assert.equal(isWorkbenchRunToken(run.token, "thread-a"), true);
  assert.equal(isWorkbenchRunToken(run.token, "thread-b"), false, "another thread cannot borrow it");
  assert.equal(isWorkbenchRunToken("", "thread-a"), false);
  assert.equal(isWorkbenchRunToken(null, "thread-a"), false);
  run.release();
  assert.equal(isWorkbenchRunToken(run.token, "thread-a"), false, "a leaked token dies with its run");
});
