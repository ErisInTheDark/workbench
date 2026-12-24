/*
 * No production exports. Protect which forwarded descendants the sidebar lists under a top-level thread, and that the walk
 * asks for every summary it still needs.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import { forwardedSubagentTree } from "./forwarded-subagent-tree";

type Node = { forwarded?: boolean; settled?: boolean; here?: string[]; elsewhere?: string[]; thread?: boolean };
const ids = (values: string[] | undefined) => values?.map(value => WorkbenchThreadIdSchema.parse(value));
const reader = (nodes: Record<string, Node>) => (threadId: string) => {
  const node = nodes[threadId];
  return node ? {
    facts: { forwardedSubagents: ids(node.here), subagentsElsewhere: ids(node.elsewhere) },
    row: { entryKind: node.thread ? "thread" : "subagent", forwarded: node.forwarded, lifecycle: { settled: Boolean(node.settled) } },
  } : null;
};

test("forwarded descendants at any depth and on any daemon list in tree order; managed and settled ones end their branch", () => {
  const tree = forwardedSubagentTree("root", reader({
    root: { thread: true, here: ["kiko", "nova"], elsewhere: ["momo", "rei"] },
    kiko: { forwarded: true, here: ["mochi"], elsewhere: ["dee"] },
    mochi: { forwarded: true },
    dee: { forwarded: true, here: ["taro"] },
    taro: { forwarded: true },
    nova: { forwarded: true, settled: true, here: ["hidden"] },
    hidden: { forwarded: true },
    momo: { forwarded: false, here: ["underManaged"] },
    underManaged: { forwarded: true },
    rei: { forwarded: true },
  }));
  assert.deepEqual(tree.forwarded, ["kiko", "mochi", "dee", "taro", "rei"]);
});

test("a child whose summary is still unknown is needed but not yet listed, and loops end", () => {
  const tree = forwardedSubagentTree("root", reader({
    root: { thread: true, here: ["kiko", "unknown"] },
    kiko: { forwarded: true, elsewhere: ["root", "kiko"] },
  }));
  assert.deepEqual(tree.forwarded, ["kiko"]);
  assert.deepEqual(tree.needed, ["root", "kiko", "unknown"]);
});
