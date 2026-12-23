/* No production exports. Protect durable session ownership. */
import assert from "node:assert/strict";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { test } from "node:test";
import { rm } from "node:fs/promises";
import path from "node:path";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import WorkbenchDatabaseController from "../../../database/WorkbenchDatabaseController";
import WorkbenchBrowseSessionRegistry from "./WorkbenchBrowseSessionRegistry";
import { insertRow } from "workbench-shared/database/workbench-database-statements";
import { projectTables } from "workbench-shared/workbench/database/schema/project-schema";

test("session updates keep omitted facts and forgetting one session leaves other owners", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-browse-registry-");
  const root = temporary.path;
  const database = new WorkbenchDatabaseController({ databasePath: path.join(root, "workbench.sqlite3") });
  try {
    await database.executeTransaction([insertRow(projectTables.projects, { id: testProjectIds.repo })]);
    let now = 1000;
    const registry = new WorkbenchBrowseSessionRegistry(database, () => now);
    await Promise.all(["a", "b"].map(name => registry.remember({
      name, threadId: name, cwd: "/repo", mode: "headless", projectId: testProjectIds.repo, projectRootPath: "/repo",
    })));
    now = 2000;
    await registry.remember({ name: "a", threadId: "c", cwd: null, mode: null, projectId: null, projectRootPath: null });
    const [moved] = await registry.listByThreadId("c");
    assert.deepEqual(moved, {
      cwd: "/repo", lastActionAt: new Date(2000).toISOString(), mode: "headless", name: "a",
      projectId: testProjectIds.repo, projectRootPath: "/repo", threadId: "c",
    });
    await registry.forget("a");
    assert.deepEqual((await new WorkbenchBrowseSessionRegistry(database).list()).map(session => session.name), ["b"]);
  } finally {
    await database.close();
    await temporary.dispose();
  }
});
