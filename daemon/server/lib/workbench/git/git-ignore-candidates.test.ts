/* No exports. Protect the in-process check-ignore prefilter: every path Git ignores stays a candidate, ordinary paths skip Git, and batches only Git can judge are handed back. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { CONTROLLER_BASE_FIXTURE } from "./GitArcControllerTestFixtures";
import GitTestFixtureCache from "./GitTestFixtureCache";
import gitIgnoreCandidates from "./git-ignore-candidates";
import gitRepositoryFacts from "./git-repository-facts";

const execute = promisify(execFile);
const fixtures = new GitTestFixtureCache();

async function repository(context: TestContext) {
  const fixture = await fixtures.copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(fixture.dispose);
  const root = fixture.root;
  const git = async (args: string[], cwd = root) => (await execute("git", args, { cwd, windowsHide: true })).stdout;
  const write = async (file: string, contents: string) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  };
  /** What `git check-ignore` reports for paths, or the error it refuses them with. */
  const gitIgnored = async (paths: readonly string[], index: boolean) => await new Promise<string[] | Error>((resolve) => {
    const child = execFile("git", ["check-ignore", "-z", "--stdin", ...index ? [] : ["--no-index"]], { cwd: root, windowsHide: true },
      (error, stdout) => {
        if (error && error.code !== 1) resolve(error);
        else resolve(stdout.split("\0").filter(Boolean));
      });
    child.stdin!.end(`${paths.join("\0")}\0`);
  });
  const candidates = async (paths: readonly string[], index: boolean) => (
    await gitIgnoreCandidates(root, process.env, await gitRepositoryFacts(root), paths, { index })
  );
  return { candidates, git, gitIgnored, root, write };
}

const ORDINARY = ["src/index.ts", "README.md", "pkg/main.ts", "docs/guide.md", "lib/util.js", "pkg/deeper/notes.md"];
const TRICKY = [
  "app.log", "APP.LOG", "nested/dir/trace.log", "build/x.js", "Build/x.js", "src/build/y.js", "docs/a/b/draft1.md",
  "docs/draft.md", "Temp/x", "temp/x", "cache1", "cacheXY", "foo ", "foo", "trail", "trail  ", "x/deep/y", "deep",
  "#hash", "keep.log", "out/x", "OUT", "a/z", "a/b/c/z", "pkg/local.txt", "pkg/deeper/local.txt", "pkg/anchored.txt",
  "pkg/deeper/anchored.txt", "pkg/sub/x", "sub/x", "secret.txt", "deeper/secret-plan.md", "notes.bak", "starname",
  "crlf-rule",
];

test("every path Git ignores is a candidate, while ordinary paths never reach Git", async (context) => {
  const { candidates, git, gitIgnored, root, write } = await repository(context);
  await write(".gitignore", [
    "﻿# comment", "*.log", "/build/", "docs/**/draft*.md", "[Tt]emp/", "cache?", "foo\\ ", "trail   ", "**/deep",
    "\\#hash", "!keep.log", "Out", "a/**/z", "star\\name", "crlf-rule",
  ].join("\r\n"));
  await write("pkg/.gitignore", "local.txt\n/anchored.txt\nsub/x\n");
  await write(".git/info/exclude", "secret*\n");
  const excludes = path.join(root, "..", "global-excludes");
  await fs.writeFile(excludes, "*.bak\n");
  await git(["config", "core.excludesFile", excludes]);

  for (const index of [false, true]) {
    const ignored = await gitIgnored([...TRICKY, ...ORDINARY], index);
    assert.ok(Array.isArray(ignored), String(ignored));
    assert.ok(ignored.length > 20, "the corpus exercises most rules");
    const found = new Set(await candidates([...TRICKY, ...ORDINARY], index));
    assert.deepEqual(ignored.filter(filePath => !found.has(filePath)), [], `index: ${index}`);
    assert.deepEqual(ORDINARY.filter(filePath => found.has(filePath)), [], `index: ${index}`);
  }
});

test("batches only Git can judge are handed back, so Git's answer and errors still decide", async (context) => {
  const { candidates, git, gitIgnored, root, write } = await repository(context);
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test"];

  // A sparse checkout reads a skip-worktree rule file from the index once it is gone from disk.
  await write("sparse/.gitignore", "hidden.txt\n");
  await git(["add", "sparse/.gitignore"]);
  await git(["update-index", "--skip-worktree", "sparse/.gitignore"]);
  await fs.rm(path.join(root, "sparse", ".gitignore"));
  assert.deepEqual(await gitIgnored(["sparse/hidden.txt"], true), ["sparse/hidden.txt"]);
  assert.deepEqual(await candidates(["sparse/hidden.txt", "src/a.ts"], true), ["sparse/hidden.txt", "src/a.ts"]);
  await git(["update-index", "--no-skip-worktree", "sparse/.gitignore"]);
  await git(["rm", "--cached", "-q", "sparse/.gitignore"]);
  await git(["update-index", "--index-version", "2"]);

  // Git refuses paths inside a submodule when judging with the index.
  await fs.mkdir(path.join(root, "nested"));
  await git(["init", "-q"], path.join(root, "nested"));
  await git([...identity, "commit", "-q", "--allow-empty", "-m", "nested"], path.join(root, "nested"));
  await git(["add", "nested"]);
  assert.ok(await gitIgnored(["nested/file.txt"], true) instanceof Error);
  assert.deepEqual(await candidates(["nested/file.txt", "src/a.ts"], true), ["nested/file.txt"]);
  assert.deepEqual(await candidates(["nested/file.txt", "src/a.ts"], false), [], "without the index, only rules matter");

  // A rule file that cannot be read is Git's to report.
  await fs.mkdir(path.join(root, "broken", ".gitignore"), { recursive: true });
  assert.deepEqual(await candidates(["broken/a.ts", "src/a.ts"], false), ["broken/a.ts", "src/a.ts"]);
});
