/*
 * No exports. Tests protect claim-directed impact without unrelated dependency expansion. Loading the real project's
 * selector is exercised by every claim-scoped `pnpm test` run, so no test re-walks the whole repository for it.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import ProjectTestCatalog from "../../../../../test/ProjectTestCatalog";
import ProjectImportGraph from "../ProjectImportGraph";
import ClaimedTestSelector from "./ClaimedTestSelector";

test("selects affected consumers and reload boundaries without unrelated dependencies", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("claimed-tests-");
  const root = temporary.path;
  const file = (name: string) => path.join(root, name);
  try {
    const contents = {
      "Parent.ts": 'import "./input"; import "./Child";',
      "Child.ts": 'import "./child-input";',
      "input.ts": "export const input = 1",
      "child-input.ts": "export const input = 2",
      "outside.ts": 'import "./unchanged";',
      "consumer.ts": 'import "./outside";',
      "outer-consumer.ts": 'import "./consumer"; import "./unchanged";',
      "unchanged.ts": "export const value = 3",
      "unrelated.ts": "export const value = 4",
      "worker.ts": 'import "./worker-input";',
      "worker-input.ts": "export const value = 5",
      "cross-owner.ts": "export const value = 6",
    };
    const names = Object.keys(contents);
    await Promise.all(Object.entries(contents).map(([name, value]) => writeFile(file(name), value)));
    const tests = names.map(name => name.replace(".ts", ".test.ts"));
    await Promise.all(tests.map(name => writeFile(file(name), "")));
    await writeFile(file("cross-owner.test.ts"), 'import "./input";');
    const catalog = await ProjectTestCatalog.read(root);
    const child = { scope: "child", children: [] };
    const parent = { scope: "parent", entries: [file("worker.ts")], children: [child] };
    const selector = new ClaimedTestSelector(catalog, new ProjectImportGraph(root, catalog.files), [parent],
      new Map([["parent", file("Parent.ts")], ["child", file("Child.ts")]]));
    assert.deepEqual(selector.select(["input.ts"]).files, ["Child.test.ts", "Parent.test.ts", "input.test.ts", "cross-owner.test.ts"].map(file).sort());
    assert.deepEqual(selector.select(["worker.ts"]).files, ["Child.test.ts", "Parent.test.ts", "worker.test.ts"].map(file).sort());
    assert.deepEqual(selector.select(["worker-input.ts"]).files, ["Child.test.ts", "Parent.test.ts", "worker-input.test.ts", "worker.test.ts"].map(file).sort());
    assert.deepEqual(selector.select(["outside.ts"]).files, ["consumer.test.ts", "outer-consumer.test.ts", "outside.test.ts"].map(file));
    assert.deepEqual(selector.select(["input.ts"]).reload, [{ scope: "parent", dependants: ["child"] }]);
    assert.deepEqual(selector.select(["Child.ts"]).reload, [{ scope: "child", dependants: [] }]);
    assert.deepEqual(selector.select(["outside.test.ts"]).files, [file("outside.test.ts")]);
    assert.deepEqual(selector.select(["."]).files, tests.map(file).sort());
    assert.deepEqual(selector.select(["deleted.ts", "outside.ts"]).files, ["consumer.test.ts", "outer-consumer.test.ts", "outside.test.ts"].map(file));
    assert.throws(() => selector.select([]), /No live/);
    assert.throws(() => selector.select(["../escape.ts"]), /escapes/);
  } finally {
    await temporary.dispose();
  }
});
