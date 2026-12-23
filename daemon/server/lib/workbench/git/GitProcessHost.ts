/*
 * Exports:
 * - GitProcessError: a git command that exited unsuccessfully, carrying exit code, signal and output like `execFile`,
 *   with URL credentials masked in its message and stderr so they are safe to surface; stdout stays exact command data.
 * - GitProcessRunOptions/GitProcessResult: one buffered git command and its output.
 * - GitProcessWorkerRequest/GitProcessWorkerEvent: the worker message protocol.
 * - gitSubcommand: the subcommand an argument list runs, naming spawns in operation usage.
 * - GitProcessSession: one git process fed through its stdin, read as its stdout arrives.
 * - default GitProcessHost: run every git subprocess from one worker thread with bounded concurrency, billing each run to the operations
 *   that queued it and reporting slow runs once opted in; `open` starts a session holding a slot until it exits;
 *   `background` marks sweeps whose runs yield to foreground ones; `loopWorkers`/`spawnProbe` feed CPU profiles;
 *   `gitProcesses` is the daemon's host.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { SHARE_ENV, type Worker } from "node:worker_threads";
import startBundledWorker from "../../bundled-worker";

import type { CpuSampleProbe, LoopWorker } from "workbench-shared/process/cpu-profile";
import { formatLogDuration, logProcess, type ProcessLogPort } from "workbench-shared/process/process-log";
import operationUsage, { type OperationUsageRecorder } from "../../operation-usage";
import { maskUrlCredentials } from "./git-url-credentials";

/** Differences from the daemon's environment; `null` removes a variable. Most commands send none. */
export type GitProcessEnvironmentDelta = Record<string, string | null>;

export type GitProcessWorkerRequest =
  | { kind: "run"; id: number; args: string[]; cwd: string; env: GitProcessEnvironmentDelta; input: string | Uint8Array | null; maxBuffer: number }
  | { kind: "open"; id: number; args: string[]; cwd: string; env: GitProcessEnvironmentDelta }
  | { kind: "write"; id: number; input: string }
  | { kind: "end"; id: number }
  | { kind: "kill"; id: number };

export type GitProcessWorkerEvent =
  | { kind: "result"; id: number; code: number | null; signal: NodeJS.Signals | null; overflow: boolean; stdout: Uint8Array; stderr: string }
  | { kind: "chunk"; id: number; data: Uint8Array }
  | { kind: "spawnError"; id: number; message: string }
  | { kind: "warning"; id: number; subject: string; detail: string };
type RunOutcome = Exclude<GitProcessWorkerEvent, { kind: "chunk" | "warning" }>;

/** One git process fed through its stdin, for commands such as `merge-tree --stdin` that answer request by request. */
export interface GitProcessSession {
  write(input: string): void;
  /** The next stdout bytes as they arrive, or null once stdout has ended. */
  read(): Promise<Buffer | null>;
  /** Ends stdin and waits for the process to exit; rejects like `run` when it exits unsuccessfully. */
  close(): Promise<void>;
}

/** Stdout chunks in arrival order for one reader. */
class ChunkQueue {
  readonly #chunks: Array<Buffer | null> = [];
  readonly #waiting: Array<(chunk: Buffer | null) => void> = [];
  #ended = false;

