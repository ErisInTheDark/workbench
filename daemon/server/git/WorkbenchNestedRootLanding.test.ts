/*
 * Exports:
 * - No production exports; tests protect recording submodule HEAD moves as bump commits: fresh bumps, folds into the
 *   newest unpushed bump (squashing older ones, replaying later commits), pushed bumps and merges stopping folds, floating
 *   submodules recording nothing and detached checkouts reporting instead of moving. Patch-mode submodules land one
 *   patch-file commit per new commit and rebuild their baseline, report stale baselines, follow integrations that change
 *   their record when nothing needs replaying, and record pin moves as bumps that fold unless a patch landing builds on them.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";

import {
  deriveBaseline, findDerivedBaseline, isBaselineOf, patchTree, readPatchRecord, regeneratePatch,
} from "../lib/workbench/git/git-patch-baseline";
import WorkbenchGitRepository from "../lib/workbench/git/WorkbenchGitRepository";
import WorkbenchNestedRootLanding from "./WorkbenchNestedRootLanding";

const execFileAsync = promisify(execFile);
const landing = new WorkbenchNestedRootLanding({ runMany: async (_roots, operation) => await operation() });

async function git(cwd: string, ...args: string[]) {
  return (await execFileAsync("git", args, { cwd })).stdout.trim();
}

async function init(cwd: string) {
  await mkdir(cwd, { recursive: true });
  await git(cwd, "init", "-q", "-b", "main");
  await git(cwd, "config", "user.name", "Test");
  await git(cwd, "config", "user.email", "test@example.com");
}

async function commit(cwd: string, file: string, message: string) {
  await writeFile(path.join(cwd, file), `${message}\n`, "utf8");
  await git(cwd, "add", file);
  await git(cwd, "commit", "-q", "-m", message);
  return await git(cwd, "rev-parse", "HEAD");
}

/** A wrapper registering pinned `public` and floating `notes`, both committed at their first commits. */
async function createWrapper(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-nested-landing-");
  context.after(async () => await temporary.dispose());
  const wrapper = path.join(await realpath(temporary.path), "wrapper");
  await init(wrapper);
  const nested = { notes: path.join(wrapper, "notes"), public: path.join(wrapper, "public") };
  for (const root of Object.values(nested)) {
    await init(root);
    await commit(root, "readme.md", `${path.basename(root)} base`);
  }
  await writeFile(path.join(wrapper, ".gitmodules"), [
    "[submodule \"public\"]", "\tpath = public", "[submodule \"notes\"]", "\tpath = notes", "\tignore = all", "",
  ].join("\n"), "utf8");
  await git(wrapper, "add", ".gitmodules", "public", "notes");
  await git(wrapper, "commit", "-q", "-m", "add submodules");
  const subjects = async () => (await git(wrapper, "log", "--first-parent", "--format=%s")).split("\n");
  const pin = async (name: string) => await git(wrapper, "rev-parse", `HEAD:${name}`);
  const clean = async () => await git(wrapper, "status", "--porcelain", "--ignore-submodules=dirty") === "";
  return { clean, nested, pin, subjects, wrapper };
}

test("a pinned submodule's move lands one bump, and later moves fold into it while it is unpushed", async (context) => {
  const { clean, nested, pin, subjects, wrapper } = await createWrapper(context);
  const fix = await commit(nested.public, "login.ts", "fix login");
  const first = await landing.recordHeadMoves([nested.public]);
  assert.deepEqual([...first.values()], [{ checkout: wrapper, failure: null }]);
  assert.equal(await pin("public"), fix);
  assert.deepEqual(await subjects(), ["bump public", "add submodules"]);
  assert.equal(await clean(), true);

  await commit(wrapper, "deploy.ps1", "tooling change");
  const api = await commit(nested.public, "api.ts", "add api");
  await landing.recordHeadMoves([nested.public]);
  assert.equal(await pin("public"), api);
  assert.deepEqual(await subjects(), ["tooling change", "bump public", "add submodules"]);
  assert.equal(await git(wrapper, "log", "-1", "--format=%B", "HEAD~1"), "bump public\n\n- public: fix login\n- public: add api");
  assert.equal(await git(wrapper, "show", "HEAD:deploy.ps1"), "tooling change");
  assert.equal(await clean(), true);
});

