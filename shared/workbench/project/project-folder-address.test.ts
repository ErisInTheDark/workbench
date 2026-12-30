/*
 * No production exports. Protect folder suffixes staying unique per daemon, cross-daemon collisions addressed by hostname,
 * folders and project sections ordering by their newest thread launch, display paths gaining or losing their daemon
 * on demand, and agent addresses reaching every project of a folder that hosts several.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DaemonIdSchema, ProjectIdSchema } from "workbench-shared/workbench/identity";
import { ProjectFolderAddress, ProjectFolderOption } from "./project-folder-address";

const server = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000001");
const desktop = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000002");
const folder = (daemonId: typeof server, rootPath: string) =>
  ({ target: { daemonId, projectId: ProjectIdSchema.parse(rootPath.replace(/\W/gu, "-")) }, rootPath });

test("display paths show their daemon only when asked, whichever form they arrive in", () => {
  assert.equal(ProjectFolderAddress.displayPath("tower:/web", "tower", false), "web");
  assert.equal(ProjectFolderAddress.displayPath("/web", "tower", false), "web");
  assert.equal(ProjectFolderAddress.displayPath("web", "tower", true), "tower:/web");
  assert.equal(ProjectFolderAddress.displayPath("/web", "tower", true), "tower:/web");
  assert.equal(ProjectFolderAddress.displayPath("tower:/web", "tower", true), "tower:/web");
  assert.equal(ProjectFolderAddress.displayPath("web", "tower", false), "web");
  assert.equal(ProjectFolderAddress.displayPath("C:/git/x", "home", true), "home:C:/git/x");
  assert.equal(ProjectFolderAddress.displayPath("home:C:/git/x", "home", false), "C:/git/x");
});

test("suffixes grow only past same-daemon collisions and mark worktrees", () => {
  const suffixes = ProjectFolderAddress.suffixes([
    folder(server, "/srv/a/workbench"),
    folder(server, "/srv/b/workbench"),
    folder(server, "/srv/a/workbench/.workbench/worktrees/fix"),
    folder(desktop, "C:\\git\\web\\workbench"),
  ]).map(parts => parts.join("/"));
  assert.deepEqual(suffixes, ["a/workbench", "b/workbench", "+fix", "workbench"]);
});

test("folders colliding across daemons are told apart by hostname, never by id, and never guessed", () => {
  const option = (daemonId: typeof server, hostname: string, rootPath: string): ProjectFolderOption => ({
    ...folder(daemonId, rootPath), daemonId, hostname, name: "dxlint", project: null, ownerProjectId: "dxlint",
  });
  const towerDaemon = DaemonIdSchema.parse("00000000-0000-4000-8000-000000000003");
  const local = option(desktop, "desktop", "C:/git/dxlint");
  const remote = option(server, "noisybox", "/home/me/dxlint");
  const twin = option(towerDaemon, "noisybox", "/srv/dxlint");
  const solo = option(server, "noisybox", "/home/me/kitsui");
  const folders = [local, remote, solo];
  assert.deepEqual(ProjectFolderAddress.forAll(folders).map(entry => entry.address),
    [["desktop", "dxlint"], ["noisybox", "dxlint"], ["kitsui"]]);
  assert.equal(ProjectFolderAddress.resolve(folders, ["noisybox", "dxlint"]), remote);
  assert.equal(ProjectFolderAddress.resolve(folders, ["NoisyBox", "dxlint"]), remote);
  assert.equal(ProjectFolderAddress.resolve(folders, ["dxlint"]), null);
  assert.equal(ProjectFolderAddress.resolve(folders, [server, "dxlint"]), null);
  assert.equal(ProjectFolderAddress.resolve([remote, twin], ["noisybox", "dxlint"]), null);
});

test("folders order by their newest launch, unlaunched folders keep their order below", () => {
  const folders = ["/a", "/b", "/c", "/d", "/e"].map(rootPath => folder(server, rootPath));
  const launch = (index: number, revision: number) => ({ target: folders[index].target, revision });
  const ordered = ProjectFolderOption.byRecentLaunch(folders, [
    launch(3, 4),
    launch(1, 9),
    launch(3, 12),
  ]).map(item => item.rootPath);
  assert.deepEqual(ordered, ["/d", "/b", "/a", "/c", "/e"]);
});

test("project sections run by their newest folder launch, each keeping its folders newest first", () => {
  const owned = (rootPath: string, ownerProjectId: string) => ({ ...folder(server, rootPath), ownerProjectId });
  const folders = [owned("/wb", "wb"), owned("/dxlint", "dxlint"), owned("/wb-next", "wb"), owned("/bak", "bak")];
  const sections = ProjectFolderOption.sectionsByRecentLaunch(folders, [
    { target: folders[1].target, revision: 5 },
    { target: folders[2].target, revision: 8 },
    { target: folders[0].target, revision: 3 },
  ]).map(section => [section.ownerProjectId, section.folders.map(item => item.rootPath)]);
  assert.deepEqual(sections, [["wb", ["/wb-next", "/wb"]], ["dxlint", ["/dxlint"]], ["bak", ["/bak"]]]);
});

test("a folder hosting several projects answers its folder address with its git project, and each workspace by its file", () => {
  const hosted = (name: string, kind: "git" | "workspace", rootPath: string, workspacePath?: string) =>
    ({ name, hostname: "velvet", rootPath, project: { kind, workspacePath } });
  const checkout = hosted("checkout", "git", "C:/GitHub/fluff4.me");
  const workspace = hosted("workspace", "workspace", "C:/GitHub/fluff4.me", "C:/GitHub/fluff4.me/fluff4.me.code-workspace");
  const names = (folders: readonly { name: string }[]) => folders.map(item => item.name);
  assert.deepEqual(names(ProjectFolderAddress.matchHost([workspace, checkout], "velvet", "GitHub/fluff4.me")), ["checkout"]);
  assert.deepEqual(names(ProjectFolderAddress.matchHost([workspace, checkout], "velvet", "fluff4.me/fluff4.me.code-workspace")), ["workspace"]);
  assert.equal(ProjectFolderAddress.address(workspace), "velvet:C:/GitHub/fluff4.me/fluff4.me.code-workspace");

  const front = hosted("front", "workspace", "C:/notes", "C:/notes/front.code-workspace");
  const back = hosted("back", "workspace", "C:/notes", "C:/notes/back.code-workspace");
  assert.deepEqual(names(ProjectFolderAddress.matchHost([front, back], "velvet", "notes")), ["front", "back"]);
  assert.deepEqual(names(ProjectFolderAddress.matchHost([front, back], "velvet", "notes/back.code-workspace")), ["back"]);
});
