/*
 * No production exports. Protect Git config text reads (last value wins, quoting, continuation, malformed files) and
 * `.gitmodules` reads matching Git's own parse while keeping Workbench's `workbench-patch` key.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { readGitConfigValue, readGitSubmodules } from "./git-config-text";

const execute = promisify(execFile);

test("config reads follow git's syntax and refuse malformed files", () => {
  const config = [
    "[core]", "\tbare = false", "; comment", "[remote \"origin\"]", "\turl = first", "[Remote \"origin\"]",
    "\turl = \"quoted value\" # trailing", "\tfetch = +refs/heads/*:refs/remotes/origin/* \\", "\t  continued",
    "[remote.upstream]", "\turl = other",
  ].join("\n");
  assert.equal(readGitConfigValue(config, "remote", "origin", "url"), "quoted value", "the last value wins");
  assert.equal(readGitConfigValue(config, "remote", "upstream", "url"), "other");
  assert.equal(readGitConfigValue(config, "remote", "missing", "url"), null);
  assert.throws(() => readGitConfigValue("[core]\n\tthis is not config", "core", null, "bare"), /malformed/u);
});

test("submodule reads match git's own .gitmodules parse, keeping workbench-patch and skipping escaping paths", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-gitmodules-");
  try {
    const root = temporary.path;
    await fs.writeFile(path.join(root, ".gitmodules"), [
      "[submodule \"Blitz\"]", "\tpath = \"vendor/blitz dom\" ; comment", "\turl = https://example.test/blitz.git",
      "\tignore = Dirty", "\tworkbench-patch = vendor/patches/blitz.patch",
      "[submodule \"public\"]", "\tpath = old", "\tpath = public/", "\tbranch = main",
      "[submodule \"escape\"]", "\tpath = ../outside",
      "[core]", "\tbare = false",
    ].join("\n"));
    const { stdout } = await execute("git", ["config", "-f", path.join(root, ".gitmodules"), "--get-regexp", "^submodule\\..*\\.path$"], { windowsHide: true });
    assert.deepEqual(stdout.trim().split("\n").map(line => line.slice(line.indexOf(" ") + 1)), ["vendor/blitz dom", "old", "public/", "../outside"]);
    assert.deepEqual(await readGitSubmodules(root), [
      { name: "Blitz", path: "vendor/blitz dom", url: "https://example.test/blitz.git", branch: null, ignore: "dirty", patch: "vendor/patches/blitz.patch" },
      { name: "public", path: "public", url: null, branch: "main", ignore: null, patch: null },
    ]);
    await fs.rm(path.join(root, ".gitmodules"));
    assert.deepEqual(await readGitSubmodules(root), []);
  } finally { await temporary.dispose(); }
});
