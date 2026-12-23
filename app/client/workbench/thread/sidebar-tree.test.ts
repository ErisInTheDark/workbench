/* No production exports. Protect where home folders sit (by their highest active member, tucked members inside, hand-ordered spots) and asking threads leaving Working. */
import assert from "node:assert/strict";
import test from "node:test";
import { FolderIdSchema, LogicalProjectIdSchema } from "workbench-shared/workbench/identity";
import { HomeFolders } from "workbench-shared/workbench/thread/home-folders";
import type { WorkspaceThreadPlacement } from "workbench-shared/workbench/workspace/workspace-observation";
import { deriveSidebarTree, folderTaskProjectIds, type SidebarTreeItem } from "./sidebar-tree";

const A = FolderIdSchema.parse("11111111-1111-4111-8111-111111111111");
const B = FolderIdSchema.parse("22222222-2222-4222-8222-222222222222");
const placement = (overrides: Partial<WorkspaceThreadPlacement>): WorkspaceThreadPlacement => ({
  main: [], archived: [], pinned: [], snoozed: [], settled: [], working: [], ...overrides,
});
const threads = (...keys: string[]) => keys.map(key => ({ kind: "thread" as const, key }));
const names = (items: readonly SidebarTreeItem[]) => items.map(item => item.kind === "homeFolder" ? item.folder.title : item.key);

test("a folder sits at its highest member in the active order, even one tucked into its own Working section", () => {
  const tree = deriveSidebarTree(placement({
    main: ["x", "busy", "y", "quiet"], working: ["busy"],
    homeFolders: [{ folderId: A, title: "Folder", keys: ["quiet", "busy"] }],
  }), () => true, () => false);
  assert.deepEqual(names(tree.main), ["x", "Folder", "y"]);
  const folder = tree.main[1];
  assert.ok(folder?.kind === "homeFolder");
  assert.deepEqual([folder.rows, folder.working], [["quiet"], ["busy"]]);
  assert.deepEqual(names(tree.working), [], "a foldered working thread draws inside its folder");
});

test("a working thread asking a background questionnaire draws at its active spot, loose or foldered; snoozed ones stay tucked", () => {
  const tree = deriveSidebarTree(placement({
    main: ["asking", "x", "busy", "quiet", "foldered"], working: ["asking", "busy", "foldered", "snoozed"],
    homeFolders: [{ folderId: A, title: "Folder", keys: ["quiet", "foldered"] }],
  }), () => true, key => key !== "busy");
  assert.deepEqual(names(tree.main), ["asking", "x", "Folder"]);
  const folder = tree.main[2];
  assert.ok(folder?.kind === "homeFolder");
  assert.deepEqual([folder.rows, folder.working], [["quiet", "foldered"], []]);
  assert.deepEqual(names(tree.working), ["busy", "snoozed"]);
});

test("a pinned folder before another pinned folder lands before it whatever order they arrive in", () => {
  const tree = deriveSidebarTree(placement({
    pinned: threads("p"), main: ["a1", "a2", "b1", "b2"],
    homeFolders: [
      { folderId: A, title: "First", keys: ["a1", "a2"], priority: "pinned", beforeKey: HomeFolders.itemKey(B) },
      { folderId: B, title: "Second", keys: ["b1", "b2"], priority: "pinned", beforeKey: "p" },
    ],
  }), () => true, () => false);
  assert.deepEqual(names(tree.pinned), ["First", "Second", "p"]);
  assert.deepEqual(names(tree.main), []);
});

test("a Snoozed-section folder sits at its spot, its snoozed members as rows, and keeps a member that wakes", () => {
  const tree = deriveSidebarTree(placement({
    main: ["awake"], snoozed: threads("s1", "s2", "s3", "s4"),
    homeFolders: [{ folderId: A, title: "Later", keys: ["s2", "s3", "awake"], priority: "snoozedList", beforeKey: "s2" }],
  }), () => true, () => false);
  assert.deepEqual(names(tree.snoozed), ["s1", "Later", "s4"]);
  const folder = tree.snoozed[1];
  assert.ok(folder?.kind === "homeFolder");
  assert.deepEqual([folder.rows, folder.snoozed], [["s2", "s3", "awake"], []]);
  assert.deepEqual(names(tree.main), [], "the woken member stays in its Snoozed-section folder");
});

test("a folder's new task starts where its last one did, else in its first startable member's project", () => {
  const launched = LogicalProjectIdSchema.parse("33333333-3333-4333-8333-333333333333");
  const folder = { folderId: A, title: "Mixed", keys: ["chat/thread:a", "web/thread:b"] };
  const startable = (id: string) => id !== "chat";
  assert.deepEqual(folderTaskProjectIds(folder, ["chat", "web", "web"], startable), ["web"]);
  assert.deepEqual(folderTaskProjectIds({ ...folder, launchProjectId: launched }, ["chat", "web"], startable), [launched, "web"]);
});

test("a folder shows whole when any member is listed, and hides when none is", () => {
  const folders = [
    { folderId: A, title: "Shared", keys: ["mine", "theirs"] },
    { folderId: B, title: "Elsewhere", keys: ["other1", "other2"] },
  ];
  const tree = deriveSidebarTree(placement({ main: ["theirs", "mine", "other1", "other2"], homeFolders: folders }), key => key === "mine", () => false);
  assert.deepEqual(names(tree.main).filter(name => !name.startsWith("other")), ["Shared"]);
  const shared = tree.main[0];
  assert.ok(shared?.kind === "homeFolder");
  assert.deepEqual(shared.rows, ["theirs", "mine"]);
  assert.ok(!names(tree.main).includes("Elsewhere"));
});
