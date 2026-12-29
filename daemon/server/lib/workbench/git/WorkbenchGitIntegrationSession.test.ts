/*
 * Exports: none; real Git tests protect scratch conflict resolution, stale-HEAD rejection, resolved accepted-proposal
 * remapping, sealed stacks and loose pending proposals pausing on conflicts and landing resolved under replay,
 * fast-forward and merge, claim-aware carrying and merge mode, detached HEADs fast-forwarding only, and patch baselines
 * syncing onto a recorded baseline or carrying their patch onto a new pin.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { GIT_ARC_THREAD_REFS } from "workbench-shared/workbench/git/git-arc-storage";
import GitArcHistoryRewriter from "./GitArcHistoryRewriter";
import GitArcRegistry from "./GitArcRegistry";
import { deriveBaseline, findDerivedBaseline, planBaselineSync, planBaselineUpdate, regeneratePatch } from "./git-patch-baseline";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitIntegrationSession, { type WorkbenchGitIntegrationClaim } from "./WorkbenchGitIntegrationSession";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

const execute = promisify(execFile);
const source = { kind: "upstream" as const, ref: "origin/main" };

/** `incoming` and local `main` both descend from `base`, which holds `shared.txt` and `notes.txt`. */
async function fixture(t: test.TestContext, edits: { incoming: Record<string, string>; local: Record<string, string> }) {
  const temporary = await WorkbenchTemporaryDirectory.create("git-integrate-");
  t.after(() => temporary.dispose());
  const root = temporary.path;
  const git = async (...args: string[]) => (await execute("git", args, {
    cwd: root, windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  })).stdout.trim();
  await git("init", "-b", "main");
  for (const [key, value] of [["user.name", "Workbench test"], ["user.email", "test@workbench.invalid"],
    ["commit.gpgsign", "false"], ["core.autocrlf", "false"]] as const) await git("config", key, value);
  const write = (file: string, content: string) => fs.writeFile(path.join(root, file), content);
  const commit = async (files: Record<string, string>, message: string) => {
    for (const [file, content] of Object.entries(files)) await write(file, content);
    await git("add", ".");
    await git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const base = await commit({ "shared.txt": "base\n", "notes.txt": "one\ntwo\nthree\n" }, "base");
  const incoming = await commit(edits.incoming, "incoming");
  await git("reset", "--hard", base);
  const local = Object.keys(edits.local).length ? await commit(edits.local, "local") : base;
  const claims: WorkbenchGitIntegrationClaim[] = [];
  const session = new WorkbenchGitIntegrationSession({
    repository: new WorkbenchGitRepository(root), threadId: "thread-a", listClaims: async () => claims,
  });
  return { root, git, write, incoming, local, claims, session };
}

test("replay conflicts resolve through scratch files, and markers left behind are refused", async t => {
  const f = await fixture(t, { incoming: { "shared.txt": "theirs\n" }, local: { "shared.txt": "mine\n" } });
  const started = await f.session.start({ incoming: f.incoming, source, mode: "replay", carryOwn: false });
  const scratch = path.join(f.root, ".workbench", "integrate", "thread-a", "shared.txt");
  assert.match(started, /\.workbench\/integrate\/thread-a\/shared\.txt/u);
  assert.match(await fs.readFile(scratch, "utf8"), /^<{7}/mu);
  assert.equal(await f.git("status", "--porcelain"), "");
  await assert.rejects(f.session.resolve(), /Conflict markers remain/u);

  await fs.writeFile(scratch, "both\n");
  assert.match(await f.session.resolve(), /Run `wb git integrate apply`/u);
  await f.session.apply();
  assert.equal(await f.git("rev-parse", "HEAD~1"), f.incoming);
  assert.equal(await fs.readFile(path.join(f.root, "shared.txt"), "utf8"), "both\n");
  assert.equal(await f.git("status", "--porcelain"), "");
  await assert.rejects(f.session.view(), /no integration in progress/u);
});

test("apply refuses once HEAD moved after start", async t => {
  const f = await fixture(t, { incoming: { "shared.txt": "theirs\n" }, local: {} });
  await f.session.start({ incoming: f.incoming, source, mode: "replay", carryOwn: false });
  await f.write("other.txt", "late\n");
  await f.git("add", "other.txt");
  await f.git("commit", "-m", "late");
  await assert.rejects(f.session.apply(), /HEAD moved/u);
  assert.doesNotMatch(await f.session.view(), /Run `wb git integrate apply`/u);
});

test("a detached HEAD only fast-forwards, so commits only it holds are never left behind", async t => {
  const f = await fixture(t, { incoming: { "shared.txt": "theirs\n" }, local: { "notes.txt": "mine\n" } });
  await f.git("checkout", "-q", "--detach");
  await assert.rejects(f.session.start({ incoming: f.incoming, source, mode: "replay", carryOwn: false }), /Detached HEAD can only fast-forward/u);
  await f.git("checkout", "-q", "--detach", `${f.local}~1`);
  assert.match(await f.session.start({ incoming: f.incoming, source, mode: "replay", carryOwn: false }), /Ready: detached HEAD moves/u);
  await f.session.apply();
  assert.equal(await f.git("rev-parse", "HEAD"), f.incoming);
  await assert.rejects(f.git("symbolic-ref", "-q", "HEAD"));
});

test("a resolved replay of accepted proposals applies and carries the resolution into their proposals", async t => {
  const f = await fixture(t, { incoming: { "shared.txt": "theirs\n" }, local: {} });
  const controller = new WorkbenchGitCheckpointController();
  const identity = { cwd: f.root, threadId: "thread-a" };
  await controller.createAndStartPlan({ ...identity, intentName: "local", paths: ["notes.txt", "shared.txt"] });
  await f.write("notes.txt", "local\n");
  await f.write("shared.txt", "mine\n");
  const accept = async (paths: string[]) => {
    const { proposalId } = await controller.createProposal({ ...identity, title: "local", description: "", paths });
    await controller.commitProposal({ ...identity, proposalId, title: "local", description: "", includeNewer: false });
    return proposalId;
  };
  await accept(["notes.txt"]);
  const conflicting = await accept(["shared.txt"]);

  await f.session.start({ incoming: f.incoming, source, mode: "replay", carryOwn: false });
  await fs.writeFile(path.join(f.root, ".workbench", "integrate", "thread-a", "shared.txt"), "both\n");
  await f.session.resolve();
  await f.session.apply();
  const proposalCommit = (await (await WorkbenchGitRepository.open(f.root)).listRefsWithValues(GIT_ARC_THREAD_REFS))
    .find(({ ref }) => ref.endsWith(`/checkpoint-proposals/${conflicting}`))?.value;
  assert.ok(proposalCommit);
  assert.equal(await f.git("rev-parse", `${proposalCommit}^{tree}`), await f.git("rev-parse", "HEAD^{tree}"));
  assert.match(await f.git("log", "-1", "--format=%B", proposalCommit), new RegExp(await f.git("rev-parse", "HEAD"), "u"));
});

test("a sealed layer conflicting with incoming pauses in scratch, and its resolution lands in the tip, proposal and worktree", async t => {
  const f = await fixture(t, { incoming: { "shared.txt": "theirs\n" }, local: { "notes.txt": "local\n" } });
  const controller = new WorkbenchGitCheckpointController();
  const identity = { cwd: f.root, threadId: "thread-a" };
  await controller.createAndStartPlan({ ...identity, intentName: "layer", paths: ["shared.txt"] });
  await f.write("shared.txt", "mine\n");
  const { proposalId } = await controller.createProposal({ ...identity, title: "tooltip polish", description: "", paths: ["shared.txt"] });
  const { stackTip } = await controller.stackArc({ ...identity, title: "crafting ui" });
  f.claims.push({ threadId: "thread-a", paths: ["shared.txt"], stackTip: stackTip ?? null });

  assert.match(await f.session.start({ incoming: f.incoming, source, mode: "replay", carryOwn: true }), /tooltip polish/u);
  const scratch = path.join(f.root, ".workbench", "integrate", "thread-a", "shared.txt");
  assert.match(await fs.readFile(scratch, "utf8"), /^<{7}/mu);
  await fs.writeFile(scratch, "both\n");
  assert.match(await f.session.resolve(), /Run `wb git integrate apply`/u);
  await f.session.apply();
  const repository = await WorkbenchGitRepository.open(f.root);
  const tip = (await new GitArcRegistry(repository).find({ threadId: "thread-a" }))?.stackTip;
  const proposal = (await repository.listRefsWithValues(GIT_ARC_THREAD_REFS))
    .find(({ ref }) => ref.endsWith(`/checkpoint-proposals/${proposalId}`))?.value;
  assert.ok(tip && proposal);
  assert.equal(await f.git("rev-parse", `${tip}^`), await f.git("rev-parse", "HEAD"));
  assert.deepEqual([await f.git("show", `${tip}:shared.txt`), await f.git("show", `${proposal}:shared.txt`)], ["both", "both"]);
  assert.equal(await fs.readFile(path.join(f.root, "shared.txt"), "utf8"), "both\n");
});

async function assertPendingWorkMoves(t: test.TestContext, local: Record<string, string>, mode: "replay" | "merge", seal: boolean) {
  const f = await fixture(t, { incoming: { "shared.txt": "theirs\n" }, local });
  const controller = new WorkbenchGitCheckpointController();
  const identity = { cwd: f.root, threadId: "thread-a" };
  await controller.createAndStartPlan({ ...identity, intentName: "layer", paths: ["shared.txt"] });
  await f.write("shared.txt", "mine\n");
  const { proposalId } = await controller.createProposal({ ...identity, title: "tooltip polish", description: "", paths: ["shared.txt"] });
  const stackTip = seal ? (await controller.stackArc({ ...identity, title: "crafting ui" })).stackTip ?? null : null;
  f.claims.push({ threadId: "thread-a", paths: ["shared.txt"], stackTip });

  assert.match(await f.session.start({ incoming: f.incoming, source, mode, carryOwn: true }), /tooltip polish/u);
  await fs.writeFile(path.join(f.root, ".workbench", "integrate", "thread-a", "shared.txt"), "both\n");
  await f.session.resolve();
  await f.session.apply();
  const repository = await WorkbenchGitRepository.open(f.root);
  const moved = seal
    ? (await new GitArcRegistry(repository).find({ threadId: "thread-a" }))?.stackTip
    : (await repository.listRefsWithValues(GIT_ARC_THREAD_REFS)).find(({ ref }) => ref.endsWith(`/checkpoint-proposals/${proposalId}`))?.value;
  assert.ok(moved);
  assert.equal(await f.git("rev-parse", `${moved}^`), await f.git("rev-parse", "HEAD"));
  assert.equal(await f.git("show", `${moved}:shared.txt`), "both");
  assert.equal(await fs.readFile(path.join(f.root, "shared.txt"), "utf8"), "both\n");
  assert.equal(await new GitArcHistoryRewriter(repository).resolveAlias(f.local), f.local, "the old HEAD stays in history, so nothing aliases it");
  await controller.commitProposal({ ...identity, proposalId, title: "tooltip polish", description: "", includeNewer: false });
  assert.equal(await f.git("show", "HEAD:shared.txt"), "both");
}

test("a merge integration moves a pending stack onto the merge commit, pausing on its conflicts", async t => {
  await assertPendingWorkMoves(t, { "notes.txt": "local\n" }, "merge", true);
});

test("a fast-forward moves a loose pending proposal onto the new HEAD, pausing on its conflicts", async t => {
  await assertPendingWorkMoves(t, {}, "replay", false);
});

test("only the caller's own dirty claimed files carry; other owners and unclaimed dirt block", async t => {
  const f = await fixture(t, { incoming: { "notes.txt": "one\ntwo\nthree\nfour\n", "shared.txt": "theirs\n" }, local: {} });
  await f.write("notes.txt", "zero\none\ntwo\nthree\n");
  await f.write("shared.txt", "dirty\n");
  f.claims.push({ threadId: "thread-a", paths: ["notes.txt"], stackTip: null }, { threadId: "thread-b", paths: ["shared.txt"], stackTip: null });
  await f.session.start({ incoming: f.incoming, source, mode: "replay", carryOwn: true });
  assert.match(await f.session.view(), /shared\.txt \(thread-b\)/u);
  await assert.rejects(f.session.apply(), /Dirty files block apply/u);
  assert.deepEqual(await f.session.waitAttempt(), { kind: "blocked" });

  f.claims.splice(1);
  assert.match(await f.session.view(), /Unclaimed dirty files block apply/u);
  await f.git("checkout", "--", "shared.txt");
  await f.session.apply();
  assert.equal(await f.git("rev-parse", "HEAD"), f.incoming);
  assert.equal(await fs.readFile(path.join(f.root, "notes.txt"), "utf8"), "zero\none\ntwo\nthree\nfour\n");
  assert.equal(await f.git("status", "--porcelain"), "M notes.txt");
});

test("a patch baseline sync replays newer commits onto the recorded baseline, and an update carries the patch onto a new pin", async t => {
  const f = await fixture(t, { incoming: { "shared.txt": "release 2\n" }, local: {} });
  const repository = new WorkbenchGitRepository(f.root);
  const pin = f.local;
  const patchFor = async (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) await f.write(file, content);
    await f.git("add", ".");
    await f.git("commit", "-m", "patched elsewhere");
    const patch = await regeneratePatch(repository, pin, "HEAD");
    await f.git("reset", "--hard", pin);
    return patch;
  };
  const patched = { "notes.txt": "one\npatched\nthree\n" };
  await f.git("reset", "--hard", await deriveBaseline(repository, pin, await patchFor(patched)));
  await f.write("local.txt", "local\n");
  await f.git("add", "local.txt");
  await f.git("commit", "-m", "local work");
  const baselineSource = { kind: "baseline" as const, name: "blitz", pin };

  const sync = (await planBaselineSync(repository, await f.git("rev-parse", "HEAD"), { pin, patch: await patchFor({ ...patched, "other.txt": "other\n" }) }))!;
  assert.match(await f.session.start({ incoming: sync.incoming, source: baselineSource, mode: "replay", carryOwn: false, replay: sync.replay }),
    /moving onto it and replaying 1 local commits[\s\S]*Run `wb git integrate apply`/u);
  await f.session.apply();
  assert.equal(await f.git("rev-parse", "HEAD~1"), sync.incoming);
  assert.deepEqual((await f.git("ls-tree", "--name-only", "HEAD")).split("\n").sort(), ["local.txt", "notes.txt", "other.txt", "shared.txt"]);

  const update = await planBaselineUpdate(repository, await f.git("rev-parse", "HEAD"), f.incoming);
  await f.session.start({ incoming: update.incoming, source: { ...baselineSource, pin: f.incoming }, mode: "replay", carryOwn: false, replay: update.replay });
  await f.session.apply();
  const moved = (await findDerivedBaseline(repository, await f.git("rev-parse", "HEAD")))!;
  assert.deepEqual({ pin: moved.pin, unrecorded: moved.unrecorded.map(({ metadata }) => metadata.message.trim()) },
    { pin: f.incoming, unrecorded: ["local work"] });
  assert.equal(await fs.readFile(path.join(f.root, "shared.txt"), "utf8"), "release 2\n");
  assert.equal(await fs.readFile(path.join(f.root, "notes.txt"), "utf8"), "one\npatched\nthree\n");
  assert.equal(await f.git("status", "--porcelain"), "");
});

test("local commits a peer already holds refuse replay and integrate by one merge commit instead", async t => {
  const f = await fixture(t, { incoming: { "shared.txt": "theirs\n" }, local: { "notes.txt": "local\n" } });
  await f.git("update-ref", "refs/remotes/wb-peer/main", f.local);
  await assert.rejects(f.session.start({ incoming: f.incoming, source, mode: "replay", carryOwn: false }), /--merge/u);
  await f.session.start({ incoming: f.incoming, source, mode: "merge", carryOwn: false });
  await f.session.apply();
  assert.deepEqual((await f.git("rev-list", "--parents", "-n", "1", "HEAD")).split(" ").slice(1), [f.local, f.incoming]);
  assert.equal(await f.git("status", "--porcelain"), "");
});
