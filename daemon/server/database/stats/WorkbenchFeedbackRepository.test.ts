/*
 * No exports. Tests protect feedback scope, cross-project authorship, windows, filters, ordering, paging, single-report reads, resolution,
 * archiving and their shared retention, thread-independent retention, and reads of reports filed after an id.
 */
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import databaseReleases from "workbench-shared/workbench/database/schema/releases";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import type { WorkbenchFeedbackRecord } from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema.ts";
import WorkbenchFeedbackRepository from "./WorkbenchFeedbackRepository.ts";

const day = 86_400_000;
const now = Date.UTC(2026, 9, 7, 12);
const threadId = WorkbenchThreadIdSchema.parse("thread");

function setup() {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  for (const projectId of [testProjectIds.project, testProjectIds.other]) {
    database.prepare("INSERT INTO workbench_projects (id) VALUES (?)").run(projectId);
  }
  database.prepare(`
    INSERT INTO workbench_threads (
      id, project_id, project_root, title, archived, pinned, snoozed,
      transcript_content_version, next_turn_index, created_at, updated_at, activity_at
    ) VALUES ('thread', ?, 'C:/project', 'fix stats header', 0, 0, 0, 0, 0, 1, 1, 1)
  `).run(testProjectIds.project);
  return { database, repository: new WorkbenchFeedbackRepository(database) };
}

const report = (overrides: Partial<WorkbenchFeedbackRecord> = {}): WorkbenchFeedbackRecord => ({
  category: "waste", channel: "wb", harness: "codex", model: "claude-opus-5-5", projectId: testProjectIds.project,
  reasoningEffort: "high", report: "diff printed lockfile churn", threadId, title: "Lockfile diff noise", ...overrides,
});

test("schema migration gives retained feedback a reload-compatible placeholder title", () => {
  const database = new Database(":memory:");
  try {
    database.pragma("foreign_keys = ON");
    installWorkbenchDatabaseSchema(database, { targetVersion: databaseReleases.threadGoals.version });
    database.prepare("INSERT INTO workbench_projects (id) VALUES (?)").run(testProjectIds.project);
    database.prepare("INSERT INTO workbench_harnesses (id) VALUES ('codex')").run();
    database.prepare(`
      INSERT INTO workbench_agent_feedback (
        project_id, harness_id, channel, category, report, created_at
      ) VALUES (?, 'codex', 'wb', 'bug', 'retained report', 1)
    `).run(testProjectIds.project);

    installWorkbenchDatabaseSchema(database);

    const migrated = database.prepare("SELECT title FROM workbench_agent_feedback").get() as { title: string };
    assert.equal(migrated.title, "Feedback report");
  } finally {
    database.close();
  }
});

test("one report reads by id exactly as the stats summary lists it, whatever its age, and not once retention removes it", () => {
  const { database, repository } = setup();
  try {
    const workbench = testProjectIds.project;
    const { id } = repository.record(report({ projectId: testProjectIds.other }), now - 400 * day);
    repository.record(report({ category: "bug" }), now - day);
    const listed = repository.summary(null, 0, now + day, workbench).items.find((item) => item.id === id);
    assert.deepEqual(repository.report(id, workbench), {
      archived: [], counts: [{ category: "waste", count: 1 }], items: [listed], ownership: [], resolved: [], total: 1, workbenchProjectId: workbench,
    });
    repository.setState([id], "archived", now - 8 * day);
    repository.expireClosed(now);
    assert.deepEqual(repository.report(id, workbench), {
      archived: [], counts: [], items: [], ownership: [], resolved: [], total: 0, workbenchProjectId: workbench,
    });
  } finally {
    database.close();
  }
});

test("stats summaries count only the selected projects and period, most important first", () => {
  const { database, repository } = setup();
  try {
    const project = (overrides: Partial<WorkbenchFeedbackRecord> = {}) => report({ channel: "project", ...overrides });
    repository.record(project({ model: "gpt-5.4-nano", reasoningEffort: "none" }), now - day);
    repository.record(project({ category: "confusion", model: "unlisted-model" }), now - 2 * day);
    repository.record(project(), now - 3 * day);
    repository.record(project({ projectId: testProjectIds.other }), now - day);
    repository.record(project(), now - 30 * day);

    const summary = repository.summary([testProjectIds.project], now - 7 * day, now + 1);
    assert.equal(summary.total, 3);
    assert.deepEqual(summary.counts, [{ category: "waste", count: 2 }, { category: "confusion", count: 1 }]);
    const importance = summary.items.map((item) => item.importance);
    assert.deepEqual(importance, [...importance].sort((left, right) => right - left));
    assert.equal(summary.items[0]?.model, "claude-opus-5-5");
    assert.equal(summary.items[0]?.title, "Lockfile diff noise");
    assert.equal(summary.items.find(({ model }) => model === "unlisted-model")?.scored, false);

    assert.equal(repository.summary(null, now - 7 * day, now + 1).total, 4);
    assert.equal(repository.summary([testProjectIds.project], now - 2 * day, now - day).total, 1);
  } finally {
    database.close();
  }
});

