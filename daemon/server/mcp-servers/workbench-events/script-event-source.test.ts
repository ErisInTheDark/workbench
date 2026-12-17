/*
 * No production exports. Tests protect script events: scripts run as their subscriber on a fixed schedule, exit 0 stays quiet, any
 * other exit or a failure to run fires with what it said, and a run reaching its timeout is stopped and fires as timed out.
 */
import assert from "node:assert/strict";
import test from "node:test";
import scriptEventSource from "./script-event-source";
import { createTestEventEnvironment, recordEventStream, settleEvents } from "./workbench-event-test-environment";

const MINUTE = 60_000;

test("a script runs as its subscriber every interval; exit 0 is quiet and anything else, or failing to run, fires", async () => {
  const fixture = createTestEventEnvironment();
  const args = scriptEventSource.accept({ command: "node check-ci.mjs", every: "5m" }, { threadId: "t1" }, 0);
  assert.deepEqual(args, { command: "node check-ci.mjs", every: "5m", thread: "t1" }, "no default timeout is stored");
  fixture.queueScript(async () => ({ exitCode: 0, output: "all green" }));
  fixture.queueScript(async () => ({ exitCode: 2, output: "build broke" }));
  fixture.queueScript(async () => { throw new Error("The sandbox refused the command."); });
  const stream = recordEventStream(scriptEventSource, args, fixture.environment);
  await settleEvents();
  assert.equal(stream.isActive(), true);
  assert.deepEqual(fixture.scriptRuns, [], "the first run waits one interval");
  for (let run = 0; run < 3; run += 1) {
    fixture.advance(5 * MINUTE);
    await settleEvents();
  }
  assert.deepEqual(fixture.scriptRuns, Array(3).fill({ threadId: "t1", command: "node check-ci.mjs" }));
  assert.deepEqual(stream.events.map(event => event.data), [
    { exitCode: 2, output: "build broke" }, { exitCode: null, output: "The sandbox refused the command." },
  ]);
  stream.stop();
  await stream.done;
});

test("runs keep their schedule: the next run waits the interval minus how long the last one took", async () => {
  const fixture = createTestEventEnvironment();
  const args = scriptEventSource.accept({ command: "node slow.mjs", every: "5m", timeout: "4m" }, { threadId: "t1" }, 0);
  fixture.queueScript(async signal => {
    await fixture.environment.wait(2 * MINUTE, signal);
    return { exitCode: 0, output: "" };
  });
  const stream = recordEventStream(scriptEventSource, args, fixture.environment);
  await settleEvents();
  fixture.advance(5 * MINUTE);
  await settleEvents();
  fixture.advance(2 * MINUTE);
  await settleEvents();
  assert.deepEqual(fixture.pendingDelays(), [3 * MINUTE]);
  stream.stop();
  await stream.done;
});

test("a run may outlast its interval, and the next one then starts as soon as it ends", async () => {
  const fixture = createTestEventEnvironment();
  const args = scriptEventSource.accept({ command: "node slow.mjs", every: "5m", timeout: "12m" }, { threadId: "t1" }, 0);
  fixture.queueScript(async signal => {
    await fixture.environment.wait(7 * MINUTE, signal);
    return { exitCode: 0, output: "" };
  });
  fixture.queueScript(async () => ({ exitCode: 0, output: "" }));
  const stream = recordEventStream(scriptEventSource, args, fixture.environment);
  await settleEvents();
  fixture.advance(5 * MINUTE);
  await settleEvents();
  fixture.advance(7 * MINUTE);
  await settleEvents();
  assert.equal(fixture.scriptRuns.length, 2);
  assert.equal(stream.events.length, 0);
  stream.stop();
  await stream.done;
});

test("a run reaching its timeout is stopped and fires as timed out with what it printed", async () => {
  const fixture = createTestEventEnvironment();
  const args = scriptEventSource.accept({ command: "node oracle.mjs", every: "5m", timeout: "2m" }, { threadId: "t1" }, 0);
  fixture.queueScript(signal => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve({ exitCode: null, output: "half done" }), { once: true });
  }));
  const stream = recordEventStream(scriptEventSource, args, fixture.environment);
  await settleEvents();
  fixture.advance(5 * MINUTE);
  await settleEvents();
  assert.equal(stream.events.length, 0, "still running before its timeout");
  fixture.advance(2 * MINUTE);
  await settleEvents();
  assert.deepEqual(stream.events.map(event => event.data), [
    { exitCode: null, timedOut: true, output: "Timed out after 2m and was stopped.\nhalf done" },
  ]);
  assert.deepEqual(fixture.pendingDelays(), [3 * MINUTE], "the schedule holds after a timeout");
  stream.stop();
  await stream.done;
});

test("script intervals stay between 30 seconds and a day, and timeouts between 10 seconds and a day", () => {
  assert.throws(() => scriptEventSource.accept({ command: "true", every: "10s" }, { threadId: "t1" }, 0), /30s to 1d/u);
  assert.throws(() => scriptEventSource.accept({ command: "true", every: "2d" }, { threadId: "t1" }, 0), /30s to 1d/u);
  assert.throws(() => scriptEventSource.accept({ command: "true", every: "5m", timeout: "5s" }, { threadId: "t1" }, 0), /10s to 1d/u);
  assert.throws(() => scriptEventSource.accept({ command: "true", every: "5m", timeout: "2d" }, { threadId: "t1" }, 0), /10s to 1d/u);
  assert.deepEqual(
    scriptEventSource.accept({ command: "true", every: "5m", timeout: "1h" }, { threadId: "t1" }, 0),
    { command: "true", every: "5m", timeout: "1h", thread: "t1" },
  );
});
