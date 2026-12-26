/*
 * No production exports. Tests protect bundled instruction source and tombstone discovery.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { test } from "node:test";

import { withInstructionDrafts } from "./instruction-draft-test-fixtures";
import {
  readWorkbenchInstructionSources,
  readWorkbenchInstructionTombstones,
} from "./instruction-source";

test("agents receive held sources as accepted while unheld edits apply as saved", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-instruction-drafts-");
  const rootPath = temporary.path;
  try {
    await mkdir(path.join(rootPath, "wb", "mechanics"), { recursive: true });
    await Promise.all([
      writeFile(path.join(rootPath, "AGENTS.md"), "user edit\n", "utf8"),
      writeFile(path.join(rootPath, "wb", "mechanics", "git.md"), "agent draft\n", "utf8"),
      writeFile(path.join(rootPath, "wb", "mechanics", "new.md"), "agent new file\n", "utf8"),
      writeFile(path.join(rootPath, "wb", "mechanics", "draft.md.tombstone"), "", "utf8"),
    ]);
    await withInstructionDrafts(rootPath, {
      "wb/mechanics/git.md": "accepted git",
      "wb/mechanics/new.md": null,
      "wb/mechanics/deleted.md": "accepted deleted",
      "wb/mechanics/draft.md.tombstone": null,
    }, async () => {
      assert.deepEqual(await readWorkbenchInstructionSources(rootPath, "accepted"), [
        { content: "user edit", relativePath: "AGENTS.md" },
        { content: "accepted git", relativePath: "wb/mechanics/git.md" },
        { content: "accepted deleted", relativePath: "wb/mechanics/deleted.md" },
      ]);
      assert.deepEqual(await readWorkbenchInstructionTombstones(rootPath), []);
      assert.deepEqual((await readWorkbenchInstructionSources(rootPath)).map(({ content }) => content), [
        "user edit", "agent draft", "agent new file",
      ]);
    });
  } finally {
    await temporary.dispose();
  }
});

test("instruction discovery separates empty tombstones from mirrored Markdown", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-instruction-source-");
  const rootPath = temporary.path;
  try {
    await mkdir(path.join(rootPath, "wb", "mechanics"), { recursive: true });
    await writeFile(path.join(rootPath, "wb", "mechanics", "active.md"), "# active\n", "utf8");
    await writeFile(path.join(rootPath, "wb", "mechanics", "thread-state.md.tombstone"), "\n", "utf8");

    assert.deepEqual(await readWorkbenchInstructionSources(rootPath), [{
      content: "# active",
      relativePath: "wb/mechanics/active.md",
    }]);
    assert.deepEqual(await readWorkbenchInstructionTombstones(rootPath), [{
      markerRelativePath: "wb/mechanics/thread-state.md.tombstone",
      targetRelativePath: "wb/mechanics/thread-state.md",
    }]);
  } finally {
    await temporary.dispose();
  }
});

test("instruction discovery rejects tombstones containing instructions", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-instruction-tombstone-");
  const rootPath = temporary.path;
  try {
    await writeFile(path.join(rootPath, "retired.md.tombstone"), "not empty\n", "utf8");
    await assert.rejects(
      readWorkbenchInstructionTombstones(rootPath),
      /Instruction tombstone must be empty.*retired\.md\.tombstone/u,
    );
  } finally {
    await temporary.dispose();
  }
});

test("instruction tombstones cannot target user-owned instruction files", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-instruction-user-owned-");
  const rootPath = temporary.path;
  try {
    await mkdir(path.join(rootPath, "agents"), { recursive: true });
    await writeFile(path.join(rootPath, "agents", "default.override.md.tombstone"), "", "utf8");
    await assert.rejects(
      readWorkbenchInstructionTombstones(rootPath),
      /cannot target a user-owned file.*agents\/default\.override\.md/u,
    );
  } finally {
    await temporary.dispose();
  }
});
