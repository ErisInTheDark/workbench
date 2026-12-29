/*
 * No production exports. Tests protect the agy home view: real folders are shared through links, loose files are copied, the
 * user's hooks survive beside Workbench's claim gate and shell denial (even when their file is malformed), entries the real home
 * lost leave the view, the real home's config is never written, and thread views keep their path while naming their newest
 * process's `wb` endpoint.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import AntigravityHomeView, {
  ANTIGRAVITY_CLAIM_HOOK_NAME, ANTIGRAVITY_SHELL_HOOK_NAME, ANTIGRAVITY_WB_MCP_TIMEOUT_SECONDS, antigravityViewHooks,
} from "./AntigravityHomeView";

test("Workbench's gates join the user's hooks and replace stale copies of themselves", () => {
  const hooks = antigravityViewHooks({
    mine: { PreToolUse: [{ matcher: "*", hooks: [] }] },
    [ANTIGRAVITY_CLAIM_HOOK_NAME]: { PreToolUse: [] },
  }, "wb __hook file-change-claim", "linux");
  assert.deepEqual(Object.keys(hooks), ["mine", ANTIGRAVITY_CLAIM_HOOK_NAME, ANTIGRAVITY_SHELL_HOOK_NAME]);
  assert.equal(hooks[ANTIGRAVITY_CLAIM_HOOK_NAME].PreToolUse[0].hooks[0].command, "wb __hook file-change-claim");
  const denial = hooks[ANTIGRAVITY_SHELL_HOOK_NAME].PreToolUse[0];
  assert.equal(denial.matcher, "run_command");
  assert.match(denial.hooks[0].command, /"decision":"deny"/u, "the shell denial needs no daemon to answer");
});

test("the view shares real folders, copies files, keeps hooks working and never writes the real home", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "wb-agy-home-"));
  try {
    const real = path.join(base, "real");
    const view = path.join(base, "view");
    await fs.mkdir(path.join(real, "skills"), { recursive: true });
    await fs.mkdir(path.join(real, "config"), { recursive: true });
    await fs.writeFile(path.join(real, "GEMINI.md"), "rules");
    await fs.writeFile(path.join(real, "config", "hooks.json"), "{ not json");
    const home = new AntigravityHomeView({ sessionsRoot: base, realRoot: real, hookCommand: "wb __hook file-change-claim" });
    assert.equal(await home.prepareThread("view", "http://127.0.0.1:1/mcp"), view);

    await fs.writeFile(path.join(view, "antigravity-cli", "session.json"), "{}");
    assert.equal(await fs.readFile(path.join(real, "antigravity-cli", "session.json"), "utf8"), "{}", "agy's sessions land in the real home");
    assert.equal(await fs.readFile(path.join(view, "GEMINI.md"), "utf8"), "rules");
    const hooks = JSON.parse(await fs.readFile(path.join(view, "config", "hooks.json"), "utf8"));
    assert.ok(hooks[ANTIGRAVITY_CLAIM_HOOK_NAME] && hooks[ANTIGRAVITY_SHELL_HOOK_NAME], "a malformed user file never drops the gates");
    assert.equal(await fs.readFile(path.join(real, "config", "hooks.json"), "utf8"), "{ not json");

    await fs.rm(path.join(real, "GEMINI.md"));
    await home.prepareThread("view", "http://127.0.0.1:1/mcp");
    await assert.rejects(fs.lstat(path.join(view, "GEMINI.md")), { code: "ENOENT" });
    assert.ok((await fs.lstat(path.join(real, "skills"))).isDirectory(), "refreshing never removes real folders");
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("a thread view keeps its path, names its newest process's wb endpoint with agy's call cut lifted and keeps the user's servers", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "wb-agy-home-"));
  try {
    const real = path.join(base, "real");
    const sessions = path.join(base, "sessions");
    await fs.mkdir(path.join(real, "skills"), { recursive: true });
    await fs.mkdir(path.join(real, "config"), { recursive: true });
    const userConfig = JSON.stringify({ mcpServers: { mine: { command: "node" }, wb: { serverUrl: "http://stale" } } });
    await fs.writeFile(path.join(real, "config", "mcp_config.json"), userConfig);
    const home = new AntigravityHomeView({ sessionsRoot: sessions, realRoot: real, hookCommand: "wb __hook file-change-claim" });
    const first = await home.prepareThread("thread", "http://127.0.0.1:1/mcp?client=a");
    const relaunched = await home.prepareThread("thread", "http://127.0.0.1:1/mcp?client=b");
    const other = await home.prepareThread("other", "http://127.0.0.1:1/mcp?client=c");

    assert.equal(relaunched, first, "agy's prompt carries the path, so a thread keeps one");
    const config = JSON.parse(await fs.readFile(path.join(first, "config", "mcp_config.json"), "utf8"));
    assert.deepEqual(config.mcpServers, {
      mine: { command: "node" }, wb: { serverUrl: "http://127.0.0.1:1/mcp?client=b", timeoutSeconds: ANTIGRAVITY_WB_MCP_TIMEOUT_SECONDS },
    });
    const otherConfig = JSON.parse(await fs.readFile(path.join(other, "config", "mcp_config.json"), "utf8"));
    assert.equal(otherConfig.mcpServers.wb.serverUrl, "http://127.0.0.1:1/mcp?client=c", "each thread reaches only its own endpoint");
    assert.ok(JSON.parse(await fs.readFile(path.join(first, "config", "hooks.json"), "utf8"))[ANTIGRAVITY_CLAIM_HOOK_NAME]);
    assert.equal(await fs.readFile(path.join(real, "config", "mcp_config.json"), "utf8"), userConfig, "the real config is never written");

    await home.clearSessions();
    await assert.rejects(fs.lstat(first), { code: "ENOENT" });
    await assert.rejects(fs.lstat(other), { code: "ENOENT" });
    assert.ok((await fs.lstat(path.join(real, "skills"))).isDirectory(), "clearing never follows links into the real home");
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
