/* Exports: none. Protect the memory breakdown line, stalled-sample marking, start-gated scheduling, event-loop block reporting, failure reporting and disposal. */
import assert from "node:assert/strict";
import { test } from "node:test";
import WorkbenchMemoryReporter from "./WorkbenchMemoryReporter";
import { stripTerminalStyle } from "../../../shared/process/terminal-style";

const MB = 1_048_576;

function fixture(readWorkerHeaps: () => Promise<Awaited<ReturnType<ConstructorParameters<typeof WorkbenchMemoryReporter>[0]["readWorkerHeaps"]>>>) {
  const logs: string[] = [];
  const warnings: string[] = [];
  let stopped = false;
  let scheduled = 0;
  type Io = { events: number; iterations: number; gcMs: number };
  const loop = { blocked: null as ((blockedMs: number, busyShare: number, io?: Io) => void) | null, maxDelays: [37, 4], stopped: false };
  const reporter = new WorkbenchMemoryReporter({
    readProcess: () => ({ rss: 1083 * MB, heapUsed: 366 * MB, heapTotal: 412 * MB, external: 41 * MB, arrayBuffers: 12 * MB }),
    readWorkerHeaps,
    readCaches: () => [{ name: "packs", bytes: 20 * MB, budget: 48 * MB }, { name: "blobs", bytes: 10 * MB, budget: 16 * MB }],
    readSystem: () => ({ free: 3.6 * 1024 * MB, total: 28 * 1024 * MB }),
    log: message => logs.push(message),
    warn: message => warnings.push(message),
    schedule: () => { scheduled += 1; return { stop: () => { stopped = true; } }; },
    catchStalls: () => ({ stop: () => undefined }),
    watchEventLoop: (onBlocked) => {
      loop.blocked = onBlocked;
      return { takeMaxDelayMs: () => loop.maxDelays.shift() ?? 0, stop: () => { loop.stopped = true; } };
    },
  });
  return { reporter, logs, warnings, loop, scheduled: () => scheduled, stopped: () => stopped };
}

test("one sample logs process and database worker memory in one line", async () => {
  const f = fixture(async () => ({
    writer: { used: 88 * MB, total: 120 * MB }, readers: [{ used: 61 * MB, total: 80 * MB }, { used: 12 * MB, total: 16 * MB }],
    search: { used: 70 * MB, total: 90 * MB },
  }));
  await f.reporter.tick();
  assert.equal(f.logs.length, 1);
  const line = plain(f.logs[0]!);
  for (const part of ["heap 366/412MB", "rss 1083MB", "external 41MB", "writer 88/120MB", "readers 61/80MB 12/16MB", "search 70/90MB", "system free 3.6/28GB", "caches 30MB of 64MB"]) {
    assert.ok(line.includes(part), `${part} missing from ${line}`);
  }
});

function plain(value: string) {
  return stripTerminalStyle(value);
}

test("a sample still pending at the next tick is marked instead of stacked", async () => {
  let reads = 0;
  let release!: () => void;
  const f = fixture(async () => {
    reads += 1;
    await new Promise<void>(resolve => { release = resolve; });
    return { writer: null, readers: [], search: null };
  });
  const first = f.reporter.tick();
  await f.reporter.tick();
  assert.equal(reads, 1);
  assert.deepEqual(f.logs.map(plain), [" MEM sample pending after 60.0s"]);
  release();
  await first;
  assert.equal(f.logs.length, 2);
});

test("started reporters warn on each long event-loop block and sample each interval's longest delay", async () => {
  const f = fixture(async () => ({ writer: null, readers: [], search: null }));
  assert.equal(f.loop.blocked, null);
  f.reporter.start();
  f.loop.blocked!(4_230, 0.97);
  assert.match(plain(f.warnings[0]!), /LOOP blocked 4\.2s .*busy 97%.*synchronous work/u);
  f.loop.blocked!(2_100, 0.04);
  assert.match(plain(f.warnings[1]!), /LOOP blocked 2\.1s .*busy 4%.*woke late/u, "a loop that only waited is not blamed on synchronous work");
  f.loop.blocked!(3_000, 1, { events: 4, iterations: 1, gcMs: 2_400 });
  assert.match(plain(f.warnings[2]!), /gc 2400ms: garbage collection held/u, "a block that was mostly collection names it, whatever frame it stalled");
  await f.reporter.tick();
  await f.reporter.tick();
  assert.ok(plain(f.logs[0]!).includes("loop max 37ms"));
  assert.ok(plain(f.logs[1]!).includes("loop max 4ms"));
  f.reporter.dispose();
  assert.equal(f.loop.stopped, true);
  f.loop.blocked!(2_000, 1);
  assert.equal(f.warnings.length, 3);
});

test("failed samples warn once each and disposal stops the schedule", async () => {
  const f = fixture(async () => { throw new Error("worker gone"); });
  // Sampling waits for its owner's start, so a stalled startup stays silent for the host watchdog.
  assert.equal(f.scheduled(), 0);
  f.reporter.start();
  f.reporter.start();
  assert.equal(f.scheduled(), 1);
  await f.reporter.tick();
  assert.equal(f.warnings.length, 1);
  assert.match(plain(f.warnings[0]!), /MEM sample failed\n MEM sample Error: worker gone/u);
  f.reporter.dispose();
  assert.equal(f.stopped(), true);
  await f.reporter.tick();
  assert.equal(f.warnings.length, 1);
});