  push(chunk: Buffer | null) {
    if (this.#ended) return;
    if (chunk === null) this.#ended = true;
    const reader = this.#waiting.shift();
    if (reader) reader(chunk);
    else this.#chunks.push(chunk);
  }

  async next(): Promise<Buffer | null> {
    if (this.#chunks.length) return this.#chunks.shift()!;
    if (this.#ended) return null;
    return await new Promise(resolve => this.#waiting.push(resolve));
  }
}

export interface GitProcessRunOptions {
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Uint8Array;
  maxBuffer?: number;
  signal?: AbortSignal;
  /** Non-zero exits the caller treats as answers (like `show-ref --exists` absent); they still reject, but slow runs log them as slow. */
  answerExitCodes?: readonly number[];
}

export interface GitProcessResult {
  stdout: Buffer;
  stderr: string;
}

export class GitProcessError extends Error {
  readonly code: number | string | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(message: string, details: { code: number | string | null; signal?: NodeJS.Signals | null; stdout?: string; stderr?: string }) {
    super(maskUrlCredentials(message));
    this.name = "GitProcessError";
    this.code = details.code;
    this.signal = details.signal ?? null;
    this.stdout = details.stdout ?? "";
    this.stderr = maskUrlCredentials(details.stderr ?? "");
  }
}

interface Queued {
  background: boolean;
  /** Captured when queued: the pump starts commands from whichever run just finished, in that run's context. */
  usage: OperationUsageRecorder;
  /** Who asked, for an untracked spawn queued while a CPU profile samples spawns. */
  caller?: string;
  queuedAt: number;
  options: GitProcessRunOptions;
  /** Set for sessions: called with the open session as soon as the process starts, before it exits. */
  opened?: (session: GitProcessSession) => void;
  resolve: (result: GitProcessResult) => void;
  reject: (error: Error) => void;
}

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_CONCURRENCY = 8;
/**
 * Runs slower than this are reported once a process opts in. Foreground runs count their queueing; background runs wait
 * behind foreground ones by design, so only their running time counts.
 */
const SLOW_RUN_MS = 1_000;
/** An idle worker exits, so no process or retired reload generation keeps one alive. */
const IDLE_SHUTDOWN_MS = 30_000;
const WORKER_URL = new URL("./git-process-worker.ts", import.meta.url);

/** The subcommand `args` run, past global options such as `-c key=value` and `--git-dir=…`. */
export function gitSubcommand(args: readonly string[]) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "-c" || arg === "-C") index++;
    else if (!arg.startsWith("-")) return arg;
  }
  return "git";
}

/** Why a run failed, for its log line: Git's own last error line (usually the `fatal:` one) after the exit status. */
function failureSummary(event: RunOutcome) {
  if (event.kind === "spawnError") return event.message.slice(0, 200);
  if (event.overflow) return "output overflowed its buffer";
  const reason = event.stderr.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).at(-1);
  const exit = event.code === null ? `signal ${event.signal}` : `exit ${event.code}`;
  return reason ? `${exit}: ${reason.slice(0, 200)}` : exit;
}

/** Sends only what differs from the daemon environment instead of cloning the whole environment per command. */
function environmentDelta(env: NodeJS.ProcessEnv | undefined): GitProcessEnvironmentDelta {
  if (!env || env === process.env) return {};
  const delta: GitProcessEnvironmentDelta = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined && process.env[key] !== value) delta[key] = value;
  for (const key of Object.keys(process.env)) if (env[key] === undefined) delta[key] = null;
  return delta;
}

/** The same shape `execFile` rejects with: an AbortError whose cause is the abort reason. */
function abortError(signal: AbortSignal) {
  return Object.assign(new Error("The operation was aborted", { cause: signal.reason }), {
    code: "ABORT_ERR", name: "AbortError",
  });
}

const UNTRACKED_OPERATION = "(untracked)";
const SPAWN_PROBE_OPERATIONS = 8;
const CALLER_STACK_FRAMES = 24;
/** Frames inside the process host and repository wrappers say nothing about who wanted the spawn. */
const GIT_PLUMBING_FRAME = /GitProcessHost\.ts|WorkbenchGitRepository\.ts|[\\/]lib[\\/]git\.ts|new Promise|node:internal/u;

