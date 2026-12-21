/*
 * No production exports. Protect the waiting questionnaire's source facts without transcript bodies, reaction questions included, and
 * the release that moved answered questionnaires out of this store.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchTranscriptIdentityRepository from "../transcript/WorkbenchTranscriptIdentityRepository";
import WorkbenchThreadStateQuestionnaireRepository from "./WorkbenchThreadStateQuestionnaireRepository";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import releases from "workbench-shared/workbench/database/schema/releases";
import { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";
import { buildWorkbenchQuestionnaireRequest } from "workbench-shared/workbench/thread/thread-questionnaire-request";
import type { WorkbenchDurableQuestionnaire } from "workbench-shared/workbench/thread/thread-state";

const fixtureIdentityValues = {
  NativeThreadId: {
    "thread": fixtureIdentitySchemas.NativeThreadIdSchema.parse("thread"),
  },
  NativeTurnId: {
    "turn": fixtureIdentitySchemas.NativeTurnIdSchema.parse("turn"),
  },
  ProjectId: {
    "project": testProjectIds.project,
  },
};

function fixture(targetVersion?: number) {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database, targetVersion === undefined ? {} : { targetVersion });
  const identities = new WorkbenchThreadIdentityRepository(database);
  const { threadId } = identities.observe({
    native: { harness: "codex", nativeLocation: "C:/project", nativeThreadId: fixtureIdentityValues.NativeThreadId["thread"] },
    projectId: fixtureIdentityValues.ProjectId["project"], projectRoot: "C:/project", title: "thread", createdAt: 1, updatedAt: 1, activityAt: 1,
  });
  const { turnId } = identities.observeTurn({
    kind: "turn", threadId, turnId: fixtureIdentityValues.NativeTurnId.turn, nativeTurnId: fixtureIdentityValues.NativeTurnId["turn"], nativeThreadId: fixtureIdentityValues.NativeThreadId["thread"],
    nativeLocation: "C:/project", harnessId: "codex", state: "inProgress",
    createdAt: 1, startedAt: 1, endedAt: null, durationMs: null,
  });
  const { itemId } = new WorkbenchTranscriptIdentityRepository(database).admit({
    threadId, sources: [],
  });
  database.prepare(`
    INSERT INTO workbench_thread_states(thread_id, thread_kind, title, activity_at, provider_observed)
    VALUES (?, 'topLevel', 'thread', 1, 1)
  `).run(threadId);
  const request = {
    id: "request", title: "choose", summary: "", submitLabel: "submit",
    questions: ["first", "second"].map((id) => ({
      id, header: "", question: id, allowOther: true, isSecret: false,
      options: [{ label: "second", description: "" }, { label: "first", description: "" }],
    })),
  };
  const pending: WorkbenchDurableQuestionnaire = { itemId, turnId, requestKey: "pending", request };
  return { database, threadId, turnId, pending, repository: new WorkbenchThreadStateQuestionnaireRepository(database) };
}

test("the waiting questionnaire keeps its anchors and ordering without materialised items, and clears", () => {
  const { database, threadId, pending, repository } = fixture();
  try {
    assert.equal(repository.read(threadId), null);
    repository.replace(threadId, pending);
    assert.deepEqual(repository.read(threadId), pending);
    assert.deepEqual(database.prepare("SELECT id FROM thread_items").all(), []);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
    repository.replace(threadId, null);
    assert.equal(repository.read(threadId), null);
  } finally {
    database.close();
  }
});

test("a waiting reaction question reads back as one beside an ordinary question", () => {
  const { database, threadId, pending, repository } = fixture();
  try {
    const request = buildWorkbenchQuestionnaireRequest({ id: "request", questions: [
      { question: "Is the plan right?", options: null, reaction: true },
      { question: "Which one?", options: [{ label: "first", description: "" }] },
    ], waiting: true });
    repository.replace(threadId, { ...pending, request });
    assert.deepEqual(repository.read(threadId), { ...pending, request });
  } finally {
    database.close();
  }
});

const TOWER ="8f1d4c52-6a0e-4d3b-9b7e-2c5f0a1e9d34";
const SUBJECTS: readonly WorkbenchPermissionSubject[] = [
  {
    kind: "mcpTool", server: "pd-connect", tool: "google_drive-trash-file", title: null, description: "Move a file to the **trash**.",
    callArguments: "{\"fileId\":\"1\"}",
  },
  { kind: "mcpAuthorization", server: "eris", host: "accounts.example.test", url: "https://accounts.example.test/auth?state=one-time" },
  { kind: "mcpConnection", server: "scratch", url: "http://127.0.0.1:4100/mcp" },
  { kind: "mcpRegistration", server: "sim", commandLine: "node \"tools/sim server.mjs\"", scope: "global" },
  { kind: "mcpSubscription", server: "discord", event: "message.mention", description: "Pings", arguments: "{\"channel\":\"1\"}", maxPerHour: 3 },
  { kind: "network", target: { kind: "feedback", daemonId: fixtureIdentitySchemas.DaemonIdSchema.parse(TOWER), hostname: "tower", projectId: null, rootPath: null } },
];

test("every permission subject keeps its whole context while waiting, and leaves with its questionnaire", () => {
  const { database, threadId, pending, repository } = fixture();
  try {
    for (const permission of SUBJECTS) {
      const asked = { ...pending, request: { ...pending.request, permission } };
      repository.replace(threadId, asked);
      assert.deepEqual(repository.read(threadId), asked, permission.kind);
      repository.replace(threadId, null);
      assert.deepEqual(database.prepare("SELECT * FROM workbench_thread_questionnaire_permissions").all(), [], permission.kind);
    }
  } finally {
    database.close();
  }
});

test("upgrading moves every kind's stored context into the permission table, unchanged when read", () => {
  const { database, threadId, turnId } = fixture(releases.mcpEvents.version - 1);
  try {
    const questionnaire = database.prepare(`
      INSERT INTO workbench_thread_questionnaires(id, thread_id, state, turn_id, request_key, request_id, title, summary, submit_label, resolved_at, history_index)
      VALUES (?, '${threadId}', 'answered', '${turnId}', ?, 'r', 'title', '', 'Submit', 1, ?)
    `);
    const target = { kind: "feedback", daemonId: TOWER, hostname: "tower", projectId: null, rootPath: null };
    const rows = [
      ["tool", "INSERT INTO workbench_thread_questionnaire_mcp_tools VALUES ('tool', 'docs', 'search', NULL, 'Find pages.')"],
      ["link", "INSERT INTO workbench_thread_questionnaire_mcp_authorizations VALUES ('link', 'eris', 'accounts.example.test', NULL)"],
      ["connect", "INSERT INTO workbench_thread_questionnaire_mcp_connections VALUES ('connect', 'scratch', 'http://127.0.0.1:4100/mcp')"],
      ["register", "INSERT INTO workbench_thread_questionnaire_mcp_registrations VALUES ('register', 'sim', 'sim-bin', 'project')"],
      ["network", `INSERT INTO workbench_thread_questionnaire_network_access VALUES ('network', '${JSON.stringify(target)}')`],
    ] as const;
    rows.forEach(([id, insert], index) => {
      questionnaire.run(id, id, index);
      database.prepare(insert).run();
    });
    installWorkbenchDatabaseSchema(database, { targetVersion: releases.threadQuestionnaireReactionDrop.version });
    const subjects = Object.fromEntries((database.prepare("SELECT * FROM workbench_thread_questionnaire_permissions").all() as { questionnaire_id: string; subject: string }[])
      .map(row => [row.questionnaire_id, WorkbenchPermissionSubject.read(row.subject)]));
    assert.deepEqual(subjects, {
      tool: { kind: "mcpTool", server: "docs", tool: "search", title: null, description: "Find pages." },
      link: { kind: "mcpAuthorization", server: "eris", host: "accounts.example.test" },
      connect: { kind: "mcpConnection", server: "scratch", url: "http://127.0.0.1:4100/mcp" },
      register: { kind: "mcpRegistration", server: "sim", commandLine: "sim-bin", scope: "project" },
      network: { kind: "network", target },
    });
    assert.equal(database.prepare("SELECT name FROM sqlite_schema WHERE name = 'workbench_thread_questionnaire_mcp_tools'").get(), undefined);
  } finally {
    database.close();
  }
});

test("upgrading drops answered questionnaires and their answers, keeps the waiting one and marks its reaction questions", () => {
  const { database, threadId, turnId, repository } = fixture(releases.threadQuestionnaireReactionDrop.version);
  try {
    const questionnaire = database.prepare(`
      INSERT INTO workbench_thread_questionnaires(id, thread_id, state, turn_id, request_key, request_id, title, summary, submit_label, resolved_at, history_index)
      VALUES (?, '${threadId}', ?, '${turnId}', ?, 'r', 'title', '', 'Submit', ?, ?)
    `);
    questionnaire.run("answered", "answered", "answered", 1, 0);
    questionnaire.run("pending", "pending", "pending", null, null);
    const question = database.prepare(`
      INSERT INTO workbench_thread_questionnaire_questions(questionnaire_id, question_index, question_id, header, question, allow_other, is_secret)
      VALUES (?, ?, ?, '', ?, 1, 0)
    `);
    const option = database.prepare("INSERT INTO workbench_thread_questionnaire_options VALUES (?, ?, ?, ?, '')");
    for (const id of ["answered", "pending"]) {
      question.run(id, 0, "mood", "Keep it?");
      ["perfect", "up", "down", "never", "confused", "defer"].forEach((label, index) => option.run(id, 0, index, label));
      question.run(id, 1, "pick", "Which?");
      ["up", "perfect"].forEach((label, index) => option.run(id, 1, index, label));
    }
    database.prepare("INSERT INTO workbench_thread_questionnaire_permissions VALUES ('answered', ?)")
      .run(JSON.stringify({ kind: "mcpConnection", server: "scratch", url: "http://127.0.0.1:4100/mcp" }));
    database.prepare("INSERT INTO workbench_thread_questionnaire_answer_groups VALUES ('answered', 'answered', 'mood')").run();
    database.prepare("INSERT INTO workbench_thread_questionnaire_answers VALUES ('answered', 'mood', 0, 'up')").run();

    installWorkbenchDatabaseSchema(database);

    assert.deepEqual(database.prepare("SELECT DISTINCT questionnaire_id FROM workbench_thread_questionnaire_options").pluck().all(), ["pending"]);
    assert.deepEqual(database.prepare("SELECT * FROM workbench_thread_questionnaire_permissions").all(), []);
    assert.deepEqual(database.prepare(`SELECT name FROM sqlite_schema WHERE name IN (
      'workbench_thread_questionnaire_answer_groups', 'workbench_thread_questionnaire_answers'
    )`).all(), []);
    assert.deepEqual(repository.read(threadId)?.request.questions.map(({ id, reaction }) => [id, reaction ?? false]), [["mood", true], ["pick", false]]);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally {
    database.close();
  }
});

test("stale waiting approvals are never served", () => {
  const { database, threadId, pending, repository } = fixture();
  try {
    const approval = {
      id: "approval", title: "Approve", summary: "", submitLabel: "submit",
      questions: [{
        id: "decision", header: "Approval", question: "Run?", allowOther: false, isSecret: false,
        options: [{ label: "Allow once", description: "" }, { label: "Decline", description: "" }],
      }],
    };
    repository.replace(threadId, { ...pending, request: approval });
    assert.equal(repository.read(threadId), null);
  } finally {
    database.close();
  }
});

test("failed questionnaire replacement preserves the prior source and surrounding transactions own rollback", () => {
  const { database, threadId, pending, repository } = fixture();
  try {
    repository.replace(threadId, pending);
    assert.throws(() => repository.replace(threadId, {
      ...pending, request: { ...pending.request, questions: [pending.request.questions[0]!, pending.request.questions[0]!] },
    }), /UNIQUE/);
    assert.deepEqual(repository.read(threadId), pending);
    assert.throws(database.transaction(() => {
      repository.replace(threadId, null);
      throw new Error("outer commit failed");
    }), /outer commit failed/);
    assert.deepEqual(repository.read(threadId), pending);
  } finally {
    database.close();
  }
});
