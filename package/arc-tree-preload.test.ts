/* No exports. Protect the Node preload: held reads, hidden paths and Node descendants all see the arc tree. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import WorkbenchTemporaryDirectory from "../shared/WorkbenchTemporaryDirectory";
import { publishDaemonEndpoint } from "../shared/process/workbench-daemon-endpoint";
import { ARC_HELD_FRAME_TYPE, encodeArcHeldFrame } from "./arc-held-wire.mjs";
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

test("disk-verified held paths read disk while they still match, and one daemon fetch serves every path siblings edited", async t => {
  const temporary = await WorkbenchTemporaryDirectory.create("arc-tree-verified-");
  t.after(() => temporary.dispose());
  const root = path.join(temporary.path, "repo");
  const data = path.join(temporary.path, "data");
  await fs.mkdir(root);
  const baseline: Record<string, string> = { "edited.txt": "baseline edited", "also-edited.txt": "baseline also edited", "kept.txt": "baseline kept" };
  for (const [name, contents] of Object.entries(baseline)) await fs.writeFile(path.join(root, name), contents);
  const repository = { baseline: "a".repeat(40), head: null, held: [{ threadId: "other", paths: Object.keys(baseline) }], repoRoot: root };
  const treeReads: Array<{ paths: string[]; threadId: string }> = [];
  const server = http.createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString()) as { paths: string[]; threadId: string };
    treeReads.push({ paths: body.paths, threadId: body.threadId });
    response.setHeader("Content-Type", ARC_HELD_FRAME_TYPE);
    response.end(Buffer.concat(encodeArcHeldFrame({
      repositories: [], files: body.paths.map(relative => ({ repository: 0, path: relative, contents: Buffer.from(baseline[relative]!) })),
    })));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await publishDaemonEndpoint(path.join(data, "daemon/runtime.json"), {
    version: 1, pid: 1, instanceId: "00000000-0000-4000-8000-000000000001", origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  });
  const env = { WORKBENCH_DATA_ROOT: data, WORKBENCH_THREAD_ID: "caller" };
  await using tree = await WorkbenchArcTree.load({ cwd: root, env, fetch: async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as { diskDigests?: object };
    return request.diskDigests
      ? new Response(Buffer.concat(encodeArcHeldFrame({ repositories: [repository], files: [] })), { headers: { "Content-Type": ARC_HELD_FRAME_TYPE } })
      : Response.json({ repositories: [repository] });
  } });
  const environment = await tree.nodeEnvironment({ directory: path.join(temporary.path, "manifests") });
  await fs.writeFile(path.join(root, "edited.txt"), "a sibling's live edit");
  await fs.writeFile(path.join(root, "also-edited.txt"), "another live edit");

  const probe = path.join(temporary.path, "probe.mjs");
  await fs.writeFile(probe, `import fs from "node:fs";
const [directory] = process.argv.slice(2);
console.log(JSON.stringify(["edited.txt", "kept.txt", "also-edited.txt"].map(name => fs.readFileSync(directory + "/" + name, "utf8"))));`);
  // Test processes carry no agent identity and may point the data root elsewhere; the fetch must still reach the caller's daemon as the caller.
  const { WORKBENCH_THREAD_ID: _thread, CODEX_THREAD_ID: _codex, WORKBENCH_HARNESS: _harness, ...ambient } = process.env;
  const childEnv = { ...ambient, ...environment, WORKBENCH_DATA_ROOT: path.join(temporary.path, "elsewhere") };
  const { stderr, stdout } = await promisify(execFile)(process.execPath, [probe, root], { env: childEnv });
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), ["baseline edited", "baseline kept", "baseline also edited"], "a child never sees a sibling's edit to a held path");
  assert.deepEqual(treeReads.map(({ paths, threadId }) => ({ paths: paths.toSorted(), threadId })), [{ paths: ["also-edited.txt", "edited.txt"], threadId: "caller" }],
    "one fetch, as the loading caller, serves every edited path; a still-matching one reads from disk");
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