test("older unpushed bumps squash into the newest, while a pushed bump stays and floating submodules record nothing", async (context) => {
  const { clean, nested, pin, subjects, wrapper } = await createWrapper(context);
  for (const message of ["first public change", "second public change"]) {
    await commit(nested.public, `${message}.md`, message);
    await git(wrapper, "add", "public");
    await git(wrapper, "commit", "-q", "-m", `update public: ${message}`);
    await commit(wrapper, `${message}.txt`, `wrapper work after ${message}`);
  }
  const third = await commit(nested.public, "third.md", "third public change");
  await landing.recordHeadMoves([nested.public]);
  assert.deepEqual(await subjects(), [
    "wrapper work after second public change", "bump public", "wrapper work after first public change", "add submodules",
  ]);
  assert.equal(await pin("public"), third);
  assert.equal(await git(wrapper, "show", "HEAD~2:first public change.txt"), "wrapper work after first public change");
  assert.equal(await clean(), true);

  await git(wrapper, "update-ref", "refs/remotes/origin/main", "HEAD");
  const fourth = await commit(nested.public, "fourth.md", "fourth public change");
  await landing.recordHeadMoves([nested.public]);
  assert.equal((await subjects())[0], "bump public");
  assert.equal(await git(wrapper, "rev-parse", "HEAD~1"), await git(wrapper, "rev-parse", "refs/remotes/origin/main"));
  assert.equal(await pin("public"), fourth);

  const head = await git(wrapper, "rev-parse", "HEAD");
  await commit(nested.notes, "idea.md", "floating idea");
  assert.deepEqual([...(await landing.recordHeadMoves([nested.notes])).keys()], []);
  assert.equal(await git(wrapper, "rev-parse", "HEAD"), head);
});

test("a merge after the newest bump starts a fresh one, since a fold never rewrites past a merge", async (context) => {
  const { nested, pin, subjects, wrapper } = await createWrapper(context);
  await commit(nested.public, "login.ts", "fix login");
  await landing.recordHeadMoves([nested.public]);
  await git(wrapper, "checkout", "-q", "-b", "side");
  await commit(wrapper, "side.txt", "side work");
  await git(wrapper, "checkout", "-q", "main");
  await git(wrapper, "merge", "-q", "--no-ff", "-m", "merge side", "side");
  const api = await commit(nested.public, "api.ts", "add api");
  await landing.recordHeadMoves([nested.public]);
  assert.deepEqual((await subjects()).slice(0, 3), ["bump public", "merge side", "bump public"]);
  assert.equal(await pin("public"), api);
});

