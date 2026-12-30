/*
 * Exports:
 * - No production exports; tests protect nested worktree and submodule root discovery, keep modes, stable root ids,
 *   checkout ownership checks, leaving out roots Git refuses as foreign-owned, and claim stat attribution.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";

import { isNestedGitRootOf } from "../lib/git";
import type { AgentEndpointProjectResolution } from "../lib/workbench/project/agent-endpoint-project";
import {
  claimSnapshotsFor,
  isNestedGitRoot,
  isNestedGitWorktreeRoot,
  withNestedGitRoots,
  type NestedGitCatalogProject,
} from "./nested-git-roots";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]) {
  await execFileAsync("git", args, { cwd });
}

async function createCheckout(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-nested-worktrees-");
  context.after(async () => await temporary.dispose());
  const parent = await realpath(temporary.path);
  const main = path.join(parent, "main");
  await mkdir(main);
  await git(main, "init", "-q");
  await git(main, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "init");
  const addWorktree = async (target: string, branch: string) => {
    await git(main, "worktree", "add", "-q", "-b", branch, target);
    return target;
  };
  return { addWorktree, main, parent };
}

function resolution(main: string): AgentEndpointProjectResolution {
  const root = { id: "main", name: "main", root: main, rootPath: main };
  return { cwd: main, project: { id: ProjectIdSchema.parse("main-project"), kind: "git", root: main, rootPath: main, roots: [root] }, root };
}

function catalogProject(id: string, rootPath: string): NestedGitCatalogProject {
  return {
    id: ProjectIdSchema.parse(id), kind: "git", rootPath,
    roots: [{ id: `${id}-root`, isPrimary: true, name: id, relativePath: id, rootPath }],
  };
}

test("only catalogued worktrees registered inside a project root join its arc", async (context) => {
  const { addWorktree, main, parent } = await createCheckout(context);
  const lab = await addWorktree(path.join(main, ".worktrees", "lab"), "lab");
  const uncatalogued = await addWorktree(path.join(main, ".worktrees", "uncatalogued"), "uncatalogued");
  const outside = await addWorktree(path.join(parent, "outside"), "outside");
  const gone = await addWorktree(path.join(main, ".worktrees", "gone"), "gone");
  await rm(gone, { recursive: true, force: true });
  const unregistered = path.join(main, "vendored");
  await mkdir(unregistered);
  await git(unregistered, "init", "-q");

  const resolved = await withNestedGitRoots(resolution(main), [
    catalogProject("main-project", main),
    catalogProject("lab", lab),
    catalogProject("outside", outside),
    catalogProject("gone", gone),
    catalogProject("vendored", unregistered),
  ]);
  const nested = resolved.project.roots.filter(isNestedGitRoot);
  assert.deepEqual(nested.map(({ id, nested: facts, root }) => ({ id, facts, root })), [
    { id: "lab", facts: { kind: "worktree", containingRootId: "main", projectId: "lab", rootId: "lab-root" }, root: lab },
  ]);
  assert.equal(resolved.project.roots[0].id, "main");
  assert.equal(resolved.root.id, "main");
  assert.ok(!resolved.project.roots.some(({ root }) => root === uncatalogued));
});

test("a nested worktree Git refuses as owned by someone else stays out of the arc instead of failing it", async (context) => {
  const { addWorktree, main } = await createCheckout(context);
  const trusted = await addWorktree(path.join(main, ".worktrees", "trusted"), "trusted");
  const foreign = await addWorktree(path.join(main, ".worktrees", "foreign"), "foreign");
  const names = ["GIT_TEST_ASSUME_DIFFERENT_OWNER", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0",
    "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1", "GIT_CONFIG_KEY_2", "GIT_CONFIG_VALUE_2"];
  const saved = new Map(names.map(name => [name, process.env[name]]));
  context.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  // Every repository now looks foreign; only the checkout and one worktree are allowlisted, as a sandbox-made one is not.
  const allowed = (folder: string) => folder.replace(/\\/gu, "/");
  Object.assign(process.env, {
    GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "safe.directory", GIT_CONFIG_VALUE_1: allowed(main),
    GIT_CONFIG_KEY_2: "safe.directory", GIT_CONFIG_VALUE_2: allowed(trusted),
  });
  const reported: string[] = [];
  context.mock.method(console, "warn", (line: string) => { reported.push(String(line)); });
  const catalog = [catalogProject("trusted", trusted), catalogProject("foreign", foreign)];
  const resolved = await withNestedGitRoots(resolution(main), catalog);
  assert.deepEqual(resolved.project.roots.filter(isNestedGitRoot).map(({ root }) => root), [trusted]);
  await withNestedGitRoots(resolution(main), catalog);
  assert.equal(reported.filter(line => line.includes(foreign)).length, 1, "the refused folder is reported once, not on every listing");
});

test("colliding nested worktree names fall back to their containing-root paths", async (context) => {
  const { addWorktree, main } = await createCheckout(context);
  const first = await addWorktree(path.join(main, "a", "lab"), "first");
  const second = await addWorktree(path.join(main, "b", "lab"), "second");
  const namedLikeRoot = await addWorktree(path.join(main, ".worktrees", "main"), "named-like-root");
  const unique = await addWorktree(path.join(main, ".worktrees", "solo"), "solo");
  const resolved = await withNestedGitRoots(resolution(main), [
    catalogProject("first", first), catalogProject("second", second),
    catalogProject("named", namedLikeRoot), catalogProject("solo", unique),
  ]);
  assert.deepEqual(resolved.project.roots.filter(isNestedGitWorktreeRoot).map(({ id }) => id).sort(), [
    ".worktrees-main", "a-lab", "b-lab", "solo",
  ]);
});

test("a nested worktree belongs only to the checkout that registers and contains it", async (context) => {
  const { addWorktree, main, parent } = await createCheckout(context);
  const lab = await addWorktree(path.join(main, ".worktrees", "lab"), "lab");
  const outside = await addWorktree(path.join(parent, "outside"), "outside");
  const unregistered = path.join(main, "vendored");
  await mkdir(unregistered);
  await git(unregistered, "init", "-q");
  assert.equal(await isNestedGitRootOf(main, lab), true);
  assert.equal(await isNestedGitRootOf(main, main), false);
  assert.equal(await isNestedGitRootOf(main, outside), false);
  assert.equal(await isNestedGitRootOf(main, unregistered), false);
  assert.equal(await isNestedGitRootOf(outside, lab), false);
});

/** A checkout with populated submodules: `public` (holding `docs`), floating `notes`, patch-mode `vendor/blitz`. */
async function createWrapper(context: TestContext) {
  const { main } = await createCheckout(context);
  for (const checkout of ["public", "public/docs", "notes", "vendor/blitz", "unpopulated"]) {
    await mkdir(path.join(main, checkout), { recursive: true });
    if (checkout !== "unpopulated") await git(path.join(main, checkout), "init", "-q");
  }
  await writeFile(path.join(main, ".gitmodules"), [
    "[submodule \"public\"]", "\tpath = public",
    "[submodule \"notes\"]", "\tpath = notes", "\tignore = all",
    "[submodule \"blitz\"]", "\tpath = vendor/blitz", "\tworkbench-patch = vendor/patches/blitz.patch",
    "[submodule \"unpopulated\"]", "\tpath = unpopulated",
  ].join("\n"));
  await writeFile(path.join(main, "public", ".gitmodules"), "[submodule \"docs\"]\n\tpath = docs\n");
  return main;
}

