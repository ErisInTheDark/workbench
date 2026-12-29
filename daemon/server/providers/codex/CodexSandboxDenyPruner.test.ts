import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";

import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { stripTerminalStyle } from "workbench-shared/process/terminal-style";
import { captureTestOutput } from "../../../../test/capture-test-output.mts";
import CodexSandboxDenyPruner from "./CodexSandboxDenyPruner";
import { defaultCodexSandboxAclRunner, type CodexSandboxAclRunner } from "./codex-sandbox-acl";

const WORKTREE = "c:\\work+wt";
const GIT_DIR = "c:\\work\\.git\\worktrees\\work+wt";
const sid = (n: number) => `S-1-5-21-1000-2000-3000-${n}`;
const LIVE = sid(1);
const DEPARTED = sid(2);
const UNKNOWN = sid(3);
const WORKTREE_SID = sid(4);

function expectPruneLogs(context: TestContext) {
  const prune = (text: string) => / CODEX stale sandbox den/u.test(stripTerminalStyle(text));
  captureTestOutput(context, process.stdout, prune);
  captureTestOutput(context, process.stderr, prune);
}

const denies = (value: string) => [`${value}:(DENY)(W,D,Rc,DC)`, `${value}:(OI)(CI)(IO)(DENY)(W,D,Rc,GW,DC)`];

/** In-memory Windows: existing paths, `.git` files, and each git folder's icacls lines; removal scripts are decoded and applied. */
function fakeWindows(options: { capabilities: Record<string, string>; existing: string[]; gitFiles: Record<string, string>; acl: string[] }) {
  const existing = new Set(options.existing.map((target) => target.toLowerCase()));
  const acls = new Map([[GIT_DIR, options.acl]]);
  const removals: string[][] = [];
  const reads: string[] = [];
  const runner: CodexSandboxAclRunner = {
    icacls: async ([target]) => {
      reads.push(target);
      const lines = acls.get(target.toLowerCase()) ?? [];
      return { code: 0, stdout: `${target} ${lines[0] ?? ""}\n${lines.slice(1).map((line) => `     ${line}`).join("\n")}\n` };
    },
    daemon: async (command) => {
      const script = Buffer.from(command.at(-1)!, "base64").toString("utf16le");
      const target = /DirectoryInfo\]::new\('([^']*)'\)/u.exec(script)![1].toLowerCase();
      const sids = [...(/foreach \(\$sid in @\((.*)\)\)/u.exec(script)?.[1] ?? "").matchAll(/'([^']*)'/gu)].map(([, value]) => value!);
      removals.push(sids);
      acls.set(target, (acls.get(target) ?? []).filter((line) => !(line.includes("(DENY)") && sids.some((value) => line.startsWith(`${value}:`)))));
      return { code: 0, stdout: "" };
    },
  };
  let raw = JSON.stringify({ writable_root_by_path: options.capabilities });
  return {
    acls, removals, reads,
    setCapabilities(capabilities: Record<string, string>) { raw = JSON.stringify({ writable_root_by_path: capabilities }); },
    pruner: new CodexSandboxDenyPruner({
      readCapabilities: async () => raw, runner,
      exists: async (target) => existing.has(target.toLowerCase()),
      readGitFile: async (target) => options.gitFiles[target.toLowerCase()] ?? null,
    }),
  };
}

