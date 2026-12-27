/*
 * Exports:
 * - WorkbenchMirrorShellRoute: one routed shell call: what its transcript shows, and how it runs on the peer.
 * - WorkbenchMirrorShellRuns: the peer's side: run a mirrored thread's command in its replica folder, follow its output
 *   for the source, stop it, and pack what it changed there and in each member submodule for the source to pull back.
 * - default WorkbenchMirrorShell: the source's side: route a mirrored thread's shell call to its peer: bring its
 *   content there first, run it, follow the output live, stop it with the call, and pull its changes back.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { GitMirrorShellResultSchema, GitMirrorShellTailSchema, type GitMirrorShellResult, type GitMirrorShellTail } from "workbench-shared/workbench/git/git-mirror-contracts";
import type { WorkbenchShell, WorkbenchShellInput } from "workbench-shared/workbench/commands/workbench-shell-command";
import type { DaemonId } from "workbench-shared/workbench/identity";
import type { RemoteCall, RemoteCaller } from "workbench-shared/workbench/network/network-remote-calls";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import type WorkbenchGitMirrorController from "../git/WorkbenchGitMirrorController";
import type { WorkbenchPreparedShell, WorkbenchProviderCaller, WorkbenchShellRunResult } from "../providers/provider-execution";
import type { WorkbenchShellObserver } from "./WorkbenchShellRunner";

/** Output kept per running command for the source to follow; older text is dropped past this. */
const MAX_FOLLOWED_CHARS = 1_000_000;
/** A finished command's record waits this long for the source's last output read. */
const FINISHED_RETENTION_MS = 5 * 60_000;
/** Longest one output read waits for news before answering with none. */
const TAIL_WAIT_MS = 25_000;

export interface WorkbenchMirrorShellRoute {
  prepared: WorkbenchPreparedShell;
  execute(signal: AbortSignal, observer?: WorkbenchShellObserver): Promise<WorkbenchShellRunResult>;
}

