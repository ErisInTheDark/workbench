/*
 * No exports. Tests protect per-layer exclusivity, cascading closes, the safe-area chain across layers, and section warmth.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { TooltipLayers } from "./tooltip-layers.ts";

function harness() {
  const clock = { now: 0 };
  const layers = new TooltipLayers(() => clock.now);
  const closed: string[] = [];
  const open = (name: string, node: { layer?: number; owner?: symbol | null; section?: Element }, safeX?: number) => {
    const id = Symbol(name);
    layers.open(
      { id, layer: node.layer ?? 0, owner: node.owner ?? null, section: node.section ?? null },
      { close: () => closed.push(name), isPointerLocallySafe: (x) => x === safeX },
    );
    return id;
  };
  return { clock, closed, layers, open };
}

test("a section warms while its tooltip shows and cools shortly after, without warming its neighbours", () => {
  const { clock, layers, open } = harness();
  const toolbar = {} as Element;
  const footer = {} as Element;
  assert.equal(layers.isWarm(toolbar), false);
  const bold = open("bold", { section: toolbar });
  assert.equal(layers.isWarm(toolbar), true);
  assert.equal(layers.isWarm(footer), false);
  assert.equal(layers.isWarm(null), false);

  clock.now = 1_000;
  layers.close(bold);
  clock.now = 1_200;
  assert.equal(layers.isWarm(toolbar), true);
  clock.now = 2_000;
  assert.equal(layers.isWarm(toolbar), false);

  open("italic", { section: toolbar });
  clock.now = 2_100;
  open("pill", { section: footer });
  assert.equal(layers.isWarm(footer), true);
  clock.now = 3_000;
  assert.equal(layers.isWarm(toolbar), false);
});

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
