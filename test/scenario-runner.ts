/*
 * Exports:
 * - default runScenario: run one scenario file alone within its budget, reporting as it goes and reading other threads' held paths
 *   through the caller's arc tree, as `pnpm test` does.
 */
import { spawn } from "node:child_process";

import WorkbenchArcTree from "../package/WorkbenchArcTree.mjs";
import WorkbenchTemporaryDirectory from "../shared/WorkbenchTemporaryDirectory";
import ProjectTestRunner from "./ProjectTestRunner";

export default async function runScenario(root: string, file: string, { fileTimeoutMs, testTimeoutMs }: {
  fileTimeoutMs: number;
  /** Null leaves tests unbounded inside the file budget. */
  testTimeoutMs: number | null;
}) {
  await using tree = await WorkbenchArcTree.load({ cwd: root, warn: console.log, explainUnclaimedDirt: true });
  const environment = await tree.nodeEnvironment({ directory: WorkbenchTemporaryDirectory.rootPath });
  return await new ProjectTestRunner(root, {
    environment, fileTimeoutMs, testConcurrency: 1, testTimeoutMs,
    // Scenarios report progress and retained diagnostics; unit suites keep the concise reporter.
    spawnProcess: (command, args, options) => spawn(command,
      args.map(arg => arg.startsWith("--test-reporter=") ? "--test-reporter=spec" : arg), options),
  }).run([file]);
}
