/*
 * No exports. Protect ordered capture, feedback refresh, claimed-root rename reads, account-limit history,
 * partial refresh, failures, tool prompt cost, and disposal.
 */
import assert from "node:assert/strict";
import { formatProcessLog } from "workbench-shared/process/process-log";
import test from "node:test";

import type {
  WorkbenchStatsReadRequest,
  WorkbenchStatsResponse,
  WorkbenchStatsSection,
  WorkbenchStatsSectionData,
} from "workbench-shared/workbench/stats/workbench-stats-contract";
import { EMPTY_WORKBENCH_STATS_SECTIONS } from "workbench-shared/workbench/stats/workbench-stats-conformance";
import type { WorkbenchFeedbackRecord } from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import type { WorkbenchStoredStatsSection } from "../database/stats/WorkbenchStatsRepository.ts";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import WorkbenchStatsController from "./WorkbenchStatsController.ts";
import type { WorkbenchClaimRenameScope } from "./WorkbenchClaimRenameController.ts";
import { ProjectIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchAccountLimits, WorkbenchRateLimitSnapshot } from "workbench-shared/workbench/provider/provider-account";

const unused = async (): Promise<never> => { throw new Error("Unexpected database operation"); };
/** No provider reports limits unless a test says so. */
const readLimits = async () => null;

const snapshot = (limitId: string): WorkbenchRateLimitSnapshot => ({
  limitId, limitName: null, extraCredits: null, extraUsage: false, capped: false, stale: false,
  windows: [{ key: "weekly", label: "Weekly", usedPercent: 25, durationMins: 10_080, resetsAt: 1_800_000_000_000, refill: null }],
});

function emptyStats(request: { section: WorkbenchStoredStatsSection }, generatedAt = 1): WorkbenchStatsResponse {
  return { ...EMPTY_WORKBENCH_STATS_SECTIONS[request.section], generatedAt };
}

function databasePorts() {
  return {
    readClaimStats: async () => ({ kind: "files" as const, page: 1, pages: 1, rows: [] }),
    readFeedback: async () => ({ page: 1, pages: 1, rows: [] }),
    readUntriagedFeedback: async () => ({ total: 0, count: 0, reports: [] }),
    readFiledFeedback: async () => ({ latestId: null, reports: [] }),
    setFeedbackState: async () => 0,
    recordFeedback: async () => 1,
    readStatsClaimedRoots: async () => [],
    recordTurnWork: async () => ({ cursor: 0, recorded: 0, done: true, firstLive: null }),
    repairStatsAttributions: async () => ({}),
  };
}

/** The first refined snapshot of one section, then stop observing. */
function settled<Section extends WorkbenchStatsSection>(
  controller: WorkbenchStatsController,
  request: WorkbenchStatsReadRequest & { section: Section },
) {
  return new Promise<WorkbenchStatsSectionData<Section>>((resolve, reject) => {
    const handle = controller.observe(request, (state) => {
      if (state.phase === "failed") {
        handle.release();
        reject(new Error(state.failure ?? "Statistics failed."));
      } else if (state.data && state.refinement !== "pending") {
        handle.release();
        assert.equal(state.data.section, request.section);
        resolve(state.data as WorkbenchStatsSectionData<Section>);
      }
    });
  });
}

