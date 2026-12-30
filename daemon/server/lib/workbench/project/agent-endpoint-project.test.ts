/*
 * No production exports. Tests cwd resolution reporting projects that share the deepest matching root, and a thread
 * acting as its own project in nested repositories its checkout registers.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { WorkbenchProjectOption } from "workbench-shared/types";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { resolveAgentEndpointProjectFromProjects } from "./agent-endpoint-project";

const execFileAsync = promisify(execFile);

async function sharedRoot(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("wb-endpoint-project-");
  context.after(() => temporary.dispose());
  const checkout = path.join(temporary.path, "checkout");
  const sibling = path.join(temporary.path, "sibling");
  await fs.mkdir(path.join(checkout, "server"), { recursive: true });
  await fs.mkdir(sibling);
  const option = (id: WorkbenchProjectOption["id"], rootPaths: string[]): WorkbenchProjectOption => ({
    id, kind: "workspace", lastCommitTimeMs: null, name: id, relativePath: id, rootPath: rootPaths[0],
    roots: rootPaths.map((rootPath, index) => ({ id: `root-${index}`, isPrimary: index === 0, name: path.basename(rootPath), relativePath: path.basename(rootPath), rootPath })),
  });
  // Both include the checkout itself; the second also spans a sibling folder, as a multi-root workspace does.
  const projects = [option(testProjectIds.first, [checkout]), option(testProjectIds.second, [checkout, sibling])];
  return { cwd: path.join(checkout, "server"), projects };
}

test("subfolder cwd resolves the first tied project and reports the others sharing its root", async context => {
  const { cwd, projects } = await sharedRoot(context);
  const resolution = await resolveAgentEndpointProjectFromProjects(projects, cwd);
  assert.equal(resolution.project.id, testProjectIds.first);
  assert.deepEqual(resolution.sharedRootProjectIds, [testProjectIds.second]);
});

test("an owner thread's project wins the tie and the other project is still reported", async context => {
  const { cwd, projects } = await sharedRoot(context);
  const resolution = await resolveAgentEndpointProjectFromProjects(projects, cwd, { ownerProjectId: async () => testProjectIds.second });
  assert.equal(resolution.project.id, testProjectIds.second);
  assert.deepEqual(resolution.sharedRootProjectIds, [testProjectIds.first]);
});

test("a deeper project owns cwd outright without reporting shallower ones", async context => {
  const { cwd, projects } = await sharedRoot(context);
  const nested = { ...projects[0], id: testProjectIds.repo, rootPath: cwd, roots: [{ ...projects[0].roots[0], rootPath: cwd }] };
  const resolution = await resolveAgentEndpointProjectFromProjects([...projects, nested], cwd);
  assert.equal(resolution.project.id, testProjectIds.repo);
  assert.deepEqual(resolution.sharedRootProjectIds, []);
});

/** A checkout registering `vendor/lib` as a populated submodule, beside an unregistered clone; each catalogued as its own project. */
async function nestedCheckout(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("wb-endpoint-nested-");
  context.after(() => temporary.dispose());
  const checkout = await fs.realpath(temporary.path);
  const submodule = path.join(checkout, "vendor", "lib");
  const clone = path.join(checkout, "scratch", "clone");
  for (const repository of [checkout, submodule, clone]) {
    await fs.mkdir(path.join(repository, "src"), { recursive: true });
    await execFileAsync("git", ["init", "-q"], { cwd: repository });
  }
  await fs.writeFile(path.join(checkout, ".gitmodules"), "[submodule \"lib\"]\n\tpath = vendor/lib\n\turl = https://example.com/lib.git\n", "utf8");
  // Linked worktrees of the submodule inside the checkout: `lab` catalogued as its own project, `stray` not.
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
  await execFileAsync("git", [...identity, "commit", "-q", "--allow-empty", "-m", "start"], { cwd: submodule });
  const lab = path.join(checkout, "vendor", "lib+lab");
  const stray = path.join(checkout, "vendor", "lib+stray");
  for (const worktree of [lab, stray]) {
    await execFileAsync("git", ["worktree", "add", "-q", "-b", path.basename(worktree).slice(4), worktree], { cwd: submodule });
    await fs.mkdir(path.join(worktree, "src"));
  }
  const option = (id: WorkbenchProjectOption["id"], rootPath: string): WorkbenchProjectOption => ({
    id, kind: "git", lastCommitTimeMs: null, name: id, relativePath: id, rootPath,
    roots: [{ id: path.basename(rootPath), isPrimary: true, name: path.basename(rootPath), relativePath: ".", rootPath }],
  });
  return {
    submodule, clone, lab, stray,
    projects: [
      option(testProjectIds.first, checkout), option(testProjectIds.second, submodule), option(testProjectIds.repo, clone),
      option(testProjectIds.fixture, lab),
    ],
  };
}

test("a thread acting in a catalogued worktree of its own checkout's submodule acts as its own project", async context => {
  const { lab, projects } = await nestedCheckout(context);
  const resolution = await resolveAgentEndpointProjectFromProjects(projects, path.join(lab, "src"), { ownerProjectId: async () => testProjectIds.first });
  assert.equal(resolution.project.id, testProjectIds.first);
});

test("an uncatalogued linked worktree stays refused, even for the checkout's threads", async context => {
  const { stray, projects } = await nestedCheckout(context);
  await assert.rejects(resolveAgentEndpointProjectFromProjects(projects, path.join(stray, "src"), { ownerProjectId: async () => testProjectIds.first }),
    /unregistered project location/u);
});

test("a thread acting in a nested repository of its own checkout acts as its own project", async context => {
  const { submodule, projects } = await nestedCheckout(context);
  const resolution = await resolveAgentEndpointProjectFromProjects(projects, path.join(submodule, "src"), { ownerProjectId: async () => testProjectIds.first });
  assert.equal(resolution.project.id, testProjectIds.first);
});

test("the nested repository stays its own project for its own threads, other projects' threads and no thread", async context => {
  const { submodule, projects } = await nestedCheckout(context);
  const cwd = path.join(submodule, "src");
  for (const owner of [testProjectIds.second, testProjectIds.other, null]) {
    const resolution = await resolveAgentEndpointProjectFromProjects(projects, cwd, { ownerProjectId: async () => owner });
    assert.equal(resolution.project.id, testProjectIds.second);
  }
});

test("a clone the checkout does not register stays its own project even for the checkout's threads", async context => {
  const { clone, projects } = await nestedCheckout(context);
  const resolution = await resolveAgentEndpointProjectFromProjects(projects, path.join(clone, "src"), { ownerProjectId: async () => testProjectIds.first });
  assert.equal(resolution.project.id, testProjectIds.repo);
});
