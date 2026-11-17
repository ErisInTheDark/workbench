/*
 * Exports: none. Protect the watched project skill cache: a cached list is reused only while every watch is live and quiet,
 * and any skill folder change, unnamed event, watch failure or failed read sends the next read back to disk.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import WatchedProjectSkills from "./WatchedProjectSkills";
import type { WorkbenchProjectSkills } from "./skill-discovery";

const ROOT = path.resolve("/project");

interface FakeWatch {
  target: string;
  recursive: boolean;
  changed(name: string | null): void;
  failed(error: Error): void;
  closed: boolean;
}

function harness(read: (root: string) => Promise<WorkbenchProjectSkills> = async () => ({ layers: [], hiddenNames: [] })) {
  const watches: FakeWatch[] = [];
  let reads = 0;
  const cache = new WatchedProjectSkills({
    read: async root => { reads += 1; return await read(root); },
    watch: (target, options, changed, failed) => {
      const watch: FakeWatch = { target, recursive: options.recursive, changed, failed, closed: false };
      watches.push(watch);
      return { ready: Promise.resolve(), close: () => { watch.closed = true; } };
    },
  });
  const live = (target: string) => watches.find(watch => !watch.closed && watch.target === target);
  return { cache, watches, live, reads: () => reads };
}

test("a cached skill list is reused until a skill folder or the root's skill entries change", async () => {
  const { cache, live, reads } = harness();
  await cache.read(ROOT);
  await cache.read(ROOT);
  assert.equal(reads(), 1);

  live(ROOT)!.changed("out");
  live(ROOT)!.changed("src/game.ts");
  await cache.read(ROOT);
  assert.equal(reads(), 1, "churn outside the skill folders keeps the list");

  live(path.join(ROOT, ".agents"))!.changed("skills/react/SKILL.md");
  await cache.read(ROOT);
  assert.equal(reads(), 2);

  live(ROOT)!.changed(".agents.local");
  await cache.read(ROOT);
  assert.equal(reads(), 3, "a skill folder appearing or vanishing invalidates");

  live(ROOT)!.changed(null);
  await cache.read(ROOT);
  assert.equal(reads(), 4, "an unnamed event invalidates");
});

test("a change during a read, a failed root watch or a failed read never leaves a reusable list", async () => {
  let release!: () => void;
  let block = true;
  const { cache, live, reads } = harness(async () => {
    if (block) await new Promise<void>(resolve => { release = resolve; });
    return { layers: [], hiddenNames: [] };
  });
  const first = cache.read(ROOT);
  await new Promise(resolve => setImmediate(resolve));
  live(path.join(ROOT, ".agents.local"))!.changed("skills/x/SKILL.md");
  block = false;
  release();
  await first;
  await cache.read(ROOT);
  assert.equal(reads(), 2, "the list read across a change is not reused");

  live(ROOT)!.failed(new Error("watch broke"));
  await cache.read(ROOT);
  assert.equal(reads(), 3);

  const failing = harness(async () => { throw new Error("EIO"); });
  await assert.rejects(failing.cache.read(ROOT), /EIO/u);
  await assert.rejects(failing.cache.read(ROOT), /EIO/u);
  assert.equal(failing.reads(), 2);
});

test("a missing skill folder's failed watch keeps caching, and dispose closes every watch", async () => {
  const { cache, watches, live, reads } = harness();
  await cache.read(ROOT);
  live(path.join(ROOT, ".agents.local"))!.failed(new Error("ENOENT"));
  await cache.read(ROOT);
  assert.equal(reads(), 1);

  cache.dispose();
  assert.ok(watches.every(watch => watch.closed));
  await cache.read(ROOT);
  assert.equal(reads(), 2, "reads after dispose go to disk without watching again");
  assert.ok(watches.every(watch => watch.closed));
});
