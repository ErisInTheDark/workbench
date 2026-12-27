/*
 * No production exports. Protect source-tracked modules: reuse while unchanged, reload after edits, never leak retired
 * generations, including through modules kept across reloads.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createSourceTrackedModule, rootLongLivedModules } from "./require-cache-generations.ts";

function reachableModules(root: NodeJS.Module) {
  const reached = new Set<NodeJS.Module>();
  const visit = (current: NodeJS.Module) => {
    if (reached.has(current)) return;
    reached.add(current);
    current.children.forEach(visit);
    // Node keeps each module's first parent for life; packages loaded once must not pin the generation that loaded them.
    if (current.parent) visit(current.parent);
  };
  visit(root);
  return reached;
}

test("source-tracked modules reload only after an edit and release the retired generation", async context => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "workbench-source-tracked-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  // Settled mtimes, distinct per write, keep the loader from treating fixtures as edited mid-load.
  const write = (name: string, content: string, ageMs: number) => {
    const file = path.join(directory, name);
    writeFileSync(file, content);
    const at = new Date(Date.now() - ageMs);
    utimesSync(file, at, at);
  };
  write("feature.cjs", "exports.version = 1;\n", 60_000);
  mkdirSync(path.join(directory, "node_modules", "pkg"), { recursive: true });
  write(path.join("node_modules", "pkg", "index.cjs"), "exports.ok = true;\n", 60_000);
  write("root.cjs", "exports.feature = require('./feature.cjs');\nrequire('./node_modules/pkg/index.cjs');\n", 60_000);
  // `host` stands in for the long-lived module that owns the tracked loader.
  write("host.cjs", "module.exports = { require, module };\n", 60_000);
  const outer = createRequire(path.join(directory, "entry.cjs"));
  const host = outer("./host.cjs") as { require: NodeJS.Require; module: NodeJS.Module };
  context.after(() => {
    for (const id of Object.keys(host.require.cache)) if (id.startsWith(directory)) delete host.require.cache[id];
  });
  const rootId = host.require.resolve("./root.cjs");
  const tracked = createSourceTrackedModule<{ feature: { version: number } }>(host.require, rootId);

  const first = await tracked.load();
  assert.equal(await tracked.load(), first, "unchanged sources reuse the loaded generation");

  write("feature.cjs", "exports.version = 2;\n", 30_000);
  const edited = await tracked.load();
  assert.notEqual(edited, first);
  assert.equal(edited.feature.version, 2);

  const cache = host.require.cache;
  const retired = [...reachableModules(host.module)]
    // `loaded` skips createRequire's synthetic entry parent, which was never a cached module.
    .filter(module => module.loaded && cache[module.id] !== module);
  assert.deepEqual(retired.map(module => path.basename(module.id)), [],
    "the owning module must only reach the current generation");
  assert.equal(host.module.children.filter(child => child.id === rootId).length, 1);
});

test("source-tracked reloads reuse long-lived modules the process loaded instead of splitting their generation", async context => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "workbench-source-tracked-kept-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const write = (name: string, content: string, ageMs: number) => {
    const file = path.join(directory, name);
    writeFileSync(file, content);
    const at = new Date(Date.now() - ageMs);
    utimesSync(file, at, at);
  };
  write("kept.cjs", "exports.identity = {};\n", 60_000);
  write("feature.cjs", "exports.version = 1;\n", 60_000);
  write("root.cjs", "exports.kept = require('./kept.cjs');\nexports.feature = require('./feature.cjs');\n", 60_000);
  write("host.cjs", "module.exports = { require };\n", 60_000);
  const host = createRequire(path.join(directory, "entry.cjs"))("./host.cjs") as { require: NodeJS.Require };
  context.after(() => {
    for (const id of Object.keys(host.require.cache)) if (id.startsWith(directory)) delete host.require.cache[id];
  });
  const keptId = host.require.resolve("./kept.cjs");
  rootLongLivedModules(filename => filename === keptId);
  // The process graph loaded the long-lived module first; its exports are what every other owner holds.
  const processKept = host.require("./kept.cjs") as { identity: object };
  const tracked = createSourceTrackedModule<{ kept: { identity: object }; feature: { version: number } }>(
    host.require, host.require.resolve("./root.cjs"),
  );

  assert.equal((await tracked.load()).kept, processKept);
  write("feature.cjs", "exports.version = 2;\n", 30_000);
  const edited = await tracked.load();
  assert.equal(edited.feature.version, 2);
  assert.equal(edited.kept, processKept);
  assert.equal(host.require.cache[keptId]!.exports, processKept);
});

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

test("a module kept across reloads does not keep the retired module that first loaded it", async context => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "workbench-first-loader-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const write = (name: string, content: string, ageMs: number) => {
    const file = path.join(directory, name);
    writeFileSync(file, content);
    const at = new Date(Date.now() - ageMs);
    utimesSync(file, at, at);
  };
  write("feature.cjs", "exports.version = 1;\n", 60_000);
  mkdirSync(path.join(directory, "node_modules", "pkg"), { recursive: true });
  // Packages stay cached across reloads, so Node's private record of who first required this one outlives generation 1.
  write(path.join("node_modules", "pkg", "index.cjs"), "exports.ok = true;\n", 60_000);
  write("root.cjs", "require('./node_modules/pkg/index.cjs');\nexports.feature = require('./feature.cjs');\n", 60_000);
  write("host.cjs", "module.exports = { require };\n", 60_000);
  const host = createRequire(path.join(directory, "entry.cjs"))("./host.cjs") as { require: NodeJS.Require };
  context.after(() => {
    for (const id of Object.keys(host.require.cache)) if (id.startsWith(directory)) delete host.require.cache[id];
  });
  const tracked = createSourceTrackedModule<{ feature: { version: number } }>(host.require, host.require.resolve("./root.cjs"));

  const firstFeature = new WeakRef((await tracked.load()).feature);
  write("feature.cjs", "exports.version = 2;\n", 30_000);
  assert.equal((await tracked.load()).feature.version, 2);

  await new Promise<void>(resolve => { setImmediate(resolve); });
  collectGarbage();
  await new Promise<void>(resolve => { setImmediate(resolve); });
  assert.equal(firstFeature.deref(), undefined, "the retired generation's exports must be collectable");
});