test("only departed roots' denies leave a linked worktree's git folder, and only when Codex's roots change", async (context) => {
  expectPruneLogs(context);
  const windows = fakeWindows({
    capabilities: { "c:/work+wt": WORKTREE_SID, "c:/scratch/live": LIVE, "c:/scratch/gone": DEPARTED, "c:/plain": sid(5) },
    existing: [WORKTREE, "c:\\scratch\\live", "c:\\plain", GIT_DIR],
    gitFiles: { [`${WORKTREE}\\.git`]: `gitdir: ${GIT_DIR}\n` },
    acl: [...denies(WORKTREE_SID), ...denies(LIVE), ...denies(DEPARTED), ...denies(UNKNOWN), `${DEPARTED}:(OI)(CI)(M)`, "NT AUTHORITY\\SYSTEM:(OI)(CI)(F)"],
  });
  const signal = new AbortController().signal;
  await windows.pruner.prune(signal);
  assert.deepEqual(windows.acls.get(GIT_DIR), [
    ...denies(WORKTREE_SID), ...denies(LIVE), ...denies(UNKNOWN), `${DEPARTED}:(OI)(CI)(M)`, "NT AUTHORITY\\SYSTEM:(OI)(CI)(F)",
  ], "live and unknown identities keep their denies, and allow entries stay");
  assert.deepEqual(windows.reads, [GIT_DIR], "folders without a `gitdir:` file are never read");

  await windows.pruner.prune(signal);
  assert.equal(windows.reads.length, 1, "an unchanged capability file needs no new pass");
  windows.setCapabilities({ "c:/work+wt": WORKTREE_SID, "c:/scratch/live": LIVE, "c:/scratch/gone": DEPARTED, "c:/scratch/new": sid(6) });
  await windows.pruner.prune(signal);
  assert.equal(windows.reads.length, 2, "a new root triggers a new pass");
  assert.equal(windows.removals.length, 1, "nothing departed is left to remove");
});

test("a full ACL's departed denies are removed in bounded batches", async (context) => {
  expectPruneLogs(context);
  const departed = Array.from({ length: 400 }, (_, index) => sid(100 + index));
  const windows = fakeWindows({
    capabilities: { "c:/work+wt": WORKTREE_SID, ...Object.fromEntries(departed.map((value, index) => [`c:/scratch/${index}`, value])) },
    existing: [WORKTREE, GIT_DIR],
    gitFiles: { [`${WORKTREE}\\.git`]: "gitdir: ../work/.git/worktrees/work+wt" },
    acl: [...denies(WORKTREE_SID), ...departed.flatMap(denies)],
  });
  await windows.pruner.prune(new AbortController().signal);
  assert.deepEqual(windows.acls.get(GIT_DIR), denies(WORKTREE_SID));
  assert.ok(windows.removals.length > 1 && windows.removals.every((batch) => batch.length <= 150), "relative gitdir resolved; removals batched");
});

function powershell(script: string) {
  return new Promise<void>((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      env: { ...process.env, PSModulePath: undefined }, windowsHide: true,
    }, (error, _stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve());
  });
}

test("real Windows ACLs: denies for SIDs that map to no account are removed and live ones kept", { skip: process.platform !== "win32" }, async (context) => {
  expectPruneLogs(context);
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-codex-sandbox-deny-");
  context.after(() => temporary.dispose());
  const worktree = path.join(temporary.path, "wt");
  const gitDir = path.join(temporary.path, "repo", ".git", "worktrees", "wt");
  await fs.mkdir(worktree, { recursive: true });
  await fs.mkdir(gitDir, { recursive: true });
  await fs.writeFile(path.join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  await powershell(`
$ErrorActionPreference = 'Stop'
$info = [System.IO.DirectoryInfo]::new('${gitDir}')
$acl = $info.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
foreach ($value in @('${LIVE}', '${DEPARTED}')) {
  $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new($value), 'Write', 'None', 'None', 'Deny'))
}
$info.SetAccessControl($acl)
`);
  const key = (target: string) => target.replace(/\\/gu, "/").toLowerCase();
  const pruner = new CodexSandboxDenyPruner({
    readCapabilities: async () => JSON.stringify({ writable_root_by_path: { [key(worktree)]: LIVE, [key(path.join(temporary.path, "gone"))]: DEPARTED } }),
    runner: defaultCodexSandboxAclRunner,
    exists: async (target) => fs.lstat(target).then(() => true, () => false),
  });
  await pruner.prune(new AbortController().signal);
  const { stdout } = await defaultCodexSandboxAclRunner.icacls([gitDir], new AbortController().signal);
  assert.match(stdout, new RegExp(`${LIVE}:\\(DENY\\)`, "u"));
  assert.doesNotMatch(stdout, new RegExp(DEPARTED, "u"));
});
