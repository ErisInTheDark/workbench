/*
 * No production exports. Protect parent counters and membership independently of child history, and which children
 * elsewhere each parent still lists.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import Database from "better-sqlite3";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchSubagentRelationshipRepository from "./WorkbenchSubagentRelationshipRepository";
import WorkbenchThreadStateRelationalRepository from "./WorkbenchThreadStateRelationalRepository";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { SETTLED_AGENT_NAME_HOLD_MS } from "workbench-shared/workbench/thread/agent-name";

const fixtureIdentityValues = {
  ProjectId: {
    "other-project": testProjectIds.otherProject,
    "project": testProjectIds.project,
  },
};

const given = { kind: "given" } as const;
const WEEK = SETTLED_AGENT_NAME_HOLD_MS;

function fixture() {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  const identities = new WorkbenchThreadIdentityRepository(database);
  const observe = (nativeThreadId: string, harness: "codex" | "opencode") => identities.observe({
    native: { harness, nativeLocation: "C:/project", nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse(nativeThreadId) },
    projectId: fixtureIdentityValues.ProjectId["project"], projectRoot: "C:/project", title: nativeThreadId,
    createdAt: 1, updatedAt: 1, activityAt: 1,
  }).threadId;
  const parentThreadId = observe("parent", "codex");
  const childThreadId = observe("child", "opencode");
  const otherParentThreadId = observe("other-parent", "codex");
  return {
    database, parentThreadId, childThreadId, otherParentThreadId,
    repository: new WorkbenchSubagentRelationshipRepository(database),
    reservation: {
      reservationId: randomUUID(), parentThreadId, projectId: fixtureIdentityValues.ProjectId.project,
      cwd: "C:/project", name: "lena", title: "check things", profileId: "review", profileName: "reviewer",
      createdAt: 1, updatedAt: 1,
    },
  };
}

test("cross-harness activation retains parent allocation and removing membership preserves thread history", () => {
  const { database, repository, reservation, parentThreadId, childThreadId, otherParentThreadId } = fixture();
  try {
    const { reservationId, ...reserved } = repository.reserve(reservation, given);
    const active = { ...reserved, threadId: childThreadId, updatedAt: 2 };
    repository.activate(parentThreadId, reservationId, active);
    assert.deepEqual(repository.getOwned(parentThreadId, fixtureIdentityValues.ProjectId["project"], childThreadId), active);
    assert.equal(repository.getOwned(otherParentThreadId, fixtureIdentityValues.ProjectId["project"], childThreadId), null);
    assert.equal(repository.getOwned(parentThreadId, fixtureIdentityValues.ProjectId["other-project"], childThreadId), null);
    assert.equal(repository.remove(otherParentThreadId, childThreadId), false);
    assert.equal(repository.remove(parentThreadId, childThreadId), true);
    assert.equal(repository.getOwned(parentThreadId, fixtureIdentityValues.ProjectId["project"], childThreadId), null);
    assert.deepEqual(repository.readParent(parentThreadId), {
      parentThreadId, nextDirectSubagentIndex: 1, relationships: [],
    });
    assert.ok(database.prepare("SELECT id FROM workbench_threads WHERE id = ?").get(childThreadId));
    const next = repository.reserve({ ...reservation, reservationId: randomUUID() }, given);
    assert.equal(next.directSubagentIndex, 1);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally {
    database.close();
  }
});

test("settled names can be reserved again without losing history or accepting live duplicates", () => {
  const { database, repository, reservation, parentThreadId, childThreadId } = fixture();
  try {
    const { reservationId, ...reserved } = repository.reserve(reservation, given);
    const active = { ...reserved, threadId: childThreadId };
    repository.activate(parentThreadId, reservationId, active);
    const reserveAgain = () => repository.reserve({ ...reservation, reservationId: randomUUID(), name: "LENA" }, given);
    assert.throws(reserveAgain, /already in use/);
    const states = new WorkbenchThreadStateRelationalRepository(database);
    const writeState = (settled: boolean) => states.writeRecords([{
      ...active, entryKind: "subagent", provider: "codex", threadId: childThreadId,
      activityAt: 1, forwarded: false, lifecycle: { kind: "completed", reason: "agentCompleted", settled, agent: { agentStatus: "completed" } },
      profile: null, providerObserved: true, settledAt: settled ? 2 : null, gitHistoryCleanedAt: null,
      mcpGeneration: null,
    }]);
    writeState(false);
    assert.throws(reserveAgain, /already in use/);
    writeState(true);
    const next = reserveAgain();
    assert.equal(next.directSubagentIndex, 1);
    assert.deepEqual(repository.getOwned(parentThreadId, reservation.projectId, childThreadId), active);
    assert.throws(reserveAgain, /already in use/);
    assert.equal(repository.readParent(parentThreadId)?.nextDirectSubagentIndex, 2);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally {
    database.close();
  }
});

test("a chosen name refuses near names its parent's children hold live or settled within a week, here or elsewhere", () => {
  const { database, repository, reservation, parentThreadId, childThreadId } = fixture();
  try {
    const at = 10 * WEEK;
    const chosen = (name: string) => () => repository.reserve({ ...reservation, reservationId: randomUUID(), name }, { kind: "chosen", at });
    const { reservationId, ...reserved } = repository.reserve(reservation, given);
    assert.throws(chosen("Lina"), /too close to lena/, "a live reservation holds its name");
    const active = { ...reserved, threadId: childThreadId };
    repository.activate(parentThreadId, reservationId, active);
    assert.throws(chosen("Lenara"), /too close to lena/);
    const states = new WorkbenchThreadStateRelationalRepository(database);
    const settle = (settledAt: number) => states.writeRecords([{
      ...active, entryKind: "subagent", provider: "codex", threadId: childThreadId,
      activityAt: 1, forwarded: false, lifecycle: { kind: "completed", reason: "agentCompleted", settled: true, agent: { agentStatus: "completed" } },
      profile: null, providerObserved: true, settledAt, gitHistoryCleanedAt: null, mcpGeneration: null,
    }]);
    settle(at - WEEK + 1);
    assert.throws(chosen("Lena"), /too close to lena/, "a name settled within the week still holds");
    settle(at - WEEK);
    assert.equal(chosen("Lenka")().name, "Lenka", "a week after settling the name is free");

    const remote = repository.reserve({ ...reservation, reservationId: randomUUID(), name: "Pudding" }, given);
    const { reservationId: remoteReservation, ...remoteReserved } = remote;
    const remoteThreadId = fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(randomUUID());
    repository.activate(parentThreadId, remoteReservation, {
      ...remoteReserved, threadId: remoteThreadId, location: {
        daemonId: fixtureIdentitySchemas.DaemonIdSchema.parse(randomUUID()), hostname: "far",
        projectId: fixtureIdentityValues.ProjectId["other-project"], settledAt: null,
      },
    });
    assert.throws(chosen("Puddin"), /too close to Pudding/);
    repository.setRemoteSettled(parentThreadId, remoteThreadId, at - 1);
    assert.throws(chosen("Puddin"), /too close to Pudding/, "a remote child settled within the week still holds");
    repository.setRemoteSettled(parentThreadId, remoteThreadId, at - WEEK);
    assert.equal(chosen("Puddin")().name, "Puddin");
  } finally {
    database.close();
  }
});

test("failed reservation and activation roll back allocation and leave the reservation usable", () => {
  const { database, repository, reservation, parentThreadId, childThreadId } = fixture();
  try {
    const { reservationId, ...reserved } = repository.reserve(reservation, given);
    assert.throws(() => repository.reserve({ ...reservation, reservationId: randomUUID(), name: "LENA" }, given), /already in use/);
    assert.equal(repository.readParent(parentThreadId)?.nextDirectSubagentIndex, 1);
    assert.throws(() => repository.activate(parentThreadId, reservationId, {
      ...reserved, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(randomUUID()), updatedAt: 2,
    }), /FOREIGN KEY/);
    assert.deepEqual(repository.readParent(parentThreadId)?.relationships, [
      { ...reserved, reservationId, kind: "reserved" },
    ]);
    const active = { ...reserved, threadId: childThreadId, updatedAt: 2 };
    repository.activate(parentThreadId, reservationId, active);
    assert.deepEqual(repository.getOwned(parentThreadId, fixtureIdentityValues.ProjectId["project"], childThreadId), active);
  } finally {
    database.close();
  }
});

test("a child's commands are capped by its own parent's policy for its profile, or by what its remote parent pushed", () => {
  const { database, repository, reservation, parentThreadId, childThreadId, otherParentThreadId } = fixture();
  try {
    repository.writeShellPolicy(otherParentThreadId, [{ profileId: null, pattern: null, limitMs: 5 }]);
    const { reservationId, ...reserved } = repository.reserve(reservation, given);
    repository.activate(parentThreadId, reservationId, { ...reserved, threadId: childThreadId });
    assert.deepEqual(repository.readShellLimitRules(childThreadId), []);
    const rules = [
      { profileId: null, pattern: null, limitMs: 120_000 },
      { profileId: "other", pattern: null, limitMs: 1_000 },
      { profileId: null, pattern: "pnpm test", limitMs: 900_000 },
    ];
    repository.writeShellPolicy(parentThreadId, rules);
    assert.deepEqual(repository.readShellPolicy(parentThreadId), rules);
    assert.deepEqual(repository.readShellLimitRules(childThreadId).map(rule => rule.limitMs), [900_000, 120_000]);
    repository.writeShellPolicy(parentThreadId, []);
    assert.deepEqual(repository.readShellLimitRules(childThreadId), []);

    const remoteChildThreadId = new WorkbenchThreadIdentityRepository(database).observe({
      native: { harness: "codex", nativeLocation: "C:/project", nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse("remote-child") },
      projectId: reservation.projectId, projectRoot: "C:/project", title: "remote-child", createdAt: 1, updatedAt: 1, activityAt: 1,
    }).threadId;
    const pushed = [{ pattern: "rg", limitMs: 60_000, label: "pattern /rg/" }, { pattern: null, limitMs: 120_000, label: "default" }];
    assert.throws(() => repository.writePushedShellRules(remoteChildThreadId, pushed), /not a subagent of a remote parent/);
    const states = new WorkbenchThreadStateRelationalRepository(database);
    states.writeRecords([{
      ...reserved, entryKind: "subagent",
      parentThreadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(randomUUID()),
      parentDaemonId: fixtureIdentitySchemas.DaemonIdSchema.parse(randomUUID()), parentHostname: "far",
      provider: "codex", threadId: remoteChildThreadId, activityAt: 1, forwarded: false,
      lifecycle: { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working" } },
      profile: null, providerObserved: true, settledAt: null, gitHistoryCleanedAt: null, mcpGeneration: null,
    }]);
    repository.writePushedShellRules(remoteChildThreadId, pushed);
    assert.deepEqual(repository.readShellLimitRules(remoteChildThreadId), pushed);
    database.prepare("DELETE FROM workbench_remote_subagent_thread_states WHERE thread_id = ?").run(remoteChildThreadId);
    assert.deepEqual(repository.readShellLimitRules(remoteChildThreadId), []);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally {
    database.close();
  }
});

test("each parent lists its children elsewhere until they are known settled, apart from its local children", () => {
  const { database, repository, reservation, parentThreadId, childThreadId, otherParentThreadId } = fixture();
  try {
    const location = {
      daemonId: fixtureIdentitySchemas.DaemonIdSchema.parse(randomUUID()), hostname: "far",
      projectId: fixtureIdentityValues.ProjectId["other-project"], settledAt: null,
    };
    const adopt = (parent: typeof parentThreadId, name: string, remote: boolean) => {
      const { reservationId, ...reserved } = repository.reserve({ ...reservation, parentThreadId: parent, reservationId: randomUUID(), name }, given);
      const threadId = remote ? fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(randomUUID()) : childThreadId;
      repository.activate(parent, reservationId, { ...reserved, threadId, ...remote ? { location } : {} });
      return threadId;
    };
    adopt(parentThreadId, "local", false);
    const first = adopt(parentThreadId, "pudding", true);
    const second = adopt(parentThreadId, "mochi", true);
    const other = adopt(otherParentThreadId, "kiko", true);
    assert.deepEqual(repository.remoteChildIds(), { [parentThreadId]: [first, second], [otherParentThreadId]: [other] });
    assert.equal(repository.setRemoteSettled(parentThreadId, first, 5), true);
    assert.deepEqual(repository.remoteChildIds(parentThreadId), { [parentThreadId]: [second] }, "a settled child and other parents' leave");
    repository.setRemoteSettled(parentThreadId, first, null);
    assert.deepEqual(repository.remoteChildIds(parentThreadId), { [parentThreadId]: [first, second] }, "a child reported unsettled returns");
  } finally {
    database.close();
  }
});

test("import preserves empty parent counters and rolls back inconsistent relationship batches", () => {
  const { database, repository, reservation, parentThreadId, otherParentThreadId } = fixture();
  try {
    repository.importParent({ parentThreadId, nextDirectSubagentIndex: 7, relationships: [] });
    assert.equal(repository.reserve(reservation, given).directSubagentIndex, 7);
    const first = {
      ...reservation, parentThreadId: otherParentThreadId, kind: "reserved" as const,
      reservationId: randomUUID(), directSubagentIndex: 2,
    };
    assert.throws(() => repository.importParent({
      parentThreadId: otherParentThreadId, nextDirectSubagentIndex: 5,
      relationships: [first, { ...first, reservationId: randomUUID(), directSubagentIndex: 3 }],
    }), /UNIQUE/);
    assert.equal(repository.readParent(otherParentThreadId), null);
    repository.importParent({
      parentThreadId: otherParentThreadId, nextDirectSubagentIndex: 5, relationships: [first],
    });
    assert.deepEqual(repository.readParent(otherParentThreadId), {
      parentThreadId: otherParentThreadId, nextDirectSubagentIndex: 5, relationships: [first],
    });
    assert.throws(database.transaction(() => {
      repository.remove(otherParentThreadId, first.reservationId);
      throw new Error("caller failed");
    }), /caller failed/);
    assert.deepEqual(repository.readParent(otherParentThreadId)?.relationships, [first]);
  } finally {
    database.close();
  }
});
