/*
 * No exports. Tests protect where prepared agent commands run: expensive slots and their queue time, the sandbox executor, and approved spawns.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchShellRun } from "../providers/provider-execution";
import WorkbenchShellRunner from "./WorkbenchShellRunner";

const caller = { harness: "claude", threadId: WorkbenchThreadIdSchema.parse("other"), cwd: process.cwd() };
const sandboxedRun = (label: string, expensive: boolean): WorkbenchShellRun => ({
  kind: "sandboxed", label, expensive,
  request: {
    command: ["sh", "-c", label], cwd: process.cwd(), permissions: { type: "disabled" },
    windowsSandboxLevel: "disabled", workspaceRoots: [process.cwd()],
  },
});

test("expensive runs take a machine-wide slot before starting; approved runs spawn directly with their own identity and job runner", async () => {
  const admitted: string[] = [];
  const executed: string[] = [];
  const approved: string[] = [];
  const windowsJobRunner = async () => "workbench-daemon-host.exe";
  const runner = new WorkbenchShellRunner({
    executor: { execute: async request => { executed.push(request.command.at(-1)!); return { exitCode: 0, stdout: "", stderr: "" }; } },
    capacity: { run: async (label, _signal, task) => { admitted.push(label); return await task(); } },
    executeApproved: async (request, _signal, options) => {
      assert.strictEqual(options?.windowsJobRunner, windowsJobRunner);
      approved.push(request.caller.threadId);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    windowsJobRunner,
  });
  const signal = new AbortController().signal;
  await runner.run(sandboxedRun("cargo build", true), signal);
  await runner.run(sandboxedRun("git status", false), signal);
  await runner.run({
    kind: "approved", label: "pnpm test", expensive: true,
    request: { caller, command: ["pnpm", "test"], cwd: process.cwd(), permissions: { mode: "approved-unrestricted" } },
  }, signal);
  assert.deepEqual(admitted, ["cargo build", "pnpm test"]);
  assert.deepEqual(executed, ["cargo build", "git status"]);
  assert.deepEqual(approved, ["other"]);
});

test("a stop ends the run with its own reason, while the caller still hears each chunk", async () => {
  const stop = new AbortController();
  const reason = new Error("The user stopped this command.");
  const heard: string[] = [];
  const runner = new WorkbenchShellRunner({
    executor: {
      execute: async (_request, signal, onOutput) => {
        onOutput?.("stdout", Buffer.from("compiling\n"));
        onOutput?.("stderr", Buffer.from("warning\n"));
        stop.abort(reason);
        throw signal.reason;
      },
    },
  });
  const failure = await runner.run(sandboxedRun("cargo build", false), stop.signal, {
    queued: () => {}, admitted: () => {}, output: (stream, chunk) => heard.push(`${stream}:${chunk.toString()}`),
  }).then(() => null, (error: unknown) => error);
  assert.strictEqual(failure, reason, "the stop itself still ends the run");
  assert.deepEqual(heard, ["stdout:compiling\n", "stderr:warning\n"]);
});

test("a run limit starts once the command starts, after any slot wait, and stops it with the limit's own error", async () => {
  const armed: number[] = [];
  let fire = () => {};
  let cancelled = 0;
  const stopped = new Error("Stopped by your parent's shell policy after 2m.");
  const runner = new WorkbenchShellRunner({
    executor: {
      execute: async (_request, signal) => {
        assert.deepEqual(armed, [120_000], "the limit was armed only now, as the command starts");
        fire();
        throw signal.reason;
      },
    },
    capacity: {
      run: async (_label, _signal, task, ticket) => {
        ticket?.queued(1);
        assert.deepEqual(armed, [], "waiting for a slot never counts against the limit");
        ticket?.admitted(2);
        return await task();
      },
    },
    setLimitTimer: (onFire, ms) => { armed.push(ms); fire = onFire; return () => { cancelled += 1; }; },
  });
  const failure = await runner.run(sandboxedRun("cargo build", true), new AbortController().signal, {
    queued: () => {}, admitted: () => {}, limit: { ms: 120_000, reached: () => stopped },
  }).then(() => null, (error: unknown) => error);
  assert.strictEqual(failure, stopped);
  assert.equal(cancelled, 1);
});

test("an expensive run that waited reports its queue time, passing the wait on to the caller's ticket", async () => {
  const heard: string[] = [];
  const skip = new AbortController().signal;
  let waits = true;
  const runner = new WorkbenchShellRunner({
    executor: { execute: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    capacity: {
      run: async (_label, _signal, task, ticket) => {
        assert.strictEqual(ticket?.skip, skip);
        if (waits) { ticket?.queued(100); ticket?.admitted(250); }
        return await task();
      },
    },
  });
  const signal = new AbortController().signal;
  const ticket = { queued: (at: number) => heard.push(`queued ${at}`), admitted: (at: number) => heard.push(`admitted ${at}`), skip };
  assert.deepEqual(await runner.run(sandboxedRun("cargo build", true), signal, ticket), { exitCode: 0, stdout: "", stderr: "", queuedMs: 150 });
  assert.deepEqual(heard, ["queued 100", "admitted 250"]);
  waits = false;
  assert.deepEqual(await runner.run(sandboxedRun("cargo build", true), signal, ticket), { exitCode: 0, stdout: "", stderr: "" });
});
