/*
 * Exports:
 * - No production exports; tests protect recording submodule HEAD moves as bump commits: fresh bumps, folds into the
 *   newest unpushed bump (squashing older ones, replaying later commits), pushed bumps and merges stopping folds, floating
 *   submodules recording nothing and detached checkouts reporting instead of moving.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";

import WorkbenchNestedRootLanding from "./WorkbenchNestedRootLanding";

const execFileAsync = promisify(execFile);
const landing = new WorkbenchNestedRootLanding({ run: async (_checkout, operation) => await operation() });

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

test("a detached checkout reports why the pin was not recorded and stays where it was", async (context) => {
  const { nested, wrapper } = await createWrapper(context);
  await git(wrapper, "checkout", "-q", "--detach");
  const head = await git(wrapper, "rev-parse", "HEAD");
  await commit(nested.public, "login.ts", "fix login");
  const [report] = (await landing.recordHeadMoves([nested.public])).values();
  assert.match(report?.failure ?? "", /not on a branch/u);
  assert.equal(await git(wrapper, "rev-parse", "HEAD"), head);
});
