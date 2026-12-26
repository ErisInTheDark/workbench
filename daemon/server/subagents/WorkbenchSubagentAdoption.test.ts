/*
 * No production exports. Protect that taking back a forwarded subagent moves its own unsettled subagents (not its task slice
 * runs) to its parent under free "Little" names, and that a child that cannot move stays with nothing half-reserved.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { WorkbenchThreadIdSchema, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import type { WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import { createThreadStateTestDatabase } from "../thread/workbench-thread-state-test-database";
import WorkbenchSubagentAdoption, { adoptedChildName } from "./WorkbenchSubagentAdoption";
import WorkbenchSubagentStore from "./WorkbenchSubagentStore";

const projectId = testProjectIds.project;
const id = (value: string) => WorkbenchThreadIdSchema.parse(value);
const lily = id("lily"), kiko = id("kiko"), mochi = id("mochi"), taro = id("taro"), rei = id("rei"), ownMochi = id("own-mochi");

type Entry = Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }>;
/** The entry fields adoption reads; the rest of a real entry never reaches it. */
const subagent = (threadId: WorkbenchThreadId, parentThreadId: WorkbenchThreadId, name: string) => ({
  entryKind: "subagent", threadId, parentThreadId, name, title: `Task ${name}`, cwd: "C:/project", createdAt: 1,
  profileId: "profile", profileName: "reviewer", forwarded: false, lifecycle: { kind: "completed", settled: false },
}) as unknown as Entry;

async function fixture() {
  const database = createThreadStateTestDatabase();
  for (const threadId of [lily, kiko, mochi, taro, rei, ownMochi]) database.admitThread(projectId, threadId);
  const store = new WorkbenchSubagentStore(database);
  const entries = new Map<WorkbenchThreadId, Entry>([
    [lily, { entryKind: "thread", threadId: lily, title: "Lily" } as unknown as Entry],
    [kiko, { ...subagent(kiko, lily, "Kiko"), forwarded: true } as Entry],
    [ownMochi, subagent(ownMochi, lily, "Mochi")],
    [mochi, subagent(mochi, kiko, "Mochi")],
    [taro, subagent(taro, kiko, "Taro")],
    [rei, subagent(rei, kiko, "Rei")],
  ]);
  const add = async (parent: WorkbenchThreadId, threadId: WorkbenchThreadId, name: string) => {
    const { reservationId, ...reserved } = await store.reserve({
      parentThreadId: parent, reservationId: randomUUID(), projectId, cwd: "C:/project", name, title: `Task ${name}`,
      profileId: "profile", profileName: "reviewer", createdAt: 1, updatedAt: 1,
    }, { kind: "given" });
    await store.replace(parent, reservationId, { ...reserved, threadId });
  };
  await add(lily, kiko, "Kiko");
  await add(lily, ownMochi, "Mochi");
  for (const [threadId, name] of [[mochi, "Mochi"], [taro, "Taro"], [rei, "Rei"]] as const) await add(kiko, threadId, name);
  const notices: Array<[WorkbenchThreadId, string]> = [];
  const installed: string[] = [];
  const adoption = new WorkbenchSubagentAdoption({
    store,
    thread: async threadId => {
      const entry = entries.get(threadId);
      return entry ? { projectId, entry } : null;
    },
    self: () => null,
    sealedRun: async (parent, threadId) => parent === kiko && threadId === taro,
    family: async () => { throw new Error("no networking here"); },
    installChild: async record => {
      installed.push(`${record.threadId}:${record.parentThreadId}`);
      entries.set(record.threadId, subagent(record.threadId, record.parentThreadId, record.name));
    },
    pushRosters: async () => undefined,
    notice: (threadId, text) => notices.push([threadId, text]),
    log: () => undefined,
  });
  const children = async (parent: WorkbenchThreadId) => (await store.list({ parentThreadId: parent, projectId })).subagents
    .map(record => `${record.threadId}:${record.name}`).sort();
  return { adoption, children, entries, installed, notices };
}

test("taking back moves unsettled children to the parent, renames a clash, and leaves the slice run", async () => {
  const { adoption, children, installed, notices } = await fixture();
  await adoption.adoptChildren(projectId, kiko);
  assert.deepEqual(await children(lily), ["kiko:Kiko", "mochi:Little Mochi", "own-mochi:Mochi", "rei:Rei"]);
  assert.deepEqual(await children(kiko), ["taro:Taro"], "the slice run stays with its slice's owner");
  assert.deepEqual(installed.sort(), ["mochi:lily", "rei:lily"]);
  assert.ok(notices.some(([threadId, text]) => threadId === mochi && text.includes("Little Mochi")), "the renamed child hears its new name");
  assert.ok(notices.some(([threadId]) => threadId === lily), "the parent hears what it adopted");
  assert.ok(notices.some(([threadId]) => threadId === kiko), "the taken-back child hears its subagents moved");
});

test("a child that cannot move stays put, keeps the parent free of its reservation, and names itself in the error", async () => {
  const { adoption, children, entries } = await fixture();
  // Its entry no longer says Kiko is its parent, so its daemon refuses to hand it on.
  entries.set(rei, subagent(rei, lily, "Rei"));
  await assert.rejects(adoption.adoptChildren(projectId, kiko), /Rei/);
  assert.deepEqual(await children(lily), ["kiko:Kiko", "mochi:Little Mochi", "own-mochi:Mochi"]);
  assert.deepEqual(await children(kiko), ["rei:Rei", "taro:Taro"]);
});

test("a clashing name takes Little until free, ignoring case", () => {
  assert.equal(adoptedChildName("Joe", new Set(["joe", "little joe"])), "Little Little Joe");
  assert.equal(adoptedChildName("Joe", new Set()), "Joe");
});
