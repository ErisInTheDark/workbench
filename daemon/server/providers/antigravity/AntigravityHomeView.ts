/*
 * Exports:
 * - ANTIGRAVITY_CLAIM_HOOK_NAME/ANTIGRAVITY_SHELL_HOOK_NAME: the hooks.json entries Workbench adds to the view.
 * - antigravityShellDenialCommand: the hook command that refuses agy's own shell, pointing at Workbench's.
 * - antigravityViewHooks: the user's hooks.json entries plus Workbench's file claim gate and shell denial.
 * - ANTIGRAVITY_WB_MCP_TIMEOUT_SECONDS/antigravityViewMcpConfig: the user's mcp_config.json servers plus `wb`, with agy's call cut lifted.
 * - AntigravityHomeViewOptions: the folder holding one view per thread, the user's real agy home and the claim hook command.
 * - default AntigravityHomeView: keep `--gemini-dir` views of the user's real agy home, one per thread: folders link to the real
 *   ones (sessions, skills and credentials stay shared), loose files are copied, and each view's own `config/` adds the Workbench
 *   hooks and its process's `wb` server. The real home is never written.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const ANTIGRAVITY_CLAIM_HOOK_NAME = "workbench-claims";
export const ANTIGRAVITY_SHELL_HOOK_NAME = "workbench-shell";
/** agy's file tools (hooks docs, "Tool matchers"). */
const FILE_TOOLS = "write_file|edit_file";
const SHELL_DENIAL = { decision: "deny", reason: "Workbench runs shell commands. Use the mcp_wb_shell tool instead." };
const CONFIG = "config";
const HOOKS = "hooks.json";
const MCP = "mcp_config.json";

/**
 * Prints the denial itself, so agy's shell stays closed even when the daemon cannot answer. agy runs hooks through `cmd.exe` on
 * Windows, whose `echo` prints the JSON verbatim, and `sh` elsewhere.
 */
export function antigravityShellDenialCommand(platform: NodeJS.Platform = process.platform) {
  const json = JSON.stringify(SHELL_DENIAL);
  return platform === "win32" ? `echo ${json}` : `printf '%s\\n' '${json}'`;
}

/**
 * agy cuts MCP calls at 180 s unless a `mcp_config.json` entry sets `timeoutSeconds` (antigravity.google/docs/mcp, "MCP server
 * timeouts"); ACP's client servers have no such field. Workbench's long waits own their own deadlines, so `wb` gets Codex code mode's 6 h.
 */
export const ANTIGRAVITY_WB_MCP_TIMEOUT_SECONDS = 6 * 60 * 60;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The user's MCP servers plus Workbench's `wb` at this process's endpoint; a same-named user server is replaced. */
export function antigravityViewMcpConfig(userConfig: unknown, wbUrl: string) {
  const own = asRecord(userConfig);
  const { wb: _wb, ...kept } = asRecord(own.mcpServers);
  return { ...own, mcpServers: { ...kept, wb: { serverUrl: wbUrl, timeoutSeconds: ANTIGRAVITY_WB_MCP_TIMEOUT_SECONDS } } };
}

export interface AntigravityHomeViewOptions {
  /** Workbench-owned folder holding one view per thread, each naming its current process's own `wb` endpoint. */
  sessionsRoot: string;
  /** The user's real agy home; defaults to their GEMINI_HOME, else `~/.gemini`. */
  realRoot?: string;
  /** Command agy runs before each file tool call; it answers allow or deny for the call's path. */
  hookCommand: string;
}

/**
 * Workbench's gates go last so the user's own hooks still run first; entries of the same names are replaced. Files need claims,
 * and shell commands go through Workbench's shell, as on every other provider.
 */
export function antigravityViewHooks(userHooks: unknown, hookCommand: string, platform: NodeJS.Platform = process.platform) {
  const own = asRecord(userHooks);
  const { [ANTIGRAVITY_CLAIM_HOOK_NAME]: _claims, [ANTIGRAVITY_SHELL_HOOK_NAME]: _shell, ...kept } = own;
  return {
    ...kept,
    [ANTIGRAVITY_CLAIM_HOOK_NAME]: {
      PreToolUse: [{ matcher: FILE_TOOLS, hooks: [{ type: "command", command: hookCommand, timeout: 30 }] }],
    },
    [ANTIGRAVITY_SHELL_HOOK_NAME]: {
      PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: antigravityShellDenialCommand(platform), timeout: 10 }] }],
    },
  };
}

