/*
 * No exports. Daemon-run entry for the two-daemon networking scenario, outside any agent sandbox so its daemons' own
 * sandboxed shells can create their restricted tokens; fake model turns only.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const file = process.argv.slice(2).join(" ");
if (file !== "test/scenarios/daemons.scenario.test.ts") {
  throw new Error("The live daemons runner accepts only its exact allowlisted scenario.");
}

process.chdir(path.join(root, "daemon"));
const { default: runScenario } = await import("./scenario-runner.ts");
console.log("Two isolated daemons behind one app, with fake Codex turns.");
// Fifteen minutes for two installations and their scripted turns, with the remaining minute reserved for cleanup.
const result = await runScenario(root, file, { testTimeoutMs: 960_000, fileTimeoutMs: 960_000 });
if (result.signal !== null) process.kill(process.pid, result.signal);
else process.exitCode = result.exitCode ?? 1;
