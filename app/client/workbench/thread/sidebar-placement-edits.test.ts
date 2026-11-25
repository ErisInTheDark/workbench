/* No exports. Protect placement edits that keep the rest of a placement where it was. */
import assert from "node:assert/strict";
import test from "node:test";
import { FolderIdSchema } from "workbench-shared/workbench/identity";
import type { WorkspaceThreadPlacement } from "workbench-shared/workbench/workspace/workspace-observation";
import { SidebarPlacement } from "./sidebar-placement-edits";

const empty: WorkspaceThreadPlacement = { main: [], archived: [], pinned: [], snoozed: [], settled: [] };
const thread = (key: string) => ({ kind: "thread" as const, key });
const folderId = FolderIdSchema.parse("00000000-0000-4000-8000-0000000000f0");

test("adopting a key moves only it, beside the neighbours the target still has", () => {
  const held = { ...empty, main: ["a", "b", "c", "d"] };
  const server = { ...empty, main: ["d", "c", "a"], pinned: [thread("b")] };
  assert.deepEqual(SidebarPlacement.adopt(held, server, ["b"]), { ...empty, main: ["a", "c", "d"], pinned: [thread("b")] });
  assert.deepEqual(SidebarPlacement.adopt(held, { ...empty, main: ["a", "c", "d"] }, ["b"]).main, ["a", "c", "d"]);
});

test("adopting a key into a folder the target lacks brings that folder with only the key", () => {
  const server = { ...empty, pinned: [thread("a"), {
    kind: "folder" as const, projectId: "p", keys: ["p/b", "p/c"],
    folder: { folderId, section: "pinned" as const, title: "Work", threadKeys: ["b", "c"] },
  }] };
  const adopted = SidebarPlacement.adopt({ ...empty, pinned: [thread("a")] }, server, ["p/b"]);
  assert.deepEqual(SidebarPlacement.keys(adopted), ["a", "p/b"]);
  assert.equal(SidebarPlacement.locate(adopted, "p/b")?.folderId, folderId);
});

test("creating a folder wraps its target in place and moving the source in follows it", () => {
  const start = { ...empty, pinned: [thread("p/a"), thread("p/b"), thread("p/c")] };
  const grouped = SidebarPlacement.move(SidebarPlacement.createFolder(start, {
    folderId, projectId: "p", targetKey: "p/b", title: "New folder",
  }), "p/c", { section: "pinned", folderId, beforeKey: null });
  assert.deepEqual(SidebarPlacement.keys(grouped), ["p/a", "p/b", "p/c"]);
  assert.equal(SidebarPlacement.locate(grouped, "p/c")?.folderId, folderId);
  assert.equal(SidebarPlacement.precedes(grouped, "p/a", "p/b"), true);
});
