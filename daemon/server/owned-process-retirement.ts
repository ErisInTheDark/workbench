/*
 * Exports:
 * - OwnedProcessRetirementOptions: platform, process-observation and tree-retirement ports.
 * - readLinuxProcessStartedAt: a Linux process's start time from its procfs stat lines.
 * - retireProcessTreeStartedBy: retire a recorded pid's tree only if that process started by the time it was recorded, so a
 *   reused pid survives.
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { promisify } from "node:util";
import { killProcessTreeAsync } from "./process-helpers";

export interface OwnedProcessRetirementOptions {
  platform?: NodeJS.Platform;
  readFile?: (path: string) => Promise<string>;
  /** Runs Windows PowerShell with a script, resolving its stdout. */
  runPowerShell?: (script: string) => Promise<string>;
  retireTree?: (pid: number) => Promise<void>;
}

/** Linux reports process start in clock ticks since boot; USER_HZ is fixed at 100 by the kernel ABI. */
const LINUX_USER_HZ = 100;
/** Linux boot time has whole-second resolution, so a computed start may trail the real one by up to a second. */
const PROCESS_START_CLOCK_SLACK_MS = 1_000;
const POWERSHELL_TIMEOUT_MS = 5_000;

const execFileAsync = promisify(execFile);

async function runWindowsPowerShell(script: string) {
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    timeout: POWERSHELL_TIMEOUT_MS, windowsHide: true,
  });
  return stdout;
}

/** When a process started, from its `/proc/<pid>/stat` and the host's `/proc/stat`; null when unreadable. */
export function readLinuxProcessStartedAt(stat: string, hostStat: string) {
  const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/u);
  // Field 22 (starttime) is the 20th field after the parenthesised comm.
  const ticks = Number(fields[19]);
  const bootSeconds = Number(/^btime\s+(\d+)$/mu.exec(hostStat)?.[1]);
  return Number.isFinite(ticks) && Number.isFinite(bootSeconds) ? (bootSeconds + ticks / LINUX_USER_HZ) * 1_000 : null;
}

async function readProcessStartedAt(pid: number, options: OwnedProcessRetirementOptions) {
  const platform = options.platform ?? process.platform;
  try {
    if (platform === "linux") {
      const readFile = options.readFile ?? (async (filePath: string) => await fs.readFile(filePath, "utf8"));
      return readLinuxProcessStartedAt(await readFile(`/proc/${pid}/stat`), await readFile("/proc/stat"));
    }
    if (platform !== "win32") return null;
    const output = await (options.runPowerShell ?? runWindowsPowerShell)(
      `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { [DateTimeOffset]::new($p.StartTime).ToUnixTimeMilliseconds() }`,
    );
    const startedAt = Number.parseInt(output.trim(), 10);
    return Number.isFinite(startedAt) ? startedAt : null;
  } catch {
    return null;
  }
}

/**
 * Retires `pid`'s tree only when its process started no later than `startedBy`, so a pid recorded by an owner that has
 * since died and been reused by an unrelated process is never killed. Resolves whether it retired anything.
 */
export async function retireProcessTreeStartedBy(pid: number, startedBy: number, options: OwnedProcessRetirementOptions = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  const startedAt = await readProcessStartedAt(pid, options);
  if (startedAt === null || startedAt > startedBy + PROCESS_START_CLOCK_SLACK_MS) return false;
  await (options.retireTree ?? (async (owned: number) => await killProcessTreeAsync(owned)))(pid);
  return true;
}
