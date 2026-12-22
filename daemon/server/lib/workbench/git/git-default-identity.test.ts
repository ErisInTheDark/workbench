/*
 * No exports. Protect the process-wide default identity: reused while its config sources stand still, refreshed when any
 * changes, and lent only to repositories whose config holds the same bytes and needs no per-repository include.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { CONTROLLER_BASE_FIXTURE } from "./GitArcControllerTestFixtures";
import { gitProcesses } from "./GitProcessHost";
import GitTestFixtureCache from "./GitTestFixtureCache";
import gitDefaultIdentity from "./git-default-identity";
import gitRepositoryFacts from "./git-repository-facts";

const execute = promisify(execFile);
const fixtures = new GitTestFixtureCache();
const SETTLED = new Date(Date.now() - 3_600_000);

/** A repository whose global, XDG and system config live in its own scratch folder, none of them created yet. */
async function isolated(context: TestContext) {
  const fixture = await fixtures.copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(fixture.dispose);
  const home = path.join(fixture.temporaryRoot, "home");
  await fs.mkdir(home, { recursive: true });
  const env = {
    ...process.env,
    GIT_CONFIG_SYSTEM: path.join(fixture.temporaryRoot, "system-gitconfig"),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
  };
  const git = async (args: string[]) => await execute("git", args, { cwd: fixture.root, env, windowsHide: true });
  /** Files written well before a lookup, so it may be reused. */
  const settle = async (...files: string[]) => await Promise.all(files.map(async file => await fs.utimes(file, SETTLED, SETTLED)));
  const spawns = context.mock.method(gitProcesses, "runText");
  const name = async () => (await gitDefaultIdentity(fixture.root, env))?.author.name;
  return { env, fixture, git, home, name, settle, spawns };
}

test("an unchanged identity spawns no Git, and an edited include file refreshes it", async (context) => {
  const { fixture, git, name, settle, spawns } = await isolated(context);
  const included = path.join(fixture.temporaryRoot, "included.gitconfig");
  await fs.writeFile(included, "[user]\n\tname = Included\n");
  await git(["config", "include.path", included]);
  await settle(included, path.join(fixture.root, ".git", "config"));

  assert.equal(await name(), "Included");
  const afterLookup = spawns.mock.callCount();
  assert.equal(await name(), "Included");
  assert.equal(spawns.mock.callCount(), afterLookup, "an unchanged identity was looked up again");

  await fs.writeFile(included, "[user]\n\tname = Edited\n");
  assert.equal(await name(), "Edited");
});

test("newly created system and global config and changed env reach the identity", async (context) => {
  const { env, git, home, name, settle, fixture } = await isolated(context);
  await git(["config", "--unset", "user.name"]);
  await settle(path.join(fixture.root, ".git", "config"));
  await name();

  await fs.writeFile(env.GIT_CONFIG_SYSTEM, "[user]\n\tname = System\n");
  assert.equal(await name(), "System");
  await fs.writeFile(path.join(home, ".gitconfig"), "[user]\n\tname = Global\n");
  assert.equal(await name(), "Global");
  assert.equal((await gitDefaultIdentity(fixture.root, { ...env, GIT_AUTHOR_NAME: "From env" }))?.author.name, "From env");
});

test("a repository whose config holds the same bytes borrows the lookup until either config changes or an include appears", async (context) => {
  const { env, fixture, git, name, settle, spawns } = await isolated(context);
  const sibling = await fixtures.copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(sibling.dispose);
  const siblingConfig = path.join(sibling.root, ".git", "config");
  await fs.copyFile(path.join(fixture.root, ".git", "config"), siblingConfig);
  await settle(path.join(fixture.root, ".git", "config"), siblingConfig);
  const siblingName = async () => (await gitDefaultIdentity(sibling.root, env))?.author.name;

  const original = await name();
  await gitRepositoryFacts(sibling.root);
  const afterLookup = spawns.mock.callCount();
  assert.equal(await siblingName(), original);
  assert.equal(spawns.mock.callCount(), afterLookup, "identical repository config was looked up again");

  await execute("git", ["config", "user.name", "Sibling"], { cwd: sibling.root, env, windowsHide: true });
  await settle(siblingConfig);
  assert.equal(await siblingName(), "Sibling");
  assert.equal(await name(), original, "one repository's config edit reached another");

  await git(["config", "include.path", "relative.gitconfig"]);
  await fs.copyFile(path.join(fixture.root, ".git", "config"), siblingConfig);
  await settle(path.join(fixture.root, ".git", "config"), siblingConfig);
  await name();
  const afterInclude = spawns.mock.callCount();
  await siblingName();
  assert.ok(spawns.mock.callCount() > afterInclude, "a lookup whose includes resolve per repository was lent");
});

test("branch-conditional config is looked up every time", async (context) => {
  const { fixture, git, name, settle, spawns } = await isolated(context);
  await git(["config", "includeIf.onbranch:main.path", path.join(fixture.temporaryRoot, "branch.gitconfig")]);
  await settle(path.join(fixture.root, ".git", "config"));

  await name();
  const afterLookup = spawns.mock.callCount();
  await name();
  assert.ok(spawns.mock.callCount() > afterLookup, "a branch-dependent identity was reused");
});
