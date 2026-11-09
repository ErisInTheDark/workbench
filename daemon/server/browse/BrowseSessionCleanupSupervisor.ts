/*
 * Exports:
 * - BrowseSessionCleanupSupervisorOptions: injected thread-activity reader and cleanup timing knobs.
 * - default BrowseSessionCleanupSupervisor: long-lived daemon owner for stale Browse session cleanup.
 */
import { logProcess } from "workbench-shared/process/process-log";

export interface BrowseSessionCleanupSupervisorOptions {
  cleanupStaleInactiveSessions: (options: {
    olderThanMs: number;
    readThreadActive: (threadId: string) => Promise<boolean | null>;
  }) => Promise<void>;
  inactiveCleanupMs?: number;
  intervalMs?: number;
  readThreadActive: (threadId: string) => Promise<boolean | null>;
}

const DEFAULT_BROWSE_SESSION_CLEANUP_POLL_MS = 3 * 60_000;
const DEFAULT_BROWSE_SESSION_INACTIVE_CLEANUP_MS = 30 * 60_000;

export default class BrowseSessionCleanupSupervisor {
  private inFlight = false;
  private readonly cleanupStaleInactiveSessions: BrowseSessionCleanupSupervisorOptions["cleanupStaleInactiveSessions"];
  private readonly inactiveCleanupMs: number;
  private readonly intervalMs: number;
  private readonly readThreadActive: (threadId: string) => Promise<boolean | null>;
  private timer: NodeJS.Timeout | null = null;

  constructor({
    cleanupStaleInactiveSessions,
    inactiveCleanupMs = DEFAULT_BROWSE_SESSION_INACTIVE_CLEANUP_MS,
    intervalMs = DEFAULT_BROWSE_SESSION_CLEANUP_POLL_MS,
    readThreadActive,
  }: BrowseSessionCleanupSupervisorOptions) {
    this.cleanupStaleInactiveSessions = cleanupStaleInactiveSessions;
    this.inactiveCleanupMs = inactiveCleanupMs;
    this.intervalMs = intervalMs;
    this.readThreadActive = readThreadActive;
  }

  dispose() {
    if (!this.timer) {
      return;
    }

    clearInterval(this.timer);
    this.timer = null;
  }

  async pollOnce() {
    if (this.inFlight) {
      return;
    }

    this.inFlight = true;
    try {
      await this.cleanupStaleInactiveSessions({
        olderThanMs: this.inactiveCleanupMs,
        readThreadActive: this.readThreadActive,
      });
    } finally {
      this.inFlight = false;
    }
  }

  start() {
    if (this.timer) {
      return;
    }

    const poll = () => void this.pollOnce().catch((error) => {
      logProcess({ source: "BROWSE", subject: "session cleanup", status: "failed", error });
    });
    this.timer = setInterval(poll, this.intervalMs);
    this.timer.unref?.();
    poll();
  }
}
