/*
 * No production exports. Tests protect timing cadence, omission, failure reasons and unchanged command outcomes.
 */
import assert from "node:assert/strict";
import test from "node:test";

import WorkbenchAgentCommandLogger from "./WorkbenchAgentCommandLogger";
import { stripTerminalStyle } from "../../../shared/process/terminal-style";

test("logs repeated pending warnings and one successful completion", async () => {
  let now = 0;
  let callback = null as (() => void) | null;
  const lines: string[] = [];
  const logger = new WorkbenchAgentCommandLogger({
    cancel: () => { callback = null; },
    now: () => now,
    schedule: (next) => {
      callback = next;
      return 1 as never;
    },
    writeLine: (line) => { lines.push(stripTerminalStyle(line)); },
  });
  let finish: (value: string) => void = () => {};
  const operation = new Promise<string>((resolve) => { finish = resolve; });
  const completion = logger.run("wb git arc compare", new AbortController().signal, async () => await operation);

  now = 2_000;
  callback?.();
  now = 4_000;
  callback?.();
  finish("done");
  assert.equal(await completion, "done");
  assert.deepEqual(lines, [
    " CLI wb git arc compare pending after 2.0s",
    " CLI wb git arc compare pending after 4.0s",
    " CLI wb git arc compare ok in 4.0s (git: none)",
  ]);
  assert.equal(callback, null);
});

test("slow command lines carry their usage breakdown, fast ones do not", async () => {
  let now = 0;
  const lines: string[] = [];
  const logger = new WorkbenchAgentCommandLogger({
    cancel: () => {},
    now: () => now,
    schedule: () => 1 as never,
    track: (label, operation) => ({
      usage: { label, git: { runs: 412, runningMs: 95_100, queuedMs: 70_300 }, leaseMs: 12_900, snapshots: { count: 0, ms: 0 }, objects: { count: 0, ms: 0 }, spawns: {} },
      completion: operation(),
    }),
    writeLine: (line) => { lines.push(...stripTerminalStyle(line).split("\n")); },
  });

  await logger.run("wb git arc status", new AbortController().signal, async () => { now += 166_900; return "done"; });
  await logger.run("wb git arc compare", new AbortController().signal, async () => { now += 1_999; return "done"; });
  await assert.rejects(logger.run("wb git plan claims", new AbortController().signal, async () => {
    now += 2_000;
    throw new Error("drift");
  }), /drift/u);

  assert.deepEqual(lines, [
    " CLI wb git arc status ok in 166.9s (git: 412 runs, 95.1s running, 70.3s queued; lease 12.9s)",
    " CLI wb git arc compare ok in 2.0s",
    " CLI wb git plan claims error in 2.0s (git: 412 runs, 95.1s running, 70.3s queued; lease 12.9s)",
    " CLI wb git plan claims drift",
  ]);
});

test("omits pending warnings for every Long Wait while preserving completion logs", async () => {
  let scheduled = 0;
  const lines: string[] = [];
  const logger = new WorkbenchAgentCommandLogger({
    now: () => 4_000,
    schedule: () => {
      scheduled += 1;
      return scheduled as never;
    },
    writeLine: (line) => { lines.push(stripTerminalStyle(line)); },
  });

  await logger.run("wb git arc wait", new AbortController().signal, async () => "done");
  await logger.run("wb request user input wait", new AbortController().signal, async () => "answered");

  assert.equal(scheduled, 0);
  assert.deepEqual(lines, [
    " CLI wb git arc wait ok in 0ms",
    " CLI wb request user input wait ok in 0ms",
  ]);
});

test("quiet commands preserve results and failures without timing logs or timers", async () => {
  let scheduled = 0;
  const lines: string[] = [];
  const logger = new WorkbenchAgentCommandLogger({
    schedule: () => { scheduled += 1; return scheduled as never; },
    cancel: () => {},
    writeLine: (line) => { lines.push(line); },
  });
  for (const label of ["wb shell", "wb rg", "wb request user input", "wb subagent queue"]) {
    const signal = new AbortController().signal;
    const result = { done: true };
    assert.equal(await logger.run(label, signal, async () => result), result);
    const error = new Error("operation failed");
    await assert.rejects(logger.run(label, signal, async () => { throw error; }), caught => caught === error);
  }
  assert.equal(scheduled, 0);
  assert.deepEqual(lines, []);
});

test("reports failure reasons after error completions, never for cancellations, without leaking timers", async () => {
  const lines: string[] = [];
  let activeTimers = 0;
  const logger = new WorkbenchAgentCommandLogger({
    cancel: () => { activeTimers -= 1; },
    now: () => 0,
    schedule: () => {
      activeTimers += 1;
      return activeTimers as never;
    },
    writeLine: (line) => { lines.push(...stripTerminalStyle(line).split("\n")); },
  });

  const failed = Response.json({}, { status: 400 });
  assert.equal(await logger.run("wb git repo", new AbortController().signal, async () => failed, async (response) => response.ok ? null : "repo not found\n"), failed);
  await assert.rejects(logger.run("wb git repo", new AbortController().signal, async () => { throw new Error("remote unreachable"); }), /remote unreachable/u);
  assert.equal(await logger.run("wb git repo", new AbortController().signal, async () => failed, async () => { throw new Error("body unreadable"); }), failed);
  const cancellation = new AbortController();
  await assert.rejects(logger.run("wb git arc diff", cancellation.signal, async () => {
    cancellation.abort(new Error("cancelled"));
    throw cancellation.signal.reason;
  }), /cancelled/u);

  assert.deepEqual(lines, [
    " CLI wb git repo error in 0ms",
    " CLI wb git repo repo not found",
    " CLI wb git repo error in 0ms",
    " CLI wb git repo remote unreachable",
    " CLI wb git repo error in 0ms",
    " CLI wb git repo body unreadable",
    " CLI wb git arc diff cancelled in 0ms",
  ]);
  assert.equal(activeTimers, 0);
});

test("keeps internal reload re-entry out of terminal command logs", async () => {
  const lines: string[] = [];
  const cancellation = new AbortController();
  const logger = new WorkbenchAgentCommandLogger({
    schedule: () => 1 as never,
    writeLine: (line) => { lines.push(line); },
  });
  const reload = new Error("Workbench command generation was replaced.");
  Reflect.set(reload, Symbol.for("workbench.agentMcpRuntimeReloadInterruption.v1"), true);

  await assert.rejects(logger.run("wb request user input", cancellation.signal, async () => {
    cancellation.abort(reload);
    throw reload;
  }), /generation was replaced/u);
  assert.deepEqual(lines, []);

  const successfulRetirement = new AbortController();
  assert.equal(await logger.run("wb git arc wait", successfulRetirement.signal, async () => {
    successfulRetirement.abort(reload);
    return "started";
  }), "started");
  assert.match(lines[0] ?? "", /wb git arc wait.*ok/u);
});
