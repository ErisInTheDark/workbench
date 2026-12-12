/*
 * No exports. Protects when installs drift from the lockfile and which version an importer has installed.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import WorkbenchTemporaryDirectory from "./WorkbenchTemporaryDirectory.ts";
import { hasDependencyDrift, readInstalledVersion } from "./pnpm-dependency-state.mjs";

const ENVIRONMENT_DOCUMENT = [
  "---", "lockfileVersion: '9.0'", "", "importers:", "", "  .:", "    packageManagerDependencies:",
  "      pnpm:", "        specifier: 11.22.0", "        version: 11.22.0", "", "snapshots:", "", "  pnpm@11.22.0: {}", "", "---",
].join("\n");

function lockfile({ react = "19.1.0", environment = false } = {}) {
  return [
    ...(environment ? [ENVIRONMENT_DOCUMENT] : []),
    "lockfileVersion: '9.0'", "", "importers:", "",
    "  .:", "    devDependencies:",
    "      node:", "        specifier: runtime:26.9.0", "        version: runtime:26.9.0", "",
    "  app:", "    dependencies:",
    "      react-dom:", `        specifier: ${react}`, `        version: ${react}(react@${react})`,
    "      workbench-shared:", "        specifier: workspace:*", "        version: link:../shared",
    "      string-width-cjs:", "        specifier: npm:string-width@^4", "        version: string-width@4.2.3", "",
    "  daemon:", "    dependencies:",
    "      zod:", "        specifier: 4.3.6", "        version: 4.3.6", "",
    "snapshots:", "",
    `  react-dom@${react}(react@${react}):`, "    dependencies:", `      react: ${react}`, "      scheduler: 0.26.0", "",
    `  react@${react}: {}`, "", "  scheduler@0.26.0: {}", "", "  string-width@4.2.3: {}", "",
    "  zod@4.3.6:", "    optional: true", "    transitivePeerDependencies:", "      - supports-color", "",
  ].join("\n");
}

test("a dependency bump drifts installs, ignoring vp's environment document", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-dependency-state-");
  context.after(() => temporary.dispose());
  const root = temporary.path;
  await fs.mkdir(path.join(root, "node_modules", ".pnpm"), { recursive: true });
  const write = async (wanted: string, installed: string) => {
    await fs.writeFile(path.join(root, "pnpm-lock.yaml"), wanted);
    await fs.writeFile(path.join(root, "node_modules", ".pnpm", "lock.yaml"), installed);
  };
  await write(lockfile({ environment: true }), lockfile());
  assert.equal(await hasDependencyDrift(root), false);

  await write(lockfile({ environment: true, react: "19.2.0" }), lockfile());
  assert.equal(await hasDependencyDrift(root), true);
});

test("installed versions come from the installed lockfile's importer, without peer suffixes", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-dependency-version-");
  context.after(() => temporary.dispose());
  const root = temporary.path;
  assert.equal(await readInstalledVersion(root, "app", "react-dom"), null);
  await fs.mkdir(path.join(root, "node_modules", ".pnpm"), { recursive: true });
  await fs.writeFile(path.join(root, "node_modules", ".pnpm", "lock.yaml"), lockfile({ react: "19.2.0" }));
  assert.equal(await readInstalledVersion(root, "app", "react-dom"), "19.2.0");
  assert.equal(await readInstalledVersion(root, "daemon", "react-dom"), null);
});

test("missing installed dependencies drift; a missing lockfile does not", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-dependency-state-missing-");
  context.after(() => temporary.dispose());
  assert.equal(await hasDependencyDrift(temporary.path), false);
  await fs.writeFile(path.join(temporary.path, "pnpm-lock.yaml"), lockfile());
  assert.equal(await hasDependencyDrift(temporary.path), true);
});
