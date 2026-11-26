/* No exports. Protect the Node preload: held reads, hidden paths, later claims and Node descendants all see the arc tree. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import WorkbenchTemporaryDirectory from "../shared/WorkbenchTemporaryDirectory";
import { startArcTreeDaemon } from "./arc-tree-daemon-fixture";
import WorkbenchArcTree from "./WorkbenchArcTree.mjs";

const PROBE = `
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
const [directory, role] = process.argv.slice(2);
const at = name => path.join(directory, name);
const outcome = run => { try { run(); return "ok"; } catch (error) { return error.code; } };
const required = createRequire(at("probe.mjs"));
console.log(JSON.stringify({
  deletedRequire: required("./deleted-module"),
  deletedImport: (await import(pathToFileURL(at("deleted-module.cjs")).href)).default,
  deletedExists: fs.existsSync(at("deleted-module.cjs")),
  held: fs.readFileSync(at("held.txt"), "utf8"),
  heldPromise: await readFile(at("held.txt"), "utf8"),
  plain: fs.readFileSync(at("plain.txt"), "utf8"),
  hiddenExists: fs.existsSync(at("hidden.txt")),
  hiddenStat: fs.statSync(at("hidden.txt"), { throwIfNoEntry: false }) ?? null,
  hiddenRead: outcome(() => fs.readFileSync(at("hidden.txt"))),
  listing: fs.readdirSync(directory).sort(),
  child: role === "child" ? null : (() => {
    const { status, stderr, stdout } = spawnSync(process.execPath, [import.meta.filename, directory, "child"], { encoding: "utf8" });
    return { held: status === 0 ? JSON.parse(stdout).held : null, stderr };
  })(),
}));
`;

/** A child as test runners start it: no agent identity, and a data root that may point elsewhere. */
async function runChild(temporary: string, environment: Record<string, string>, script: string, ...args: string[]) {
  const probe = path.join(temporary, "probe.mjs");
  await fs.writeFile(probe, script);
  const { WORKBENCH_THREAD_ID: _thread, CODEX_THREAD_ID: _codex, WORKBENCH_HARNESS: _harness, ...ambient } = process.env;
  const childEnv = { ...ambient, ...environment, WORKBENCH_DATA_ROOT: path.join(temporary, "elsewhere") };
  return await promisify(execFile)(process.execPath, [probe, ...args], { env: childEnv });
}

test("disk-verified held paths read disk while they still match, and one daemon fetch serves every path siblings edited", async t => {
  const temporary = await WorkbenchTemporaryDirectory.create("arc-tree-verified-");
  t.after(() => temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await fs.mkdir(root);
  const baseline: Record<string, string> = { "edited.txt": "baseline edited", "also-edited.txt": "baseline also edited", "kept.txt": "baseline kept" };
  for (const [name, contents] of Object.entries(baseline)) await fs.writeFile(path.join(root, name), contents);
  const daemon = await startArcTreeDaemon(t, { root, data: path.join(temporary.path, "data"), held: [{ threadId: "other", paths: Object.keys(baseline) }], baseline });
  await using tree = await WorkbenchArcTree.load({ cwd: root, env: daemon.env });
  const environment = await tree.nodeEnvironment({ directory: path.join(temporary.path, "manifests") });
  await fs.writeFile(path.join(root, "edited.txt"), "a sibling's live edit");
  await fs.writeFile(path.join(root, "also-edited.txt"), "another live edit");

  // The fetch must still reach the caller's daemon as the caller.
  const { stderr, stdout } = await runChild(temporary.path, environment, `import fs from "node:fs";
const [directory] = process.argv.slice(2);
console.log(JSON.stringify(["edited.txt", "kept.txt", "also-edited.txt"].map(name => fs.readFileSync(directory + "/" + name, "utf8"))));`, root);
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), ["baseline edited", "baseline kept", "baseline also edited"], "a child never sees a sibling's edit to a held path");
  assert.deepEqual(daemon.requests.filter(({ action }) => action === "arcTreeFiles").map(({ paths, threadId }) => ({ paths: paths?.toSorted(), threadId })),
    [{ paths: ["also-edited.txt", "edited.txt"], threadId: "caller" }],
    "one fetch, as the loading caller, serves every edited path; a still-matching one reads from disk");
});

