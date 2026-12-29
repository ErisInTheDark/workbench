/*
 * Exports:
 * - CodexSandboxDenyPrunerOptions: Codex capability file, ACL runner and filesystem ports.
 * - default CodexSandboxDenyPruner: remove deny ACEs Codex left on linked worktree git folders for capability SIDs whose root
 *   no longer exists, before they fill the folder's 64 KB ACL and every new sandbox root's setup fails.
 */
import fs from "node:fs/promises";
import path from "node:path";

import { logProcess } from "workbench-shared/process/process-log";
import {
  codexSandboxAclPowershellCommand, parseCodexCapabilities, parseIcaclsAcl, powershellLiteral, sanitizeAclError,
  type CodexSandboxAclRunner,
} from "./codex-sandbox-acl";

export interface CodexSandboxDenyPrunerOptions {
  readCapabilities(): Promise<string | null>;
  runner: CodexSandboxAclRunner;
  exists(target: string): Promise<boolean>;
  /** A root's `.git` file text; null when it is a folder or missing. */
  readGitFile?(target: string): Promise<string | null>;
}

const SID = /^S-1-[0-9-]+$/u;
/** SIDs per removal script, keeping its encoded command line well under Windows' 32,767-character limit. */
const REMOVAL_CHUNK = 150;

async function readGitFile(target: string) {
  try {
    return await fs.readFile(target, "utf8");
  } catch (error) {
    if (["ENOENT", "EISDIR", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

/** .NET, not `icacls /remove`: icacls cannot name Codex's SIDs, which map to no account. */
function removalScript(gitDir: string, sids: readonly string[]) {
  return `
$ErrorActionPreference = 'Stop'
$info = [System.IO.DirectoryInfo]::new(${powershellLiteral(gitDir)})
$acl = $info.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
foreach ($sid in @(${sids.map(powershellLiteral).join(", ")})) {
  $acl.RemoveAccessRuleAll([System.Security.AccessControl.FileSystemAccessRule]::new(
    [System.Security.Principal.SecurityIdentifier]::new($sid),
    [System.Security.AccessControl.FileSystemRights]::Read,
    [System.Security.AccessControl.AccessControlType]::Deny))
}
$info.SetAccessControl($acl)
`;
}

export default class CodexSandboxDenyPruner {
  readonly #readGitFile: NonNullable<CodexSandboxDenyPrunerOptions["readGitFile"]>;
  /** Capability file text of the last pass: denies only grow when Codex adds a root, which changes the file. */
  #pruned: string | null = null;
  #running: Promise<void> | null = null;

  constructor(private readonly options: CodexSandboxDenyPrunerOptions) {
    this.#readGitFile = options.readGitFile ?? readGitFile;
  }

  /** Prune once per capability file change; a call during a pass joins it. Never rejects. */
  prune(signal: AbortSignal) {
    this.#running ??= this.#pass(signal).finally(() => { this.#running = null; });
    return this.#running;
  }

  async #pass(signal: AbortSignal) {
    try {
      const raw = await this.options.readCapabilities();
      signal.throwIfAborted();
      if (!raw || raw === this.#pruned) return;
      // A failed pass waits for the next new root rather than retrying on every command.
      this.#pruned = raw;
      const departed = new Set<string>();
      const roots = new Set<string>();
      for (const { key, sid } of parseCodexCapabilities(raw)) {
        if (!SID.test(sid)) continue;
        const root = path.win32.normalize(key);
        if (await this.options.exists(root)) roots.add(root);
        else departed.add(sid);
        signal.throwIfAborted();
      }
      if (!departed.size) return;
      for (const gitDir of await this.#linkedGitDirs(roots, signal)) await this.#pruneGitDir(gitDir, departed, signal);
    } catch (error) {
      if (!signal.aborted) logProcess({ source: "CODEX", subject: "stale sandbox deny pruning", status: "failed", error: sanitizeAclError(error) });
    }
  }

  /**
   * A linked worktree's git folder sits outside every writable root, so Codex denies it to every root's SID of each
   * command, per-thread scratch folders included; a normal `.git` folder only collects its own root's SIDs.
   */
  async #linkedGitDirs(roots: ReadonlySet<string>, signal: AbortSignal) {
    const gitDirs = new Map<string, string>();
    for (const root of roots) {
      const target = /^gitdir:\s*(.+?)\s*$/mu.exec(await this.#readGitFile(path.win32.join(root, ".git")) ?? "")?.[1];
      signal.throwIfAborted();
      if (!target) continue;
      const gitDir = path.win32.resolve(root, target);
      if (await this.options.exists(gitDir)) gitDirs.set(gitDir.toLowerCase(), gitDir);
    }
    return [...gitDirs.values()];
  }

  async #pruneGitDir(gitDir: string, departed: ReadonlySet<string>, signal: AbortSignal) {
    try {
      const { code, stdout } = await this.options.runner.icacls([gitDir], signal);
      signal.throwIfAborted();
      const aces = parseIcaclsAcl(stdout.split(/\r?\n/u));
      if (code !== 0 && !aces.length) throw new Error(`icacls could not read the ACL (exit ${code}).`);
      const stale = [...new Set(aces.flatMap((ace) => ace.deny && !ace.inherited && ace.sid && departed.has(ace.sid) ? [ace.sid] : []))];
      if (!stale.length) return;
      for (let start = 0; start < stale.length; start += REMOVAL_CHUNK) {
        const command = codexSandboxAclPowershellCommand(removalScript(gitDir, stale.slice(start, start + REMOVAL_CHUNK)));
        const result = await this.options.runner.daemon(command, gitDir, signal);
        signal.throwIfAborted();
        if (result.code !== 0) throw new Error(`A deny removal pass exited ${result.code}.`);
      }
      logProcess({ source: "CODEX", subject: `stale sandbox denies on ${gitDir}`, status: "recovered", detail: `removed ${stale.length} departed roots' denies` });
    } catch (error) {
      if (!signal.aborted) logProcess({ source: "CODEX", subject: `stale sandbox denies on ${gitDir}`, status: "failed", error: sanitizeAclError(error) });
    }
  }
}
