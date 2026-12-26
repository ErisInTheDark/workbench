/*
 * No production exports. Protect exhaustive scoped reads, fresh-wrapper durability, and parents hearing when their children
 * elsewhere change.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import Database from "better-sqlite3";
import WorkbenchSubagentStore from "./WorkbenchSubagentStore";
import { installWorkbenchDatabaseSchema } from "../database/workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../database/thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchSubagentRelationshipRepository from "../database/thread-state/WorkbenchSubagentRelationshipRepository";
import type { WorkbenchSubagentPersistence } from "../database/thread-state/workbench-thread-state-persistence";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";

const fixtureIdentityValues = {
  ProjectId: {
    "another": testProjectIds.other,
    "project": testProjectIds.project,
  },
};

const given = { kind: "given" } as const;

function fixture() {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  const identities = new WorkbenchThreadIdentityRepository(database);
  const observe = (nativeThreadId: string) => identities.observe({
    native: { harness: "codex", nativeLocation: "C:/project", nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse(nativeThreadId) },
    projectId: fixtureIdentityValues.ProjectId["project"], projectRoot: "C:/project", title: nativeThreadId,
    createdAt: 1, updatedAt: 1, activityAt: 1,
  }).threadId;
  const repository = new WorkbenchSubagentRelationshipRepository(database);
  const persistence: WorkbenchSubagentPersistence = {
    readSubagents: async (query) => repository.read(query),
    readOwnedSubagents: async (parent, project, threads) => repository.getOwnedMany(parent, project, threads),
    reserveSubagent: async (record, origin) => repository.reserve(record, origin),
    activateSubagent: async (parent, reservation, record) => repository.activate(parent, reservation, record),
    removeSubagent: async (parent, identifier) => { repository.remove(parent, identifier); },
    renameSubagent: async (threadId, name, at) => { repository.renameChild(threadId, name, at); },
    setRemoteSubagentSettled: async (parent, threadId, settledAt) => repository.setRemoteSettled(parent, threadId, settledAt),
    writeSubagentRoster: async (threadId, siblings) => { repository.writeRoster(threadId, siblings); },
    readSubagentRoster: async threadId => repository.readRoster(threadId),
    readRemoteSubagentParents: async (daemonId, threadId) => repository.parentsOfRemoteChild(daemonId, threadId),
    readRemoteSubagentIds: async parent => repository.remoteChildIds(parent)[parent] ?? [],
    readUnsettledRemoteSubagents: async () => repository.unsettledRemoteChildren(),
    writeSubagentShellPolicy: async (parent, rules) => { repository.writeShellPolicy(parent, rules); },
    readSubagentShellPolicy: async parent => repository.readShellPolicy(parent),
    writePushedSubagentShellRules: async (threadId, rules) => { repository.writePushedShellRules(threadId, rules); },
    readSubagentShellLimitRules: async threadId => repository.readShellLimitRules(threadId),
  };
  const metadata = (parentThreadId: fixtureIdentitySchemas.WorkbenchThreadId, name: string, createdAt = 1) => ({
    parentThreadId, reservationId: randomUUID(), projectId: fixtureIdentityValues.ProjectId.project,
    cwd: "C:/project", name, title: `Task ${name}`, profileId: "profile", profileName: "reviewer",
    createdAt, updatedAt: createdAt,
  });
  const add = async (store: WorkbenchSubagentStore, parent: fixtureIdentitySchemas.WorkbenchThreadId, name: string, createdAt = 1) => {
    const { reservationId, ...reserved } = await store.reserve(metadata(parent, name, createdAt), given);
    const record = { ...reserved, threadId: observe(name) };
    await store.replace(fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(parent), reservationId, record);
    return record;
  };
  return { database, observe, persistence, metadata, add };
}

test("relationship reads include every child while retaining parent/project scope and stable ordering", async (context) => {
  const { database, observe, persistence, add } = fixture();
  context.after(() => database.close());
  const store = new WorkbenchSubagentStore(persistence);
  const parent = observe("parent");
  const otherParent = observe("other-parent");
  const children = [];
  for (let index = 0; index < 25; index += 1) {
    children.push(await add(store, parent, `child-${index}`, Math.floor(index / 2)));
  }
  const other = await add(store, otherParent, "other-child");
  const { subagents } = await store.list({ parentThreadId: parent, projectId: fixtureIdentityValues.ProjectId["project"] });
  const expected = [...children].sort((left, right) =>
    right.createdAt - left.createdAt || left.threadId.localeCompare(right.threadId));
  assert.deepEqual(subagents.map(record => record.threadId), expected.map(record => record.threadId));
  assert.equal((await store.list({ projectId: fixtureIdentityValues.ProjectId["project"] })).subagents.length, 26);
  assert.deepEqual((await store.list({ parentThreadId: otherParent, projectId: fixtureIdentityValues.ProjectId["project"] })).subagents, [other]);
  assert.deepEqual((await store.list({ parentThreadId: parent, projectId: fixtureIdentityValues.ProjectId["another"] })).subagents, []);
});

test("a child on another daemon keeps its parent's name and listing until its daemon reports it settled", async (context) => {
  const { database, observe, persistence, metadata, add } = fixture();
  context.after(() => database.close());
  const announced: string[] = [];
  const store = new WorkbenchSubagentStore(persistence, parentThreadId => announced.push(parentThreadId));
  const parent = observe("parent");
  await add(store, parent, "local");
  assert.deepEqual(announced, [], "a child in the parent's own folder changes nothing elsewhere");
  const daemonId = fixtureIdentitySchemas.DaemonIdSchema.parse("22222222-2222-4222-8222-222222222222");
  const { reservationId, ...reserved } = await store.reserve(metadata(parent, "remote"), given);
  const childId = fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("remote-child-thread");
  const location = { daemonId, hostname: "tower", projectId: fixtureIdentityValues.ProjectId.another, settledAt: null };
  await store.replace(parent, reservationId, { ...reserved, threadId: childId, location });
  assert.deepEqual(announced, [parent]);
  assert.deepEqual(await store.readRemoteChildIds(parent), [childId]);

  const record = (await store.list({ parentThreadId: parent, projectId: fixtureIdentityValues.ProjectId.project })).subagents
    .find(item => item.threadId === childId);
  assert.deepEqual(record?.location, location);
  assert.deepEqual(await store.parentsOfRemoteChild(daemonId, childId), [parent]);
  await assert.rejects(store.reserve(metadata(parent, "REMOTE"), given));

  await store.setRemoteSettled(parent, childId, 5);
  assert.deepEqual(announced, [parent, parent]);
  assert.deepEqual(await store.readRemoteChildIds(parent), []);
  assert.equal((await store.reserve(metadata(parent, "remote"), given)).name, "remote");
});

test("fresh store wrappers share durable reservations and never reuse allocated indexes", async (context) => {
  const { database, observe, persistence, metadata, add } = fixture();
  context.after(() => database.close());
  const parent = observe("parent");
  const first = new WorkbenchSubagentStore(persistence);
  const second = new WorkbenchSubagentStore(persistence);
  const reserved = await first.reserve(metadata(parent, "held"), given);
  assert.deepEqual((await second.list({ projectId: fixtureIdentityValues.ProjectId["project"] })).subagents, []);
  await assert.rejects(second.reserve(metadata(parent, "HELD"), given));
  await second.remove(parent, reserved.reservationId);
  const children = await Promise.all([add(first, parent, "one"), add(second, parent, "two")]);
  assert.deepEqual(children.map(record => record.directSubagentIndex), [1, 2]);
  const reopened = new WorkbenchSubagentStore(persistence);
  assert.deepEqual(new Set((await reopened.list({ projectId: fixtureIdentityValues.ProjectId["project"] })).subagents.map(record => record.threadId)),
    new Set(children.map(record => record.threadId)));
  assert.deepEqual(database.pragma("foreign_key_check"), []);
});

test("ownership admission is all-or-nothing and wrong parents cannot remove membership", async (context) => {
  const { database, observe, persistence, add } = fixture();
  context.after(() => database.close());
  const store = new WorkbenchSubagentStore(persistence);
  const parent = observe("parent");
  const otherParent = observe("other-parent");
  const child = await add(store, parent, "child");
  const other = await add(store, otherParent, "other");
  assert.deepEqual(await store.getOwned(parent, fixtureIdentityValues.ProjectId["project"], child.threadId), child);
  assert.equal(await store.getOwned(parent, fixtureIdentityValues.ProjectId["another"], child.threadId), null);
  assert.equal(await store.getOwned(otherParent, fixtureIdentityValues.ProjectId["project"], child.threadId), null);
  assert.equal(await store.getOwnedMany(parent, fixtureIdentityValues.ProjectId["project"], [child.threadId, other.threadId]), null);
  await store.remove(otherParent, child.threadId);
  assert.deepEqual(await store.getOwnedMany(parent, fixtureIdentityValues.ProjectId["project"], [child.threadId]), [child]);
  await store.remove(parent, child.threadId);
  assert.equal(await store.getOwned(parent, fixtureIdentityValues.ProjectId["project"], child.threadId), null);
  assert.ok(database.prepare("SELECT id FROM workbench_threads WHERE id = ?").get(child.threadId));
});
