/*
 * No production exports. Scale wards: on a state holding 100k claims and 10k stack layers, moving claims between
 * threads, gating and collision checks, and editing one layer read and write objects in proportion to the request,
 * never to the state's size.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { after, type TestContext } from "node:test";
import { promisify } from "node:util";

import WorkbenchTemporaryDirectory from "../../WorkbenchTemporaryDirectory";
import GitArcRegistry from "../GitArcRegistry";
import GitObjectReadSession from "../GitObjectReadSession";
import GitObjectWriter from "../GitObjectWriter";
import GitTreeObjects from "../GitTreeObjects";
import WorkbenchGitRepository from "../WorkbenchGitRepository";
import GitArcStateTransaction from "./GitArcStateTransaction";
import GitArcStateTree from "./GitArcStateTree";
import { claimTriePath, CLAIM_MARKER, fannedKey, GIT_ARC_STATE_REF, HOLDER_INDEX, threadStatePath } from "./git-arc-state-paths";
import { setGitArcStateEnabled } from "./git-arc-state-switch";

const execFileAsync = promisify(execFile);
setGitArcStateEnabled(true);
const CLAIMS = 100_000;
const LAYERS = 10_000;
const MOVED = 50;

function claimPath(index: number) {
  return `src/d${Math.floor(index / 1_000)}/e${Math.floor(index / 100) % 10}/f${index % 100}.ts`;
}

function layerSeq(index: number) {
  return String(index).padStart(8, "0");
}

let shared: Promise<string> | null = null;
const disposals: Array<() => Promise<void>> = [];
after(async () => { for (const dispose of disposals) await dispose(); });

/**
 * The large base state, written once per file in one fast-import stream; per-object writes would dwarf the operations
 * under test. Read-only wards run first; the one publishing ward runs last.
 */
async function largeState() {
  shared ??= buildLargeState();
  return new WorkbenchGitRepository(await shared);
}

async function buildLargeState() {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-arc-state-scale-");
  disposals.push(async () => await temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await fs.mkdir(root, { recursive: true });
  const git = async (args: string[], input?: string) => {
    const child = execFileAsync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], {
      windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    });
    if (input !== undefined) child.child.stdin!.end(input);
    return (await child).stdout.trim();
  };
  await git(["init", "-q"]);
  await git(["commit", "-q", "--allow-empty", "-m", "base"]);
  const head = await git(["rev-parse", "HEAD"]);
  const counts = { active: CLAIMS, guard: 0, parked: 0, pendingProposals: 0 };
  const entry = (threadId: string, active: number) => JSON.stringify({
    acceptedVisibility: null, checkpointCommit: head, counts: { ...counts, active }, intentDescription: "", intentName: threadId, lastAcceptedOutcome: null,
    phase: "active", proposalId: null, reloadScopes: [], retainedArc: null, savedStash: null, stackTip: null,
    updatedAt: new Date(0).toISOString(), version: 1,
  });
  const inline = (statePath: string, contents: string) => `M 100644 inline ${statePath}\ndata ${Buffer.byteLength(contents)}\n${contents}\n`;
  const lines = [
    "blob\nmark :1\ndata 7\nactive\n",
    "blob\nmark :2\ndata 6\nalpha\n",
    `commit ${GIT_ARC_STATE_REF}\ncommitter Test <test@localhost> 0 +0000\ndata 4\nbase\n`,
    inline(`${threadStatePath("alpha", "entry")}`, entry("alpha", CLAIMS)),
    inline(`${threadStatePath("beta", "entry")}`, entry("beta", 0)),
  ];
  for (let index = 0; index < CLAIMS; index += 1) {
    lines.push(`M 100644 :1 ${claimTriePath(threadStatePath("alpha", "claims"), claimPath(index))}/${CLAIM_MARKER}\n`);
    lines.push(`M 100644 :2 ${claimTriePath(HOLDER_INDEX, claimPath(index))}/${CLAIM_MARKER}\n`);
  }
  for (let index = 0; index < LAYERS; index += 1) {
    const seq = layerSeq(index);
    lines.push(inline(`layers/${fannedKey(seq)}`, JSON.stringify({
      layerId: `layer-${seq}`, parentSeq: index ? layerSeq(index - 1) : null, pendingProposals: 0, proposalIds: [`p-${seq}`],
      sealedAt: new Date(0).toISOString(), threadId: "alpha", tipCommit: head, title: seq, version: 1,
    })));
  }
  await git(["fast-import", "--quiet"], `${lines.join("")}\n`);
  return root;
}

