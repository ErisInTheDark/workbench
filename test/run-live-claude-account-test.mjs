/*
 * No exports. Daemon-run entry for the Claude account privacy scenario inside its parent-owned validation budget.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const file = process.argv.slice(2).join(" ");
if (file !== "daemon/server/providers/claude/claude-account-privacy.scenario.test.ts") {
  throw new Error("The live Claude account runner accepts only its exact allowlisted scenario.");
}

const { default: runScenario } = await import("./scenario-runner.ts");
console.log("Pinned Claude with the real login and real startup traffic; prompts reach a local stand-in, so no model turn runs.");
const result = await runScenario(projectRoot, file, { testTimeoutMs: null, fileTimeoutMs: 300_000 });
if (result.signal !== null) process.kill(process.pid, result.signal);
else process.exitCode = result.exitCode ?? 1;
