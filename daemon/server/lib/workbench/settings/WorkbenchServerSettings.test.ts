/* No production exports. Protect durable capabilities, update ordering and reopen. */
import assert from "node:assert/strict";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { test } from "node:test";
import WorkbenchServerSettings from "./WorkbenchServerSettings.ts";
import WorkbenchDatabaseController from "../../../database/WorkbenchDatabaseController.ts";
import { THREAD_AUTO_COMPACT_DEFAULTS } from "workbench-shared/workbench/settings/thread-auto-compact";

// One database and one worker reopen cover every setting: each fresh database worker costs more than the checks.
test("compaction rules, capabilities, discovery folders and web search exclusions default safely, merge serialised updates and persist across worker reopen", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-server-settings-");
  const options = { databasePath: path.join(temporary.path, "workbench.sqlite3") };
  let database = new WorkbenchDatabaseController(options);
  try {
    const settings = new WorkbenchServerSettings(database);
    assert.deepEqual(await settings.readThreadAutoCompact(), THREAD_AUTO_COMPACT_DEFAULTS);
    assert.deepEqual(await settings.readLocalCapabilities(), { browseRawCommandsEnabled: false });
    assert.deepEqual(await settings.readProjectDiscoveryRoots(), []);
    await Promise.all([
      settings.updateThreadAutoCompact("claude", { tokenThreshold: 250_000 }),
      settings.updateThreadAutoCompact("claude", { idleMinutes: 40 }),
      settings.updateThreadAutoCompact("claude", { enabled: false }),
      settings.updateThreadAutoCompact("codex", { turnEndTokenThreshold: 300_000 }),
      settings.updateLocalCapabilities(current => ({ browseRawCommandsEnabled: !current.browseRawCommandsEnabled })),
      settings.updateLocalCapabilities(current => ({ browseRawCommandsEnabled: !current.browseRawCommandsEnabled })),
    ]);
    await assert.rejects(settings.updateThreadAutoCompact("codex", { idleMinutes: 30 }), /no idle compaction rule/);
    assert.deepEqual(await settings.readLocalCapabilities(), { browseRawCommandsEnabled: false });
    await settings.writeLocalCapabilities({ browseRawCommandsEnabled: true });
    await settings.replaceProjectDiscoveryRoots(["C:/first", "D:/second"]);
    assert.deepEqual(await settings.readProjectDiscoveryRoots(), ["C:/first", "D:/second"]);
    assert.deepEqual(await settings.readWebSearchExcluded(), []);
    await settings.replaceWebSearchExcluded(["firecrawl", "exa"]);
    await settings.replaceWebSearchExcluded(["firecrawl", "tavily", "firecrawl"]);
    await database.close();

    database = new WorkbenchDatabaseController(options);
    const reopened = new WorkbenchServerSettings(database);
    assert.deepEqual(await reopened.readThreadAutoCompact(), {
      ...THREAD_AUTO_COMPACT_DEFAULTS,
      claude: { enabled: false, idle: { tokenThreshold: 250_000, minutes: 40 }, turnEndTokenThreshold: 500_000 },
      codex: { ...THREAD_AUTO_COMPACT_DEFAULTS.codex, turnEndTokenThreshold: 300_000 },
    });
    assert.deepEqual(await reopened.readLocalCapabilities(), { browseRawCommandsEnabled: true });
    assert.deepEqual(await reopened.readProjectDiscoveryRoots(), ["C:/first", "D:/second"]);
    assert.deepEqual(await reopened.readWebSearchExcluded(), ["firecrawl", "tavily"]);
    await reopened.replaceProjectDiscoveryRoots([]);
    assert.deepEqual(await reopened.readProjectDiscoveryRoots(), []);
  } finally {
    await database.close();
    await temporary.dispose();
  }
});