function relativeInside(root: string, target: string) {
  const relative = path.relative(root, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join("/");
}

/** The peer path for `relative` under its root, in the peer's own separators. */
function peerPath(rootPath: string, relative: string, platform: string | null) {
  if (!relative) return rootPath;
  const separator = platform === "win32" ? "\\" : "/";
  return `${rootPath.replace(/[\\/]+$/u, "")}${separator}${relative.split("/").join(separator)}`;
}

export default class WorkbenchMirrorShell {
  constructor(private readonly options: {
    mirrors: Pick<WorkbenchGitMirrorController, "route" | "barrier" | "pullBack">;
    /** A relayed mirror call to the peer daemon for the calling thread; resolves its data. */
    call(caller: { threadId: string; title: string }, daemonId: DaemonId, call: RemoteCall, signal: AbortSignal): Promise<unknown>;
    title(threadId: string): Promise<string>;
  }) {}

  /**
   * The routed call for a thread whose shells run on its peer, or null to run here. Outside-sandbox commands still ask
   * the user here, through `approve`, before anything reaches the peer.
   */
  async route(caller: WorkbenchProviderCaller, input: WorkbenchShellInput,
    approve: (cwd: string) => Promise<void>): Promise<WorkbenchMirrorShellRoute | null> {
    const route = await this.options.mirrors.route(caller.threadId, caller.cwd);
    if (!route) return null;
    const relative = relativeInside(route.root, path.resolve(caller.cwd, input.workdir ?? "."));
    if (relative === null) throw new Error("Mirrored shell commands must run inside the mirrored folder.");
    const cwd = peerPath(route.peer.rootPath, relative, route.platform);
    if (input.outside_sandbox) await approve(cwd);
    const prepared: WorkbenchPreparedShell = {
      run: { kind: "mirror", label: input.command.slice(0, 200), expensive: input.expensive === true,
        request: { peer: route.peer.hostname, cwd, command: input.command } },
      cwd, shell: route.shell,
    };
    const title = await this.options.title(caller.threadId);
    const thread = { threadId: caller.threadId, title };
    return {
      prepared,
      execute: async (signal, observer) => await this.execute(thread, route.root, route.peer, {
        projectId: route.peer.projectId, command: input.command, workdir: relative,
        ...input.login === undefined ? {} : { login: input.login },
        ...input.timeout_ms ? { timeoutMs: input.timeout_ms } : {},
        expensive: input.expensive === true, approved: input.outside_sandbox === true,
      }, signal, observer),
    };
  }

  private async execute(thread: { threadId: string; title: string }, root: string,
    peer: { daemonId: DaemonId; hostname: string; rootPath: string },
    call: Omit<Extract<RemoteCall, { kind: "mirrorShell" }>, "kind" | "runId">, signal: AbortSignal, observer?: WorkbenchShellObserver,
  ): Promise<WorkbenchShellRunResult> {
    await this.options.mirrors.barrier(thread.threadId, root);
    signal.throwIfAborted();
    const runId = randomUUID();
    const following = new AbortController();
    const followed = observer?.output ? this.follow(thread, peer.daemonId, runId, observer, following.signal) : Promise.resolve();
    // Relays carry no cancellation, so stopping the call stops the peer's command explicitly.
    const stop = () => void this.options.call(thread, peer.daemonId, { kind: "mirrorShellStop", runId }, AbortSignal.timeout(30_000)).catch(() => undefined);
    signal.addEventListener("abort", stop, { once: true });
    let result: GitMirrorShellResult;
    try {
      const data = await this.options.call(thread, peer.daemonId, { kind: "mirrorShell", runId, ...call }, signal);
      const conformed = conformToZodSchema(GitMirrorShellResultSchema.nullable(), data, null);
      if (!conformed.data) throw new Error(`${peer.hostname} returned no command result.`);
      result = conformed.data;
    } finally {
      signal.removeEventListener("abort", stop);
      following.abort();
      await followed;
    }
    const notes = [`[ran on ${peer.hostname} in ${result.cwd}]`];
    const pulls = [
      ...result.pullBack ? [{ submodule: null, sendId: result.pullBack.sendId }] : [],
      ...(result.submodules ?? []).map(member => ({ submodule: member.path, sendId: member.sendId })),
    ];
    let written = 0;
    const kept: string[] = [];
    const stayed: string[] = [];
    for (const pull of pulls) {
      try {
        const pulled = await this.options.mirrors.pullBack(thread.threadId, root, pull.sendId, pull.submodule);
        written += pulled.written;
        for (const item of pulled.kept) kept.push(`[kept local ${pull.submodule ? `${pull.submodule}/` : ""}${item.path}: ${item.reason}]`);
      } catch (error) {
        stayed.push(`[the command's changes${pull.submodule ? ` in ${pull.submodule}` : ""} stayed on ${peer.hostname}: ${error instanceof Error ? error.message : "pull-back failed"}]`);
      }
    }
    if (pulls.length > stayed.length) notes.push(`[brought back ${written} changed file${written === 1 ? "" : "s"}]`);
    notes.push(...kept, ...stayed);
    const stdout = `${result.stdout}${result.stdout && !result.stdout.endsWith("\n") ? "\n" : ""}${notes.join("\n")}\n`;
    return { exitCode: result.exitCode, stdout, stderr: result.stderr, ...result.queuedMs === undefined ? {} : { queuedMs: result.queuedMs } };
  }

  /** Feeds the peer's output to `observer` as it prints: each read answers once new output exists or the command ends. */
  private async follow(thread: { threadId: string; title: string }, daemonId: DaemonId, runId: string,
    observer: WorkbenchShellObserver, signal: AbortSignal) {
    let stdoutFrom = 0;
    let stderrFrom = 0;
    while (!signal.aborted) {
      let tail: GitMirrorShellTail | null;
      try {
        const data = await this.options.call(thread, daemonId, { kind: "mirrorShellTail", runId, stdoutFrom, stderrFrom }, signal);
        tail = conformToZodSchema(GitMirrorShellTailSchema.nullable(), data, null).data;
      } catch {
        return;
      }
      if (!tail || signal.aborted) return;
      if (tail.stdout) observer.output?.("stdout", Buffer.from(tail.stdout, "utf8"));
      if (tail.stderr) observer.output?.("stderr", Buffer.from(tail.stderr, "utf8"));
      stdoutFrom = tail.stdoutEnd;
      stderrFrom = tail.stderrEnd;
      if (!tail.running) return;
    }
  }
}

interface Followed {
  text: string;
  /** Characters dropped from the front, so offsets stay absolute. */
  dropped: number;
  decoder: StringDecoder;
}

interface Run {
  owner: string;
  abort: AbortController;
  running: boolean;
  streams: { stdout: Followed; stderr: Followed };
  waiters: Set<() => void>;
}

export class WorkbenchMirrorShellRuns {
  private readonly runs = new Map<string, Run>();
  /** Tail reads that arrived before their command did. */
  private readonly arrivals = new Map<string, Set<() => void>>();

  constructor(private readonly options: {
    mirrors: Pick<WorkbenchGitMirrorController, "replicaRoot" | "replicaSubmodules" | "snapshot" | "exportPullBack">;
    /** Admits and runs one command in `cwd` under this daemon's sandbox and queue, writable in `root`. */
    execute(input: {
      threadId: string; root: string; cwd: string; command: string; login?: boolean; timeoutMs?: number; expensive: boolean; approved: boolean;
    }, signal: AbortSignal, observer: WorkbenchShellObserver): Promise<WorkbenchShellRunResult & { shell: WorkbenchShell | null; cwd: string }>;
    schedule?(run: () => void, ms: number): void;
  }) {}

  private ownerKey(caller: RemoteCaller) {
    return `${caller.daemonId}\0${caller.threadId}`;
  }

  async run(caller: RemoteCaller, call: Extract<RemoteCall, { kind: "mirrorShell" }>, signal: AbortSignal): Promise<GitMirrorShellResult> {
    const root = await this.options.mirrors.replicaRoot(caller, call.projectId);
    if (!root) throw new Error("You do not mirror into that folder.");
    const cwd = path.resolve(root, call.workdir || ".");
    if (relativeInside(root, cwd) === null) throw new Error("Mirrored commands must run inside the mirrored folder.");
    if (this.runs.has(call.runId)) throw new Error("That command already runs here.");
    const members = await this.options.mirrors.replicaSubmodules(caller, root);
    const before = await this.options.mirrors.snapshot(root);
    const membersBefore = await Promise.all(members.map(async member => await this.options.mirrors.snapshot(member.root)));
    const run: Run = {
      owner: this.ownerKey(caller), abort: new AbortController(), running: true,
      streams: {
        stdout: { text: "", dropped: 0, decoder: new StringDecoder("utf8") },
        stderr: { text: "", dropped: 0, decoder: new StringDecoder("utf8") },
      },
      waiters: new Set(),
    };
    this.runs.set(call.runId, run);
    for (const arrived of [...this.arrivals.get(call.runId) ?? []]) arrived();
    const wake = () => { for (const waiter of [...run.waiters]) waiter(); };
    try {
      const result = await this.options.execute({
        threadId: caller.threadId, root, cwd, command: call.command, expensive: call.expensive, approved: call.approved,
        ...call.login === undefined ? {} : { login: call.login },
        ...call.timeoutMs ? { timeoutMs: call.timeoutMs } : {},
      }, AbortSignal.any([signal, run.abort.signal]), {
        queued: () => undefined,
        admitted: () => undefined,
        output: (stream, chunk) => {
          const followed = run.streams[stream];
          followed.text += followed.decoder.write(chunk);
          if (followed.text.length > MAX_FOLLOWED_CHARS) {
            const excess = followed.text.length - MAX_FOLLOWED_CHARS;
            followed.text = followed.text.slice(excess);
            followed.dropped += excess;
          }
          wake();
        },
      });
      const after = await this.options.mirrors.snapshot(root);
      const pulled = await this.options.mirrors.exportPullBack(root, caller.threadId, before, after);
      const submodules: Array<{ path: string; sendId: string; paths: number }> = [];
      for (const [index, member] of members.entries()) {
        const exported = await this.options.mirrors.exportPullBack(member.root, caller.threadId, membersBefore[index]!,
          await this.options.mirrors.snapshot(member.root));
        if (exported) submodules.push({ path: member.path, sendId: exported.sendId, paths: exported.paths });
      }
      return {
        exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr,
        ...result.queuedMs === undefined ? {} : { queuedMs: result.queuedMs },
        shell: result.shell, cwd: result.cwd,
        pullBack: pulled ? { sendId: pulled.sendId, paths: pulled.paths } : null,
        ...submodules.length ? { submodules } : {},
      };
    } finally {
      run.running = false;
      wake();
      (this.options.schedule ?? ((fire, ms) => { setTimeout(fire, ms).unref?.(); }))(() => {
        if (this.runs.get(call.runId) === run) this.runs.delete(call.runId);
      }, FINISHED_RETENTION_MS);
    }
  }

  /** Answers once the command printed past the offsets or ended; a run not here yet is waited for. */
  async tail(caller: RemoteCaller, call: Extract<RemoteCall, { kind: "mirrorShellTail" }>, requestSignal: AbortSignal): Promise<GitMirrorShellTail> {
    // Relays carry no cancellation, so a read the source abandoned must still end on its own; the source reads again.
    const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(TAIL_WAIT_MS)]);
    const idle = { running: true, stdout: "", stderr: "", stdoutEnd: call.stdoutFrom, stderrEnd: call.stderrFrom };
    let run = this.runs.get(call.runId);
    if (!run) {
      await new Promise<void>(resolve => {
        const waiting = this.arrivals.get(call.runId) ?? new Set();
        const arrived = () => {
          signal.removeEventListener("abort", arrived);
          waiting.delete(arrived);
          if (!waiting.size && this.arrivals.get(call.runId) === waiting) this.arrivals.delete(call.runId);
          resolve();
        };
        waiting.add(arrived);
        this.arrivals.set(call.runId, waiting);
        signal.addEventListener("abort", arrived, { once: true });
      });
      run = this.runs.get(call.runId);
      if (!run) return idle;
    }
    if (run.owner !== this.ownerKey(caller)) throw new Error("That command is not yours.");
    const ended = (stream: Followed) => stream.dropped + stream.text.length;
    const ready = () => !run!.running || ended(run!.streams.stdout) > call.stdoutFrom || ended(run!.streams.stderr) > call.stderrFrom;
    if (!ready()) {
      await new Promise<void>(resolve => {
        const done = () => {
          if (!ready() && !signal.aborted) return;
          run!.waiters.delete(done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        run!.waiters.add(done);
        signal.addEventListener("abort", done, { once: true });
      });
    }
    const slice = (stream: Followed, from: number) => stream.text.slice(Math.max(0, from - stream.dropped));
    return {
      running: run.running,
      stdout: slice(run.streams.stdout, call.stdoutFrom), stderr: slice(run.streams.stderr, call.stderrFrom),
      stdoutEnd: ended(run.streams.stdout), stderrEnd: ended(run.streams.stderr),
    };
  }

  stop(caller: RemoteCaller, runId: string) {
    const run = this.runs.get(runId);
    if (run && run.owner === this.ownerKey(caller)) run.abort.abort(new Error("The mirrored command was stopped by its caller."));
  }

  dispose() {
    for (const run of this.runs.values()) run.abort.abort(new Error("Mirrored commands are reloading."));
    this.runs.clear();
  }
}
