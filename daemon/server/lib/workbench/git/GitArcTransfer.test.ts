/*
 * Exports: none. Protect arc transfers between folders: a stack, its unsealed proposal and dirty claimed files land as a
 * fresh receiver's own committable work under new ids while the sender stays unchanged; a stack HEAD moved past still
 * travels; and every refusal (moved HEAD, dirty or foreign-claimed paths, a receiver with arc work) changes nothing.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { DaemonIdSchema, ProjectIdSchema } from "workbench-shared/workbench/identity";
import GitArcRegistry from "./GitArcRegistry";
import GitArcStackController from "./GitArcStackController";
import GitArcTransfer from "./GitArcTransfer";
import GitTestFixtureCache, { type GitTestFixtureCopy } from "./GitTestFixtureCache";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitPeerTransport from "./WorkbenchGitPeerTransport";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import { STACK_OPERATIONS_FIXTURE, type StackFixtureState } from "./GitArcControllerTestFixtures";

const fixtures = new GitTestFixtureCache();
const controller = new WorkbenchGitCheckpointController();
const execute = promisify(execFile);
const sender = { daemonId: DaemonIdSchema.parse("00000000-0000-4000-8000-000000000001"), projectId: ProjectIdSchema.parse("sender") };
let fixture: GitTestFixtureCopy<StackFixtureState> | null = null;

before(async () => { fixture = await fixtures.copy(STACK_OPERATIONS_FIXTURE); }, { timeout: 30_000 });
after(async () => { await fixture?.dispose(); });

const git = async (cwd: string, ...args: string[]) => (await execute("git", args, {
  cwd, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
})).stdout.trim();
/** Worktree text as written, whatever line endings the machine's Git checks out. */
const read = async (root: string, file: string) => (await fs.readFile(path.join(root, file), "utf8")).replace(/\r\n/gu, "\n");

/** Exports `threadId`'s work from `branch` and streams it into a fresh clone, as the app relay would. */
async function sendToClone(branch: keyof StackFixtureState, threadId: string, name: string) {
  const root = path.join(fixture!.bundleRoot, fixture!.state[branch].root);
  const receiver = path.join(fixture!.bundleRoot, `receivers/${name}`);
  await git(fixture!.bundleRoot, "clone", "--quiet", root, receiver);
  const source = await WorkbenchGitRepository.open(root);
  const exported = await new GitArcTransfer(source).export(threadId);
  const { bundle, done } = await new WorkbenchGitPeerTransport(source).bundleArc(exported.sendRef, [], new AbortController().signal);
  const repository = await WorkbenchGitRepository.open(receiver);
  const chunks: Buffer[] = [];
  for await (const chunk of bundle) chunks.push(Buffer.from(chunk as Uint8Array));
  await done;
  await new WorkbenchGitPeerTransport(repository).receiveArc(sender, exported.sendRef, exported.transferId,
    Readable.from([Buffer.concat(chunks)]), new AbortController().signal);
  return { root, receiver, repository, exported, transfers: new GitArcTransfer(repository) };
}

