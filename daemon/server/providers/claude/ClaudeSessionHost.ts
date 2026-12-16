/*
 * Exports:
 * - ClaudePromptQueue: streaming SDK input that stays open for steers until its session closes.
 * - spawnTrackedClaude: spawn one Claude Code process and report its exit.
 * - ClaudeSessionRead: one consumer read from a session's buffered output.
 * - ClaudeSession: the process surface a live turn drives.
 * - ENDED_CLAUDE_SESSION: inert session for a turn whose process is already gone.
 * - CLAUDE_SESSION_HOOK_EVENTS: native hook events every process registers.
 * - CLAUDE_READ_TOOL_NAME: Claude's native file read, the only tool its PostToolUse hook reaches.
 * - ClaudeSessionHookStep/ClaudeSessionHookContext: one hook's answer or wait, and what the bridge learns about the call.
 * - ClaudeSessionHandlers: the attached bridge generation's session policy: output observation and native hooks.
 * - ClaudeSessionLaunch: one live process launch request.
 * - ClaudeProcessSession: one live Claude Code process, its input queue, buffered output, and config view.
 * - default ClaudeSessionHost: own live Claude Code processes across bridge reloads, forwarding their output and native hooks to
 *   the attached bridge and performing hook waits outside it.
 */
import { logProcess } from "workbench-shared/process/process-log";
import {
  query, type HookCallbackMatcher, type HookEvent, type HookInput, type HookJSONOutput, type Options, type Query, type SDKMessage,
  type SDKUserMessage, type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { lowerAgentProcessPriority } from "../../process-helpers";
import ClaudeConfigView from "./ClaudeConfigView";

export class ClaudePromptQueue implements AsyncIterable<SDKUserMessage> {
  private readonly values: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  push(value: SDKUserMessage) {
    if (this.closed) throw new Error("Claude prompt queue has closed.");
    this.values.push(value);
    this.wake?.();
  }

  close() {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator]() {
    while (!this.closed || this.values.length) {
      if (this.values.length) yield this.values.shift()!;
      else await new Promise<void>(resolve => { this.wake = resolve; });
      this.wake = null;
    }
  }
}

export function spawnTrackedClaude(options: SpawnOptions, onExit: (exit: Promise<void>) => void) {
  const child = spawn(options.command, options.args, {
    cwd: options.cwd, env: options.env, signal: options.signal,
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  lowerAgentProcessPriority(child);
  onExit(new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", () => resolve());
  }));
  return child;
}

export type ClaudeSessionRead = { kind: "message"; message: SDKMessage } | { kind: "end" } | { kind: "paused" };

export interface ClaudeSession {
  push(message: SDKUserMessage): void;
  /** Next buffered output; an aborted signal returns `paused` without consuming anything. */
  read(signal: AbortSignal): Promise<ClaudeSessionRead>;
  interrupt(): Promise<void>;
  /** Close input and the query, wait for the process to exit, then release process resources. */
  close(): Promise<void>;
  stderr(): string;
}

export const ENDED_CLAUDE_SESSION: ClaudeSession = {
  push: () => { throw new Error("Claude process has ended."); },
  read: async () => ({ kind: "end" }),
  interrupt: async () => undefined,
  close: async () => undefined,
  stderr: () => "",
};

/** Native hook events every process registers; each reaches the attached bridge. Grow additively. */
export const CLAUDE_SESSION_HOOK_EVENTS = ["PreToolUse", "PostToolUse", "PostToolBatch", "Stop"] as const satisfies readonly HookEvent[];
/** Claude's native file read, the one native tool whose results can grow context sharply. */
export const CLAUDE_READ_TOOL_NAME = "Read";
/** Events only one tool needs, so other calls skip the round trip to the bridge. */
const HOOK_TOOL_MATCHERS: Partial<Record<HookEvent, string>> = { PostToolUse: CLAUDE_READ_TOOL_NAME };

/** A hook's answer, or a wait the host performs outside the bridge before asking again with its result. */
export type ClaudeSessionHookStep = { output: HookJSONOutput } | { wait: Promise<unknown> };

export interface ClaudeSessionHookContext {
  toolUseId: string | undefined;
  signal: AbortSignal;
  /** Set when the hook re-enters after its `wait` step settled. */
  waited?: { value: unknown };
}

/** The attached bridge generation's session policy; live processes reach it only through the host. */
export interface ClaudeSessionHandlers {
  /** Each output message as the SDK yields it, before buffering, so hooks that follow it see its effect. */
  observe(scope: string, message: SDKMessage): void;
  hook(scope: string, input: HookInput, context: ClaudeSessionHookContext): Promise<ClaudeSessionHookStep>;
}

export interface ClaudeSessionLaunch {
  /** Names the session to the bridge's handlers. */
  scope: string;
  captureStderr: boolean;
  /** SDK options for this process; the host owns process spawning, stderr capture and session hooks. */
  options(viewEnv: NodeJS.ProcessEnv | undefined): Omit<Options, "spawnClaudeCodeProcess" | "stderr" | "hooks">;
}

export class ClaudeProcessSession implements ClaudeSession {
  private readonly buffered: SDKMessage[] = [];
  private readonly waiters = new Set<() => void>();
  private failure: { error: unknown } | null = null;
  private ended = false;
  private closing: Promise<void> | null = null;

  constructor(
    readonly scope: string,
    private readonly sdkQuery: Query,
    private readonly queue: ClaudePromptQueue,
    private readonly runtime: { exit(): Promise<void>; stderr(): string; release(): Promise<void> },
    /** Sees each output message as the SDK yields it, before buffering, so hooks that follow it see its effect. */
    private readonly observe: (message: SDKMessage) => Promise<void>,
  ) {
    void this.pump();
  }

  /** Output is buffered here so a reloading consumer neither loses nor double-reads a message. */
  private async pump() {
    try {
      for await (const message of this.sdkQuery as AsyncIterable<SDKMessage>) {
        await this.observe(message);
        this.buffered.push(message);
        this.notify();
      }
    } catch (error) {
      this.failure = { error };
    } finally {
      this.ended = true;
      this.notify();
    }
  }

  private notify() {
    for (const wake of [...this.waiters]) wake();
  }

  push(message: SDKUserMessage) {
    this.queue.push(message);
  }

  async read(signal: AbortSignal): Promise<ClaudeSessionRead> {
    for (;;) {
      if (signal.aborted) return { kind: "paused" };
      const message = this.buffered.shift();
      if (message) return { kind: "message", message };
      if (this.failure) {
        const { error } = this.failure;
        this.failure = null;
        throw error;
      }
      if (this.ended) return { kind: "end" };
      await new Promise<void>(resolve => {
        const wake = () => {
          this.waiters.delete(wake);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        this.waiters.add(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
    }
  }

  async interrupt() {
    await this.sdkQuery.interrupt();
  }

  close() {
    this.closing ??= (async () => {
      this.queue.close();
      this.sdkQuery.close();
      await this.runtime.exit();
      await this.runtime.release();
    })();
    return this.closing;
  }

  stderr() {
    return this.runtime.stderr();
  }
}

export default class ClaudeSessionHost {
  readonly viewsRoot: string | null;
  private readonly sessions = new Map<string, ClaudeProcessSession>();
  private readonly waiting = new Set<() => void>();
  private readonly calls = new Set<Promise<unknown>>();
  private handlers: ClaudeSessionHandlers | null = null;
  private disposed = false;

  constructor(private readonly options: {
    /** Root for per-process sanitized Claude config views; null runs Claude against the daemon's config. */
    viewsRoot: string | null;
    createQuery?: typeof query;
  }) {
    this.viewsRoot = options.viewsRoot;
  }

  hasPendingWork() { return this.sessions.size > 0; }

  get(scope: string) { return this.sessions.get(scope); }

  /** One bridge generation at a time; the returned detach waits for its hook calls in flight. */
  attach(handlers: ClaudeSessionHandlers) {
    if (this.disposed) throw new Error("Claude sessions were disposed.");
    if (this.handlers) throw new Error("Claude sessions already have an attached bridge.");
    this.handlers = handlers;
    for (const wake of [...this.waiting]) wake();
    let attached = true;
    return async () => {
      if (!attached) return;
      attached = false;
      if (this.handlers === handlers) this.handlers = null;
      while (this.calls.size) await Promise.allSettled([...this.calls]);
    };
  }

  /** Run a hook collaborator on the attached bridge, waiting across a bridge reload. */
  async call<T>(operation: (handlers: ClaudeSessionHandlers) => Promise<T>): Promise<T> {
    while (!this.handlers) {
      if (this.disposed) throw new Error("Claude sessions were disposed.");
      await new Promise<void>(resolve => {
        const wake = () => { this.waiting.delete(wake); resolve(); };
        this.waiting.add(wake);
      });
    }
    const running = operation(this.handlers);
    this.calls.add(running);
    try { return await running; }
    finally { this.calls.delete(running); }
  }

  async launch(input: ClaudeSessionLaunch) {
    if (this.disposed) throw new Error("Claude sessions were disposed.");
    if (this.sessions.has(input.scope)) throw new Error("Claude session scope is already live.");
    const view = this.viewsRoot ? await ClaudeConfigView.create(this.viewsRoot) : null;
    let options: ReturnType<ClaudeSessionLaunch["options"]>;
    try {
      options = input.options(view?.env);
    } catch (error) {
      await view?.dispose();
      throw error;
    }
    return await this.start(input.scope, input.captureStderr, options, view);
  }

  /**
   * One native hook: ask the attached bridge, performing any wait it returns here, outside `call`, so a bridge reload
   * never waits on it and the code that continues after it is the current generation's.
   */
  private async hook(scope: string, input: HookInput, toolUseId: string | undefined, signal: AbortSignal): Promise<HookJSONOutput> {
    let waited: ClaudeSessionHookContext["waited"];
    for (;;) {
      const context: ClaudeSessionHookContext = { toolUseId, signal, ...(waited ? { waited } : {}) };
      const step = await this.call(handlers => handlers.hook(scope, input, context));
      if ("output" in step) return step.output;
      waited = { value: await step.wait };
    }
  }

  /**
   * Sessions outlive the bridge generation that launched them. Every closure here shares one context, so none of
   * them may see the launch request: its `options` builder belongs to that generation and would pin all of it.
   * Hooks and observation therefore name only the session scope and reach the attached bridge through `call`.
   */
  private async start(
    scope: string,
    captureStderr: boolean,
    sdkOptions: ReturnType<ClaudeSessionLaunch["options"]>,
    view: ClaudeConfigView | null,
  ) {
    const queue = new ClaudePromptQueue();
    const observe = async (message: SDKMessage) => {
      try {
        await this.call(async handlers => handlers.observe(scope, message));
      } catch (error) {
        logProcess({ source: "CLAUDE", subject: "session output observation", status: "failed", error });
      }
    };
    const hooks = Object.fromEntries(CLAUDE_SESSION_HOOK_EVENTS.map(event => [event, [{
      ...(HOOK_TOOL_MATCHERS[event] ? { matcher: HOOK_TOOL_MATCHERS[event] } : {}),
      hooks: [(input: HookInput, toolUseId: string | undefined, { signal }: { signal: AbortSignal }) => this.hook(scope, input, toolUseId, signal)],
    }]])) satisfies Partial<Record<HookEvent, HookCallbackMatcher[]>>;
    let exit: Promise<void> | null = null;
    let stderr = "";
    let session: ClaudeProcessSession;
    try {
      const sdkQuery = (this.options.createQuery ?? query)({
        prompt: queue,
        options: {
          ...sdkOptions,
          hooks,
          spawnClaudeCodeProcess: options => spawnTrackedClaude(options, value => { exit = value; }),
          ...(captureStderr ? { stderr: (data: string) => { stderr = (stderr + data).slice(-2000); } } : {}),
        },
      });
      session = new ClaudeProcessSession(scope, sdkQuery, queue, {
        exit: () => exit ?? Promise.resolve(),
        stderr: () => stderr,
        release: async () => {
          if (this.sessions.get(scope) === session) this.sessions.delete(scope);
          await view?.dispose();
        },
      }, observe);
    } catch (error) {
      await view?.dispose();
      throw error;
    }
    this.sessions.set(scope, session);
    return session;
  }

  /** Harness replacement or daemon exit: stop every remaining process without publishing turn state. */
  async dispose() {
    this.disposed = true;
    for (const wake of [...this.waiting]) wake();
    await Promise.all([...this.sessions.values()].map(session => session.close()));
  }
}
