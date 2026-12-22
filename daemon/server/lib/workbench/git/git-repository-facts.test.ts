/* No exports. Protect repository discovery read from Git's own files: identical to `rev-parse`, and Git's call whenever unsure. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import WorkbenchTemporaryDirectory from "../WorkbenchTemporaryDirectory";
import { gitProcesses } from "./GitProcessHost";
import gitRepositoryFacts, { resolveGitRepositoryRoot } from "./git-repository-facts";

const execute = promisify(execFile);

async function git(cwd: string, args: string[]) {
  return (await execute("git", args, { cwd, encoding: "utf8", windowsHide: true })).stdout;
}

async function scratch(context: TestContext) {
  const directory = await WorkbenchTemporaryDirectory.create("repository-facts-");
  context.after(async () => await directory.dispose());
  return await fs.realpath(directory.path);
}

async function revParseFacts(root: string) {
  const lines = (await git(root, [
    "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--git-path", "objects", "--show-object-format", "--show-ref-format",
  ])).split(/\r?\n/u).map(line => line.trim());
  return {
    gitDirectory: path.resolve(lines[0]!), commonDirectory: path.resolve(lines[1]!), objectsDirectory: path.resolve(lines[2]!),
    format: lines[3], refFormat: lines[4] === "reftable" ? "reftable" : "files",
  };
}

test("plain repository roots resolve from Git's own files exactly as rev-parse reports them, spawning nothing", async context => {
  const base = await scratch(context);
  for (const [object, refs] of [["sha1", "files"], ["sha256", "reftable"]] as const) {
    const root = path.join(base, `${object}-${refs}`);
    try {
      await git(base, ["init", "-q", `--object-format=${object}`, `--ref-format=${refs}`, root]);
    } catch (error) {
      if (refs === "reftable" && error instanceof Error && /ref-format|reftable/iu.test(error.message)) continue;
      throw error;
    }
    const spawns = context.mock.method(gitProcesses, "runText");
    assert.equal(await resolveGitRepositoryRoot(root, process.env, candidate => candidate === root), root);
    const facts = await gitRepositoryFacts(root);
    assert.equal(spawns.mock.callCount(), 0, `${object}/${refs} discovery spawned Git`);
    spawns.mock.restore();
    const { idLength, ...comparable } = facts;
    assert.deepEqual(comparable, await revParseFacts(root));
    assert.equal(idLength, object === "sha1" ? 40 : 64);
  }
});

test("roots Git would place differently are left to rev-parse", async context => {
  const base = await scratch(context);
  const main = path.join(base, "main");
  await git(base, ["init", "-q", main]);
  await git(main, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base"]);
  const linked = path.join(base, "linked");
  await git(main, ["worktree", "add", "-q", linked]);
  const inside = path.join(main, "folder");
  await fs.mkdir(inside);
  const configured = path.join(base, "configured");
  await git(base, ["init", "-q", configured]);
  await git(configured, ["config", "extensions.worktreeConfig", "true"]);
  const cases: Array<[string, string, NodeJS.ProcessEnv]> = [
    ["linked worktree", linked, process.env],
    ["subfolder", inside, process.env],
    ["unknown extension", configured, process.env],
    ["GIT_DIR", main, { ...process.env, GIT_DIR: path.join(main, ".git") }],
  ];
  for (const [label, cwd, env] of cases) {
    const spawns = context.mock.method(gitProcesses, "runText");
    const expected = path.resolve((await git(cwd, ["rev-parse", "--show-toplevel"])).trim());
    const before = spawns.mock.callCount();
    assert.equal(await resolveGitRepositoryRoot(cwd, env, () => false), expected, label);
    assert.ok(spawns.mock.callCount() > before, `${label} was not left to Git`);
    spawns.mock.restore();
  }
});
