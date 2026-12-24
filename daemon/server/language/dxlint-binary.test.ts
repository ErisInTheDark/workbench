/*
 * No production exports. Protects which dxlint a project runs, its library, and the copy it runs from.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { copyDxlintBuild, dxlintCandidates, findDxlintBuild, findDxlintLibrary } from "./dxlint-binary";

async function temporary(t: { after(fn: () => Promise<void>): void }) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "wb-dxlint-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function write(file: string, content: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

test("a project's own package wins over one above it, and dxlint's checkout build is the last resort", async t => {
  const root = await temporary(t);
  const project = path.join(root, "work", "app");
  const binary = "dxlint-linux-x64";
  const above = path.join(root, "work", "node_modules", "@inthedark", "dxlint", "bin", binary);
  const checkout = path.join(project, "package", "bin", binary);
  await write(above, "above");
  await write(checkout, "checkout");
  const candidates = dxlintCandidates([project], "linux", "x64");
  assert.equal((await findDxlintBuild(candidates))?.path, above);

  const own = path.join(project, "node_modules", "@inthedark", "dxlint", "bin", binary);
  await write(own, "own");
  assert.equal((await findDxlintBuild(candidates))?.path, own);
  assert.equal(candidates.at(-1), checkout);
});

test("the library is the nearest folder above the binary holding std and rules", async t => {
  const root = await temporary(t);
  const binary = path.join(root, "pkg", "bin", "dxlint.exe");
  await write(binary, "x");
  await fs.mkdir(path.join(root, "pkg", "std"), { recursive: true });
  await assert.rejects(findDxlintLibrary(binary));
  await fs.mkdir(path.join(root, "pkg", "rules"), { recursive: true });
  assert.equal(await findDxlintLibrary(binary), path.join(root, "pkg"));
});

test("a new build gets a fresh copy and older copies go", async t => {
  const root = await temporary(t);
  const binary = path.join(root, "bin", "dxlint-win32-x64.exe");
  const copies = path.join(root, "copies");
  await write(binary, "one");
  const first = await copyDxlintBuild((await findDxlintBuild([binary]))!, copies);
  assert.equal(await fs.readFile(first, "utf8"), "one");
  assert.equal(path.extname(first), ".exe");

  await write(binary, "two!");
  await fs.utimes(binary, new Date(), new Date(Date.now() + 5_000));
  const second = await copyDxlintBuild((await findDxlintBuild([binary]))!, copies);
  assert.notEqual(second, first);
  assert.equal(await fs.readFile(second, "utf8"), "two!");
  assert.deepEqual(await fs.readdir(copies), [path.basename(second)]);
});
