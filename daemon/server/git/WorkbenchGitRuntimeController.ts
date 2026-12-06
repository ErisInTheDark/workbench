/*
 * Exports:
 * - WorkbenchGitRuntimeControllerOptions: the platform plus injectable Git version probe, winget probe and upgrade run.
 * - default WorkbenchGitRuntimeController: own this machine's Git status for Settings and its pips: probe the installed
 *   version, and run the one winget upgrade on Windows.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import {
  GitVersion, type GitRuntimePlatform, type GitRuntimeStatus, type GitRuntimeUpgrade,
} from "workbench-shared/workbench/git/git-runtime";

const ERROR_LIMIT = 512;

export interface WorkbenchGitRuntimeControllerOptions {
  platform?: NodeJS.Platform;
  /** What `git version` prints. */
  probeGit(): Promise<string>;
  probeWinget(): Promise<boolean>;
  /** Runs the upgrade to completion; rejects with a readable failure. */
  runUpgrade(): Promise<void>;
  log: ProcessLogPort;
}

function bounded(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, ERROR_LIMIT);
}

function runtimePlatform(platform: NodeJS.Platform): GitRuntimePlatform {
  return platform === "win32" || platform === "darwin" ? platform : "linux";
}

export default class WorkbenchGitRuntimeController {
  private readonly platform: GitRuntimePlatform;
  private readonly listeners = new Set<() => void>();
  private status: GitRuntimeStatus | null = null;
  private upgrade: GitRuntimeUpgrade = null;
  private flight: Promise<void> | null = null;
  private disposed = false;

  constructor(private readonly options: WorkbenchGitRuntimeControllerOptions) {
    this.platform = runtimePlatform(options.platform ?? process.platform);
  }

  /** Null until the first probe answers, or while Git cannot be run at all (setup owns a missing Git). */
  read() { return this.status; }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Probes in the background; observers and Recheck probe again later. */
  start() {
    void this.recheck().catch((error: unknown) => {
      this.options.log({ source: "GIT", subject: "Git version check", status: "failed", error });
    });
  }

  /** Probes the installed Git again; an upgrade in flight keeps reporting until it settles. */
  async recheck(): Promise<GitRuntimeStatus> {
    if (this.flight) return this.require();
    this.upgrade = this.platform === "win32" && await this.options.probeWinget() ? "winget" : null;
    this.publish(await this.probe());
    return this.require();
  }

  /** Starts or joins the one upgrade and answers at once; the status reports it until winget exits. */
  async startUpgrade(): Promise<GitRuntimeStatus> {
    if (this.flight) return this.require();
    const current = this.status ?? await this.probe();
    if (current.state === "ready") return this.publish(current);
    if (current.state === "upgrading" || !this.upgrade) throw new Error("Workbench cannot upgrade Git on this machine.");
    this.publish({ state: "upgrading", version: current.version });
    // A reload leaves the installer running: stopping it halfway would be worse than a retired generation hearing back.
    this.flight = this.options.runUpgrade().then(async () => await this.probe()).then(status => {
      this.flight = null;
      this.publish(status);
    }, (error: unknown) => {
      this.flight = null;
      this.options.log({ source: "GIT", subject: "Git upgrade", status: "failed", error });
      this.publish({ state: "failed", version: current.version, platform: this.platform, upgrade: this.upgrade, error: bounded(error) });
    });
    return this.require();
  }

  dispose() {
    this.disposed = true;
    this.listeners.clear();
  }

  private async probe(): Promise<GitRuntimeStatus> {
    const version = GitVersion.parse(await this.options.probeGit());
    if (!version) throw new Error("git version printed no version.");
    return GitVersion.supported(version) ? { state: "ready", version }
      : { state: "outdated", version, platform: this.platform, upgrade: this.upgrade };
  }

  private publish(status: GitRuntimeStatus) {
    this.status = status;
    if (!this.disposed) for (const listener of this.listeners) listener();
    return status;
  }

  private require() {
    if (!this.status) throw new Error("This machine's Git has not been checked yet.");
    return this.status;
  }
}
