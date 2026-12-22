/*
 * Exports: none. Protect both ends of a thread mirror between two clones: an install never overwrites the peer's other
 * uncommitted work, lands claims as a replica peer threads collide with, travels through each side's line-ending filters,
 * returns leaving paths to the peer's HEAD unless changed there, keeps mirrored ignored files; a command's pull-back
 * writes only paths unchanged at the source since the push.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { promisify } from "node:util";
import type { GitMirrorClaim } from "workbench-shared/workbench/git/git-mirror-contracts";
import { DaemonIdSchema, ProjectIdSchema } from "workbench-shared/workbench/identity";
import GitArcMirror from "./GitArcMirror";
import GitArcRegistry from "./GitArcRegistry";
import GitTestFixtureCache from "./GitTestFixtureCache";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitPeerTransport from "./WorkbenchGitPeerTransport";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import { CONTROLLER_BASE_FIXTURE } from "./GitArcControllerTestFixtures";

const fixtures = new GitTestFixtureCache();
const execute = promisify(execFile);
const sourceAddress = { daemonId: DaemonIdSchema.parse("00000000-0000-4000-8000-000000000001"), projectId: ProjectIdSchema.parse("source") };
const peerAddress = { daemonId: DaemonIdSchema.parse("00000000-0000-4000-8000-000000000002"), projectId: ProjectIdSchema.parse("peer") };
const facts = { platform: process.platform, shell: null };
const signal = new AbortController().signal;

const git = async (cwd: string, ...args: string[]) => (await execute("git", args, {
  cwd, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
})).stdout.trim();
const read = async (root: string, file: string) => (await fs.readFile(path.join(root, file), "utf8")).replace(/\r\n/gu, "\n");
const exists = async (root: string, file: string) => await fs.access(path.join(root, file)).then(() => true, () => false);
const active = (...paths: string[]): GitMirrorClaim[] => paths.map(claimed => ({ path: claimed, kind: "active" }));

async function pair(t: test.TestContext) {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  t.after(fixture.dispose);
  const peerRoot = path.join(fixture.bundleRoot, "peer");
  await git(fixture.bundleRoot, "clone", "--quiet", fixture.root, peerRoot);
  const source = await WorkbenchGitRepository.open(fixture.root);
  const peer = await WorkbenchGitRepository.open(peerRoot);
  /** Streams one send from `from` into `to`'s staging ref, as the app relay would. */
  const deliver = async (from: WorkbenchGitRepository, to: WorkbenchGitRepository, fromAddress: typeof sourceAddress, sent: { sendId: string; sendRef: string }) => {
    const { bundle, done } = await new WorkbenchGitPeerTransport(from).bundleMirror(sent.sendRef, [], signal);
    const chunks: Buffer[] = [];
    for await (const chunk of bundle) chunks.push(Buffer.from(chunk as Uint8Array));
    await done;
    await from.deleteRef(sent.sendRef);
    return await new WorkbenchGitPeerTransport(to).receiveMirror(fromAddress, sent.sendRef, sent.sendId, Readable.from([Buffer.concat(chunks)]), signal);
  };
  const install = async (claims: GitMirrorClaim[], ignoredRoots: string[] = []) => {
    const exported = await new GitArcMirror(source).exportInstall("sender", {
      title: "sender", hostname: "desktop", rootPath: fixture.root, ignoredRoots, claims,
    });
    assert.equal(exported.manifest.kind, "install");
    const staged = await deliver(source, peer, sourceAddress, exported);
    return await new GitArcMirror(peer).receiveInstall(sourceAddress, exported.manifest as Extract<typeof exported.manifest, { kind: "install" }>, staged, facts);
  };
  const held = async () => (await new GitArcRegistry(peer).list())
    .find(entry => entry.threadId === "sender" && entry.phase !== "resolved")?.claimedPaths ?? null;
  return { sourceRoot: fixture.root, peerRoot, source, peer, deliver, install, held };
}

