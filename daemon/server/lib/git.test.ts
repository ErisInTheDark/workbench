/*
 * No production exports. Protect read-only origin parsing without checkout trust, Git-directory classification,
 * lock-free explorer change reads with bounded untracked line counts and remembered tracked counts that follow edits and
 * HEAD, owned exact-path `info/exclude` blocks, and populated submodule discovery.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  getGitChanges, readGitProjectMetadata, readPopulatedGitSubmodules, readRegisteredGitWorktrees, resolveGitDirectory, syncGitInfoExclude,
} from "./git";

const execute = promisify(execFile);
const readerPath = path.join(__dirname, "git.ts");

async function gitInput(root: string, args: string[], input: string) {
  const child = execute("git", ["-C", root, ...args], { windowsHide: true });
  child.child.stdin!.end(input);
  return (await child).stdout.trim();
}

async function isGitIgnored(root: string, relativePath: string) {
  try {
    await execute("git", ["-C", root, "check-ignore", "-q", "--no-index", "--", relativePath], { windowsHide: true });
    return true;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false;
    throw error;
  }
}

test("owned info/exclude blocks ignore exactly their listed paths and keep user lines", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-git-exclude-");
  context.after(async () => await temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await execute("git", ["init", "-q", root], { windowsHide: true });
  const excludePath = path.join(root, ".git", "info", "exclude");
  await fs.writeFile(excludePath, "*.log\n", "utf8");

  await syncGitInfoExclude(root, "generated", ["wb/notes [draft].md", "wb/kept.md"]);
  assert.equal(await isGitIgnored(root, "wb/notes [draft].md"), true);
  assert.equal(await isGitIgnored(root, "wb/kept.md"), true);
  assert.equal(await isGitIgnored(root, "wb/notes d.md"), false);
  assert.equal(await isGitIgnored(root, "nested/wb/kept.md"), false);
  assert.equal(await isGitIgnored(root, "wb/user.md"), false);
  assert.equal(await isGitIgnored(root, "debug.log"), true);

  await syncGitInfoExclude(root, "generated", ["wb/kept.md"]);
  assert.equal(await isGitIgnored(root, "wb/notes [draft].md"), false);
  assert.equal(await isGitIgnored(root, "wb/kept.md"), true);
  assert.equal(await isGitIgnored(root, "debug.log"), true);
  const settled = await fs.readFile(excludePath, "utf8");
  await syncGitInfoExclude(root, "generated", ["wb/kept.md"]);
  assert.equal(await fs.readFile(excludePath, "utf8"), settled);

  const plain = path.join(temporary.path, "plain");
  await fs.mkdir(plain);
  await syncGitInfoExclude(plain, "generated", ["wb/kept.md"]);
  assert.deepEqual(await fs.readdir(plain), []);
});

test("concurrent info/exclude owners all keep their blocks", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-git-exclude-race-");
  context.after(async () => await temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await execute("git", ["init", "-q", root], { windowsHide: true });
  const owners = Array.from({ length: 10 }, (_, index) => `owner ${index}`);
  await Promise.all(owners.map(async (owner, index) => await syncGitInfoExclude(root, owner, [`notes/${index}.md`])));
  for (const [index] of owners.entries()) assert.equal(await isGitIgnored(root, `notes/${index}.md`), true, `notes/${index}.md lost its block`);
});

test("missing Git HEAD markers are not repositories, while an unborn checkout is", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-git-marker-");
  const root = temporary.path;
  context.after(async () => await temporary.dispose());
  const empty = path.join(root, "empty");
  const brokenLink = path.join(root, "broken-link");
  const unborn = path.join(root, "unborn");
  await fs.mkdir(path.join(empty, ".git"), { recursive: true });
  await fs.mkdir(brokenLink);
  await fs.writeFile(path.join(brokenLink, ".git"), "gitdir: ../missing-gitdir\n");
  await execute("git", ["init", "-q", unborn], { windowsHide: true });

  assert.equal(await resolveGitDirectory(empty), null);
  assert.equal(await readGitProjectMetadata(empty), null);
  assert.equal(await resolveGitDirectory(brokenLink), null);
  assert.ok(await resolveGitDirectory(unborn));
  assert.ok(await readGitProjectMetadata(unborn));
});

test("origin parsing does not require trusting a checkout owned by another identity", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-origin-trust-");
  const root = temporary.path;
  // Tighten only this probe's trust policy so an inherited fixture allowlist cannot mask the failure.
  const env = {
    ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "",
  };
  try {
    await execute("git", ["init", "-q", root], { windowsHide: true });
    await fs.appendFile(path.join(root, ".git", "config"), '\n[remote "origin"]\nurl = https://example.test/owner/repo.git\n');
    await assert.rejects(execute("git", ["-C", root, "rev-parse", "--show-toplevel"], { env, windowsHide: true }),
      (error: Error & { stderr?: string }) => /dubious ownership/u.test(error.stderr ?? ""));
    const result = await execute(process.execPath, [
      "--import", "tsx", "-e",
      `const { readGitProjectMetadata } = require(${JSON.stringify(readerPath)}); readGitProjectMetadata(process.argv[1]).then(value => process.stdout.write(JSON.stringify(value)));`,
      root,
    ], { env, windowsHide: true });
    assert.deepEqual(JSON.parse(result.stdout), {
      origin: "https://example.test/owner/repo.git",
      identity: null,
      linkedWorktree: false,
      commonGitDirectory: await fs.realpath(path.join(root, ".git")),
    });
  } finally { await temporary.dispose(); }
});

test("local config parsing preserves Git syntax, separate directories, absent origins, and malformed-file failures", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-origin-config-");
  const root = temporary.path;
  const checkout = path.join(root, "checkout");
  const metadata = path.join(root, "metadata");
  try {
    await execute("git", ["init", "-q", `--separate-git-dir=${metadata}`, checkout], { windowsHide: true });
    const commonGitDirectory = await fs.realpath(metadata);
    const bare = { origin: null, identity: null, linkedWorktree: false, commonGitDirectory };
    assert.deepEqual(await readGitProjectMetadata(checkout), bare);
    const config = path.join(metadata, "config");
    const original = await fs.readFile(config, "utf8");
    await fs.writeFile(path.join(metadata, "included"), '[remote "origin"]\nurl = https://wrong.test/repo\n');
    await fs.writeFile(config, `${original}\n[include]\npath = included\n[remote "origin"]\nurl = "https://example.test/owner/repo.git" # retained syntax\n`);
    assert.deepEqual(await readGitProjectMetadata(checkout), { ...bare, origin: "https://example.test/owner/repo.git" });
    await fs.writeFile(config, `${original}\n[include]\npath = included\n`);
    assert.deepEqual(await readGitProjectMetadata(checkout), bare);
    await fs.writeFile(config, `${original}\n[workbench]\nidentity = 0F5C2A4E-1B2C-4D3E-8F90-123456789ABC\n`);
    assert.deepEqual(await readGitProjectMetadata(checkout), { ...bare, identity: "0f5c2a4e-1b2c-4d3e-8f90-123456789abc" });
    await fs.writeFile(config, `${original}\n[workbench]\nidentity = not-a-uuid\n`);
    await assert.rejects(readGitProjectMetadata(checkout), /workbench\.identity/u);
    await fs.writeFile(config, "[broken");
    await assert.rejects(readGitProjectMetadata(checkout));
    await fs.rename(config, path.join(metadata, "saved-config"));
    assert.deepEqual(await readGitProjectMetadata(checkout), bare);
  } finally { await temporary.dispose(); }
});

test("explorer changes report real edits without writing the shared index", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-git-changes-");
  const root = temporary.path;
  const git = async (...args: string[]) => await execute("git", ["-C", root, ...args], { windowsHide: true });
  try {
    await git("init", "-q");
    await fs.writeFile(path.join(root, "touched.txt"), "same\n");
    await fs.writeFile(path.join(root, "edited.txt"), "one\n");
    await git("add", ".");
    await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
    const future = new Date(Date.now() + 60 * 60 * 1000);
    await fs.utimes(path.join(root, "touched.txt"), future, future);
    await fs.writeFile(path.join(root, "edited.txt"), "one\ntwo\n");
    await fs.writeFile(path.join(root, "untracked.txt"), "a\nb\n");
    await fs.writeFile(path.join(root, "unterminated.txt"), "a\r\nb");
    await fs.writeFile(path.join(root, "binary.bin"), Buffer.from([0x61, 0x0a, 0x00, 0x0a]));
    await fs.writeFile(path.join(root, "oversized.log"), Buffer.alloc(8 * 1024 * 1024 + 1, 0x0a));
    // Past the binary sniff, so the count needs the rest of the file.
    await fs.writeFile(path.join(root, "long.txt"), "x\n".repeat(10_000));
    const index = await fs.readFile(path.join(root, ".git", "index"));

    assert.deepEqual(await getGitChanges(root), {
      "edited.txt": { additions: 1, deletions: 0 },
      "binary.bin": { additions: 0, deletions: 0 },
      "long.txt": { additions: 10_000, deletions: 0 },
      "oversized.log": { additions: 0, deletions: 0 },
      "untracked.txt": { additions: 2, deletions: 0 },
      "unterminated.txt": { additions: 2, deletions: 0 },
    });
    assert.deepEqual(await fs.readFile(path.join(root, ".git", "index")), index);

    // Same size, new content: a remembered count must follow the file's modification time.
    await fs.writeFile(path.join(root, "untracked.txt"), "abc\n");
    const later = new Date(Date.now() + 2 * 60 * 60 * 1000);
    await fs.utimes(path.join(root, "untracked.txt"), later, later);
    assert.deepEqual((await getGitChanges(root))["untracked.txt"], { additions: 1, deletions: 0 });
  } finally { await temporary.dispose(); }
});

test("remembered tracked counts follow each file's edits and HEAD", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-git-tracked-counts-");
  const root = temporary.path;
  const file = path.join(root, "a.txt");
  const git = async (...args: string[]) => await execute("git", ["-C", root, "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", ...args], { windowsHide: true });
  // Edits dated in the past, since edits from the last moments are never remembered.
  const hourAgo = new Date(Date.now() - 60 * 60_000);
  const halfHourAgo = new Date(Date.now() - 30 * 60_000);
  const edit = async (content: string, at: Date) => {
    await fs.writeFile(file, content);
    await fs.utimes(file, at, at);
  };
  try {
    await git("init", "-q");
    await fs.writeFile(file, "one\n");
    await git("add", ".");
    await git("commit", "-qm", "first");

    await edit("one\ntwo\n", hourAgo);
    assert.deepEqual(await getGitChanges(root), { "a.txt": { additions: 1, deletions: 0 } });

    await edit("uno\ndos\n", halfHourAgo);
    assert.deepEqual(await getGitChanges(root), { "a.txt": { additions: 2, deletions: 1 } });

    // HEAD moves under an untouched file: only HEAD tells the remembered counts apart from the new ones.
    const uno = await gitInput(root, ["hash-object", "-w", "--stdin"], "uno\n");
    const tree = await gitInput(root, ["mktree"], `100644 blob ${uno}\ta.txt\n`);
    const second = await gitInput(root, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit-tree", tree, "-p", "HEAD", "-m", "second"], "");
    await git("update-ref", "HEAD", second);
    assert.deepEqual(await getGitChanges(root), { "a.txt": { additions: 1, deletions: 0 } });
  } finally { await temporary.dispose(); }
});

test("linked worktrees reject malformed common repository configuration", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-origin-worktree-");
  const root = temporary.path;
  const main = path.join(root, "main");
  const linked = path.join(root, "linked");
  try {
    await execute("git", ["init", "-q", main], { windowsHide: true });
    await execute("git", ["-C", main, "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "fixture"], { windowsHide: true });
    await execute("git", ["-C", main, "worktree", "add", "--detach", linked], { windowsHide: true });
    await fs.writeFile(path.join(main, ".git", "config"), "[invalid");
    await assert.rejects(readGitProjectMetadata(linked));
  } finally { await temporary.dispose(); }
});

test("worktree reads match git without spawning it", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-worktree-files-");
  const root = temporary.path;
  const main = path.join(root, "main");
  try {
    await execute("git", ["init", "-q", main], { windowsHide: true });
    await execute("git", ["-C", main, "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "fixture"], { windowsHide: true });
    for (const name of ["one", "two"]) {
      await execute("git", ["-C", main, "worktree", "add", "--detach", path.join(root, name)], { windowsHide: true });
    }
    const { stdout } = await execute("git", ["-C", main, "worktree", "list", "--porcelain", "-z"], { windowsHide: true });
    const expected = stdout.split("\0").filter(item => item.startsWith("worktree ")).map(item => path.resolve(item.slice(9)));
    for (const checkout of [main, path.join(root, "two")]) {
      assert.deepEqual((await readRegisteredGitWorktrees(checkout)).sort(), expected.sort());
    }
  } finally { await temporary.dispose(); }
});

test("populated submodules recurse through commits-mode ones but never into patch-mode ones", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-populated-submodules-");
  try {
    const root = temporary.path;
    for (const checkout of ["", "public", "public/docs", "vendor/blitz", "vendor/blitz/inner"]) {
      await execute("git", ["init", "-q", path.join(root, checkout)], { windowsHide: true });
    }
    await fs.writeFile(path.join(root, ".gitmodules"), [
      "[submodule \"public\"]", "\tpath = public",
      "[submodule \"blitz\"]", "\tpath = vendor/blitz", "\tworkbench-patch = vendor/patches/blitz.patch",
      "[submodule \"absent\"]", "\tpath = absent",
    ].join("\n"));
    await fs.writeFile(path.join(root, "public", ".gitmodules"), "[submodule \"docs\"]\n\tpath = docs\n");
    await fs.writeFile(path.join(root, "vendor", "blitz", ".gitmodules"), "[submodule \"inner\"]\n\tpath = inner\n");
    const found = (await readPopulatedGitSubmodules(root)).map(({ absolute, registeredBy, submodule }) => ({
      path: path.relative(root, absolute).replace(/\\/gu, "/"), registeredBy: path.relative(root, registeredBy).replace(/\\/gu, "/"),
      patch: submodule.patch,
    }));
    assert.deepEqual(found, [
      { path: "public", registeredBy: "", patch: null },
      { path: "vendor/blitz", registeredBy: "", patch: "vendor/patches/blitz.patch" },
      { path: "public/docs", registeredBy: "public", patch: null },
    ]);
  } finally { await temporary.dispose(); }
});

test("linked worktrees share repository origin identity without trusting the worktree config", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-linked-origin-");
  const root = temporary.path;
  const main = path.join(root, "main");
  const linked = path.join(root, "linked");
  try {
    await execute("git", ["init", "-q", main], { windowsHide: true });
    await execute("git", ["-C", main, "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "fixture"], { windowsHide: true });
    await execute("git", ["-C", main, "remote", "add", "origin", "https://example.test/owner/repo.git"], { windowsHide: true });
    await execute("git", ["-C", main, "worktree", "add", "--detach", linked], { windowsHide: true });
    assert.equal((await readGitProjectMetadata(main))?.origin, "https://example.test/owner/repo.git");
    assert.equal((await readGitProjectMetadata(linked))?.origin, "https://example.test/owner/repo.git");
  } finally { await temporary.dispose(); }
});
