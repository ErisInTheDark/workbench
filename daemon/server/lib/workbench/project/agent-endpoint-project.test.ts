/* No production exports. Tests cwd resolution reporting projects that share the deepest matching root. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { WorkbenchProjectOption } from "workbench-shared/types";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { resolveAgentEndpointProjectFromProjects } from "./agent-endpoint-project";

async function sharedRoot(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("wb-endpoint-project-");
  context.after(() => temporary.dispose());
  const checkout = path.join(temporary.path, "checkout");
  const sibling = path.join(temporary.path, "sibling");
  await fs.mkdir(path.join(checkout, "server"), { recursive: true });
  await fs.mkdir(sibling);
  const option = (id: WorkbenchProjectOption["id"], rootPaths: string[]): WorkbenchProjectOption => ({
    id, kind: "workspace", lastCommitTimeMs: null, name: id, relativePath: id, rootPath: rootPaths[0]!,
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
  const nested = { ...projects[0]!, id: testProjectIds.repo, rootPath: cwd, roots: [{ ...projects[0]!.roots[0]!, rootPath: cwd }] };
  const resolution = await resolveAgentEndpointProjectFromProjects([...projects, nested], cwd);
  assert.equal(resolution.project.id, testProjectIds.repo);
  assert.deepEqual(resolution.sharedRootProjectIds, []);
});