test("wb reports belong to the Workbench project whichever project filed them", () => {
  const { database, repository } = setup();
  try {
    repository.record(report({ projectId: testProjectIds.other }), now);
    repository.record(report({ channel: "project", projectId: testProjectIds.other }), now);
    const workbench = testProjectIds.project;
    assert.equal(repository.summary([workbench], 0, now + 1, workbench).total, 1);
    assert.equal(repository.summary([testProjectIds.other], 0, now + 1, workbench).items[0]?.channel, "project");
    assert.equal(repository.summary([testProjectIds.other], 0, now + 1, workbench).total, 1);
    assert.equal(repository.summary(null, 0, now + 1, workbench).total, 2);
    assert.equal(repository.summary(null, 0, now + 1, null).total, 1);
  } finally {
    database.close();
  }
});

test("project reports filed about another project read there and keep their authoring thread's project", () => {
  const { database, repository } = setup();
  try {
    repository.record(report({ channel: "project", projectId: testProjectIds.other }), now);
    const request = { category: null, channel: "project", page: 1, range: "all", sort: "newest" } as const;
    assert.equal(repository.read({ ...request, projectIds: [testProjectIds.project] }, now).rows.length, 0);
    const [row] = repository.read({ ...request, projectIds: [testProjectIds.other] }, now).rows;
    assert.deepEqual([row?.projectId, row?.threadProjectId], [testProjectIds.other, testProjectIds.project]);
  } finally {
    database.close();
  }
});

test("agent reads filter by channel and category and page within bounds", () => {
  const { database, repository } = setup();
  try {
    for (let index = 0; index < 25; index += 1) repository.record(report(), now - index * 60_000);
    repository.record(report({ channel: "project" }), now);
    repository.record(report({ category: "bug", projectId: testProjectIds.other }), now);
    const request = { category: "waste", channel: "wb", page: 1, projectIds: [testProjectIds.project], range: "7d", sort: "newest" } as const;
    const first = repository.read(request, now);
    assert.equal(first.pages, 2);
    assert.equal(first.rows.length, 20);
    assert.ok(first.rows.every((row) => row.channel === "wb" && row.category === "waste"));
    assert.equal(repository.read({ ...request, page: 2 }, now).rows.length, 5);
    assert.equal(repository.read({ ...request, page: 3 }, now).rows.length, 0);
    assert.equal(repository.read({ ...request, category: null, projectIds: null }, now).pages, 2);
    assert.equal(repository.read({ ...request, category: "bug", projectIds: null }, now).rows[0]?.projectId, testProjectIds.other);
  } finally {
    database.close();
  }
});

test("archived reports leave open reads without counting as resolved, move between closures, and reopen", () => {
  const { database, repository } = setup();
  try {
    const open = repository.record(report(), now).id;
    const archived = repository.record(report({ category: "bug" }), now).id;
    assert.equal(repository.setState([archived, 999], "archived", now - day), 1);
    assert.equal(repository.setState([archived], "archived", now), 0, "re-archiving keeps the first time");
    const summary = repository.summary(null, 0, now + 1, testProjectIds.project, now);
    assert.deepEqual(summary.items.map(({ id }) => id), [open]);
    assert.deepEqual(summary.resolved, [], "archiving is not resolving");
    assert.deepEqual(summary.archived.map(({ id, archivedAt, resolvedAt }) => [id, archivedAt, resolvedAt]), [[archived, now - day, null]]);
    const agentRows = repository.read({ category: null, channel: null, page: 1, projectIds: null, range: "all", sort: "newest" }, now).rows;
    assert.deepEqual(agentRows.map(({ id }) => id), [open]);

    assert.equal(repository.setState([archived], "resolved", now), 1);
    const moved = repository.summary(null, 0, now + 1, testProjectIds.project, now);
    assert.deepEqual([moved.archived, moved.resolved.map(({ id, archivedAt }) => [id, archivedAt])], [[], [[archived, null]]]);
    assert.equal(repository.setState([archived], "open", now), 1);
    assert.deepEqual(repository.summary(null, 0, now + 1, testProjectIds.project, now).items.map(({ id }) => id).sort(), [open, archived].sort());
    assert.equal(repository.setState([], "archived", now), 0);
  } finally {
    database.close();
  }
});

