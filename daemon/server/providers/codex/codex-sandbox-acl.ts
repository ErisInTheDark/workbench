/*
 * Exports:
 * - CodexSandboxAclCommandRunner: run one argv as an identity; the daemon runner ignores the root, the sandbox runner makes it writable.
 * - CodexSandboxAclRunner: daemon-identity ports for icacls reads and repair commands.
 * - IcaclsAce: one ACE of an icacls listing, as inherited/explicit allow or deny facts.
 * - CodexCapabilityRoot: one root Codex gave a capability SID, keyed as Codex spells it.
 * - parseIcaclsAcl: read one icacls object listing into ACE facts.
 * - parseIcaclsObjects: split a multi-object icacls listing into per-object ACE lists.
 * - parseCodexCapabilities: read Codex's `cap_sid` file into its roots and their SIDs.
 * - readCodexCapabilities: Codex's `cap_sid` file text, or null before Codex wrote one.
 * - codexSandboxRootKey: Codex's lowercase forward-slash spelling of a root path.
 * - powershellLiteral: quote a value as a PowerShell single-quoted literal.
 * - codexSandboxAclPowershellCommand: argv running a script in Windows PowerShell, whose .NET exposes file ACL methods.
 * - defaultCodexSandboxAclRunner: icacls and daemon-identity commands through the real system binaries.
 * - pathExists: whether a path exists, symlinks included.
 * - sanitizeAclError: one bounded, control-free line of an error for logs.
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { z } from "workbench-shared/schema";

import { resolveCodexHome } from "../../lib/codex/codex-home";

export type CodexSandboxAclCommandRunner = (command: string[], root: string, signal: AbortSignal) => Promise<{ code: number; stdout: string }>;

export interface CodexSandboxAclRunner {
  /** Reads tolerate partial failures, so the caller interprets the exit code. */
  icacls(args: string[], signal: AbortSignal): Promise<{ code: number; stdout: string }>;
  daemon: CodexSandboxAclCommandRunner;
}

export type IcaclsAce = { sid: string | null; inherited: boolean; deny: boolean; flags: string };
export type CodexCapabilityRoot = { key: string; sid: string };

/** Codex keys capability SIDs by lowercase forward-slash root path. */
const CapabilityFileSchema = z.object({
  workspace_by_cwd: z.record(z.string(), z.string()).optional(),
  writable_root_by_path: z.record(z.string(), z.string()).optional(),
}).loose();

const SID_PATTERN = /(?:^|\s)(S-1-[0-9-]+):\(/u;

export function parseIcaclsAcl(lines: readonly string[]): IcaclsAce[] {
  return lines.flatMap((line) => {
    const flags = /:((?:\([^()]*\))+)\s*$/u.exec(line)?.[1];
    if (!flags) return [];
    return [{
      sid: SID_PATTERN.exec(line)?.[1] ?? null,
      inherited: flags.includes("(I)"),
      deny: flags.includes("(DENY)"),
      flags,
    }];
  });
}

/** Continuation lines of an object's listing are indented. */
export function parseIcaclsObjects(stdout: string) {
  const objects: string[][] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    if (!/^\s/u.test(line)) objects.push([]);
    objects.at(-1)?.push(line);
  }
  return objects.map(parseIcaclsAcl).filter((aces) => aces.length > 0);
}

export function parseCodexCapabilities(raw: string): CodexCapabilityRoot[] {
  const capabilities = CapabilityFileSchema.parse(JSON.parse(raw) as unknown);
  return [capabilities.writable_root_by_path, capabilities.workspace_by_cwd]
    .flatMap((map) => Object.entries(map ?? {}).map(([key, sid]) => ({ key, sid })));
}

export async function readCodexCapabilities() {
  try {
    return await fs.readFile(path.join(resolveCodexHome(), "cap_sid"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function codexSandboxRootKey(target: string) {
  return path.win32.resolve(target).replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase();
}

export function powershellLiteral(value: string) {
  return `'${value.replace(/'/gu, "''")}'`;
}

export function codexSandboxAclPowershellCommand(script: string) {
  return [
    path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ];
}

function runFile(command: string[], signal: AbortSignal) {
  return new Promise<{ code: number; stdout: string }>((resolve, reject) => {
    execFile(command[0], command.slice(1), { maxBuffer: 16 * 1024 * 1024, signal, windowsHide: true }, (error, stdout) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout });
    });
  });
}

export const defaultCodexSandboxAclRunner: CodexSandboxAclRunner = {
  icacls: (args, signal) => runFile([path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), ...args], signal),
  daemon: (command, _root, signal) => runFile(command, signal),
};

export async function pathExists(target: string) {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function sanitizeAclError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/\p{Cc}/gu, " ").slice(0, 400);
}
