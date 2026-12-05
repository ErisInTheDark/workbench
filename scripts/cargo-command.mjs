/*
 * Exports:
 * - cargoJobs: the parallel cargo job count WORKBENCH_CARGO_JOBS configures, one when unset.
 * - runCargo: run one cargo command at below-normal priority with the configured job count.
 */
import os from "node:os";
import { runCommand } from "./run-command.mjs";

export function cargoJobs(environment = process.env) {
  const configured = environment.WORKBENCH_CARGO_JOBS?.trim();
  if (!configured) return 1;
  const jobs = Number(configured);
  if (!Number.isSafeInteger(jobs) || jobs < 1) {
    throw new Error(`WORKBENCH_CARGO_JOBS must be a positive integer, not ${JSON.stringify(configured)}.`);
  }
  return jobs;
}

export async function runCargo(args, { cwd } = {}) {
  const jobs = cargoJobs();
  // Compilers inherit this priority on every platform, so native builds yield to the running app.
  os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  await runCommand("cargo", [...args, "--jobs", String(jobs)], { cwd });
}
