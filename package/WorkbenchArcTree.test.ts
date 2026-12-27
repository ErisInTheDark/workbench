/* No exports. Protect arc tree loading: held paths, and paths claimed after the load, read the daemon's view bytes and shape reads; outside agent threads a chosen view (a thread's, the base view or a commit's) still loads, else, or on failure, the filesystem shows through. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import WorkbenchTemporaryDirectory from "../shared/WorkbenchTemporaryDirectory";
import { publishDaemonEndpoint } from "../shared/process/workbench-daemon-endpoint";
import { ARC_HELD_FRAME_TYPE, encodeArcHeldFrame } from "./arc-held-wire.mjs";
import { startArcTreeDaemon } from "./arc-tree-daemon-fixture";
import { ARC_TREE_MANIFEST_ENV, arcTreePathKey, readArcTreeManifest } from "./arc-tree-manifest.mjs";
import WorkbenchArcTree from "./WorkbenchArcTree.mjs";

const digest = (bytes: Buffer | null) => bytes === null ? null : createHash("sha256").update(bytes).digest("hex");

interface HeldRequest { action: string; contents?: boolean; diskDigests?: Record<string, Record<string, string | null>>; include?: string }

/**
 * A daemon holding `baseline` (relative path -> view bytes, null absent) for `held` threads. It answers listings,
 * whole-contents JSON and, unless it predates them, digest requests with a frame of only differing paths.
 */
function daemon(root: string, held: Array<{ threadId: string; paths: string[] }>, baseline: Record<string, string | null>, options: { digests?: boolean } = {}) {
  const requests: HeldRequest[] = [];
  const bytes = (relative: string) => baseline[relative] === null ? null : Buffer.from(baseline[relative]!);
  const repository = { baseline: "a".repeat(40), head: null, held, repoRoot: root };
  const fetch = async (_url: unknown, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as HeldRequest;
    requests.push(request);
    if (request.diskDigests) {
      if (options.digests === false) return new Response("{}", { status: 400 });
      const disk = request.diskDigests[root] ?? {};
      const files = held.flatMap(({ paths }) => paths)
        .filter(relative => !Object.hasOwn(disk, relative) || disk[relative] !== digest(bytes(relative)))
        .map(relative => ({ repository: 0, path: relative, contents: bytes(relative) }));
      return new Response(Buffer.concat(encodeArcHeldFrame({ repositories: [repository], files })), { headers: { "Content-Type": ARC_HELD_FRAME_TYPE } });
    }
    return Response.json({ repositories: [{
      ...repository,
      ...request.contents ? { contents: Object.fromEntries(Object.keys(baseline).map(relative => [relative, bytes(relative)?.toString("base64") ?? null])) } : {},
    }] });
  };
  return { fetch, requests };
}

async function workspace(t: test.TestContext, prefix: string) {
  const temporary = await WorkbenchTemporaryDirectory.create(prefix);
  t.after(() => temporary.dispose());
  const root = path.join(temporary.path, "repo");
  const data = path.join(temporary.path, "data");
  await fs.mkdir(root);
  await publishDaemonEndpoint(path.join(data, "daemon/runtime.json"), {
    version: 1, pid: 1, instanceId: "00000000-0000-4000-8000-000000000001", origin: "http://127.0.0.1:4500",
  });
  return { root, caller: { WORKBENCH_DATA_ROOT: data, WORKBENCH_THREAD_ID: "caller" } };
}

test("only bytes differing from disk travel, and held disk bytes stay as hashed when a sibling edits them later", async t => {
  const { root, caller } = await workspace(t, "arc-tree-digest-");
  await fs.writeFile(path.join(root, "same.txt"), "same\n");
  await fs.writeFile(path.join(root, "changed.txt"), "live\n");
  await fs.writeFile(path.join(root, "created.txt"), "new\n");
  const { fetch, requests } = daemon(root, [{ threadId: "other", paths: ["same.txt", "changed.txt", "created.txt", "deleted.txt"] }], {
    "same.txt": "same\n", "changed.txt": "baseline\n", "created.txt": null, "deleted.txt": "kept\n",
  });
  const warnings: string[] = [];
  const arc = await WorkbenchArcTree.load({ cwd: root, env: caller, fetch, warn: line => { warnings.push(line); } });
  assert.equal(arc.source, "arc", warnings.join("\n"));
  assert.deepEqual(requests.map(({ contents, diskDigests }) => [Boolean(contents), Boolean(diskDigests)]), [[false, false], [false, true]]);
  assert.equal(await arc.readFile("changed.txt", "utf8"), "baseline\n");
  assert.equal(await arc.readFile("deleted.txt", "utf8"), "kept\n");
  await assert.rejects(arc.readFile("created.txt"), { code: "ENOENT" });
  await fs.writeFile(path.join(root, "same.txt"), "a sibling's later edit\n");
  assert.equal(await arc.readFile("same.txt", "utf8"), "same\n", "a disk-matching held path keeps the bytes that were hashed");
});

