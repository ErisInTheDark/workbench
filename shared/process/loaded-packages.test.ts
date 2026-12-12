/*
 * No exports. Protects that a process records exactly the package directories it loaded, through CommonJS, ESM and worker threads.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import WorkbenchTemporaryDirectory from "../WorkbenchTemporaryDirectory.ts";
import { packageDirectory } from "./loaded-packages.mjs";

const run = promisify(execFile);

test("package directories follow pnpm's virtual store and scoped names, and ignore repository files", () => {
  const store = path.join("repo", "node_modules", ".pnpm", "@openai+codex@0.177.1", "node_modules");
  assert.equal(packageDirectory(path.join(store, "@openai", "codex", "bin", "codex.js")), path.join(store, "@openai", "codex"));
  assert.equal(packageDirectory(path.join("repo", "node_modules", "zod", "index.js")), path.join("repo", "node_modules", "zod"));
  assert.equal(packageDirectory(path.join("repo", "shared", "index.ts")), null);
});

test("a process records the packages it requires and imports, and none it only has installed", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-loaded-packages-");
  context.after(() => temporary.dispose());
  const root = temporary.path;
  const modules = path.join(root, "node_modules");
  const write = async (relative: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(modules, relative)), { recursive: true });
    await fs.writeFile(path.join(modules, relative), text);
  };
  await write("cjs-only/package.json", JSON.stringify({ name: "cjs-only", main: "index.js" }));
  await write("cjs-only/index.js", "exports.ok = true;\n");
  await write("@scope/esm-only/package.json", JSON.stringify({ name: "@scope/esm-only", type: "module", exports: "./index.js" }));
  await write("@scope/esm-only/index.js", "export const ok = true;\n");
  await write("never-loaded/package.json", JSON.stringify({ name: "never-loaded" }));
  await write("worker-only/package.json", JSON.stringify({ name: "worker-only", main: "index.js" }));
  await write("worker-only/index.js", "exports.ok = true;\n");
  const observerPath = path.join(import.meta.dirname, "loaded-packages.mjs");
  const observer = pathToFileURL(observerPath).href;
  const worker = [
    `require(${JSON.stringify(observerPath)});`,
    `require(require("node:module").createRequire(${JSON.stringify(path.join(root, "main.mjs"))}).resolve("worker-only"));`,
  ].join("\n");
  await fs.writeFile(path.join(root, "main.mjs"), [
    `import { loadedPackageDirectories } from ${JSON.stringify(observer)};`,
    "import { createRequire } from \"node:module\";",
    "import { BroadcastChannel, Worker } from \"node:worker_threads\";",
    "createRequire(import.meta.url)(\"cjs-only\");",
    "await import(\"@scope/esm-only\");",
    "const main = loadedPackageDirectories();",
    // The worker's loads reach the main thread over the observer's channel; listening on it shows what arrives.
    `const channel = new BroadcastChannel(${JSON.stringify("workbench.process.loadedPackages.v1")});`,
    "const broadcast = new Promise(resolve => { channel.onmessage = ({ data }) => { channel.close(); resolve(data); }; });",
    `new Worker(${JSON.stringify(worker)}, { eval: true });`,
    "process.stdout.write(JSON.stringify({ main, worker: await broadcast }));",
  ].join("\n"));

  const { stdout } = await run(process.execPath, [path.join(root, "main.mjs")], { cwd: root });
  const realModules = await fs.realpath(modules);
  const result = JSON.parse(stdout) as { main: string[]; worker: string };
  assert.deepEqual(result.main, [path.join(realModules, "@scope", "esm-only"), path.join(realModules, "cjs-only")].sort());
  assert.equal(result.worker, path.join(realModules, "worker-only"));
});
