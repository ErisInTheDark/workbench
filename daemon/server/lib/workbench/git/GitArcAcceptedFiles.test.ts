/* Exports: none. Tests protect held-view freshness by write stamp, folder-relative paths and accepted reads. */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import GitArcAcceptedFiles from "./GitArcAcceptedFiles";

const repoRoot = path.resolve("/repo");

function fakeRepository(baselines: Record<string, Record<string, string>>) {
  const state = { stamp: "one" as string | null, baseline: "base-1", paths: ["instructions/AGENTS.md"], heldReads: 0, baselineReads: 0 };
  const files = new GitArcAcceptedFiles(repoRoot, {
    readStamp: async () => state.stamp,
    readHeld: async () => {
      state.heldReads += 1;
      return { baseline: state.baseline, paths: [...state.paths] };
    },
    readBaseline: async (baseline, paths) => {
      state.baselineReads += 1;
      return new Map(paths.map(held => {
        const contents = baselines[baseline]?.[held];
        return [held, contents === undefined ? null : Buffer.from(contents)] as const;
      }));
    },
  });
  return { files, state };
}

test("a held view is reread only after the write stamp changes", async () => {
  const { files, state } = fakeRepository({});
  const folder = path.join(repoRoot, "instructions");
  assert.equal((await files.view(folder)).holds("AGENTS.md"), true);
  assert.equal((await files.view(folder)).holds("AGENTS.md"), true);
  assert.equal(state.heldReads, 1);

  state.paths = ["instructions/wb/git.md"];
  assert.equal((await files.view(folder)).holds("wb/git.md"), false);
  state.stamp = "two";
  const refreshed = await files.view(folder);
  assert.equal(refreshed.holds("wb/git.md"), true);
  assert.equal(refreshed.holds("AGENTS.md"), false);
  assert.equal(state.heldReads, 2);

  state.stamp = null;
  await files.view(folder);
  await files.view(folder);
  assert.equal(state.heldReads, 4);
});

test("folder views map held paths beneath the folder and read their accepted text once per baseline", async () => {
  const { files, state } = fakeRepository({
    "base-1": { "instructions/AGENTS.md": "accepted base" },
    "base-2": { "instructions/AGENTS.md": "accepted later" },
  });
  state.paths = ["instructions/AGENTS.md", "instructions/wb/new.md", "AGENTS.md"];
  const view = await files.view(path.join(repoRoot, "instructions"));
  assert.deepEqual(view.heldUnder("").sort(), ["AGENTS.md", "wb/new.md"]);
  assert.deepEqual(view.heldUnder("wb"), ["wb/new.md"]);
  assert.equal(await view.readAccepted("AGENTS.md"), "accepted base");
  assert.equal(await view.readAccepted("AGENTS.md"), "accepted base");
  assert.equal(await view.readAccepted("wb/new.md"), null);
  assert.equal(state.baselineReads, 2);

  assert.deepEqual((await files.view(repoRoot)).heldUnder("").sort(), ["AGENTS.md", "instructions/AGENTS.md", "instructions/wb/new.md"]);

  state.stamp = "two";
  state.baseline = "base-2";
  assert.equal(await (await files.view(path.join(repoRoot, "instructions"))).readAccepted("AGENTS.md"), "accepted later");
});
