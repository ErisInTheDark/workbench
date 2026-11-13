/*
 * No exports. Run one exact scenario for explicit provider modes inside its parent-owned validation budget.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseThreadTestArguments } from "./thread-test-arguments.ts";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const values = process.argv.slice(2);
const file = values.pop();
const { providers, compaction } = parseThreadTestArguments(values);
if (file !== "test/scenarios/thread.scenario.test.ts") {
  throw new Error("The live provider runner accepts only an exact allowlisted scenario.");
}

process.env.WORKBENCH_THREAD_TEST_SELECTION = JSON.stringify(providers);
process.env.WORKBENCH_THREAD_TEST_COMPACTION = compaction;
const { default: runScenario } = await import("./scenario-runner.ts");
const result = await runScenario(projectRoot, file, { testTimeoutMs: null, fileTimeoutMs: 300_000 });
if (result.signal !== null) process.kill(process.pid, result.signal);
else process.exitCode = result.exitCode ?? 1;
