/*
 * Exports:
 * - WorkbenchBootstrapCommand (default): owns bootstrap child commands, Windows executable lookup (including a bash that can run Workbench), process-tree cancellation, and failures.
 * - WorkbenchChildExitError: a child exited with a non-zero status after reporting its own failure; delegators propagate `exitCode` silently.
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

function stopTree(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (process.platform === "win32") {
    // A denied or failed tree kill still stops the direct child.
    const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.once("error", () => { child.kill(); });
    killer.once("exit", code => { if (code !== 0) child.kill(); });
    return;
  }
  try { process.kill(-child.pid, "SIGTERM"); }
  catch (error) { if (error.code !== "ESRCH") child.kill("SIGTERM"); }
}

export class WorkbenchChildExitError extends Error {
  constructor(command, exitCode) {
    super(`${command} failed with status ${exitCode}.`);
    this.name = "WorkbenchChildExitError";
    this.exitCode = exitCode;
  }
}

export default class WorkbenchBootstrapCommand {
  constructor({ output = process.stdout, errorOutput = process.stderr, environment = process.env } = {}) {
    this.output = output;
    this.errorOutput = errorOutput;
    this.environment = environment;
  }

  /** Environment variable by name; Windows names are case-insensitive, but copied env objects are not. */
  variable(name) {
    if (process.platform !== "win32") return this.environment[name];
    const key = Object.keys(this.environment).find(candidate => candidate.toLowerCase() === name.toLowerCase());
    return key === undefined ? undefined : this.environment[key];
  }

  environmentFor(overrides = {}) {
    const environment = { ...this.environment };
    for (const [name, value] of Object.entries(overrides)) {
      for (const key of Object.keys(environment)) {
        if (key === name || process.platform === "win32" && key.toLowerCase() === name.toLowerCase()) delete environment[key];
      }
      if (value !== undefined && value !== null) environment[name] = value;
    }
    return environment;
  }

  async findExecutable(command) {
    const names = process.platform === "win32" ? [`${command}.exe`] : [command];
    for (const directory of (this.variable("PATH") || "").split(path.delimiter).filter(Boolean)) {
      for (const name of names) {
        const candidate = path.resolve(directory, name);
        try {
          const stat = await fs.stat(candidate);
          if (stat.isFile()) return candidate;
        } catch (error) {
          if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        }
      }
    }
    return null;
  }

  async resolve(command) {
    if (process.platform === "win32" && command === "bash") return [await this.resolveBash()];
    if (!["npm", "pnpm"].includes(command)) return [command];
    const direct = await this.findExecutable(command);
    if (direct) return [direct];
    if (process.platform !== "win32") throw Object.assign(new Error(`${command} is unavailable on PATH.`), { code: "ENOENT" });
    const directories = [path.dirname(process.execPath), ...(this.variable("PATH") || "").split(path.delimiter)];
    for (const directory of directories) {
      if (!directory) continue;
      const executable = path.join(directory, `${command}.exe`);
      try {
        await fs.access(executable);
        return [executable];
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      // npm/pnpm's Windows cmd wrappers cannot safely forward arbitrary paths.
      // Invoke their installed Node entry instead of adding a command-shell layer.
      const entry = command === "npm" ? "npm/bin/npm-cli.js" : "pnpm/bin/pnpm.cjs";
      const script = path.join(directory, "node_modules", entry);
      try {
        await fs.access(script);
        return [process.execPath, script];
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    throw new Error(`Cannot locate ${command}'s executable or Node entry. Install ${command} and ensure it is on PATH.`);
  }

  /**
   * Windows bash that can run Workbench. Git for Windows usually puts only git on PATH, and the
   * bash.exe Windows does find is often WSL's launcher, which runs scripts inside Linux, or a busybox
   * applet (w64devkit), whose ash cannot parse bash.
   */
  async resolveBash() {
    const exists = async file => {
      try { await fs.access(file); return true; }
      catch (error) { if (error.code === "ENOENT") return false; throw error; }
    };
    const directories = (this.variable("PATH") || "").split(path.delimiter).filter(Boolean);
    const local = this.variable("LOCALAPPDATA");
    const launchers = [
      path.join(this.variable("SystemRoot") || "C:\\Windows", "System32"),
      ...(local ? [path.join(local, "Microsoft", "WindowsApps")] : []),
    ].map(directory => path.resolve(directory).toLowerCase());
    let sawLauncher = false;
    for (const directory of directories) {
      const bash = path.join(directory, "bash.exe");
      if (!await exists(bash)) continue;
      if (launchers.includes(path.resolve(directory).toLowerCase())) sawLauncher = true;
      else if (!await exists(path.join(directory, "busybox.exe"))) return bash;
    }
    // git.exe lives in Git\cmd, Git\bin or Git\mingw64\bin; Git Bash is always Git\bin\bash.exe.
    for (const directory of directories) {
      if (!await exists(path.join(directory, "git.exe"))) continue;
      const parent = path.dirname(directory);
      const root = path.basename(parent).toLowerCase() === "mingw64" ? path.dirname(parent) : parent;
      const bash = path.join(root, "bin", "bash.exe");
      if (await exists(bash)) return bash;
    }
    for (const base of [this.variable("ProgramFiles"), local && path.join(local, "Programs")]) {
      if (!base) continue;
      const bash = path.join(base, "Git", "bin", "bash.exe");
      if (await exists(bash)) return bash;
    }
    throw new Error(`Workbench needs Git Bash on Windows.${sawLauncher ? " The bash on PATH is WSL's, which cannot run Workbench." : ""} Install Git for Windows, then retry.`);
  }

  /** Cancelling a non-interactive run stops the child's whole process tree; wrappers like vp otherwise orphan their workers. */
  async run(command, args, { cwd, signal, onOutput, environment = {}, output = this.output, errorOutput = this.errorOutput, interactive = false } = {}) {
    signal?.throwIfAborted();
    const [executable, ...prefix] = await this.resolve(command);
    signal?.throwIfAborted();
    const tree = Boolean(signal) && !interactive;
    return await new Promise((resolve, reject) => {
      const child = spawn(executable, [...prefix, ...args], {
        cwd,
        env: this.environmentFor(environment),
        windowsHide: true,
        stdio: interactive ? "inherit" : ["ignore", "pipe", "pipe"],
        // A POSIX process group lets one signal reach every descendant.
        ...(tree ? { detached: process.platform !== "win32" } : { signal }),
      });
      let failure;
      let cancelled = false;
      const cancel = () => {
        cancelled = true;
        stopTree(child);
      };
      if (tree) signal.addEventListener("abort", cancel, { once: true });
      const relay = signal => { child.kill(signal); };
      const interrupt = () => relay("SIGINT");
      const terminate = () => relay("SIGTERM");
      const hangup = () => relay("SIGHUP");
      if (interactive) {
        process.on("SIGINT", interrupt);
        process.on("SIGTERM", terminate);
        process.on("SIGHUP", hangup);
      }
      child.on("error", error => { failure = error; });
      const forward = (stream, output) => {
        stream.on("data", bytes => {
          output.write(bytes);
          if (onOutput) {
            try { onOutput(bytes.toString()); }
            catch (error) { failure = error; child.kill(); }
          }
        });
      };
      if (!interactive) {
        forward(child.stdout, output);
        forward(child.stderr, errorOutput);
      }
      child.once("close", (code, exitSignal) => {
        if (interactive) {
          process.off("SIGINT", interrupt);
          process.off("SIGTERM", terminate);
          process.off("SIGHUP", hangup);
        }
        if (tree) signal.removeEventListener("abort", cancel);
        if (cancelled) {
          reject(Object.assign(new Error(`${command} was cancelled.`, { cause: signal.reason }), { name: "AbortError", code: "ABORT_ERR" }));
        } else if (failure?.code === "ENOENT") {
          reject(Object.assign(new Error(`Cannot start ${command}: executable not found. Install it and make it available on PATH, then retry.`, { cause: failure }), {
            code: "ENOENT",
          }));
        } else if (failure) reject(failure);
        else if (code === 0) resolve();
        else if (code !== null) reject(new WorkbenchChildExitError(command, code));
        else reject(Object.assign(new Error(`${command} failed with signal ${exitSignal ?? "unknown"}.`), { exitCode: 1 }));
      });
    });
  }
}