test("a stack, its unsealed proposal and dirty claimed files land as the receiver's own committable work", async () => {
  const root = path.join(fixture!.bundleRoot, fixture!.state.stacked.root);
  await controller.addToArc({ cwd: root, threadId: "owner", paths: ["four.txt"] });
  await fs.writeFile(path.join(root, "four.txt"), "dirty four\n");
  const senderBefore = await new GitArcRegistry(await WorkbenchGitRepository.open(root)).find({ threadId: "owner" });

  const sent = await sendToClone("stacked", "owner", "full");
  assert.deepEqual(sent.exported.counts, { layers: 1, sealedProposals: 1, pendingProposals: 1, dirtyFiles: 1 });
  const receipt = await sent.transfers.import("receiver", sent.exported.transferId);

  assert.equal(receipt.layers, 1);
  assert.deepEqual(receipt.proposals.map(({ from }) => from), [fixture!.state.stacked.lower, fixture!.state.stacked.upper]);
  assert.ok(receipt.proposals.every(({ from, to }) => from !== to));
  assert.equal(await read(sent.receiver, "one.txt"), "second\n");
  assert.equal(await read(sent.receiver, "four.txt"), "dirty four\n");
  assert.deepEqual(await sent.transfers.list(), []);

  const entry = await new GitArcRegistry(sent.repository).find({ threadId: "receiver" });
  assert.ok(entry?.stackTip);
  assert.deepEqual(entry.claimedPaths, ["four.txt", "one.txt"]);
  assert.deepEqual(entry.activeClaimedPaths, ["four.txt", "one.txt"]);
  const [layer, ...rest] = await new GitArcStackController(sent.repository).readChain(entry.stackTip);
  assert.equal(rest.length, 0);
  assert.equal(layer?.layer.threadId, "receiver");
  assert.equal(layer?.layer.title, "layer one");
  assert.deepEqual(layer?.layer.proposalIds, [receipt.proposals[0]!.to]);

  await controller.commitProposal({
    cwd: sent.receiver, threadId: "receiver", proposalId: receipt.proposals[0]!.to, title: "first", description: "", includeNewer: false,
  });
  assert.equal(await git(sent.receiver, "show", "HEAD:one.txt"), "first");
  assert.equal(await git(sent.receiver, "log", "-1", "--format=%s"), "first");

  const senderAfter = await new GitArcRegistry(await WorkbenchGitRepository.open(root)).find({ threadId: "owner" });
  assert.deepEqual(senderAfter, senderBefore);
});

test("a stack whose HEAD moved past its root travels rebuilt onto that HEAD", async () => {
  const sent = await sendToClone("sibling", "owner", "moved");
  assert.equal(sent.exported.manifest.layers[0]?.aliases.length, 1);
  const receipt = await sent.transfers.import("receiver", sent.exported.transferId);
  assert.equal(await read(sent.receiver, "one.txt"), "first\n");
  assert.equal(await read(sent.receiver, "two.txt"), "sibling\n");
  await controller.commitProposal({
    cwd: sent.receiver, threadId: "receiver", proposalId: receipt.proposals[0]!.to, title: "first", description: "", includeNewer: false,
  });
  assert.equal(await git(sent.receiver, "show", "HEAD:one.txt"), "first");
  assert.equal(await git(sent.receiver, "show", "HEAD:two.txt"), "sibling");
});

test("refused receives change nothing and leave the transfer staged", async () => {
  const sent = await sendToClone("stacked", "owner", "refusals");
  const { receiver, transfers, exported } = sent;
  const unchanged = async () => {
    assert.equal((await transfers.list()).length, 1);
    assert.equal(await new GitArcRegistry(sent.repository).find({ threadId: "receiver" }), null);
  };

  await fs.writeFile(path.join(receiver, "one.txt"), "local edit\n");
  await assert.rejects(transfers.import("receiver", exported.transferId), /uncommitted changes here: one\.txt/u);
  assert.equal(await read(receiver, "one.txt"), "local edit\n");
  await git(receiver, "checkout", "--", "one.txt");
  await unchanged();

  await controller.createAndStartPlan({ cwd: receiver, threadId: "other", intentName: "local work", paths: ["one.txt"] });
  await assert.rejects(transfers.import("receiver", exported.transferId), /Other threads hold carried paths: other \(one\.txt\)/u);
  await controller.releaseActiveClaim({ cwd: receiver, threadId: "other" });
  await unchanged();

  await controller.createAndStartPlan({ cwd: receiver, threadId: "receiver", intentName: "own work", paths: ["two.txt"] });
  await assert.rejects(transfers.import("receiver", exported.transferId), /already holds Git arc work/u);
  await controller.releaseActiveClaim({ cwd: receiver, threadId: "receiver" });

  await fs.writeFile(path.join(receiver, "two.txt"), "moved on\n");
  await git(receiver, "commit", "--quiet", "-am", "moved on");
  await assert.rejects(transfers.import("fresh", exported.transferId), /is not the sender's/u);
  assert.equal((await transfers.list()).length, 1);
  assert.equal(await read(receiver, "one.txt"), "one\n");
});

test("a thread with nothing pending has nothing to send", async () => {
  const root = path.join(fixture!.bundleRoot, fixture!.state.stacked.root);
  await assert.rejects(new GitArcTransfer(await WorkbenchGitRepository.open(root)).export("nobody"), /holds no arc work/u);
});
