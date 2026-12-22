/*
 * Exports:
 * - WorkbenchShellRunnerOptions: the exec node's executor, expensive-command slots, direct-spawn ports, Windows job runner and limit timer.
 * - WorkbenchShellObserver: one shell's expensive-queue ticket, live output listener and run limit.
 * - default WorkbenchShellRunner: run one prepared agent command where its process lives, outside every provider generation.
 */
import type CodexExecServer from "../providers/codex/CodexExecServer";
import type { CodexExecOutputListener } from "../providers/codex/CodexExecServer";
import executeApprovedCommand from "../interactions/WorkbenchApprovedCommandExecutor";
import type WorkbenchCommandCapacity from "./WorkbenchCommandCapacity";
import type { WorkbenchCommandQueueTicket } from "./WorkbenchCommandCapacity";
import type { WorkbenchShellRun, WorkbenchShellRunResult } from "../providers/provider-execution";

export interface WorkbenchShellRunnerOptions {
  executor: Pick<CodexExecServer, "execute">;
  /** Machine-wide slots for expensive commands; absent means every command runs immediately. */
  capacity?: Pick<WorkbenchCommandCapacity, "run">;
  executeApproved?: typeof executeApprovedCommand;
  environment?: NodeJS.ProcessEnv;
  /** Windows: stages the native binary that runs approved commands in jobs of their own. */
  windowsJobRunner?: () => Promise<string>;
  /** Arms a run limit; returns its cancel. */
  setLimitTimer?: (fire: () => void, ms: number) => () => void;
}

export interface WorkbenchShellObserver extends WorkbenchCommandQueueTicket {
  /** Each captured output chunk while the command runs; the result still carries all of it. */
  output?: CodexExecOutputListener;
  /** The longest the command may run once started; `reached` gives the error it is stopped with. */
  limit?: { ms: number; reached(): Error };
}

function setTimer(fire: () => void, ms: number) {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
}

export default class WorkbenchShellRunner {
  constructor(private readonly options: WorkbenchShellRunnerOptions) {}

  /**
   * Expensive commands wait for a shared slot before starting, so their own timeout and any run limit measure only
   * running time. A command that waited reports its queue time as `queuedMs`.
   */
  async run(run: WorkbenchShellRun, signal: AbortSignal, observer?: WorkbenchShellObserver): Promise<WorkbenchShellRunResult> {
    const start = () => this.startLimited(run, signal, observer);
    if (!run.expensive || !this.options.capacity) return await start();
    const queue: { queuedAt: number | null; admittedAt: number | null } = { queuedAt: null, admittedAt: null };
    const result = await this.options.capacity.run(run.label, signal, start, {
      queued: at => { queue.queuedAt = at; observer?.queued(at); },
      admitted: at => { queue.admittedAt = at; observer?.admitted(at); },
      ...(observer?.skip ? { skip: observer.skip } : {}),
    });
    return queue.queuedAt === null || queue.admittedAt === null
      ? result
      : { ...result, queuedMs: Math.max(0, queue.admittedAt - queue.queuedAt) };
  }

  private async startLimited(run: WorkbenchShellRun, signal: AbortSignal, observer?: WorkbenchShellObserver) {
    const limit = observer?.limit;
    if (!limit) return await this.start(run, signal, observer?.output);
    const reached = new AbortController();
    const cancel = (this.options.setLimitTimer ?? setTimer)(() => reached.abort(limit.reached()), limit.ms);
    try {
      return await this.start(run, AbortSignal.any([signal, reached.signal]), observer.output);
    } finally {
      cancel();
    }
  }

  private async start(run: WorkbenchShellRun, signal: AbortSignal, output?: CodexExecOutputListener): Promise<WorkbenchShellRunResult> {
    signal.throwIfAborted();
    if (run.kind === "mirror") throw new Error(`This command runs on ${run.request.peer}, never on this daemon.`);
    if (run.kind === "approved") {
      return await (this.options.executeApproved ?? executeApprovedCommand)(run.request, signal, {
        environment: this.options.environment ?? process.env,
        ...(output ? { onOutput: output } : {}),
        ...(this.options.windowsJobRunner ? { windowsJobRunner: this.options.windowsJobRunner } : {}),
      });
    }
    return await this.options.executor.execute(run.request, signal, output);
  }
}
