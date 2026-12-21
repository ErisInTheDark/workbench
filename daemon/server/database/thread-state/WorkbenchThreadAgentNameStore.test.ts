/*
 * No production exports. Tests agent name claims: the first candidate no unsettled top-level thread holds wins, ignoring case;
 * settled threads and subagents never block one; a stored name changes only when the caller names it, freeing it for others;
 * subagents never self-name.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { NativeThreadIdSchema, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchThreadAgentNameStore from "./WorkbenchThreadAgentNameStore";

async function fixture(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("agent-name-store-");
  const database = new Database(path.join(temporary.path, "state.sqlite"));
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  context.after(async () => { database.close(); await temporary.dispose(); });
  const identities = new WorkbenchThreadIdentityRepository(database);
  const thread = (native: string, kind: "topLevel" | "subagent", { settled = false, name = null as string | null } = {}) => {
    const threadId = identities.observe({
      native: { harness: "claude", nativeLocation: temporary.path, nativeThreadId: NativeThreadIdSchema.parse(native) },
      projectId: testProjectIds.fixture, projectRoot: temporary.path,
      title: native, createdAt: 1, updatedAt: 1, activityAt: 1,
    }).threadId;
    database.prepare("INSERT INTO workbench_thread_states(thread_id, thread_kind, title, activity_at, provider_observed) VALUES (?, ?, ?, 1, 1)")
      .run(threadId, kind, native);
    database.prepare("INSERT INTO workbench_thread_lifecycle(thread_id, lifecycle_kind, reason, settled, updated_at) VALUES (?, ?, ?, ?, 1)")
      .run(threadId, settled ? "completed" : "needsAttention", settled ? "userCompleted" : "noActiveTurn", Number(settled));
    if (name) database.prepare("INSERT INTO workbench_thread_agent_names(thread_id, name, named_at) VALUES (?, ?, 1)").run(threadId, name);
    return threadId;
  };
  const store = new WorkbenchThreadAgentNameStore(database);
  const claim = (threadId: WorkbenchThreadId, candidates: readonly string[], currentName: string | null = null) => (
    store.claim(threadId, candidates, 2, currentName)
  );
  return { thread, claim };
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

test("settled threads and subagents never block a name", async context => {
  const { thread, claim } = await fixture(context);
  thread("settled", "topLevel", { name: "lumi", settled: true });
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