async function lstat(target: string) {
  try { return await fs.lstat(target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Remove a view entry without ever following a link into the user's real data. */
async function removeOwned(target: string): Promise<void> {
  const stat = await lstat(target);
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    try { await fs.unlink(target); }
    catch (error) {
      if (!["EPERM", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await fs.rmdir(target);
    }
    return;
  }
  if (stat.isDirectory()) {
    for (const entry of await fs.readdir(target)) await removeOwned(path.join(target, entry));
    await fs.rmdir(target);
    return;
  }
  await fs.unlink(target);
}

async function linkDirectory(from: string, to: string) {
  const stat = await lstat(to);
  if (stat?.isSymbolicLink() && path.resolve(await fs.readlink(to)) === path.resolve(from)) return;
  await removeOwned(to);
  await fs.symlink(from, to, "junction");
}

/** Mirror one real folder into the view: folders linked, files copied; view entries the real folder lost are removed. */
async function mirror(real: string, view: string, skip: ReadonlySet<string>) {
  await fs.mkdir(view, { recursive: true });
  const entries = await fs.readdir(real, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const names = new Set(entries.map(entry => entry.name));
  for (const entry of entries) {
    if (skip.has(entry.name) || entry.name.endsWith(".lock")) continue;
    const from = path.join(real, entry.name);
    const to = path.join(view, entry.name);
    if (entry.isDirectory()) await linkDirectory(from, to);
    else if (entry.isFile()) {
      if ((await lstat(to))?.isSymbolicLink()) await removeOwned(to);
      await fs.copyFile(from, to);
    }
  }
  for (const name of await fs.readdir(view)) {
    if (!names.has(name) && !skip.has(name)) await removeOwned(path.join(view, name));
  }
}

export default class AntigravityHomeView {
  readonly realRoot: string;

  constructor(private readonly options: AntigravityHomeViewOptions) {
    this.realRoot = options.realRoot ?? path.join(os.homedir(), ".gemini");
  }

  /**
   * Refresh a thread's view before its process launches, naming that process's `wb` endpoint. agy's prompt carries the view's
   * path, so one path per thread keeps its cached prefix across processes; a thread runs one process at a time.
   */
  async prepareThread(threadId: string, wbUrl: string) {
    const home = path.join(this.options.sessionsRoot, threadId);
    await this.write(home, wbUrl);
    return home;
  }

  /** Remove every view; only while no agy process runs. */
  async clearSessions() {
    const entries = await fs.readdir(this.options.sessionsRoot).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) await removeOwned(path.join(this.options.sessionsRoot, entry));
  }

  private async write(root: string, wbUrl: string) {
    // agy keeps sessions here; it must be the real folder even before the user's first terminal run.
    await fs.mkdir(path.join(this.realRoot, "antigravity-cli"), { recursive: true });
    await mirror(this.realRoot, root, new Set([CONFIG]));
    const configView = path.join(root, CONFIG);
    if ((await lstat(configView))?.isSymbolicLink()) await removeOwned(configView);
    await mirror(path.join(this.realRoot, CONFIG), configView, new Set([HOOKS, MCP]));
    const hooks = antigravityViewHooks(await this.readUserConfig(HOOKS), this.options.hookCommand);
    await fs.writeFile(path.join(configView, HOOKS), `${JSON.stringify(hooks, null, 2)}\n`);
    const mcp = antigravityViewMcpConfig(await this.readUserConfig(MCP), wbUrl);
    await fs.writeFile(path.join(configView, MCP), `${JSON.stringify(mcp, null, 2)}\n`);
  }

  /** A malformed file would make agy reject it whole, so the view keeps Workbench's entries working without it. */
  private async readUserConfig(name: string): Promise<unknown> {
    try { return JSON.parse(await fs.readFile(path.join(this.realRoot, CONFIG, name), "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
      return {};
    }
  }
}
