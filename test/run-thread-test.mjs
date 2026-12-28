/*
 * No exports. Require explicit provider modes, then use the trusted daemon's isolated live-test owner; runs selecting
 * Antigravity instead run here, inside the caller's sandbox, since they run the real agy and must stay offline.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseThreadTestArguments } from "./thread-test-arguments.ts";
import { runLiveScenario } from "./run-live-scenario.mjs";

const SCENARIO = "test/scenarios/thread.scenario.test.ts";

let selection;
try {
  selection = parseThreadTestArguments(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

if (selection) {
  const args = [
    ...Object.entries(selection.providers).map(([provider, mode]) => `--${provider}=${mode}`),
    `--compaction=${selection.compaction}`,
  ];
  if (selection.providers.antigravity) {
    // The daemon's owner runs scenarios outside the caller's sandbox, which would give agy the internet. Scenario tooling
    // resolves the repository as the parent of its workspace cwd, as that owner runs it.
    const child = spawn(process.execPath, [
      "--disable-warning=ExperimentalWarning", "--import", "tsx",
      fileURLToPath(new URL("./run-live-provider-test.mjs", import.meta.url)), ...args, SCENARIO,
    ], { cwd: fileURLToPath(new URL(".", import.meta.url)), stdio: "inherit", windowsHide: true });
    child.once("error", error => {
      console.error(error);
      process.exitCode = 1;
    });
    child.once("exit", (code, signal) => {
      if (signal !== null) process.kill(process.pid, signal);
      else process.exitCode = code ?? 1;
    });
  } else runLiveScenario([...args, "--", SCENARIO]);
}
