/* No exports. Tests protect that rebuild reporting and the host's startup check agree on what makes a bundled sidecar stale. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";

import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import {
  nativeSidecarSourceFile, nativeSidecarSourceHash, nativeSidecarStale, type NativeSidecarArtifact,
} from "./native-sidecar-artifact.ts";
import { NATIVE_SIDECAR_ARTIFACTS, nativeSidecarForSourcePath } from "./native-sidecar-artifacts.ts";

const sidecar: NativeSidecarArtifact = { label: "fixture", buildScript: "build:fixture", source: "fixture", executable: "fixture", protocol: 1 };
const platform = process.platform === "win32" ? "windows-x64" : "linux-x64";
const executable = process.platform === "win32" ? "fixture.exe" : "fixture";

async function fixture(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("native-sidecar-artifact");
  context.after(() => temporary.dispose());
  const source = path.join(temporary.path, sidecar.source);
  await mkdir(path.join(source, "bin", platform), { recursive: true });
  await mkdir(path.join(source, "nested"), { recursive: true });
  await writeFile(path.join(source, "go.mod"), "module fixture\n");
  await writeFile(path.join(source, "main.go"), "package main\n");
  const bytes = Buffer.from("binary");
  await writeFile(path.join(source, "bin", platform, executable), bytes);
  const publish = async () => writeFile(path.join(source, "bin", "manifest.json"), JSON.stringify({
    protocol: 1,
    artifacts: { [platform]: {
      file: `${platform}/${executable}`,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sourceHash: await nativeSidecarSourceHash(source),
    } },
  }));
  await publish();
  return { root: temporary.path, source, publish };
}

test("the source hash moves exactly when a file counted as sidecar source changes", async context => {
  const { source } = await fixture(context);
  const edits = ["main.go", "extra.go", "go.mod", "go.sum", "main_test.go", "README.md", "nested/inner.go", "bin/manifest.json"];
  for (const name of edits) {
    const before = await nativeSidecarSourceHash(source);
    await writeFile(path.join(source, name), `// ${name} changed\n`);
    const moved = await nativeSidecarSourceHash(source) !== before;
    assert.equal(moved, !name.includes("/") && nativeSidecarSourceFile(name), name);
  }
});

test("a sidecar is stale after a source edit until its build is republished", async context => {
  if (process.arch !== "x64" || !["win32", "linux"].includes(process.platform)) return context.skip("no bundled sidecar platform");
  const { root, source, publish } = await fixture(context);
  assert.equal(await nativeSidecarStale(root, sidecar), false);
  await writeFile(path.join(source, "main_test.go"), "package main\n");
  assert.equal(await nativeSidecarStale(root, sidecar), false);
  await writeFile(path.join(source, "main.go"), "package main\n\nfunc main() {}\n");
  assert.equal(await nativeSidecarStale(root, sidecar), true);
  await publish();
  assert.equal(await nativeSidecarStale(root, sidecar), false);
});

test("only hashed source paths of a registered sidecar call for its rebuild", () => {
  for (const registered of NATIVE_SIDECAR_ARTIFACTS) {
    assert.equal(nativeSidecarForSourcePath(`${registered.source}/main.go`), registered);
    assert.equal(nativeSidecarForSourcePath(`${registered.source}/go.sum`), registered);
    assert.equal(nativeSidecarForSourcePath(`${registered.source}/main_test.go`), null);
    assert.equal(nativeSidecarForSourcePath(`${registered.source}/bin/manifest.json`), null);
    assert.equal(nativeSidecarForSourcePath(`${registered.source}/nested/inner.go`), null);
  }
});
