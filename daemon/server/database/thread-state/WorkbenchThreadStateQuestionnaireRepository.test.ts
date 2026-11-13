/*
 * No production exports. Protect source questionnaire facts without transcript bodies.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchTranscriptIdentityRepository from "../transcript/WorkbenchTranscriptIdentityRepository";
import WorkbenchThreadStateQuestionnaireRepository, { type WorkbenchThreadQuestionnaires } from "./WorkbenchThreadStateQuestionnaireRepository";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import releases from "workbench-shared/workbench/database/schema/releases";
import { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";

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
    questions: ["empty", "missing", "ordered"].map((id) => ({
      id, header: "", question: id, allowOther: true, isSecret: false,
      options: [{ label: "second", description: "" }, { label: "first", description: "" }],
    })),
  };
  const value: WorkbenchThreadQuestionnaires = {
    pending: { itemId: null, turnId: null, requestKey: "pending", request },
    history: [{
      itemId, turnId, threadId, requestKey: "answered", request, resolvedAt: 4,
      insertAfterItemId: itemId, insertAfterItemIndex: 0,
      response: { answers: { empty: { answers: [] }, ordered: { answers: ["second", "first"] } } },
    }],
  };
  return { database, threadId, turnId, value, repository: new WorkbenchThreadStateQuestionnaireRepository(database) };
}

test("questionnaires preserve empty versus missing answers and source anchors without materialised items", () => {
  const { database, threadId, value, repository } = fixture();
  try {
    assert.deepEqual(repository.read(threadId), { pending: null, history: [] });
    repository.replace(threadId, value);
    assert.deepEqual(repository.read(threadId), value);
    assert.deepEqual(database.prepare("SELECT id FROM thread_items").all(), []);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
    const withoutPending = { pending: null, history: value.history };
    repository.replace(threadId, withoutPending);
    assert.deepEqual(repository.read(threadId), withoutPending);
  } finally {
    database.close();
  }
});

const TOWER = "8f1d4c52-6a0e-4d3b-9b7e-2c5f0a1e9d34";
const SUBJECTS: readonly WorkbenchPermissionSubject[] = [
  { kind: "mcpTool", server: "pd-connect", tool: "google_drive-trash-file", title: null, description: "Move a file to the **trash**." },
  { kind: "mcpConnection", server: "scratch", url: "http://127.0.0.1:4100/mcp" },
  { kind: "mcpRegistration", server: "sim", commandLine: "node \"tools/sim server.mjs\"", scope: "global" },
  { kind: "mcpSubscription", server: "discord", event: "message.mention", description: "Pings", arguments: "{\"channel\":\"1\"}", maxPerHour: 3 },
  { kind: "network", target: { kind: "feedback", daemonId: fixtureIdentitySchemas.DaemonIdSchema.parse(TOWER), hostname: "tower", projectId: null, rootPath: null } },
];

test("every permission subject keeps its context, pending and answered, and only on its own questionnaire", () => {
  const { database, threadId, value, repository } = fixture();
  try {
    for (const permission of SUBJECTS) {
      const asked = { ...value.history[0]!.request, permission };
      const stored = {
        pending: { ...value.pending!, request: asked },
        history: [value.history[0]!, { ...value.history[0]!, requestKey: "decided", request: asked }],
      };
      repository.replace(threadId, stored);
      assert.deepEqual(repository.read(threadId), stored, permission.kind);
      repository.replace(threadId, { pending: null, history: [] });
      assert.deepEqual(database.prepare("SELECT * FROM workbench_thread_questionnaire_permissions").all(), [], permission.kind);
    }
  } finally {
    database.close();
  }
});

test("a sign-in request keeps its link only while pending; answered history keeps the server and host", () => {
  const { database, threadId, value, repository } = fixture();
  try {
    const link = { kind: "mcpAuthorization" as const, server: "eris", host: "accounts.example.test", url: "https://accounts.example.test/auth?state=one-time" };
    const pending = { ...value.pending!, request: { ...value.pending!.request, permission: link } };
    const answered = { ...value.history[0]!, request: { ...value.history[0]!.request, permission: link } };
    repository.replace(threadId, { pending, history: [answered] });
    const read = repository.read(threadId);
    assert.deepEqual(read.pending, pending);
    assert.deepEqual(read.history[0]?.request.permission, { kind: "mcpAuthorization", server: "eris", host: "accounts.example.test" });
    assert.equal(JSON.stringify(database.prepare("SELECT * FROM workbench_thread_questionnaire_permissions").all()).match(/state=one-time/gu)?.length, 1);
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
    installWorkbenchDatabaseSchema(database);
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

test("stale pending approvals are never served while answered approval history stays", () => {
  const { database, threadId, value, repository } = fixture();
  try {
    const approval = {
      id: "approval", title: "Approve", summary: "", submitLabel: "submit",
      questions: [{
        id: "decision", header: "Approval", question: "Run?", allowOther: false, isSecret: false,
        options: [{ label: "Allow once", description: "" }, { label: "Decline", description: "" }],
      }],
    };
    const answered = { ...value.history[0]!, request: approval, response: { answers: { decision: { answers: ["Allow once"] } } } };
    repository.replace(threadId, { pending: { ...value.pending!, request: approval }, history: [answered] });
    assert.deepEqual(repository.read(threadId), { pending: null, history: [answered] });
  } finally {
    database.close();
  }
});

test("failed questionnaire replacement preserves the prior source and surrounding transactions own rollback", () => {
  const { database, threadId, value, repository } = fixture();
  try {
    repository.replace(threadId, value);
    const answered = value.history[0]!;
    assert.throws(() => repository.replace(threadId, {
      pending: null,
      history: [{ ...answered, request: {
        ...answered.request, questions: [answered.request.questions[0]!, answered.request.questions[0]!],
      } }],
    }), /UNIQUE/);
    assert.deepEqual(repository.read(threadId), value);
    assert.throws(database.transaction(() => {
      repository.replace(threadId, { pending: null, history: [] });
      throw new Error("outer commit failed");
    }), /outer commit failed/);
    assert.deepEqual(repository.read(threadId), value);
  } finally {
    database.close();
  }
});
