/*
 * Exports:
 * - ANTIGRAVITY_AUTH_URL_PREFIX: the line agy prints when it wants its sign-in link opened.
 * - AntigravityLaunch: one `agy acp` process request.
 * - AntigravitySessionFacts: what the bridge learned about a process's session, inherited across bridge reloads.
 * - AntigravityProcess: one live `agy acp` process speaking newline-delimited JSON-RPC; it buffers agent messages and request
 *   answers so a reloading bridge neither loses nor double-reads one, and keeps the bridge's plain facts about its session.
 * - default AntigravitySessionHost: own live `agy acp` processes across bridge reloads and retire idle ones.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { logProcess } from "workbench-shared/process/process-log";
import { createSpawnOptions, killProcessTreeAsync, lowerAgentProcessPriority } from "../../process-helpers";
import { AcpRequestError, type AcpInbound, type AcpWire, type AcpWireRead } from "./acp-wire";

/** t3code's `ANTIGRAVITY_AUTH_STDOUT_PREFIX` (antigravityAuthSupport.ts#L29); agy prints it outside JSON-RPC framing. */
export const ANTIGRAVITY_AUTH_URL_PREFIX = "Open the following link to authenticate the ACP server: ";
/** effect-acp's `RPC_REQUEST_ID_START` (protocol.ts), which t3code's client numbers its requests from. */
const FIRST_REQUEST_ID = 2 ** 30;
const STDERR_LIMIT = 4_000;
/** t3code retires idle Antigravity sessions after 30 minutes. */
const IDLE_RETIRE_MS = 30 * 60_000;
const SWEEP_MS = 60_000;

export interface AntigravityLaunch {
  /** Names the process to the bridge; one per Workbench thread session. */
  scope: string;
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

type Answer = { result: unknown } | { error: AcpRequestError };

/** What the bridge learned about the process's session, kept here as plain data so the next bridge generation inherits it. */
export interface AntigravitySessionFacts {
  threadId: string;
  sessionId: string;
  cwd: string;
  /** Names this process's MCP requests to the bridge. */
  mcpScope: string;
  /** Slash commands the session advertised. */
  commands: string[];
  /** The session's config options as agy last sent them; the bridge validates them. */
  configOptions: unknown[];
}

export class AntigravityProcess implements AcpWire {
  /** Null until the bridge has opened the process's session. */
  facts: AntigravitySessionFacts | null = null;
  /** True while a turn runs; idle retirement skips busy processes. */
  busy = false;
  lastActiveAt = Date.now();
  private nextId = FIRST_REQUEST_ID;
  private readonly methods = new Map<number, string>();
  private readonly answers = new Map<number, Answer>();
  private readonly inbound: AcpInbound[] = [];
  private readonly waiters = new Set<() => void>();
  private readonly authUrls = new Set<(url: string) => void>();
  private stdoutRest = "";
  private stderrRest = "";
  private stderrTail = "";
  private ended = false;
  private closing: Promise<void> | null = null;
  readonly exited: Promise<void>;

  constructor(readonly scope: string, private readonly child: ChildProcessWithoutNullStreams, private readonly release: () => void) {
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.receive(chunk));
    child.stderr.on("data", (chunk: string) => this.receiveStderr(chunk));
    child.stdin.on("error", () => undefined);
    this.exited = new Promise<void>(resolve => {
      const end = () => {
        if (this.ended) return;
        this.ended = true;
        this.release();
        this.wake();
        resolve();
      };
      child.once("error", error => {
        logProcess({ source: "ANTIGRAVITY", subject: "agy acp process", status: "failed", error });
        end();
      });
      child.once("close", end);
    });
  }

  get alive() { return !this.ended; }

  stderr() { return this.stderrTail; }

  /** Calls the listener with each sign-in link agy prints; returns its removal. */
  onAuthorizationUrl(listener: (url: string) => void) {
    this.authUrls.add(listener);
    return () => { this.authUrls.delete(listener); };
  }

  send(method: string, params: unknown) {
    const id = this.nextId++;
    this.methods.set(id, method);
    this.write({ jsonrpc: "2.0", id, method, params });
    return id;
  }

  notify(method: string, params: unknown) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  respond(id: number | string, outcome: { result: unknown } | { error: { code: number; message: string } }) {
    this.write({ jsonrpc: "2.0", id, ...outcome });
  }

  async answer(id: number, signal: AbortSignal): Promise<AcpWireRead<unknown>> {
    for (;;) {
      if (signal.aborted) return { kind: "paused" };
      const answer = this.answers.get(id);
      if (answer) {
        this.answers.delete(id);
        this.methods.delete(id);
        if ("error" in answer) throw answer.error;
        return { kind: "value", value: answer.result };
      }
      if (this.ended || !this.methods.has(id)) return { kind: "end" };
      await this.wait(signal);
    }
  }

