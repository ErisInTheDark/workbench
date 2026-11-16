/*
 * No production exports. Tests protect watching off the event loop: changes under a recursive root arrive by name, a closed
 * watch hears nothing more while others on the same tree still do, and a missing target reports a failure.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import watchOffLoop from "./off-loop-watch";

async function tree(context: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-off-loop-watch-"));
  context.after(async () => await fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "nested"));
  return root;
}

/** Resolves with the first name `matches` accepts. */
function heard(matches: (name: string | null) => boolean) {
  const { promise, resolve } = Promise.withResolvers<string | null>();
  return { promise, changed: (name: string | null) => { if (matches(name)) resolve(name); } };
}

const failOnError = (error: Error) => { throw error; };

test("a recursive watch hears a change deep in its tree by name", async context => {
  const root = await tree(context);
  const deep = heard(name => name?.replaceAll("\\", "/") === "nested/file.txt");
  const watch = watchOffLoop(root, { recursive: true }, deep.changed, failOnError);
  try {
    await watch.ready;
    await fs.writeFile(path.join(root, "nested", "file.txt"), "one\n");
    assert.equal((await deep.promise)?.replaceAll("\\", "/"), "nested/file.txt");
  } finally { watch.close(); }
});

test("a closed watch hears nothing more while another on the same tree still does", async context => {
  const root = await tree(context);
  const closedNames: (string | null)[] = [];
  const first = watchOffLoop(root, { recursive: true }, name => closedNames.push(name), failOnError);
  const later = heard(name => name === "later.txt");
  const second = watchOffLoop(root, { recursive: true }, later.changed, failOnError);
  try {
    await Promise.all([first.ready, second.ready]);
    first.close();
    await fs.writeFile(path.join(root, "later.txt"), "later\n");
    await later.promise;
    // Both watches' names for one worker turn arrive together, so the closed one would have heard it by now.
    assert.deepEqual(closedNames, []);
  } finally { second.close(); }
});

test("a missing target reports a failure instead of watching nothing", async context => {
  const root = await tree(context);
  const failure = Promise.withResolvers<Error>();
  watchOffLoop(path.join(root, "missing"), { recursive: false }, () => undefined, error => failure.resolve(error));
  assert.match((await failure.promise).message, /ENOENT|no such file/u);
});
