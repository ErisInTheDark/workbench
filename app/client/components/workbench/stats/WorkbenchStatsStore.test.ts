/*
 * No production exports. Protect section leasing: one observation per distinct request, filter and price-mode relevance per section,
 * persisted window changes clearing the period, retention while reloading, and release.
 * Protect feedback report leasing: the narrowed feedback section on the thread's own folder, ready/deleted/failed states, and release.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { EMPTY_WORKBENCH_STATS_SECTIONS } from "workbench-shared/workbench/stats/workbench-stats-conformance";
import type WorkbenchWorkspaceClient from "../../../workbench/app/WorkbenchWorkspaceClient";
import { LogicalProjectIdSchema } from "workbench-shared/workbench/identity";
import {
  createFakeStatsWorkspace as fakeWorkspace, TEST_STATS_THREAD_LOCATION, testFeedbackItem, testFeedbackReportSection, testStatsInputs, testStatsScope,
} from "./stats-test-store";
import type { StatsProjectScope } from "./stats-project-scope";
import WorkbenchStatsStore from "./WorkbenchStatsStore";

function storeWith(workspace: WorkbenchWorkspaceClient, scope: StatsProjectScope = testStatsScope()) {
  const store = new WorkbenchStatsStore(workspace);
  store.setInputs(testStatsInputs({ scope }));
  return store;
}

const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve));

test("the whole-range overview and unnarrowed usage share one observation until a period is picked", () => {
  const { open, workspace } = fakeWorkspace();
  const store = storeWith(workspace);
  store.subscribeSection("overview", () => {});
  store.subscribeSection("usage", () => {});
  assert.equal(open.size, 1);
  store.getState().pickPeriod(1_000, false);
  assert.deepEqual([...open.values()].map(({ request }) => request.period), [null, { from: 1_000, to: 1_000 }]);
});

test("usage-only filters re-request usage but leave other sections' observations alone", () => {
  const { open, workspace } = fakeWorkspace();
  const store = storeWith(workspace);
  store.subscribeSection("tools", () => {});
  store.subscribeSection("usage", () => {});
  const tools = [...open.keys()].find((key) => key.includes("\"tools\""));
  store.getState().setProvider("claude");
  assert.ok(tools && open.has(tools), "the tools observation survives a provider filter");
  assert.equal([...open.values()].find(({ request }) => request.section === "usage")?.request.provider, "claude");
});

test("the price mode re-requests only the sections that carry cost", () => {
  const { open, workspace } = fakeWorkspace();
  const store = storeWith(workspace);
  for (const name of ["overview", "usage", "runs", "tools"] as const) store.subscribeSection(name, () => {});
  const tools = [...open.keys()].find((key) => key.includes("\"tools\""));
  const pricing = () => new Map([...open.values()].map(({ request }) => [request.section, request.pricing]));
  assert.deepEqual(pricing(), new Map([["usage", "api"], ["runs", "api"], ["tools", "subscription"]]));
  store.setInputs(testStatsInputs({ pricing: "subscription" }));
  assert.ok(tools && open.has(tools), "the tools observation survives a price mode change");
  assert.deepEqual(pricing(), new Map([["usage", "subscription"], ["runs", "subscription"], ["tools", "subscription"]]));
});

test("a window change from any tab clears the picked period and reads the new window", () => {
  const { open, workspace } = fakeWorkspace();
  const store = storeWith(workspace);
  store.subscribeSection("usage", () => {});
  store.getState().pickPeriod(1_000, false);
  store.setInputs(testStatsInputs({ range: "30d" }));
  assert.equal(store.getState().period, null);
  assert.deepEqual([...open.values()].map(({ request }) => [request.range, request.period]), [["30d", null]]);
});

test("workspace sections read one selected project on every machine while usage reads the whole selection", () => {
  const { open, workspace } = fakeWorkspace();
  const game = { kind: "logical" as const, projectId: LogicalProjectIdSchema.parse("112f7e1e-81b6-4c30-bdc0-f83475981001") };
  const bak = { kind: "logical" as const, projectId: LogicalProjectIdSchema.parse("112f7e1e-81b6-4c30-bdc0-f83475981002") };
  const store = storeWith(workspace, testStatsScope({
    labels: ["Game", "bak"], references: [game, bak],
    groups: [
      { id: game.projectId, label: "Game", project: null, references: [game] },
      { id: bak.projectId, label: "bak", project: null, references: [bak] },
    ],
  }));
  store.subscribeSection("claims", () => {});
  store.subscribeSection("usage", () => {});
  const projects = (section: string) => [...open.values()].find(({ request }) => request.section === section)?.projects;
  assert.deepEqual(projects("claims"), [game]);
  assert.deepEqual(projects("usage"), [game, bak]);
  store.getState().setWorkspaceProject(bak.projectId);
  assert.deepEqual(projects("claims"), [bak]);
  // "All projects" reads every project on every machine.
  store.getState().setMode("all");
  assert.equal(projects("usage"), null);
});

test("focusing a merged project row reads that logical project across machines", () => {
  const { open, workspace } = fakeWorkspace();
  const logical = "112f7e1e-81b6-4c30-bdc0-f83475981001";
  const store = storeWith(workspace, testStatsScope({ names: new Map([[logical, "Game"]]) }));
  store.subscribeSection("usage", () => {});
  store.getState().focusProject({ daemonId: "elsewhere", logicalProjectId: logical, projectId: "game" });
  assert.deepEqual(store.getState().focusedProject?.label, "Game");
  assert.deepEqual([...open.values()][0]?.projects, [{ kind: "logical", projectId: logical }]);
});

test("a section keeps showing its last data while a new request loads, then releases once nobody shows it", async () => {
  const { open, workspace } = fakeWorkspace();
  const store = storeWith(workspace);
  const stop = store.subscribeSection("feedback", () => {});
  const data = { ...EMPTY_WORKBENCH_STATS_SECTIONS.feedback, generatedAt: 5 };
  [...open.values()][0]!.publish(data);
  assert.deepEqual(store.getSectionSnapshot("feedback"), { data, failure: null, loading: false, refining: false });
  store.setInputs(testStatsInputs({ range: "30d" }));
  assert.deepEqual(store.getSectionSnapshot("feedback"), { data, failure: null, loading: true, refining: false });
  stop();
  await settle();
  assert.equal(open.size, 0);
});

test("a feedback report observes the narrowed feedback section on its thread's folder while leased", async () => {
  const { open, ownerReads, workspace } = fakeWorkspace(new Map([["thread-one", TEST_STATS_THREAD_LOCATION]]));
  const store = storeWith(workspace);
  const report = { feedbackId: 53, threadId: "thread-one" };
  const notified: string[] = [];
  const stopFirst = store.subscribeFeedbackReport(report, () => notified.push("first"));
  const stopSecond = store.subscribeFeedbackReport(report, () => notified.push("second"));
  assert.deepEqual(store.getFeedbackReportSnapshot(report), { status: "loading" });
  const [query] = [...open.values()];
  assert.equal(open.size, 1);
  assert.deepEqual(query!.projects, [{ kind: "location", location: TEST_STATS_THREAD_LOCATION }]);
  assert.equal(query!.request.section, "feedback");
  assert.equal(query!.request.feedbackId, 53);
  const item = testFeedbackItem();
  query!.publish(testFeedbackReportSection(item));
  // A report without its own machine is stored on its thread's.
  assert.deepEqual(store.getFeedbackReportSnapshot(report), {
    status: "ready", item, daemonId: TEST_STATS_THREAD_LOCATION.daemonId, workbenchProjectId: null,
  });
  assert.deepEqual(notified, ["first", "second"]);
  // Stats re-read after deletion; the narrowed answer then lacks the report.
  query!.publish(testFeedbackReportSection(null));
  assert.deepEqual(store.getFeedbackReportSnapshot(report), { status: "deleted" });
  // A remount re-leases before release settles, so it keeps its observations; the last release closes both.
  stopFirst();
  stopSecond();
  const stopRemount = store.subscribeFeedbackReport(report, () => {});
  await settle();
  assert.equal(open.size, 1);
  stopRemount();
  await settle();
  assert.equal(open.size, 0);
  assert.equal(ownerReads.size, 0);
});

test("a feedback report fails visibly when its thread or its section cannot be read", () => {
  const { open, workspace } = fakeWorkspace(new Map([["thread-one", TEST_STATS_THREAD_LOCATION]]));
  const store = storeWith(workspace);
  const unknown = { feedbackId: 53, threadId: "thread-gone" };
  const unreadable = { feedbackId: 53, threadId: "thread-one" };
  store.subscribeFeedbackReport(unknown, () => {});
  store.subscribeFeedbackReport(unreadable, () => {});
  [...open.values()][0]!.fail("Statistics are unavailable.");
  assert.deepEqual(store.getFeedbackReportSnapshot(unknown), { status: "failed", failure: "Unknown thread." });
  assert.deepEqual(store.getFeedbackReportSnapshot(unreadable), { status: "failed", failure: "Statistics are unavailable." });
});
