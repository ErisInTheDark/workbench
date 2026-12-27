/*
 * Exports:
 * - No production exports; real Git tests protect patch-mode baselines: patches round-trip text, binary, added and deleted
 *   files to the same tree, baselines derive to one id on every clone, baseline searches find the commits after them,
 *   and patch records read from containing-repository commits.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";

import { deriveBaseline, findDerivedBaseline, patchTree, readPatchRecord, regeneratePatch } from "./git-patch-baseline";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]) {
  return (await execFileAsync("git", args, { cwd })).stdout.trim();
}

async function init(cwd: string) {
  await mkdir(cwd, { recursive: true });
  await git(cwd, "init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["core.autocrlf", "false"]]) {
    await git(cwd, "config", key!, value!);
  }
}

/** An upstream pin holding text and binary files, plus a clone of it standing in for another device. */
async function createUpstream(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-patch-baseline-");
  context.after(async () => await temporary.dispose());
  const base = await realpath(temporary.path);
  const upstream = path.join(base, "upstream");
  await init(upstream);
  await writeFile(path.join(upstream, "dom.rs"), "fn render() {}\n", "utf8");
  await writeFile(path.join(upstream, "old.txt"), "going away\n", "utf8");
  await writeFile(path.join(upstream, "logo.bin"), Buffer.from([0, 1, 2, 255, 0, 13, 10]));
  await git(upstream, "add", ".");
  await git(upstream, "commit", "-q", "-m", "upstream release");
  const pin = await git(upstream, "rev-parse", "HEAD");
  const device = path.join(base, "device");
  await git(base, "clone", "-q", upstream, device);
  return { base, device, pin, upstream };
}

test("a regenerated patch applies back to the exact tree, binary, added and deleted files included", async (context) => {
  const { pin, upstream } = await createUpstream(context);
  const nested = new WorkbenchGitRepository(upstream);
  await writeFile(path.join(upstream, "dom.rs"), "fn render() { paint(); }\n", "utf8");
  await writeFile(path.join(upstream, "new.rs"), "fn paint() {}\n", "utf8");
  await writeFile(path.join(upstream, "logo.bin"), Buffer.from([255, 0, 7, 13, 0]));
  await rm(path.join(upstream, "old.txt"));
  await git(upstream, "add", "-A");
  await git(upstream, "commit", "-q", "-m", "local patch work");
  const worked = await git(upstream, "rev-parse", "HEAD^{tree}");

  const patch = await regeneratePatch(nested, pin, "HEAD");
  assert.equal(await patchTree(nested, pin, patch), worked);
  assert.equal((await regeneratePatch(nested, pin, pin)).length, 0);
  assert.equal(await patchTree(nested, pin, Buffer.alloc(0)), await git(upstream, "rev-parse", `${pin}^{tree}`));
  await assert.rejects(patchTree(nested, await git(upstream, "rev-parse", "HEAD"), patch), /patch does not apply|already exists/u);
});

test("a pin plus patch derives one baseline id on every device, and the commits after it are the unrecorded ones", async (context) => {
  const { device, pin, upstream } = await createUpstream(context);
  const nested = new WorkbenchGitRepository(upstream);
  const patch = Buffer.from([
    "diff --git a/dom.rs b/dom.rs", "--- a/dom.rs", "+++ b/dom.rs", "@@ -1 +1 @@", "-fn render() {}", "+fn render() { paint(); }", "",
  ].join("\n"));
  const baseline = await deriveBaseline(nested, pin, patch);
  assert.equal(await deriveBaseline(new WorkbenchGitRepository(device), pin, patch), baseline);
  assert.equal(await git(upstream, "rev-parse", `${baseline}^`), pin);
  assert.equal(await findDerivedBaseline(nested, pin), null, "a raw pin holds no baseline");

  await git(upstream, "checkout", "-q", "-b", "workbench/patch", baseline);
  await writeFile(path.join(upstream, "new.rs"), "fn paint() {}\n", "utf8");
  await git(upstream, "add", "new.rs");
  await git(upstream, "commit", "-q", "-m", "add paint");
  const added = await git(upstream, "rev-parse", "HEAD");
  const found = await findDerivedBaseline(nested, added);
  assert.deepEqual({ baseline: found?.baseline, pin: found?.pin, unrecorded: found?.unrecorded.map(({ commit }) => commit) },
    { baseline, pin, unrecorded: [added] });
});

test("a containing repository's commit records a pin and its patch, and no patch file records no changes", async (context) => {
  const { base, pin } = await createUpstream(context);
  const wrapper = path.join(base, "wrapper");
  await init(wrapper);
  await mkdir(path.join(wrapper, "vendor", "patches"), { recursive: true });
  await writeFile(path.join(wrapper, "vendor", "patches", "dom.patch"), "patch bytes\n", "utf8");
  await git(wrapper, "add", "vendor/patches/dom.patch");
  await git(wrapper, "update-index", "--add", "--cacheinfo", `160000,${pin},vendor/dom`);
  await git(wrapper, "commit", "-q", "-m", "patched dom");
  const repository = new WorkbenchGitRepository(wrapper);
  const record = await readPatchRecord(repository, "HEAD", { path: "vendor/dom", patch: "vendor/patches/dom.patch" });
  assert.deepEqual({ pin: record?.pin, patch: record?.patch.toString("utf8") }, { pin, patch: "patch bytes\n" });
  assert.deepEqual(await readPatchRecord(repository, "HEAD", { path: "vendor/dom", patch: "vendor/patches/missing.patch" }),
    { pin, patch: Buffer.alloc(0) });
  assert.equal(await readPatchRecord(repository, "HEAD", { path: "vendor/other", patch: "vendor/patches/dom.patch" }), null);
});
