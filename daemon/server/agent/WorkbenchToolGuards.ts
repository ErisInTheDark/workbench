/*
 * Exports:
 * - WORKBENCH_GUARD_FILE_VARIABLE: the environment variable naming a guard run's JSON payload file.
 * - WorkbenchToolGuardPayload: what a guard reads: the tool, its resolved input and the calling thread.
 * - default WorkbenchToolGuards: run a thread's guards for one tool call before it runs; the first guard exiting non-zero, or failing
 *   to run, refuses the call with its output.
 */
import type { ThreadToolGuard } from "workbench-shared/workbench/thread/workflow-modes";
import type { ThreadJsonScriptRunner } from "../exec/thread-json-script";

export const WORKBENCH_GUARD_FILE_VARIABLE = "WB_GUARD_FILE";

export interface WorkbenchToolGuardPayload {
  tool: string;
  /** After template rendering, so a guard checks the text the call sends. */
  input: object;
  threadId: string;
}

export default class WorkbenchToolGuards {
  constructor(private readonly ports: {
    readGuards(threadId: string, toolName: string): Promise<readonly ThreadToolGuard[]>;
    run: ThreadJsonScriptRunner;
  }) {}

  /** Null lets the call through; otherwise the refusal the caller reads. */
  async check(threadId: string, toolName: string, input: object): Promise<string | null> {
    const guards = await this.ports.readGuards(threadId, toolName);
    if (!guards.length) return null;
    const payload: WorkbenchToolGuardPayload = { tool: toolName, input, threadId };
    const json = JSON.stringify(payload);
    for (const { command } of guards) {
      let result: Awaited<ReturnType<ThreadJsonScriptRunner>>;
      try {
        result = await this.ports.run(threadId, command, { variable: WORKBENCH_GUARD_FILE_VARIABLE, json });
      } catch (error) {
        return `Tool guard \`${command}\` could not run, so ${toolName} was refused: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (result.exitCode !== 0) {
        return `Tool guard \`${command}\` refused ${toolName} (exit ${result.exitCode ?? "none"}):\n${result.output || "(no output)"}`;
      }
    }
    return null;
  }
}