test("resolved reports leave the open summary and agent reads, list by latest resolution whatever the period, and reopen", () => {
  const { database, repository } = setup();
  try {
    const open = repository.record(report(), now - day).id;
    const old = repository.record(report({ category: "bug" }), now - 90 * day).id;
    const recent = repository.record(report(), now - 2 * day).id;
    assert.equal(repository.setState([old], "resolved", now - 3 * day), 1);
    assert.equal(repository.setState([recent, old], "resolved", now - day), 1, "re-resolving keeps the first resolution");

    const summary = repository.summary([testProjectIds.project], now - 7 * day, now + 1, testProjectIds.project, now);
    assert.deepEqual([summary.total, summary.items.map(({ id }) => id)], [1, [open]]);
    assert.deepEqual(summary.counts, [{ category: "waste", count: 1 }]);
    assert.deepEqual(summary.resolved.map(({ id, resolvedAt }) => [id, resolvedAt]), [[recent, now - day], [old, now - 3 * day]]);
    const agentRows = repository.read({ category: null, channel: null, page: 1, projectIds: null, range: "all", sort: "newest" }, now).rows;
    assert.deepEqual(agentRows.map(({ id }) => id), [open]);

    assert.equal(repository.setState([recent], "open", now), 1);
    const reopened = repository.summary([testProjectIds.project], now - 7 * day, now + 1, testProjectIds.project, now);
    assert.deepEqual(reopened.items.map(({ id, resolvedAt }) => [id, resolvedAt]).sort(), [[open, null], [recent, null]].sort());
    assert.deepEqual(reopened.resolved.map(({ id }) => id), [old]);
  } finally {
    database.close();
  }
});

test("resolved and archived reports disappear once they leave the retention window, and retention deletes them", () => {
  const { database, repository } = setup();
  try {
    const project = report({ channel: "project" });
    const kept = repository.record(project, now - 30 * day).id;
    const expired = repository.record(project, now - 30 * day).id;
    const archivedKept = repository.record(project, now - 30 * day).id;
    const archivedExpired = repository.record(project, now - 30 * day).id;
    const open = repository.record(project, now - 30 * day).id;
    repository.setState([kept], "resolved", now - 6 * day);
    repository.setState([expired], "resolved", now - 8 * day);
    repository.setState([archivedKept], "archived", now - 6 * day);
    repository.setState([archivedExpired], "archived", now - 8 * day);

    const summary = repository.summary(null, 0, now + 1, null, now);
    assert.deepEqual([summary.resolved.map(({ id }) => id), summary.archived.map(({ id }) => id)], [[kept], [archivedKept]]);
    assert.equal(repository.expireClosed(now), 2);
    assert.equal(repository.report(expired).total, 0);
    assert.equal(repository.report(archivedExpired).total, 0);
    assert.equal(repository.report(kept).items[0]?.resolvedAt, now - 6 * day);
    assert.equal(repository.report(archivedKept).items[0]?.archivedAt, now - 6 * day);
    assert.equal(repository.report(open).total, 1);
  } finally {
    database.close();
  }
});

test("feedback outlives its thread and rejects empty reports", () => {
  const { database, repository } = setup();
  try {
    repository.record(report(), now);
    database.prepare("DELETE FROM workbench_threads WHERE id = 'thread'").run();
    const [row] = repository.summary(null, 0, now + 1, testProjectIds.project).items;
    assert.equal(row?.threadId, null);
    assert.equal(row?.threadProjectId, null);
    assert.equal(row?.report, "diff printed lockfile churn");
    assert.throws(() => repository.record(report({ report: "" }), now), /CHECK/u);
  } finally {
    database.close();
  }
});

