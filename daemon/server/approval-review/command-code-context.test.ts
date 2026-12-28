/*
 * No production exports. Tests protect what a reviewer sees of a command's code: named files anywhere on disk, package scripts and the
 * files they run, their local imports by depth, minified, and the shallowest code kept when the budget runs out.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { collectCommandCode, commandWords } from "./command-code-context";

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "review-code-"));
  const project = path.join(root, "project");
  await fs.mkdir(path.join(project, "scripts", "lib"), { recursive: true });
  await fs.writeFile(path.join(project, "package.json"), JSON.stringify({ scripts: { check: "node scripts/run.mjs --fast" } }));
  await fs.writeFile(path.join(project, "scripts", "run.mjs"), [
    'import fs from "node:fs";', 'import pad from "left-pad";', 'import { helper } from "./lib/helper.mjs";', "helper(fs, pad);",
  ].join("\n"));
  await fs.writeFile(path.join(project, "scripts", "lib", "helper.mjs"), "// explains the helper\nexport function helper(a, b) {\n    return a + b;\n}\n");
  const scratch = path.join(root, "scratch.ps1");
  await fs.writeFile(path.join(root, "scratch.ps1"), "\n\n    Write-Output 'outside the project'\n");
  return { root, project, scratch };
}

test("a command reaches its package script, the files it runs and their local imports, plus files outside the project", async () => {
  const { root, project, scratch } = await fixture();
  try {
    const code = await collectCommandCode({ words: commandWords(`pnpm check && & "${scratch}"`), cwd: project }, 20_000, new AbortController().signal);
    assert.deepEqual(code.map(file => [path.basename(file.path), file.depth]), [
      ["package.json#scripts.check", 0], ["scratch.ps1", 0], ["run.mjs", 1], ["helper.mjs", 2],
    ]);
    assert.equal(code[0]!.text, "node scripts/run.mjs --fast");
    assert.equal(code[1]!.text, "Write-Output 'outside the project'");
    assert.doesNotMatch(code[3]!.text, /explains|\n {4}/u);
    assert.match(code[3]!.text, /function helper\(a,\s?b\)/u);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a small budget keeps the shallowest code and clips instead of dropping the first file", async () => {
  const { root, project } = await fixture();
  try {
    const code = await collectCommandCode({ words: ["pnpm", "run", "check"], cwd: project }, 3, new AbortController().signal);
    assert.deepEqual(code.map(file => file.depth), [0]);
    assert.ok(code[0]!.text.length > 0 && code[0]!.text.length < "node scripts/run.mjs --fast".length);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
