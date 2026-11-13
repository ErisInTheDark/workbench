/*
 * No exports. Run real database migration and core app checks outside normal discovery.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const file = "test/scenarios/lifecycle.scenario.test.ts";
const args = process.argv.slice(2).filter((value) => value !== "--");
if (args.length && (args.length !== 1 || args[0] !== file)) {
  console.error("Run: pnpm test:lifecycle");
  process.exitCode = 1;
} else {
  process.chdir(path.join(root, "daemon"));
  process.env.WORKBENCH_LIFECYCLE_TEST_FILE = file;
  const { default: runScenario } = await import("./scenario-runner.ts");
  console.log("Forward database migration and core app validation; no model turns.");
  // Twenty minutes for live-database validation, with the remaining minute reserved for cleanup.
  const result = await runScenario(root, file, { testTimeoutMs: 1_260_000, fileTimeoutMs: 1_260_000 });
  if (result.signal !== null) process.kill(process.pid, result.signal);
  else process.exitCode = result.exitCode ?? 1;
}
