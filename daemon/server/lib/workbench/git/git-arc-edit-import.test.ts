/* No production exports. Wards that imports read another checkout without trusting its Git config or ownership. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import WorkbenchTemporaryDirectory from "../WorkbenchTemporaryDirectory.ts";
import { importGitArcEditCheckout, readGitArcEditFile } from "./git-arc-edit-import.ts";
import WorkbenchGitRepository from "./WorkbenchGitRepository.ts";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]) {
  return (await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "core.autocrlf=false", ...args], {
    cwd, windowsHide: true,
  })).stdout;
}

async function setup(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-arc-import-");
  context.after(async () => await temporary.dispose());
  const destination = path.join(temporary.path, "destination");
  const source = path.join(temporary.path, "source");
  await fs.mkdir(destination);
  await git(destination, "init", "-q");
  await fs.writeFile(path.join(destination, "a.txt"), "one\n");
  await git(destination, "add", "a.txt");
  await git(destination, "commit", "-qm", "base");
  await git(temporary.path, "clone", "-q", "--config", "core.autocrlf=false", destination, source);
  const repository = await WorkbenchGitRepository.open(destination);
  const importSource = async () => await importGitArcEditCheckout(
    repository,
    { base: "HEAD", from: source, globs: [], kind: "import", roots: ["."] },
    async (filePath) => {
      const file = await readGitArcEditFile(path.join(destination, filePath));
      return file === "other" ? null : file;
    },
  );
  return { destination, importSource, source, temporary };
}

const changedText = (files: ReadonlyMap<string, { bytes: Buffer } | null>, filePath: string) => files.get(filePath)?.bytes.toString("utf8");

test("imports never run programs the source checkout's config names", async (context) => {
  const { importSource, source, temporary } = await setup(context);
  const marker = path.join(temporary.path, "planted-filter-ran").replace(/\\/gu, "/");
  await git(source, "config", "filter.planted.clean", `touch "${marker}" && cat`);
  await fs.writeFile(path.join(source, ".gitattributes"), "*.txt filter=planted\n");
  await fs.writeFile(path.join(source, "a.txt"), "two\n");

  const { files } = await importSource();
  assert.equal(changedText(files, "a.txt"), "two\n");
  await assert.rejects(fs.access(marker), "the source's clean filter must not run as the daemon");
});

test("imports read a checkout Git would refuse as owned by someone else", async (context) => {
  const { destination, importSource, source } = await setup(context);
  await fs.writeFile(path.join(source, "a.txt"), "two\n");
  await fs.writeFile(path.join(source, "b.txt"), "new\n");
  const saved = new Map(["GIT_TEST_ASSUME_DIFFERENT_OWNER", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0",
    "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1"].map(name => [name, process.env[name]]));
  context.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  // Every repository now looks foreign; only the destination is allowlisted, as a user's own project would be.
  Object.assign(process.env, {
    GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "safe.directory", GIT_CONFIG_VALUE_1: (await fs.realpath(destination)).replace(/\\/gu, "/"),
  });
  await assert.rejects(git(source, "status"), /dubious ownership/u);

  const { files } = await importSource();
  assert.equal(changedText(files, "a.txt"), "two\n");
  assert.equal(changedText(files, "b.txt"), "new\n");
});
