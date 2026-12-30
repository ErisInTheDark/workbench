/*
 * No exports. Tests protect caller isolation, Windows sandbox level forwarding, permission-safe admitted execution, Windows
 * sandboxes trusting the real user's Git repositories, contained daemons skipping the inner sandbox, and pwsh exit codes.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";

import type { CodexExecRequest } from "./codex-exec-protocol";
import WorkbenchShellController from "./CodexShellController";
import type { CodexWindowsSandboxLevel } from "./CodexWindowsSandbox";
import type { WorkbenchAdmittedExecution, WorkbenchShellRun } from "../provider-execution";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";

const unusedExecutor = { execute: async (): Promise<never> => { throw new Error("prepared shells never run here"); } };

function windowsSandbox(level: CodexWindowsSandboxLevel) {
  return { level: async (_cwd: string) => level };
}

function sandboxed(run: WorkbenchShellRun): CodexExecRequest {
  assert.equal(run.kind, "sandboxed");
  return run.request;
}

function admitted(overrides: Partial<WorkbenchAdmittedExecution> = {}): WorkbenchAdmittedExecution {
  return {
    caller: { harness: "opencode", threadId: WorkbenchThreadIdSchema.parse("other"), cwd: process.cwd() },
    command: ["echo"], cwd: process.cwd(),
    permissions: { mode: "restricted", writableRoots: [process.cwd()], network: false },
    ...overrides,
  };
}

test("admitted commands use the Windows sandbox level the daemon resolved", async () => {
  for (const level of ["elevated", "restricted-token"] as const) {
    const controller = new WorkbenchShellController({ executor: unusedExecutor, windowsSandbox: windowsSandbox(level) });
    const execution = sandboxed(await controller.prepareAdmitted(admitted(), new AbortController().signal));
    assert.equal(execution.windowsSandboxLevel, level);
  }
});

test("admitted non-Codex calls use their own WB identity and only admitted permissions", async () => {
  const controller = new WorkbenchShellController({
    executor: unusedExecutor,
    windowsSandbox: windowsSandbox("elevated"),
    platform: "win32",
    powerShellExecutable: async () => "C:\\workbench\\powershell\\pwsh.exe",
  });
  const input = admitted();
  const restricted = sandboxed(await controller.prepareAdmitted(input, new AbortController().signal));
  const approved = await controller.prepareAdmitted({ ...input, permissions: { mode: "approved-unrestricted" } }, new AbortController().signal);
  assert.equal(restricted.permissions.type, "managed");
  const { CODEX_THREAD_ID, WORKBENCH_THREAD_ID, WORKBENCH_HARNESS } = restricted.env ?? {};
  assert.deepEqual({ CODEX_THREAD_ID, WORKBENCH_THREAD_ID, WORKBENCH_HARNESS }, { CODEX_THREAD_ID: "", WORKBENCH_THREAD_ID: "other", WORKBENCH_HARNESS: "opencode" });
  assert.ok(approved.kind === "approved");
  assert.equal(approved.request.caller.threadId, "other");
  const powerShell = sandboxed(await controller.prepareAdmitted({
    ...input, command: ["pwsh", "-Command", "Get-Date"],
  }, new AbortController().signal));
  assert.deepEqual(powerShell.command.slice(0, 2), ["C:\\workbench\\powershell\\pwsh.exe", "-Command"]);
  const windowsPowerShell = sandboxed(await controller.prepareAdmitted({
    ...input, command: ["powershell.exe", "-Command", "Get-Date"],
  }, new AbortController().signal));
  assert.deepEqual(windowsPowerShell.command, ["powershell.exe", "-Command", "Get-Date"]);
});

test("Windows sandboxes trust every Git repository after inherited config entries; other platforms keep Git's ownership check", async (context) => {
  const saved = process.env.GIT_CONFIG_COUNT;
  context.after(() => {
    if (saved === undefined) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = saved;
  });
  process.env.GIT_CONFIG_COUNT = "2";
  const signal = new AbortController().signal;
  const windows = new WorkbenchShellController({ executor: unusedExecutor, windowsSandbox: windowsSandbox("elevated"), platform: "win32" });
  const { env } = sandboxed(await windows.prepareAdmitted(admitted(), signal));
  assert.deepEqual([env?.GIT_CONFIG_COUNT, env?.GIT_CONFIG_KEY_2, env?.GIT_CONFIG_VALUE_2], ["3", "safe.directory", "*"]);
  const linux = new WorkbenchShellController({ executor: unusedExecutor, windowsSandbox: windowsSandbox("restricted-token"), platform: "linux" });
  assert.equal(sandboxed(await linux.prepareAdmitted(admitted(), signal)).env?.GIT_CONFIG_COUNT, undefined);
});

test("a contained daemon runs sandboxed commands unsandboxed inside its outer sandbox, never building one", async () => {
  const refused = { level: async (): Promise<never> => { throw new Error("a contained daemon never builds a sandbox"); } };
  const repairs: string[] = [];
  const sandboxAcl = { checkInBackground: (cwd: string) => { repairs.push(cwd); } };
  const signal = new AbortController().signal;
  const windows = new WorkbenchShellController({ executor: unusedExecutor, windowsSandbox: refused, sandboxAcl, contained: true, platform: "win32" });
  const run = await windows.prepareAdmitted(admitted(), signal);
  assert.ok(run.kind === "approved");
  assert.equal(run.request.caller.threadId, "other");
  const posix = new WorkbenchShellController({
    executor: unusedExecutor, windowsSandbox: windowsSandbox("restricted-token"), sandboxAcl, contained: true, platform: "linux",
  });
  assert.deepEqual(sandboxed(await posix.prepareAdmitted(admitted(), signal)).permissions, { type: "disabled" });
  assert.deepEqual(repairs, []);
  const uncontained = new WorkbenchShellController({
    executor: unusedExecutor, windowsSandbox: windowsSandbox("restricted-token"), sandboxAcl, platform: "linux",
  });
  assert.equal(sandboxed(await uncontained.prepareAdmitted(admitted(), signal)).permissions.type, "managed");
});

async function exitCodeOf(command: readonly string[]) {
  const [executable, ...args] = command;
  return await new Promise<number | null>((resolve, reject) => {
    spawn(executable, args, { stdio: "ignore", windowsHide: true }).once("error", reject).once("exit", resolve);
  });
}

test("pwsh commands exit with their last failing native command's code", async (context) => {
  if (await exitCodeOf(["pwsh", "-NoProfile", "-Command", "exit 0"]).catch(() => null) !== 0) return context.skip("pwsh is unavailable");
  const controller = new WorkbenchShellController({
    executor: unusedExecutor, windowsSandbox: windowsSandbox("elevated"), platform: "win32", powerShellExecutable: async () => "pwsh",
  });
  const signal = new AbortController().signal;
  const native = (code: number) => `& '${process.execPath.replaceAll("'", "''")}' -e 'process.exit(${code})'`;
  const run = async (script: string, permissions?: WorkbenchAdmittedExecution["permissions"]) => {
    const prepared = await controller.prepareAdmitted(admitted({ command: ["pwsh", "-NoProfile", "-Command", script], ...permissions ? { permissions } : {} }), signal);
    return await exitCodeOf(prepared.kind === "approved" ? prepared.request.command : sandboxed(prepared).command);
  };
  assert.deepEqual(await Promise.all([
    run(native(42)),
    run(`${native(42)} # trailing comment`),
    run(native(42), { mode: "approved-unrestricted" }),
    run(`${native(42)}; Write-Output recovered`),
    run("Get-Item -LiteralPath ./no-such-workbench-path -ErrorAction Stop"),
    run("exit 7"),
  ]), [42, 42, 42, 0, 1, 7]);
});

test("only commands marked expensive are prepared for a machine-wide slot", async () => {
  const controller = new WorkbenchShellController({
    platform: "linux",
    windowsSandbox: windowsSandbox("restricted-token"),
    executor: unusedExecutor,
  });
  const signal = new AbortController().signal;
  const runs = [
    await controller.prepareAdmitted(admitted({ command: ["cargo", "build"], expensive: true }), signal),
    await controller.prepareAdmitted(admitted({ command: ["git", "status"] }), signal),
  ];
  assert.deepEqual(runs.filter(run => run.expensive).map(run => run.label), ["cargo build"]);
});
