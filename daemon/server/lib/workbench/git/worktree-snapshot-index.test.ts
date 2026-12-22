/* No exports. Protect the snapshot cache's recorded tree: it answers only for the exact index it was stored with. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import WorkbenchTemporaryDirectory from "../WorkbenchTemporaryDirectory";
import WorktreeSnapshotIndex from "./worktree-snapshot-index";

const TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Index-shaped bytes ending in a 20-byte checksum trailer. */
function index(trailerByte: number) {
  return Buffer.concat([Buffer.from("DIRC entries"), Buffer.alloc(20, trailerByte)]);
}

test("a recorded tree pairs only with the index it was stored with, never a replaced or hashless one", async context => {
  const directory = await WorkbenchTemporaryDirectory.create("snapshot-index-");
  context.after(async () => await directory.dispose());
  const cache = new WorktreeSnapshotIndex(path.join(directory.path, "index"));
  const source = path.join(directory.path, "staged");
  const seeded = path.join(directory.path, "seeded");
  const seededTree = async () => await cache.seed(seeded) ? await cache.tree(seeded) : null;

  await fs.writeFile(source, index(1));
  await cache.store(source, TREE);
  assert.equal(await seededTree(), TREE);

  // Another snapshot replacing the cache without recording its own tree.
  await fs.writeFile(cache.path, index(2));
  assert.equal(await seededTree(), null, "a replaced cache paired with the tree recorded for the old one");

  await fs.writeFile(source, index(0));
  await cache.store(source, TREE);
  assert.equal(await seededTree(), null, "a zero checksum trailer identified an index");

  await fs.writeFile(source, index(3));
  await cache.store(source, TREE);
  await cache.forget();
  await fs.writeFile(cache.path, index(3));
  assert.equal(await seededTree(), null, "forgetting the cache kept its recorded tree");
});
