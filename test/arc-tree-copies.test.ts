/*
 * No exports. Protect source copies taking other threads' held paths from the caller's arc tree, never their live edits.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { writeArcTreeManifest } from "../package/arc-tree-manifest.mjs";
import WorkbenchTemporaryDirectory from "../shared/WorkbenchTemporaryDirectory";
import { readArcTreeCopyView } from "./arc-tree-copies";

test("a copied source takes held paths at the caller's baseline, drops paths its tree lacks, and leaves the rest", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("arc-tree-copies-");
  context.after(() => temporary.dispose());
  const source = path.join(temporary.path, "source");
  const destination = path.join(temporary.path, "copy");
  const write = async (file: string, content: string) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  };
  for (const root of [source, destination]) {
    await write(path.join(root, "daemon", "held.ts"), "another thread's live edit\n");
    await write(path.join(root, "daemon", "created.ts"), "another thread's new file\n");
    await write(path.join(root, "daemon", "mine.ts"), "unheld\n");
  }
  const manifest = await writeArcTreeManifest(path.join(temporary.path, "manifests"), {
    files: new Map([
      [path.join(source, "daemon", "held.ts"), Buffer.from("baseline\n")],
      [path.join(source, "daemon", "created.ts"), null],
      [path.join(source, "test", "uncopied.ts"), Buffer.from("not part of this copy\n")],
      [path.join(temporary.path, "elsewhere.ts"), Buffer.from("outside the source\n")],
    ]),
    verified: new Map(),
  });

  const view = readArcTreeCopyView(manifest)!;
  assert.equal(view.lacks(path.join(source, "daemon", "created.ts")), true, "a copy skips what the caller's tree lacks");
  assert.equal(view.lacks(path.join(source, "daemon", "held.ts")), false);
  assert.equal(view.lacks(path.join(source, "daemon", "mine.ts")), false);
  await view.overlay({ source, destination, copied: relative => relative.split(path.sep)[0] === "daemon" });

  assert.equal(await fs.readFile(path.join(destination, "daemon", "held.ts"), "utf8"), "baseline\n");
  await assert.rejects(fs.stat(path.join(destination, "daemon", "created.ts")), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(destination, "daemon", "mine.ts"), "utf8"), "unheld\n");
  await assert.rejects(fs.stat(path.join(destination, "test")), { code: "ENOENT" }, "paths the copy skipped stay skipped");
  await assert.rejects(fs.stat(path.join(destination, "elsewhere.ts")), { code: "ENOENT" });
  assert.equal(readArcTreeCopyView(""), null, "outside an arc tree run, copies stay as they are");
});
