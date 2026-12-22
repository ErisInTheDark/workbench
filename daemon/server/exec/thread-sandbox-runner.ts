/*
 * Exports:
 * - ThreadSandboxRun: one command to run as a thread: argv, directory, writable roots, extra environment and deadline.
 * - ThreadSandboxRunner: runs a command as a thread in its provider's sandbox, outside any turn.
 * - runThreadShellCommand: run a shell command line as a thread from its writable folder, as its agent's shell would.
 * - default createThreadSandboxRunner: bind a runner to thread resolution and the provider dispatcher; each run carries a Workbench run
 *   token for its wb calls.
 */
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { WorkbenchShellRunResult } from "../providers/provider-execution";
import type WorkbenchProviderDispatcher from "../providers/WorkbenchProviderDispatcher";
import { getProcessWorkbenchAgentMcpRequestRegistry } from "../agent/workbench-agent-mcp-request-registry";
import { prepareWorkbenchShellExecution } from "./host-shell-command";
import { issueWorkbenchRunToken, WORKBENCH_RUN_TOKEN_ENV } from "./workbench-run-tokens";

export interface ThreadSandboxRun {
  command: string[];
  cwd: string;
  /** Nothing is writable when omitted. */
  writableRoots?: readonly string[];
  /** Added to the command's environment; the thread identity variables always win. */
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
}

export type ThreadSandboxRunner = (
  session: { threadId: string; cwd: string }, run: ThreadSandboxRun, signal: AbortSignal,
) => Promise<WorkbenchShellRunResult>;

/**
 * Run a shell command line as a thread from its folder, which stays writable, as its agent's own shell would; output is stdout then
 * stderr. Rejects only when the command cannot run at all.
 */
export async function runThreadShellCommand(
  run: ThreadSandboxRunner, thread: { threadId: string; cwd: string }, command: string,
  options: { env?: Readonly<Record<string, string>>; timeoutMs?: number }, signal: AbortSignal,
) {
  const prepared = prepareWorkbenchShellExecution({ command }, thread.cwd);
  const result = await run(thread, {
    command: prepared.command, cwd: prepared.cwd, writableRoots: [thread.cwd],
    ...options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
    ...options.env ? { env: options.env } : {},
  }, signal);
  return { exitCode: result.exitCode, output: [result.stdout.trimEnd(), result.stderr.trimEnd()].filter(Boolean).join("\n") };
}

export default function createThreadSandboxRunner(ports: {
  /** The thread's canonical id and its installed provider; null when it has none. */
  target(threadId: string): Promise<{ threadId: WorkbenchThreadId; harness: Parameters<WorkbenchProviderDispatcher["get"]>[0] } | null>;
  providers(): Pick<WorkbenchProviderDispatcher, "get">;
}): ThreadSandboxRunner {
  return async (session, run, signal) => {
    const resolved = await ports.target(session.threadId);
    const prepare = resolved ? ports.providers().get(resolved.harness).tools?.prepareExecution : undefined;
    if (!resolved || !prepare) throw new Error(`Thread ${session.threadId}'s provider cannot run sandboxed commands.`);
    const prepared = await prepare({
      caller: { harness: resolved.harness, threadId: resolved.threadId, cwd: session.cwd },
      command: run.command, cwd: run.cwd,
      permissions: { mode: "restricted", writableRoots: [...run.writableRoots ?? []], network: false },
      ...run.timeoutMs === undefined ? {} : { timeoutMs: run.timeoutMs },
    }, signal);
    // These runs are Workbench's own, not the thread's agent: the token exempts their wb calls from its workflow gates.
    const workbenchRun = issueWorkbenchRunToken(resolved.threadId);
    try {
      // A prepared run is plain data, so extra variables join it here instead of in every provider's preparation.
      const withEnv = prepared.kind === "sandboxed"
        ? { ...prepared, request: { ...prepared.request, env: { ...run.env, ...prepared.request.env, [WORKBENCH_RUN_TOKEN_ENV]: workbenchRun.token } } }
        : prepared;
      return await getProcessWorkbenchAgentMcpRequestRegistry().executeShell(withEnv, signal);
    } finally {
      workbenchRun.release();
    }
  };
}
