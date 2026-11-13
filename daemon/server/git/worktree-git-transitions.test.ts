/* Exports: none. Tests protect that worktree preparation finishes under each worktree's own lease before its caller's. */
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