test("populated submodules join whether catalogued or not, each with its keep mode and recording checkout", async (context) => {
  const main = await createWrapper(context);
  const publicRoot = path.join(main, "public");
  const resolved = await withNestedGitRoots(resolution(main), [catalogProject("public-project", publicRoot)]);
  const nested = resolved.project.roots.filter(isNestedGitRoot).map(({ id, nested: facts, relativePath }) => ({ id, facts, relativePath }));
  assert.deepEqual(nested, [
    {
      id: "public", relativePath: "public",
      facts: { kind: "submodule", mode: "commits", pinned: true, registeredBy: main, containingRootId: "main", projectId: "public-project", rootId: "public-project-root" },
    },
    {
      id: "notes", relativePath: "notes",
      facts: { kind: "submodule", mode: "commits", pinned: false, registeredBy: main, containingRootId: "main", projectId: null, rootId: null },
    },
    {
      id: "blitz", relativePath: "vendor/blitz",
      facts: { kind: "submodule", mode: "patch", patch: "vendor/patches/blitz.patch", registeredBy: main, containingRootId: "main", projectId: null, rootId: null },
    },
    {
      id: "docs", relativePath: "public/docs",
      facts: { kind: "submodule", mode: "commits", pinned: true, registeredBy: publicRoot, containingRootId: "main", projectId: null, rootId: null },
    },
  ]);
  assert.equal(resolved.project.roots.filter(isNestedGitWorktreeRoot).length, 0);
  assert.equal(await isNestedGitRootOf(main, path.join(main, "public", "docs")), true);
  assert.equal(await isNestedGitRootOf(main, path.join(main, "vendor", "blitz")), true);
  assert.equal(await isNestedGitRootOf(main, path.join(main, "unpopulated")), false);
});

test("catalogued worktrees a populated submodule registers inside the root join as nested worktrees", async (context) => {
  const main = await createWrapper(context);
  const publicRoot = path.join(main, "public");
  await git(publicRoot, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "init");
  const lab = path.join(main, "public+lab");
  await git(publicRoot, "worktree", "add", "-q", "-b", "lab", lab);
  const resolved = await withNestedGitRoots(resolution(main), [catalogProject("public-lab", lab)]);
  assert.deepEqual(resolved.project.roots.filter(isNestedGitWorktreeRoot).map(({ id, nested: facts }) => ({ id, facts })), [
    { id: "public+lab", facts: { kind: "worktree", containingRootId: "main", projectId: "public-lab", rootId: "public-lab-root" } },
  ]);
  assert.equal(await isNestedGitRootOf(main, lab), true);
});

test("claim stats count catalogued nested paths for the nested folder and the rest for their containing root", async (context) => {
  const main = await createWrapper(context);
  const project = await withNestedGitRoots(resolution(main), [catalogProject("public-project", path.join(main, "public"))]);
  const root = (id: string) => project.project.roots.find(candidate => candidate.id === id)!;
  const snapshots = claimSnapshotsFor({ threadId: "thread", observedAt: 1 }, project, [
    { paths: ["tools/deploy.ps1"], root: root("main") },
    { paths: ["src/api.ts"], root: root("public") },
    { paths: ["src/dom.rs"], root: root("blitz") },
  ]);
  assert.deepEqual(snapshots.map(({ projectId, roots }) => ({ projectId, roots })), [
    { projectId: "main-project", roots: [{ rootId: "main", paths: ["tools/deploy.ps1", "vendor/blitz/src/dom.rs"] }] },
    { projectId: "public-project", roots: [{ rootId: "public-project-root", paths: ["src/api.ts"] }] },
  ]);
});