test("reads walk rename history only for claimed roots from their earliest claim, and only UI reads tolerate failures", async () => {
  const projectId = ProjectIdSchema.parse("project");
  const renames = [{ projectId, rootId: "root", from: "old", to: "current" }];
  let fail = false;
  let disposed = false;
  let claimed = [{ projectId, rootId: "root", earliestClaimedDay: 86_400_000 }];
  const scopes: Array<readonly WorkbenchClaimRenameScope[]> = [];
  const claimedRequests: Array<{ projectIds: readonly string[] | null; range: string }> = [];
  const seen: Array<readonly object[] | undefined> = [];
  const controller = new WorkbenchStatsController({
    readLimits,
    renames: {
      read: async (requested) => {
        scopes.push(requested);
        return fail
          ? { renames: [], failures: [{ projectId, rootId: "root", message: "History unavailable." }] }
          : { renames: requested.length ? renames : [], failures: [] };
      },
      dispose: async () => { disposed = true; },
    },
    database: {
      ...databasePorts(),
      readStatsClaimedRoots: async (projectIds, range) => { claimedRequests.push({ projectIds, range }); return claimed; },
      readStats: async (request, _now, aliases) => { seen.push(aliases); return emptyStats(request); },
      readClaimStats: async (_request, _now, aliases) => { seen.push(aliases); return { kind: "files", page: 1, pages: 1, rows: [] }; },
      recordStatsClaimSnapshot: async () => undefined, recordStatsRateLimits: async () => undefined,
    },
  });
  const request = { projectIds: [projectId], range: "7d" as const, section: "claims" as const };
  const fileRequest = { projectId, range: "all" as const, file: null, page: 1 };
  try {
    await settled(controller, request);
    await controller.readClaims(fileRequest);
    assert.deepEqual(claimedRequests, [{ projectIds: [projectId], range: "7d" }, { projectIds: [projectId], range: "all" }]);
    assert.deepEqual(scopes[0], [{ projectId, rootId: "root", since: 86_400_000 }]);
    // Counts publish before history is known, then claims re-read with the aliases.
    assert.deepEqual(seen, [[], renames, renames]);
    claimed = [];
    await settled(controller, { ...request, projectIds: null });
    assert.deepEqual(scopes.at(-1), [], "unclaimed scopes must not walk any history");
    claimed = [{ projectId, rootId: "root", earliestClaimedDay: 0 }];
    fail = true;
    assert.deepEqual((await settled(controller, request)).historyFailures, ["History unavailable."]);
    const before = seen.length;
    await assert.rejects(controller.readClaims(fileRequest));
    assert.equal(seen.length, before);
    fail = false;
    assert.deepEqual((await settled(controller, request)).historyFailures, []);
  } finally { await controller.dispose(); }
  assert.equal(disposed, true);
});

test("the status section carries capture failures without reading SQLite stats", async () => {
  const controller = new WorkbenchStatsController({
    readLimits,
    database: {
      ...databasePorts(),
      readStats: unused,
      recordStatsClaimSnapshot: async () => undefined, recordStatsRateLimits: async () => undefined,
    },
  });
  try {
    controller.reportCaptureFailure("codex", "usage", new Error("lost"));
    assert.match((await settled(controller, { projectIds: null, range: "7d", section: "status" })).failures[0]?.message ?? "", /usage capture failed: lost/u);
  } finally { await controller.dispose(); }
});

test("a runs read records ended turns' work first, for observations and the CLI alike", async () => {
  const order: string[] = [];
  const controller = new WorkbenchStatsController({
    readLimits,
    database: {
      ...databasePorts(),
      recordTurnWork: async () => { order.push("record"); return { cursor: 0, recorded: 0, done: true, firstLive: null }; },
      readStats: async (request) => { order.push("read"); return emptyStats(request); },
      recordStatsClaimSnapshot: async () => undefined, recordStatsRateLimits: async () => undefined,
    },
  });
  try {
    await settled(controller, { projectIds: null, range: "7d", section: "runs" });
    await controller.readRuns({ projectIds: null, range: "7d" });
    assert.deepEqual(order, ["record", "read", "record", "read"]);
  } finally { await controller.dispose(); }
});

test("the tools section lists every catalogued tool with its prompt cost, and still counts calls without a catalogue", async () => {
  const calls = { ...EMPTY_WORKBENCH_STATS_SECTIONS.tools, tools: {
    bucketStarts: [10, 20], catalogue: null, threadCount: 2, threads: [],
    workbench: [
      { buckets: [3, 1], bucketThreads: [], calls: 4, docsTokens: 0, failed: 1, specTokens: null, threads: 2, tool: "rg" },
      { buckets: [0, 1], bucketThreads: [], calls: 1, docsTokens: 0, failed: 0, specTokens: null, threads: 1, tool: "retired_tool" },
    ],
  } };
  let catalogueFails = false;
  const logs: string[] = [];
  const controller = new WorkbenchStatsController({
    readLimits,
    database: {
      ...databasePorts(),
      readStats: async () => calls,
      recordStatsClaimSnapshot: async () => undefined, recordStatsRateLimits: async () => undefined,
    },
    log: entry => logs.push(formatProcessLog(entry)),
    toolCatalogue: {
      read: async () => {
        if (catalogueFails) throw new Error("mcp reloading");
        return {
          docsTokens: 30, specTokens: 150,
          tools: new Map([["rg", { docsTokens: 20, specTokens: 100 }], ["git_add", { docsTokens: 10, specTokens: 50 }]]),
        };
      },
    },
  });
  const request = { projectIds: null, range: "7d" as const, section: "tools" as const };
  try {
    const { tools } = await settled(controller, request);
    assert.deepEqual(tools.catalogue, { docsTokens: 30, specTokens: 150, tools: 2 });
    assert.deepEqual(tools.workbench.map(({ calls, specTokens, tool }) => [tool, calls, specTokens]), [
      ["rg", 4, 100], ["retired_tool", 1, null], ["git_add", 0, 50],
    ]);
    assert.deepEqual(tools.workbench.find(({ tool }) => tool === "git_add")?.buckets, [0, 0], "unused tools still chart an empty range");

    catalogueFails = true;
    const degraded = await settled(controller, request);
    await settled(controller, request);
    assert.equal(degraded.tools.catalogue, null);
    assert.deepEqual(degraded.tools.workbench.map(({ tool }) => tool), ["rg", "retired_tool"]);
    assert.equal(logs.filter((message) => message.includes("mcp reloading")).length, 1, "a repeated failure warns once");
  } finally { await controller.dispose(); }
});

