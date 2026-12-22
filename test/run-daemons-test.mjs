/*
 * No exports. Run the two-daemon networking scenario through the trusted daemon's live-test owner, so its isolated daemons
 * run outside the caller's sandbox.
 */
import { runLiveScenario } from "./run-live-scenario.mjs";

if (process.argv.slice(2).filter(value => value !== "--").length) {
  console.error("Run: pnpm test:daemons");
  process.exitCode = 1;
} else {
  runLiveScenario(["--", "test/scenarios/daemons.scenario.test.ts"]);
}
