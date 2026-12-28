/*
 * No production exports. Tests protect stable transcript identity, live materialization, source replacement, enrichment survival, bounded hydration, atomic settlement, questionnaire question kinds, background answers recorded where they were delivered, and stale turn-usage discovery.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import Database from "better-sqlite3";

import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { getCodexItemIdentityKind } from "workbench-shared/codex/thread-item-source";
import { withWorkbenchThreadItemIdentity } from "workbench-shared/workbench/thread/thread-item-identity";
import { projectWorkbenchTranscriptItems } from "workbench-shared/workbench/database/transcript/workbench-transcript-item-projection";
import { projectWorkbenchTranscript } from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import type { WorkbenchTranscriptSnapshot } from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import { getWorkbenchThreadItemIdentityKind } from "workbench-shared/workbench/thread/thread-item-identity";
import { getWorkbenchInputState } from "workbench-shared/workbench/thread/thread-input-item";
import { resolveSteerHistoryItemId } from "workbench-shared/workbench/thread/thread-steer-history";
import { createWorkbenchAgentMessageText } from "workbench-shared/workbench/thread/thread-agent-message";
import { WorkbenchReactions } from "workbench-shared/workbench/thread/thread-reactions";
import type { WorkbenchToolOutput } from "workbench-shared/workbench/thread/thread-tool-output";
import type { WorkbenchFileChangeItem } from "workbench-shared/workbench/thread/workbench-file-change";
import type { WorkbenchItemId } from "workbench-shared/workbench/identity";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema.ts";
import WorkbenchTranscriptRepository from "./WorkbenchTranscriptRepository.ts";
import WorkbenchTranscriptRetentionRepository from "../retention/WorkbenchTranscriptRetentionRepository.ts";
import WorkbenchThreadIdentityRepository from "../thread-identity/WorkbenchThreadIdentityRepository.ts";
import WorkbenchTranscriptIdentityRepository from "./WorkbenchTranscriptIdentityRepository.ts";
import type { WorkbenchTranscriptAtomicObservation, WorkbenchTranscriptObservation } from "./workbench-transcript-types.ts";
import { HELD_STEER_ENTRY_PREFIXES, heldSteerEntryKey } from "workbench-shared/workbench/thread/thread-held-steer-owners";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import WorkbenchTurnProfileRepository from "../thread-state/WorkbenchTurnProfileRepository";
import WorkbenchThreadBackgroundQuestionnaireStore from "../questionnaires/WorkbenchThreadBackgroundQuestionnaireStore";
import { buildWorkbenchQuestionnaireRequest } from "workbench-shared/workbench/thread/thread-questionnaire-request";
import { createWorkbenchQuestionnaireResponseInput } from "workbench-shared/workbench/thread/thread-recovery-message";
import { WORKBENCH_STATS_USAGE_DATA_VERSION } from "workbench-shared/workbench/stats/workbench-stats-usage";

type StoredSteerEntry = Extract<WorkbenchTranscriptAtomicObservation, { kind: "steer" }>["entry"];

const fixtureIdentityValues = {
  NativeItemId: {
    "item-1": fixtureIdentitySchemas.NativeItemIdSchema.parse("item-1"),
    "item-2": fixtureIdentitySchemas.NativeItemIdSchema.parse("item-2"),
  },
  NativeThreadId: {
    "native-thread": fixtureIdentitySchemas.NativeThreadIdSchema.parse("native-thread"),
  },
  NativeTurnId: {
    "turn": fixtureIdentitySchemas.NativeTurnIdSchema.parse("turn"),
  },
  ProjectId: {
    "project": testProjectIds.project,
  },
  WorkbenchThreadId: {
    "other": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("other"),
    "thread": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"),
    "wrong-owner": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("wrong-owner"),
  },
  WorkbenchTurnId: {
    "first": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("first"),
    "known-turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("known-turn"),
    "live": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("live"),
    "loaded": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("loaded"),
    "metadata": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("metadata"),
    "missing": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("missing"),
    "newer": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("newer"),
    "older": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("older"),
    "partial": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("partial"),
    "second": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("second"),
    "turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"),
    "turn-0": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn-0"),
    "turn-8": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn-8"),
  },
};

function createRepository(options: { onStatement?: (sql: string) => void } = {}) {
  const { onStatement } = options;
  const database = onStatement
    ? new Database(":memory:", { verbose: (sql) => onStatement(String(sql)) })
    : new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  return {
    database,
    repository: new WorkbenchTranscriptRepository(database),
  };
}

function rootsWithReferences(snapshot: WorkbenchTranscriptSnapshot) {
  const sourceRank = { stable: 0, provisional: 1, client: 2 } as const;
  const referenceByIdentity = new Map<string, { rank: number; reference: string }>();
  for (const source of snapshot.rows.itemSourceAliases) {
    if (source.component_kind !== "item" || source.component_index !== 0) continue;
    const rank = sourceRank[source.source_kind];
    const existing = referenceByIdentity.get(source.item_identity_id);
    if (!existing || rank < existing.rank) {
      referenceByIdentity.set(source.item_identity_id, { rank, reference: source.reference });
    }
  }
  return snapshot.rows.threadItems.map((root) => ({
    ...root,
    reference: referenceByIdentity.get(root.public_id)?.reference ?? root.public_id,
  }));
}

function rootForReference(snapshot: WorkbenchTranscriptSnapshot, reference: string) {
  return rootsWithReferences(snapshot).find((root) => root.reference === reference);
}

function withoutItemId<Item extends { id: string }>(item: Item) {
  const { id: _id, ...value } = item;
  return value;
}

function threadObservation(threadId = "thread"): Extract<WorkbenchTranscriptAtomicObservation, { kind: "thread" }> {
  return {
    kind: "thread",
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    projectId: fixtureIdentityValues.ProjectId["project"],
    projectRoot: "C:/project",
    title: "Thread",
    createdAt: 1,
    updatedAt: 1,
    activityAt: 1,
  };
}

function turnObservation(
  turnId: string,
  turnIndex: number,
  threadId = "thread",
): Extract<WorkbenchTranscriptAtomicObservation, { kind: "turn" }> {
  return {
    kind: "turn",
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(turnId),
    turnIndex,
    harnessId: "codex",
    nativeLocation: "C:/project",
    nativeThreadId: fixtureIdentityValues.NativeThreadId["native-thread"],
    nativeTurnId: fixtureIdentitySchemas.NativeTurnIdSchema.parse(turnId),
    state: "completed",
    createdAt: turnIndex + 2,
    startedAt: turnIndex + 2,
    endedAt: turnIndex + 3,
    durationMs: 1_000,
  };
}

function canonicalWindowSelectCount(itemCount: number) {
  const statements: string[] = [];
  const { database, repository } = createRepository({
    onStatement: (sql) => statements.push(sql),
  });
  try {
    const window = canonicalWindow([
      threadObservation(),
      turnObservation("turn", 0),
      ...Array.from({ length: itemCount }, (_, index): WorkbenchTranscriptAtomicObservation => ({
        kind: "item",
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
        lifecycle: "completed",
        observedAt: index + 3,
        item: {
          id: `message-${index}`,
          memoryCitation: null,
          delivery: null,
          questions: null,
          phase: "commentary",
          text: `message ${index}`,
          type: "agentMessage",
        },
      })),
    ], ["turn"]);
    repository.settle([window]);
    statements.length = 0;
    repository.settle([window]);
    return statements.filter((sql) => /^\s*select\b/iu.test(sql)).length;
  } finally {
    database.close();
  }
}

function canonicalWindow(
  observations: WorkbenchTranscriptAtomicObservation[],
  materializedTurnIds: string[],
  threadId = "thread",
): WorkbenchTranscriptObservation {
  return {
    kind: "canonicalWindow",
    contentVersion: 3,
    materializedTurnIds: materializedTurnIds.map((id) => fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(id)),
    observations,
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
  };
}

function providerTurnScope(
  observations: WorkbenchTranscriptAtomicObservation[],
  completeTurnIds: string[],
  threadId = "thread",
): WorkbenchTranscriptObservation {
  return {
    completeTurnIds: completeTurnIds.map((id) => fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(id)),
    kind: "providerTurnScope",
    observations: observations.map((observation) => observation.kind === "item"
      ? { ...observation, item: withWorkbenchThreadItemIdentity(observation.item, getCodexItemIdentityKind(observation.item)) }
      : observation),
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
  };
}

for (const imported of [canonicalWindow, providerTurnScope]) {
  test(`${imported.name} fills native history from the first subsequent snapshot and preserves captured settings`, () => {
    const { database, repository } = createRepository();
    try {
      const profiles = new WorkbenchTurnProfileRepository(database);
      const profile = { kind: "profile" as const, profileId: "saved", settings: {
        harness: "codex", model: "historical", reasoningEffort: "high",
        serviceTier: null, agentPath: null,
      } };
      repository.settle([threadObservation(), turnObservation("newer", 2)]);
      profiles.record("thread", "newer", profile);
      const observations = [threadObservation(), turnObservation("older", 0), turnObservation("middle", 1)];
      repository.settle([imported(observations, ["older", "middle"])]);
      repository.settle([imported(observations, ["older", "middle"])]);
      assert.deepEqual(profiles.read("thread", ["older", "middle", "newer"]).map(snapshot => [
        snapshot.turnId, snapshot.profile, snapshot.profileSource,
      ]), [
        ["older", profile, "inherited"], ["middle", profile, "inherited"], ["newer", profile, "captured"],
      ]);
    } finally { database.close(); }
  });
}

test("metadata-only native catalogs fill profiles before transcript bodies are loaded", () => {
  const { database, repository } = createRepository();
  try {
    const profiles = new WorkbenchTurnProfileRepository(database);
    const profile = { kind: "custom" as const, settings: {
      harness: "codex", model: "saved", reasoningEffort: "high",
      serviceTier: null, agentPath: null,
    } };
    repository.settle([threadObservation(), turnObservation("newer", 1)]);
    profiles.record("thread", "newer", profile);
    repository.settle([{
      kind: "turnCatalog", threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
      catalog: [threadObservation(), turnObservation("older", 0)],
    }]);
    assert.deepEqual(profiles.read("thread", ["older"]), [
      { turnId: "older", profile, profileSource: "inherited" },
    ]);
    assert.deepEqual(repository.readMaterializedTurnIds("thread", ["older"]), [],
      "profile inheritance must not materialize provider payloads");
  } finally { database.close(); }
});

test("transcript settlement resolves retained project aliases and admits independent parents", () => {
  const { database, repository } = createRepository();
  const projectId = testProjectIds.project;
  try {
    database.prepare("INSERT INTO workbench_projects(id) VALUES (?)").run(projectId);
    database.prepare("INSERT INTO workbench_project_aliases(alias, project_id) VALUES (?, ?)").run("project", projectId);
    repository.settle([{ ...threadObservation(), projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project") }]);
    assert.equal(database.prepare("SELECT project_id FROM workbench_threads WHERE id = 'thread'").pluck().get(), projectId);
    const independent = testProjectIds.independent;
    repository.settle([{ ...threadObservation("independent"), projectId: independent }]);
    assert.ok(database.prepare("SELECT id FROM workbench_projects WHERE id = ?").get(independent));
  } finally { database.close(); }
});

test("provider cursors distinguish an unknown boundary from exhausted history and roll back with the turn", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), turnObservation("turn", 0)]);
    assert.equal(repository.readProviderPreviousCursor("thread", "turn"), undefined);
    const cursor = {
      kind: "providerCursor" as const, threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
      turnId: fixtureIdentityValues.WorkbenchTurnId.turn, previousCursor: "opaque-provider-cursor",
    };
    repository.settle([cursor]);
    assert.equal(repository.readProviderPreviousCursor("thread", "turn"), cursor.previousCursor);
    assert.throws(() => repository.settle([
      { ...cursor, previousCursor: null },
      { ...turnObservation("turn", 0), threadId: fixtureIdentityValues.WorkbenchThreadId.other },
    ]));
    assert.equal(repository.readProviderPreviousCursor("thread", "turn"), cursor.previousCursor);
    repository.settle([{ ...cursor, previousCursor: null }]);
    assert.equal(repository.readProviderPreviousCursor("thread", "turn"), null);
    assert.equal(repository.readProviderPreviousCursor("other", "turn"), undefined);
  } finally { database.close(); }
});

test("settlement publishes only affected bodies, including augmentation replacement", () => {
  const { database, repository } = createRepository();
  const item = (id: string, text: string): WorkbenchTranscriptAtomicObservation => ({
    kind: "item",
    threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
    turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
    lifecycle: "completed",
    observedAt: 4,
    item: { type: "reasoning", id, summary: [text], content: [] },
  });
  try {
    repository.settle([canonicalWindow([
      threadObservation(), turnObservation("turn", 0),
      ...Array.from({ length: 100 }, (_, index) => item(`reasoning-${index}`, "retained")),
    ], ["turn"])]);
    const settlement = repository.settle([item("reasoning-50", "updated")]);
    assert.ok(settlement.changes, "settlement must carry committed changes, not require a window reread");
    assert.equal(settlement.changes.length, 1);
    const change = settlement.changes[0];
    assert.deepEqual(rootsWithReferences(change.snapshot).map(row => row.reference), ["reasoning-50"]);
    const projected = projectWorkbenchTranscriptItems(change.snapshot.rows);
    assert.equal(projected.success, true);
    if (projected.success) {
      assert.equal(projected.data.length, 1);
      const updated = projected.data[0].item;
      assert.equal(updated.type, "reasoning");
      if (updated.type === "reasoning") assert.deepEqual(updated.summary, ["updated"]);
    }
    assert.deepEqual(change.removedItemIds, []);
  } finally {
    database.close();
  }
});

test("rolled back settlement cannot leak a body into a later publication", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), turnObservation("turn", 0)]);
    assert.throws(() => repository.settle([
      {
        kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
        turnId: fixtureIdentityValues.WorkbenchTurnId.turn, lifecycle: "completed", observedAt: 4,
        item: { type: "reasoning", id: "rolled-back", summary: ["not committed"], content: [] },
      },
      { ...turnObservation("turn", 0), threadId: fixtureIdentityValues.WorkbenchThreadId.other },
    ]));
    const settlement = repository.settle([threadObservation()]);
    assert.ok(settlement.changes, "settlement must carry its own committed changes");
    assert.deepEqual(settlement.changes.flatMap(change => change.snapshot.rows.threadItems), []);
    assert.deepEqual(settlement.changes.flatMap(change => change.removedItemIds), []);
  } finally {
    database.close();
  }
});

test("metadata-only catalogs transfer native identity without claiming a turn body is materialized", () => {
  const { database, repository } = createRepository();
  try {
    const identity = new WorkbenchThreadIdentityRepository(database);
    const native = { harness: "codex", nativeLocation: "C:/project", nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse("native-thread") };
    const thread = identity.observe({
      native, projectId: fixtureIdentityValues.ProjectId["project"], projectRoot: "C:/project", title: "Thread",
      createdAt: 1, updatedAt: 1, activityAt: 1,
    });
    const catalog = {
      kind: "turnCatalog", threadId: thread.threadId,
      catalog: [threadObservation(thread.threadId), turnObservation("known-turn", 0, thread.threadId)],
    } as const;
    repository.settle([catalog]);
    assert.equal(identity.resolveNative(native)?.threadId, thread.threadId);
    assert.equal(identity.resolveNative(native)?.bindings[0]?.pending, false);
    assert.deepEqual(repository.readMaterializedTurnIds(thread.threadId, ["known-turn"]), []);
    assert.equal(repository.read({ threadId: thread.threadId, turnLimit: 1 }), null);
    repository.settle([{
      kind: "canonicalWindow", threadId: thread.threadId, contentVersion: 3,
      materializedTurnIds: [fixtureIdentityValues.WorkbenchTurnId["known-turn"]],
      observations: [
        ...catalog.catalog,
        {
          kind: "item", threadId: thread.threadId, turnId: fixtureIdentityValues.WorkbenchTurnId["known-turn"], lifecycle: "completed", observedAt: 3,
          item: {
            id: "message", type: "agentMessage", phase: "commentary", text: "Loaded later",
            memoryCitation: null, delivery: null, questions: null,
          },
        },
      ],
    }]);
    const materialized = repository.read({ threadId: thread.threadId, turnLimit: 1 });
    assert.equal(materialized?.rows.threadItemAssistantMessages[0]?.text, "Loaded later");
    repository.settle([catalog]);
    assert.deepEqual(repository.read({ threadId: thread.threadId, turnLimit: 1 }), materialized);
  } finally {
    database.close();
  }
});

test("body recording reuses admitted identities and keeps provisional source reuse isolated by turn", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), turnObservation("first", 0), turnObservation("second", 1)]);
    const identities = new WorkbenchTranscriptIdentityRepository(database);
    const observations = ["first", "second"].map((turnId): Extract<WorkbenchTranscriptAtomicObservation, { kind: "item" }> => {
      const identity = identities.admit({
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        sources: [{ turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(turnId), reference: "item-1", kind: "provisional" }],
      });
      return {
        kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(turnId), publicItemId: identity.itemId,
        lifecycle: "completed", observedAt: 5,
        item: withWorkbenchThreadItemIdentity({
          id: "item-1", type: "agentMessage", text: turnId, phase: "commentary",
          memoryCitation: null, delivery: null, questions: null,
        }, "provisional"),
      };
    });
    repository.settle(observations);
    const before = repository.read({ threadId: "thread", turnLimit: 2 })!;
    assert.deepEqual(before.rows.threadItems.map(({ public_id, turn_id }) => [public_id, turn_id]), observations.map(({ publicItemId, turnId }) => [publicItemId, turnId]));
    assert.deepEqual(before.rows.threadItemAssistantMessages.map(({ text }) => text), ["first", "second"]);
    const projected = projectWorkbenchTranscript(before);
    assert.equal(projected.success, true);
    if (!projected.success) throw new Error("Admitted item projection failed.");
    assert.deepEqual(projected.data.turns.flatMap(({ items }) => items.map(({ id }) => id)), observations.map(({ publicItemId }) => publicItemId));
    assert.deepEqual(projected.data.turns.flatMap(({ items }) => items.map((item) => getWorkbenchThreadItemIdentityKind(item as ThreadItem))), ["provisional", "provisional"]);
    repository.settle(observations);
    assert.deepEqual(repository.read({ threadId: "thread", turnLimit: 2 }), before);
    const reread = providerTurnScope([
      turnObservation("first", 0),
      turnObservation("second", 1),
      ...observations.map((observation) => ({
        ...observation,
        item: { ...observation.item, text: `${observation.turnId} updated` },
      })),
    ], ["first", "second"]);
    repository.settle([reread]);
    repository.settle([reread]);
    const afterReread = repository.read({ threadId: "thread", turnLimit: 2 })!;
    assert.deepEqual(afterReread.rows.threadItems, before.rows.threadItems);
    assert.deepEqual(afterReread.rows.threadItemAssistantMessages.map(({ text }) => text), ["first updated", "second updated"]);

    const failedIdentity = identities.admit({
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], sources: [{ turnId: fixtureIdentityValues.WorkbenchTurnId["second"], reference: "bad", kind: "stable" }],
    });
    assert.throws(() => repository.settle([{
      ...observations[1], publicItemId: failedIdentity.itemId, itemPosition: -1,
      item: { ...observations[1].item, id: "bad" },
    }]));
    assert.equal(identities.resolve({ threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], itemId: failedIdentity.itemId })?.itemId, failedIdentity.itemId);
    assert.deepEqual(repository.read({ threadId: "thread", turnLimit: 2 }), afterReread);
  } finally {
    database.close();
  }
});

test("body recording rejects unadmitted identity and mismatched source ownership without leftover bodies", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), turnObservation("turn", 0)]);
    const identity = new WorkbenchTranscriptIdentityRepository(database).admit({
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], sources: [{ turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], reference: "source", kind: "stable" }],
    });
    new WorkbenchTranscriptIdentityRepository(database).admit({
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], sources: [{ turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], reference: "unrelated", kind: "stable" }],
    });
    const observation: Extract<WorkbenchTranscriptAtomicObservation, { kind: "item" }> = {
      kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], lifecycle: "completed", observedAt: 5,
      item: { id: "source", type: "contextCompaction" },
    };
    assert.throws(() => repository.settle([{
      ...observation, publicItemId: fixtureIdentitySchemas.WorkbenchItemIdSchema.parse("d3a73029-f4c9-4e60-894a-3dc7e4918405"),
    }]), /identity.*admitted/iu);
    assert.throws(() => repository.settle([{
      ...observation, publicItemId: identity.itemId, item: { ...observation.item, id: "unrelated" },
    }]), /source.*identity/iu);
    assert.equal(repository.read({ threadId: "thread", turnLimit: 1 })?.rows.threadItems.length, 0);
  } finally {
    database.close();
  }
});

test("a delayed compatibility window cannot replace a directly materialized live turn", () => {
  const { database, repository } = createRepository();
  try {
    const item = {
      kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["live"], lifecycle: "completed", observedAt: 20,
      item: { id: "answer", type: "agentMessage", text: "live answer", phase: "commentary", memoryCitation: null, delivery: null, questions: null },
    } satisfies WorkbenchTranscriptAtomicObservation;
    repository.settle([threadObservation(), turnObservation("live", 1), item]);
    const before = repository.read({ threadId: "thread", turnIds: ["live"], turnLimit: 1 })!;
    repository.settle([canonicalWindow([
      threadObservation(), turnObservation("old", 0),
      { ...turnObservation("live", 1), state: "inProgress", endedAt: null },
      { ...item, item: { ...item.item, text: "stale answer" } },
    ], ["old", "live"])]);
    const after = repository.read({ threadId: "thread", turnIds: ["live"], turnLimit: 1 })!;
    assert.deepEqual(after.rows, before.rows);
    assert.deepEqual(after.turns.find(({ id }) => id === "live"), before.turns[0]);
    assert.ok(repository.read({ threadId: "thread", turnIds: ["old"], turnLimit: 1 }));
    repository.settle([canonicalWindow([threadObservation(), turnObservation("live", 1)], ["live"])]);
    assert.deepEqual(repository.read({ threadId: "thread", turnIds: ["live"], turnLimit: 1 })!.rows, before.rows);
    database.prepare("DELETE FROM thread_turn_materializations WHERE turn_id = 'live'").run();
    const beforeRejectedImport = database.prepare("SELECT * FROM thread_items ORDER BY id").all();
    assert.throws(() => repository.settle([canonicalWindow([
      threadObservation(), turnObservation("missing", 2), turnObservation("live", 1), item,
    ], ["missing", "live"])]), /already contains items/);
    assert.deepEqual(database.prepare("SELECT * FROM thread_items ORDER BY id").all(), beforeRejectedImport);
    assert.equal(database.prepare("SELECT id FROM thread_turns WHERE id = 'missing'").get(), undefined);
  } finally {
    database.close();
  }
});

test("first historical bodies complete missing timing without changing retained or live facts", () => {
  const { database, repository } = createRepository();
  try {
    const missing = { ...turnObservation("missing", 0), startedAt: null, endedAt: null, durationMs: null };
    const known = turnObservation("known", 1);
    const unloaded = { ...turnObservation("unloaded", 2), durationMs: null };
    const live = { ...turnObservation("live", 3), durationMs: null };
    repository.settle([{
      kind: "usageWindow", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      catalog: [threadObservation(), missing, known, unloaded, live],
      observations: [],
    }]);
    repository.settle([live]);
    const before = database.prepare("SELECT * FROM thread_turns ORDER BY turn_index").all();
    const window = canonicalWindow([
      threadObservation(),
      turnObservation("missing", 0),
      { ...known, startedAt: 100, endedAt: 200, durationMs: 100, state: "inProgress" },
      turnObservation("unloaded", 2),
      turnObservation("live", 3),
    ], ["missing", "known", "live"]);
    repository.settle([window]);
    const snapshot = repository.read({ threadId: "thread", turnIds: ["missing", "known", "live"], turnLimit: 3 })!;
    assert.deepEqual(snapshot.turns.map(({ started_at, ended_at, duration_ms }) => ({
      started_at, ended_at, duration_ms,
    })), [
      { started_at: 2, ended_at: 3, duration_ms: 1_000 },
      { started_at: 3, ended_at: 4, duration_ms: 1_000 },
      { started_at: 4, ended_at: 5, duration_ms: null },
      { started_at: 5, ended_at: 6, duration_ms: null },
    ]);
    assert.deepEqual(snapshot.turns.slice(1), before.slice(1));
    assert.equal(repository.read({ threadId: "thread", turnIds: ["unloaded"], turnLimit: 1 }), null);
    repository.settle([window]);
    assert.deepEqual(repository.read({ threadId: "thread", turnIds: ["missing", "known", "live"], turnLimit: 3 }), snapshot);
  } finally {
    database.close();
  }
});

test("usage-only import seeds catalog parents but never materializes transcript bodies", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([{
      kind: "usageWindow", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      catalog: [threadObservation(), turnObservation("turn", 0)],
      observations: [{
        kind: "turnUsageContext", model: "recorded-model", serviceTier: null,
        observedAt: 5, threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
      }],
    }]);
    assert.equal(repository.read({ threadId: "thread", turnIds: ["turn"], turnLimit: 1 }), null);
    assert.equal((database.prepare("SELECT model FROM thread_turn_usage WHERE turn_id = 'turn'").get() as { model: string }).model, "recorded-model");
    repository.settle([turnObservation("turn", 0)]);
    const before = repository.read({ threadId: "thread", turnIds: ["turn"], turnLimit: 1 });
    repository.settle([{
      kind: "usageWindow", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      catalog: [threadObservation(), { ...turnObservation("turn", 0), state: "inProgress", endedAt: null }],
      observations: [],
    }]);
    assert.deepEqual(repository.read({ threadId: "thread", turnIds: ["turn"], turnLimit: 1 }), before);
    assert.throws(() => repository.settle([{
      kind: "usageWindow", threadId: "thread",
      catalog: [threadObservation(), turnObservation("illegal", 1)],
      observations: [turnObservation("illegal", 1)],
    } as unknown as WorkbenchTranscriptObservation]), /non-usage fact/);
    assert.equal(database.prepare("SELECT id FROM thread_turns WHERE id = 'illegal'").get(), undefined);
  } finally {
    database.close();
  }
});

test("patch observations retain partial evidence and failed feedback through echoes and provider omission", () => {
  const { database, repository } = createRepository();
  try {
    const item: WorkbenchFileChangeItem = {
      id: "patch", type: "fileChange", status: "failed", workbenchPolicy: "automaticEscalation",
      workbenchRecovery: { state: "failed", detail: "injection connection closed" },
      changes: [{
        path: "file.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+new\n",
        workbenchAnalysis: {
          additions: 1, deletions: 1, detail: "another hunk is ambiguous", outcome: "partial",
          hunks: [{
            additions: 1, deletions: 1, index: 0, outcome: "present", reason: null,
            candidates: [4], currentStart: 4, currentEnd: 4, oldStart: 1, newStart: 1,
          }, {
            additions: 0, deletions: 0, index: 1, outcome: "uncertain", reason: "repeated matches",
            candidates: [8, 12], currentStart: null, currentEnd: null, oldStart: 7, newStart: 7,
          }],
        },
      }],
    };
    const observation: WorkbenchTranscriptAtomicObservation = {
      kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], lifecycle: "completed", observedAt: 9, item,
    };
    repository.settle([threadObservation(), turnObservation("turn", 0), observation]);
    const readItem = () => {
      const snapshot = repository.read({ threadId: "thread", turnLimit: 1 })!;
      const projection = projectWorkbenchTranscriptItems(snapshot.rows);
      assert.ok(projection.success);
      assert.equal(projection.data.length, 1);
      return projection.data[0].item;
    };
      assert.deepEqual(withoutItemId(readItem()), withoutItemId(item), "initial enrichment");
    const native: WorkbenchFileChangeItem = {
      id: item.id, type: "fileChange", status: "failed",
      changes: item.changes.map(({ workbenchAnalysis: _, ...change }) => change),
    };
    repository.settle([{ ...observation, item: native }]);
      assert.deepEqual(withoutItemId(readItem()), withoutItemId(item), "direct native echo");
      repository.settle([providerTurnScope([turnObservation("turn", 0), { ...observation, item: native }], ["turn"])]);
      assert.deepEqual(withoutItemId(readItem()), withoutItemId(item), "provider replacement");
      repository.settle([providerTurnScope([turnObservation("turn", 0)], ["turn"])]);
      assert.deepEqual(withoutItemId(readItem()), withoutItemId(item), "provider omission");
  } finally {
    database.close();
  }
});

test("native output content and queue acceptance survive echoes and omitted provider history", () => {
  const { database, repository } = createRepository();
  try {
    const item: WorkbenchToolOutput = {
      id: "fco_screenshot", type: "functionCallOutput", name: "screenshot", namespace: "workbench",
      output: [{ type: "input_text", text: "captured" }, { type: "input_image", image_url: "/image.png", detail: "original" }],
      workbenchInjectionAcceptedAt: 9,
    };
    const observation: WorkbenchTranscriptAtomicObservation = {
      kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], lifecycle: "completed", observedAt: 9, item,
    };
    repository.settle([threadObservation(), turnObservation("turn", 0), observation]);
    const snapshot = repository.read({ threadId: "thread", turnLimit: 1 })!;
    const projected = projectWorkbenchTranscriptItems(snapshot.rows);
    assert.ok(projected.success);
    assert.deepEqual(withoutItemId(projected.data[0].item), withoutItemId(item));
    const originalRoot = snapshot.rows.threadItems[0]!;
    const { workbenchInjectionAcceptedAt: _, ...native } = item;
    repository.settle([providerTurnScope([turnObservation("turn", 0), { ...observation, item: native }], ["turn"])]);
    repository.settle([providerTurnScope([turnObservation("turn", 0)], ["turn"])]);
    const after = repository.read({ threadId: "thread", turnLimit: 1 })!;
    assert.deepEqual(rootsWithReferences(after).map(({ id, reference, item_position }) => ({ id, reference, item_position })), [
      { id: originalRoot.id, reference: item.id, item_position: originalRoot.item_position },
    ]);
    const afterProjection = projectWorkbenchTranscriptItems(after.rows);
    assert.ok(afterProjection.success);
    assert.deepEqual(withoutItemId(afterProjection.data[0].item), withoutItemId(item));
  } finally {
    database.close();
  }
});

test("selected legacy opaque outputs become supported without losing identity or unsupported neighbours", () => {
  const { database, repository } = createRepository();
  try {
    const unsupported: ThreadItem = {
      id: "legacy", type: "functionCallOutput", name: "context", namespace: null,
      output: [{ type: "input_audio", audio_url: "audio" }],
    };
    const observation: WorkbenchTranscriptAtomicObservation = {
      kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], lifecycle: "completed", observedAt: 9, item: unsupported,
    };
    repository.settle([threadObservation(), turnObservation("turn", 0), observation, { ...observation, item: { ...unsupported, id: "unsupported" } }]);
    const original = repository.read({ threadId: "thread", turnLimit: 1 })!;
    const supported = { ...unsupported, output: "old retained context" };
    database.prepare("UPDATE thread_item_unknown SET safe_json = ? WHERE item_id = ?").run(
      JSON.stringify(supported), rootForReference(original, "legacy")!.id,
    );
    const after = repository.read({ threadId: "thread", turnLimit: 1 })!;
    assert.deepEqual(rootsWithReferences(after).map(({ id, reference, item_position }) => ({ id, reference, item_position })),
      rootsWithReferences(original).map(({ id, reference, item_position }) => ({ id, reference, item_position })));
    const projected = projectWorkbenchTranscriptItems(after.rows);
    assert.ok(projected.success);
    assert.deepEqual(withoutItemId(projected.data[0].item), withoutItemId(supported));
    assert.equal(projected.data[1]?.item.type, "generic");
  } finally {
    database.close();
  }
});

test("standalone provider turns establish a readable live materialization", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([
      threadObservation(),
      turnObservation("live", 0),
    ]);
    assert.deepEqual(
      repository.read({ threadId: "thread", turnIds: ["live"], turnLimit: 1 })?.loadedTurnIds,
      ["live"],
    );

    repository.settle([{
      kind: "item",
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      turnId: fixtureIdentityValues.WorkbenchTurnId["live"],
      lifecycle: "completed",
      observedAt: 4,
      item: {
        id: "message",
        memoryCitation: null,
        phase: "commentary",
        text: "recorded directly",
        delivery: null,
        questions: null,
        type: "agentMessage",
      },
    }]);
    assert.deepEqual(
      rootsWithReferences(repository.read({ threadId: "thread", turnIds: ["live"], turnLimit: 1 })!)
        .map(({ reference }) => reference),
      ["message"],
    );
  } finally {
    database.close();
  }
});

test("canonical window relational reads stay bounded as item count grows", () => {
  const oneItemSelects = canonicalWindowSelectCount(1);
  const manyItemSelects = canonicalWindowSelectCount(40);
  assert.ok(
    manyItemSelects <= oneItemSelects + 2,
    `Canonical settlement SELECTs grew with item count: one=${oneItemSelects}, many=${manyItemSelects}`,
  );
});

test("source ids stay thread-scoped while repeated same-thread items keep their admitted turn owner", () => {
  const { database, repository } = createRepository();
  const item = (threadId: string, turnId: string, text: string): WorkbenchTranscriptAtomicObservation => ({
    kind: "item",
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(turnId),
    lifecycle: "completed",
    observedAt: 4,
    item: {
      id: "carried",
      memoryCitation: null,
      delivery: null,
      questions: null,
      phase: "commentary",
      text,
      type: "agentMessage",
    },
  });
  try {
    repository.settle([
      threadObservation(),
      turnObservation("earlier", 0),
      turnObservation("later", 1),
    ]);
    repository.settle([item("thread", "later", "arrived latest-first")]);
    repository.settle([item("thread", "earlier", "observed in an earlier native turn")]);
    repository.settle([item("thread", "later", "repeated later")]);

    const snapshot = repository.read({ threadId: "thread", turnLimit: 2 });
    assert.ok(snapshot);
    assert.deepEqual(
      rootsWithReferences(snapshot).map(({ reference, item_position, turn_id }) => [reference, turn_id, item_position]),
      [["carried", "later", 0]],
    );

    repository.settle([
      threadObservation("other"),
      turnObservation("other-turn", 0, "other"),
    ]);
    repository.settle([item("other", "other-turn", "different thread")]);
    const otherSnapshot = repository.read({ threadId: "other", turnLimit: 1 });
    assert.ok(otherSnapshot);
    assert.deepEqual(
      rootsWithReferences(otherSnapshot).map(({ reference, turn_id }) => [reference, turn_id]),
      [["carried", "other-turn"]],
    );
    assert.notEqual(snapshot.rows.threadItems[0]?.id, otherSnapshot.rows.threadItems[0]?.id);
  } finally {
    database.close();
  }
});

test("recorded response identity survives completion, recovery and hydration", () => {
  const { database, repository } = createRepository();
  const call = (
    id: string,
    observedAt: number,
    lifecycle: "streaming" | "completed",
    modelResponse?: string,
  ): WorkbenchTranscriptAtomicObservation => ({
    kind: "item",
    threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
    turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
    lifecycle,
    observedAt,
    ...(modelResponse ? { modelResponse } : {}),
    item: {
      type: "commandExecution", id, command: "inspect", commandActions: [], cwd: "C:/project",
      aggregatedOutput: null, durationMs: null, exitCode: null, pluginId: null,
      processId: null, scriptPath: null, source: "agent",
      status: lifecycle === "streaming" ? "inProgress" : "completed",
    },
  });
  try {
    repository.settle([threadObservation(), turnObservation("turn", 0)]);
    repository.settle([call("live", 10, "streaming", "response-one")]);
    repository.settle([call("live", 20, "completed")]);
    repository.settle([call("completed-only", 25, "completed", "response-two")]);
    repository.settle([call("unknown", 26, "completed")]);
    repository.settle([{
      kind: "providerTurnScope",
      threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
      completeTurnIds: [fixtureIdentityValues.WorkbenchTurnId.turn],
      observations: [
        turnObservation("turn", 0),
        call("live", 30, "completed", "conflicting-response"),
        call("completed-only", 30, "completed"),
      ],
    }], "replay");
    const snapshot = repository.read({ threadId: "thread", turnLimit: 1 });
    assert.ok(snapshot);
    const roots = rootsWithReferences(snapshot);
    const response = (reference: string) => {
      const root = roots.find(row => row.reference === reference)!;
      const timeline = snapshot.rows.threadItemTimelines.find(row => row.item_id === root.id);
      return timeline?.model_response ?? null;
    };
    assert.equal(response("live"), "response-one");
    assert.equal(response("completed-only"), "response-two");
    assert.equal(response("unknown"), null);
    const projection = projectWorkbenchTranscript(snapshot);
    assert.equal(projection.success, true);
    if (!projection.success) return;
    const timeline = projection.data.turnHistory.flatMap(turn => turn.itemTimeline ?? []);
    const liveId = roots.find(row => row.reference === "live")!.public_id;
    const projected = timeline.find(entry => entry.itemId === liveId);
    assert.equal(projected?.modelResponse, "response-one");
  } finally {
    database.close();
  }
});

test("atomic lifecycle facts merge without erasing richer item or turn timing", () => {
  const { database, repository } = createRepository();
  const message = (sourceId: string, observedAt: number, timeline?: Extract<
    WorkbenchTranscriptAtomicObservation,
    { kind: "item" }
  >["timeline"]): WorkbenchTranscriptAtomicObservation => ({
    item: {
      id: sourceId,
      memoryCitation: null,
      delivery: null,
      questions: null,
      phase: "commentary",
      text: sourceId,
      type: "agentMessage",
    },
    kind: "item",
    lifecycle: timeline?.completedAt ? "completed" : "streaming",
    observedAt,
    ...(timeline ? { timeline } : {}),
    threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
  });
  const command = (
    sourceId: string,
    observedAt: number,
    lifecycle: "streaming" | "completed",
  ): WorkbenchTranscriptAtomicObservation => ({
    item: {
      aggregatedOutput: lifecycle === "completed" ? "done" : null,
      command: "inspect",
      commandActions: [],
      cwd: "C:/project",
      durationMs: lifecycle === "completed" ? 5 : null,
      exitCode: lifecycle === "completed" ? 0 : null,
      id: sourceId,
      pluginId: null,
      processId: null,
      scriptPath: null,
      source: "agent",
      status: lifecycle === "completed" ? "completed" : "inProgress",
      type: "commandExecution",
    },
    kind: "item",
    lifecycle,
    observedAt,
    threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
  });
  try {
    repository.settle([
      threadObservation(),
      {
        ...turnObservation("turn", 0),
        durationMs: null,
        endedAt: null,
        startedAt: 10,
        state: "inProgress",
      },
    ]);
    repository.settle([message("first", 10, {
      aliases: ["shared-alias"],
      completedAt: null,
      firstSeenAt: 10,
      itemId: "first",
      lastSeenAt: 10,
      startedAt: 10,
    })]);
    repository.settle([message("first", 15)]);
    repository.settle([message("first", 20, {
      completedAt: 20,
      firstSeenAt: 20,
      itemId: "first",
      lastSeenAt: 20,
      startedAt: null,
    })]);
    repository.settle([message("second", 12, {
      aliases: ["shared-alias"],
      completedAt: 12,
      firstSeenAt: 12,
      itemId: "second",
      lastSeenAt: 12,
      startedAt: null,
    })]);
    repository.settle([command("derived", 30, "streaming")]);
    repository.settle([command("derived", 35, "completed")]);
    repository.settle([{
      ...turnObservation("turn", 0),
      durationMs: 10,
      endedAt: 20,
      startedAt: 10,
      state: "completed",
    }]);
    repository.settle([{
      ...turnObservation("turn", 0),
      durationMs: null,
      endedAt: null,
      startedAt: null,
      state: "inProgress",
    }]);

    const snapshot = repository.read({ threadId: "thread", turnLimit: 1 });
    assert.ok(snapshot);
    assert.deepEqual(
      snapshot.turns.map(({ duration_ms, ended_at, started_at, state }) => ({
        duration_ms,
        ended_at,
        started_at,
        state,
      })),
      [{ duration_ms: 10, ended_at: 20, started_at: 10, state: "completed" }],
    );
    const sourceIdsByItemId = new Map(rootsWithReferences(snapshot).map(({ id, reference }) => [id, reference]));
    assert.deepEqual(
      snapshot.rows.threadItemTimelines
        .map(({ item_id, ...timeline }) => ({ sourceId: sourceIdsByItemId.get(item_id), ...timeline }))
        .sort((left, right) => left.sourceId!.localeCompare(right.sourceId!)),
      [{
        completed_at: 35,
        model_response: null,
        first_seen_at: 30,
        last_seen_at: 35,
        sourceId: "derived",
        started_at: 30,
      }, {
        completed_at: 20,
        model_response: null,
        first_seen_at: 10,
        last_seen_at: 20,
        sourceId: "first",
        started_at: 10,
      }, {
        completed_at: 12,
        model_response: null,
        first_seen_at: 12,
        last_seen_at: 12,
        sourceId: "second",
        started_at: null,
      }],
    );
    assert.deepEqual(
      snapshot.rows.threadItemTimelineAliases.map(({ alias, item_id }) => ({
        alias,
        sourceId: sourceIdsByItemId.get(item_id),
      })),
      [
        { alias: "shared-alias", sourceId: "first" },
        { alias: "shared-alias", sourceId: "second" },
      ],
    );
  } finally {
    database.close();
  }
});

test("top-level mutations reject a metadata-only compatibility turn", () => {
  const { database, repository } = createRepository();
  const steer: StoredSteerEntry = {
    attemptedAt: 3,
    canonicalItemId: null,
    clientUserMessageId: "client",
    entryKey: "steer",
    error: "delivery failed",
    input: [{ text: "hello", text_elements: [], type: "text" }],
    requestId: "1",
    resolvedAt: 4,
    status: "failed",
    threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
    turnId: fixtureIdentityValues.WorkbenchTurnId.metadata,
  };
  try {
    repository.settle([canonicalWindow([
      threadObservation(),
      turnObservation("metadata", 0),
    ], [])]);
    assert.equal(
      repository.read({ threadId: "thread", turnIds: ["metadata"], turnLimit: 1 }),
      null,
    );

    const observations: WorkbenchTranscriptAtomicObservation[] = [{
      kind: "item",
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      turnId: fixtureIdentityValues.WorkbenchTurnId["metadata"],
      lifecycle: "completed",
      observedAt: 4,
      item: {
        id: "message",
        memoryCitation: null,
        phase: "commentary",
        text: "not initialized",
        delivery: null,
        questions: null,
        type: "agentMessage",
      },
    }, {
      kind: "questionnaire",
      entry: {
        insertAfterItemId: null,
        insertAfterItemIndex: null,
        itemId: "questionnaire",
        request: {
          id: "request",
          questions: [{
            allowOther: false,
            header: "Choice",
            id: "choice",
            isSecret: false,
            options: [],
            question: "Pick one",
          }],
          submitLabel: "Submit",
          summary: "Choose",
          title: "Questionnaire",
        },
        requestKey: "request",
        resolvedAt: 4,
        response: { answers: { choice: { answers: ["one"] } } },
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["metadata"],
      },
      observedAt: 4,
    }, {
      kind: "steer",
      entry: steer,
      observedAt: 4,
    }, {
      kind: "browse",
      entry: {
        action: "snapshot",
        actionIndex: 0,
        assetUrl: null,
        commandItemId: null,
        detailKind: "text",
        detailLabel: "snapshot",
        detailText: "not initialized",
        durationMs: 1,
        entryKey: "browse",
        recordedAt: 4,
        session: "session",
        state: "completed",
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["metadata"],
      },
    }];
    for (const observation of observations) {
      assert.throws(
        () => repository.settle([observation]),
        /unmaterialized turn/u,
      );
    }
  } finally {
    database.close();
  }
});

test("source replacement keeps canonical identity and Browse enrichment while replacing stale children", () => {
  const { database, repository } = createRepository();
  const browseAsset = {
    byteLength: 12,
    digest: "a".repeat(64),
    mimeType: "image/png",
    storageKey: `/api/transcript-assets/codex/dGhyZWFk/${"a".repeat(64)}.png`,
  };
  const browseObservation = {
    kind: "browse",
    asset: browseAsset,
    entry: {
      action: "snapshot",
      actionIndex: 0,
      assetUrl: browseAsset.storageKey,
      commandItemId: "command",
      durationMs: 10,
      entryKey: "browse-entry",
      recordedAt: 5,
      session: "research",
      state: "completed",
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      turnId: fixtureIdentityValues.WorkbenchTurnId["turn-0"],
      detailKind: "text",
      detailLabel: "snapshot",
      detailText: "done",
    },
  } satisfies WorkbenchTranscriptObservation;
  try {
    repository.settle([canonicalWindow([
      threadObservation(),
      turnObservation("turn-0", 0),
      {
        kind: "item",
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["turn-0"],
        lifecycle: "completed",
        observedAt: 3,
        item: {
          type: "reasoning",
          id: "reasoning",
          summary: ["visible summary"],
          content: ["hidden raw reasoning"],
        },
      },
      {
        kind: "item",
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["turn-0"],
        lifecycle: "streaming",
        observedAt: 4,
        item: {
          type: "commandExecution",
          id: "command",
          pluginId: null,
          scriptPath: null,
          command: "rg old",
          cwd: "C:/project",
          processId: "process",
          source: "agent",
          status: "inProgress",
          commandActions: [{ type: "search", command: "rg old", query: "old", path: null }],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      },
      browseObservation,
    ], ["turn-0"])]);

    repository.settle([{
      kind: "item",
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      turnId: fixtureIdentityValues.WorkbenchTurnId["turn-0"],
      lifecycle: "completed",
      observedAt: 6,
      item: {
        type: "commandExecution",
        id: "command",
        pluginId: null,
        scriptPath: null,
        command: "rg new",
        cwd: "C:/project",
        processId: "process",
        source: "agent",
        status: "completed",
        commandActions: [{ type: "search", command: "rg new", query: "new", path: "src" }],
        aggregatedOutput: "match",
        exitCode: 0,
        durationMs: 20,
      },
    }]);

    const snapshot = repository.read({ threadId: "thread", turnLimit: 10 });
    assert.ok(snapshot);
    const commandItemId = rootForReference(snapshot, "command")?.id;
    assert.ok(commandItemId);
    assert.deepEqual(rootsWithReferences(snapshot).map(({ reference, item_position }) => [reference, item_position]), [
      ["reasoning", 0],
      ["command", 1],
    ]);
    assert.deepEqual(snapshot.rows.threadReasoningSections.map(({ text }) => text), ["visible summary"]);
    assert.deepEqual(snapshot.rows.threadOperationProcessSources.map((source) => ({
      command: source.command,
      output: source.output_text,
      revision: source.source_revision,
      state: source.state,
    })), [{
      command: "rg new",
      output: "match",
      revision: 1,
      state: "completed",
    }]);
    assert.deepEqual(snapshot.rows.threadProcessCommandActions.map(({ command, query }) => ({ command, query })), [{
      command: "rg new",
      query: "new",
    }]);
    assert.deepEqual(snapshot.rows.threadBrowseEntries.map(({ asset_digest, entry_key, item_id }) => ({
      asset_digest,
      entry_key,
      item_id,
    })), [{
      asset_digest: browseAsset.digest,
      entry_key: "browse-entry",
      item_id: commandItemId,
    }]);
    assert.deepEqual(snapshot.rows.transcriptAssets, [{
      byte_length: browseAsset.byteLength,
      created_at: 5,
      digest: browseAsset.digest,
      mime_type: browseAsset.mimeType,
      storage_key: browseAsset.storageKey,
    }]);
    assert.throws(() => repository.settle([{
      ...browseObservation,
      asset: { ...browseAsset, byteLength: browseAsset.byteLength + 1 },
    }]), /changed content-addressed metadata/u);
    const identity = new WorkbenchThreadIdentityRepository(database).resolve({ threadId: fixtureIdentitySchemas.ThreadReferenceSchema.parse("thread") });
    assert.ok(identity);
    const converted = repository.read({ threadId: identity.threadId, turnLimit: 10 });
    assert.ok(converted);
    const canonicalAssetUrl = `/api/transcript-assets/${identity.threadId}/${browseAsset.digest}.png`;
    repository.settle([{
      ...browseObservation,
      asset: { ...browseAsset, storageKey: canonicalAssetUrl },
      entry: { ...browseObservation.entry, threadId: identity.threadId, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(converted.turns[0].id), assetUrl: canonicalAssetUrl },
    }]);
    const repeated = repository.read({ threadId: identity.threadId, turnLimit: 10 });
    assert.ok(repeated);
    assert.deepEqual(repeated.rows.transcriptAssets, converted.rows.transcriptAssets);
    const projection = projectWorkbenchTranscript(repeated);
    assert.equal(projection.success, true);
    if (projection.success) assert.deepEqual(projection.data.browseResultEntries.map((entry) => entry.assetUrl), [canonicalAssetUrl]);
  } finally {
    database.close();
  }
});

for (const windowed of [false, true]) {
  test(`Browse enrichment resolves public and legacy item references within the owning turn (window ${windowed})`, () => {
    const { database, repository } = createRepository();
    try {
      const turns = [turnObservation("first", 0), turnObservation("second", 1)];
      repository.settle([{ kind: "turnCatalog", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], catalog: [threadObservation(), ...turns] }]);
      const identity = new WorkbenchTranscriptIdentityRepository(database).admit({
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        sources: [
          { turnId: fixtureIdentityValues.WorkbenchTurnId["first"], reference: "command", kind: "stable" },
          { turnId: fixtureIdentityValues.WorkbenchTurnId["first"], reference: "old-command-reference", kind: "stable" },
        ],
      });
      const command = {
        kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["first"], publicItemId: identity.itemId,
        lifecycle: "completed", observedAt: 3,
        item: {
          type: "commandExecution", id: "command", command: "inspect", cwd: "C:/project",
          pluginId: null, scriptPath: null, processId: null, source: "agent", status: "completed",
          commandActions: [], aggregatedOutput: "done", exitCode: 0, durationMs: 1,
        },
      } satisfies WorkbenchTranscriptAtomicObservation;
      const browse = (commandItemId: string, actionIndex: number, turnId = "first"): WorkbenchTranscriptAtomicObservation => ({
          kind: "browse", entry: {
            action: "snapshot", actionIndex, assetUrl: null, commandItemId, durationMs: 1,
            entryKey: `${turnId}-${commandItemId}`, recordedAt: 4, session: "research",
            state: "completed", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(turnId), detailText: "result",
          },
      });
      const observations = [
        ...[identity.itemId, "old-command-reference", "command"].map((reference, index) => browse(reference, index)),
        browse(identity.itemId, 3, "second"),
      ];
      repository.settle([canonicalWindow([
        threadObservation(), ...turns, command, ...(windowed ? observations : []),
      ], ["first", "second"])]);
      if (!windowed) repository.settle(observations);
      const snapshot = repository.read({ threadId: "thread", turnLimit: 2 })!;
      const root = snapshot.rows.threadItems[0]!;
      const rows = snapshot.rows.threadBrowseEntries;
      assert.equal(rows.length, 3);
      assert.ok(rows.every((entry) => entry.item_id === root.id));
      assert.equal((database.prepare("SELECT COUNT(*) AS count FROM transcript_native_records WHERE turn_id = 'second'")
        .get() as { count: number }).count, 1);
      const evidence = database.prepare("SELECT native_item_id, payload_json FROM transcript_native_records WHERE turn_id = 'second'")
        .get() as { native_item_id: string | null; payload_json: string };
      assert.equal(evidence.native_item_id, null, "an unresolved canonical command reference is not a native item identity");
      assert.equal(JSON.parse(evidence.payload_json).commandItemId, identity.itemId);
    } finally {
      database.close();
    }
  });
}

function heldSteerRows(database: Database.Database) {
  return database.prepare("SELECT public_id, entry_key, state, error_text FROM thread_held_steers ORDER BY id").all() as {
    public_id: string; entry_key: string; state: string; error_text: string | null;
  }[];
}

test("settled undelivered steers in a canonical window are held outside the transcript", () => {
  const { database, repository } = createRepository();
  const entries: StoredSteerEntry[] = [
    {
      attemptedAt: 3,
      canonicalItemId: null,
      clientUserMessageId: "failed-client",
      entryKey: "failed-entry",
      error: "delivery failed",
      input: [{ text: "failed steer", text_elements: [], type: "text" }],
      requestId: "1",
      resolvedAt: 4,
      status: "failed",
      threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
      turnId: fixtureIdentityValues.WorkbenchTurnId["turn-0"],
    },
    {
      attemptedAt: 5,
      canonicalItemId: null,
      clientUserMessageId: "interrupted-client",
      entryKey: "interrupted-entry",
      error: null,
      input: [{ text: "interrupted steer", text_elements: [], type: "text" }],
      requestId: "2",
      resolvedAt: 6,
      status: "interrupted",
      threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
      turnId: fixtureIdentityValues.WorkbenchTurnId["turn-0"],
    },
  ];
  try {
    repository.settle([canonicalWindow([
      threadObservation(),
      turnObservation("turn-0", 0),
      ...entries.map((entry): WorkbenchTranscriptAtomicObservation => ({
        kind: "steer",
        entry,
        observedAt: entry.resolvedAt!,
      })),
    ], ["turn-0"])]);
    const snapshot = repository.read({ threadId: "thread", turnLimit: 1 });
    assert.ok(snapshot);
    assert.deepEqual(snapshot.rows.threadItems, []);
    assert.deepEqual(snapshot.rows.threadHeldSteers.map((row) => ({ state: row.state, error: row.error_text })), [
      { state: "failed", error: "delivery failed" },
      { state: "interrupted", error: null },
    ]);
    assert.deepEqual(snapshot.rows.threadHeldSteerParts.map(({ text }) => text), ["failed steer", "interrupted steer"]);
  } finally {
    database.close();
  }
});

test("command approval context survives transcript persistence with legacy absence preserved", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), turnObservation("turn", 0)]);
    const identities = new WorkbenchTranscriptIdentityRepository(database);
    for (const extra of [{}, { justification: "Run the tests.", networkTarget: "https://registry.example" }]) {
      const reference = `approval-${Object.keys(extra).length}`;
      const identity = identities.admit({
        threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
        sources: [{ turnId: fixtureIdentityValues.WorkbenchTurnId.turn, kind: "stable", reference }],
      });
      const command = { command: "pnpm test", commandActions: [], cwd: "C:/project", ...extra };
      repository.settle([{
        kind: "questionnaire", observedAt: 4, publicItemId: identity.itemId,
        entry: {
          threadId: fixtureIdentityValues.WorkbenchThreadId.thread, turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
          itemId: reference, requestKey: reference, insertAfterItemId: null, insertAfterItemIndex: null, resolvedAt: 4,
          request: { id: reference, title: "", summary: "", submitLabel: "", questions: [], approval: { command } },
          response: { answers: {} },
        },
      }]);
      const projected = projectWorkbenchTranscriptItems(repository.read({ threadId: "thread", turnLimit: 1 })!.rows);
      assert.equal(projected.success, true);
      if (!projected.success) throw new Error("Approval projection failed.");
      const item = projected.data.find(({ item }) => item.id === identity.itemId)!.item;
      assert.equal(item.type, "approval");
      if (item.type !== "approval") throw new Error("Approval lost its kind.");
      assert.deepEqual(item.request.approval?.command, command);
    }
  } finally { database.close(); }
});

test("answered reaction questions keep their kind through transcript persistence", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), turnObservation("turn", 0)]);
    const identity = new WorkbenchTranscriptIdentityRepository(database).admit({
      threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
      sources: [{ turnId: fixtureIdentityValues.WorkbenchTurnId.turn, kind: "stable", reference: "asked" }],
    });
    const reaction = { allowOther: true, header: "Mode", id: "mode", isSecret: false, options: WorkbenchReactions.options(), question: "Keep it?", reaction: true as const };
    const ordinary = { allowOther: true, header: "Pick", id: "pick", isSecret: false, options: [{ label: "a", description: "" }], question: "Which?" };
    repository.settle([{
      kind: "questionnaire", observedAt: 4, publicItemId: identity.itemId,
      entry: {
        threadId: fixtureIdentityValues.WorkbenchThreadId.thread, turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
        itemId: "asked", requestKey: "asked", insertAfterItemId: null, insertAfterItemIndex: null, resolvedAt: 4,
        request: { id: "asked", title: "", summary: "", submitLabel: "", questions: [reaction, ordinary] },
        response: { answers: { mode: { answers: ["up"] }, pick: { answers: ["a"] } } },
      },
    }]);
    const projected = projectWorkbenchTranscriptItems(repository.read({ threadId: "thread", turnLimit: 1 })!.rows);
    if (!projected.success) throw new Error("Questionnaire projection failed.");
    const item = projected.data.find(({ item }) => item.id === identity.itemId)!.item;
    if (item.type !== "questionnaire") throw new Error("Questionnaire lost its kind.");
    assert.deepEqual(item.request.questions, [reaction, ordinary]);
  } finally { database.close(); }
});

test("background questionnaires keep where they were asked and how they were set aside through transcript persistence", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), turnObservation("turn", 0)]);
    const identities = new WorkbenchTranscriptIdentityRepository(database);
    const question = { allowOther: true, header: "", id: "db", isSecret: false, options: [{ label: "pg", description: "Postgres" }], question: "Which?" };
    const settle = (reference: string, facts: { askedAfterItemId?: string; setAside?: "dismissed" | "todo" }, answers: Record<string, { answers: string[] }>) => {
      const identity = identities.admit({
        threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
        sources: [{ turnId: fixtureIdentityValues.WorkbenchTurnId.turn, kind: "stable", reference }],
      });
      repository.settle([{
        kind: "questionnaire", observedAt: 4, publicItemId: identity.itemId,
        entry: {
          threadId: fixtureIdentityValues.WorkbenchThreadId.thread, turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
          itemId: reference, requestKey: reference, insertAfterItemId: null, insertAfterItemIndex: null, resolvedAt: 4,
          request: { id: reference, title: "Which?", summary: "", submitLabel: "Submit", questions: [question] },
          response: { answers }, ...facts,
        },
      }]);
      return identity.itemId;
    };
    const answered = settle("answered", { askedAfterItemId: "lead-in" }, { db: { answers: ["pg"] } });
    const setAside = settle("set-aside", { askedAfterItemId: "lead-in", setAside: "todo" }, {});
    const blocking = settle("blocking", {}, { db: { answers: ["pg"] } });
    const projected = projectWorkbenchTranscriptItems(repository.read({ threadId: "thread", turnLimit: 1 })!.rows);
    if (!projected.success) throw new Error("Questionnaire projection failed.");
    const facts = (id: string) => {
      const item = projected.data.find(({ item }) => item.id === id)!.item;
      if (item.type !== "questionnaire") throw new Error("Questionnaire lost its kind.");
      return { state: item.state, askedAfterItemId: item.askedAfterItemId, setAside: item.setAside };
    };
    assert.deepEqual(facts(answered), { state: "answered", askedAfterItemId: "lead-in", setAside: undefined });
    assert.deepEqual(facts(setAside), { state: "cancelled", askedAfterItemId: "lead-in", setAside: "todo" });
    assert.deepEqual(facts(blocking), { state: "answered", askedAfterItemId: undefined, setAside: undefined });
  } finally { database.close(); }
});

test("held steer settlement never takes a transcript position from neighbouring interactions", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), turnObservation("turn", 0)]);
    const identities = new WorkbenchTranscriptIdentityRepository(database);
    const steer: StoredSteerEntry = {
      attemptedAt: 3, canonicalItemId: null, clientUserMessageId: "client", entryKey: "request",
      error: "delivery failed", input: [{ type: "text", text: "keep this", text_elements: [] }],
      requestId: "1", resolvedAt: 4, status: "failed", threadId: fixtureIdentityValues.WorkbenchThreadId.thread, turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
    };
    const interrupted = { ...steer, status: "interrupted" as const, error: null, resolvedAt: 5 };
    const steerIdentity = identities.admit({
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      sources: [steer, interrupted].map((entry) => ({
        turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
        kind: "stable" as const,
        reference: resolveSteerHistoryItemId(entry),
      })),
    });
    const questionnaireIdentity = identities.admit({
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      sources: [{
        turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
        kind: "stable",
        reference: "native-questionnaire",
      }],
    });
    const questionnaire = {
      kind: "questionnaire" as const, observedAt: 4, publicItemId: questionnaireIdentity.itemId,
      entry: {
        threadId: fixtureIdentityValues.WorkbenchThreadId.thread, turnId: fixtureIdentityValues.WorkbenchTurnId.turn, itemId: "native-questionnaire", requestKey: "request",
        insertAfterItemId: null, insertAfterItemIndex: null, resolvedAt: 4,
        request: { id: "1", title: "", summary: "", submitLabel: "", questions: [] },
        response: { answers: {} },
      },
    };
    repository.settle([{ kind: "steer", entry: steer, observedAt: 4, publicItemId: steerIdentity.itemId }, questionnaire]);
    const roots = database.prepare("SELECT id, public_id, item_position FROM thread_items ORDER BY item_position").all();
    assert.deepEqual(roots.map((row) => (row as { public_id: string }).public_id), [questionnaireIdentity.itemId]);
    repository.settle([{ kind: "steer", entry: interrupted, observedAt: 5, publicItemId: steerIdentity.itemId }, questionnaire]);
    assert.deepEqual(database.prepare("SELECT id, public_id, item_position FROM thread_items ORDER BY item_position").all(), roots);
    assert.deepEqual(heldSteerRows(database), [
      { public_id: steerIdentity.itemId, entry_key: "request", state: "interrupted", error_text: null },
    ]);
  } finally {
    database.close();
  }
});

test("held steers persist outside the transcript, never fall back to pending, end undelivered with their turn, and stay dismissed", () => {
  const { database, repository } = createRepository();
  try {
    const turnId = fixtureIdentityValues.WorkbenchTurnId.turn;
    repository.settle([threadObservation(), { ...turnObservation("turn", 0), state: "inProgress", endedAt: null, durationMs: null }]);
    const identities = new WorkbenchTranscriptIdentityRepository(database);
    const held = (entryKey: string): StoredSteerEntry => ({
      attemptedAt: 3, canonicalItemId: null, clientUserMessageId: `${entryKey}-client`, entryKey, error: null,
      input: [{ type: "text", text: entryKey, text_elements: [] }], requestId: null, resolvedAt: null,
      status: "pending", threadId: fixtureIdentityValues.WorkbenchThreadId.thread, turnId,
    });
    const record = (entry: StoredSteerEntry) => {
      const { itemId } = identities.admit({
        threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
        sources: [{ turnId, kind: "stable", reference: entry.entryKey }],
      });
      repository.settle([{ kind: "steer", entry, observedAt: 4, publicItemId: itemId }]);
      return itemId;
    };
    const heldState = (itemId: string) => heldSteerRows(database).find(row => row.public_id === itemId)?.state ?? null;

    const delivered = record(held("delivered"));
    const undelivered = record(held("undelivered"));
    assert.equal(heldState(delivered), "pending");
    assert.equal(heldState(undelivered), "pending");
    assert.equal(projectWorkbenchTranscriptItems(repository.read({ threadId: "thread", turnLimit: 1 })!.rows).success, true);
    assert.deepEqual(database.prepare("SELECT public_id FROM thread_items").all(), []);
    record({ ...held("delivered"), status: "sent", resolvedAt: 5 });
    record(held("delivered"));
    assert.equal(heldState(delivered), null, "delivery retires the hold and late pending news cannot revive it");

    repository.settle([{ ...turnObservation("turn", 0), state: "interrupted" }]);
    assert.equal(heldState(undelivered), "interrupted");
    record(held("undelivered"));
    assert.equal(heldState(undelivered), "interrupted");

    record({ ...held("undelivered"), status: "dismissed", resolvedAt: 6 });
    record({ ...held("undelivered"), status: "interrupted", resolvedAt: 7 });
    assert.equal(heldState(undelivered), "dismissed");
    const projected = projectWorkbenchTranscriptItems(repository.read({ threadId: "thread", turnLimit: 1 })!.rows);
    assert.equal(projected.success, true);
    if (!projected.success) throw new Error("Held steer projection failed.");
    assert.deepEqual(projected.data.map(({ item }) => item.id), [delivered]);
    const item = projected.data[0].item;
    assert.deepEqual(item.type === "userMessage" ? getWorkbenchInputState(item) : null, { kind: "steer", status: "sent" });
  } finally {
    database.close();
  }
});

test("a delivered steer enters the transcript where it was delivered, after work recorded while it was held", () => {
  const { database, repository } = createRepository();
  try {
    const threadId = fixtureIdentityValues.WorkbenchThreadId.thread;
    const turnId = fixtureIdentityValues.WorkbenchTurnId.turn;
    repository.settle([threadObservation(), { ...turnObservation("turn", 0), state: "inProgress", endedAt: null, durationMs: null }]);
    const reasoning = (id: string, observedAt: number): WorkbenchTranscriptAtomicObservation => ({
      kind: "item", threadId, turnId, lifecycle: "completed", observedAt,
      item: { type: "reasoning", id, summary: [id], content: [] },
    });
    const { itemId } = new WorkbenchTranscriptIdentityRepository(database).admit({
      threadId, sources: [{ turnId, kind: "stable", reference: "steer" }],
    });
    const steer: StoredSteerEntry = {
      itemId, attemptedAt: 3, canonicalItemId: null, clientUserMessageId: "client", entryKey: itemId, error: null,
      input: [{ type: "text", text: "late thought", text_elements: [] }], requestId: null, resolvedAt: null,
      status: "pending", threadId, turnId,
    };
    repository.settle([reasoning("before", 2)]);
    repository.settle([{ kind: "steer", entry: steer, observedAt: 3, publicItemId: itemId }]);
    repository.settle([reasoning("while-held", 4)]);
    repository.settle([{ kind: "steer", entry: { ...steer, status: "sent", canonicalItemId: itemId, resolvedAt: 5 }, observedAt: 5, publicItemId: itemId }]);
    const snapshot = repository.read({ threadId: "thread", turnLimit: 1 })!;
    assert.deepEqual(rootsWithReferences(snapshot)
      .sort((left, right) => left.item_position - right.item_position)
      .map(({ reference }) => reference), ["before", "while-held", "steer"]);
    assert.deepEqual(snapshot.rows.threadHeldSteers, []);
  } finally {
    database.close();
  }
});

test("a steer delivered under the provider's own message identity retires its held copy", () => {
  const { database, repository } = createRepository();
  try {
    const turnId = fixtureIdentityValues.WorkbenchTurnId.turn;
    repository.settle([threadObservation(), { ...turnObservation("turn", 0), state: "inProgress", endedAt: null, durationMs: null }]);
    const held: StoredSteerEntry = {
      itemId: "held-steer", attemptedAt: 3, canonicalItemId: null, clientUserMessageId: "client", entryKey: "request",
      error: null, input: [{ type: "text", text: "delivered later", text_elements: [] }], requestId: "1",
      resolvedAt: null, status: "pending", threadId: fixtureIdentityValues.WorkbenchThreadId.thread, turnId,
    };
    // Codex-shaped: no public item id, so each status picks its own source identity.
    repository.settle([{ kind: "steer", entry: held, observedAt: 3 }]);
    assert.deepEqual(heldSteerRows(database).map(({ entry_key, state }) => ({ entry_key, state })), [{ entry_key: "request", state: "pending" }]);
    repository.settle([{ kind: "steer", entry: { ...held, status: "sent", canonicalItemId: "native-message", resolvedAt: 4 }, observedAt: 4 }]);
    repository.settle([{ ...turnObservation("turn", 0), state: "completed" }]);
    const states = database.prepare("SELECT delivery_state AS state FROM thread_item_user_messages").all();
    assert.deepEqual(states, [{ state: "delivered" }]);
    assert.deepEqual(heldSteerRows(database), []);
  } finally {
    database.close();
  }
});

test("stale turn usage discovery finds ended turns whose usage is missing, outdated or taken before they ended", () => {
  const { database, repository } = createRepository();
  try {
    const turn = (threadId: string, overrides: Partial<Extract<WorkbenchTranscriptAtomicObservation, { kind: "turn" }>> = {}) => ({
      ...turnObservation(threadId, 0, threadId), startedAt: 100, createdAt: 100, endedAt: 200, ...overrides,
    });
    const usage = (threadId: string, observedAt: number, usageDataVersion = WORKBENCH_STATS_USAGE_DATA_VERSION) => ({
      kind: "turnTokenUsage" as const, observedAt, usageDataVersion,
      threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
      turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(threadId),
      cumulative: { cacheWriteInputTokens: 0, cachedInputTokens: 0, inputTokens: 1, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1 },
    });
    const threads = ["current", "early", "outdated", "missing", "running", "old"];
    repository.settle([
      ...threads.map(threadId => threadObservation(threadId)),
      turn("current"), usage("current", 250),
      turn("early"), usage("early", 150),
      turn("outdated"), usage("outdated", 250, WORKBENCH_STATS_USAGE_DATA_VERSION - 1),
      turn("missing"),
      turn("running", { state: "inProgress", endedAt: null, durationMs: null }),
      turn("old", { startedAt: 10, createdAt: 10, endedAt: 20 }),
    ]);
    assert.deepEqual(repository.readStaleTurnUsageThreadIds("codex", 50), ["early", "missing", "outdated"]);
    assert.deepEqual(repository.readStaleTurnUsageThreadIds("opencode", 50), []);
  } finally {
    database.close();
  }
});

test("a thread's native sessions list once each, in the order its turns first ran them", () => {
  const { database, repository } = createRepository();
  try {
    const native = (value: string) => fixtureIdentitySchemas.NativeThreadIdSchema.parse(value);
    repository.settle([
      threadObservation(),
      { ...turnObservation("turn-a", 0), nativeThreadId: native("session-b") },
      { ...turnObservation("turn-b", 1), nativeThreadId: native("session-a") },
      { ...turnObservation("turn-c", 2), nativeThreadId: native("session-b") },
    ]);
    assert.deepEqual(repository.readTurnNativeThreadIds("thread", "codex"), ["session-b", "session-a"]);
  } finally {
    database.close();
  }
});

test("re-recording a model response keeps its earliest request and first output while filling completion", () => {
  const { database, repository } = createRepository();
  try {
    const timing = (requestedAt: number | null, firstOutputAt: number | null, completedAt: number | null) => ({
      kind: "modelResponse" as const, modelResponse: "r1", requestedAt, firstOutputAt, completedAt, usage: null,
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
    });
    repository.settle([threadObservation(), turnObservation("turn", 0), timing(null, 40, null)]);
    repository.settle([timing(10, 50, 90)]);
    repository.settle([timing(30, null, 120)]);
    assert.deepEqual(database.prepare(`
      SELECT model_response, requested_at, first_output_at, completed_at FROM thread_turn_model_responses WHERE turn_id = ?
    `).all("turn"), [{ model_response: "r1", requested_at: 10, first_output_at: 40, completed_at: 90 }]);
  } finally {
    database.close();
  }
});

test("a response's usage keeps each count's largest report, so partial or out-of-order reports never shrink it", () => {
  const { database, repository } = createRepository();
  try {
    const report = (usage: { inputTokens?: number; cachedInputTokens?: number; cacheWriteInputTokens?: number; outputTokens?: number } | null) => ({
      kind: "modelResponse" as const, modelResponse: "r1", requestedAt: null, firstOutputAt: null, completedAt: null, usage,
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
    });
    repository.settle([threadObservation(), turnObservation("turn", 0),
      report({ inputTokens: 50_000, cachedInputTokens: 40_000, cacheWriteInputTokens: 9_000, outputTokens: 1 })]);
    repository.settle([report({ outputTokens: 900 })]);
    repository.settle([report({ inputTokens: 50_000, cachedInputTokens: 40_000, cacheWriteInputTokens: 9_000, outputTokens: 1 })]);
    repository.settle([report(null)]);
    assert.deepEqual(database.prepare(`
      SELECT input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens FROM thread_turn_model_responses WHERE turn_id = ?
    `).all("turn"), [{ input_tokens: 50_000, cached_input_tokens: 40_000, cache_write_input_tokens: 9_000, output_tokens: 900 }]);
  } finally {
    database.close();
  }
});

test("turn usage settlement keeps context while replacing cumulative token updates", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([
      threadObservation(),
      turnObservation("turn", 0),
      {
        kind: "turnUsageContext",
        model: "gpt-5.4",
        observedAt: 3,
        serviceTier: "fast",
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
      },
      {
        cumulative: {
          cacheWriteInputTokens: 0,
          cachedInputTokens: 20,
          inputTokens: 100,
          outputTokens: 30,
          reasoningOutputTokens: 10,
          totalTokens: 130,
        },
        kind: "turnTokenUsage",
        observedAt: 4,
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
        usageDataVersion: 2,
      },
      {
        cumulative: {
          cacheWriteInputTokens: 5,
          cachedInputTokens: 40,
          inputTokens: 200,
          outputTokens: 60,
          reasoningOutputTokens: 20,
          totalTokens: 260,
        },
        kind: "turnTokenUsage",
        observedAt: 5,
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
        usageDataVersion: 2,
      },
    ]);
    assert.deepEqual(database.prepare(`
      SELECT model, service_tier, cumulative_input_tokens, cumulative_cached_input_tokens,
        cumulative_cache_write_input_tokens, cumulative_output_tokens,
        cumulative_reasoning_output_tokens, cumulative_total_tokens, usage_data_version
      FROM thread_turn_usage WHERE turn_id = ?
    `).get("turn"), {
      cumulative_cache_write_input_tokens: 5,
      cumulative_cached_input_tokens: 40,
      cumulative_input_tokens: 200,
      cumulative_output_tokens: 60,
      cumulative_reasoning_output_tokens: 20,
      cumulative_total_tokens: 260,
      model: "gpt-5.4",
      service_tier: "fast",
      usage_data_version: 2,
    });
  } finally {
    database.close();
  }
});

test("provider scopes preserve directly recorded items omitted by later snapshots", () => {
  const { database, repository } = createRepository();
  const observedTurn = turnObservation("turn", 0);
  const message = (
    id: string,
    text: string,
    observedAt: number,
  ): WorkbenchTranscriptAtomicObservation => ({
    kind: "item",
    threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
    lifecycle: "completed",
    observedAt,
    item: withWorkbenchThreadItemIdentity(
      { id, memoryCitation: null, delivery: null, questions: null, phase: "commentary", text, type: "agentMessage" },
      getCodexItemIdentityKind({ id }),
    ),
  });
  const command = {
    kind: "item",
    threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
    lifecycle: "completed",
    observedAt: 4,
    item: {
      aggregatedOutput: "done",
      command: "echo done",
      commandActions: [],
      cwd: "C:/project",
      durationMs: 1,
      exitCode: 0,
      id: "command",
      pluginId: null,
      processId: null,
      scriptPath: null,
      source: "agent",
      status: "completed",
      type: "commandExecution",
    },
  } satisfies WorkbenchTranscriptAtomicObservation;
  const before = message("item-1", "before", 3);
  const canonicalBefore = message("before", "before", 6);
  const after = message("after", "after", 5);
  try {
    repository.settle([threadObservation(), observedTurn, before, command, after]);
    repository.settle([providerTurnScope([observedTurn, canonicalBefore, after], ["turn"])]);

    assert.deepEqual(
      rootsWithReferences(repository.read({ threadId: "thread", turnLimit: 1 })!)
        .map(({ reference, item_position }) => [reference, item_position]),
      [["before", 0], ["command", 1], ["after", 2]],
    );
  } finally {
    database.close();
  }
});

test("Workbench tools' row facts are stored in their structured content, while other servers' metadata stays as sent", () => {
  const { database, repository } = createRepository();
  const facts = { "workbench/row": { subagentIdentities: [{ name: "Teasel" }] } };
  const call = (id: string, server: string): Extract<WorkbenchTranscriptAtomicObservation, { kind: "item" }> => ({
    kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
    turnId: fixtureIdentityValues.WorkbenchTurnId.turn, lifecycle: "completed", observedAt: 3,
    item: { type: "mcpToolCall", id, server, tool: "git_arc_adopt", arguments: {}, status: "completed", error: null, durationMs: 1,
      appContext: null, pluginId: null, readOnlyHint: null,
      result: { content: [{ type: "text", text: "adopted" }], structuredContent: { kind: "success" }, _meta: { ...facts, other: 1 } } },
  });
  try {
    repository.settle([threadObservation(), turnObservation("turn", 0), call("own", "wb"), call("foreign", "github")]);
    const reread = projectWorkbenchTranscript(new WorkbenchTranscriptRepository(database).read({ threadId: "thread", turnLimit: 1 })!);
    assert.ok(reread.success);
    const result = (server: string) => {
      const item = reread.data.turns[0]!.items.find(candidate => candidate.type === "mcpToolCall" && candidate.server === server);
      return item?.type === "mcpToolCall" ? item.result : null;
    };
    assert.deepEqual(result("wb"), {
      content: [{ type: "text", text: "adopted" }],
      structuredContent: { kind: "success", subagentIdentities: [{ name: "Teasel" }] }, _meta: { other: 1 },
    }, "rows read row facts where they always have, so storage, delivery and expiry stay unchanged");
    assert.deepEqual(result("github")?._meta, { ...facts, other: 1 });
    assert.deepEqual(result("github")?.structuredContent, { kind: "success" });
  } finally {
    database.close();
  }
});

test("retains callable grouping, provider metadata and recorded CLI arguments but never persists live patch previews", () => {
  const { database, repository } = createRepository();
  const item: Extract<WorkbenchTranscriptAtomicObservation, { kind: "item" }> = {
    kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
    turnId: fixtureIdentityValues.WorkbenchTurnId.turn, lifecycle: "streaming", observedAt: 3,
    item: {
      type: "dynamicToolCall", id: "native-patch", namespace: "opencode", tool: "patch",
      arguments: { patchText: "input" }, status: "inProgress", contentItems: null, success: null, durationMs: null,
      toolCallGroupId: "parent", metadata: { files: [{ file: "src/a.ts", additions: 1 }] },
      patchPreview: [{ path: "transient.ts", kind: { type: "add" } }],
    },
  };
  try {
    repository.settle([threadObservation(), turnObservation("turn", 0), item]);
    const projection = projectWorkbenchTranscript(repository.read({ threadId: "thread", turnLimit: 1 })!);
    assert.ok(projection.success);
    const actual = projection.data.turns[0].items[0];
    assert.equal(actual.type, "dynamicToolCall");
    if (actual.type !== "dynamicToolCall") assert.fail("missing native tool");
    assert.equal(actual.toolCallGroupId, "parent");
    assert.deepEqual(actual.metadata, { files: [{ file: "src/a.ts", additions: 1 }] });
    assert.equal(actual.patchPreview, undefined);
    const result = { content: [{ type: "text", text: "full child output" }, { type: "image", data: "base64", mimeType: "image/png" }],
      structuredContent: { rows: [1, 2] }, _meta: { source: "retained" } };
    const child: Extract<WorkbenchTranscriptAtomicObservation, { kind: "item" }> = {
      ...item, lifecycle: "completed", observedAt: 4,
      item: { type: "mcpToolCall", id: "child", server: "wb", tool: "rg", arguments: { args: ["needle"] },
        toolCallGroupId: "parent", status: "failed", result, error: { message: "reported failure" },
        durationMs: 3, appContext: null, pluginId: null, readOnlyHint: null, cliArgv: ["rg", "--", "needle"] },
    };
    repository.settle([child]);
    assert.ok(item.item.type === "dynamicToolCall");
    repository.settle([{ ...item, observedAt: 5, item: { ...item.item, status: "completed", success: true } }]);
    const reopened = new WorkbenchTranscriptRepository(database);
    const reread = projectWorkbenchTranscript(reopened.read({ threadId: "thread", turnLimit: 1 })!);
    assert.ok(reread.success);
    const retained = reread.data.turns[0].items.find(candidate => candidate.type === "mcpToolCall");
    assert.ok(retained?.type === "mcpToolCall");
    assert.deepEqual(retained.result, result);
    assert.equal(retained.toolCallGroupId, "parent");
    assert.equal(retained.status, "failed");
    assert.deepEqual(retained.cliArgv, ["rg", "--", "needle"]);
  } finally {
    database.close();
  }
});

for (const providerStatus of ["completed", "failed"] as const) {
  test(`provider ${providerStatus} truth replaces a weak synthetic operation settlement`, () => {
    const { database, repository } = createRepository();
    const syntheticTurn = {
      ...turnObservation("turn", 0),
      durationMs: 3_000,
      endedAt: 5,
      startedAt: 2,
      state: "interrupted" as const,
    };
    const item = (
      status: "completed" | "failed",
      observedAt: number,
    ): Extract<WorkbenchTranscriptAtomicObservation, { kind: "item" }> => ({
      kind: "item",
      threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
      turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
      lifecycle: "completed",
      observedAt,
      item: {
        appContext: null,
        arguments: {},
        durationMs: status === "completed" && observedAt > 5 ? 9_000 : null,
        error: status === "failed" ? { message: "provider failure" } : null,
        id: "operation",
        pluginId: null,
        readOnlyHint: true,
        result: status === "completed" && observedAt > 5
          ? { _meta: null, content: [{ text: "provider result", type: "text" }], structuredContent: null }
          : null,
        server: "wb",
        status,
        tool: "request_user_input",
        type: "mcpToolCall",
      },
    });
    try {
      repository.settle([
        threadObservation(),
        providerTurnScope([syntheticTurn, item("completed", 5)], ["turn"]),
      ]);
      const synthetic = repository.read({ threadId: "thread", turnLimit: 1 })!;
      const stableItemId = synthetic.rows.threadItems[0]?.id;
      assert.ok(stableItemId);

      const providerTurn = {
        ...turnObservation("turn", 0),
        durationMs: 9_000,
        endedAt: 11,
        startedAt: 2,
        state: providerStatus,
      };
      repository.settle([
        providerTurnScope([providerTurn, item(providerStatus, 11)], ["turn"]),
      ]);

      const repaired = repository.read({ threadId: "thread", turnLimit: 1 })!;
      assert.deepEqual(repaired.turns.map(({ duration_ms, ended_at, started_at, state }) => ({
        durationMs: duration_ms,
        endedAt: ended_at,
        startedAt: started_at,
        state,
      })), [{
        durationMs: 9_000,
        endedAt: 11,
        startedAt: 2,
        state: providerStatus,
      }]);
      assert.deepEqual(rootsWithReferences(repaired).map(({ id, item_position, reference }) => ({
        id,
        itemPosition: item_position,
        sourceId: reference,
      })), [{
        id: stableItemId,
        itemPosition: 0,
        sourceId: "operation",
      }]);
      assert.deepEqual(repaired.rows.threadOperationToolSources.map(({ source_revision, state }) => ({
        revision: source_revision,
        state,
      })), [{ revision: 1, state: providerStatus }]);
      assert.deepEqual(
        repaired.rows.threadOperationCallableToolSources.map(({ error_text, source_revision, state }) => ({
          error: error_text,
          revision: source_revision,
          state,
        })),
        [{
          error: providerStatus === "failed" ? "provider failure" : null,
          revision: 1,
          state: providerStatus,
        }],
      );
      const projection = projectWorkbenchTranscript(repaired);
      assert.ok("data" in projection);
      const projectedItem = projection.data.turns[0]?.items[0];
      assert.equal(projectedItem?.type, "mcpToolCall");
      assert.equal(projectedItem?.type === "mcpToolCall" ? projectedItem.status : null, providerStatus);
      assert.deepEqual(
        projectedItem?.type === "mcpToolCall" ? projectedItem.result?.content[0] ?? null : null,
        providerStatus === "completed" ? { text: "provider result", type: "text" } : null,
      );
      assert.deepEqual(database.pragma("foreign_key_check"), []);
    } finally {
      database.close();
    }
  });
}

test("provider settlement converts retained bodies before reconciliation without requiring a browser read", () => {
  const { database, repository } = createRepository();
  try {
    const message = (id: string) => withWorkbenchThreadItemIdentity({
      id, type: "agentMessage" as const, text: "retained commentary", phase: "commentary" as const,
      memoryCitation: null, delivery: null, questions: null,
    }, id === "item-1" ? "provisional" : "stable");
    repository.settle([threadObservation(), turnObservation("older", 0), turnObservation("turn", 1), {
      kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["older"], lifecycle: "completed", observedAt: 3,
      item: { id: "older-reasoning", type: "reasoning", summary: ["older"], content: [] },
    }, {
      kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], lifecycle: "completed", observedAt: 4,
      item: message("item-1"),
    }]);
    const identities = new WorkbenchThreadIdentityRepository(database);
    const thread = identities.resolve({ threadId: fixtureIdentitySchemas.ThreadReferenceSchema.parse("native-thread") })!;
    const turn = identities.resolveTurn({ threadId: thread.threadId, turnId: fixtureIdentitySchemas.TurnReferenceSchema.parse("turn") })!;
    const items = new WorkbenchTranscriptIdentityRepository(database);
    items.admit({
      threadId: thread.threadId,
      sources: [{ turnId: turn.turnId, kind: "provisional", reference: "item-1" }],
    });
    const target = items.admit({
      threadId: thread.threadId,
      sources: [{ turnId: turn.turnId, kind: "stable", reference: "canonical-message" }],
    });
    const original = database.prepare(`
      SELECT i.id, i.item_position FROM thread_items i
      JOIN workbench_transcript_item_source_aliases a ON a.item_identity_id = i.public_id
      WHERE a.reference = 'item-1'
    `).get();
    const incoming: WorkbenchTranscriptAtomicObservation = {
      kind: "item", threadId: thread.threadId, turnId: turn.turnId, publicItemId: target.itemId,
      lifecycle: "completed", observedAt: 5, item: message("canonical-message"),
    };
    const scope = providerTurnScope([
      { ...turnObservation("turn", 1, thread.threadId), turnId: turn.turnId },
      incoming,
    ], [turn.turnId], thread.threadId);
    assert.throws(() => repository.settle([scope, { ...incoming, threadId: fixtureIdentityValues.WorkbenchThreadId["wrong-owner"] }]));
    assert.ok(database.prepare(`
      SELECT i.public_id FROM thread_items i
      JOIN workbench_transcript_item_source_aliases a ON a.item_identity_id = i.public_id
      WHERE a.reference = 'item-1'
    `).get(), "Failed settlement must preserve the original admitted body");
    repository.settle([scope]);
    repository.settle([scope]);
    const snapshot = new WorkbenchTranscriptRepository(database).read({
      threadId: thread.threadId, turnIds: [turn.turnId], turnLimit: 1,
    })!;
    assert.equal(snapshot.rows.threadItems.length, 1);
    assert.deepEqual(snapshot.rows.threadItems.map(({ id, item_position }) => ({ id, item_position })), [original]);
    assert.equal(snapshot.rows.threadItems[0]!.public_id, target.itemId);
    assert.equal(snapshot.rows.threadItemAssistantMessages[0]!.text, message("canonical-message").text);
    for (const itemId of ["item-1", "canonical-message", target.itemId]) {
      assert.equal(new WorkbenchTranscriptIdentityRepository(database).resolve({
        threadId: thread.threadId, turnId: turn.turnId, itemId: fixtureIdentitySchemas.ItemReferenceSchema.parse(itemId),
      })?.itemId, target.itemId);
    }
    assert.ok(database.prepare(`
      SELECT i.public_id FROM thread_items i
      JOIN workbench_transcript_item_source_aliases a ON a.item_identity_id = i.public_id
      WHERE a.reference = 'older-reasoning'
    `).get(), "Other turns must remain untouched");
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally {
    database.close();
  }
});

test("native plan item observations do not create durable transcript rows", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), turnObservation("turn", 0)]);
    repository.settle([{
      kind: "item",
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
      lifecycle: "completed",
      observedAt: 3,
      item: { id: "native-plan", type: "plan", text: "unsupported" },
    }]);

    const snapshot = repository.read({ threadId: "thread", turnLimit: 1 })!;
    assert.deepEqual(snapshot.rows.threadItems, []);
  } finally {
    database.close();
  }
});

for (const repeatedSource of [false, true]) {
  test(`provider repetition preserves one admitted body and its neighbours (same source ${repeatedSource})`, (context) => {
    const { database, repository } = createRepository();
    const warnings = context.mock.method(console, "warn", () => undefined);
    try {
      const turn = turnObservation("turn", 0);
      repository.settle([threadObservation(), turn]);
      const identities = new WorkbenchTranscriptIdentityRepository(database);
      const observation = (id: string, text: string): Extract<WorkbenchTranscriptAtomicObservation, { kind: "item" }> => ({
        kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], lifecycle: "completed", observedAt: 3,
        publicItemId: identities.admit({
          threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], sources: [{ turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], reference: id, kind: getCodexItemIdentityKind({ id }) }],
        }).itemId,
        item: withWorkbenchThreadItemIdentity({
          id,
          memoryCitation: null,
          delivery: null,
          questions: null,
          phase: "commentary",
          text,
          type: "agentMessage",
        }, getCodexItemIdentityKind({ id })),
      });
      const before = observation("before", "before");
      const stored = observation("canonical", "first step");
      const after = observation("after", "after");
      repository.settle([before, stored, after]);
      const originalRows = repository.read({ threadId: "thread", turnLimit: 1 })!.rows.threadItems;
      const alias = repeatedSource ? stored : observation("item-1", "first step");
      const updated = observation("canonical", "first step, then second step");
      const scope = providerTurnScope([turn, before, alias, updated, after], ["turn"]);
      for (let pass = 0; pass < 2; pass++) {
        repository.settle([scope]);
        const snapshot = repository.read({ threadId: "thread", turnLimit: 1 })!;
        assert.deepEqual(snapshot.rows.threadItems.map(({ id, public_id, item_position }) => ({ id, public_id, item_position })),
          originalRows.map(({ id, public_id, item_position }) => ({ id, public_id, item_position })));
        const projection = projectWorkbenchTranscript(snapshot);
        assert.ok("data" in projection);
        assert.deepEqual(projection.data.turns[0]!.items.map((item) => item.type === "agentMessage" ? item.text : null),
          ["before", "first step, then second step", "after"]);
        assert.equal(identities.resolve({ threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], itemId: fixtureIdentitySchemas.ItemReferenceSchema.parse(alias.item.id) })?.itemId, stored.publicItemId);
        assert.deepEqual(database.pragma("foreign_key_check"), []);
      }
      assert.equal(warnings.mock.callCount(), repeatedSource ? 2 : 0,
        "Expected same-fact overlap is not malformed provider input.");
    } finally { database.close(); }
  });
}

for (const residual of [false, true]) {
  for (const aggregateHasBody of [false, true]) {
    test(`reasoning aggregate preserves admitted canonical sources (residual ${residual}, stored aggregate ${aggregateHasBody})`, (context) => {
      const { database, repository } = createRepository();
      const warnings = context.mock.method(console, "warn", () => undefined);
      try {
        const turn = turnObservation("turn", 0);
        repository.settle([threadObservation(), turn]);
        const identities = new WorkbenchTranscriptIdentityRepository(database);
        const reasoning = (id: string, summary: string[]): Extract<WorkbenchTranscriptAtomicObservation, { kind: "item" }> => {
          const identity = identities.admit({
            threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], sources: [{ turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], reference: id, kind: getCodexItemIdentityKind({ id }) }],
          });
          return {
            kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], publicItemId: identity.itemId,
            lifecycle: "completed", observedAt: 3,
            item: withWorkbenchThreadItemIdentity({ id, type: "reasoning", summary, content: [] }, getCodexItemIdentityKind({ id })),
          };
        };
        const alpha = reasoning("rs-alpha", ["alpha"]);
        const beta = reasoning("rs-beta", ["beta"]);
        repository.settle([alpha, beta]);
        const before = repository.read({ threadId: "thread", turnLimit: 1 })!.rows.threadItems;
        const aggregate = reasoning("item-1", ["alpha", "beta", ...(residual ? ["new thought"] : [])]);
        if (aggregateHasBody) repository.settle([aggregate]);
        const replacement = providerTurnScope([turn, aggregate], ["turn"]);
        repository.settle([replacement]);
        repository.settle([replacement]);
        const snapshot = repository.read({ threadId: "thread", turnLimit: 1 })!;
        assert.deepEqual(snapshot.rows.threadItems.slice(0, 2).map(({ id, public_id, item_position }) => (
          { id, public_id, item_position }
        )), before.map(({ id, public_id, item_position }) => ({ id, public_id, item_position })));
        const projection = projectWorkbenchTranscript(snapshot);
        assert.ok("data" in projection);
        const items = projection.data.turns[0]!.items;
        assert.deepEqual(items.map(({ id }) => id), [
          alpha.publicItemId, beta.publicItemId, ...(residual ? [aggregate.publicItemId] : []),
        ]);
        assert.deepEqual(items.flatMap((item) => item.type === "reasoning" ? item.summary.filter(Boolean) : []),
          ["alpha", "beta", ...(residual ? ["new thought"] : [])]);
        assert.equal(identities.resolve({ threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], itemId: fixtureIdentitySchemas.ItemReferenceSchema.parse("item-1") })?.itemId, aggregate.publicItemId,
          "One aggregate cannot become an alias of multiple canonical items.");
        assert.deepEqual(database.pragma("foreign_key_check"), []);
        assert.equal(warnings.mock.callCount(), 0, "Aggregate and direct evidence may represent the same reasoning.");
      } finally { database.close(); }
    });
  }
}

for (const targetHasBody of [false, true]) {
  test(`same-fact reconciliation preserves source references and body evidence (target body ${targetHasBody})`, () => {
    const { database, repository } = createRepository();
    try {
      const turn = turnObservation("turn", 0);
      repository.settle([threadObservation(), turn]);
      const identities = new WorkbenchTranscriptIdentityRepository(database);
      const source = identities.admit({
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], sources: [{ turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], reference: "item-1", kind: "provisional" }],
      });
      const target = identities.admit({
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], sources: [{ turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], reference: "message", kind: "stable" }],
      });
      const observation = (publicItemId: string, id: string): WorkbenchTranscriptAtomicObservation => ({
        kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], publicItemId: fixtureIdentitySchemas.WorkbenchItemIdSchema.parse(publicItemId),
        lifecycle: "completed", observedAt: 3,
        item: withWorkbenchThreadItemIdentity({
          id, type: "agentMessage", text: "one fact", phase: "commentary",
          memoryCitation: null, delivery: null, questions: null,
        }, id === "item-1" ? "provisional" : "stable"),
      });
      repository.settle([observation(source.itemId, "item-1")]);
      const sourceRoot = repository.read({ threadId: "thread", turnLimit: 1 })!.rows.threadItems[0]!;
      repository.settle([{
        kind: "nativeEvidence", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], itemId: source.itemId,
        harnessId: "codex", nativeLocation: "C:/project", nativeThreadId: fixtureIdentityValues.NativeThreadId["native-thread"],
        nativeTurnId: fixtureIdentityValues.NativeTurnId["turn"], nativeItemId: fixtureIdentityValues.NativeItemId["item-1"], nativeEventId: null, clientId: null,
        nativeSequence: null, recordKind: "event", payloadJson: '{"fact":"retained"}', recordedAt: 3,
      }]);
      if (targetHasBody) repository.settle([observation(target.itemId, "message")]);
      const before = repository.read({ threadId: "thread", turnLimit: 1 })!;
      const expectedRootId = targetHasBody
        ? before.rows.threadItems.find(({ public_id }) => public_id === target.itemId)!.id
        : sourceRoot.id;
      const recovery = providerTurnScope([turn, observation(target.itemId, "message")], ["turn"]);
      repository.settle([recovery]);
      repository.settle([recovery]);
      repository.settle([providerTurnScope([
        turn, observation(source.itemId, "item-1"), observation(target.itemId, "message"),
      ], ["turn"])]);
      const snapshot = repository.read({ threadId: "thread", turnLimit: 1 })!;
      const survivorId = snapshot.rows.threadItems[0]!.public_id;
      assert.deepEqual(snapshot.rows.threadItems.map(({ id }) => id), [expectedRootId]);
      assert.equal(snapshot.rows.threadItemAssistantMessages[0]?.text, "one fact");
      const reloadedIdentities = new WorkbenchTranscriptIdentityRepository(database);
      for (const itemId of ["item-1", "message"]) {
        assert.equal(reloadedIdentities.resolve({ threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], itemId: fixtureIdentitySchemas.ItemReferenceSchema.parse(itemId) })?.itemId, survivorId);
      }
      assert.deepEqual(database.prepare("SELECT item_id, payload_json FROM transcript_native_records").all(), [
        { item_id: expectedRootId, payload_json: '{"fact":"retained"}' },
      ]);
    } finally {
      database.close();
    }
  });
}

test("recovery merges a same-fact item named by its own public id into the live survivor", () => {
  const { database, repository } = createRepository();
  try {
    const turn = turnObservation("turn", 0);
    repository.settle([threadObservation(), turn]);
    const identities = new WorkbenchTranscriptIdentityRepository(database);
    const threadId = fixtureIdentityValues.WorkbenchThreadId["thread"];
    const turnId = fixtureIdentityValues.WorkbenchTurnId["turn"];
    const admit = (reference: string) => identities.admit({ threadId, sources: [{ turnId, reference, kind: "stable" }] }).itemId;
    const observation = (itemId: string): WorkbenchTranscriptAtomicObservation => ({
      kind: "item", threadId, turnId, publicItemId: fixtureIdentitySchemas.WorkbenchItemIdSchema.parse(itemId),
      lifecycle: "completed", observedAt: 3,
      item: { id: itemId, type: "agentMessage", text: "API Error: offline", phase: null, memoryCitation: null, delivery: null, questions: null },
    });
    const live = admit("assistant:line-uuid:text:0");
    repository.settle([observation(live)]);
    // Like the provider adapter, each recovery admits its reference afresh before naming the item.
    const recover = () => repository.settle([providerTurnScope([turn, observation(admit("assistant:message-id:0"))], ["turn"])]);
    recover();
    recover();
    const snapshot = repository.read({ threadId: "thread", turnLimit: 1 })!;
    assert.deepEqual(snapshot.rows.threadItems.map(({ public_id }) => public_id), [live]);
    assert.equal(identities.resolve({ threadId, turnId, itemId: fixtureIdentitySchemas.ItemReferenceSchema.parse("assistant:message-id:0") })?.itemId, live);
  } finally {
    database.close();
  }
});

for (const scenario of [
  { current: ["before", "after"], evidence: ["before", "missing", "after"], expected: ["before", "missing", "after"] },
  { current: ["before", "local", "after"], evidence: ["before", "missing", "after"], expected: ["before", "local", "after", "missing"] },
  { current: ["after"], evidence: ["first", "second", "after"], expected: ["first", "second", "after"] },
  { current: ["before", "after"], evidence: ["before", "first", "second", "after"], expected: ["before", "first", "second", "after"] },
]) {
  test(`recovery inserts missing items only into a confirmed canonical gap (${scenario.current.join(", ")})`, () => {
    const { database, repository } = createRepository();
    const observedTurn = turnObservation("turn", 0);
    const message = (id: string): WorkbenchTranscriptAtomicObservation => ({
      kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], lifecycle: "completed", observedAt: 3,
      item: {
        id, type: "agentMessage", text: id, phase: "commentary",
        memoryCitation: null, delivery: null, questions: null,
      },
    });
    try {
      repository.settle([threadObservation(), observedTurn, ...scenario.current.map(message)]);
      const before = repository.read({ threadId: "thread", turnLimit: 1 })!;
      const recovery = providerTurnScope([
        observedTurn, ...scenario.evidence.map(message),
      ], ["turn"]);
      const invalid: WorkbenchTranscriptAtomicObservation = {
        kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
        turnId: fixtureIdentityValues.WorkbenchTurnId.turn, lifecycle: "completed", observedAt: 4,
        item: { id: scenario.current[0]!, type: "contextCompaction" },
      };
      assert.throws(() => repository.settle([recovery, invalid]));
      assert.deepEqual(repository.read({ threadId: "thread", turnLimit: 1 }), before);
      repository.settle([recovery]);
      repository.settle([recovery]);
      assert.deepEqual(rootsWithReferences(repository.read({ threadId: "thread", turnLimit: 1 })!)
        .map(({ reference }) => reference), scenario.expected);
    } finally {
      database.close();
    }
  });
}

test("complete provider scopes preserve admitted facts and placement", () => {
  const { database, repository } = createRepository();
  const failedSteer: StoredSteerEntry = {
    attemptedAt: 8,
    canonicalItemId: null,
    clientUserMessageId: "failed-client",
    entryKey: "failed-entry",
    error: "delivery failed",
    input: [{ text: "failed steer", text_elements: [], type: "text" }],
    requestId: "steer-request",
    resolvedAt: 9,
    status: "failed",
    threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
    turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
  };
  const questionnaire = {
    kind: "questionnaire",
    entry: {
      insertAfterItemId: "command",
      insertAfterItemIndex: 4,
      itemId: "questionnaire",
      request: {
        id: "questionnaire-request",
        questions: [{
          allowOther: false,
          header: "Choice",
          id: "choice",
          isSecret: false,
          options: [],
          question: "Pick one",
        }],
        submitLabel: "Submit",
        summary: "Choose",
        title: "Questionnaire",
      },
      requestKey: "questionnaire-request",
      resolvedAt: 7,
      response: { answers: { choice: { answers: ["one"] } } },
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
    },
    observedAt: 7,
  } satisfies WorkbenchTranscriptAtomicObservation;
  const command = {
    kind: "item",
    threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
    lifecycle: "completed",
    observedAt: 6,
    item: {
      aggregatedOutput: "done",
      command: "echo done",
      commandActions: [],
      cwd: "C:/project",
      durationMs: 1,
      exitCode: 0,
      id: "command",
      pluginId: null,
      processId: null,
      scriptPath: null,
      source: "agent",
      status: "completed",
      type: "commandExecution",
    },
  } satisfies WorkbenchTranscriptAtomicObservation;
  const browse = {
    kind: "browse",
    asset: {
      byteLength: 12,
      digest: "b".repeat(64),
      mimeType: "image/png",
      storageKey: `/api/transcript-assets/codex/dGhyZWFk/${"b".repeat(64)}.png`,
    },
    entry: {
      action: "snapshot",
      actionIndex: 0,
      assetUrl: `/api/transcript-assets/codex/dGhyZWFk/${"b".repeat(64)}.png`,
      commandItemId: "command",
      durationMs: 1,
      entryKey: "browse",
      recordedAt: 10,
      session: "session",
      state: "completed",
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
    },
  } satisfies WorkbenchTranscriptAtomicObservation;
  const user = {
    kind: "item",
    threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
    lifecycle: "completed",
    observedAt: 3,
    timeline: {
      completedAt: 3,
      firstSeenAt: 2,
      itemId: "user",
      lastSeenAt: 3,
      startedAt: 2,
    },
    item: {
      clientId: "initial-client",
      content: [{ text: "start", text_elements: [], type: "text" }],
      id: "user",
      type: "userMessage",
    },
  } satisfies WorkbenchTranscriptAtomicObservation;
  const reasoningA = {
    kind: "item",
    threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
    lifecycle: "completed",
    observedAt: 4,
    item: { content: [], id: "rs-a", summary: ["alpha"], type: "reasoning" },
  } satisfies WorkbenchTranscriptAtomicObservation;
  const reasoningB = {
    kind: "item",
    threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
    lifecycle: "completed",
    observedAt: 5,
    item: { content: ["beta"], id: "rs-b", summary: [], type: "reasoning" },
  } satisfies WorkbenchTranscriptAtomicObservation;
  const answer = {
    kind: "item",
    threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
    lifecycle: "completed",
    observedAt: 12,
    item: {
      id: "answer",
      memoryCitation: null,
      delivery: null,
      questions: null,
      phase: "final_answer",
      text: "done",
      type: "agentMessage",
    },
  } satisfies WorkbenchTranscriptAtomicObservation;
  try {
    repository.settle([canonicalWindow([
      threadObservation(),
      turnObservation("turn", 0),
      user,
      {
        ...user,
        observedAt: 4,
        timeline: {
          completedAt: 4,
          firstSeenAt: 4,
          itemId: "item-1",
          lastSeenAt: 4,
          startedAt: 4,
        },
        item: { ...user.item, id: "item-1" },
      },
      reasoningA,
      command,
      reasoningB,
      {
        ...reasoningA,
        observedAt: 6,
        item: {
          content: ["beta"],
          id: "item-2",
          summary: ["alpha"],
          type: "reasoning",
        },
      },
      questionnaire,
      { kind: "steer", entry: failedSteer, observedAt: 9 },
      {
        kind: "item",
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
        lifecycle: "interrupted",
        observedAt: 10,
        item: {
          changes: [],
          id: "workbench-file-failure",
          status: "failed",
          type: "fileChange",
          workbenchFailureKind: "unclaimed",
        },
      },
      {
        kind: "item",
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
        lifecycle: "completed",
        observedAt: 11,
        item: {
          id: "stale",
          memoryCitation: null,
          delivery: null,
          questions: null,
          phase: "commentary",
          text: "stale",
          type: "agentMessage",
        },
      },
      answer,
      browse,
    ], ["turn"])]);

    repository.settle([{
      kind: "nativeEvidence", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], itemId: fixtureIdentitySchemas.ItemReferenceSchema.parse("item-2"),
      harnessId: "codex", nativeLocation: "C:/project", nativeThreadId: fixtureIdentityValues.NativeThreadId["native-thread"],
      nativeTurnId: fixtureIdentityValues.NativeTurnId["turn"], nativeItemId: fixtureIdentityValues.NativeItemId["item-2"], nativeEventId: null, clientId: null,
      nativeSequence: null, recordKind: "snapshot", payloadJson: '{"aggregate":true}', recordedAt: 19,
    }]);
    const replacement = providerTurnScope([
      turnObservation("turn", 0),
      {
        ...user,
        observedAt: 20,
        timeline: undefined,
        item: { ...user.item, id: "user" },
      },
      {
        ...reasoningA,
        observedAt: 20,
        item: {
          content: ["beta"],
          id: "rs-a",
          summary: ["alpha"],
          type: "reasoning",
        },
      },
      { ...command, observedAt: 20 },
      {
        ...answer,
        observedAt: 20,
        item: { ...answer.item, id: "answer" },
      },
    ], ["turn"]);
    repository.settle([replacement]);
    repository.settle([replacement]);

    const snapshot = repository.read({ threadId: "thread", turnLimit: 1 });
    assert.ok(snapshot);
    assert.deepEqual(
      rootsWithReferences(snapshot).map(({ reference, item_position }) => [reference, item_position]),
      [
        ["user", 0],
        ["item-1", 1],
        ["rs-a", 2],
        ["command", 3],
        ["rs-b", 4],
        ["item-2", 5],
        ["questionnaire", 6],
        ["workbench-file-failure", 7],
        ["stale", 8],
        ["answer", 9],
      ],
    );
    // The undelivered steer is held beside the transcript and survives provider replacement untouched.
    assert.deepEqual(snapshot.rows.threadHeldSteers.map(({ entry_key, state }) => ({ entry_key, state })), [
      { entry_key: failedSteer.entryKey, state: "failed" },
    ]);
    assert.equal(snapshot.rows.threadBrowseEntries.length, 1);
    assert.equal(snapshot.rows.transcriptAssets.length, 1);
    assert.equal(snapshot.rows.threadItemInteractions.length, 1);
    assert.equal(snapshot.rows.threadItemFileChanges[0]?.workbench_failure_kind, "unclaimed");
    assert.deepEqual(database.prepare(`
      SELECT link_kind, turn_id, item_id, native_item_id, payload_json FROM transcript_native_records
    `).all(), [{
      link_kind: "item", turn_id: "turn", item_id: rootForReference(snapshot, "item-2")!.id,
      native_item_id: "item-2", payload_json: '{"aggregate":true}',
    }]);
    const sourceIdsByItemId = new Map(rootsWithReferences(snapshot).map(({ id, reference }) => [id, reference]));
    assert.deepEqual(snapshot.rows.threadItemTimelines.map((timeline) => ({
      completedAt: timeline.completed_at,
      firstSeenAt: timeline.first_seen_at,
      lastSeenAt: timeline.last_seen_at,
      sourceId: sourceIdsByItemId.get(timeline.item_id),
      startedAt: timeline.started_at,
    })).sort((left, right) => String(left.sourceId).localeCompare(String(right.sourceId))), [
      {
        completedAt: 4,
        firstSeenAt: 4,
        lastSeenAt: 4,
        sourceId: "item-1",
        startedAt: 4,
      },
      {
        completedAt: 3,
        firstSeenAt: 2,
        lastSeenAt: 3,
        sourceId: "user",
        startedAt: 2,
      },
    ]);
    assert.deepEqual(snapshot.rows.threadItemTimelineAliases, []);
  } finally {
    database.close();
  }
});

test("complete provider scopes keep metadata-only turns unmaterialized", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([providerTurnScope([
      threadObservation(),
      turnObservation("metadata", 0),
      turnObservation("loaded", 1),
      {
        kind: "item",
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["loaded"],
        lifecycle: "completed",
        observedAt: 5,
        item: {
          id: "answer",
          memoryCitation: null,
          delivery: null,
          questions: null,
          phase: "final_answer",
          text: "done",
          type: "agentMessage",
        },
      },
    ], ["loaded"])]);

    assert.equal(repository.read({ threadId: "thread", turnIds: ["metadata"], turnLimit: 1 }), null);
    assert.deepEqual(
      rootsWithReferences(repository.read({ threadId: "thread", turnIds: ["loaded"], turnLimit: 1 })!)
        .map(({ reference }) => reference),
      ["answer"],
    );
  } finally {
    database.close();
  }
});

test("settled questionnaires may reuse one provider request key across turns", () => {
  const { database, repository } = createRepository();
  const questionnaire = (
    turnId: string,
    itemId: string,
    resolvedAt: number,
  ): WorkbenchTranscriptAtomicObservation => ({
    kind: "questionnaire",
    entry: {
      insertAfterItemId: null,
      insertAfterItemIndex: null,
      itemId,
      request: {
        id: `request-${turnId}`,
        questions: [{
          allowOther: false,
          header: "Choice",
          id: "choice",
          isSecret: false,
          options: [],
          question: "Pick one",
        }],
        submitLabel: "Submit",
        summary: "Choose",
        title: "Questionnaire",
      },
      requestKey: "reused",
      resolvedAt,
      response: { answers: { choice: { answers: [turnId] } } },
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(turnId),
    },
    observedAt: resolvedAt,
  });
  try {
    repository.settle([canonicalWindow([
      threadObservation(),
      turnObservation("older", 0),
      turnObservation("newer", 1),
      questionnaire("older", "question-older", 3),
      questionnaire("newer", "question-newer", 5),
    ], ["older", "newer"])]);

    const snapshot = repository.read({ threadId: "thread", turnLimit: 2 });
    assert.ok(snapshot);
    const sourceIdsByItemId = new Map(rootsWithReferences(snapshot).map(({ id, reference }) => [id, reference]));
    assert.deepEqual(
      snapshot.rows.threadItemInteractions
        .map(({ item_id, request_key }) => [sourceIdsByItemId.get(item_id), request_key])
        .sort(([left], [right]) => String(left).localeCompare(String(right))),
      [
        ["question-newer", "reused"],
        ["question-older", "reused"],
      ],
    );
    assert.deepEqual(
      rootsWithReferences(snapshot)
        .map(({ reference, turn_id }) => [reference, turn_id])
        .sort(([left], [right]) => left.localeCompare(right)),
      [
        ["question-newer", "newer"],
        ["question-older", "older"],
      ],
    );
  } finally {
    database.close();
  }
});

test("hydration pages keep full turn metadata and load only the requested immutable item window", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([canonicalWindow([
      threadObservation(),
      ...[0, 1, 2].flatMap((turnIndex): WorkbenchTranscriptAtomicObservation[] => [
        turnObservation(`turn-${turnIndex}`, turnIndex),
        {
          kind: "item",
          threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
          turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(`turn-${turnIndex}`),
          lifecycle: "completed",
          observedAt: turnIndex + 10,
          item: {
            type: "agentMessage",
            id: `message-${turnIndex}`,
            text: `message ${turnIndex}`,
            phase: turnIndex === 2 ? "final_answer" : "commentary",
            memoryCitation: null,
            delivery: null,
            questions: null,
          },
        },
      ]),
    ], ["turn-0", "turn-1", "turn-2"])]);

    const latest = repository.read({ threadId: "thread", turnLimit: 1 });
    assert.ok(latest);
    assert.deepEqual(latest.turns.map(({ id }) => id), ["turn-0", "turn-1", "turn-2"]);
    assert.deepEqual(latest.loadedTurnIds, ["turn-2"]);
    assert.deepEqual(rootsWithReferences(latest).map(({ reference, item_position }) => [reference, item_position]), [["message-2", 0]]);
    assert.equal(latest.hasPreviousTurns, true);

    const previous = repository.read({ threadId: "thread", beforeTurnIndex: 2, turnLimit: 1 });
    assert.ok(previous);
    assert.deepEqual(previous.loadedTurnIds, ["turn-1"]);
    assert.deepEqual(rootsWithReferences(previous).map(({ reference, item_position }) => [reference, item_position]), [["message-1", 0]]);
    assert.equal(previous.hasPreviousTurns, true);

    const exact = repository.read({ threadId: "thread", turnIds: ["turn-0", "turn-2"], turnLimit: 1 });
    assert.ok(exact);
    assert.deepEqual(exact.loadedTurnIds, ["turn-0", "turn-2"]);
    assert.deepEqual(rootsWithReferences(exact).map(({ reference }) => reference), ["message-0", "message-2"]);
    assert.equal(exact.hasPreviousTurns, false);
  } finally {
    database.close();
  }
});

test("a row credit spends one row per slice of a long stretch of agent work and may start inside its oldest turn", () => {
  const { database, repository } = createRepository();
  try {
    const threadId = fixtureIdentityValues.WorkbenchThreadId["thread"];
    const item = (turn: string, observedAt: number, value: ThreadItem): WorkbenchTranscriptAtomicObservation => ({
      kind: "item", threadId, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(turn), lifecycle: "completed", observedAt, item: value,
    });
    const message = (turn: string, observedAt: number, id: string) => item(turn, observedAt, {
      type: "agentMessage", id, text: id, phase: "commentary", memoryCitation: null, delivery: null, questions: null,
    } as ThreadItem);
    const thinking = (turn: string, observedAt: number, id: string) => item(turn, observedAt,
      { type: "reasoning", id, summary: [id], content: [] } as ThreadItem);
    // turn-0: one message; turn-1: two messages, then forty reasoning steps, then a closing message.
    repository.settle([canonicalWindow([
      threadObservation(), turnObservation("turn-0", 0), message("turn-0", 1, "opening"),
      turnObservation("turn-1", 1), message("turn-1", 10, "early-a"), message("turn-1", 11, "early-b"),
      ...Array.from({ length: 40 }, (_, index) => thinking("turn-1", 20 + index, `step-${index}`)),
      message("turn-1", 100, "closing"),
    ], ["turn-0", "turn-1"])]);

    const window = repository.read({ threadId: "thread", turnLimit: 4, itemCredit: 3 })!;
    assert.deepEqual(window.loadedTurnIds, ["turn-1"]);
    const references = rootsWithReferences(window).map(({ reference }) => reference);
    assert.deepEqual([references.length, references[0], references.at(-1)], [33, "step-8", "closing"],
      "three rows: the closing message and the run's two newest slices");
    assert.equal(window.hasPreviousTurns, true, "the cut turn's earlier items stay in older pages");

    assert.deepEqual(repository.read({ threadId: "thread", turnLimit: 4, itemCredit: 7 })!.loadedTurnIds, ["turn-0", "turn-1"]);
  } finally {
    database.close();
  }
});

test("a row credit of standalone messages trims the latest-turn window to the turns holding those rows", () => {
  const { database, repository } = createRepository();
  try {
    const itemCounts = [1, 1, 2];
    repository.settle([canonicalWindow([
      threadObservation(),
      ...itemCounts.flatMap((count, turnIndex): WorkbenchTranscriptAtomicObservation[] => [
        turnObservation(`turn-${turnIndex}`, turnIndex),
        ...Array.from({ length: count }, (_, position): WorkbenchTranscriptAtomicObservation => ({
          kind: "item",
          threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
          turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(`turn-${turnIndex}`),
          lifecycle: "completed",
          observedAt: turnIndex * 10 + position,
          item: {
            type: "agentMessage",
            id: `message-${turnIndex}-${position}`,
            text: `message ${turnIndex}.${position}`,
            phase: "commentary",
            memoryCitation: null,
            delivery: null,
            questions: null,
          },
        })),
      ]),
    ], ["turn-0", "turn-1", "turn-2"])]);

    const covered = repository.read({ threadId: "thread", turnLimit: 4, itemCredit: 2 })!;
    assert.deepEqual(covered.loadedTurnIds, ["turn-2"]);
    assert.deepEqual(covered.turns.map(({ id }) => id), ["turn-0", "turn-1", "turn-2"]);
    assert.equal(covered.hasPreviousTurns, true);

    assert.deepEqual(repository.read({ threadId: "thread", turnLimit: 4, itemCredit: 3 })!.loadedTurnIds, ["turn-1", "turn-2"]);
    const capped = repository.read({ threadId: "thread", turnLimit: 2, itemCredit: 50 })!;
    assert.deepEqual(capped.loadedTurnIds, ["turn-1", "turn-2"]);
    assert.equal(capped.hasPreviousTurns, true);
    const everything = repository.read({ threadId: "thread", turnLimit: 4, itemCredit: 50 })!;
    assert.deepEqual(everything.loadedTurnIds, ["turn-0", "turn-1", "turn-2"]);
    assert.equal(everything.hasPreviousTurns, false);
    assert.deepEqual(repository.read({ threadId: "thread", turnIds: ["turn-0", "turn-2"], turnLimit: 4, itemCredit: 1 })!.loadedTurnIds,
      ["turn-0", "turn-2"]);
  } finally {
    database.close();
  }
});

test("JIT windows seed independent turns without importing old interactions into existing bodies", () => {
  const { database, repository } = createRepository();
  const turnHistory = Array.from({ length: 9 }, (_, turnIndex) => (
    turnObservation(`turn-${turnIndex}`, turnIndex)
  ));
  const message = (id: string, text: string): WorkbenchTranscriptAtomicObservation => ({
    kind: "item",
    threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    turnId: fixtureIdentityValues.WorkbenchTurnId["turn-8"],
    lifecycle: "completed",
    observedAt: 20,
    item: { id, memoryCitation: null, delivery: null, questions: null, phase: "commentary", text, type: "agentMessage" },
  });
  try {
    repository.settle([canonicalWindow([
      threadObservation(),
      ...turnHistory,
      message("opening", "opening"),
      message("answer", "answer"),
    ], ["turn-8"])]);

    const first = repository.read({ threadId: "thread", turnIds: ["turn-8"], turnLimit: 1 });
    assert.ok(first);
    assert.deepEqual(
      rootsWithReferences(first).map(({ reference, item_position }) => [reference, item_position]),
      [["opening", 0], ["answer", 1]],
    );
    assert.equal(repository.read({ threadId: "thread", turnIds: ["turn-0"], turnLimit: 1 }), null);
    assert.equal(repository.read({ threadId: "thread", turnIds: ["not-imported"], turnLimit: 1 }), null);
    repository.settle([canonicalWindow([
      threadObservation("other"),
      turnObservation("other-turn", 0, "other"),
    ], ["other-turn"], "other")]);
    assert.throws(
      () => repository.read({ threadId: "thread", turnIds: ["other-turn"], turnLimit: 1 }),
      /belongs to thread other/,
    );

    repository.settle([canonicalWindow([
      threadObservation(),
      ...turnHistory,
      message("opening", "opening"),
      {
        kind: "questionnaire",
        entry: {
          insertAfterItemId: "opening",
          insertAfterItemIndex: 0,
          itemId: null,
          request: {
            id: "request",
            questions: [{
              allowOther: false,
              header: "Choice",
              id: "choice",
              isSecret: false,
              options: [{ description: "Pick it", label: "One" }],
              question: "Pick one",
            }],
            submitLabel: "Submit",
            summary: "Choose",
            title: "Questionnaire",
          },
          requestKey: "questionnaire",
          resolvedAt: 21,
          response: { answers: {} },
          threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
          turnId: fixtureIdentityValues.WorkbenchTurnId["turn-8"],
        },
        observedAt: 21,
      },
      message("answer", "answer"),
    ], ["turn-8"])]);

    const inserted = repository.read({ threadId: "thread", turnIds: ["turn-8"], turnLimit: 1 });
    assert.ok(inserted);
    assert.deepEqual(inserted.rows, first.rows);

    repository.settle([canonicalWindow([
      threadObservation(),
      ...turnHistory,
      {
        kind: "item",
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["turn-0"],
        lifecycle: "completed",
        observedAt: 22,
        item: { id: "ancestor", memoryCitation: null, delivery: null, questions: null, phase: "commentary", text: "ancestor", type: "agentMessage" },
      },
    ], ["turn-0"])]);
    const afterAncestor = repository.read({ threadId: "thread", turnIds: ["turn-8"], turnLimit: 1 });
    assert.ok(afterAncestor);
    assert.deepEqual(
      rootsWithReferences(afterAncestor).map(({ reference, item_position }) => [reference, item_position]),
      rootsWithReferences(inserted).map(({ reference, item_position }) => [reference, item_position]),
    );
  } finally {
    database.close();
  }
});

test("an old content stamp never deletes stored turns when importing an independent historical body", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([
      canonicalWindow([
        threadObservation(),
        turnObservation("partial", 2),
        {
          kind: "item",
          threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
          turnId: fixtureIdentityValues.WorkbenchTurnId["partial"],
          lifecycle: "completed",
          observedAt: 3,
          item: { id: "partial-item", memoryCitation: null, delivery: null, questions: null, phase: "commentary", text: "partial", type: "agentMessage" },
        },
      ], ["partial"]),
      canonicalWindow([
        threadObservation("other"),
        turnObservation("other-turn", 0, "other"),
      ], ["other-turn"], "other"),
    ]);
    database.prepare("UPDATE workbench_threads SET transcript_content_version = 1").run();

    repository.settle([{
      kind: "canonicalWindow",
      contentVersion: 3,
      materializedTurnIds: [fixtureIdentityValues.WorkbenchTurnId["older"], fixtureIdentityValues.WorkbenchTurnId["newer"]],
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      observations: [
        threadObservation(),
        turnObservation("older", 0),
        turnObservation("newer", 1),
        {
          kind: "item",
          threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
          turnId: fixtureIdentityValues.WorkbenchTurnId["older"],
          lifecycle: "completed",
          observedAt: 20,
          timeline: {
            aliases: ["message-alias"],
            completedAt: 20,
            firstSeenAt: 10,
            itemId: "message",
            lastSeenAt: 20,
            startedAt: 11,
          },
          item: { id: "message", memoryCitation: null, delivery: null, questions: null, phase: "commentary", text: "complete", type: "agentMessage" },
        },
      ],
    }]);
    const snapshot = repository.read({ threadId: "thread", turnIds: ["older"], turnLimit: 1 });
    assert.ok(snapshot);
    assert.deepEqual(snapshot.turns.map(({ id, turn_index }) => [id, turn_index]), [["older", 0], ["newer", 1], ["partial", 2]]);
    assert.equal(repository.read({ threadId: "thread", turnIds: ["partial"], turnLimit: 1 })?.rows.threadItemAssistantMessages[0]?.text, "partial");
    assert.deepEqual(rootsWithReferences(snapshot).map(({ reference, item_position }) => [reference, item_position]), [["message", 0]]);
    const messageItemId = snapshot.rows.threadItems[0]?.id;
    assert.ok(messageItemId);
    assert.deepEqual(snapshot.rows.threadItemTimelines, [{
      item_id: messageItemId,
      model_response: null,
      first_seen_at: 10,
      last_seen_at: 20,
      started_at: 11,
      completed_at: 20,
    }]);
    assert.deepEqual(snapshot.rows.threadItemTimelineAliases, [{ alias: "message-alias", item_id: messageItemId }]);
    assert.ok(repository.read({ threadId: "other", turnLimit: 1 }));

    assert.throws(() => repository.settle([{
      kind: "canonicalWindow",
      contentVersion: 3,
      materializedTurnIds: [fixtureIdentityValues.WorkbenchTurnId["missing"]],
      threadId: fixtureIdentityValues.WorkbenchThreadId["other"],
      observations: [
        threadObservation("other"),
        {
          kind: "item",
          threadId: fixtureIdentityValues.WorkbenchThreadId["other"],
          turnId: fixtureIdentityValues.WorkbenchTurnId["missing"],
          lifecycle: "completed",
          observedAt: 30,
          item: { id: "invalid", memoryCitation: null, delivery: null, questions: null, phase: "commentary", text: "invalid", type: "agentMessage" },
        },
      ],
    }]), /materializes unknown turn/);
    const other = repository.read({ threadId: "other", turnLimit: 1 });
    assert.ok(other);
    assert.equal(other.thread.transcript_content_version, 1);
    assert.deepEqual(other.turns.map(({ id }) => id), ["other-turn"]);
  } finally {
    database.close();
  }
});

test("collaboration tools preserve native status and relationships through SQLite", () => {
  const { database, repository } = createRepository();
  try {
    const tools = ["spawnAgent", "sendInput", "resumeAgent", "wait", "closeAgent", "sendMessage", "followupTask", "interruptAgent", "listAgents"] as const;
    const statuses = ["inProgress", "completed", "failed", "interrupted"] as const;
    const items: ThreadItem[] = tools.flatMap((tool) => statuses.map((status) => ({
      type: "collabAgentToolCall",
      id: `${tool}-${status}`,
      tool,
      status,
      senderThreadId: "thread",
      receiverThreadIds: ["child"],
      prompt: "follow up",
      model: null,
      reasoningEffort: null,
      agentsStates: { child: { status: "running", message: null } },
    })));
    repository.settle([
      threadObservation(),
      turnObservation("turn", 0),
      ...items.map((item): WorkbenchTranscriptAtomicObservation => ({
        kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], lifecycle: "completed", observedAt: 3, item,
      })),
    ]);
    const snapshot = repository.read({ threadId: "thread", turnLimit: 10 });
    assert.ok(snapshot);
    const projection = projectWorkbenchTranscriptItems(snapshot.rows);
    assert.ok(projection.success);
    assert.deepEqual(projection.data.map(({ item }) => withoutItemId(item)), items.map(withoutItemId));
  } finally {
    database.close();
  }
});

test("unsupported function output retains all parts in opaque storage", () => {
  const { database, repository } = createRepository();
  try {
    const item: ThreadItem = {
      type: "functionCallOutput", id: "output", name: "lookup", namespace: "tools",
      output: [{ type: "input_text", text: "lookup result" }, { type: "input_audio", audio_url: "audio" }],
    };
    repository.settle([
      threadObservation(),
      turnObservation("turn", 0),
      { kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"], turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], lifecycle: "completed", observedAt: 3, item },
    ]);
    const snapshot = repository.read({ threadId: "thread", turnLimit: 10 });
    assert.ok(snapshot);
    assert.deepEqual(snapshot.rows.threadItemUnknown.map(({ safe_json }) => JSON.parse(safe_json)), [item]);
  } finally {
    database.close();
  }
});

test("unsupported items remain opaque and a later invalid observation rolls back the complete settlement", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([canonicalWindow(
      [threadObservation(), turnObservation("turn-0", 0)],
      ["turn-0"],
    )]);
    assert.throws(() => repository.settle([
      {
        kind: "item",
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["turn-0"],
        lifecycle: "completed",
        observedAt: 3,
        item: { type: "imageView", id: "opaque", path: "C:/project/image.png" },
      },
      {
        kind: "item",
        threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
        turnId: fixtureIdentityValues.WorkbenchTurnId["missing"],
        lifecycle: "completed",
        observedAt: 4,
        item: {
          type: "agentMessage",
          id: "invalid",
          text: "no owner",
          phase: null,
          memoryCitation: null,
          delivery: null,
          questions: null,
        },
      },
    ]), /unknown turn owner/);
    const snapshot = repository.read({ threadId: "thread", turnLimit: 10 });
    assert.ok(snapshot);
    assert.deepEqual(snapshot.rows.threadItems, []);

    repository.settle([{
      kind: "item",
      threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
      turnId: fixtureIdentityValues.WorkbenchTurnId["turn-0"],
      lifecycle: "completed",
      observedAt: 5,
      item: { type: "imageView", id: "opaque", path: "C:/project/image.png" },
    }]);
    const settled = repository.read({ threadId: "thread", turnLimit: 10 });
    assert.ok(settled);
    assert.deepEqual(settled.rows.threadItemUnknown.map(({ native_type, safe_json }) => ({
      native_type,
      value: JSON.parse(safe_json),
    })), [{
      native_type: "imageView",
      value: { type: "imageView", id: "opaque", path: "C:/project/image.png" },
    }]);
  } finally {
    database.close();
  }
});

function liveTurn(turnId: string, turnIndex: number): Extract<WorkbenchTranscriptAtomicObservation, { kind: "turn" }> {
  return { ...turnObservation(turnId, turnIndex), state: "inProgress", endedAt: null, durationMs: null };
}

function compaction(
  phase: "started" | "completed" | "failed",
  observedAt: number,
  options: { turnId?: string; reference?: string | null; durationMs?: number; itemId?: WorkbenchItemId } = {},
): Extract<WorkbenchTranscriptObservation, { kind: "contextCompaction" }> {
  return {
    kind: "contextCompaction", phase, observedAt,
    threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(options.turnId ?? "live"),
    reference: options.reference ?? null,
    ...(options.itemId === undefined ? {} : { itemId: options.itemId }),
    ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
  };
}

function compactionEcho(lifecycle: "streaming" | "completed", reference: string, observedAt: number): Extract<WorkbenchTranscriptAtomicObservation, { kind: "item" }> {
  return {
    kind: "item", lifecycle, observedAt,
    threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    turnId: fixtureIdentityValues.WorkbenchTurnId["live"],
    item: { type: "contextCompaction", id: reference },
  };
}

function readCompactions(repository: WorkbenchTranscriptRepository) {
  const projection = projectWorkbenchTranscript(repository.read({ threadId: "thread", turnLimit: 10 })!);
  assert.ok(projection.success);
  const timelines = projection.data.turnHistory.flatMap(entry => entry.itemTimeline ?? []);
  return projection.data.turns.flatMap(turn => turn.items.flatMap(item => {
    if (item.type !== "contextCompaction") return [];
    const timeline = timelines.find(entry => entry.itemId === item.id);
    return [{
      turnId: turn.id, status: item.status,
      startedAt: timeline?.startedAt ?? null, completedAt: timeline?.completedAt ?? null,
    }];
  }));
}

test("a Workbench compaction adopts its later native reference before the provider echo", () => {
  const { database, repository } = createRepository();
  const itemId = fixtureIdentitySchemas.WorkbenchItemIdSchema.parse("00000000-0000-4000-8000-000000000099");
  try {
    repository.settle([
      threadObservation(),
      liveTurn("live", 0),
      compaction("started", 100, { itemId }),
      compaction("started", 110, { itemId, reference: "native-compaction" }),
      compactionEcho("streaming", "native-compaction", 120),
    ]);
    assert.deepEqual(readCompactions(repository), [{
      turnId: "live", status: "inProgress", startedAt: 100, completedAt: null,
    }]);
  } finally {
    database.close();
  }
});

test("item ranges page within one turn by stable cursor without reading the whole turn", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([canonicalWindow([
      threadObservation(),
      turnObservation("turn-0", 0),
      ...Array.from({ length: 5 }, (_, index): WorkbenchTranscriptAtomicObservation => ({
        kind: "item",
        threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
        turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn-0"),
        lifecycle: "completed",
        observedAt: index + 10,
        item: {
          type: "agentMessage",
          id: `message-${index}`,
          text: `message ${index}`,
          phase: "commentary",
          memoryCitation: null,
          delivery: null,
          questions: null,
        },
      })),
    ], ["turn-0"])]);

    const latest = repository.readItemRange({ threadId: "thread", limit: 2 });
    assert.ok(latest);
    assert.deepEqual(
      rootsWithReferences(latest.snapshot).map(({ reference }) => reference),
      ["message-3", "message-4"],
    );
    assert.equal(latest.hasMore, true);

    const older = repository.readItemRange({
      threadId: "thread",
      before: latest.firstCursor,
      limit: 2,
    });
    assert.ok(older);
    assert.deepEqual(
      rootsWithReferences(older.snapshot).map(({ reference }) => reference),
      ["message-1", "message-2"],
    );
    assert.equal(older.hasMore, true);

    assert.throws(() => repository.readItemRange({
      threadId: "thread",
      before: { itemId: "message-4", itemPosition: 0, turnIndex: 0 },
      limit: 2,
    }), /cursor no longer matches/u);

    const references = (range: ReturnType<typeof repository.readItemRange>) =>
      rootsWithReferences(range!.snapshot).map(({ reference }) => reference);
    // A run between two loaded ranges says, on each side, whether it reached its neighbour.
    const bounded = { threadId: "thread", after: older.firstCursor, before: latest.lastCursor };
    const upward = repository.readItemRange({ ...bounded, walk: "newer", limit: 1 });
    assert.deepEqual(references(upward), ["message-2"]);
    assert.deepEqual([upward!.hasMore, upward!.hasNewer], [false, true]);
    const joined = repository.readItemRange({ ...bounded, walk: "newer", limit: 2 });
    assert.deepEqual(references(joined), ["message-2", "message-3"]);
    assert.equal(joined!.hasNewer, false, "nothing remains before the newer bound");
    const downward = repository.readItemRange({ ...bounded, limit: 2 });
    assert.deepEqual([references(downward), downward!.hasMore], [["message-2", "message-3"], false]);

    // A place need not name a stored item: the run fills both ways from it.
    const place = { turnIndex: 0, itemPosition: older.lastCursor!.itemPosition };
    const around = repository.readItemRange({ threadId: "thread", around: place, limit: 2 });
    assert.deepEqual(references(around), ["message-1", "message-2"]);
    assert.deepEqual([around!.hasMore, around!.hasNewer], [true, true]);
    const pastTheEnd = repository.readItemRange({ threadId: "thread", around: { turnIndex: 9, itemPosition: 0 }, limit: 4 });
    assert.deepEqual([references(pastTheEnd), pastTheEnd!.hasMore, pastTheEnd!.hasNewer], [["message-3", "message-4"], true, false]);

    assert.deepEqual(repository.readTurnExtents("thread").map(({ items, turnIndex }) => [turnIndex, items]), [[0, 5]]);

    const publicIds = latest.snapshot.rows.threadItems.map(item => item.public_id);
    const bodies = repository.readItemBodies({ threadId: "thread", itemIds: publicIds });
    assert.deepEqual(rootsWithReferences(bodies).map(({ reference }) => reference), ["message-3", "message-4"]);
    assert.deepEqual(bodies.rows.threadItemAssistantMessages.map(message => message.text), ["message 3", "message 4"]);
    assert.throws(() => repository.readItemBodies({ threadId: "thread", itemIds: [publicIds[0]!, "missing-item"] }),
      /crossed its thread boundary/u, "a partial selection never returns partial bodies");
  } finally {
    database.close();
  }
});

test("provider replay cannot restore expired result or turn payloads", () => {
  const { database, repository } = createRepository();
  const command: Extract<WorkbenchTranscriptAtomicObservation, { kind: "item" }> = {
    kind: "item",
    threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
    turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
    lifecycle: "completed",
    observedAt: 3,
    item: {
      aggregatedOutput: "large result",
      command: "inspect",
      commandActions: [],
      cwd: "C:/project",
      durationMs: 1,
      exitCode: 0,
      id: "command",
      pluginId: null,
      processId: null,
      scriptPath: null,
      source: "agent",
      status: "completed",
      type: "commandExecution",
    },
  };
  const providerReplay = () => providerTurnScope([turnObservation("turn", 0), command], ["turn"]);
  try {
    repository.settle([threadObservation(), providerReplay()]);
    database.prepare(`
      INSERT INTO workbench_thread_states
        (thread_id, thread_kind, title, activity_at, provider_observed)
      VALUES ('thread', 'topLevel', 'Thread', 10, 1)
    `).run();
    database.prepare(`
      INSERT INTO workbench_thread_retention(thread_id, settled_at)
      VALUES ('thread', 10)
      ON CONFLICT(thread_id) DO UPDATE SET settled_at = excluded.settled_at
    `).run();
    const retention = new WorkbenchTranscriptRetentionRepository(database);
    assert.equal(retention.expireResultPayloads({ expiredAt: 1_000, resultCutoff: 100 }), 1);

    repository.settle([providerReplay()]);
    assert.equal(
      database.prepare("SELECT output_text FROM thread_operation_process_sources").pluck().get(),
      null,
    );
    assert.equal(database.prepare("SELECT COUNT(*) FROM thread_item_payload_retention").pluck().get(), 1);

    assert.equal(retention.expireTurnPayloads({ expiredAt: 2_000, transcriptCutoff: 100 }, 10), 1);
    assert.equal(database.prepare("SELECT COUNT(*) FROM thread_items").pluck().get(), 0);

    repository.settle([providerReplay()]);
    assert.equal(database.prepare("SELECT COUNT(*) FROM thread_items").pluck().get(), 0);
    assert.equal(database.prepare("SELECT COUNT(*) FROM thread_turn_payload_retention").pluck().get(), 1);
  } finally {
    database.close();
  }
});

for (const [outcome, reference] of [
  ["completed", "native-compaction"], ["failed", "native-compaction"],
  ["completed", "item-99"], ["failed", "item-99"],
] as const) {
  test(`recovery preserves a ${outcome} compaction's slot and measured state across repository recreation (${reference})`, () => {
    const { database, repository } = createRepository();
    const message = (id: string): Extract<WorkbenchTranscriptAtomicObservation, { kind: "item" }> => ({
      kind: "item", lifecycle: "completed", observedAt: 170,
      threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
      turnId: fixtureIdentityValues.WorkbenchTurnId.live,
      item: { id, type: "reasoning", summary: [id], content: [] },
    });
    try {
      repository.settle([
        threadObservation(), liveTurn("live", 0), message("before"),
        compaction("started", 100, { reference }),
        compaction(outcome, 150, { reference }),
        message("after"),
      ]);
      const initial = repository.read({ threadId: "thread", turnLimit: 1 })!;
      const expectedOrder = initial.rows.threadItems.map(item => item.public_id);
      const expectedState = readCompactions(repository);
      repository.settle([{
        ...compactionEcho("completed", reference, 200),
        item: withWorkbenchThreadItemIdentity({ type: "contextCompaction", id: reference }, "provisional"),
      }]);
      assert.deepEqual(repository.read({ threadId: "thread", turnLimit: 1 })!.rows.threadItems.map(item => item.public_id), expectedOrder);
      assert.deepEqual(readCompactions(repository), expectedState);
      for (const lifecycle of ["streaming", "completed", "completed"] as const) {
        const reopened = new WorkbenchTranscriptRepository(database);
        reopened.settle([providerTurnScope([
          liveTurn("live", 0), message("after"),
          compactionEcho(lifecycle, reference, 200),
          message("before"),
        ], ["live"])]);
        assert.deepEqual(reopened.read({ threadId: "thread", turnLimit: 1 })!.rows.threadItems.map(item => item.public_id), expectedOrder);
        assert.deepEqual(readCompactions(reopened), expectedState);
      }
      repository.settle([providerTurnScope([liveTurn("live", 0), message("before"), message("missing"), message("after")], ["live"])]);
      const recovered = repository.read({ threadId: "thread", turnLimit: 1 })!;
      assert.deepEqual(recovered.rows.threadItems.slice(0, expectedOrder.length).map(item => item.public_id), expectedOrder);
      assert.equal(rootsWithReferences(recovered).at(-1)?.reference, "missing");
      assert.deepEqual(readCompactions(repository), expectedState);
    } finally { database.close(); }
  });
}

test("a reported compaction is in progress from its start and settles with its measured interval", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), liveTurn("live", 0), compaction("started", 100)]);
    assert.deepEqual(readCompactions(repository), [{ turnId: "live", status: "inProgress", startedAt: 100, completedAt: null }]);
    const settled = repository.settle([compaction("completed", 160)]);
    assert.deepEqual(readCompactions(repository), [{ turnId: "live", status: "completed", startedAt: 100, completedAt: 160 }]);
    assert.equal(settled.changes?.[0]?.completedItemIds.length, 1);
  } finally {
    database.close();
  }
});

test("an unreferenced end settles the thread's open compaction even when it began in a finished turn", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), turnObservation("first", 0), compaction("started", 100, { turnId: "first" })]);
    repository.settle([liveTurn("live", 1), compaction("failed", 130)]);
    assert.deepEqual(readCompactions(repository), [{ turnId: "first", status: "failed", startedAt: 100, completedAt: 130 }]);
  } finally {
    database.close();
  }
});

test("an end without an open compaction needs a reference or measured duration before it records one", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), liveTurn("live", 0), compaction("completed", 100)]);
    assert.deepEqual(readCompactions(repository), []);
    repository.settle([compaction("completed", 200, { durationMs: 40 })]);
    assert.deepEqual(readCompactions(repository), [{ turnId: "live", status: "completed", startedAt: 160, completedAt: 200 }]);
  } finally {
    database.close();
  }
});

test("a settled compaction ignores later reports and native echoes", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([
      threadObservation(), liveTurn("live", 0),
      compactionEcho("streaming", "native-compaction", 90),
      compaction("started", 100, { reference: "native-compaction" }),
      compaction("failed", 150, { reference: "native-compaction" }),
    ]);
    repository.settle([
      compaction("completed", 170, { reference: "native-compaction" }),
      compaction("started", 180, { reference: "native-compaction" }),
      compactionEcho("streaming", "native-compaction", 190),
      compactionEcho("completed", "native-compaction", 195),
    ]);
    assert.deepEqual(readCompactions(repository), [{ turnId: "live", status: "failed", startedAt: 100, completedAt: 150 }]);
  } finally {
    database.close();
  }
});

for (const delivered of [false, true]) {
  test(`a handoff recorded at start ${delivered ? "as already delivered is never pending" : "is pending once its compaction completes"}`, () => {
    const { database, repository } = createRepository();
    const itemId = fixtureIdentitySchemas.WorkbenchItemIdSchema.parse("00000000-0000-4000-8000-000000000098");
    try {
      repository.settle([
        threadObservation(), liveTurn("live", 0),
        { ...compaction("started", 100, { itemId }), handoff: { narrativeFrom: null, text: "recovery" }, handoffDelivered: delivered },
      ]);
      assert.equal(repository.readPendingCompactionHandoff("thread"), null, "a running compaction's handoff is never pending");
      repository.settle([compaction("completed", 150, { itemId })]);
      assert.deepEqual(repository.readPendingCompactionHandoff("thread"), delivered ? null : { itemId, text: "recovery" });
    } finally {
      database.close();
    }
  });

  test(`a replacement failure ${delivered ? "cannot undo a delivered handoff" : "retires an undelivered handoff"}`, () => {
    const { database, repository } = createRepository();
    const itemId = fixtureIdentitySchemas.WorkbenchItemIdSchema.parse("00000000-0000-4000-8000-000000000099");
    try {
      repository.settle([
        threadObservation(), liveTurn("live", 0),
        compaction("started", 100, { itemId }),
        { ...compaction("completed", 150, { itemId }), handoff: { narrativeFrom: null, text: "handoff" } },
      ]);
      assert.deepEqual(repository.readPendingCompactionHandoff("thread"), { itemId, text: "handoff" });
      if (delivered) repository.markCompactionHandoffDelivered("thread", itemId, 160);
      repository.settle([compaction("failed", 170, { itemId })]);
      assert.equal(readCompactions(repository)[0]?.status, delivered ? "completed" : "failed");
      assert.equal(repository.readPendingCompactionHandoff("thread"), null);
      repository.settle([compaction("completed", 180, { itemId })]);
      assert.equal(readCompactions(repository)[0]?.status, delivered ? "completed" : "failed",
        "late completion reports cannot revive a failed session swap");
    } finally {
      database.close();
    }
  });
}

test("an unreferenced start adopts the running echo instead of duplicating it", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), liveTurn("live", 0), compactionEcho("streaming", "native-compaction", 90)]);
    repository.settle([compaction("started", 100), compaction("completed", 150)]);
    repository.settle([compactionEcho("completed", "native-compaction", 160)]);
    assert.deepEqual(readCompactions(repository).map(({ status }) => status), ["completed"]);
  } finally {
    database.close();
  }
});

test("a Workbench compaction retires an older one left open in its turn instead of adopting it", () => {
  const { database, repository } = createRepository();
  const stranded = fixtureIdentitySchemas.WorkbenchItemIdSchema.parse("00000000-0000-4000-8000-000000000097");
  const next = fixtureIdentitySchemas.WorkbenchItemIdSchema.parse("00000000-0000-4000-8000-000000000096");
  try {
    repository.settle([threadObservation(), liveTurn("live", 0), compaction("started", 100, { itemId: stranded })]);
    repository.settle([compaction("started", 200, { itemId: next })]);
    repository.settle([compaction("completed", 250, { itemId: next })]);
    assert.deepEqual(readCompactions(repository).map(({ status }) => status), ["failed", "completed"]);
  } finally {
    database.close();
  }
});

test("a turn's end is reported once, whether it arrives alone or inside a provider scope", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), liveTurn("scoped", 0), liveTurn("alone", 1)]);
    const ended = (turnId: string) => [{ threadId: "thread", turnId, state: "completed" }];
    assert.deepEqual(repository.settle([providerTurnScope([turnObservation("scoped", 0)], ["scoped"])]).settledTurns, ended("scoped"));
    assert.deepEqual(repository.settle([providerTurnScope([turnObservation("scoped", 0)], ["scoped"])]).settledTurns, [],
      "re-reading an ended turn is not a new ending");
    assert.deepEqual(repository.settle([turnObservation("alone", 1)]).settledTurns, ended("alone"));
  } finally {
    database.close();
  }
});

test("a compaction outlives its turn for its owner to settle, until a newer compaction starts", () => {
  const { database, repository } = createRepository();
  try {
    repository.settle([threadObservation(), liveTurn("live", 0), compaction("started", 100, { turnId: "live" })]);
    repository.settle([{ ...turnObservation("live", 0), state: "completed", endedAt: 140 }]);
    assert.deepEqual(readCompactions(repository).map(({ status }) => status), ["inProgress"],
      "the agent's turn ending is how a compaction finishes, so the turn must not cut it off");
    repository.settle([compaction("completed", 150, { turnId: "live" })]);
    assert.deepEqual(readCompactions(repository).map(({ status }) => status), ["completed"]);
    repository.settle([liveTurn("next", 1), compaction("started", 200, { reference: "second" })]);
    repository.settle([liveTurn("last", 2), compaction("started", 300, { reference: "third" })]);
    assert.deepEqual(readCompactions(repository).map(({ status }) => status), ["completed", "failed", "inProgress"],
      "a newer compaction starting proves the older one is no longer running");
  } finally {
    database.close();
  }
});

test("abandoned holds on settled turns end undelivered and interrupted, sparing running turns and newer holds", () => {
  const { database, repository } = createRepository();
  try {
    const thread = fixtureIdentityValues.WorkbenchThreadId.thread;
    const held = (entryKey: string, turnId: string, attemptedAt: number): StoredSteerEntry => ({
      attemptedAt, canonicalItemId: null, clientUserMessageId: null, entryKey, error: null,
      input: [{ type: "text", text: entryKey, text_elements: [] }], requestId: null, resolvedAt: null,
      status: "pending", threadId: thread, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(turnId),
    });
    repository.settle([threadObservation(), turnObservation("first", 0), compaction("started", 100, { turnId: "first" })]);
    repository.settle([
      { kind: "steer", entry: held("stale", "first", 110), observedAt: 110 },
      { kind: "steer", entry: held("fresh", "first", 300), observedAt: 300 },
    ]);
    repository.settle([liveTurn("live", 1), { kind: "steer", entry: held("running", "live", 120), observedAt: 120 }]);
    assert.deepEqual(repository.readAbandonedHoldThreadIds(100), []);
    assert.deepEqual(repository.readAbandonedHoldThreadIds(200), [thread]);

    const settled = repository.settle([{ kind: "abandonedHolds", threadId: thread, before: 200, endedAt: 250 }]);
    assert.deepEqual(settled.changedThreadIds, [thread]);
    assert.deepEqual(heldSteerRows(database).map(({ entry_key, state }) => `${entry_key}:${state}`),
      ["stale:interrupted", "fresh:pending", "running:pending"]);
    assert.deepEqual(readCompactions(repository), [{ turnId: "first", status: "failed", startedAt: 100, completedAt: 250 }]);
    assert.deepEqual(repository.readAbandonedHoldThreadIds(200), []);
    assert.deepEqual(repository.settle([{ kind: "abandonedHolds", threadId: thread, before: 200, endedAt: 260 }]).changedThreadIds, []);
  } finally {
    database.close();
  }
});

test("agent messages held for the user survive a restart's abandoned-hold sweep and are counted until they retire", () => {
  const { database, repository } = createRepository();
  try {
    const thread = fixtureIdentityValues.WorkbenchThreadId.thread;
    const held = (entryKey: string, attemptedAt: number): StoredSteerEntry => ({
      attemptedAt, canonicalItemId: null, clientUserMessageId: null, entryKey, error: null,
      input: [{ type: "text", text: entryKey, text_elements: [] }], requestId: null, resolvedAt: null,
      status: "pending", threadId: thread, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("first"),
    });
    repository.settle([threadObservation(), turnObservation("first", 0)]);
    repository.settle([
      { kind: "steer", entry: held(`${HELD_STEER_ENTRY_PREFIXES.agentHold}one`, 110), observedAt: 110 },
      { kind: "steer", entry: held(`${HELD_STEER_ENTRY_PREFIXES.agentHold}two`, 120), observedAt: 120 },
      { kind: "steer", entry: held("stale", 130), observedAt: 130 },
    ]);
    assert.equal(repository.countHeldAgentMessages(thread), 2);
    assert.deepEqual(repository.heldAgentMessageCounts(), { [thread]: 2 });
    repository.settle([{ kind: "abandonedHolds", threadId: thread, before: 200, endedAt: 250 }]);
    assert.deepEqual(heldSteerRows(database).map(({ entry_key, state }) => `${entry_key}:${state}`),
      [`${HELD_STEER_ENTRY_PREFIXES.agentHold}one:pending`, `${HELD_STEER_ENTRY_PREFIXES.agentHold}two:pending`, "stale:interrupted"]);
    assert.deepEqual(repository.readAbandonedHoldThreadIds(200), []);
    repository.settle([{ kind: "steer", entry: { ...held(`${HELD_STEER_ENTRY_PREFIXES.agentHold}one`, 110), status: "dismissed", resolvedAt: 300 },
      publicItemId: fixtureIdentitySchemas.WorkbenchItemIdSchema.parse(heldSteerRows(database)[0].public_id), observedAt: 300 }]);
    assert.equal(repository.countHeldAgentMessages(thread), 1);
  } finally {
    database.close();
  }
});

test("stranded compaction holds end undelivered even while a questionnaire waits, sparing other holds and compactions", () => {
  const { database, repository } = createRepository();
  try {
    const thread = fixtureIdentityValues.WorkbenchThreadId.thread;
    const first = fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("first");
    const held = (entryKey: string, attemptedAt: number): StoredSteerEntry => ({
      attemptedAt, canonicalItemId: null, clientUserMessageId: null, entryKey, error: null,
      input: [{ type: "text", text: entryKey, text_elements: [] }], requestId: null, resolvedAt: null,
      status: "pending", threadId: thread, turnId: first,
    });
    repository.settle([threadObservation(), turnObservation("first", 0), compaction("started", 100, { turnId: "first" })]);
    repository.settle([
      { kind: "steer", entry: held("compaction:stranded", 110), observedAt: 110 },
      { kind: "steer", entry: held("compaction:owned", 300), observedAt: 300 },
      { kind: "steer", entry: held("questionnaire:virtual", 120), observedAt: 120 },
    ]);
    database.prepare(`
      INSERT INTO workbench_thread_states (thread_id, thread_kind, title, activity_at, provider_observed)
      SELECT thread_id, 'topLevel', '', 0, 1 FROM thread_turns WHERE id = ?
    `).run(first);
    database.prepare(`
      INSERT INTO workbench_thread_questionnaires (id, thread_id, turn_id, request_key, request_id, title, summary, submit_label)
      VALUES ('question', ?, ?, 'request', 'request', 'Question', '', 'Submit')
    `).run(thread, first);

    assert.deepEqual(repository.readAbandonedHoldThreadIds(100, "compactionQueue"), [], "newer holds are still owned");
    assert.deepEqual(repository.readAbandonedHoldThreadIds(200, "compactionQueue"), [thread], "a waiting questionnaire keeps no compaction hold");
    const settled = repository.settle([{ kind: "abandonedHolds", scope: "compactionQueue", threadId: thread, before: 200, endedAt: 250 }]);
    assert.deepEqual(settled.changedThreadIds, [thread]);
    assert.deepEqual(heldSteerRows(database).map(({ entry_key, state }) => `${entry_key}:${state}`),
      ["compaction:stranded:interrupted", "compaction:owned:pending", "questionnaire:virtual:pending"]);
    assert.deepEqual(readCompactions(repository).map(({ status }) => status), ["inProgress"]);
    assert.deepEqual(repository.readAbandonedHoldThreadIds(200, "compactionQueue"), [], "only virtual and owned holds remain");
  } finally {
    database.close();
  }
});

test("usage-limit queue holds survive their turn's end and cold-start sweep until a later wake delivers them", () => {
  const { database, repository } = createRepository();
  try {
    const thread = fixtureIdentityValues.WorkbenchThreadId.thread;
    const live = fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("live");
    repository.settle([threadObservation(), liveTurn("live", 0)]);
    repository.settle([{ kind: "steer", entry: {
      attemptedAt: 110, canonicalItemId: null, clientUserMessageId: "client",
      entryKey: `${HELD_STEER_ENTRY_PREFIXES.usageLimit}client`, error: null,
      input: [{ type: "text", text: "wait", text_elements: [] }], requestId: null, resolvedAt: null,
      status: "pending", threadId: thread, turnId: live, dispatchSequence: 0,
    }, observedAt: 110 }]);
    repository.settle([{ ...turnObservation("live", 0), state: "interrupted", endedAt: 150 }]);
    assert.deepEqual(heldSteerRows(database).map(({ entry_key, state }) => `${entry_key}:${state}`),
      [`${HELD_STEER_ENTRY_PREFIXES.usageLimit}client:pending`]);
    assert.deepEqual(repository.readAbandonedHoldThreadIds(200), []);
    repository.settle([{ kind: "abandonedHolds", threadId: thread, before: 200, endedAt: 250 }]);
    assert.deepEqual(heldSteerRows(database).map(({ entry_key, state }) => `${entry_key}:${state}`),
      [`${HELD_STEER_ENTRY_PREFIXES.usageLimit}client:pending`]);
  } finally {
    database.close();
  }
});

test("steers on a turn that ends while a questionnaire waits stay virtual until the questionnaire leaves", () => {
  const { database, repository } = createRepository();
  try {
    const thread = fixtureIdentityValues.WorkbenchThreadId.thread;
    const live = fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("live");
    repository.settle([threadObservation(), liveTurn("live", 0), { kind: "steer", entry: {
      attemptedAt: 110, canonicalItemId: null, clientUserMessageId: null, entryKey: "steer", error: null,
      input: [{ type: "text", text: "steer", text_elements: [] }], requestId: null, resolvedAt: null,
      status: "pending", threadId: thread, turnId: live,
    }, observedAt: 110 }]);
    database.prepare(`
      INSERT INTO workbench_thread_states (thread_id, thread_kind, title, activity_at, provider_observed)
      SELECT thread_id, 'topLevel', '', 0, 1 FROM thread_turns WHERE id = ?
    `).run(live);
    database.prepare(`
      INSERT INTO workbench_thread_questionnaires (id, thread_id, turn_id, request_key, request_id, title, summary, submit_label)
      VALUES ('question', ?, ?, 'request', 'request', 'Question', '', 'Submit')
    `).run(thread, live);
    const steerState = () => heldSteerRows(database).map(({ state }) => state);

    repository.settle([{ ...turnObservation("live", 0), state: "interrupted", endedAt: 150 }]);
    assert.deepEqual(steerState(), ["pending"], "the interrupted turn's steer waits for the answer");
    assert.deepEqual(repository.readAbandonedHoldThreadIds(200), [], "a restart keeps it too");

    database.prepare("DELETE FROM workbench_thread_questionnaires WHERE id = 'question'").run();
    assert.deepEqual(repository.readAbandonedHoldThreadIds(200), [thread]);
    repository.settle([{ kind: "abandonedHolds", threadId: thread, before: 200, endedAt: 250 }]);
    assert.deepEqual(steerState(), ["interrupted"], "once nothing will answer it, it ends undelivered");
  } finally {
    database.close();
  }
});

test("the owner that routes a message adopts its admission hold, so one hold shows from receipt to delivery", () => {
  const { database, repository } = createRepository();
  try {
    const thread = fixtureIdentityValues.WorkbenchThreadId.thread;
    const live = fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("live");
    const held = (entryKey: string, clientUserMessageId: string | null): StoredSteerEntry => ({
      attemptedAt: 110, canonicalItemId: null, clientUserMessageId, entryKey, error: null,
      input: [{ type: "text", text: "steer", text_elements: [] }], requestId: null, resolvedAt: null,
      status: "pending", threadId: thread, turnId: live,
    });
    const rows = () => database.prepare("SELECT public_id, entry_key, state, client_id FROM thread_held_steers ORDER BY id").all() as {
      public_id: string; entry_key: string; state: string; client_id: string | null;
    }[];
    repository.settle([threadObservation(), liveTurn("live", 0)]);

    repository.settle([{ kind: "steer", entry: held(heldSteerEntryKey("admission", "m1"), "m1"), observedAt: 110 }]);
    const [admitted] = rows();
    repository.settle([{ kind: "steer", entry: held("turn-steer-client:m1", "m1"), observedAt: 120 }]);
    assert.deepEqual(rows(), [{ ...admitted, entry_key: "turn-steer-client:m1" }], "a provider's hold adopts it by client id");
    repository.settle([{ kind: "steer", entry: { ...held("turn-steer-client:m1", "m1"), status: "sent", canonicalItemId: "delivered", resolvedAt: 130 }, observedAt: 130 }]);
    assert.deepEqual(rows(), [], "delivery retires the adopted hold");

    repository.settle([{ kind: "steer", entry: held(heldSteerEntryKey("admission", "m2"), "m2"), observedAt: 140 }]);
    const [queued] = rows();
    repository.settle([{
      kind: "steer", entry: held(heldSteerEntryKey("compaction", "m2"), "queue"),
      publicItemId: fixtureIdentitySchemas.WorkbenchItemIdSchema.parse(queued.public_id), observedAt: 150,
    }]);
    assert.deepEqual(rows(), [{ ...queued, entry_key: heldSteerEntryKey("compaction", "m2"), client_id: "queue" }],
      "a Workbench owner adopts it by item id under its own key and delivery identity");

    repository.settle([{ kind: "steer", entry: held("other-steer", "m2"), observedAt: 160 }]);
    assert.equal(rows().length, 2, "only admission and answer holds are adopted by client id");
  } finally {
    database.close();
  }
});

test("the owner that delivers a background answer adopts its answer hold under its own key, as it would an admission hold", () => {
  const { database, repository } = createRepository();
  try {
    const thread = fixtureIdentityValues.WorkbenchThreadId.thread;
    const live = fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("live");
    const held = (entryKey: string, clientUserMessageId: string): StoredSteerEntry => ({
      attemptedAt: 110, canonicalItemId: null, clientUserMessageId, entryKey, error: null,
      input: [{ type: "text", text: "answer", text_elements: [] }], requestId: null, resolvedAt: null,
      status: "pending", threadId: thread, turnId: live,
    });
    const rows = () => database.prepare("SELECT public_id, entry_key, client_id FROM thread_held_steers ORDER BY id").all() as {
      public_id: string; entry_key: string; client_id: string | null;
    }[];
    repository.settle([threadObservation(), liveTurn("live", 0)]);

    repository.settle([{ kind: "steer", entry: held(heldSteerEntryKey("answer", "mcp:a:1"), "mcp:a"), observedAt: 110 }]);
    const [steered] = rows();
    repository.settle([{ kind: "steer", entry: held("turn-steer-client:mcp:a", "mcp:a"), observedAt: 120 }]);
    assert.deepEqual(rows(), [{ ...steered, entry_key: "turn-steer-client:mcp:a" }], "a provider's steer takes it by client id");

    repository.settle([{ kind: "steer", entry: held(heldSteerEntryKey("answer", "mcp:b:1"), "mcp:b"), observedAt: 130 }]);
    const virtual = rows()[1]!;
    repository.settle([{
      kind: "steer", entry: held(heldSteerEntryKey("questionnaire", "mcp:b"), "mcp:b"),
      publicItemId: fixtureIdentitySchemas.WorkbenchItemIdSchema.parse(virtual.public_id), observedAt: 140,
    }]);
    assert.deepEqual(rows()[1], { ...virtual, entry_key: heldSteerEntryKey("questionnaire", "mcp:b") },
      "a virtual steer takes it by item id, so its admission no longer counts it as unrouted");
  } finally {
    database.close();
  }
});

test("the input that delivers a background answer records its questionnaire right after itself, never where the answer was sent", () => {
  const { database, repository } = createRepository();
  try {
    const thread = fixtureIdentityValues.WorkbenchThreadId.thread;
    const live = fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("live");
    repository.settle([threadObservation(), liveTurn("live", 0)]);
    const store = new WorkbenchThreadBackgroundQuestionnaireStore(database);
    const ask = (requestKey: string) => store.execute({
      kind: "ask", threadId: thread, requestKey, askedAfterItemId: "lead-in", at: 100,
      questions: buildWorkbenchQuestionnaireRequest({ id: requestKey, waiting: false, questions: [
        { id: "db", header: "", question: "Which?", options: [{ label: "pg", description: "Postgres" }] },
      ] }).questions,
    }).added!;
    const response = { answers: { db: { answers: ["pg"] } } };
    const answerInput = (id: number) => createWorkbenchQuestionnaireResponseInput(response, {
      questionnaire: id, questions: [{ id: "db", question: "Which?" }], context: null,
    });
    const order = () => {
      const projected = projectWorkbenchTranscriptItems(repository.read({ threadId: "thread", turnLimit: 1 })!.rows);
      if (!projected.success) throw new Error("Transcript projection failed.");
      return projected.data.map(({ item }) => item.type === "questionnaire"
        ? `questionnaire:${item.requestKey}:${item.askedAfterItemId}:${item.response?.answers.db?.answers.join(",")}`
        : item.type);
    };
    const command = (id: string, observedAt: number): WorkbenchTranscriptAtomicObservation => ({
      kind: "item", threadId: thread, turnId: live, lifecycle: "completed", observedAt,
      item: {
        type: "commandExecution", id, command: "inspect", cwd: "C:/project", pluginId: null, scriptPath: null, processId: null,
        source: "agent", status: "completed", commandActions: [], aggregatedOutput: "done", exitCode: 0, durationMs: 1,
      },
    });

    const steered = ask("mcp:steer");
    store.execute({ kind: "answer", threadId: thread, requestKey: "mcp:steer", response, delegate: null, at: 110 });
    const steer: StoredSteerEntry = {
      attemptedAt: 110, canonicalItemId: null, clientUserMessageId: "mcp:steer", entryKey: "turn-steer-client:mcp:steer", error: null,
      input: answerInput(steered.id), requestId: null, resolvedAt: null, status: "pending", threadId: thread, turnId: live,
    };
    repository.settle([{ kind: "steer", entry: steer, observedAt: 110 }, command("shell", 120)]);
    assert.deepEqual(order(), ["commandExecution"], "an answer still on its way records nothing");
    repository.settle([{ kind: "steer", entry: { ...steer, status: "sent", canonicalItemId: "delivered", resolvedAt: 130 }, observedAt: 130 }]);
    assert.deepEqual(order(), ["commandExecution", "userMessage", "questionnaire:mcp:steer:lead-in:pg"]);
    assert.equal(store.execute({ kind: "list", threadId: thread }).questionnaires.length, 0, "a delivered answer's questionnaire leaves");

    const continued = ask("mcp:continued");
    store.execute({ kind: "answer", threadId: thread, requestKey: "mcp:continued", response, delegate: null, at: 140 });
    const open = ask("mcp:open");
    repository.settle([{
      kind: "item", threadId: thread, turnId: live, lifecycle: "completed", observedAt: 150,
      item: { type: "userMessage", id: "continuation", clientId: null, content: [...answerInput(continued.id), ...answerInput(open.id)] },
    }, command("after", 160)]);
    assert.deepEqual(order().slice(3), ["userMessage", "questionnaire:mcp:continued:lead-in:pg", "commandExecution"],
      "turn input carrying held answers records them before anything the agent does next; an unanswered ask records nothing");
    assert.deepEqual(store.execute({ kind: "list", threadId: thread }).questionnaires.map(({ requestKey }) => requestKey), ["mcp:open"]);
  } finally {
    database.close();
  }
});

test("admission and answer holds outlive their turn's end, and a restart's sweep ends them undelivered even beside a waiting questionnaire", () => {
  const { database, repository } = createRepository();
  try {
    const thread = fixtureIdentityValues.WorkbenchThreadId.thread;
    const live = fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("live");
    const held = (entryKey: string): StoredSteerEntry => ({
      attemptedAt: 110, canonicalItemId: null, clientUserMessageId: entryKey, entryKey, error: null,
      input: [{ type: "text", text: entryKey, text_elements: [] }], requestId: null, resolvedAt: null,
      status: "pending", threadId: thread, turnId: live,
    });
    const states = () => heldSteerRows(database).map(({ entry_key, state }) => `${entry_key}:${state}`);
    repository.settle([threadObservation(), liveTurn("live", 0)]);
    repository.settle([
      { kind: "steer", entry: held(heldSteerEntryKey("admission", "m")), observedAt: 110 },
      { kind: "steer", entry: held(heldSteerEntryKey("answer", "request")), observedAt: 110 },
      { kind: "steer", entry: held("steer"), observedAt: 110 },
    ]);
    repository.settle([{ ...turnObservation("live", 0), state: "interrupted", endedAt: 150 }]);
    assert.deepEqual(states(), ["admission:m:pending", "answer:request:pending", "steer:interrupted"],
      "the turn never owned what its router has not routed yet");

    database.prepare(`
      INSERT INTO workbench_thread_states (thread_id, thread_kind, title, activity_at, provider_observed)
      SELECT thread_id, 'topLevel', '', 0, 1 FROM thread_turns WHERE id = ?
    `).run(live);
    database.prepare(`
      INSERT INTO workbench_thread_questionnaires (id, thread_id, turn_id, request_key, request_id, title, summary, submit_label)
      VALUES ('question', ?, ?, 'request', 'request', 'Question', '', 'Submit')
    `).run(thread, live);
    assert.deepEqual(repository.readAbandonedHoldThreadIds(100), [], "newer holds are still routed");
    assert.deepEqual(repository.readAbandonedHoldThreadIds(200), [thread]);
    repository.settle([{ kind: "abandonedHolds", threadId: thread, before: 200, endedAt: 250 }]);
    assert.deepEqual(states(), ["admission:m:interrupted", "answer:request:interrupted", "steer:interrupted"]);
  } finally {
    database.close();
  }
});

test("only a running turn's pending user steer is undelivered to the agent", () => {
  const { database, repository } = createRepository();
  try {
    const thread = fixtureIdentityValues.WorkbenchThreadId.thread;
    const held = (entryKey: string, turnId: string, text = entryKey): StoredSteerEntry => ({
      attemptedAt: 110, canonicalItemId: null, clientUserMessageId: null, entryKey, error: null,
      input: [{ type: "text", text, text_elements: [] }], requestId: null, resolvedAt: null,
      status: "pending", threadId: thread, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(turnId),
    });
    const agentMessage = createWorkbenchAgentMessageText({ message: "news", senderName: "luna", senderThreadId: "sibling" });
    repository.settle([threadObservation(), turnObservation("first", 0), { kind: "steer", entry: held("settled", "first"), observedAt: 110 }]);
    repository.settle([
      liveTurn("live", 1),
      { kind: "steer", entry: held("compaction:queued", "live"), observedAt: 120 },
      { kind: "steer", entry: held("agent", "live", agentMessage), observedAt: 120 },
    ]);
    assert.equal(repository.hasUndeliveredUserSteer(thread), false,
      "settled-turn holds, compaction-queue holds and agent messages are not user steers waiting on the running agent");
    const steer = held("steer", "live");
    repository.settle([{ kind: "steer", entry: steer, observedAt: 130 }]);
    assert.equal(repository.hasUndeliveredUserSteer(thread), true);
    repository.settle([{ kind: "steer", entry: { ...steer, status: "sent", canonicalItemId: "delivered", resolvedAt: 140 }, observedAt: 140 }]);
    assert.equal(repository.hasUndeliveredUserSteer(thread), false, "delivery ends it");
  } finally {
    database.close();
  }
});

test("delivered agent messages are those the thread's agent received, never ones still held", () => {
  const { database, repository } = createRepository();
  try {
    const thread = fixtureIdentityValues.WorkbenchThreadId.thread;
    const message = { message: "news", senderName: "luna", senderThreadId: "sibling" };
    const steer: StoredSteerEntry = {
      attemptedAt: 110, canonicalItemId: null, clientUserMessageId: null, entryKey: "agent", error: null,
      input: [{ type: "text", text: createWorkbenchAgentMessageText(message), text_elements: [] }], requestId: null, resolvedAt: null,
      status: "pending", threadId: thread, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("live"),
    };
    repository.settle([threadObservation(), liveTurn("live", 0), { kind: "steer", entry: steer, observedAt: 110 }]);
    assert.deepEqual(repository.readDeliveredAgentMessages(thread), []);
    repository.settle([{ kind: "steer", entry: { ...steer, status: "sent", canonicalItemId: "delivered", resolvedAt: 120 }, observedAt: 120 }]);
    assert.deepEqual(repository.readDeliveredAgentMessages(thread), [message]);
  } finally {
    database.close();
  }
});

test("capture gaps anchor stored turns, extend once into the next turn, and close only when every anchor is re-read", () => {
  const { database, repository } = createRepository();
  const turnIds = (...ids: string[]) => ids.map(id => fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse(id));
  const gap = (gapId: string, threadId: string, ids: readonly string[], closedAt: number | null): WorkbenchTranscriptObservation => ({
    kind: "captureGap", gapId, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId), turnIds: turnIds(...ids),
    openedAt: 10, errorText: "settlement failed", reason: "sqlite transcript settlement failed",
    ...(closedAt === null ? { state: "open" as const, closedAt: null } : { state: "reconciled" as const, closedAt }),
  });
  const gapState = (gapId: string) => (database.prepare("SELECT state FROM transcript_capture_gaps WHERE id = ?").get(gapId) as { state: string }).state;
  const anchors = (gapId: string) => database.prepare(
    "SELECT turn_id, reconciled_at FROM transcript_capture_gap_turns WHERE gap_id = ? ORDER BY turn_id",
  ).all(gapId);
  try {
    repository.settle([
      threadObservation(), threadObservation("other"), turnObservation("first", 0), turnObservation("second", 1),
      gap("named", "thread", ["first", "missing"], null),
      gap("latest", "thread", [], null),
      gap("turnless", "other", [], null),
    ]);
    assert.deepEqual(anchors("named"), [{ turn_id: "first", reconciled_at: null }]);
    assert.deepEqual(anchors("latest"), [{ turn_id: "second", reconciled_at: null }]);
    assert.deepEqual([gapState("turnless"), anchors("turnless")], ["unrecoverable", []]);

    repository.settle([turnObservation("third", 2)]);
    repository.settle([turnObservation("fourth", 3)]);
    assert.deepEqual(anchors("latest").map(anchor => (anchor as { turn_id: string }).turn_id), ["second", "third"]);
    assert.deepEqual(anchors("named").map(anchor => (anchor as { turn_id: string }).turn_id), ["first"]);

    repository.settle([gap("latest", "thread", ["second"], 20)]);
    assert.equal(gapState("latest"), "open");
    repository.settle([gap("latest", "thread", ["third", "fourth"], 30)]);
    assert.equal(gapState("latest"), "reconciled");
    assert.deepEqual(anchors("latest"), [{ turn_id: "second", reconciled_at: 20 }, { turn_id: "third", reconciled_at: 30 }]);
    assert.throws(() => repository.settle([gap("latest", "thread", ["third"], 40)]), /no longer open/);
    assert.equal(gapState("named"), "open");

    repository.settle([gap("replayed", "thread", [], null)]);
    repository.settle([{
      kind: "turnCatalog", threadId: fixtureIdentityValues.WorkbenchThreadId.thread, catalog: [threadObservation(), turnObservation("fifth", 4)],
    }]);
    assert.deepEqual(anchors("replayed"), [{ turn_id: "fourth", reconciled_at: null }], "replayed history is not a continuation");
  } finally {
    database.close();
  }
});

test("only an explicit recovery recreates a retention-expired turn", () => {
  const { database, repository } = createRepository();
  const replayed: WorkbenchTranscriptAtomicObservation = {
    kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId.thread, turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
    lifecycle: "completed", observedAt: 4,
    item: { id: "native-message", type: "agentMessage", text: "recovered", phase: "commentary", memoryCitation: null, delivery: null, questions: null },
  };
  const window = providerTurnScope([threadObservation(), turnObservation("turn", 0), replayed], ["turn"]);
  const items = () => database.prepare("SELECT count(*) FROM thread_items WHERE turn_id = 'turn'").pluck().get();
  const tombstones = () => database.prepare("SELECT count(*) FROM thread_turn_payload_retention WHERE turn_id = 'turn'").pluck().get();
  try {
    repository.settle([threadObservation(), turnObservation("turn", 0)]);
    database.prepare("INSERT INTO thread_turn_payload_retention(turn_id, expired_at) VALUES ('turn', 5)").run();
    const catalog = repository.read({ threadId: "thread", turnIds: [], turnLimit: 1 });
    assert.deepEqual(catalog?.expiredTurnPayloads, [{ turnId: "turn", expiredAt: 5 }]);
    assert.deepEqual(catalog?.rows.threadItems, []);
    repository.settle([window], "replay");
    assert.deepEqual([items(), tombstones()], [0, 1], "routine replays keep retention expiry");
    repository.settle([window], "explicitRecovery");
    assert.deepEqual([items(), tombstones()], [1, 0]);
  } finally { database.close(); }
});

test("settlement reports item activity only for newly admitted thread items", () => {
  const { database, repository } = createRepository();
  const message = (id: string, observedAt: number, text = id): Extract<WorkbenchTranscriptAtomicObservation, { kind: "item" }> => ({
    kind: "item", threadId: fixtureIdentityValues.WorkbenchThreadId.thread, turnId: fixtureIdentityValues.WorkbenchTurnId.turn,
    lifecycle: "completed", observedAt,
    item: { id, type: "agentMessage", text, phase: "commentary", memoryCitation: null, delivery: null, questions: null },
  });
  const activity = (settlement: ReturnType<typeof repository.settle>) => settlement.changes?.find(change => change.snapshot.thread.id === "thread")?.itemActivityAt;
  try {
    assert.equal(activity(repository.settle([threadObservation(), turnObservation("turn", 0)])), null, "thread and turn rows are not items");
    assert.equal(activity(repository.settle([message("first", 30), message("second", 20)])), 30);
    assert.equal(activity(repository.settle([message("first", 90, "revised")])), null, "updating an admitted item is not new activity");
    assert.equal(activity(repository.settle([message("historical", 10)])), 10, "an imported older item reports its own time");
  } finally {
    database.close();
  }
});