/** A wrapper registering patch-mode `vendor/blitz` at its upstream pin, the submodule on that pin's empty-patch baseline. */
async function createPatchWrapper(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-patch-landing-");
  context.after(async () => await temporary.dispose());
  const wrapper = path.join(await realpath(temporary.path), "wrapper");
  const blitz = path.join(wrapper, "vendor", "blitz");
  await init(wrapper);
  await init(blitz);
  const pin = await commit(blitz, "dom.rs", "upstream dom");
  const nested = new WorkbenchGitRepository(blitz);
  await git(blitz, "checkout", "-q", "-b", "workbench/patch", await deriveBaseline(nested, pin, Buffer.alloc(0)));
  await writeFile(path.join(wrapper, ".gitmodules"), [
    "[submodule \"blitz\"]", "\tpath = vendor/blitz", "\tworkbench-patch = vendor/patches/blitz.patch", "",
  ].join("\n"), "utf8");
  await git(wrapper, "add", ".gitmodules");
  await git(wrapper, "update-index", "--add", "--cacheinfo", `160000,${pin},vendor/blitz`);
  await git(wrapper, "commit", "-q", "-m", "add blitz");
  const submodule = { path: "vendor/blitz", patch: "vendor/patches/blitz.patch" };
  const record = async (revision = "HEAD") => (await readPatchRecord(new WorkbenchGitRepository(wrapper), revision, submodule))!;
  const subjects = async () => (await git(wrapper, "log", "--first-parent", "--format=%s")).split("\n");
  const head = async (cwd: string) => await git(cwd, "rev-parse", "HEAD");
  const clean = async () => await git(wrapper, "status", "--porcelain", "--ignore-submodules=all") === "";
  /** Commits `message` into the patch file the way another device's recorded work arrives. */
  const recordElsewhere = async (file: string, message: string) => {
    await git(blitz, "checkout", "-q", "-b", `elsewhere-${file}`, await git(blitz, "rev-parse", "HEAD"));
    await commit(blitz, file, message);
    const patch = await regeneratePatch(nested, pin, "HEAD");
    await git(blitz, "checkout", "-q", "workbench/patch");
    await mkdir(path.join(wrapper, "vendor", "patches"), { recursive: true });
    await writeFile(path.join(wrapper, submodule.patch), patch);
    await git(wrapper, "add", submodule.patch);
    await git(wrapper, "commit", "-q", "-m", message);
    return await git(blitz, "rev-parse", `elsewhere-${file}^{tree}`);
  };
  return { blitz, clean, head, nested, pin, record, recordElsewhere, subjects, wrapper };
}

test("a patch-mode submodule lands each new commit as its own patch-file commit, then rebuilds its baseline", async (context) => {
  const { blitz, clean, head, nested, pin, record, subjects, wrapper } = await createPatchWrapper(context);
  await commit(blitz, "dom.rs", "fix dom");
  const fixed = await git(blitz, "rev-parse", "HEAD^{tree}");
  await commit(blitz, "paint.rs", "add paint");
  const worked = await git(blitz, "rev-parse", "HEAD^{tree}");
  assert.deepEqual([...(await landing.recordHeadMoves([blitz])).values()], [{ checkout: wrapper, failure: null }]);
  assert.deepEqual(await subjects(), ["add paint", "fix dom", "add blitz"]);
  assert.equal((await record()).pin, pin);
  assert.equal(await patchTree(nested, pin, (await record()).patch), worked);
  assert.equal(await patchTree(nested, pin, (await record("HEAD~1")).patch), fixed, "each landing carries its own commit's patch");
  assert.equal(await clean(), true);
  const rebuilt = await findDerivedBaseline(nested, await head(blitz));
  assert.deepEqual({ pin: rebuilt?.pin, unrecorded: rebuilt?.unrecorded.length, tree: await git(blitz, "rev-parse", "HEAD^{tree}") },
    { pin, unrecorded: 0, tree: worked });

  const recorded = await head(wrapper);
  await landing.recordHeadMoves([blitz]);
  assert.equal(await head(wrapper), recorded, "nothing new records nothing");
});

test("a patch-mode submodule that no longer builds on its checkout's patch reports a sync instead of recording", async (context) => {
  const { blitz, head, recordElsewhere, wrapper } = await createPatchWrapper(context);
  await recordElsewhere("other.rs", "other device work");
  const recorded = await head(wrapper);
  await commit(blitz, "dom.rs", "fix dom");
  const [report] = (await landing.recordHeadMoves([blitz])).values();
  assert.match(report?.failure ?? "", /wb git submodule sync blitz/u);
  assert.equal(await head(wrapper), recorded);
});

