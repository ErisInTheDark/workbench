/*
 * No exports. Daemon-run entry for the installer sandbox scenario inside its parent-owned validation budget.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const file = process.argv.slice(2).join(" ");
if (file !== "test/install/InstallSandbox.scenario.test.ts") {
  throw new Error("The live install runner accepts only its exact allowlisted scenario.");
}

const { default: runScenario } = await import("./scenario-runner.ts");
console.log("Real npm package, clone, Vite+ dependency install and build in a sandboxed home; host actions pretend.");
// Dependency install and the frontend build dominate; the shared pnpm store keeps warm runs well inside budget.
const result = await runScenario(projectRoot, file, { testTimeoutMs: null, fileTimeoutMs: 660_000 });
if (result.signal !== null) process.kill(process.pid, result.signal);
else process.exitCode = result.exitCode ?? 1;