test("recorded feedback refreshes open observations and failed writes reach the caller", async () => {
  let reads = 0;
  let fail = false;
  const controller = new WorkbenchStatsController({
    readLimits,
    database: {
      ...databasePorts(),
      readStats: async (request) => emptyStats(request, ++reads),
      recordFeedback: async () => {
        if (fail) throw new Error("disk full");
        return 7;
      },
      recordStatsClaimSnapshot: async () => undefined, recordStatsRateLimits: async () => undefined,
    },
  });
  const entry: WorkbenchFeedbackRecord = {
    category: "bug", channel: "wb", harness: "codex", model: null, projectId: testProjectIds.project,
    reasoningEffort: null, report: "broken", threadId: WorkbenchThreadIdSchema.parse("thread"), title: "Stats action fails",
  };
  try {
    const published: number[] = [];
    let initial!: () => void;
    let refreshed!: () => void;
    const ready = new Promise<void>((resolve) => { initial = resolve; });
    const refresh = new Promise<void>((resolve) => { refreshed = resolve; });
    const handle = controller.observe({ projectIds: null, range: "7d", section: "feedback" }, (state) => {
      if (state.data && state.refinement !== "pending") published.push(state.data.generatedAt);
      if (published.length === 1) initial();
      if (published.length === 2) refreshed();
    });
    await ready;
    assert.equal(await controller.recordFeedback(entry), 7);
    await refresh;
    assert.deepEqual(published, [1, 2]);
    handle.release();
    fail = true;
    await assert.rejects(controller.recordFeedback(entry), /disk full/u);
  } finally { await controller.dispose(); }
});

test("claim writes stay ordered and disposal flushes the queue", async () => {
  const writes: string[] = [];
  let releaseFirst!: () => void;
  const firstPending = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const controller = new WorkbenchStatsController({
    readLimits,
    database: {
      ...databasePorts(),
      readStats: async (request) => emptyStats(request),
      recordStatsClaimSnapshot: async (snapshot) => {
        if (snapshot.roots[0]?.paths[0] === "one") await firstPending;
        writes.push(snapshot.roots[0]?.paths[0] ?? "empty");
      },
      recordStatsRateLimits: async () => undefined,
    },
  });
  const snapshot = (path: string) => controller.observeClaimSnapshot({
    observedAt: 1,
    projectId: "project",
    roots: [{ paths: [path], rootId: "root" }],
    threadId: "thread",
  });
  snapshot("one");
  snapshot("two");
  const disposal = controller.dispose();
  assert.deepEqual(writes, []);
  releaseFirst();
  await disposal;
  assert.deepEqual(writes, ["one", "two"]);
});

test("a refresh waits for the shared limits read and reports why it failed, keeping what it recorded before", async () => {
  const observations: string[] = [];
  let offline = false;
  const controller: WorkbenchStatsController = new WorkbenchStatsController({
    // The shared read records successful reads itself; failures only come back as its fact.
    readLimits: async (harness) => {
      if (harness !== "codex") return null;
      if (offline) return { phase: "stale", failure: "offline", limits: null };
      const limits: WorkbenchAccountLimits = { sources: [{ rateLimits: snapshot("codex"), identity: null }], preferredLimitId: null, limitIdByModelProvider: null };
      controller.observeAccountLimits("codex", limits);
      return { phase: "current", failure: null, limits };
    },
    database: {
      ...databasePorts(),
      readStats: async (request) => emptyStats(request),
      recordStatsClaimSnapshot: async () => undefined,
      recordStatsRateLimits: async (observation) => {
        observations.push(`${observation.harness}:${observation.snapshots[0]?.windows.map(({ key }) => key).join(",")}`);
      },
    },
  });
  await controller.refreshRateLimits();
  assert.deepEqual(observations, ["codex:weekly"]);
  offline = true;
  await controller.refreshRateLimits();
  assert.deepEqual(observations, ["codex:weekly"]);
  const result = await settled(controller, { projectIds: null, range: "7d", section: "status" });
  assert.match(result.failures[0]?.message ?? "", /offline/u);
  await controller.dispose();
});

