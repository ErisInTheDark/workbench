/*
 * No production exports. Tests agent name claims: the first candidate clashing with no top-level name held live or settled
 * within a week wins; older settled threads and subagents never block one; a stored name changes only when the caller names
 * it, freeing it for others; a task slice's run names itself among its parent's other children; other subagents never self-name.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { NativeThreadIdSchema, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { SETTLED_AGENT_NAME_HOLD_MS } from "workbench-shared/workbench/thread/agent-name";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchSubagentRelationshipRepository from "./WorkbenchSubagentRelationshipRepository";
import WorkbenchThreadAgentNameStore from "./WorkbenchThreadAgentNameStore";

const NOW = 10 * SETTLED_AGENT_NAME_HOLD_MS;

async function fixture(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("agent-name-store-");
  const database = new Database(path.join(temporary.path, "state.sqlite"));
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  context.after(async () => { database.close(); await temporary.dispose(); });
  const identities = new WorkbenchThreadIdentityRepository(database);
  const thread = (native: string, kind: "topLevel" | "subagent", { settledAt = null as number | null, name = null as string | null } = {}) => {
    const threadId = identities.observe({
      native: { harness: "claude", nativeLocation: temporary.path, nativeThreadId: NativeThreadIdSchema.parse(native) },
      projectId: testProjectIds.fixture, projectRoot: temporary.path,
      title: native, createdAt: 1, updatedAt: 1, activityAt: 1,
    }).threadId;
    const settled = settledAt !== null;
    database.prepare("INSERT INTO workbench_thread_states(thread_id, thread_kind, title, activity_at, provider_observed) VALUES (?, ?, ?, 1, 1)")
      .run(threadId, kind, native);
    database.prepare("INSERT INTO workbench_thread_lifecycle(thread_id, lifecycle_kind, reason, settled, updated_at) VALUES (?, ?, ?, ?, 1)")
      .run(threadId, settled ? "completed" : "needsAttention", settled ? "userCompleted" : "noActiveTurn", Number(settled));
    if (settled) database.prepare("INSERT INTO workbench_thread_retention(thread_id, settled_at) VALUES (?, ?)").run(threadId, settledAt);
    if (name) database.prepare("INSERT INTO workbench_thread_agent_names(thread_id, name, named_at) VALUES (?, ?, 1)").run(threadId, name);
    return threadId;
  };
  const relationships = new WorkbenchSubagentRelationshipRepository(database);
  const child = (parentThreadId: WorkbenchThreadId, native: string, name: string) => {
    const threadId = thread(native, "subagent");
    const { reservationId, ...reserved } = relationships.reserve({
      reservationId: randomUUID(), parentThreadId, projectId: testProjectIds.fixture, cwd: temporary.path, name,
      title: native, profileId: "profile", profileName: "profile", createdAt: 1, updatedAt: 1,
    }, { kind: "given" });
    relationships.activate(parentThreadId, reservationId, { ...reserved, threadId });
    return threadId;
  };
  const sliceRun = (parentThreadId: WorkbenchThreadId, runThreadId: WorkbenchThreadId) => database.prepare(`
    INSERT INTO workbench_task_slices(id, thread_id, title, brief, state, run_thread_id, created_at) VALUES (?, ?, 'slice', 'brief', 'pending', ?, 1)
  `).run(randomUUID(), parentThreadId, runThreadId);
  const store = new WorkbenchThreadAgentNameStore(database);
  const claim = (threadId: WorkbenchThreadId, candidates: readonly string[], currentName: string | null = null) => (
    store.claim(threadId, candidates, NOW, currentName)
  );
  const childName = (parentThreadId: WorkbenchThreadId, threadId: WorkbenchThreadId) => (
    relationships.getOwned(parentThreadId, testProjectIds.fixture, threadId)?.name
  );
  return { thread, child, sliceRun, claim, childName };
}

const CANDIDATES = ["Lumi", "stella", "piper", "nova", "mimi", "suki", "bree", "dot", "fern", "wren"];

test("the first candidate no unsettled top-level thread holds wins, ignoring case, and then never changes", async context => {
  const { thread, claim } = await fixture(context);
  thread("holder", "topLevel", { name: "lumi" });
  const caller = thread("caller", "topLevel");
  assert.deepEqual(claim(caller, CANDIDATES), { kind: "named", name: "stella" });
  assert.deepEqual(claim(caller, ["STELLA", ...CANDIDATES.slice(2)]), { kind: "kept", name: "stella" });
  assert.deepEqual(claim(caller, ["piper", "nova"]), { kind: "locked", name: "stella" });
});

test("the matching current name renames to the first candidate no other unsettled top-level thread holds", async context => {
  const { thread, claim } = await fixture(context);
  thread("holder", "topLevel", { name: "lumi" });
  const caller = thread("caller", "topLevel", { name: "stella" });
  assert.deepEqual(claim(caller, ["piper"], "nova"), { kind: "locked", name: "stella" });
  assert.deepEqual(claim(caller, ["LUMI", "piper"], "STELLA"), { kind: "named", name: "piper" });
  assert.deepEqual(claim(caller, ["nova"], "stella"), { kind: "locked", name: "piper" });
  assert.deepEqual(claim(caller, ["lumi", "piper", "nova"], "piper"), { kind: "kept", name: "piper" });
  assert.deepEqual(claim(caller, ["lumi"], "piper"), { kind: "taken" });
  assert.deepEqual(claim(thread("next", "topLevel"), ["stella"]), { kind: "named", name: "stella" });
});

test("a candidate near or containing a held name loses to the next, as does one settled within a week", async context => {
  const { thread, claim } = await fixture(context);
  thread("holder", "topLevel", { name: "lumi" });
  thread("recent", "topLevel", { name: "stella", settledAt: NOW - SETTLED_AGENT_NAME_HOLD_MS + 1 });
  assert.deepEqual(claim(thread("caller", "topLevel"), ["Lumo", "Lumina", "lum", "Stela", "piper"]), { kind: "named", name: "piper" });
});

test("threads settled over a week ago and subagents never block a name", async context => {
  const { thread, claim } = await fixture(context);
  thread("settled", "topLevel", { name: "lumi", settledAt: NOW - SETTLED_AGENT_NAME_HOLD_MS });
  thread("child", "subagent", { name: "stella" });
  assert.deepEqual(claim(thread("caller", "topLevel"), ["stella", ...CANDIDATES]), { kind: "named", name: "stella" });
  assert.deepEqual(claim(thread("second", "topLevel"), CANDIDATES), { kind: "named", name: "Lumi" });
});

test("all candidates taken names nothing, and subagents never self-name", async context => {
  const { thread, claim } = await fixture(context);
  CANDIDATES.forEach((name, index) => thread(`holder-${index}`, "topLevel", { name }));
  const caller = thread("caller", "topLevel");
  assert.deepEqual(claim(caller, CANDIDATES), { kind: "taken" });
  assert.deepEqual(claim(caller, ["zara", ...CANDIDATES]), { kind: "named", name: "zara" });
  assert.deepEqual(claim(thread("child", "subagent"), CANDIDATES), { kind: "subagent" });
});

test("a task slice's run replaces its provisional name with one its parent's other children do not hold", async context => {
  const { thread, child, sliceRun, claim, childName } = await fixture(context);
  const parent = thread("parent", "topLevel", { name: "lumi" });
  child(parent, "sibling", "Mira");
  const run = child(parent, "run", "Run A");
  const managed = child(parent, "managed", "Nora");
  sliceRun(parent, run);
  assert.deepEqual(claim(run, ["Myra", "Mirabel", "Lumi", "Nova"]), { kind: "named", name: "Lumi" });
  assert.equal(childName(parent, run), "Lumi");
  assert.deepEqual(claim(run, ["Zed"]), { kind: "locked", name: "Lumi" });
  assert.deepEqual(claim(run, ["Nora", "Zed"], "lumi"), { kind: "named", name: "Zed" });
  assert.deepEqual(claim(managed, CANDIDATES), { kind: "subagent" });
});
