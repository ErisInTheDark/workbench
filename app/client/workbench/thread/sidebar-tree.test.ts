/* No production exports. Protect where home folders sit: by their highest active member, tucked members inside, and pinned order. */
import assert from "node:assert/strict";
import test from "node:test";
import { FolderIdSchema } from "workbench-shared/workbench/identity";
import { HomeFolders } from "workbench-shared/workbench/thread/home-folders";
import type { WorkspaceThreadPlacement } from "workbench-shared/workbench/workspace/workspace-observation";
import { deriveSidebarTree, type SidebarTreeItem } from "./sidebar-tree";

const A = FolderIdSchema.parse("11111111-1111-4111-8111-111111111111");
const B = FolderIdSchema.parse("22222222-2222-4222-8222-222222222222");
const placement = (overrides: Partial<WorkspaceThreadPlacement>): WorkspaceThreadPlacement => ({
  main: [], archived: [], pinned: [], snoozed: [], settled: [], working: [], ...overrides,
});
const names = (items: readonly SidebarTreeItem[]) => items.map(item => item.kind === "homeFolder" ? item.folder.title
  : item.kind === "thread" ? item.key : item.folder.title);

test("a folder sits at its highest member in the active order, even one tucked into its own Working section", () => {
  const tree = deriveSidebarTree(placement({
    main: ["x", "busy", "y", "quiet"], working: ["busy"],
    homeFolders: [{ folderId: A, title: "Folder", keys: ["quiet", "busy"] }],
  }), () => true);
  assert.deepEqual(names(tree.main), ["x", "Folder", "y"]);
  const folder = tree.main[1];
  assert.ok(folder?.kind === "homeFolder");
  assert.deepEqual([folder.rows, folder.working], [["quiet"], ["busy"]]);
  assert.deepEqual(names(tree.working), [], "a foldered working thread draws inside its folder");
});

test("a pinned folder before another pinned folder lands before it whatever order they arrive in", () => {
  const tree = deriveSidebarTree(placement({
    pinned: [{ kind: "thread", key: "p" }], main: ["a1", "a2", "b1", "b2"],
    homeFolders: [
      { folderId: A, title: "First", keys: ["a1", "a2"], priority: "pinned", pinnedBeforeKey: HomeFolders.itemKey(B) },
      { folderId: B, title: "Second", keys: ["b1", "b2"], priority: "pinned", pinnedBeforeKey: "p" },
    ],
  }), () => true);
  assert.deepEqual(names(tree.pinned), ["First", "Second", "p"]);
  assert.deepEqual(names(tree.main), []);
});
