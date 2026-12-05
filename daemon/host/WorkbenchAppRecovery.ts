/*
 * Exports:
 * - RECOVERY_LAUNCH_LIMIT/RECOVERY_WINDOW_MS/RECOVERY_HEALTH_TIMEOUT_MS: relaunch cap, its window and the app health bound.
 * - WorkbenchAppRecoveryOptions: app publication, health, repair, launch, clock and log boundaries.
 * - default WorkbenchAppRecovery: relaunch the tray when the registered app's session ends without the app quitting.
 */
import type { WorkbenchServiceEndpoint } from "../../shared/http/workbench-service.ts";
import type { ProcessLogPort } from "../../shared/process/process-log.ts";

export const RECOVERY_LAUNCH_LIMIT = 3;
export const RECOVERY_WINDOW_MS = 10 * 60_000;
export const RECOVERY_HEALTH_TIMEOUT_MS = 5_000;

export interface WorkbenchAppRecoveryOptions {
  /** The app's control publication; a quitting app withdraws it before its session ends. */
  readPublication(): Promise<WorkbenchServiceEndpoint | null>;
  verify(endpoint: WorkbenchServiceEndpoint, signal: AbortSignal): Promise<void>;
  repairPending(): Promise<boolean>;
  /** Null where the host cannot start the tray, such as a Linux systemd session. */
  launch: (() => Promise<void>) | null;
  now?(): number;
  log: ProcessLogPort;
}

export default class WorkbenchAppRecovery {
  private readonly lifetime = new AbortController();
  private readonly launches: number[] = [];
  private checking: Promise<void> | null = null;
  private lostAgain = false;

  constructor(private readonly options: WorkbenchAppRecoveryOptions) {}

  /** The registered app's control session ended; decide whether it quit or vanished. */
  appSessionLost() {
    if (this.lifetime.signal.aborted) return;
    if (this.checking) {
      this.lostAgain = true;
      return;
    }
    this.checking = this.check().finally(() => { this.checking = null; });
  }

  /** Settles once no loss is being checked. */
  async idle() {
    await this.checking;
  }

  async close() {
    this.lifetime.abort(new Error("App recovery closed."));
    await this.checking;
  }

  private async check() {
    do {
      this.lostAgain = false;
      try { await this.recover(); }
      catch (error) {
        if (!this.lifetime.signal.aborted) {
          this.options.log({ source: "HOST", subject: "app recovery", status: "failed", error });
        }
      }
    } while (this.lostAgain && !this.lifetime.signal.aborted);
  }

  private async recover() {
    const endpoint = await this.options.readPublication();
    if (!endpoint || this.lifetime.signal.aborted) return;
    if (await this.options.repairPending()) {
      this.options.log({ source: "HOST", subject: "app recovery", status: "skipped", detail: "an installation repair is stopping the app" });
      return;
    }
    if (await this.reachable(endpoint) || this.lifetime.signal.aborted) return;
    if (!this.options.launch) {
      this.options.log({ source: "HOST", subject: "app recovery", status: "unavailable", detail: "this host cannot start the tray" });
      return;
    }
    const now = this.options.now?.() ?? Date.now();
    while (this.launches.length && now - this.launches[0]! >= RECOVERY_WINDOW_MS) this.launches.shift();
    if (this.launches.length >= RECOVERY_LAUNCH_LIMIT) {
      this.options.log({
        source: "HOST", subject: "app recovery", status: "skipped",
        detail: `gave up after ${RECOVERY_LAUNCH_LIMIT} relaunches within ${RECOVERY_WINDOW_MS / 60_000} minutes`,
      });
      return;
    }
    this.launches.push(now);
    this.options.log({ source: "HOST", subject: "app recovery", status: "started", detail: "relaunching the tray after the app vanished" });
    await this.options.launch();
  }

  private async reachable(endpoint: WorkbenchServiceEndpoint) {
    try {
      await this.options.verify(endpoint, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(RECOVERY_HEALTH_TIMEOUT_MS)]));
      return true;
    } catch { return false; }
  }
}
