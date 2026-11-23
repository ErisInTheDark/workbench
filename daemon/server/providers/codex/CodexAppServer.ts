/*
 * Exports:
 * - CodexAppServerOptions: process callbacks, launch policy and testable lifecycle.
 * - getCodexAppServerArgs: managed Codex feature policy and stdio arguments.
 * - default CodexAppServer: pinned native stdio process and retirement owner; a missing executable forbids recovery.
 */
import { spawn, type ChildProcess } from "node:child_process";

import { logProcess, type ProcessLogPort } from "workbench-shared/process/process-log";
import {
    createSpawnOptions,
    killProcessTreeAsync,
    lowerAgentProcessPriority,
    pipeChildStream,
} from "../../process-helpers";

export type CodexAppServerOptions = {
  args?: readonly string[];
  createChild?: () => ChildProcess;
  log?: ProcessLogPort;
  /** `retry: false` means another launch cannot succeed until Workbench's dependencies are reinstalled. */
  onFatalExit: (reason: string, options: { retry: boolean }) => void;
  onMessage: (message: unknown) => void;
  projectRoot: string;
  /** The daemon's staged Codex binary; throws ENOENT-coded when Codex isn't installed. */
  resolveExecutable: () => string;
  previousAppServer?: CodexAppServer;
  terminateChildAsync?: (child: ChildProcess) => Promise<void>;
};

export function getCodexAppServerArgs() {
  return [
    "--config",
    "skills.include_instructions=false",
    "--config",
    "include_apps_instructions=false",
    "--config",
    "include_collaboration_mode_instructions=false",
    "--config",
    "features.apps=false",
    "--config",
    "features.plugins=false",
    "--config",
    "features.multi_agent=false",
    "--config",
    "features.multi_agent_v2=false",
    "--config",
    "agents.enabled=false",
    // Workbench owns thread goals; Codex's native goals and their auto-continuation stay off.
    "--config",
    "features.goals=false",
    // Every provider runs commands through the Workbench shell, which owns sandbox networking such as the Linux relay.
    "--config",
    "features.shell_tool=false",
    // Every provider reaches the web through wb web and wb html.
    "--config",
    "web_search=\"disabled\"",
    "--config",
    "features.apply_patch_streaming_events=true",
    "--config",
    "features.code_mode.direct_only_tool_namespaces=['functions']",
    "--config",
    "hooks.PreToolUse=[{matcher='^apply_patch$',hooks=[{type='command',command='wb __hook apply-patch-claim'}]}]",
    "app-server",
    "--listen",
    "stdio://",
  ];
}

type ProcessState =
  | { kind: "idle" }
  | { kind: "running"; child: ChildProcess }
  | { kind: "retiring"; child: ChildProcess; completion: Promise<void> }
  | { kind: "retirement-failed"; child: ChildProcess; error: unknown };

export default class CodexAppServer {
  private state: ProcessState = { kind: "idle" };
  private generation = 0;
  private readonly createChild: () => ChildProcess;
  private readonly log: ProcessLogPort;
  private readonly onFatalExit: CodexAppServerOptions["onFatalExit"];
  private readonly onMessage: CodexAppServerOptions["onMessage"];
  private readonly projectRoot: string;
  private readonly resolveExecutable: () => string;
  private readonly args: readonly string[];
  private previousAppServer: CodexAppServer | undefined;
  private readonly terminateChildAsync: (child: ChildProcess) => Promise<void>;

  constructor({ args, createChild, log, onFatalExit, onMessage, previousAppServer, projectRoot, resolveExecutable, terminateChildAsync }: CodexAppServerOptions) {
    this.createChild = createChild ?? (() => this.createStdioChild());
    this.log = log ?? logProcess;
    this.onFatalExit = onFatalExit;
    this.onMessage = onMessage;
    this.projectRoot = projectRoot;
    this.resolveExecutable = resolveExecutable;
    this.args = args ?? getCodexAppServerArgs();
    this.previousAppServer = previousAppServer;
    this.terminateChildAsync = terminateChildAsync ?? (async (child) => await killProcessTreeAsync(child.pid));
  }

