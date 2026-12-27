/*
 * No production exports. Protect searches from a containing checkout reaching its populated submodules' files through
 * their own Git listings, instead of stopping at the one entry the containing repository reports.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { parseRipgrepArguments } from "workbench-shared/workbench/ripgrep/ripgrep-arguments";
import { collectRipgrepCandidates } from "./ripgrep-candidates";

const execute = promisify(execFile);

async function git(cwd: string, ...args: string[]) {
  await execute("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.test", ...args], { cwd, windowsHide: true });
}

function query(...args: string[]) {
  const parsed = parseRipgrepArguments(["needle", ...args]);
  if (parsed.kind !== "query") throw new Error(parsed.message);
  return parsed.query;
}

test("a root-wide search lists populated submodule files by their own rules, and leaves unpopulated ones out", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-rg-submodules-");
  context.after(async () => await temporary.dispose());
  const root = temporary.path;
  await git(root, "init", "-q");
  const nested = path.join(root, "public");
  await fs.mkdir(path.join(nested, "src"), { recursive: true });
  await git(nested, "init", "-q");
  await fs.writeFile(path.join(nested, ".gitignore"), "build/\n");
  await fs.mkdir(path.join(nested, "build"));
  await fs.writeFile(path.join(nested, "build", "out.js"), "needle\n");
  await fs.writeFile(path.join(nested, "src", "api.ts"), "needle\n");
  await git(nested, "add", "-A");
  await git(nested, "commit", "-qm", "public");
  await fs.writeFile(path.join(root, ".gitmodules"), "[submodule \"public\"]\n\tpath = public\n[submodule \"gone\"]\n\tpath = gone\n");
  await fs.writeFile(path.join(root, "tool.ps1"), "needle\n");

  const found = await collectRipgrepCandidates(query(), root, new AbortController().signal);
  assert.deepEqual(found.files.map(file => file.displayPath), [".gitmodules", "public/.gitignore", "public/src/api.ts", "tool.ps1"]);
  assert.deepEqual(found.warnings, []);

  const inside = await collectRipgrepCandidates(query("public/src"), root, new AbortController().signal);
  assert.deepEqual(inside.files.map(file => file.displayPath), ["public/src/api.ts"]);
});