  async read(signal: AbortSignal): Promise<AcpWireRead<AcpInbound>> {
    for (;;) {
      if (signal.aborted) return { kind: "paused" };
      const message = this.inbound.shift();
      if (message) return { kind: "value", value: message };
      if (this.ended) return { kind: "end" };
      await this.wait(signal);
    }
  }

  /** Close stdin, then end the process tree; resolves once it exited. */
  close() {
    this.closing ??= (async () => {
      if (!this.ended) {
        this.child.stdin.end();
        try { await killProcessTreeAsync(this.child.pid); }
        catch (error) { logProcess({ source: "ANTIGRAVITY", subject: "agy acp process tree", status: "failed", error }); }
      }
      await this.exited;
    })();
    return this.closing;
  }

  private write(message: unknown) {
    if (this.ended || !this.child.stdin.writable) throw new Error("Antigravity process has ended.");
    this.lastActiveAt = Date.now();
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private wait(signal: AbortSignal) {
    return new Promise<void>(resolve => {
      const wake = () => {
        this.waiters.delete(wake);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      this.waiters.add(wake);
      signal.addEventListener("abort", wake, { once: true });
    });
  }

  private wake() {
    for (const wake of [...this.waiters]) wake();
  }

  private receive(chunk: string) {
    this.lastActiveAt = Date.now();
    const lines = `${this.stdoutRest}${chunk}`.split("\n");
    this.stdoutRest = lines.pop() ?? "";
    for (const raw of lines) this.line(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
    this.wake();
  }

  private receiveStderr(chunk: string) {
    this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_LIMIT);
    const lines = `${this.stderrRest}${chunk}`.split("\n");
    this.stderrRest = (lines.pop() ?? "").slice(-STDERR_LIMIT);
    for (const raw of lines) this.authorizationLine(raw.trim());
  }

  private authorizationLine(line: string) {
    if (!line.startsWith(ANTIGRAVITY_AUTH_URL_PREFIX)) return false;
    const url = line.slice(ANTIGRAVITY_AUTH_URL_PREFIX.length).trim();
    if (URL.canParse(url)) for (const listener of [...this.authUrls]) listener(url);
    return true;
  }

  private line(line: string) {
    if (!line.trim()) return;
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      message = parsed as Record<string, unknown>;
    } catch {
      if (!this.authorizationLine(line.trim())) {
        logProcess({ source: "ANTIGRAVITY", subject: "agy acp stdout", status: "skipped", detail: line.slice(0, 200) });
      }
      return;
    }
    const { id, method } = message;
    if (typeof method === "string") {
      this.inbound.push(id === undefined || id === null
        ? { kind: "notification", method, params: message.params }
        : { kind: "request", id: id as number | string, method, params: message.params });
      return;
    }
    if (typeof id !== "number" || !this.methods.has(id)) return;
    const error = message.error as { code?: unknown; message?: unknown; data?: unknown } | undefined;
    this.answers.set(id, error
      ? { error: new AcpRequestError(this.methods.get(id)!, typeof error.code === "number" ? error.code : -32603,
        typeof error.message === "string" ? error.message : "unknown error", error.data ?? null) }
      : { result: message.result ?? null });
    this.inbound.push({ kind: "answered", id });
  }
}

export default class AntigravitySessionHost {
  private readonly processes = new Map<string, AntigravityProcess>();
  private readonly sweep: NodeJS.Timeout;
  private disposed = false;

  constructor(private readonly options: { spawn?: typeof spawn; now?: () => number } = {}) {
    this.sweep = setInterval(() => { void this.retireIdle(); }, SWEEP_MS);
    this.sweep.unref?.();
  }

  hasPendingWork() { return [...this.processes.values()].some(process => process.busy); }

  get(scope: string) {
    const process = this.processes.get(scope);
    return process?.alive ? process : undefined;
  }

  all() {
    return [...this.processes.values()].filter(process => process.alive);
  }

  launch(input: AntigravityLaunch) {
    if (this.disposed) throw new Error("Antigravity sessions were disposed.");
    if (this.get(input.scope)) throw new Error("Antigravity session scope is already live.");
    const child = (this.options.spawn ?? spawn)(input.executable, input.args, {
      ...createSpawnOptions(input.cwd, input.env, true), stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    lowerAgentProcessPriority(child);
    const process: AntigravityProcess = new AntigravityProcess(input.scope, child, () => {
      if (this.processes.get(input.scope) === process) this.processes.delete(input.scope);
    });
    this.processes.set(input.scope, process);
    return process;
  }

  /** Idle sessions hold a process and agy's memory; the next turn resumes the session in a fresh one. */
  private async retireIdle() {
    const now = (this.options.now ?? Date.now)();
    const idle = [...this.processes.values()].filter(process => !process.busy && now - process.lastActiveAt >= IDLE_RETIRE_MS);
    await Promise.all(idle.map(process => process.close()));
  }

  /** Harness replacement or daemon exit: stop every process without publishing turn state. */
  async dispose() {
    this.disposed = true;
    clearInterval(this.sweep);
    await Promise.all([...this.processes.values()].map(process => process.close()));
  }
}