export default class GitProcessHost {
  readonly #queue: Queued[] = [];
  readonly #background = new AsyncLocalStorage<true>();
  readonly #runs = new Map<number, { resolve: (event: RunOutcome) => void }>();
  readonly #streams = new Map<number, ChunkQueue>();
  readonly #concurrency: number;
  readonly #createWorker: () => Worker;
  readonly #now: () => number;
  #worker: Worker | null = null;
  #idleTimer: NodeJS.Timeout | null = null;
  #nextId = 0;
  #active = 0;
  #reportSlowRun: ProcessLogPort | null = null;
  /** Finished spawns per subcommand, and per innermost tracked operation, since construction; probes read differences. */
  readonly #spawns = new Map<string, number>();
  readonly #spawnsByOperation = new Map<string, number>();
  /** Spawn probes running; while any is, untracked spawns read their caller's stack. */
  #attributing = 0;

  // SHARE_ENV keeps the worker's environment the daemon's own, so commands only send their differences.
  constructor({
    concurrency = DEFAULT_CONCURRENCY,
    createWorker = () => startBundledWorker(WORKER_URL, { env: SHARE_ENV }),
    now = () => performance.now(),
  }: {
    concurrency?: number;
    createWorker?: () => Worker;
    now?: () => number;
  } = {}) {
    this.#concurrency = concurrency;
    this.#createWorker = createWorker;
    this.#now = now;
  }

  /** Runs one git command to completion; rejects like `execFile` when it exits unsuccessfully. */
  run(options: GitProcessRunOptions): Promise<GitProcessResult> {
    if (options.signal?.aborted) return Promise.reject(abortError(options.signal));
    const background = this.#background.getStore() ?? false;
    const usage = operationUsage.capture();
    return new Promise((resolve, reject) => {
      this.#queue.push({ background, usage, caller: this.#untrackedCaller(usage), queuedAt: this.#now(), options, resolve, reject });
      this.#pump();
    });
  }

