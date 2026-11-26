/*
 * Exports: none. Tests protect that worktree preparation finishes under each worktree's own lease before its caller's, that
 * every write lease reports its worktrees inside the lease before its operation, and, failed ones included, once it ends,
 * while reads report none.
 */
import assert from "node:assert/strict";
import test from "node:test";
import WorkbenchThreadTransitionCoordinator from "../turn/WorkbenchThreadTransitionCoordinator";
import { createWorktreeGitTransitions } from "./worktree-git-transitions";

test("preparation waits for a worktree's current holder and finishes before the caller's lease", async () => {
  const coordinator = new WorkbenchThreadTransitionCoordinator();
  const events: string[] = [];
  const plain = createWorktreeGitTransitions(coordinator, "linux");
  const prepared = createWorktreeGitTransitions(coordinator, "linux", {
    prepare: async (worktreePath, exclusive) => { await exclusive(async () => { events.push(`prepare ${worktreePath}`); }); },
  });
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = plain.run("/work/a", async () => { entered(); await gate; events.push("held"); });
  await started;
  const caller = prepared.runMany(["/work/a", "/work/b", "/work/a"], async () => { events.push("caller"); });
  for (let hop = 0; hop < 20; hop++) await Promise.resolve();
  assert.deepEqual(events, [], "preparation takes the worktree's own lease, so it waits for the holder");
  release();
  await Promise.all([held, caller]);
  assert.deepEqual(events, ["held", "prepare /work/a", "prepare /work/b", "caller"]);
});

test("every write lease reports its worktrees after it ends, even when it fails; reads report none", async () => {
  const events: string[] = [];
  const transitions = createWorktreeGitTransitions(new WorkbenchThreadTransitionCoordinator(), "linux", {
    afterWrite: worktreePath => { events.push(`after ${worktreePath}`); },
  });
  await transitions.read("/work/a", async () => { events.push("read"); });
  await transitions.readMany(["/work/a"], async () => { events.push("read many"); });
  await transitions.run("/work/a", async () => { events.push("write"); });
  await assert.rejects(transitions.runMany(["/work/b", "/work/c", "/work/b"], async () => {
    events.push("write many");
    throw new Error("failed write");
  }), /failed write/u);
  assert.deepEqual(events, ["read", "read many", "write", "after /work/a", "write many", "after /work/b", "after /work/c"]);
});

test("write leases report their worktrees once granted, before the operation, so a read admitted earlier finishes first", async () => {
  const events: string[] = [];
  const transitions = createWorktreeGitTransitions(new WorkbenchThreadTransitionCoordinator(), "linux", {
    beforeWrite: worktreePath => { events.push(`before ${worktreePath}`); },
  });
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const reading = transitions.read("/work/a", async () => { entered(); await gate; events.push("read"); });
  await started;
  const writing = transitions.run("/work/a", async () => { events.push("write"); });
  for (let hop = 0; hop < 20; hop++) await Promise.resolve();
  assert.equal(events.length, 0, "the hook waits for the lease, like the write it precedes");
  release();
  await Promise.all([reading, writing]);
  await transitions.runMany(["/work/b", "/work/c", "/work/b"], async () => { events.push("write many"); });
  await transitions.readMany(["/work/b"], async () => { events.push("read many"); });
  assert.deepEqual(events, ["read", "before /work/a", "write", "before /work/b", "before /work/c", "write many", "read many"]);
});
