/*
 * No production exports. Protect how shell audits page and merge commands across the places that hold them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { RemoteCommandAuditQuery, RemoteCommandAuditResult } from "workbench-shared/workbench/network/network-remote-calls";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import { readShellAudit, ShellAuditInputSchema, type ShellAuditSource } from "./shell-audit";

const threadId = WorkbenchThreadIdSchema.parse("child");

function source(key: string, durations: readonly number[], buckets: RemoteCommandAuditResult["buckets"] = []): ShellAuditSource & { seen: RemoteCommandAuditQuery[] } {
  const seen: RemoteCommandAuditQuery[] = [];
  return {
    key, label: key, seen,
    read: async query => {
      seen.push(query);
      const rows = query.view === "longest"
        ? durations.slice(query.offset, query.offset + query.limit).map(durationMs => ({ threadId, title: "child", command: `${key} ${durationMs}`, durationMs, createdAt: 1, state: "completed" }))
        : [];
      return { rows, buckets: query.view === "trend" ? buckets : [], expiredTurns: 1 };
    },
  };
}

test("longest pages merge every source slowest first, without repeating or skipping a command across pages", async () => {
  const sources = [source("here", [9, 5, 1]), source("far", [8, 7, 2])];
  const seen: number[] = [];
  let cursor: string | undefined;
  for (let pages = 0; pages < 5; pages += 1) {
    const page = await readShellAudit(ShellAuditInputSchema.parse({ scope: "subagents", limit: 2, ...cursor ? { cursor } : {} }), sources, { now: 100, zoneOffsetMs: 0 });
    seen.push(...page.rows.map(row => row.durationMs));
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  assert.deepEqual(seen, [9, 8, 7, 5, 2, 1]);
  assert.ok(sources.every(entry => entry.seen.every(query => query.until === 100)), "every page reads the first page's window");
});

test("a source that cannot answer is named while the others still page", async () => {
  const broken: ShellAuditSource = { key: "gone", label: "far-host", read: async () => { throw new Error("offline"); } };
  const page = await readShellAudit(ShellAuditInputSchema.parse({ limit: 5 }), [source("here", [3]), broken], { now: 1, zoneOffsetMs: 0 });
  assert.deepEqual(page.rows.map(row => row.durationMs), [3]);
  assert.deepEqual(page.notCovered, [{ label: "far-host", failure: "offline" }]);
  assert.equal(page.expiredTurns, 1);
  assert.equal(page.nextCursor, null);
});

test("trend buckets from different sources add up exactly, newest first", async () => {
  const sources = [
    source("here", [], [{ start: 20, count: 1, sumMs: 100, minMs: 100, maxMs: 100 }, { start: 10, count: 2, sumMs: 30, minMs: 10, maxMs: 20 }]),
    source("far", [], [{ start: 20, count: 3, sumMs: 30, minMs: 5, maxMs: 15 }]),
  ];
  const page = await readShellAudit(ShellAuditInputSchema.parse({ view: "trend", pattern: "pnpm test", limit: 1 }), sources, { now: 1, zoneOffsetMs: 0 });
  assert.deepEqual(page.buckets, [{ start: 20, count: 4, sumMs: 130, minMs: 5, maxMs: 100 }]);
  const next = await readShellAudit(ShellAuditInputSchema.parse({ view: "trend", pattern: "pnpm test", limit: 1, cursor: page.nextCursor! }), sources, { now: 1, zoneOffsetMs: 0 });
  assert.deepEqual(next.buckets.map(bucket => bucket.start), [10]);
  assert.equal(next.nextCursor, null);
});

test("a cursor only continues the audit it came from", async () => {
  const sources = [source("here", [3, 2, 1])];
  const first = await readShellAudit(ShellAuditInputSchema.parse({ limit: 1 }), sources, { now: 1, zoneOffsetMs: 0 });
  await assert.rejects(readShellAudit(ShellAuditInputSchema.parse({ limit: 1, pattern: "x", cursor: first.nextCursor! }), sources, { now: 1, zoneOffsetMs: 0 }), /other filters/);
});