test("an integration changing a patch record moves a clean submodule onto its baseline, and leaves newer commits for sync", async (context) => {
  const { blitz, head, nested, record, recordElsewhere, wrapper } = await createPatchWrapper(context);
  const follow = async (fromSha: string) => {
    const result = await landing.recordIntegration(wrapper, { kind: "applied", mode: "fastForward", fromSha, toSha: await head(wrapper), warnings: [] });
    return result.kind === "applied" ? result : assert.fail(`integration became ${result.kind}`);
  };
  const before = await head(wrapper);
  const elsewhere = await recordElsewhere("other.rs", "other device work");
  assert.deepEqual((await follow(before)).warnings, []);
  assert.equal(await git(blitz, "rev-parse", "HEAD^{tree}"), elsewhere);
  const moved = (await findDerivedBaseline(nested, await head(blitz)))!;
  assert.equal(await isBaselineOf(nested, moved, await record()), true);
  assert.equal(moved.unrecorded.length, 0);

  await commit(blitz, "dom.rs", "local fix");
  const local = await head(blitz);
  const again = await head(wrapper);
  await recordElsewhere("more.rs", "more device work");
  const [warning] = (await follow(again)).warnings;
  assert.match(warning ?? "", /blitz stays on its old patch.*wb git submodule sync blitz/u);
  assert.equal(await head(blitz), local);
});

/** A patch wrapper with one landed patch commit, and `update`: a new upstream release with the baseline replayed onto it as an update session leaves it, then recorded. */
async function createPinUpdates(context: TestContext) {
  const { blitz, head, nested, record, subjects, wrapper } = await createPatchWrapper(context);
  await commit(blitz, "paint.rs", "add paint");
  await landing.recordHeadMoves([blitz]);
  const update = async (release: string) => {
    const baseline = (await findDerivedBaseline(nested, await head(blitz)))!.baseline;
    await git(blitz, "checkout", "-q", "main");
    const pin = await commit(blitz, "release.rs", release);
    await git(blitz, "checkout", "-q", "-B", "workbench/patch", pin);
    await git(blitz, "-c", "user.name=Test", "cherry-pick", "--allow-empty", "--keep-redundant-commits", baseline);
    assert.deepEqual(await landing.recordPatchPin(blitz), { checkout: wrapper, failure: null });
    assert.equal((await record()).pin, pin);
    assert.equal(await patchTree(nested, pin, (await record()).patch), await git(blitz, "rev-parse", "HEAD^{tree}"));
  };
  return { blitz, subjects, update, wrapper };
}

test("a pin record lands the replayed baseline as a bump, and later pin records fold into it while unpushed", async (context) => {
  const { subjects, update, wrapper } = await createPinUpdates(context);
  await update("release 2");
  assert.deepEqual(await subjects(), ["bump blitz", "add paint", "add blitz"]);
  await update("release 3");
  assert.deepEqual(await subjects(), ["bump blitz", "add paint", "add blitz"], "a later pin record folds into the unpushed bump");
  assert.match(await git(wrapper, "log", "-1", "--format=%b"), /- blitz: release 2\n- blitz: release 3/u);
});

test("a pin record after a patch landing that builds on the newest bump lands fresh", async (context) => {
  const { blitz, subjects, update } = await createPinUpdates(context);
  await update("release 2");
  await commit(blitz, "dom.rs", "fix dom");
  await landing.recordHeadMoves([blitz]);
  await update("release 3");
  assert.deepEqual(await subjects(), ["bump blitz", "fix dom", "bump blitz", "add paint", "add blitz"]);
});

test("a detached checkout reports why the pin was not recorded and stays where it was", async (context) => {
  const { nested, wrapper } = await createWrapper(context);
  await git(wrapper, "checkout", "-q", "--detach");
  const head = await git(wrapper, "rev-parse", "HEAD");
  await commit(nested.public, "login.ts", "fix login");
  const [report] = (await landing.recordHeadMoves([nested.public])).values();
  assert.match(report?.failure ?? "", /not on a branch/u);
  assert.equal(await git(wrapper, "rev-parse", "HEAD"), head);
});
