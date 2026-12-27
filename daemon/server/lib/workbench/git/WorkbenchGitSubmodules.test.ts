/*
 * No production exports. Tests protect what submodule changes keep: a local copy's project identity and remote-tracking
 * refs, relative `.gitmodules` URLs resolved as Git does, and removal refusing to lose unpushed commits.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import WorkbenchGitSubmodules, { resolveSubmoduleUrl } from "./WorkbenchGitSubmodules";

const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();

async function repositories(context: TestContext, ...names: string[]) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-submodules-");
  context.after(async () => await temporary.dispose());
  const root = await realpath(temporary.path);
  return await Promise.all(names.map(async (name) => {
    const repo = path.join(root, name);
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"]]) await git(repo, "config", key!, value!);
    await git(repo, "commit", "-q", "--allow-empty", "-m", `${name} base`);
    return repo;
  }));
}

test("a local copy keeps its source's project identity: the network origin with its tracking refs, else a shared portable identity", async (context) => {
  const [wrapper, published, local] = await repositories(context, "wrapper", "published", "local");
  await git(published!, "remote", "add", "origin", "https://example.test/me/published.git");
  await git(published!, "update-ref", "refs/remotes/origin/main", await git(published!, "rev-parse", "HEAD"));
  await git(published!, "commit", "-q", "--allow-empty", "-m", "unpushed");
  const submodules = await WorkbenchGitSubmodules.open(wrapper!);

  const fromPublished = await submodules.copyLocal(await submodules.placeNew(wrapper!, "published"), published!, null, new AbortController().signal);
  assert.deepEqual({ url: fromPublished.url, identified: fromPublished.identified }, { url: "https://example.test/me/published.git", identified: null });
  const copy = path.join(wrapper!, "published");
  assert.equal(await git(copy, "remote", "get-url", "origin"), "https://example.test/me/published.git");
  // Tracking refs say what origin holds, never the source's local branches.
  assert.equal(await git(copy, "rev-parse", "refs/remotes/origin/main"), await git(published!, "rev-parse", "HEAD~1"));

  const fromLocal = await submodules.copyLocal(await submodules.placeNew(wrapper!, "local"), local!, null, new AbortController().signal);
  assert.deepEqual({ url: fromLocal.url, identified: fromLocal.identified }, { url: null, identified: local });
  assert.equal(await git(path.join(wrapper!, "local"), "config", "workbench.identity"), await git(local!, "config", "workbench.identity"));
});

test("relative submodule URLs resolve against the containing checkout's origin like Git", () => {
  assert.equal(resolveSubmoduleUrl("https://example.test/me/x.git", null), "https://example.test/me/x.git");
  assert.equal(resolveSubmoduleUrl("../tools.git", "https://example.test/me/wrapper.git"), "https://example.test/me/tools.git");
  assert.equal(resolveSubmoduleUrl("./vendor.git", "https://example.test/me/wrapper"), "https://example.test/me/wrapper/vendor.git");
  assert.equal(resolveSubmoduleUrl("../tools.git", "git@example.test:me/wrapper.git"), "git@example.test:me/tools.git");
  assert.throws(() => resolveSubmoduleUrl("../tools.git", null), /no origin/u);
});

test("removal refuses a commits-mode submodule holding commits no remote has", async (context) => {
  const [wrapper, upstream] = await repositories(context, "wrapper", "upstream");
  const submodules = await WorkbenchGitSubmodules.open(wrapper!);
  const place = await submodules.placeNew(wrapper!, "public");
  await submodules.cloneUrl(place, upstream!, null, new AbortController().signal);
  await submodules.register(place, { url: upstream!, floating: false, patch: null });
  const { submodule } = await submodules.find(wrapper!, "public");
  assert.equal(await submodules.removalLoss(place, submodule), null);
  await git(place.absolute, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "local only");
  assert.notEqual(await submodules.removalLoss(place, submodule), null);
});
