/*
 * Exports:
 * - CodexSandboxAclControllerOptions: platform, Codex capability file, runner and filesystem ports.
 * - default CodexSandboxAclController: silently repair Codex Windows sandbox ACL side effects: write ACEs that never reached
 *   existing objects, alternating daemon-user and sandbox-user passes because each can only rewrite ACLs on objects it owns,
 *   and stale deny ACEs Codex leaves on linked worktree git folders.
 */
import path from "node:path";

import { logProcess } from "workbench-shared/process/process-log";
import CodexSandboxDenyPruner from "./CodexSandboxDenyPruner";
import {
  codexSandboxAclPowershellCommand, codexSandboxRootKey, defaultCodexSandboxAclRunner, parseCodexCapabilities, parseIcaclsAcl,
  parseIcaclsObjects, pathExists, powershellLiteral, readCodexCapabilities, sanitizeAclError,
  type CodexSandboxAclCommandRunner, type CodexSandboxAclRunner, type IcaclsAce,
} from "./codex-sandbox-acl";

export interface CodexSandboxAclControllerOptions {
  platform?: NodeJS.Platform;
  readCapabilities?: () => Promise<string | null>;
  runner?: CodexSandboxAclRunner;
  exists?: (target: string) => Promise<boolean>;
  /** Reads a root's `.git` file to find a linked worktree's git folder; null when it is not a readable file. */
  readGitFile?: (target: string) => Promise<string | null>;
}

type SandboxRoot = { key: string; root: string; sids: string[] };
/** `broken` counts objects found missing an ACE during the pass; `fixed` of those verified repaired afterwards. */
type PassResult = { broken: number; fixed: number; failed: number };

/** Alternating identities converge within depth; this bounds pathological ownership layering. */
const MAX_PASSES = 4;

function inheritsAll(aces: readonly IcaclsAce[], sids: readonly string[]) {
  const inherited = new Set(aces.filter((ace) => ace.inherited && !ace.deny && ace.sid).map((ace) => ace.sid));
  return sids.every((sid) => inherited.has(sid));
}

/**
 * Re-apply each broken object's own DACL so Windows recomputes inherited ACEs from its parent and keeps explicit ones.
 * Uses only .NET so module autoloading cannot fail under an inherited PowerShell 7 module path or a sandbox token.
 */