  send(message: unknown) {
    const child = this.ensureProcess();
    if (!child.stdin?.writable) {
      throw new Error("Codex app-server bridge is not running.");
    }

    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  stop() {
    return this.stopAsync();
  }

  async retirePrevious() {
    const previous = this.previousAppServer;
    if (!previous) return;
    const results = await Promise.allSettled([previous.retirePrevious(), previous.stopAsync()]);
    const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Previous Codex generations failed to retire.");
    if (this.previousAppServer === previous) this.previousAppServer = undefined;
  }

  private assertRetired() {
    this.previousAppServer?.assertRetired();
    if (this.state.kind !== "idle") throw new Error("The previous Codex process has not retired.");
  }

  stopAsync(): Promise<void> {
    if (this.state.kind === "idle") return Promise.resolve();
    if (this.state.kind === "retiring") return this.state.completion;
    const child = this.state.child;
    this.generation += 1;
    const startedAt = performance.now();
    const subject = `app-server pid ${child.pid ?? "unknown"}`;
    const completion = Promise.resolve()
      .then(() => this.terminateChildAsync(child))
      .then(() => {
        this.state = { kind: "idle" };
        this.log({ source: "CODEX", subject, status: "retired", elapsedMs: performance.now() - startedAt });
      }, (error: unknown) => {
        this.state = { kind: "retirement-failed", child, error };
        this.log({
          source: "CODEX", subject: `${subject} retirement`, status: "failed", elapsedMs: performance.now() - startedAt,
          detail: "replacement stays blocked", error,
        });
        throw error;
      });
    this.state = { kind: "retiring", child, completion };
    return completion;
  }

  private createStdioChild() {
    const child = spawn(this.resolveExecutable(), [...this.args], {
      ...createSpawnOptions(this.projectRoot, {
        ...process.env,
        FORCE_COLOR: "0",
        NO_COLOR: "1",
      }, true),
      stdio: ["pipe", "pipe", "pipe"],
    });
    lowerAgentProcessPriority(child);
    return child;
  }

  private ensureProcess() {
    this.previousAppServer?.assertRetired();
    if (this.state.kind === "retiring") throw new Error("Codex process is retiring; replacement is blocked.");
    if (this.state.kind === "retirement-failed") {
      throw new Error("Codex process retirement failed; retry stop before replacement.", { cause: this.state.error });
    }
    if (this.state.kind === "running") return this.state.child;

    const generation = this.generation + 1;
    let codexProcess: ChildProcess;
    try { codexProcess = this.createChild(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") this.reportMissingExecutable(error);
      throw error;
    }
    this.generation = generation;
    this.state = { kind: "running", child: codexProcess };
    this.bindStdout(codexProcess, generation);
    pipeChildStream("codex app-server", codexProcess.stderr, (chunk) => process.stderr.write(chunk));

    codexProcess.once("error", (error) => {
      if (!this.owns(codexProcess, generation)) return;
      this.state = { kind: "idle" };
      this.generation += 1;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.reportMissingExecutable(error);
        return;
      }
      this.log({ source: "CODEX", subject: "app-server start", status: "failed", error });
      this.onFatalExit("Codex app-server failed to start.", { retry: true });
    });

    codexProcess.once("exit", (code, signal) => {
      this.log({ source: "CODEX", subject: `app-server pid ${codexProcess.pid ?? "unknown"}`, status: "exited", detail: `code ${code ?? "none"}, signal ${signal ?? "none"}` });
      if (!this.owns(codexProcess, generation)) return;
      this.state = {
        kind: "retirement-failed",
        child: codexProcess,
        error: new Error("Codex leader exited before process-group retirement."),
      };
      this.onFatalExit("Codex app-server exited.", { retry: true });
    });

    // Launching proves nothing about the protocol, so the line must not read as started or ready.
    this.log({ source: "CODEX", subject: `app-server pid ${codexProcess.pid ?? "unknown"} launch`, status: "pending", detail: "awaiting protocol initialization" });
    return codexProcess;
  }

  private reportMissingExecutable(error: unknown) {
    this.log({
      source: "CODEX", subject: "executable", status: "unavailable",
      detail: "recovery stopped; reinstall Workbench dependencies, then restart the daemon", error,
    });
    this.onFatalExit("Codex executable not found.", { retry: false });
  }

  private owns(codexProcess: ChildProcess, generation: number) {
    return this.state.kind === "running" && this.state.child === codexProcess && this.generation === generation;
  }

  private bindStdout(codexProcess: ChildProcess, generation: number) {
    let bufferedOutput = "";

    codexProcess.stdout?.on("data", (chunk: Buffer) => {
      bufferedOutput += chunk.toString("utf8");
      const lines = bufferedOutput.split(/\r?\n/u);
      bufferedOutput = lines.pop() ?? "";

      for (const line of lines) {
        if (!this.owns(codexProcess, generation)) return;
        const trimmedLine = line.trim();
        if (!trimmedLine) {
          continue;
        }

        try {
          this.onMessage(JSON.parse(trimmedLine) as unknown);
        } catch (error) {
          this.log({ source: "CODEX", subject: "app-server output", status: "invalid", detail: "not JSON", error });
        }
      }
    });
  }
}
