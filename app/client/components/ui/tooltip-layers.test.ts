/*
 * No exports. Tests protect per-layer exclusivity, cascading closes, and the safe-area chain across layers.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { TooltipLayers } from "./tooltip-layers.ts";

function harness() {
  const layers = new TooltipLayers();
  const closed: string[] = [];
  const open = (name: string, node: { layer?: number; owner?: symbol | null }, safeX?: number) => {
    const id = Symbol(name);
    layers.open(
      { id, layer: node.layer ?? 0, owner: node.owner ?? null },
      { close: () => closed.push(name), isPointerLocallySafe: (x) => x === safeX },
    );
    return id;
  };
  return { closed, layers, open };
}

test("a new tooltip closes other tooltips on its layer only", () => {
  const { closed, layers, open } = harness();
  const row = open("row", {});
  const inside = open("inside", { layer: 1, owner: row });
  const other = open("other", {});
  assert.deepEqual(closed, ["inside", "row"]);
  assert.equal(layers.isOpen(other), true);
  open("inner-root", { layer: 1, owner: other });
  open("inner-sibling", { layer: 1, owner: other });
  assert.deepEqual(closed, ["inside", "row", "inner-root"]);
  assert.equal(layers.isOpen(inside), false);
  assert.equal(layers.isOpen(other), true);
});

test("a tooltip stays safe while the pointer rests on anything it holds open", () => {
  const { closed, layers, open } = harness();
  const row = open("row", {}, 1);
  const deeper = open("deeper", { layer: 1, owner: row }, 3);
  assert.equal(layers.isPointerSafe(row, 3, 0), true);
  assert.equal(layers.isPointerSafe(deeper, 1, 0), false);
  assert.equal(layers.isPointerSafe(row, 9, 0), false);
  layers.close(row);
  assert.deepEqual(closed, ["deeper", "row"]);
  assert.equal(layers.isPointerSafe(row, 3, 0), false);
});