test("installs spare the peer's other work, collide with its threads, follow its filters, and leave paths as they found them", async t => {
  const { sourceRoot, peerRoot, peer, install, held } = await pair(t);
  await fs.writeFile(path.join(sourceRoot, "one.txt"), "source one\nsecond line\n");
  await fs.writeFile(path.join(sourceRoot, "new.txt"), "brand new\n");
  await fs.writeFile(path.join(sourceRoot, ".gitignore"), "secret.env\n");
  await fs.writeFile(path.join(sourceRoot, "secret.env"), "TOKEN=1\n");
  await fs.writeFile(path.join(peerRoot, "two.txt"), "peer edit\n");

  const denied = await install(active("one.txt", "two.txt"));
  assert.deepEqual(denied.kind === "denied" ? denied.paths : denied, ["two.txt"]);
  assert.equal(await read(peerRoot, "two.txt"), "peer edit\n");
  assert.equal(await read(peerRoot, "one.txt"), "one\n");
  assert.equal(await held(), null);

  await git(peerRoot, "checkout", "--", "two.txt");
  await git(peerRoot, "config", "core.autocrlf", "true");
  const installed = await install(active("new.txt", "one.txt"), ["secret.env"]);
  assert.equal(installed.kind, "installed");
  assert.equal(await read(peerRoot, "one.txt"), "source one\nsecond line\n");
  // The peer's own filter checked it out; its blob still matches the source's.
  assert.ok((await fs.readFile(path.join(peerRoot, "one.txt"), "utf8")).includes("\r\n"));
  assert.ok(!(await fs.readFile(path.join(sourceRoot, "one.txt"), "utf8")).includes("\r\n"));
  assert.equal(await read(peerRoot, "secret.env"), "TOKEN=1\n");
  assert.deepEqual(await held(), ["new.txt", "one.txt"]);
  await assert.rejects(new WorkbenchGitCheckpointController().createAndStartPlan({
    cwd: peerRoot, threadId: "local", intentName: "peer work", paths: ["one.txt"],
  }));

  // new.txt leaves: the peer's HEAD lacks it, so it goes.
  assert.equal((await install(active("one.txt"), ["secret.env"])).kind, "installed");
  assert.equal(await exists(peerRoot, "new.txt"), false);
  assert.deepEqual(await held(), ["one.txt"]);

  await fs.writeFile(path.join(peerRoot, "one.txt"), "touched on the peer\n");
  const removed = await new GitArcMirror(peer).removeReplica("sender");
  assert.deepEqual(removed.kept.map(item => item.path), ["one.txt"]);
  assert.equal(await read(peerRoot, "one.txt"), "touched on the peer\n");
  assert.equal(await read(peerRoot, "secret.env"), "TOKEN=1\n");
  assert.equal(await held(), null);
  assert.equal(await new GitArcMirror(peer).read("sender"), null);
});

test("a pull-back writes the command's changes except paths changed at the source since the push", async t => {
  const { sourceRoot, peerRoot, source, peer, deliver, install } = await pair(t);
  await fs.writeFile(path.join(sourceRoot, "one.txt"), "unformatted\n");
  assert.equal((await install(active("one.txt"))).kind, "installed");

  const before = await peer.writeWorktreeTree("HEAD");
  await fs.writeFile(path.join(peerRoot, "one.txt"), "formatted\n");
  await fs.writeFile(path.join(peerRoot, "generated.txt"), "made by the command\n");
  await fs.writeFile(path.join(peerRoot, "two.txt"), "peer two\n");
  const after = await peer.writeWorktreeTree("HEAD");
  const exported = await new GitArcMirror(peer).exportPullBack("sender", before, after);
  assert.ok(exported);
  assert.equal(exported.paths, 3);

  await fs.writeFile(path.join(sourceRoot, "two.txt"), "source two\n");
  const staged = await deliver(peer, source, peerAddress, exported);
  const mirror = new GitArcMirror(source);
  const manifest = await mirror.readSend(staged.commit);
  assert.equal(manifest.kind, "pullBack");
  const applied = await mirror.applyPullBack("sender", manifest as Extract<typeof manifest, { kind: "pullBack" }>, staged);
  assert.equal(applied.written, 2);
  assert.deepEqual(applied.kept.map(item => item.path), ["two.txt"]);
  assert.equal(await read(sourceRoot, "one.txt"), "formatted\n");
  assert.equal(await read(sourceRoot, "generated.txt"), "made by the command\n");
  assert.equal(await read(sourceRoot, "two.txt"), "source two\n");
});
