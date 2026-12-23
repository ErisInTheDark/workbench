/*
 * No production exports. Regression wards protect large literal path sets, bounded transient Git recovery, and read-only worktree change detection.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import WorkbenchTemporaryDirectory from "../WorkbenchTemporaryDirectory.ts";
import ReloadDirtSnapshotRepository from "./ReloadDirtSnapshotRepository.ts";

const run = promisify(execFile);

async function createGitReadFailureShim(
  directory: string,
  actualGitPath: string,
  mode: "once" | "twice",
) {
  const firstFailure = path.join(directory, "first-failure");
  const secondFailure = path.join(directory, "second-failure");
  const shimPath = path.join(directory, "git-read-failure-shim.mjs");
  await fs.writeFile(shimPath, [
    "import { spawnSync } from 'node:child_process';",
    "import fs from 'node:fs';",
    `const actualGitPath = ${JSON.stringify(actualGitPath)};`,
    `const firstFailure = ${JSON.stringify(firstFailure)};`,
    `const secondFailure = ${JSON.stringify(secondFailure)};`,
    `const mode = ${JSON.stringify(mode)};`,
    "const args = process.argv.slice(2);",
    "if (args[0] === '--literal-pathspecs' && args.includes('diff')) {",
    "  if (!fs.existsSync(firstFailure)) { fs.writeFileSync(firstFailure, ''); process.exit(1); }",
    "  if (mode === 'twice' && !fs.existsSync(secondFailure)) { fs.writeFileSync(secondFailure, ''); process.exit(1); }",
    "}",
    "const result = spawnSync(actualGitPath, args, { env: process.env, stdio: 'inherit' });",
    "if (result.error) throw result.error;",
    "process.exit(result.status ?? 1);",
  ].join("\n"));
  return { argumentPrefix: [shimPath], executable: process.execPath, firstFailure, secondFailure };
}

async function gitExecutablePath() {
  const locator = process.platform === "win32" ? "where.exe" : "which";
  const executable = (await run(locator, ["git"])).stdout.split(/\r?\n/u).find(Boolean);
  if (!executable) throw new Error("Git executable was not found.");
  return executable;
}

async function createChangedRepository(context: test.TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-reload-git-retry-");
  const repoRoot = temporary.path;
  context.after(async () => {
    await temporary.dispose();
  });
  const gitPath = await gitExecutablePath();
  const git = async (...args: string[]) => await run(gitPath, args, { cwd: repoRoot });
  await git("init");
  await git("config", "user.email", "workbench@example.invalid");
  await git("config", "user.name", "Workbench test");
  await fs.writeFile(path.join(repoRoot, "source.ts"), "before\n");
  await git("add", ".");
  await git("commit", "-m", "baseline");
  await fs.writeFile(path.join(repoRoot, "source.ts"), "after\n");
  return { gitPath, repoRoot, temporary };
}

test("silent transient Git reads retry once", async (context) => {
  const { gitPath, repoRoot, temporary } = await createChangedRepository(context);
  const shim = await createGitReadFailureShim(temporary.path, gitPath, "once");

  const repository = new ReloadDirtSnapshotRepository(repoRoot, shim.executable, shim.argumentPrefix);
  assert.deepEqual(await repository.listWorktreeChangedPaths("HEAD", ["source.ts"]), ["source.ts"]);
  await fs.access(shim.firstFailure);
});

test("silent persistent Git reads stop after one retry", async (context) => {
  const { gitPath, repoRoot, temporary } = await createChangedRepository(context);
  const shim = await createGitReadFailureShim(temporary.path, gitPath, "twice");

  const repository = new ReloadDirtSnapshotRepository(repoRoot, shim.executable, shim.argumentPrefix);
  await assert.rejects(repository.listWorktreeChangedPaths("HEAD", ["source.ts"]));
  await fs.access(shim.firstFailure);
  await fs.access(shim.secondFailure);
});

test("scoped reload checks do not open unrelated worktree files", { skip: process.platform !== "win32" }, async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-reload-read-boundary-");
  const repoRoot = temporary.path;
  context.after(async () => {
    await temporary.dispose();
  });
  const git = async (...args: string[]) => await run("git", args, { cwd: repoRoot });
  await git("init");
  await git("config", "user.email", "workbench@example.invalid");
  await git("config", "user.name", "Workbench test");
  await fs.writeFile(path.join(repoRoot, "source.ts"), "before\n");
  const unrelatedPath = path.join(repoRoot, "editor.tsx");
  await fs.writeFile(unrelatedPath, "before\n");
  // Files written in the same instant as an index are racily clean, and any index write rechecks those by reading them.
  const past = new Date(Date.now() - 60_000);
  for (const file of ["source.ts", unrelatedPath]) await fs.utimes(path.resolve(repoRoot, file), past, past);
  await git("add", ".");
  await git("commit", "-m", "baseline");
  await fs.writeFile(path.join(repoRoot, "source.ts"), "after!\n");
  await fs.writeFile(unrelatedPath, "after!\n");
  const probePath = path.join(repoRoot, "read-probe.cjs");
  const markerPath = path.join(repoRoot, "unrelated-read");
  await fs.writeFile(probePath, [
    "const fs = require('node:fs');",
    `fs.writeFileSync(${JSON.stringify(markerPath)}, 'opened');`,
    "process.stdout.write(fs.readFileSync(0));",
  ].join("\n"));
  await fs.writeFile(path.join(repoRoot, ".gitattributes"), "editor.tsx filter=read-probe\n");
  await git("config", "filter.read-probe.clean", `"${process.execPath.replaceAll("\\", "/")}" "${probePath.replaceAll("\\", "/")}"`);
  const repository = new ReloadDirtSnapshotRepository(repoRoot);
  assert.deepEqual(await repository.listWorktreeChangedPaths("HEAD", ["source.ts"]), ["source.ts"]);
  await assert.rejects(fs.access(markerPath), { code: "ENOENT" }, "unrelated files must not be read or passed through clean filters");

  const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
    "$ErrorActionPreference = 'Stop'",
    "$file = [System.IO.File]::Open($env:WORKBENCH_LOCKED_TEST_FILE, 'Open', 'Read', 'None')",
    "try { [Console]::Out.WriteLine('ready'); [Console]::In.ReadLine() | Out-Null } finally { $file.Dispose() }",
  ].join("; ")], {
    env: { ...process.env, WORKBENCH_LOCKED_TEST_FILE: unrelatedPath },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  holder.stderr.on("data", chunk => { stderr = `${stderr}${chunk}`.slice(-2_000); });
  const exited = new Promise<void>((resolve, reject) => {
    holder.once("error", reject);
    holder.once("exit", code => code === 0 ? resolve() : reject(new Error(`Lock holder failed (${code}): ${stderr}`)));
  });
  const ready = new Promise<void>((resolve, reject) => {
    holder.stdout.once("data", () => resolve());
    void exited.then(() => reject(new Error("Lock holder exited before readiness.")), reject);
  });
  try {
    await ready;
    await assert.rejects(fs.readFile(unrelatedPath));
    assert.deepEqual(await repository.listWorktreeChangedPaths("HEAD", ["source.ts"]), ["source.ts"]);
  } finally {
    holder.stdin.end("\n");
    await exited;
  }
});

async function listObjectPaths(rootPath: string) {
  const paths: string[] = [];
  const visit = async (directoryPath: string, relativePath: string) => {
    for (const entry of await fs.readdir(directoryPath, { withFileTypes: true })) {
      const entryPath = path.join(directoryPath, entry.name);
      const entryRelativePath = path.posix.join(relativePath, entry.name);
      if (entry.isDirectory()) await visit(entryPath, entryRelativePath);
      else paths.push(entryRelativePath);
    }
  };
  await visit(path.join(rootPath, ".git", "objects"), "");
  return paths.sort();
}

test("large scoped reads preserve exact path ownership without writing Git objects", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-reload-snapshot-");
  const repoRoot = temporary.path;
  const git = async (...args: string[]) => await run("git", args, { cwd: repoRoot });
  context.after(async () => {
    await temporary.dispose();
  });
  await git("init");
  await git("config", "user.email", "workbench@example.invalid");
  await git("config", "user.name", "Workbench test");
  await fs.mkdir(path.join(repoRoot, "sources"), { recursive: true });

  const missingSourcePaths = Array.from({ length: 220 }, (_, index) => (
    `sources/retired-${String(index).padStart(3, "0")}-${"x".repeat(132)}.ts`
  ));
  const editedPath = "sources/edited.ts";
  const deletedPath = "sources/deleted.ts";
  const untrackedBaselinePath = "sources/untracked-baseline.ts";
  await fs.writeFile(path.join(repoRoot, editedPath), "export const edited = false;\n", "utf8");
  await fs.writeFile(path.join(repoRoot, deletedPath), "export const deleted = false;\n", "utf8");
  await fs.writeFile(path.join(repoRoot, untrackedBaselinePath), "export const untracked = false;\n", "utf8");
  await fs.mkdir(path.join(repoRoot, "nested"), { recursive: true });
  await fs.writeFile(path.join(repoRoot, "nested", "owned.ts"), "export const nested = false;\n", "utf8");
  await fs.writeFile(path.join(repoRoot, "outside.ts"), "export const outside = 1;\n", "utf8");
  await git("add", ".");
  await git("commit", "-m", "initial");
  const baseline = (await git("rev-parse", "HEAD")).stdout.trim();
  await git("rm", "--cached", untrackedBaselinePath);
  await git("commit", "-m", "stop tracking baseline source");

  const literalPath = "sources/[literal].ts";
  await fs.writeFile(path.join(repoRoot, editedPath), "export const edited = true;\n", "utf8");
  await fs.rm(path.join(repoRoot, deletedPath));
  await fs.writeFile(path.join(repoRoot, literalPath), "export const literal = true;\n", "utf8");
  await fs.writeFile(path.join(repoRoot, "nested", "owned.ts"), "export const nested = true;\n", "utf8");
  await fs.writeFile(path.join(repoRoot, "outside.ts"), "export const outside = 2;\n", "utf8");

  const repository = new ReloadDirtSnapshotRepository(repoRoot);
  const selectedPaths = [
    ...missingSourcePaths,
    editedPath,
    deletedPath,
    literalPath,
    untrackedBaselinePath,
    "nested",
  ];
  const objectsBefore = await listObjectPaths(repoRoot);

  assert.deepEqual(
    await repository.listWorktreeChangedPaths(baseline, selectedPaths),
    [deletedPath, editedPath, literalPath, "nested/owned.ts"].sort((left, right) => left.localeCompare(right)),
  );
  assert.deepEqual(await repository.listWorktreeChangedPaths(baseline, ["outside.ts"]), ["outside.ts"]);
  await fs.writeFile(path.join(repoRoot, untrackedBaselinePath), "export const untracked = true;\n", "utf8");
  assert.deepEqual(
    await repository.listWorktreeChangedPaths(baseline, [untrackedBaselinePath]),
    [untrackedBaselinePath],
  );
  assert.deepEqual(await listObjectPaths(repoRoot), objectsBefore);
});

test("reload snapshots rehash only files changed since the real index, and still hold every change", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-reload-stat-seed-");
  const repoRoot = temporary.path;
  context.after(async () => { await temporary.dispose(); });
  const git = async (...args: string[]) => (await run("git", args, { cwd: repoRoot })).stdout;
  await git("init");
  await git("config", "user.email", "workbench@example.invalid");
  await git("config", "user.name", "Workbench test");
  const probePath = path.join(repoRoot, "read-probe.cjs");
  const markerPath = path.join(repoRoot, "unchanged-read");
  await fs.writeFile(probePath, [
    "const fs = require('node:fs');",
    `fs.writeFileSync(${JSON.stringify(markerPath)}, 'opened');`,
    "process.stdout.write(fs.readFileSync(0));",
  ].join("\n"));
  await fs.writeFile(path.join(repoRoot, ".gitignore"), "read-probe.cjs\nunchanged-read\n");
  await fs.writeFile(path.join(repoRoot, ".gitattributes"), "unchanged.ts filter=read-probe\n");
  await git("config", "filter.read-probe.clean", `"${process.execPath.replaceAll("\\", "/")}" "${probePath.replaceAll("\\", "/")}"`);
  await fs.writeFile(path.join(repoRoot, "unchanged.ts"), "same\n");
  await fs.writeFile(path.join(repoRoot, "edited.ts"), "before\n");
  // Older than the index, so Git trusts the index's stat data instead of treating the files as racily clean.
  const past = new Date(Date.now() - 60_000);
  for (const file of ["unchanged.ts", "edited.ts", ".gitattributes", ".gitignore"]) await fs.utimes(path.join(repoRoot, file), past, past);
  await git("add", ".");
  await git("commit", "-m", "baseline");
  await fs.rm(markerPath);
  await fs.writeFile(path.join(repoRoot, "edited.ts"), "after\n");

  const repository = new ReloadDirtSnapshotRepository(repoRoot);
  const tree = await repository.writeWorktreeTree();
  assert.equal(await git("cat-file", "-p", `${tree}:edited.ts`), "after\n");
  assert.deepEqual(await repository.listWorktreeChangedPaths("HEAD", ["unchanged.ts", "edited.ts"]), ["edited.ts"]);
  await assert.rejects(fs.access(markerPath), { code: "ENOENT" }, "files unchanged since the real index must not be rehashed");
});

test("worktree change detection ignores line endings autocrlf normalises away despite a stale index size", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-reload-stale-size-");
  const repoRoot = temporary.path;
  context.after(async () => { await temporary.dispose(); });
  const git = async (...args: string[]) => (await run("git", args, { cwd: repoRoot })).stdout;
  await git("init");
  await git("config", "user.email", "workbench@example.invalid");
  await git("config", "user.name", "Workbench test");
  await git("config", "core.autocrlf", "true");
  await fs.writeFile(path.join(repoRoot, "normalised.ts"), "one\ntwo\n");
  await fs.writeFile(path.join(repoRoot, "edited.ts"), "before\n");
  await git("add", ".");
  await git("commit", "-m", "baseline");
  await fs.writeFile(path.join(repoRoot, "normalised.ts"), "one\r\ntwo\r\n");
  await fs.writeFile(path.join(repoRoot, "edited.ts"), "after\n");
  assert.match(await git("status", "--porcelain"), / M normalised\.ts/u, "fixture leaves stale index stat");

  const repository = new ReloadDirtSnapshotRepository(repoRoot);
  assert.deepEqual(await repository.listWorktreeChangedPaths("HEAD", ["normalised.ts", "edited.ts"]), ["edited.ts"]);
});

test("reload snapshots commit without a configured Git identity", async (context) => {
  const repositoryTemporary = await WorkbenchTemporaryDirectory.create("workbench-reload-identity-");
  const configTemporary = await WorkbenchTemporaryDirectory.create("workbench-reload-identity-config-");
  const repoRoot = repositoryTemporary.path;
  context.after(async () => {
    await repositoryTemporary.dispose();
    await configTemporary.dispose();
  });
  const git = async (...args: string[]) => await run("git", args, { cwd: repoRoot });
  await git("init");
  await fs.writeFile(path.join(repoRoot, "source.ts"), "before\n");
  // Seed HEAD with a command-line-only identity so the repository itself has no usable one.
  await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "add", ".");
  await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "baseline");

  const emptyGlobalConfig = path.join(configTemporary.path, "gitconfig");
  await fs.writeFile(emptyGlobalConfig, "");
  const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = emptyGlobalConfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  try {
    const repository = new ReloadDirtSnapshotRepository(repoRoot);
    const tree = await repository.writeWorktreeTree();
    const head = (await git("rev-parse", "HEAD")).stdout.trim();
    assert.match(await repository.createCommitFromTree(tree, head, "workbench reload snapshot"), /^[a-f0-9]{40}$/u);
  } finally {
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
    if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
  }
});