function countCalls(context: TestContext) {
  const writes = context.mock.method(GitObjectWriter.prototype, "writeObject");
  const reads = context.mock.method(GitTreeObjects.prototype, "readTree");
  return { reads: () => reads.mock.callCount(), writes: () => writes.mock.callCount() };
}

test("gating and collision checks against the 100k-claim state cost the request, not the state", async (context) => {
  const repo = await largeState();
  const registry = new GitArcRegistry(repo);
  const calls = countCalls(context);
  await GitObjectReadSession.run(async () => {
    assert.deepEqual(await registry.gatingFacts({ threadId: "alpha" }), { liveClaims: CLAIMS, saved: false });
    const requested = Array.from({ length: MOVED }, (_, index) => `elsewhere/g${index}.ts`);
    assert.deepEqual(await registry.collisions({ threadId: "beta" }, requested), []);
  });
  assert.ok(calls.reads() < MOVED * 10, `${calls.reads()} trees read`);
});

test("an operation prepared in one read scope publishes its final staged state from another, whatever order owners reported", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-arc-state-prepared-");
  context.after(async () => await temporary.dispose());
  await execFileAsync("git", ["init", "-q", temporary.path], { windowsHide: true });
  await execFileAsync("git", ["-C", temporary.path, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-q", "--allow-empty", "-m", "base"], { windowsHide: true });
  const repo = new WorkbenchGitRepository(temporary.path);
  const head = await repo.currentHead();
  const layer = (seq: string) => ({
    layerId: `layer-${seq}`, parentSeq: null, pendingProposals: 1, proposalIds: [`p-${seq}`],
    sealedAt: new Date(0).toISOString(), threadId: "alpha", tipCommit: head, title: seq, version: 1 as const,
  });
  const reported = await GitObjectReadSession.run(async () => {
    const transaction = await GitArcStateTransaction.forOperation(repo);
    await transaction.setLayer(layerSeq(1), layer(layerSeq(1)));
    const early = await transaction.commit("early owner");
    await transaction.setLayer(layerSeq(2), layer(layerSeq(2)));
    const late = await transaction.commit("late owner");
    assert.ok(early && late);
    const snapshots = [late, early];
    return { published: await GitArcStateTransaction.finalizePrepared(repo, snapshots), snapshots };
  });

  await assert.rejects(repo.updateRefs(reported.snapshots), /several snapshots/u, "unordered snapshots never silently publish an older one");
  await repo.updateRefs(reported.published);
  const state = await GitArcStateTree.read(repo);
  assert.ok(await state.layer(layerSeq(1)));
  assert.ok(await state.layer(layerSeq(2)), "the later owner's staging survives publication outside its scope");
});

test("editing one of 10k stack layers writes only that layer's fan-out path", async (context) => {
  const repo = await largeState();
  const calls = countCalls(context);
  const transaction = await GitArcStateTransaction.begin(repo);
  const seq = layerSeq(4_321);
  const layer = await transaction.view.layer(seq);
  await transaction.setLayer(seq, { ...layer!, pendingProposals: 1 });
  assert.ok(calls.writes() <= 5, `${calls.writes()} objects written`);
  assert.equal((await transaction.view.layer(seq))?.pendingProposals, 1);
  assert.equal((await transaction.view.layer(layerSeq(4_320)))?.pendingProposals, 0);
});

test("moving claims between threads costs the moved paths, not the 100k-claim state", async (context) => {
  const repo = await largeState();
  const calls = countCalls(context);
  const transaction = await GitArcStateTransaction.begin(repo);
  const moved = Array.from({ length: MOVED }, (_, index) => claimPath(index * 1_999));
  await transaction.setClaims("alpha", new Map(moved.map(claimed => [claimed, null])));
  await transaction.setClaims("beta", new Map(moved.map(claimed => [claimed, "active"])));
  const update = await transaction.commit("move");
  // Each moved path rewrites at most its few trie directories in two threads and the index, plus entries and roots.
  assert.ok(calls.writes() < MOVED * 20, `${calls.writes()} objects written`);
  assert.ok(calls.reads() < MOVED * 60, `${calls.reads()} trees read`);
  await repo.updateRefs([update!], []);

  const published = await GitArcStateTree.read(repo);
  assert.deepEqual((await published.entry("alpha"))?.counts.active, CLAIMS - MOVED);
  assert.deepEqual((await published.entry("beta"))?.counts.active, MOVED);
  assert.deepEqual(await published.holders(moved.slice(0, 2)), new Map(moved.slice(0, 2).map(claimed => [claimed, ["beta"]])));
  assert.deepEqual(await published.claimKinds("alpha", [claimPath(1)]), new Map([[claimPath(1), "active"]]));
});
