/* No exports. Protect arc tree manifests: one content-addressed file per view, reused rather than rewritten, with stale ones pruned. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import WorkbenchTemporaryDirectory from "../shared/WorkbenchTemporaryDirectory";
import { arcTreePathKey, readArcTreeManifest, writeArcTreeManifest } from "./arc-tree-manifest.mjs";

test("a view writes one manifest that later runs reuse, carrying differing bytes and disk-verified digests", async t => {
  const temporary = await WorkbenchTemporaryDirectory.create("arc-tree-manifest-");
  t.after(() => temporary.dispose());
  const directory = path.join(temporary.path, "cache");
  const target = (name: string) => path.join(temporary.path, "repo", name);
  const view = {
    files: new Map<string, Buffer | null>([[target("changed.txt"), Buffer.from("baseline")], [target("gone.txt"), null], [target("same.txt"), Buffer.from("same")]]),
    verified: new Map([[target("same.txt"), { digest: "d".repeat(64), repoRoot: path.join(temporary.path, "repo"), baseline: "a".repeat(40), relative: "same.txt" }]]),
    daemon: { dataRoot: path.join(temporary.path, "data"), identity: { threadId: "caller" } },
  };
  await fs.mkdir(path.join(directory, "manifest-old"), { recursive: true });
  await fs.writeFile(path.join(directory, "manifest-old", "manifest.json"), "{}");
  const stale = path.join(directory, `${"0".repeat(64)}.wbheld`);
  await fs.writeFile(stale, "stale");
  const longAgo = new Date(Date.now() - 7 * 60 * 60 * 1000);
  await fs.utimes(stale, longAgo, longAgo);

  const file = await writeArcTreeManifest(directory, view);
  const written = await fs.stat(file);
  assert.equal(await writeArcTreeManifest(directory, view), file, "the same view names the same manifest");
  assert.equal((await fs.stat(file)).ino, written.ino, "a reused manifest is not rewritten");
  assert.deepEqual((await fs.readdir(directory)).sort(), [path.basename(file)], "old per-run folders and stale manifests are pruned");

  const { held, verified } = readArcTreeManifest(file);
  assert.deepEqual([...held], [[arcTreePathKey(target("changed.txt")), Buffer.from("baseline")], [arcTreePathKey(target("gone.txt")), null]],
    "disk-verified bytes never travel in the manifest");
  assert.deepEqual([...verified.keys()], [arcTreePathKey(target("same.txt"))]);
  assert.equal(verified.get(arcTreePathKey(target("same.txt")))?.relative, "same.txt");
});