function repairScript(root: SandboxRoot, targets: readonly string[]) {
  return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$sids = @(${root.sids.map(powershellLiteral).join(", ")})
$targets = @(${targets.map(powershellLiteral).join(", ")})
$access = [System.Security.AccessControl.AccessControlSections]::Access
$sections = $access -bor [System.Security.AccessControl.AccessControlSections]::Owner
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$script:broken = 0; $script:fixed = 0; $script:failed = 0
function Test-Inherits($acl) {
  $have = @{}
  foreach ($rule in $acl.GetAccessRules($false, $true, [System.Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow') { $have[$rule.IdentityReference.Value] = $true }
  }
  foreach ($sid in $sids) { if (-not $have.ContainsKey($sid)) { return $false } }
  return $true
}
function Repair($info) {
  try { $acl = $info.GetAccessControl($sections) } catch { $script:failed++; return }
  if ($acl.AreAccessRulesProtected -or (Test-Inherits $acl)) { return }
  $script:broken++
  # Only an object's owner may rewrite its DACL; the other identity's pass owns the rest.
  if (-not $me.Equals($acl.GetOwner([System.Security.Principal.SecurityIdentifier]))) { return }
  try {
    $acl = $info.GetAccessControl($access)
    $acl.SetSecurityDescriptorSddlForm($acl.GetSecurityDescriptorSddlForm($access), $access)
    $info.SetAccessControl($acl)
  } catch {}
  try { if (Test-Inherits ($info.GetAccessControl($access))) { $script:fixed++ } } catch {}
}
if ($targets.Count) {
  foreach ($target in $targets) {
    if ([System.IO.Directory]::Exists($target)) { Repair ([System.IO.DirectoryInfo]::new($target)) } else { Repair ([System.IO.FileInfo]::new($target)) }
  }
} else {
  # Breadth-first: shallow folders are fixed first, and each fix propagates into its own subtree.
  $queue = [System.Collections.Generic.Queue[System.IO.DirectoryInfo]]::new()
  $queue.Enqueue([System.IO.DirectoryInfo]::new(${powershellLiteral(root.root)}))
  while ($queue.Count) {
    try { $entries = $queue.Dequeue().GetFileSystemInfos() } catch { $script:failed++; continue }
    foreach ($entry in $entries) {
      Repair $entry
      if (($entry -is [System.IO.DirectoryInfo]) -and -not ($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { $queue.Enqueue($entry) }
    }
  }
}
"WBACL broken=$($script:broken) fixed=$($script:fixed) failed=$($script:failed)"
`;
}

function parsePass(stdout: string): PassResult {
  const match = /WBACL broken=(\d+) fixed=(\d+) failed=(\d+)/u.exec(stdout);
  if (!match) throw new Error("The ACL repair pass reported no result.");
  return { broken: Number(match[1]), fixed: Number(match[2]), failed: Number(match[3]) };
}

export default class CodexSandboxAclController {
  private readonly platform: NodeJS.Platform;
  private readonly readCapabilities: NonNullable<CodexSandboxAclControllerOptions["readCapabilities"]>;
  private readonly runner: CodexSandboxAclRunner;
  private readonly exists: NonNullable<CodexSandboxAclControllerOptions["exists"]>;
  private readonly denies: CodexSandboxDenyPruner;
  private readonly lifetime = new AbortController();
  /** Root+SID sets a verified full walk found clean; nothing else may mark a root healthy. */
  private readonly healthy = new Set<string>();
  /** Root+SID sets whose direct children scanned clean; skips rescans without claiming deep health. */
  private readonly scanned = new Set<string>();
  private readonly walks = new Map<string, Promise<void>>();
  private readonly scans = new Map<string, Promise<void>>();
  /** Every background lookup, scan and walk; each settles without rejecting. */
  private readonly background = new Set<Promise<void>>();

  constructor(options: CodexSandboxAclControllerOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.readCapabilities = options.readCapabilities ?? readCodexCapabilities;
    this.runner = options.runner ?? defaultCodexSandboxAclRunner;
    this.exists = options.exists ?? pathExists;
    this.denies = new CodexSandboxDenyPruner({
      readCapabilities: this.readCapabilities, runner: this.runner, exists: this.exists,
      ...options.readGitFile ? { readGitFile: options.readGitFile } : {},
    });
  }

  /** Repair every target's ancestor chain before a sandboxed patch writes it. Never throws except on abort. */
  async ensureWritable(paths: readonly string[], signal: AbortSignal, sandbox?: CodexSandboxAclCommandRunner) {
    if (this.platform !== "win32" || !paths.length) return;
    const linked = AbortSignal.any([signal, this.lifetime.signal]);
    try {
      for (const root of await this.roots(paths, linked)) {
        if (this.healthy.has(this.healthKey(root))) continue;
        const broken = await this.brokenChains(root, paths.filter((candidate) => this.contains(root, candidate)), linked);
        if (!broken.length) continue;
        const result = await this.repair(root, broken, sandbox, linked);
        logProcess({
          source: "CODEX", subject: `patch target ACLs under ${root.root}`, status: result.failed ? "degraded" : "recovered",
          detail: `${result.fixed} of ${result.broken} repaired${result.failed ? `, ${result.failed} still unwritable` : ""}`,
        });
        this.scheduleWalk(root, sandbox);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!this.lifetime.signal.aborted) logProcess({ source: "CODEX", subject: "patch target ACL repair", status: "failed", error: sanitizeAclError(error) });
    }
  }

  /**
   * Scan the sandbox root above a command cwd and repair the whole tree in the background when its children lost inheritance;
   * also prune stale deny ACEs before they fill a linked worktree git folder's ACL.
   */
  checkInBackground(cwd: string, sandbox?: CodexSandboxAclCommandRunner) {
    if (this.platform !== "win32" || this.lifetime.signal.aborted) return;
    void this.track(this.roots([cwd], this.lifetime.signal).then((roots) => {
      for (const root of roots) this.scheduleScan(root, sandbox);
    }, (error) => {
      if (!this.lifetime.signal.aborted) logProcess({ source: "CODEX", subject: `sandbox root lookup for ${cwd}`, status: "failed", error: sanitizeAclError(error) });
    }));
    void this.track(this.denies.prune(this.lifetime.signal));
  }

  /** Resolve once no background repair remains, including work scheduled while waiting. */
  async idle() {
    while (this.background.size) await Promise.all(this.background);
  }

  async dispose() {
    this.lifetime.abort(new Error("Codex sandbox ACL repair was disposed."));
    await this.idle();
  }

  private track(work: Promise<void>) {
    this.background.add(work);
    void work.finally(() => this.background.delete(work));
    return work;
  }

  private healthKey(root: SandboxRoot) {
    return `${root.key}\0${[...root.sids].sort().join(",")}`;
  }

  private contains(root: SandboxRoot, target: string) {
    const key = codexSandboxRootKey(target);
    return key !== root.key && key.startsWith(`${root.key}/`);
  }

  /** Codex roots containing the targets, limited to SIDs the root really grants as inheritable allow ACEs. */
  private async roots(paths: readonly string[], signal: AbortSignal): Promise<SandboxRoot[]> {
    const raw = await this.readCapabilities();
    signal.throwIfAborted();
    if (!raw) return [];
    const sidsByKey = new Map<string, Set<string>>();
    for (const { key, sid } of parseCodexCapabilities(raw)) {
      const normalized = codexSandboxRootKey(key);
      sidsByKey.set(normalized, (sidsByKey.get(normalized) ?? new Set()).add(sid));
    }
    const roots: SandboxRoot[] = [];
    for (const [key, sids] of sidsByKey) {
      const root = path.win32.normalize(key);
      // Shell cwds are usually the root itself; patch targets are always beneath it.
      if (!paths.some((target) => codexSandboxRootKey(target) === key || this.contains({ key, root, sids: [] }, target))) continue;
      const aces = await this.read(root, signal);
      const granted = aces.filter((ace) => !ace.inherited && !ace.deny && ace.sid && sids.has(ace.sid)
        && ace.flags.includes("(OI)") && ace.flags.includes("(CI)"));
      const required = [...new Set(granted.map((ace) => ace.sid!))];
      if (required.length) roots.push({ key, root, sids: required });
    }
    return roots;
  }

  private async read(target: string, signal: AbortSignal) {
    const { code, stdout } = await this.runner.icacls([target], signal);
    signal.throwIfAborted();
    const aces = parseIcaclsAcl(stdout.split(/\r?\n/u));
    if (code !== 0 && !aces.length) throw new Error(`icacls could not read an ACL (exit ${code}).`);
    return aces;
  }

  /** Existing chain objects, top-down, from the first one missing a sandbox ACE to each target. */
  private async brokenChains(root: SandboxRoot, targets: readonly string[], signal: AbortSignal) {
    const reads = new Map<string, Promise<IcaclsAce[]>>();
    const broken: string[] = [];
    for (const target of targets) {
      const segments = path.win32.relative(root.root, path.win32.resolve(target)).split(/[\\/]+/u).filter(Boolean);
      let current = root.root;
      let repairing = false;
      for (const segment of segments) {
        current = path.win32.join(current, segment);
        if (!await this.exists(current)) break;
        signal.throwIfAborted();
        const key = current.toLowerCase();
        let pending = reads.get(key);
        if (!pending) {
          pending = this.read(current, signal);
          reads.set(key, pending);
        }
        // Once an ancestor is re-inherited, every descendant's inherited ACEs must be recomputed too.
        repairing ||= !inheritsAll(await pending, root.sids);
        if (repairing && !broken.some((candidate) => candidate.toLowerCase() === key)) broken.push(current);
      }
    }
    return broken;
  }

  /** Alternate daemon and sandbox passes until clean or neither identity can make progress. */
  private async repair(root: SandboxRoot, targets: readonly string[], sandbox: CodexSandboxAclCommandRunner | undefined, signal: AbortSignal) {
    // Sandboxed agents create most objects that miss the grant, so their owner goes first.
    const identities = sandbox ? [sandbox, this.runner.daemon] : [this.runner.daemon];
    const command = codexSandboxAclPowershellCommand(repairScript(root, targets));
    let broken: number | null = null;
    let fixed = 0;
    let remaining = 0;
    let idle = 0;
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const { code, stdout } = await identities[pass % identities.length](command, root.root, signal);
      signal.throwIfAborted();
      if (code !== 0) throw new Error(`An ACL repair pass exited ${code}.`);
      const result = parsePass(stdout);
      broken ??= result.broken;
      fixed += result.fixed;
      remaining = result.broken - result.fixed;
      if (!remaining) break;
      idle = result.fixed ? 0 : idle + 1;
      if (idle >= identities.length) break;
    }
    return { broken: broken ?? 0, fixed, failed: remaining };
  }

  private scheduleScan(root: SandboxRoot, sandbox: CodexSandboxAclCommandRunner | undefined) {
    const key = this.healthKey(root);
    if (this.healthy.has(key) || this.scanned.has(key) || this.scans.has(key) || this.walks.has(key)) return;
    const scan = (async () => {
      try {
        const { code, stdout } = await this.runner.icacls([path.win32.join(root.root, "*")], this.lifetime.signal);
        const children = parseIcaclsObjects(stdout);
        if (code !== 0 && !children.length) throw new Error(`icacls could not read sandbox root children (exit ${code}).`);
        // Children without inherited ACEs opted out of inheritance; no repair can change them.
        const broken = children.filter((aces) => aces.some((ace) => ace.inherited) && !inheritsAll(aces, root.sids)).length;
        if (broken) {
          logProcess({
            source: "CODEX", subject: `sandbox ACEs under ${root.root}`, status: "degraded",
            detail: `${broken} of ${children.length} children lack inherited ACEs; repairing`,
          });
          this.scheduleWalk(root, sandbox);
        } else this.scanned.add(key);
      } catch (error) {
        if (!this.lifetime.signal.aborted) logProcess({ source: "CODEX", subject: `sandbox ACL scan of ${root.root}`, status: "failed", error: sanitizeAclError(error) });
      } finally {
        this.scans.delete(key);
      }
    })();
    this.scans.set(key, this.track(scan));
  }

  private scheduleWalk(root: SandboxRoot, sandbox: CodexSandboxAclCommandRunner | undefined) {
    const key = this.healthKey(root);
    if (this.healthy.has(key) || this.walks.has(key)) return;
    const walk = (async () => {
      const startedAt = Date.now();
      const subject = `sandbox ACE repair below ${root.root}`;
      const identity = sandbox ? "" : "; without a sandbox identity";
      try {
        const result = await this.repair(root, [], sandbox, this.lifetime.signal);
        logProcess({
          source: "CODEX", subject, status: result.failed ? "degraded" : "ok", elapsedMs: Date.now() - startedAt,
          detail: `${result.fixed} repaired${result.failed ? `, ${result.failed} still unwritable` : ""}${identity}`,
        });
        if (result.failed) return;
        this.healthy.add(key);
      } catch (error) {
        if (!this.lifetime.signal.aborted) logProcess({ source: "CODEX", subject, status: "failed", detail: identity.slice(2) || null, error: sanitizeAclError(error) });
      } finally {
        this.walks.delete(key);
      }
    })();
    this.walks.set(key, this.track(walk));
  }
}
