/*
 * Exports:
 * - wingetAvailable: whether `winget` runs on this Windows machine.
 * - describeWingetFailure: the reason a failed upgrade gives the user, from winget's output and the installer log it names.
 * - upgradeGitWithWinget: run winget's Git for Windows upgrade; rejects with a short, readable failure.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

const ERROR_LIMIT = 500;
// Default (not --silent) mode shows progress and lets Git's installer ask the user to close programs using Git and retry.
const UPGRADE_ARGS = [
  "upgrade", "--id", "Git.Git", "--exact", "--disable-interactivity",
  "--accept-source-agreements", "--accept-package-agreements",
];
const LOG_LINE = /^Installer log is available at:\s*(.+)$/u;
const BUSY_HEADER = "process(es) use Git for Windows";
const BUSY_PROCESS = /^(\S+\.exe) \(PID \d+\)$/u;

function run(args: readonly string[]) {
  return new Promise<string>((resolve, reject) => {
    execFile("winget", args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { output: `${stdout}\n${stderr}` }));
      else resolve(stdout);
    });
  });
}

/** winget redraws progress spinners with carriage returns; only plain lines carry meaning. */
function lines(output: string) {
  return output.split(/[\r\n]+/u).map(line => line.replace(/[^\x20-\x7e]/gu, "").trim())
    .filter(line => line && !/^[-\\|/ ]+$/u.test(line));
}

/** Git's installer lists the programs holding Git files open before it gives up. */
function busyPrograms(log: string) {
  const all = lines(log);
  const start = all.findIndex(line => line.includes(BUSY_HEADER));
  if (start < 0) return null;
  const counts = new Map<string, number>();
  for (const line of all.slice(start + 1)) {
    const name = BUSY_PROCESS.exec(line)?.[1];
    if (!name) break;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts.size ? [...counts].map(([name, count]) => count > 1 ? `${name} x${count}` : name).join(", ") : null;
}

export function describeWingetFailure(output: string, log: string | null) {
  const busy = log === null ? null : busyPrograms(log);
  if (busy) return `Close the programs using Git first (${busy}), then Retry.`;
  return lines(output).filter(line => !LOG_LINE.test(line)).at(-1) ?? "";
}

export async function wingetAvailable() {
  try {
    await run(["--version"]);
    return true;
  } catch {
    return false;
  }
}

export async function upgradeGitWithWinget() {
  try {
    await run(UPGRADE_ARGS);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { code?: number | string; output?: string };
    const output = failure.output ?? "";
    const logPath = lines(output).map(line => LOG_LINE.exec(line)?.[1]).find(path => path !== undefined);
    const log = logPath ? await readFile(logPath, "utf8").catch(() => null) : null;
    const code = typeof failure.code === "number" ? ` (0x${(failure.code >>> 0).toString(16).toUpperCase()})` : "";
    const reason = describeWingetFailure(output, log) || failure.message;
    throw new Error(`winget could not upgrade Git${code}: ${reason}`.slice(0, ERROR_LIMIT), { cause: error });
  }
}