  /**
   * Starts one git process fed through its stdin. It holds a concurrency slot until it exits, so callers close it as
   * soon as their requests are answered; aborting `signal` kills it.
   */
  open(options: Omit<GitProcessRunOptions, "input" | "maxBuffer">): Promise<GitProcessSession> {
    if (options.signal?.aborted) return Promise.reject(abortError(options.signal));
    const background = this.#background.getStore() ?? false;
    const usage = operationUsage.capture();
    return new Promise((opened, reject) => {
      this.#queue.push({
        background, usage, caller: this.#untrackedCaller(usage), queuedAt: this.#now(), options, opened, resolve: () => {}, reject,
      });
      this.#pump();
    });
  }

  /**
   * Runs `operation` as background work: its commands go after every queued foreground command and never take the last
   * free slot, so sweeps across repositories cannot delay a request someone is waiting on.
   */
  background<T>(operation: () => Promise<T>): Promise<T> {
    return this.#background.run(true, operation);
  }

  /** Opts this host into one log line per run slower than SLOW_RUN_MS and per worker warning; tests leave it silent. */
  reportSlowRuns(report: ProcessLogPort) {
    this.#reportSlowRun = report;
  }

  /** The worker while it runs; it stops after idling, so a profile may see it come or go. */
  loopWorkers(): LoopWorker[] {
    return this.#worker ? [{ name: "git processes", worker: this.#worker }] : [];
  }

  /** Git processes spawned during a CPU profile, by subcommand: their CPU is their own, outside the daemon's process figure. */
  readonly spawnProbe: CpuSampleProbe = () => {
    const before = { commands: new Map(this.#spawns), operations: new Map(this.#spawnsByOperation) };
    this.#attributing += 1;
    return () => {
      this.#attributing -= 1;
      const since = (now: ReadonlyMap<string, number>, then: ReadonlyMap<string, number>) => [...now]
        .map(([key, count]) => [key, count - (then.get(key) ?? 0)] as const)
        .filter(([, count]) => count > 0).sort((left, right) => right[1] - left[1]);
      const commands = since(this.#spawns, before.commands);
      const total = commands.reduce((sum, [, count]) => sum + count, 0);
      if (!total) return ["git spawns: 0"];
      const list = (counts: ReadonlyArray<readonly [string, number]>) => counts.map(([key, count]) => `${key} ${count}`).join(", ");
      return [
        `git spawns: ${total} (${list(commands)})`,
        `  by operation: ${list(since(this.#spawnsByOperation, before.operations).slice(0, SPAWN_PROBE_OPERATIONS))}`,
      ];
    };
  };

  /** The nearest two frames outside the git plumbing; only read while a probe runs, as stacks cost per spawn. */
  #untrackedCaller(usage: OperationUsageRecorder) {
    if (!this.#attributing || usage.label) return undefined;
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = CALLER_STACK_FRAMES;
    const stack = new Error().stack ?? "";
    Error.stackTraceLimit = limit;
    return stack.split("\n").slice(1).map(line => line.trim())
      .filter(line => !GIT_PLUMBING_FRAME.test(line))
      .slice(0, 2)
      .map(line => line.replace(/^at (?:async )?/u, "").replace(/ \(.*[\\/]([^\\/]+:\d+):\d+\)$/u, " $1"))
      .join(" <- ");
  }

  async runText(options: GitProcessRunOptions) {
    return (await this.run(options)).stdout.toString("utf8");
  }

  /** Stops the worker; queued and running commands fail, and the next use starts a fresh worker. */
  async dispose() {
    const worker = this.#worker;
    this.#worker = null;
    this.#clearIdle();
    const failure = new Error("The git process host was disposed.");
    for (const queued of this.#queue.splice(0)) queued.reject(failure);
    for (const [id, run] of this.#runs) run.resolve({ kind: "spawnError", id, message: failure.message });
    await worker?.terminate();
  }

  #pump() {
    while (this.#active < this.#concurrency) {
      const free = this.#concurrency - this.#active;
      const foreground = this.#queue.findIndex(entry => !entry.background);
      // Background work leaves the last free slot for foreground work, unless that slot is the only one.
      const index = foreground >= 0 ? foreground : this.#queue.length && (free > 1 || this.#concurrency === 1) ? 0 : -1;
      if (index < 0) return;
      const [queued] = this.#queue.splice(index, 1) as [Queued];
      const { signal } = queued.options;
      if (signal?.aborted) {
        queued.reject(abortError(signal));
        continue;
      }
      this.#active += 1;
      void this.#start(queued).finally(() => {
        this.#active -= 1;
        this.#pump();
        this.#scheduleIdle();
      });
    }
  }

  async #start({ background, usage, caller, queuedAt, options, opened, resolve: resolveRun, reject: rejectRun }: Queued) {
    const worker = this.#ensureWorker();
    const id = ++this.#nextId;
    const startedAt = this.#now();
    const onAbort = () => worker.postMessage({ kind: "kill", id } satisfies GitProcessWorkerRequest);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const exited = new Promise<RunOutcome>(settle => { this.#runs.set(id, { resolve: settle }); });
    let resolve = resolveRun;
    let reject = rejectRun;
    if (opened) {
      const stream = new ChunkQueue();
      this.#streams.set(id, stream);
      const closed = Promise.withResolvers<void>();
      // A session failing before anyone closes it still reports through close().
      closed.promise.catch(() => {});
      resolve = () => closed.resolve();
      reject = error => closed.reject(error);
      worker.postMessage({ kind: "open", id, args: options.args, cwd: options.cwd, env: environmentDelta(options.env) } satisfies GitProcessWorkerRequest);
      opened({
        write: input => worker.postMessage({ kind: "write", id, input } satisfies GitProcessWorkerRequest),
        read: async () => await stream.next(),
        close: async () => {
          worker.postMessage({ kind: "end", id } satisfies GitProcessWorkerRequest);
          await closed.promise;
        },
      });
    } else {
      worker.postMessage({
        kind: "run", id, args: options.args, cwd: options.cwd, env: environmentDelta(options.env),
        input: options.input ?? null, maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
      } satisfies GitProcessWorkerRequest);
    }
    const event = await exited;
    this.#runs.delete(id);
    this.#streams.get(id)?.push(null);
    this.#streams.delete(id);
    options.signal?.removeEventListener("abort", onAbort);
    const command = maskUrlCredentials(`git ${options.args.join(" ")}`).slice(0, 300);
    const endedAt = this.#now();
    usage.gitRun(endedAt - startedAt, startedAt - queuedAt);
    const subcommand = gitSubcommand(options.args);
    usage.gitSpawn(subcommand);
    this.#spawns.set(subcommand, (this.#spawns.get(subcommand) ?? 0) + 1);
    const operation = usage.label ?? (caller ? `${UNTRACKED_OPERATION} ${caller}` : UNTRACKED_OPERATION);
    this.#spawnsByOperation.set(operation, (this.#spawnsByOperation.get(operation) ?? 0) + 1);
    const elapsedMs = endedAt - (background ? startedAt : queuedAt);
    if (this.#reportSlowRun && elapsedMs >= SLOW_RUN_MS) {
      const answered = event.kind === "result" && !event.overflow && event.code !== null
        && (event.code === 0 || (options.answerExitCodes?.includes(event.code) ?? false));
      this.#reportSlowRun({
        source: "GIT", subject: command.slice(0, 160), elapsedMs,
        status: options.signal?.aborted ? "aborted" : answered ? "slow" : "failed",
        detail: [
          ...answered || options.signal?.aborted ? [] : [failureSummary(event)],
          ...background ? ["background"] : [],
          `queued ${formatLogDuration(startedAt - queuedAt)}`,
          path.basename(options.cwd),
          ...usage.label ? [`op ${usage.label}`] : [],
        ].join("; "),
      });
    }
    if (options.signal?.aborted) {
      reject(abortError(options.signal));
      return;
    }
    if (event.kind === "spawnError") {
      reject(new GitProcessError(`Failed to run ${command}: ${event.message}`, { code: null }));
      return;
    }
    const stdout = Buffer.from(event.stdout.buffer, event.stdout.byteOffset, event.stdout.byteLength);
    if (event.overflow) {
      reject(new GitProcessError(`${command} exceeded its output buffer.`, {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", stderr: event.stderr,
      }));
      return;
    }
    if (event.code !== 0) {
      reject(new GitProcessError(`Command failed: ${command}\n${event.stderr}`, {
        code: event.code, signal: event.signal, stdout: stdout.toString("utf8"), stderr: event.stderr,
      }));
      return;
    }
    resolve({ stdout, stderr: event.stderr });
  }

  #ensureWorker() {
    this.#clearIdle();
    if (this.#worker) return this.#worker;
    const worker = this.#createWorker();
    worker.unref();
    worker.on("message", (event: GitProcessWorkerEvent) => this.#receive(event));
    const lost = (error: Error) => {
      if (this.#worker !== worker) return;
      this.#worker = null;
      logProcess({ source: "GIT", subject: "process worker", status: "lost", error });
      for (const [id, run] of this.#runs) run.resolve({ kind: "spawnError", id, message: error.message });
    };
    worker.on("error", lost);
    worker.on("exit", code => lost(new Error(`Git process worker exited with code ${code}.`)));
    this.#worker = worker;
    return worker;
  }

  #receive(event: GitProcessWorkerEvent) {
    if (event.kind === "warning") this.#reportSlowRun?.({ source: "GIT", subject: event.subject, status: "warning", detail: event.detail });
    else if (event.kind === "chunk") this.#streams.get(event.id)?.push(Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength));
    else this.#runs.get(event.id)?.resolve(event);
  }

  #scheduleIdle() {
    if (this.#active || this.#queue.length || !this.#worker || this.#idleTimer) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#active || this.#queue.length) return;
      const worker = this.#worker;
      this.#worker = null;
      void worker?.terminate();
    }, IDLE_SHUTDOWN_MS);
    this.#idleTimer.unref();
  }

  #clearIdle() {
    if (!this.#idleTimer) return;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
  }
}

export const gitProcesses = new GitProcessHost();
