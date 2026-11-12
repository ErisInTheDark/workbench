/*
 * No exports. Tests protect durable identity independently of native ids and transcript bodies.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import Database from "better-sqlite3";

import { installWorkbenchDatabaseSchema } from "../workbench-database-schema.ts";
import WorkbenchTranscriptRepository from "../transcript/WorkbenchTranscriptRepository.ts";
import WorkbenchThreadIdentityRepository from "./WorkbenchThreadIdentityRepository.ts";
import NativeLocationRelocations from "./native-location-relocations.ts";
import WorkbenchThreadLaunchRepository from "../thread-launch/WorkbenchThreadLaunchRepository.ts";
import WorkbenchTurnProfileRepository from "../thread-state/WorkbenchTurnProfileRepository.ts";
import type { WorkbenchThreadIdentityMetadata, WorkbenchTurnIdentityMetadata } from "./workbench-thread-identity-types.ts";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";

const fixtureIdentityValues = {
  NativeThreadId: {
    "foreign-thread": fixtureIdentitySchemas.NativeThreadIdSchema.parse("foreign-thread"),
    "same-native": fixtureIdentitySchemas.NativeThreadIdSchema.parse("same-native"),
    "secondary-native": fixtureIdentitySchemas.NativeThreadIdSchema.parse("secondary-native"),
  },
  NativeTurnId: {
    "existing-turn": fixtureIdentitySchemas.NativeTurnIdSchema.parse("existing-turn"),
    "known-turn": fixtureIdentitySchemas.NativeTurnIdSchema.parse("known-turn"),
    "legacy-turn": fixtureIdentitySchemas.NativeTurnIdSchema.parse("legacy-turn"),
    "native-turn": fixtureIdentitySchemas.NativeTurnIdSchema.parse("native-turn"),
    "secondary-turn": fixtureIdentitySchemas.NativeTurnIdSchema.parse("secondary-turn"),
  },
  ProjectId: {
    "other": testProjectIds.other,
    "other-project": testProjectIds.otherProject,
    "project": testProjectIds.project,
  },
  WorkbenchTurnId: {
    "existing-turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("existing-turn"),
    "known-turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("known-turn"),
    "legacy-turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("legacy-turn"),
    "secondary-turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("secondary-turn"),
  },
};

function metadata(nativeThreadId = "native-thread", nativeLocation = "C:/project"): WorkbenchThreadIdentityMetadata {
  return {
    native: { harness: "codex", nativeLocation, nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse(nativeThreadId) },
    projectId: fixtureIdentityValues.ProjectId["project"],
    projectRoot: "C:/project",
    title: "Existing thread",
    activityAt: 20,
    createdAt: 1,
    updatedAt: 20,
  };
}

function setup() {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  return { database, identity: new WorkbenchThreadIdentityRepository(database) };
}

test("native identity admission and launch creation commit as one database fact", () => {
  const { database, identity } = setup();
  const launch = new WorkbenchThreadLaunchRepository(database);
  const launchId = "84f3661a-1ba2-4191-8118-851255a5f1de";
  try {
    database.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(testProjectIds.project);
    launch.reserve({
      launchId, projectId: testProjectIds.project,
      profile: { kind: "custom", settings: { agentPath: null, agentSource: null,
        harness: "codex", model: "test", reasoningEffort: null, serviceTier: null } },
      firstInput: [{ type: "text", text: "hello", text_elements: [] }], clientMessageId: "message",
    }, { rootPath: "C:/project", roots: ["C:/project"] });
    launch.advance(launchId, "prepared", { phase: "creating", launchId });
    const admitted = identity.observe({ ...metadata(), launchId });
    assert.deepEqual(launch.read(launchId)?.state, {
      phase: "created", launchId, threadId: admitted.threadId,
    });
    assert.equal(identity.observe({ ...metadata(), launchId }).threadId, admitted.threadId);
  } finally { database.close(); }
});

test("observed and retained thread admission use canonical project aliases and create project parents", () => {
  const { database, identity } = setup();
  const projectId = testProjectIds.project;
  const legacyId = fixtureIdentitySchemas.ProjectIdSchema.parse("project");
  try {
    database.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(projectId);
    database.prepare("INSERT INTO workbench_project_aliases(alias, project_id) VALUES (?, ?)").run("project", projectId);
    const observed = identity.observe({ ...metadata(), projectId: legacyId });
    assert.equal(observed.projectId, projectId);
    assert.equal(identity.resolve({ projectId: legacyId, threadId: observed.threadId })?.threadId, observed.threadId);
    const retained = identity.admitRetainedReference({
      reference: fixtureIdentitySchemas.ThreadReferenceSchema.parse("retained"),
      projectId: legacyId, projectRoot: "C:/project",
    });
    assert.equal(retained.projectId, projectId);
    const independent = testProjectIds.independent;
    identity.observe({ ...metadata("independent"), projectId: independent, projectRoot: "C:/independent" });
    assert.ok(database.prepare("SELECT id FROM workbench_projects WHERE id = ?").get(independent));
  } finally { database.close(); }
});

test("retained parent references acquire real provider bindings without changing canonical ownership", () => {
  const { database, identity } = setup();
  try {
    const retained = identity.admitRetainedReference({ reference: fixtureIdentitySchemas.ThreadReferenceSchema.parse("missing-parent"), projectId: fixtureIdentityValues.ProjectId["project"], projectRoot: "C:/project" });
    assert.deepEqual(retained.bindings, []);
    assert.notEqual(retained.threadId, "missing-parent");
    assert.equal(database.prepare("SELECT count(*) FROM workbench_thread_states").pluck().get(), 0);
    assert.throws(() => identity.admitRetainedReference({ reference: fixtureIdentitySchemas.ThreadReferenceSchema.parse("missing-parent"), projectId: fixtureIdentityValues.ProjectId["other"], projectRoot: "C:/other" }), /project/);
    const observed = identity.observe(metadata("missing-parent"));
    assert.equal(observed.threadId, retained.threadId);
    assert.equal(observed.bindings[0]?.harness, "codex");
    assert.equal(identity.list().length, 1);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("replacement bindings reserve the same canonical thread and release only while unused", () => {
  const { database, identity } = setup();
  try {
    const original = metadata();
    const thread = identity.observe(original);
    identity.observeTurn({
      kind: "turn",
      threadId: thread.threadId,
      turnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse("original-turn"),
      nativeTurnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse("original-turn"),
      harnessId: original.native.harness,
      nativeLocation: original.native.nativeLocation,
      nativeThreadId: original.native.nativeThreadId,
      state: "completed",
      createdAt: 2,
      startedAt: 2,
      endedAt: 3,
      durationMs: 1,
    });
    const replacement = {
      harness: "opencode",
      nativeLocation: "C:/project",
      nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse("replacement-thread"),
    };

    const reserved = identity.reserveReplacementBinding({
      threadId: thread.threadId, native: replacement, reservedAt: 40,
    });
    assert.equal(reserved.threadId, thread.threadId);
    assert.deepEqual(reserved.bindings[0], { ...replacement, pending: true, turnIndex: null });
    assert.equal(identity.reserveReplacementBinding({
      threadId: thread.threadId, native: replacement, reservedAt: 41,
    }).threadId, thread.threadId);
    assert.throws(() => identity.reserveReplacementBinding({
      threadId: thread.threadId,
      native: { ...replacement, nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse("other-replacement") },
      reservedAt: 42,
    }), /already has a pending replacement/);

    const released = identity.releaseReplacementBinding({ threadId: thread.threadId, native: replacement });
    assert.equal(released.bindings.some(binding => binding.nativeThreadId === replacement.nativeThreadId), false);

    identity.reserveReplacementBinding({ threadId: thread.threadId, native: replacement, reservedAt: 43 });
    identity.observeTurn({
      kind: "turn",
      threadId: thread.threadId,
      turnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse("replacement-turn"),
      nativeTurnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse("replacement-turn"),
      harnessId: replacement.harness,
      nativeLocation: replacement.nativeLocation,
      nativeThreadId: replacement.nativeThreadId,
      state: "inProgress",
      createdAt: 44,
      startedAt: 44,
      endedAt: null,
      durationMs: null,
    });
    assert.throws(() => identity.releaseReplacementBinding({ threadId: thread.threadId, native: replacement }), /already admitted/);
  } finally { database.close(); }
});

test("Windows metadata and turn catalogs reuse retained identities across equivalent path spellings", () => {
  const { database } = setup();
  const identity = new WorkbenchThreadIdentityRepository(database, "win32");
  try {
    const original = metadata("native-thread", "C:\\Project");
    const thread = identity.observe(original);
    const turn = (nativeLocation: string, nativeTurnId: string): WorkbenchTurnIdentityMetadata => ({
      kind: "turn", threadId: thread.threadId, turnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse(nativeTurnId), nativeTurnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse(nativeTurnId),
      harnessId: "codex", nativeLocation, nativeThreadId: original.native.nativeThreadId,
      state: "completed", createdAt: 2, startedAt: 2, endedAt: 3, durationMs: 1,
    });
    const first = identity.observeTurn(turn(original.native.nativeLocation, "first"));
    for (const nativeLocation of ["c:/project", "\\\\?\\C:\\PROJECT"]) {
      const observed = identity.observe({ ...original, native: { ...original.native, nativeLocation } });
      assert.equal(observed.threadId, thread.threadId);
      assert.equal(identity.resolveNative({ ...original.native, nativeLocation })?.threadId, thread.threadId);
      assert.equal(identity.observeTurn(turn(nativeLocation, "first")).turnId, first.turnId);
      assert.equal(identity.observeTurns([turn(nativeLocation, "first"), turn(nativeLocation, "second")])[0]?.turnId, first.turnId);
    }
    assert.equal(identity.list().length, 1);
    assert.deepEqual(database.prepare("SELECT COUNT(*) AS count FROM thread_turns").get(), { count: 2 });
    assert.equal(identity.resolveTurn({ threadId: thread.threadId, turnId: first.turnId })?.native.nativeLocation, "C:\\Project");
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("Linux metadata never merges case-distinct provider locations", () => {
  const { database } = setup();
  const identity = new WorkbenchThreadIdentityRepository(database, "linux");
  try {
    const first = identity.observe(metadata("same-native", "/repo/Project"));
    const second = identity.observe(metadata("same-native", "/repo/project"));
    assert.notEqual(first.threadId, second.threadId);
    assert.equal(identity.resolveNative(metadata("same-native", "/repo/Project").native)?.threadId, first.threadId);
    assert.equal(identity.resolveNative(metadata("same-native", "/repo/project").native)?.threadId, second.threadId);
    assert.throws(() => identity.resolve({ threadId: fixtureIdentitySchemas.ThreadReferenceSchema.parse("same-native") }), /ambiguous/);
  } finally { database.close(); }
});

function retainedPendingDuplicate(database: Database.Database) {
  // Reproduce the old spelling-sensitive allocator, even when this test runs on Windows.
  const previous = new WorkbenchThreadIdentityRepository(database, "linux");
  const durable = previous.observe(metadata("same-native", "C:\\Project"));
  const turn = previous.observeTurn({
    kind: "turn", threadId: durable.threadId, turnId: fixtureIdentityValues.NativeTurnId["native-turn"], nativeTurnId: fixtureIdentityValues.NativeTurnId["native-turn"],
    harnessId: "codex", nativeLocation: "C:\\Project", nativeThreadId: fixtureIdentityValues.NativeThreadId["same-native"],
    state: "completed", createdAt: 2, startedAt: 2, endedAt: 3, durationMs: 1,
  });
  database.prepare("INSERT INTO thread_turn_materializations(turn_id, thread_id, materialized_at) VALUES (?, ?, ?)")
    .run(turn.turnId, durable.threadId, 3);
  new WorkbenchTranscriptRepository(database).settle([{
    kind: "item", threadId: durable.threadId, turnId: turn.turnId, lifecycle: "completed", observedAt: 3,
    item: { id: "saved", type: "agentMessage", text: "Retained history", phase: "commentary", memoryCitation: null, delivery: null, questions: null },
  }]);
  const pending = previous.observe({ ...metadata("same-native", "c:\\project"), title: "New title", updatedAt: 40 });
  return { durable, pending };
}

test("startup retires only empty pending duplicates and preserves their public IDs as aliases", () => {
  const { database } = setup();
  try {
    const { durable, pending } = retainedPendingDuplicate(database);
    const before = database.prepare("SELECT * FROM thread_items").all();
    const identity = new WorkbenchThreadIdentityRepository(database, "win32");
    const records = identity.list();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.threadId, durable.threadId);
    assert.equal(identity.resolve({ threadId: pending.threadId })?.threadId, durable.threadId);
    assert.equal(identity.resolveNative(metadata("same-native", "c:\\project").native)?.threadId, durable.threadId);
    assert.deepEqual(database.prepare("SELECT * FROM thread_items").all(), before);
    assert.deepEqual(database.prepare("SELECT title FROM workbench_threads WHERE id = ?").get(durable.threadId), { title: "New title" });
    assert.deepEqual(identity.list(), records);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("pending duplicate repair is Windows-only and rolls back when the duplicate owns other facts", () => {
  const { database } = setup();
  try {
    const { pending } = retainedPendingDuplicate(database);
    assert.equal(new WorkbenchThreadIdentityRepository(database, "linux").list().length, 2);
    database.prepare("INSERT INTO workbench_transcript_item_identities(id, thread_id) VALUES (?, ?)")
      .run("00000000-0000-4000-8000-000000000001", pending.threadId);
    const identity = new WorkbenchThreadIdentityRepository(database, "win32");
    assert.throws(() => identity.list(), /pending.*durable facts/i);
    assert.deepEqual(database.prepare("SELECT COUNT(*) AS count FROM workbench_threads").get(), { count: 2 });
    assert.deepEqual(database.prepare("SELECT COUNT(*) AS count FROM workbench_pending_import_threads").get(), { count: 1 });
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("a converted metadata-only row keeps its identity when native metadata arrives", () => {
  const { database, identity } = setup();
  try {
    const input = metadata();
    // Legacy storage used the provider ID as its primary key before canonical admission.
    new WorkbenchTranscriptRepository(database).settle([{ kind: "thread", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(input.native.nativeThreadId), ...input }]);
    const converted = identity.resolve({ threadId: input.native.nativeThreadId });
    assert.ok(converted);
    assert.deepEqual(converted.bindings, []);
    const observed = identity.observe(input);
    assert.equal(observed.threadId, converted.threadId);
    assert.equal(identity.resolveNative(input.native)?.threadId, converted.threadId);
    assert.equal(identity.list().length, 1);
    assert.equal(observed.bindings[0]?.nativeThreadId, input.native.nativeThreadId);
  } finally { database.close(); }
});

test("historical catalog inserts missing turns before known successors without moving existing history", () => {
  const { database, identity } = setup();
  try {
    const input = metadata();
    const thread = identity.observe(input);
    const turn = (nativeTurnId: string): WorkbenchTurnIdentityMetadata => ({
      kind: "turn", threadId: thread.threadId, turnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse(nativeTurnId), nativeTurnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse(nativeTurnId),
      harnessId: input.native.harness, nativeLocation: input.native.nativeLocation,
      nativeThreadId: input.native.nativeThreadId, state: "completed",
      createdAt: 2, startedAt: 2, endedAt: 3, durationMs: 1,
    });
    const newest = identity.observeTurn(turn("newest"));
    const later = identity.observeTurn(turn("later"));
    const catalog = [turn("oldest"), turn("middle"), turn("newest")];
    const observed = identity.observeTurns(catalog);
    const order = () => database.prepare("SELECT native_turn_id FROM thread_turns ORDER BY turn_index").all();
    assert.deepEqual(order(), ["oldest", "middle", "newest", "later"].map((native_turn_id) => ({ native_turn_id })));
    assert.equal(identity.resolveTurn({ threadId: thread.threadId, turnId: newest.turnId })?.turnIndex, 2);
    assert.equal(observed.find((record) => record.turnId === later.turnId)?.turnIndex, 3);
    identity.observeTurns(catalog);
    identity.observeTurns([turn("later"), turn("newest")]);
    assert.deepEqual(order(), ["oldest", "middle", "newest", "later"].map((native_turn_id) => ({ native_turn_id })));
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally { database.close(); }
});

test("thread catalog admission rolls back earlier metadata and allocations on a later owner conflict", () => {
  const { database, identity } = setup();
  try {
    const existing = identity.observe(metadata("existing"));
    const catalog = [
      { ...metadata("existing"), title: "Changed", updatedAt: 30 },
      metadata("new"),
      { ...metadata("existing"), projectId: fixtureIdentityValues.ProjectId.other },
    ];
    assert.throws(() => identity.observeMany(catalog), /project owner/iu);
    assert.equal(identity.resolveNative(metadata("new").native), null);
    assert.deepEqual(database.prepare("SELECT title FROM workbench_threads WHERE id = ?").get(existing.threadId),
      { title: "Existing thread" });
    const committed = identity.observeMany(catalog.slice(0, 2));
    assert.equal(committed[0]!.threadId, existing.threadId);
    assert.deepEqual(identity.observeMany(catalog.slice(0, 2)), committed);
    assert.deepEqual(database.prepare("SELECT id FROM thread_turns").all(), []);
  } finally {
    database.close();
  }
});

test("turn catalog identity admission rolls back every new identity on ownership conflict", () => {
  const { database, identity } = setup();
  try {
    const input = metadata();
    const thread = identity.observe(input);
    const turn = (nativeTurnId: string): WorkbenchTurnIdentityMetadata => ({
      kind: "turn", threadId: thread.threadId, turnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse(nativeTurnId), nativeTurnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse(nativeTurnId),
      harnessId: input.native.harness, nativeLocation: input.native.nativeLocation,
      nativeThreadId: input.native.nativeThreadId, state: "completed",
      createdAt: 2, startedAt: 2, endedAt: 3, durationMs: 1,
    });
    assert.throws(() => identity.observeTurns([
      turn("first"), { ...turn("second"), nativeThreadId: fixtureIdentityValues.NativeThreadId["foreign-thread"] },
    ]), /owner/iu);
    assert.deepEqual(database.prepare("SELECT id FROM thread_turns").all(), []);
    assert.deepEqual(identity.resolve({ threadId: thread.threadId }), thread);
    const admitted = identity.observeTurns([turn("first"), turn("second")]);
    assert.deepEqual(identity.observeTurns([turn("first"), turn("second")]), admitted);
    assert.notEqual(admitted[0]!.turnId, admitted[1]!.turnId);
    assert.deepEqual(admitted.map(({ turnIndex }) => turnIndex), [0, 1]);
    assert.deepEqual(database.prepare("SELECT turn_id FROM thread_turn_materializations").all(), []);
  } finally {
    database.close();
  }
});

test("thread identity allocates independently of native identity without loading any turns", () => {
  const { database, identity } = setup();
  try {
    const input = metadata();
    const first = identity.observe(input);
    assert.notEqual(first.threadId, input.native.nativeThreadId);
    assert.deepEqual(identity.observe(input), first);
    assert.deepEqual(new WorkbenchThreadIdentityRepository(database).resolveNative(input.native), first);
    assert.equal((database.prepare("SELECT count(*) AS count FROM thread_turns").get() as { count: number }).count, 0);
    assert.equal((database.prepare("SELECT count(*) AS count FROM thread_turn_materializations").get() as { count: number }).count, 0);
    assert.deepEqual(identity.resolve({ threadId: first.threadId }), first);
    assert.deepEqual(identity.resolve({ threadId: input.native.nativeThreadId }), first);
  } finally {
    database.close();
  }
});

test("thread identity relinks an existing transcript without changing its items or native ownership", () => {
  const { database, identity } = setup();
  try {
    const transcript = new WorkbenchTranscriptRepository(database);
    const input = metadata();
    const threadId = fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(input.native.nativeThreadId);
    transcript.settle([
      { kind: "thread", threadId, ...input },
      {
        kind: "turn", threadId, turnId: fixtureIdentityValues.WorkbenchTurnId["existing-turn"], harnessId: "codex",
        nativeLocation: input.native.nativeLocation, nativeThreadId: input.native.nativeThreadId, nativeTurnId: fixtureIdentityValues.NativeTurnId["existing-turn"],
        state: "completed", createdAt: 2, startedAt: 2, endedAt: 10, durationMs: 8,
      },
      {
        kind: "item", threadId, turnId: fixtureIdentityValues.WorkbenchTurnId["existing-turn"], lifecycle: "completed", observedAt: 5,
        item: {
          id: "existing-item", type: "agentMessage", text: "Keep this history",
          phase: "commentary", memoryCitation: null, delivery: null, questions: null,
        },
      },
    ]);
    const before = database.prepare("SELECT * FROM thread_items").all() as Array<Record<string, string | number | null>>;
    const resolved = identity.resolve({ threadId });
    assert.ok(resolved);
    assert.notEqual(resolved.threadId, threadId);
    assert.deepEqual(database.prepare("SELECT * FROM thread_items").all(),
      before.map((row) => ({ ...row, thread_id: resolved.threadId })));
    assert.deepEqual(database.prepare("SELECT thread_id, native_thread_id FROM thread_turns").all(),
      [{ thread_id: resolved.threadId, native_thread_id: threadId }]);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
    assert.deepEqual(identity.observe(input), resolved);
    assert.equal((database.prepare("SELECT count(*) AS count FROM workbench_threads").get() as { count: number }).count, 1);
  } finally {
    database.close();
  }
});

test("public thread lookup prefers WB ownership while trusted-native lookup never does", () => {
  const { database, identity } = setup();
  try {
    const first = identity.observe(metadata("first-native"));
    const secondInput = metadata(first.threadId, "C:/project/second");
    const second = identity.observe(secondInput);
    assert.notEqual(second.threadId, first.threadId);
    assert.equal(identity.resolve({ threadId: first.threadId })?.threadId, first.threadId);
    assert.equal(identity.resolveNative(secondInput.native)?.threadId, second.threadId);
  } finally {
    database.close();
  }
});

test("native-id fallback rejects ambiguity rather than selecting another location's thread", () => {
  const { database, identity } = setup();
  try {
    const firstInput = metadata("shared-native", "C:/project/one");
    const secondInput = metadata("shared-native", "C:/project/two");
    const first = identity.observe(firstInput);
    const second = identity.observe(secondInput);
    assert.notEqual(first.threadId, second.threadId);
    assert.throws(() => identity.resolve({ threadId: fixtureIdentitySchemas.ThreadReferenceSchema.parse("shared-native") }), /ambiguous/);
    assert.equal(identity.resolveNative(firstInput.native)?.threadId, first.threadId);
    assert.equal(identity.resolveNative(secondInput.native)?.threadId, second.threadId);
  } finally {
    database.close();
  }
});

test("a legacy primary key must not outrank an ambiguous native-id fallback", () => {
  const { database, identity } = setup();
  try {
    const input = metadata("legacy-native");
    new WorkbenchTranscriptRepository(database).settle([
      { kind: "thread", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(input.native.nativeThreadId), ...input },
      {
        kind: "turn", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(input.native.nativeThreadId), turnId: fixtureIdentityValues.WorkbenchTurnId["legacy-turn"], harnessId: "codex",
        nativeLocation: input.native.nativeLocation, nativeThreadId: input.native.nativeThreadId,
        nativeTurnId: fixtureIdentityValues.NativeTurnId["legacy-turn"], state: "completed", createdAt: 2, startedAt: 2, endedAt: 3, durationMs: 1,
      },
    ]);
    identity.observe(metadata(input.native.nativeThreadId, "C:/project/other"));
    assert.throws(() => identity.resolve({ threadId: input.native.nativeThreadId }), /ambiguous/);
  } finally {
    database.close();
  }
});

test("recording a durable turn transfers identity out of the pending row", () => {
  const { database, identity } = setup();
  try {
    const input = metadata();
    const { threadId } = identity.observe(input);
    new WorkbenchTranscriptRepository(database).settle([{
      kind: "turn", threadId, turnId: fixtureIdentityValues.WorkbenchTurnId["known-turn"], harnessId: "codex",
      nativeLocation: input.native.nativeLocation, nativeThreadId: input.native.nativeThreadId,
      nativeTurnId: fixtureIdentityValues.NativeTurnId["known-turn"], state: "completed", createdAt: 2, startedAt: 2, endedAt: 3, durationMs: 1,
    }]);
    const resolved = new WorkbenchThreadIdentityRepository(database).resolveNative(input.native);
    assert.equal(resolved?.threadId, threadId);
    assert.equal((database.prepare("SELECT count(*) AS count FROM workbench_pending_import_threads").get() as { count: number }).count, 0);
    assert.equal(resolved?.bindings.length, 1);
    assert.equal(resolved?.bindings[0]?.pending, false);
  } finally {
    database.close();
  }
});

test("a relocated native location and its destination resolve to one thread before and after the provider moves", () => {
  const { database, identity } = setup();
  try {
    const old = metadata("native-thread", "C:/old");
    const { threadId } = identity.observe(old);
    new WorkbenchTranscriptRepository(database).settle([{
      kind: "turn", threadId, turnId: fixtureIdentityValues.WorkbenchTurnId["known-turn"], harnessId: "codex",
      nativeLocation: "C:/old", nativeThreadId: old.native.nativeThreadId,
      nativeTurnId: fixtureIdentityValues.NativeTurnId["known-turn"], state: "completed", createdAt: 2, startedAt: 2, endedAt: 3, durationMs: 1,
    }]);
    NativeLocationRelocations.record(database, { from: "C:/old", to: "C:/new" }, 5);
    const moved = metadata("native-thread", "C:/new");
    assert.equal(identity.observe(moved).threadId, threadId, "a provider reporting the destination keeps the thread");
    assert.equal(identity.resolveNative(moved.native)?.threadId, threadId);
    assert.deepEqual(identity.settleRelocation(threadId, "codex", "C:/new").bindings.map(binding => binding.nativeLocation), ["C:/new"]);
    assert.equal(identity.resolveNative(old.native)?.threadId, threadId, "a provider still reporting the old location keeps the thread");
    assert.equal(database.prepare("SELECT count(*) FROM workbench_threads").pluck().get(), 1);
  } finally {
    database.close();
  }
});

test("an encoded former Workbench key remains a private alias after relinking", () => {
  const { database, identity } = setup();
  try {
    const input = metadata();
    const previousId = fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread:7:project5:codex13:native-thread");
    new WorkbenchTranscriptRepository(database).settle([
      { kind: "thread", threadId: previousId, ...input },
      {
        kind: "turn", threadId: previousId, turnId: fixtureIdentityValues.WorkbenchTurnId["legacy-turn"], harnessId: "codex",
        nativeLocation: input.native.nativeLocation, nativeThreadId: input.native.nativeThreadId,
        nativeTurnId: fixtureIdentityValues.NativeTurnId["native-turn"], state: "completed", createdAt: 2, startedAt: 2, endedAt: 3, durationMs: 1,
      },
    ]);
    const canonical = identity.resolveNative(input.native)!;
    assert.notEqual(canonical.threadId, previousId);
    assert.equal(new WorkbenchThreadIdentityRepository(database).resolve({ threadId: previousId })?.threadId, canonical.threadId);
    assert.throws(() => identity.resolve({ threadId: previousId, projectId: fixtureIdentityValues.ProjectId["other-project"] }), /project/iu);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally {
    database.close();
  }
});

test("turn identity relinks its FK graph while retaining native and old public references", () => {
  const { database, identity } = setup();
  try {
    const input = metadata();
    const { threadId } = identity.observe(input);
    const previousTurnId = fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("opencode:turn:native-thread:first");
    new WorkbenchTranscriptRepository(database).settle([
      {
        kind: "turn", threadId, turnId: previousTurnId, harnessId: "codex",
        nativeLocation: input.native.nativeLocation, nativeThreadId: input.native.nativeThreadId,
        nativeTurnId: fixtureIdentityValues.NativeTurnId["native-turn"], state: "completed", createdAt: 2, startedAt: 2, endedAt: 3, durationMs: 1,
      },
      {
        kind: "item", threadId, turnId: previousTurnId, lifecycle: "completed", observedAt: 3,
        item: {
          id: "native-item", type: "agentMessage", text: "Keep my body",
          phase: "commentary", delivery: null, questions: null, memoryCitation: null,
        },
      },
      { kind: "turnUsageContext", threadId, turnId: previousTurnId, model: "model", serviceTier: null, observedAt: 3 },
    ]);
    const profiles = new WorkbenchTurnProfileRepository(database);
    const profile = { kind: "custom" as const, settings: {
      harness: "codex", model: "applied", reasoningEffort: "high",
      serviceTier: null, agentPath: null, agentSource: null,
    } };
    profiles.record(threadId, previousTurnId, profile);
    const beforeItems = database.prepare("SELECT * FROM thread_items").all() as Array<Record<string, string | number | null>>;
    const canonical = identity.resolveTurn({ threadId, turnId: previousTurnId })!;
    assert.notEqual(canonical.turnId, previousTurnId);
    assert.equal(canonical.native.nativeTurnId, "native-turn");
    assert.equal(canonical.turnIndex, 0);
    assert.equal(identity.resolveTurn({ threadId, turnId: previousTurnId })?.turnId, canonical.turnId);
    assert.equal(identity.resolveTurn({ threadId, turnId: fixtureIdentitySchemas.TurnReferenceSchema.parse("native-turn") })?.turnId, canonical.turnId);
    assert.equal(identity.resolveTurn({ threadId, turnId: canonical.turnId })?.turnId, canonical.turnId);
    assert.deepEqual(database.prepare("SELECT * FROM thread_items").all(),
      beforeItems.map((row) => ({ ...row, turn_id: canonical.turnId })));
    assert.deepEqual(database.prepare("SELECT turn_id FROM thread_turn_usage").all(), [{ turn_id: canonical.turnId }]);
    assert.deepEqual(database.prepare("SELECT turn_id FROM thread_turn_materializations").all(), [{ turn_id: canonical.turnId }]);
    assert.deepEqual(profiles.read(threadId, [canonical.turnId]), [
      { turnId: canonical.turnId, profile, profileSource: "captured" },
    ]);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally {
    database.close();
  }
});

test("metadata-only turn admission is stable and rejects a borrowed turn from another native binding", () => {
  const { database, identity } = setup();
  try {
    const input = metadata();
    const { threadId } = identity.observe(input);
    const turn = {
      kind: "turn" as const, threadId, turnId: fixtureIdentityValues.NativeTurnId["native-turn"], harnessId: "codex",
      nativeLocation: input.native.nativeLocation, nativeThreadId: input.native.nativeThreadId,
      nativeTurnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse("native-turn"), state: "inProgress" as const, createdAt: 2,
      startedAt: 2, endedAt: null, durationMs: null,
    };
    const admitted = identity.observeTurn(turn);
    assert.notEqual(admitted.turnId, turn.turnId);
    assert.deepEqual(identity.observeTurn(turn), admitted);
    assert.deepEqual(database.prepare("SELECT turn_id FROM thread_turn_materializations").all(), []);
    assert.equal(identity.resolveNative(input.native)?.bindings[0]?.pending, false);
    new WorkbenchTranscriptRepository(database).settle([{
      ...turn, turnId: fixtureIdentityValues.WorkbenchTurnId["secondary-turn"], nativeThreadId: fixtureIdentityValues.NativeThreadId["secondary-native"], nativeTurnId: fixtureIdentityValues.NativeTurnId["secondary-turn"],
    }]);
    assert.throws(() => identity.observeTurn({
      ...turn, turnId: admitted.turnId, nativeThreadId: fixtureIdentityValues.NativeThreadId["secondary-native"], nativeTurnId: null,
    }), /native|owner/iu);
    assert.deepEqual(identity.resolveTurn({ threadId, turnId: admitted.turnId }), admitted);
  } finally {
    database.close();
  }
});
