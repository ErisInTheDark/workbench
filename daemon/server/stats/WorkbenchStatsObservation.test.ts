/*
 * No exports. Protect staged claim publication, single-stage sections, coalesced and section-scoped invalidation, history reuse, and release of one stats observation.
 */
import assert from "node:assert/strict";
import { formatProcessLog } from "workbench-shared/process/process-log";
import test from "node:test";

import type { WorkbenchStatsResponse, WorkbenchStatsSection } from "workbench-shared/workbench/stats/workbench-stats-contract";
import type { WorkbenchClaimRenameRead } from "./WorkbenchClaimRenameController.ts";
import WorkbenchStatsObservation, { type WorkbenchStatsObservationState } from "./WorkbenchStatsObservation.ts";

const rename = { projectId: "project", rootId: "root", from: "old", to: "new" };

/** Hands each pushed item to exactly one `next()` caller, in order, buffering items nobody awaits yet. */
function channel<T>() {
  const items: T[] = [];
  const waiting: Array<(item: T) => void> = [];
  let consumed = 0;
  return {
    all: items,
    push(item: T) {
      items.push(item);
      const waiter = waiting.shift();
      if (!waiter) return;
      consumed += 1;
      waiter(item);
    },
    next(): Promise<T> {
      if (consumed < items.length) return Promise.resolve(items[consumed++]!);
      return new Promise<T>((resolve) => waiting.push(resolve));
    },
  };
}

function gate<T>() {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { open = resolve; });
  return { promise, open };
}

function harness(section: WorkbenchStatsSection = "claims") {
  const reads = channel<{ renames: number; release: () => void; signal: AbortSignal }>();
  const walks = channel<(history: WorkbenchClaimRenameRead) => void>();
  const states = channel<WorkbenchStatsObservationState>();
  const warnings: string[] = [];
  const observation = new WorkbenchStatsObservation({ projectIds: null, range: "7d", section }, {
    read: async (_request, history, signal) => {
      const opened = gate<void>();
      reads.push({ renames: history.renames.length, release: () => opened.open(), signal });
      // Like a read still queued for a database reader: an abort rejects it with the abort reason.
      await Promise.race([opened.promise, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))]);
      return { generatedAt: reads.all.length, claimHotspots: [] } as unknown as WorkbenchStatsResponse;
    },
    readRenames: async () => {
      const walked = gate<WorkbenchClaimRenameRead>();
      walks.push(walked.open);
      return await walked.promise;
    },
    log: entry => warnings.push(formatProcessLog(entry)),
  }, (state) => states.push(state));
  return { observation, reads, walks, states, warnings };
}

test("claim counts publish before rename history, then again with the merged aliases", async () => {
  const { observation, reads, walks, states } = harness();
  const countsRead = reads.next();
  observation.start();
  (await countsRead).release();
  const counts = await states.next();
  assert.deepEqual([counts.phase, counts.refinement], ["current", "pending"]);
  const walk = await walks.next();
  const claimsRead = reads.next();
  walk({ renames: [rename], failures: [] });
  const merged = await claimsRead;
  assert.equal(merged.renames, 1, "claims re-read with the walked aliases");
  const claims = states.next();
  merged.release();
  assert.equal((await claims).refinement, "current");
});

test("other sections publish once per read as refined and never walk rename history", async () => {
  const { observation, reads, walks, states } = harness("tools");
  const first = reads.next();
  observation.start();
  (await first).release();
  const published = await states.next();
  assert.deepEqual([published.phase, published.refinement], ["current", "current"]);
  await observation.settled;
  const again = reads.next();
  observation.invalidate("import");
  (await again).release();
  await observation.settled;
  assert.equal(walks.all.length, 0);
  assert.equal(states.all.length, 2);
});

test("invalidations during a read collapse into one follow-up that reuses known history", async () => {
  const { observation, reads, walks, states } = harness();
  const first = reads.next();
  observation.start();
  (await first).release();
  const walk = await walks.next();
  const settledClaims = states.next().then(() => states.next());
  walk({ renames: [], failures: [] });
  await settledClaims;
  await observation.settled;

  const inFlight = reads.next();
  observation.invalidate("activity");
  const busy = await inFlight;
  for (let burst = 0; burst < 5; burst += 1) observation.invalidate("activity");
  const followUp = reads.next();
  busy.release();
  (await followUp).release();
  await observation.settled;
  assert.equal(reads.all.length, 3, "five invalidations during one read cause exactly one follow-up");
  assert.equal(walks.all.length, 1, "activity invalidations never re-walk Git history");
});

test("a section rereads only for facts it shows", async () => {
  const cases = [
    { section: "limits", ignored: ["activity", "feedback", "status", "claims"], reread: ["limits", "import"] },
    { section: "usage", ignored: ["limits", "feedback", "status", "claims"], reread: ["activity", "import"] },
    { section: "status", ignored: ["activity", "limits", "feedback", "claims"], reread: ["status", "import"] },
  ] as const;
  for (const { section, ignored, reread } of cases) {
    const { observation, reads } = harness(section);
    const first = reads.next();
    observation.start();
    (await first).release();
    await observation.settled;
    // A read starts synchronously on invalidation, so an ignored fact shows here without waiting.
    for (const fact of ignored) observation.invalidate(fact);
    assert.equal(reads.all.length, 1, `${section} ignores ${ignored.join(", ")}`);
    for (const fact of reread) {
      const next = reads.next();
      observation.invalidate(fact);
      (await next).release();
      await observation.settled;
    }
    assert.equal(reads.all.length, 1 + reread.length, `${section} rereads for ${reread.join(", ")}`);
  }
});

test("released observations abandon their waiting read and stop reading and publishing, without reporting a failure", async () => {
  const { observation, reads, walks, states, warnings } = harness();
  const first = reads.next();
  observation.start();
  const pending = await first;
  observation.release();
  assert.equal(pending.signal.aborted, true, "a read still waiting for a database reader is dropped");
  await observation.settled;
  observation.invalidate("claims");
  await observation.settled;
  assert.deepEqual(states.all, []);
  assert.deepEqual(warnings, []);
  assert.equal(reads.all.length, 1);
  assert.equal(walks.all.length, 0);
});