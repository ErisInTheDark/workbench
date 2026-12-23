/*
 * No production exports. Protect heap snapshot reading and summaries: any chunking reads the same graph, retained sizes
 * follow the dominator tree without double counting nested instances, weak edges neither retain nor route, and retainer
 * paths are shortest strong paths.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { HeapSnapshotReader, summarizeHeapSnapshot } from "./heap-snapshot-summary";

/** Serialises with `\"`, `\\` and `\u0001` escapes for chunk boundaries to split. */
const ESCAPED_NAME = "Le\"akyé\\\u0001";

/**
 * root -shortcut-> Window -game-> Game -cache-> Cache -[0]-> Item -child-> Item
 *                   |                  `-a----------------^    Cache -[1]-> Item
 *                   `-weak-> ESCAPED_NAME (only weakly held, so unreachable)
 */
const SNAPSHOT_TEXT = JSON.stringify({
  snapshot: {
    edge_count: 8,
    meta: {
      edge_fields: ["type", "name_or_index", "to_node"],
      edge_types: [["element", "property", "weak", "shortcut"], "string_or_number", "node"],
      node_fields: ["type", "name", "id", "self_size", "edge_count"],
      node_types: [["hidden", "object", "synthetic", "string"], "string", "number", "number", "number"],
    },
    node_count: 8,
  },
  nodes: [
    2, 11, 1, 0, 1,
    1, 1, 3, 10, 2,
    1, 2, 5, 20, 2,
    1, 3, 7, 30, 2,
    1, 4, 9, 5, 1,
    1, 4, 11, 5, 0,
    1, 4, 13, 7, 0,
    1, 5, 15, 100, 0,
  ],
  edges: [
    3, 1, 5,
    1, 6, 10, 2, 10, 35,
    1, 7, 15, 1, 8, 20,
    0, 0, 20, 0, 1, 25,
    1, 9, 30,
  ],
  locations: [1, 2, 3],
  strings: ["", "Window", "Game", "Cache", "Item", ESCAPED_NAME, "game", "cache", "a", "child", "w", "(root)"],
});

function read(chunks: readonly string[]) {
  const reader = new HeapSnapshotReader();
  for (const chunk of chunks) reader.write(chunk);
  return summarizeHeapSnapshot(reader.finish());
}

test("retained sizes follow dominators, nested instances count once and weak-only objects are unreachable", () => {
  const summary = read([SNAPSHOT_TEXT]);
  assert.equal(summary.nodeCount, 8);
  assert.equal(summary.totalBytes, 177);
  assert.equal(summary.unreachableCount, 1);
  assert.deepEqual(summary.constructors, [
    { count: 1, name: "Window", retainedBytes: 77, shallowBytes: 10 },
    { count: 1, name: "Game", retainedBytes: 67, shallowBytes: 20 },
    { count: 1, name: "Cache", retainedBytes: 35, shallowBytes: 30 },
    { count: 3, name: "Item", retainedBytes: 17, shallowBytes: 17 },
    { count: 1, name: ESCAPED_NAME, retainedBytes: 0, shallowBytes: 100 },
  ]);
  assert.deepEqual(summary.retainers, [
    { name: "Window", path: "Window" },
    { name: "Game", path: "Window.game" },
    { name: "Cache", path: "Window.game.cache" },
    { name: "Item", path: "Window.game.a" },
  ]);
});

test("every chunk boundary reads the same snapshot", () => {
  const whole = read([SNAPSHOT_TEXT]);
  for (let split = 1; split < SNAPSHOT_TEXT.length; split += 1) {
    assert.deepEqual(read([SNAPSHOT_TEXT.slice(0, split), SNAPSHOT_TEXT.slice(split)]), whole, `split at ${split}`);
  }
  assert.deepEqual(read([...SNAPSHOT_TEXT]), whole);
});

test("a truncated snapshot fails instead of summarising a partial graph", () => {
  const reader = new HeapSnapshotReader();
  reader.write(SNAPSHOT_TEXT.slice(0, SNAPSHOT_TEXT.indexOf("\"strings\"") + 20));
  assert.throws(() => reader.finish(), /ended early, while reading strings/u);
});