test("paths other threads claim after the load read at its baseline, while unclaimed later writes still read disk", async t => {
  const temporary = await WorkbenchTemporaryDirectory.create("arc-tree-late-claims-");
  t.after(() => temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await fs.mkdir(root);
  const baseline = { "held.txt": "held\n", "late.txt": "baseline late\n", "new.txt": null, "unclaimed.txt": "first\n" };
  for (const [name, contents] of Object.entries(baseline)) if (contents !== null) await fs.writeFile(path.join(root, name), contents);
  const daemon = await startArcTreeDaemon(t, { root, data: path.join(temporary.path, "data"), held: [{ threadId: "other", paths: ["held.txt"] }], baseline });
  await using arc = await WorkbenchArcTree.load({ cwd: root, env: daemon.env });
  const listings = () => daemon.requests.filter(({ action }) => action === "arcHeld").length;
  const loaded = listings();

  await fs.writeFile(path.join(root, "unclaimed.txt"), "an unclaimed later write\n");
  assert.equal(await arc.readFile("unclaimed.txt", "utf8"), "an unclaimed later write\n");
  assert.equal(listings(), loaded, "no stamp changed, so nothing relists");

  await daemon.claim("sibling", ["late.txt", "new.txt"]);
  await fs.writeFile(path.join(root, "late.txt"), "the sibling's edit\n");
  await fs.writeFile(path.join(root, "new.txt"), "the sibling's new file\n");
  assert.equal(await arc.readFile("late.txt", "utf8"), "baseline late\n");
  assert.equal(arc.exists("new.txt"), false);
  await assert.rejects(arc.readFile("new.txt"), { code: "ENOENT" });
  assert.equal(await arc.readFile("unclaimed.txt", "utf8"), "an unclaimed later write\n");
  assert.equal(arc.files.get(path.join(root, "late.txt"))?.toString(), "baseline late\n", "builds layering `files` see the claim too");
  assert.equal(listings(), loaded + 1, "one changed stamp relists once");
  assert.deepEqual(daemon.requests.filter(({ action }) => action === "arcTreeFiles").map(({ paths }) => paths?.toSorted()), [["late.txt", "new.txt"]]);
});

test("outside agent threads a chosen view loads: the base view names no thread, a listed thread's view names it", async t => {
  const temporary = await WorkbenchTemporaryDirectory.create("arc-tree-chosen-view-");
  t.after(() => temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, "held.txt"), "held\n");
  await fs.writeFile(path.join(root, "edited.txt"), "an agent's edit\n");
  const daemon = await startArcTreeDaemon(t, {
    root, data: path.join(temporary.path, "data"), held: [{ threadId: "agent", paths: ["held.txt", "edited.txt"] }],
    baseline: { "held.txt": "held\n", "edited.txt": "committed\n" }, parents: { agent: "coordinator" },
  });
  const terminal = { WORKBENCH_DATA_ROOT: daemon.env.WORKBENCH_DATA_ROOT };

  const views = await WorkbenchArcTree.views({ cwd: root, env: terminal });
  assert.deepEqual(views, [{ threadId: "agent", title: "agent title", intent: null, heldPaths: 2, parentThreadId: "coordinator" }]);

  await using base = await WorkbenchArcTree.load({ cwd: root, env: terminal, view: "base" });
  assert.equal(base.source, "arc");
  assert.equal(await base.readFile("edited.txt", "utf8"), "committed\n");
  const childEnv = await base.nodeEnvironment({ env: terminal });
  const manifest = readArcTreeManifest(childEnv[ARC_TREE_MANIFEST_ENV]!);
  assert.equal(manifest.watch?.daemon.identity, null, "Node children keep fetching the base view");
  assert.equal(manifest.verified.get(arcTreePathKey(path.join(root, "held.txt")))?.daemon.identity, null);

  await using agent = await WorkbenchArcTree.load({ cwd: root, env: terminal, view: { threadId: views[0]!.threadId } });
  assert.equal(agent.source, "arc");
  await using proposed = await WorkbenchArcTree.load({ cwd: root, env: terminal, view: { threadId: "agent" }, include: "proposed" });
  assert.equal(proposed.source, "arc");
  const held = daemon.requests.filter(({ action }) => action === "arcHeld");
  assert.deepEqual(held.map(({ threadId, include }) => [threadId, include]), [
    [undefined, undefined], [undefined, undefined], ["agent", undefined], ["agent", undefined], ["agent", "proposed"], ["agent", "proposed"],
  ]);
  await using baseSealed = await WorkbenchArcTree.load({ cwd: root, env: terminal, view: "base", include: "sealed" });
  assert.equal(baseSealed.source, "arc");
  assert.deepEqual(daemon.requests.filter(({ action }) => action === "arcHeld").slice(held.length).map(({ threadId, include }) => [threadId, include]), [
    [undefined, "sealed"], [undefined, "sealed"],
  ], "the base view asks for every thread's sealed work");
  await assert.rejects(WorkbenchArcTree.load({ cwd: root, env: terminal, view: { ref: "HEAD" }, include: "sealed" }), /ref view/u);
  // @ts-expect-error an unknown inclusion rejects instead of silently reading another view
  await assert.rejects(WorkbenchArcTree.load({ cwd: root, env: terminal, view: { threadId: "agent" }, include: "dirt" }), /include must be/u);
});

