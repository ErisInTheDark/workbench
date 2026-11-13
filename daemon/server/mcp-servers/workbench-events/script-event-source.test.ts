/*
 * No production exports. Tests protect script events: scripts run as their subscriber on their interval, exit 0 stays quiet, and any
 * other exit or a failure to run fires with what it said.
 */
import assert from "node:assert/strict";
import test from "node:test";
import scriptEventSource from "./script-event-source";
import { createTestEventEnvironment, recordEventStream, settleEvents } from "./workbench-event-test-environment";

test("a script runs as its subscriber every interval; exit 0 is quiet and anything else, or failing to run, fires", async () => {
  const fixture = createTestEventEnvironment();
  const args = scriptEventSource.accept({ command: "node check-ci.mjs", every: "5m" }, { threadId: "t1" }, 0);
  assert.deepEqual(args, { command: "node check-ci.mjs", every: "5m", thread: "t1" });
  fixture.queueScript(async () => ({ exitCode: 0, output: "all green" }));
  fixture.queueScript(async () => ({ exitCode: 2, output: "build broke" }));
  fixture.queueScript(async () => { throw new Error("The sandbox refused the command."); });
  const stream = recordEventStream(scriptEventSource, args, fixture.environment);
  await settleEvents();
  assert.equal(stream.isActive(), true);
  assert.deepEqual(fixture.scriptRuns, [], "the first run waits one interval");
  for (let run = 0; run < 3; run += 1) {
    fixture.advance(5 * 60_000);
    await settleEvents();
  }
  assert.deepEqual(fixture.scriptRuns, Array(3).fill({ threadId: "t1", command: "node check-ci.mjs" }));
  assert.deepEqual(stream.events.map(event => event.data), [
    { exitCode: 2, output: "build broke" }, { exitCode: null, output: "The sandbox refused the command." },
  ]);
  stream.stop();
  await stream.done;
});

test("script intervals stay between 30 seconds and a day", () => {
  assert.throws(() => scriptEventSource.accept({ command: "true", every: "10s" }, { threadId: "t1" }, 0), /30s to 1d/u);
  assert.throws(() => scriptEventSource.accept({ command: "true", every: "2d" }, { threadId: "t1" }, 0), /30s to 1d/u);
});
