/* No exports. Protect placement edits that keep the rest of a placement where it was. */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkspaceThreadPlacement } from "workbench-shared/workbench/workspace/workspace-observation";
import { SidebarPlacement } from "./sidebar-placement-edits";

const empty: WorkspaceThreadPlacement = { main: [], archived: [], pinned: [], snoozed: [], settled: [] };
const thread = (key: string) => ({ kind: "thread" as const, key });

test("adopting a key moves only it, beside the neighbours the target still has", () => {
  const held = { ...empty, main: ["a", "b", "c", "d"] };
  const server = { ...empty, main: ["d", "c", "a"], pinned: [thread("b")] };
  assert.deepEqual(SidebarPlacement.adopt(held, server, ["b"]), { ...empty, main: ["a", "c", "d"], pinned: [thread("b")] });
  assert.deepEqual(SidebarPlacement.adopt(held, { ...empty, main: ["a", "c", "d"] }, ["b"]).main, ["a", "c", "d"]);
});

test("moving a key lands it before its target and keeps the rest in order", () => {
  const start = { ...empty, pinned: [thread("a"), thread("b"), thread("c")] };
  const moved = SidebarPlacement.move(start, "c", { section: "pinned", beforeKey: "a" });
  assert.deepEqual(SidebarPlacement.keys(moved), ["c", "a", "b"]);
  assert.equal(SidebarPlacement.precedes(moved, "c", "a"), true);
  assert.equal(SidebarPlacement.precedes(moved, "b", null), true);
});