test("untriaged feedback sums one project's open reports that no thread here addresses, heaviest first", () => {
  const { database, repository } = setup();
  try {
    const open = repository.record(report({ channel: "project", category: "bug", title: "Crash" }), now).id;
    const light = repository.record(report({ channel: "project", category: "confusion", model: null, title: "Unclear" }), now).id;
    const addressedHere = repository.record(report({ channel: "project", title: "Being fixed" }), now).id;
    const addressedElsewhere = repository.record(report({ channel: "project", title: "Fixed on another daemon" }), now).id;
    const resolved = repository.record(report({ channel: "project" }), now).id;
    const archived = repository.record(report({ channel: "project" }), now).id;
    repository.setState([resolved], "resolved", now);
    repository.setState([archived], "archived", now);
    repository.record(report({ channel: "project", projectId: testProjectIds.other }), now);
    const wb = repository.record(report({ channel: "wb", title: "Tool noise" }), now).id;
    const insert = database.prepare(`
      INSERT INTO workbench_thread_addressed_feedback
        (thread_id, source_daemon_id, feedback_id, position, category, title, author, thread_label, report, created_at)
      VALUES ('thread', ?, ?, 0, 'bug', 'title', 'author', 'source', 'report', ?)
    `);
    insert.run("daemon-here", addressedHere, now);
    insert.run("daemon-there", addressedElsewhere, now);

    const project = repository.untriaged({ projectId: testProjectIds.project, channel: "project", daemonId: "daemon-here" });
    assert.deepEqual(project.reports.map(entry => entry.id).sort(), [open, light, addressedElsewhere].sort());
    assert.equal(project.count, 3);
    assert.ok(Math.abs(project.total - project.reports.reduce((sum, entry) => sum + entry.importance, 0)) < 1e-9);
    assert.ok(project.reports.every((entry, index, all) => index === 0 || all[index - 1]!.importance >= entry.importance));
    assert.equal(project.reports.find(entry => entry.id === open)?.title, "Crash");

    const any = repository.untriaged({ projectId: testProjectIds.project, channel: null, daemonId: null });
    assert.deepEqual(any.reports.map(entry => entry.id).sort(), [open, light, wb].sort(),
      "without a network identity every attachment is this daemon's");
  } finally {
    database.close();
  }
});

test("filed feedback reads one project's open reports after an id, oldest first, with the newest id as baseline", () => {
  const { database, repository } = setup();
  try {
    assert.deepEqual(repository.filedAfter({ projectId: testProjectIds.project, channel: null, afterId: null }), { latestId: null, reports: [] });
    const before = repository.record(report({ channel: "project" }), now).id;
    const baseline = repository.filedAfter({ projectId: testProjectIds.project, channel: null, afterId: null });
    assert.deepEqual(baseline, { latestId: before, reports: [] }, "a baseline read lists nothing");

    const first = repository.record(report({ channel: "project", category: "bug", title: "Crash" }), now).id;
    const closed = repository.record(report({ channel: "project" }), now).id;
    repository.setState([closed], "resolved", now);
    const elsewhere = repository.record(report({ channel: "project", projectId: testProjectIds.other }), now).id;
    const wb = repository.record(report({ channel: "wb" }), now).id;
    const second = repository.record(report({ channel: "project", title: "Later" }), now).id;

    const project = repository.filedAfter({ projectId: testProjectIds.project, channel: "project", afterId: before });
    assert.deepEqual(project.reports.map(entry => entry.id), [first, second]);
    assert.equal(project.latestId, second);
    assert.deepEqual(project.reports[0], {
      id: first, title: "Crash", category: "bug", channel: "project", importance: project.reports[0]!.importance, threadId,
    });

    const any = repository.filedAfter({ projectId: testProjectIds.project, channel: null, afterId: first });
    assert.deepEqual(any.reports.map(entry => entry.id), [wb, second]);
    assert.ok(![closed, elsewhere].some(id => any.reports.some(entry => entry.id === id)));
  } finally {
    database.close();
  }
});

test("stats summaries expose scoped compound ownership from addressed threads", () => {
  const { database, repository } = setup();
  try {
    const first = repository.record(report(), now).id;
    const old = repository.record(report(), now - 30 * day).id;
    const insert = database.prepare(`
      INSERT INTO workbench_thread_addressed_feedback
        (thread_id, source_daemon_id, feedback_id, position, category, title, author, thread_label, report, created_at)
      VALUES ('thread', ?, ?, ?, 'bug', 'title', 'author', 'source', 'report', ?)
    `);
    insert.run("daemon-a", first, 0, now);
    insert.run("daemon-b", first, 1, now);
    insert.run("daemon-a", old, 2, now - 30 * day);

    assert.deepEqual(repository.summary([testProjectIds.project], now - 7 * day, now + 1).ownership, [
      { daemonId: "daemon-a", id: first },
      { daemonId: "daemon-b", id: first },
    ]);
    assert.deepEqual(repository.summary([testProjectIds.other], now - 7 * day, now + 1).ownership, []);

    database.prepare("DELETE FROM workbench_thread_addressed_feedback WHERE thread_id = 'thread'").run();
    assert.deepEqual(repository.summary(null, 0, now + 1).ownership, []);
    insert.run("daemon-a", first, 0, now);
    database.prepare("DELETE FROM workbench_threads WHERE id = 'thread'").run();
    assert.deepEqual(repository.summary(null, 0, now + 1).ownership, []);
  } finally {
    database.close();
  }
});
