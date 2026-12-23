/* No exports. Tests protect split hints firing only when a minority of exports pulls most of a file's reload scopes. */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import ProjectImportGraph from "../ProjectImportGraph";
import { findReloadSplitHints } from "./reload-split-hints";
import TestReloadOwnership from "./TestReloadOwnership";

test("hints only minority exports that pull most reload scopes", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("reload-split-hints-");
  const root = temporary.path;
  const file = (name: string) => path.join(root, `${name}.ts`);
  try {
    const four = "export const a = 1, b = 2, c = 3, d = 4;";
    const contents = {
      Heavy: 'import { a } from "./minority"; import { main } from "./main"; import * as all from "./namespace"; void all;',
      HeavyChild: "export const child = true;",
      Light: 'import "./l1"; import "./l2"; import "./l3"; import "./l4"; import "./l5";',
      l1: 'import { b } from "./minority"; import type { Shape } from "./minority"; import { b as nb } from "./namespace";',
      l2: 'import { c } from "./minority"; import { c as nc } from "./namespace";',
      l3: 'import { d, b } from "./minority"; import { d as nd } from "./namespace";',
      l4: 'import { c } from "./minority";',
      l5: 'import { helper } from "./main";',
      minority: `${four} export interface Shape {}`,
      namespace: four,
      main: "export const main = 1, helper = 2;",
    };
    await Promise.all(Object.entries(contents).map(([name, value]) => writeFile(file(name), value)));
    const files = Object.keys(contents).map(file);
    const graph = new ProjectImportGraph(root, files);
    const child = { scope: "heavy-child", children: [] };
    const ownership = new TestReloadOwnership(root, files, graph, [{ scope: "heavy", children: [child] }, { scope: "light", children: [] }],
      new Map([["heavy", file("Heavy")], ["heavy-child", file("HeavyChild")], ["light", file("Light")]]));
    assert.deepEqual(findReloadSplitHints(ownership, graph, ["minority", "main", "namespace"].map(file), new Set()), [
      { file: file("minority"), scopes: 3, exports: ["a"], usedExports: 4, remaining: 1 },
    ]);
  } finally {
    await temporary.dispose();
  }
});