test("children of a view that held nothing read paths other threads claim later at its baseline, relisting once", async t => {
  const temporary = await WorkbenchTemporaryDirectory.create("arc-tree-late-");
  t.after(() => temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, "late.txt"), "baseline late");
  await fs.writeFile(path.join(root, "plain.txt"), "plain");
  const daemon = await startArcTreeDaemon(t, { root, data: path.join(temporary.path, "data"), held: [], baseline: { "late.txt": "baseline late", "new.txt": null } });
  await using tree = await WorkbenchArcTree.load({ cwd: root, env: daemon.env });
  const environment = await tree.nodeEnvironment({ directory: path.join(temporary.path, "manifests") });
  assert.ok(environment.NODE_OPTIONS, "an empty view still preloads, so its children can notice later claims");
  await daemon.claim("sibling", ["late.txt", "new.txt"]);
  await fs.writeFile(path.join(root, "late.txt"), "the sibling's edit");
  await fs.writeFile(path.join(root, "new.txt"), "the sibling's new file");
  const listings = daemon.requests.filter(({ action }) => action === "arcHeld").length;

  const { stderr, stdout } = await runChild(temporary.path, environment, `import fs from "node:fs";
import { readFile } from "node:fs/promises";
const [directory] = process.argv.slice(2);
const at = name => directory + "/" + name;
console.log(JSON.stringify({
  late: fs.readFileSync(at("late.txt"), "utf8"),
  latePromise: await readFile(at("late.txt"), "utf8"),
  newExists: fs.existsSync(at("new.txt")),
  listing: fs.readdirSync(directory).sort(),
  plain: fs.readFileSync(at("plain.txt"), "utf8"),
}));`, root);
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), { late: "baseline late", latePromise: "baseline late", newExists: false, listing: ["late.txt", "plain.txt"], plain: "plain" });
  assert.equal(daemon.requests.filter(({ action }) => action === "arcHeld").length, listings + 1, "one changed stamp relists once");
  assert.deepEqual(daemon.requests.filter(({ action }) => action === "arcTreeFiles").map(({ paths, threadId }) => ({ paths: paths?.toSorted(), threadId })),
    [{ paths: ["late.txt", "new.txt"], threadId: "caller" }]);
});

test("node processes and their node children read held paths from the arc tree", async t => {
  const temporary = await WorkbenchTemporaryDirectory.create("arc-tree-preload-");
  t.after(() => temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, "held.txt"), "live edit");
  await fs.writeFile(path.join(root, "hidden.txt"), "another thread's new file");
  await fs.writeFile(path.join(root, "plain.txt"), "plain");
  await fs.writeFile(path.join(root, "probe.mjs"), PROBE);
  // Another thread deleted this module on disk; the caller's baseline still has it, and its importers still need it.
  await using tree = WorkbenchArcTree.fromFiles(root, new Map([
    ["held.txt", Buffer.from("baseline")],
    ["hidden.txt", null],
    ["deleted-module.cjs", Buffer.from("module.exports = 'baseline module';")],
  ]));
  const environment = await tree.nodeEnvironment({ directory: path.join(temporary.path, "manifests") });

  const { stderr, stdout } = await promisify(execFile)(process.execPath, [path.join(root, "probe.mjs"), root], {
    env: { ...process.env, ...environment },
  });
  assert.equal(stderr, "", "the preload adds no warnings to processes callers watch");
  assert.deepEqual(JSON.parse(stdout), {
    deletedRequire: "baseline module",
    deletedImport: "baseline module",
    deletedExists: true,
    held: "baseline",
    heldPromise: "baseline",
    plain: "plain",
    hiddenExists: false,
    hiddenStat: null,
    hiddenRead: "ENOENT",
    listing: ["held.txt", "plain.txt", "probe.mjs"],
    child: { held: "baseline", stderr: "" },
  });
});