test("limits series are current only while the latest read reports their account on their source", async () => {
  const go = { fingerprint: "a".repeat(32), label: null };
  const old = { fingerprint: "c".repeat(32), label: null };
  const series = (key: string) => ({ account: { key, label: null }, harness: "opencode" as const, limitId: "opencode-go", limitName: null, confirmedAt: 1, current: false, samples: [] });
  const controller = new WorkbenchStatsController({
    readLimits,
    database: {
      ...databasePorts(),
      readStats: async (request) => request.section === "limits"
        ? { ...EMPTY_WORKBENCH_STATS_SECTIONS.limits, generatedAt: 1, rateLimits: [series(go.fingerprint), series(old.fingerprint)] }
        : emptyStats(request),
      recordStatsClaimSnapshot: async () => undefined,
      recordStatsRateLimits: async () => undefined,
    },
  });
  controller.observeAccountLimits("opencode", {
    sources: [{ rateLimits: snapshot("opencode-go"), identity: go }], preferredLimitId: null, limitIdByModelProvider: null,
  });
  const result = await settled(controller, { projectIds: null, range: "7d", section: "limits" });
  assert.deepEqual(result.rateLimits.map(({ account, current }) => [account?.key, current]), [[go.fingerprint, true], [old.fingerprint, false]]);
  await controller.dispose();
});

test("limits read from separate sources record each source under its own account", async () => {
  const recorded: Array<{ account: string | null; limitIds: string[] }> = [];
  const go = { fingerprint: "a".repeat(32), label: null };
  const commandCode = { fingerprint: "b".repeat(32), label: null };
  const limits: WorkbenchAccountLimits = {
    sources: [{ rateLimits: snapshot("opencode-go"), identity: go }, { rateLimits: snapshot("commandcode"), identity: commandCode }],
    preferredLimitId: "opencode-go",
    limitIdByModelProvider: null,
  };
  const controller = new WorkbenchStatsController({
    readLimits,
    database: {
      ...databasePorts(),
      readStats: async (request) => emptyStats(request),
      recordStatsClaimSnapshot: async () => undefined,
      recordStatsRateLimits: async (observation) => {
        recorded.push({ account: observation.account?.fingerprint ?? null, limitIds: observation.snapshots.map(({ limitId }) => limitId) });
      },
    },
  });
  controller.observeAccountLimits("opencode", limits);
  await controller.dispose();
  assert.deepEqual(recorded.sort((left, right) => String(left.account).localeCompare(String(right.account))), [
    { account: go.fingerprint, limitIds: ["opencode-go"] },
    { account: commandCode.fingerprint, limitIds: ["commandcode"] },
  ]);
});

test("observations publish while capture writes are still queued, then refresh once they land", async () => {
  let releaseWrite!: () => void;
  const writeBlocked = new Promise<void>((resolve) => { releaseWrite = resolve; });
  let reads = 0;
  const controller = new WorkbenchStatsController({
    readLimits,
    database: {
      ...databasePorts(),
      readStats: async (request) => emptyStats(request, ++reads),
      recordStatsClaimSnapshot: async () => { await writeBlocked; },
      recordStatsRateLimits: async () => undefined,
    },
  });
  controller.observeClaimSnapshot({ observedAt: 1, projectId: "project", roots: [{ paths: ["a"], rootId: "root" }], threadId: "t" });
  const published: number[] = [];
  let first!: () => void;
  let landed!: () => void;
  const claimsShown = new Promise<void>((resolve) => { first = resolve; });
  const refreshed = new Promise<void>((resolve) => { landed = resolve; });
  const handle = controller.observe({ projectIds: null, range: "7d", section: "claims" }, (state) => {
    if (state.data && state.refinement !== "pending") published.push(state.data.generatedAt);
    if (published.length === 1) first();
    if (published.length === 2) landed();
  });
  try {
    // Resolving at all proves the read did not wait behind the blocked claim write.
    await claimsShown;
    releaseWrite();
    await refreshed;
    assert.ok(published[1] > published[0], "the landed write must trigger a fresh read");
  } finally {
    handle.release();
    releaseWrite();
    await controller.dispose();
  }
});