test("a ref view loads a commit's bytes outside agent threads and never watches for later claims", async t => {
  const temporary = await WorkbenchTemporaryDirectory.create("arc-tree-ref-view-");
  t.after(() => temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, "edited.txt"), "today\n");
  await fs.writeFile(path.join(root, "added.txt"), "added since\n");
  const daemon = await startArcTreeDaemon(t, {
    root, data: path.join(temporary.path, "data"), held: [{ threadId: null, paths: ["edited.txt", "added.txt"] }],
    baseline: { "edited.txt": "back then\n", "added.txt": null },
  });
  const terminal = { WORKBENCH_DATA_ROOT: daemon.env.WORKBENCH_DATA_ROOT };

  await using tree = await WorkbenchArcTree.load({ cwd: root, env: terminal, view: { ref: "v1.0" } });
  assert.equal(tree.source, "arc");
  assert.equal(await tree.readFile("edited.txt", "utf8"), "back then\n");
  await assert.rejects(tree.readFile("added.txt"), { code: "ENOENT" });
  assert.equal(tree.syncClaims(), false, "a commit gains no claims, so nothing watches for them");
  assert.deepEqual(daemon.requests.filter(({ action }) => action === "arcHeld").map(({ threadId, ref, include }) => [threadId, ref, include]), [
    [undefined, "v1.0", undefined], [undefined, "v1.0", undefined],
  ]);
  await assert.rejects(WorkbenchArcTree.load({ cwd: root, env: terminal, view: { ref: "v1.0" }, include: "sealed" }), /ref view/u);
});

test("a daemon predating digests answers with whole contents", async t => {
  const { root, caller } = await workspace(t, "arc-tree-whole-");
  await fs.writeFile(path.join(root, "same.txt"), "same\n");
  const moved = Array.from({ length: 7 }, (_, index) => `moved-${index}.txt`);
  await Promise.all(moved.map(name => fs.writeFile(path.join(root, name), "live\n")));
  const { fetch, requests } = daemon(root, [{ paths: moved, threadId: "busy" }, { paths: ["same.txt"], threadId: "quiet" }], {
    ...Object.fromEntries(moved.map(name => [name, "baseline\n"])), "same.txt": "same\n",
  }, { digests: false });
  const warnings: string[] = [];
  const arc = await WorkbenchArcTree.load({ cwd: root, env: caller, fetch, warn: line => { warnings.push(line); } });
  assert.deepEqual(requests.at(-1)?.contents, true, "the digest request's rejection falls back to whole contents");
  assert.equal(await arc.readFile("moved-0.txt", "utf8"), "baseline\n");
  assert.equal(await arc.readFile("same.txt", "utf8"), "same\n");
});

test("outside agent threads or without a daemon the filesystem shows through, and malformed entries drop alone", async t => {
  const { root, caller } = await workspace(t, "arc-tree-fallback-");
  await fs.writeFile(path.join(root, "changed.txt"), "live\n");
  await fs.writeFile(path.join(root, "created.txt"), "new\n");
  const requests: unknown[] = [];
  const warnings: string[] = [];
  let answer: () => Response = () => new Response("", { status: 503 });
  const load = async (env: NodeJS.ProcessEnv) => await WorkbenchArcTree.load({
    cwd: root, env, warn: line => { warnings.push(line); },
    fetch: async (_url, init) => { requests.push(JSON.parse(String(init?.body))); return answer(); },
  });

  const outside = await load({ WORKBENCH_DATA_ROOT: caller.WORKBENCH_DATA_ROOT });
  assert.equal(outside.source, "filesystem");
  assert.equal(requests.length, 0, "runs outside agent threads never ask the daemon");

  const failed = await load(caller);
  assert.equal(failed.source, "filesystem");
  assert.equal(await failed.readFile("changed.txt", "utf8"), "live\n");
  assert.match(warnings.at(-1)!, /unavailable.*HTTP 503/u);

  const tree = "a".repeat(40);
  answer = () => Response.json({ repositories: [
    { repoRoot: root, baseline: "not a tree", held: [] },
    {
      head: null, repoRoot: root, baseline: tree,
      held: [{ paths: ["changed.txt", 7] }, { paths: ["changed.txt", 7, "created.txt", "plain.txt"], threadId: "other" }],
      contents: { "changed.txt": Buffer.from("baseline\n").toString("base64"), "created.txt": 7 },
    },
  ] });
  const repaired = await load(caller);
  assert.equal(repaired.source, "arc", "one malformed entry never discards the whole view");
  assert.deepEqual([...repaired.files.keys()], [path.join(root, "changed.txt")]);
  assert.equal(await repaired.readFile("created.txt", "utf8"), "new\n", "paths without readable view bytes read from disk");
  assert.ok(warnings.some(line => /dropped 5 malformed/u.test(line)), warnings.join("\n"));
});
