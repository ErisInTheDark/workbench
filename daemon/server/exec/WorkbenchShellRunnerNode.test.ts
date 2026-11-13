/*
 * No exports. Protects the shell node's reload contract: a running command never holds the node's lease, so reloading
 * the node never waits on it, while the command still answers its caller.
 */
import assert from "node:assert/strict";
import os from "node:os";
import { test } from "node:test";
import type { DaemonProcessContext } from "../daemon-process-context";
import type { DaemonRuntimeObjects } from "../daemon-runtime-objects";
import type { CodexExecRequest } from "../providers/codex/codex-exec-protocol";
import type { WorkbenchShellRun, WorkbenchShellRunResult } from "../providers/provider-execution";
import { getProcessWorkbenchAgentMcpRequestRegistry } from "../agent/workbench-agent-mcp-request-registry";
import WorkbenchShellRunnerNode from "./WorkbenchShellRunnerNode";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("a running shell holds the shell node's lease only while it is admitted", async () => {
  let finish!: (result: WorkbenchShellRunResult) => void;
  const registrations = {
    codexExecutor: { execute: () => new Promise<WorkbenchShellRunResult>(resolve => { finish = resolve; }) },
    commandCapacity: { run: () => { throw new Error("cheap shells never queue"); } },
  } as unknown as DaemonRuntimeObjects;
  let leases = 0;
  const instance = WorkbenchShellRunnerNode.create({
    dataRootPath: os.tmpdir(),
    daemonPackageRoot: process.cwd(),
  } as DaemonProcessContext, {
    get: key => registrations[key],
    // Mirrors the host: a lease lasts until the operation's own result settles.
    run: async (key, operation) => {
      leases += 1;
      try { return await operation(instance.registrations[key] as never); }
      finally { leases -= 1; }
    },
    getSourceState: () => { throw new Error("Unexpected source access in node fixture"); },
    handoffState: undefined,
    isReplacing: () => false,
    lease: { isCurrent: () => true },
    mode: "initial",
  });
  const run: WorkbenchShellRun = { kind: "sandboxed", label: "long", expensive: false, request: {} as CodexExecRequest };
  instance.afterCommit?.();
  try {
    const running = getProcessWorkbenchAgentMcpRequestRegistry().executeShell(run, new AbortController().signal);
    await flush();
    assert.equal(leases, 0);
    finish({ exitCode: 0, stdout: "done", stderr: "" });
    assert.deepEqual(await running, { exitCode: 0, stdout: "done", stderr: "" });
  } finally {
    await instance.dispose();
  }
});
