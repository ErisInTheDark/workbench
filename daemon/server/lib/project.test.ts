/*
 * Exports:
 * - No production exports; tests protect canonical checkout filtering, external aliases, hidden-folder skipping, clone exclusion,
 *   and untracked file marking.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import WorkbenchProjectRepository from "../database/project/WorkbenchProjectRepository";
import { installWorkbenchDatabaseSchema } from "../database/workbench-database-schema";

const execFileAsync = promisify(execFile);

async function git(...args: string[]) {
  return await execFileAsync("git", args, { windowsHide: true, encoding: "utf8" });
}

function normalizePath(filePath: string) {
  return filePath.replace(/\\/gu, "/");
}

test("preserves external Git aliases while suppressing indirect duplicates of direct roots", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-project-junction-");
  const temporaryRoot = temporary.path;
  const projectsRoot = path.join(temporaryRoot, "projects");
  const configuredProjectsRoot = path.join(temporaryRoot, "projects-link");
  const canonicalProjectRoot = path.join(temporaryRoot, "external", "canonical-target");
  const linkedProjectRoot = path.join(projectsRoot, "manyworld");
  const directProjectRoot = path.join(projectsRoot, "stories", "notekeeper+kaia");
  const indirectProjectRoot = path.join(projectsRoot, ".machine-cache", "v3", "projects", "opaque-hash");
  const storeOnlyProjectRoot = path.join(temporaryRoot, "external", "store-only");
  const storeOnlyLinkRoot = path.join(projectsRoot, ".machine-cache", "v3", "projects", "other-hash");
  const workbenchLibraryRoot = path.join(temporaryRoot, "library");
  const originalProjectsRoot = process.env.WORKBENCH_PROJECTS_ROOT;
  const originalWorkbenchLibraryRoot = process.env.WORKBENCH_LIBRARY_ROOT;

  context.after(async () => {
    if (originalProjectsRoot === undefined) {
      delete process.env.WORKBENCH_PROJECTS_ROOT;
    } else {
      process.env.WORKBENCH_PROJECTS_ROOT = originalProjectsRoot;
    }
    if (originalWorkbenchLibraryRoot === undefined) {
      delete process.env.WORKBENCH_LIBRARY_ROOT;
    } else {
      process.env.WORKBENCH_LIBRARY_ROOT = originalWorkbenchLibraryRoot;
    }
    await temporary.dispose();
  });

  await fs.mkdir(canonicalProjectRoot, { recursive: true });
  await fs.mkdir(directProjectRoot, { recursive: true });
  await git("init", "--quiet", canonicalProjectRoot);
  await git("init", "--quiet", directProjectRoot);
  await git("-C", directProjectRoot, "config", "remote.origin.url", "https://example.test/stories/notekeeper.git");
  await fs.mkdir(path.dirname(indirectProjectRoot), { recursive: true });
  await fs.mkdir(projectsRoot, { recursive: true });
  await fs.writeFile(path.join(canonicalProjectRoot, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  await fs.writeFile(path.join(directProjectRoot, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  await fs.writeFile(
    path.join(projectsRoot, "manyworld.code-workspace"),
    JSON.stringify({ folders: [{ path: "manyworld" }] }),
    "utf8",
  );
  await fs.symlink(canonicalProjectRoot, linkedProjectRoot, process.platform === "win32" ? "junction" : "dir");
  await fs.symlink(directProjectRoot, indirectProjectRoot, process.platform === "win32" ? "junction" : "dir");
  await fs.symlink(projectsRoot, configuredProjectsRoot, process.platform === "win32" ? "junction" : "dir");
  // Tool caches such as pnpm's store registry link to checkouts living outside every discovery folder.
  await fs.mkdir(storeOnlyProjectRoot, { recursive: true });
  await git("init", "--quiet", storeOnlyProjectRoot);
  await fs.symlink(storeOnlyProjectRoot, storeOnlyLinkRoot, process.platform === "win32" ? "junction" : "dir");

  process.env.WORKBENCH_PROJECTS_ROOT = configuredProjectsRoot;
  process.env.WORKBENCH_LIBRARY_ROOT = workbenchLibraryRoot;
  const { discoverProjectIdentities, resolveDiscoveredProject, resolveProjectRootFromProjects } = await import("./project");
  const { resolveAgentEndpointProjectFromProjects } = await import("./workbench/project/agent-endpoint-project");
  const canonicalRootPath = normalizePath(await fs.realpath(canonicalProjectRoot));
  const database = new Database(":memory:");
  context.after(() => database.close());
  installWorkbenchDatabaseSchema(database);
  const repository = new WorkbenchProjectRepository(database);
  const projects = repository.reconcile(await discoverProjectIdentities([configuredProjectsRoot])).catalog.map(record => record.project);

  const gitProject = projects.find((project) => project.kind === "git" && project.relativePath === "manyworld");
  assert.ok(gitProject);
  assert.equal(gitProject.name, "manyworld");
  assert.equal(gitProject.relativePath, "manyworld");
  assert.equal(gitProject.rootPath, canonicalRootPath);
  assert.equal(gitProject.roots[0]?.relativePath, "manyworld");
  assert.equal(gitProject.roots[0]?.rootPath, canonicalRootPath);

  const resolvedCatalogProject = await resolveDiscoveredProject(gitProject);
  assert.equal(normalizePath(resolvedCatalogProject.root), canonicalRootPath);
  assert.equal(resolvedCatalogProject.roots[0]?.name, "manyworld");
  assert.equal(resolvedCatalogProject.roots[0]?.relativePath, "manyworld");

  const resolvedGitProject = await resolveProjectRootFromProjects(projects, gitProject.id);
  assert.equal(normalizePath(resolvedGitProject.root), canonicalRootPath);

  const workspaceProject = projects.find((project) => project.kind === "workspace" && project.relativePath === "manyworld.code-workspace");
  assert.ok(workspaceProject);
  assert.equal(workspaceProject.roots[0]?.relativePath, "manyworld");
  assert.equal(workspaceProject.roots[0]?.rootPath, canonicalRootPath);

  const resolvedWorkspaceProject = await resolveDiscoveredProject(workspaceProject);
  assert.equal(normalizePath(resolvedWorkspaceProject.root), canonicalRootPath);
  assert.equal(normalizePath(resolvedWorkspaceProject.roots[0]?.root ?? ""), canonicalRootPath);

  const directProject = projects.find((project) => project.kind === "git" && project.relativePath === "stories/notekeeper+kaia");
  assert.ok(directProject);
  assert.equal(normalizePath(directProject.rootPath), normalizePath(await fs.realpath(directProjectRoot)));
  assert.equal(
    projects.some((project) => project.kind === "git" && project.relativePath === ".machine-cache/v3/projects/opaque-hash"),
    false,
  );
  const storeOnlyRootPath = normalizePath(await fs.realpath(storeOnlyProjectRoot));
  assert.equal(projects.some(project => project.rootPath === storeOnlyRootPath), false,
    "a checkout reachable only through a hidden tool folder must not become a project");

  // The git and workspace projects share one root; only the owner's project breaks that tie.
  const unowned = await resolveAgentEndpointProjectFromProjects(projects, canonicalProjectRoot);
  for (const owner of [gitProject, workspaceProject]) {
    const owned = await resolveAgentEndpointProjectFromProjects(projects, canonicalProjectRoot, { ownerProjectId: async () => owner.id });
    assert.equal(owned.project.id, owner.id);
  }
  const foreignOwner = await resolveAgentEndpointProjectFromProjects(projects, canonicalProjectRoot, { ownerProjectId: async () => directProject.id });
  assert.equal(foreignOwner.project.id, unowned.project.id);

  const agentProject = await resolveAgentEndpointProjectFromProjects(projects, indirectProjectRoot);
  assert.equal(agentProject.project.id, directProject.id);
  assert.equal(normalizePath(agentProject.project.rootPath), normalizePath(await fs.realpath(directProjectRoot)));

  const identified = await discoverProjectIdentities([configuredProjectsRoot]);
  assert.equal(identified.data.filter(project => project.kind === "git" && project.rootPath === directProject.rootPath).length, 1);
  assert.ok(identified.data.some(project => project.kind === "git" && project.rootPath === canonicalRootPath));
  const identifiedDirect = identified.data.find(project => project.kind === "git" && project.rootPath === directProject.rootPath)!;
  assert.equal(repository.resolve(identifiedDirect.identityKey), directProject.id);
  const directAlias = identified.aliases.find(alias => alias.alias === directProject.relativePath);
  assert.equal(directAlias?.identityKey, identifiedDirect.identityKey);
  assert.ok(directAlias?.locationKey);

  // Every daemon catalogues itself and the library even with no discovery folders.
  const empty = await discoverProjectIdentities([]);
  assert.deepEqual(empty.data.map(project => [project.kind, project.identityKey]), [
    ["daemon", "daemon"], ["workbench-library", "workbench-library"],
  ]);
  assert.deepEqual(empty.discoveryRoots, []);
  const additionalFolder = path.join(temporaryRoot, "additional");
  await fs.mkdir(additionalFolder);
  await git("init", "--quiet", additionalFolder);
  const combined = await discoverProjectIdentities([configuredProjectsRoot, additionalFolder]);
  assert.equal(combined.data.filter(project => project.kind === "git"
    && project.rootPath === normalizePath(additionalFolder)).length, 1);
  assert.ok(combined.aliases.some(alias => alias.alias.startsWith("root-2/")));
  assert.deepEqual(combined.discoveryRoots, [configuredProjectsRoot, additionalFolder]);

  await fs.writeFile(path.join(projectsRoot, "incomplete.code-workspace"), JSON.stringify({
    folders: [{ path: "manyworld" }, { path: "missing-member" }],
  }));
  const incompleteWarnings: string[] = [];
  const incompleteWarning = context.mock.method(console, "warn", (message: string) => incompleteWarnings.push(message));
  const incomplete = await discoverProjectIdentities([configuredProjectsRoot]);
  incompleteWarning.mock.restore();
  assert.ok(!incomplete.data.some(project => project.relativePath === "incomplete.code-workspace"),
    "a missing member must not give a workspace the identity of a smaller set");
  assert.ok(incompleteWarnings.length > 0);
  assert.equal(incomplete.complete, false);
  await fs.unlink(path.join(projectsRoot, "incomplete.code-workspace"));

  const cloneRoot = path.join(projectsRoot, "ordinary-clone");
  await fs.mkdir(cloneRoot);
  await git("init", "--quiet", cloneRoot);
  await git("-C", cloneRoot, "config", "remote.origin.url", "git@example.test:stories/notekeeper.git");
  const warnings: string[] = [];
  const warning = context.mock.method(console, "warn", (message: string) => warnings.push(message));
  const ambiguous = await discoverProjectIdentities([configuredProjectsRoot]);
  assert.ok(ambiguous.observedKeys.includes(identifiedDirect.identityKey));
  assert.equal(warnings.length, 0);
  assert.ok(ambiguous.data.some(project => project.rootPath === directProject.rootPath));
  assert.ok(ambiguous.data.some(project => project.rootPath === normalizePath(cloneRoot)));
  assert.ok(ambiguous.data.some(project => project.rootPath === canonicalRootPath));
  const repeatedAmbiguous = await discoverProjectIdentities([configuredProjectsRoot]);
  assert.equal(warnings.length, 0);
  assert.ok(repeatedAmbiguous.data.some(project => project.rootPath === directProject.rootPath));
  assert.ok(repeatedAmbiguous.data.some(project => project.rootPath === normalizePath(cloneRoot)));

  const emptyMarkerRoot = path.join(projectsRoot, "empty-marker");
  const partialMarkerRoot = path.join(projectsRoot, "partial-marker");
  await fs.mkdir(path.join(emptyMarkerRoot, ".git"), { recursive: true });
  await fs.mkdir(path.join(partialMarkerRoot, ".git"), { recursive: true });
  await fs.writeFile(path.join(partialMarkerRoot, ".git", "blank.txt"), "");
  await fs.writeFile(path.join(projectsRoot, "placeholder.code-workspace"),
    JSON.stringify({ folders: [{ path: "empty-marker" }] }));
  await assert.rejects(git("-C", cloneRoot, "rev-parse", "--verify", "HEAD"),
    "The valid clone fixture must still have an unborn HEAD");
  const withPlaceholders = await discoverProjectIdentities([configuredProjectsRoot]);
  assert.ok(withPlaceholders.data.some(project => project.kind === "git"
    && project.rootPath === normalizePath(cloneRoot)), "An unborn repository must remain discoverable");
  assert.ok(withPlaceholders.data.some(project => project.kind === "workspace"
    && project.rootPath === normalizePath(emptyMarkerRoot)), "The separate workspace must remain discoverable");
  assert.ok(!withPlaceholders.data.some(project => project.kind === "git"
    && [normalizePath(emptyMarkerRoot), normalizePath(partialMarkerRoot)].includes(project.rootPath)),
  "Folders with incomplete .git markers must not become Git projects");
  assert.equal(withPlaceholders.complete, true);
  assert.equal(warnings.length, 0, "Incomplete .git markers must not trigger repeated worktree warnings");

  await git("-C", canonicalProjectRoot, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--quiet", "--allow-empty", "-m", "fixture");
  const linkedWorktree = path.join(canonicalProjectRoot, "linked-worktree");
  await git("-C", canonicalProjectRoot, "worktree", "add", "--quiet", "--detach", linkedWorktree);
  await fs.writeFile(path.join(projectsRoot, "linked.code-workspace"), JSON.stringify({ folders: [{ path: linkedWorktree }] }));
  const withWorktrees = await discoverProjectIdentities([configuredProjectsRoot]);
  assert.ok(withWorktrees.data.some(project => project.relativePath === "linked.code-workspace"));
  assert.ok(withWorktrees.data.some(project => project.rootPath === normalizePath(linkedWorktree)));
  assert.ok(!withWorktrees.excludedRootPaths.includes(normalizePath(linkedWorktree)));
  await assert.rejects(
    resolveAgentEndpointProjectFromProjects(projects, linkedWorktree),
    /unregistered|excluded/i,
  );
  const linkedProjects = repository.reconcile(withWorktrees).catalog.map(record => record.project);
  assert.equal((await resolveAgentEndpointProjectFromProjects(linkedProjects, linkedWorktree)).cwd, linkedWorktree);
  warning.mock.restore();
});

test("pinned checkouts are catalogued outside discovery folders exactly once", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-project-pinned-");
  const originalWorkbenchLibraryRoot = process.env.WORKBENCH_LIBRARY_ROOT;
  context.after(async () => {
    if (originalWorkbenchLibraryRoot === undefined) delete process.env.WORKBENCH_LIBRARY_ROOT;
    else process.env.WORKBENCH_LIBRARY_ROOT = originalWorkbenchLibraryRoot;
    await temporary.dispose();
  });
  process.env.WORKBENCH_LIBRARY_ROOT ??= path.join(temporary.path, "library");
  const { discoverProjectIdentities } = await import("./project");
  const discoveryFolder = path.join(temporary.path, "projects");
  const inside = path.join(discoveryFolder, "inside");
  const outside = path.join(temporary.path, "elsewhere", "workbench");
  for (const root of [inside, outside]) {
    await fs.mkdir(root, { recursive: true });
    await git("init", "--quiet", root);
  }
  const gitRoots = async (pinnedRoots: string[]) => (await discoverProjectIdentities([discoveryFolder], undefined, { pinnedRoots }))
    .data.filter(project => project.kind === "git").map(project => normalizePath(project.rootPath));
  const outsidePath = normalizePath(await fs.realpath(outside));
  const insidePath = normalizePath(await fs.realpath(inside));
  assert.equal((await gitRoots([])).includes(outsidePath), false);
  assert.equal((await gitRoots([outside])).filter(root => root === outsidePath).length, 1);
  assert.equal((await gitRoots([inside])).filter(root => root === insidePath).length, 1);
  const warning = context.mock.method(console, "warn", () => undefined);
  assert.deepEqual(await gitRoots([path.join(temporary.path, "not-a-checkout")]), [insidePath]);
  assert.equal(warning.mock.callCount(), 1, "A broken pinned root must be reported, not silently dropped");
});

test("a portable identity groups copies across paths, beats a later origin, and is catalogued", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-project-portable-");
  const originalWorkbenchLibraryRoot = process.env.WORKBENCH_LIBRARY_ROOT;
  context.after(async () => {
    if (originalWorkbenchLibraryRoot === undefined) delete process.env.WORKBENCH_LIBRARY_ROOT;
    else process.env.WORKBENCH_LIBRARY_ROOT = originalWorkbenchLibraryRoot;
    await temporary.dispose();
  });
  process.env.WORKBENCH_LIBRARY_ROOT ??= path.join(temporary.path, "library");
  const { discoverProjectIdentities } = await import("./project");
  const discoveryFolder = path.join(temporary.path, "projects");
  const identity = "0f5c2a4e-1b2c-4d3e-8f90-123456789abc";
  const copies = [path.join(discoveryFolder, "wb"), path.join(discoveryFolder, "wb-2")];
  for (const root of copies) {
    await fs.mkdir(root, { recursive: true });
    await git("init", "--quiet", root);
    await git("-C", root, "config", "workbench.identity", identity);
  }
  await git("-C", copies[1]!, "config", "remote.origin.url", "https://example.test/owner/wb.git");
  const discovered = await discoverProjectIdentities([discoveryFolder]);
  assert.deepEqual(discovered.data.filter(project => project.kind === "git").map(project => project.identityKey),
    [`portable://${identity}`, `portable://${identity}`]);
  const database = new Database(":memory:");
  context.after(() => database.close());
  installWorkbenchDatabaseSchema(database);
  const catalogued = new WorkbenchProjectRepository(database).reconcile(discovered).catalog;
  assert.equal(catalogued.filter(record => record.project.kind === "git").length, 2);
});

test("project trees mark exactly the files Git does not track as untracked", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-project-untracked-");
  const originalWorkbenchLibraryRoot = process.env.WORKBENCH_LIBRARY_ROOT;
  context.after(async () => {
    if (originalWorkbenchLibraryRoot === undefined) delete process.env.WORKBENCH_LIBRARY_ROOT;
    else process.env.WORKBENCH_LIBRARY_ROOT = originalWorkbenchLibraryRoot;
    await temporary.dispose();
  });
  process.env.WORKBENCH_LIBRARY_ROOT ??= path.join(temporary.path, "library");
  const { buildProjectTree } = await import("./project");
  const untrackedFiles = async (root: string) => {
    const marked: string[] = [];
    const visit = (nodes: Awaited<ReturnType<typeof buildProjectTree>>) => {
      for (const node of nodes) {
        if (node.type === "directory") visit(node.children);
        else if (node.isUntracked) marked.push(node.path);
      }
    };
    visit(await buildProjectTree(root));
    return marked.sort();
  };

  const repository = path.join(temporary.path, "repository");
  await fs.mkdir(path.join(repository, "docs"), { recursive: true });
  await git("init", "--quiet", repository);
  for (const file of ["tracked.md", "docs/staged.md", "docs/draft.md", "loose.svg"]) {
    await fs.writeFile(path.join(repository, file), "content", "utf8");
  }
  await git("-C", repository, "add", "tracked.md", "docs/staged.md");
  assert.deepEqual(await untrackedFiles(repository), ["docs/draft.md", "loose.svg"]);

  const plainFolder = path.join(temporary.path, "plain");
  await fs.mkdir(plainFolder);
  await fs.writeFile(path.join(plainFolder, "note.md"), "content", "utf8");
  assert.deepEqual(await untrackedFiles(plainFolder), ["note.md"], "Outside Git, every file is untracked");
});
