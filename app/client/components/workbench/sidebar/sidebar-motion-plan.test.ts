/* No exports. Protect which sidebar elements slide, enter or exit across one list change. */
import assert from "node:assert/strict";
import test from "node:test";
import { planSidebarMotion, type SidebarMotionBox } from "./sidebar-motion-plan";

const box = (top: number): SidebarMotionBox => ({ top, left: 0, width: 200, height: 32 });
const boxes = (entries: Record<string, SidebarMotionBox>) => new Map(Object.entries(entries));
const none = new Map<string, string>();

test("a reorder slides each row from where it was", () => {
  const plan = planSidebarMotion(boxes({ a: box(0), b: box(32) }), boxes({ a: box(32), b: box(0) }), none, { first: false });
  assert.deepEqual(plan, { moves: [{ key: "a", dx: 0, dy: -32 }, { key: "b", dx: 0, dy: 32 }], enters: [], exits: [] });
});

test("rows in a folder that moved slide with it, not twice", () => {
  const plan = planSidebarMotion(
    boxes({ folder: box(0), inner: box(32) }), boxes({ folder: box(64), inner: box(96) }),
    new Map([["inner", "folder"]]), { first: false });
  assert.deepEqual(plan.moves, [{ key: "folder", dx: 0, dy: -64 }]);
});

test("new rows enter and removed rows exit, except on a list's first paint", () => {
  const before = boxes({ a: box(0), gone: box(32) });
  const after = boxes({ a: box(0), fresh: box(32) });
  assert.deepEqual(planSidebarMotion(before, after, none, { first: false }), { moves: [], enters: ["fresh"], exits: ["gone"] });
  assert.deepEqual(planSidebarMotion(new Map(), after, none, { first: true }).enters, []);
});

test("rows a disclosure shows or hides neither enter nor exit, and children follow an entering or exiting folder", () => {
  const plan = planSidebarMotion(
    boxes({ hidden: null, shown: box(0), oldFolder: box(32), oldChild: box(64) }),
    boxes({ hidden: box(0), shown: null, newFolder: box(32), newChild: box(64) }),
    new Map([["oldChild", "oldFolder"], ["newChild", "newFolder"]]), { first: false });
  assert.deepEqual(plan, { moves: [], enters: ["newFolder"], exits: ["oldFolder"] });
});
