/* No production exports. Tests protect thread grants staying with their own thread, reactivating on re-grant and revoking only once. */
import assert from "node:assert/strict";
import path from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { NativeThreadIdSchema } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { ThreadGrant } from "workbench-shared/workbench/thread/thread-grants";
import { installWorkbenchDatabaseSchema } from "../database/workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../database/thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchThreadGrantStore from "./WorkbenchThreadGrantStore";

async function fixture(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("grant-store-");
  const database = new Database(path.join(temporary.path, "state.sqlite"));
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  context.after(async () => { database.close(); await temporary.dispose(); });
  const identities = new WorkbenchThreadIdentityRepository(database);
  const [threadId, otherThreadId] = ["one", "two"].map(native => identities.observe({
    native: { harness: "claude", nativeLocation: temporary.path, nativeThreadId: NativeThreadIdSchema.parse(native) },
    projectId: testProjectIds.fixture, projectRoot: temporary.path,
    title: native, createdAt: 1, updatedAt: 1, activityAt: 1,
  }).threadId);
  return { grants: new WorkbenchThreadGrantStore(database), threadId: threadId!, otherThreadId: otherThreadId! };
}

const answer = { kind: "delegation", action: "answer" } as const;

test("a grant covers only its thread, re-granting reactivates the same row, and revoking ends it", async context => {
  const { grants, threadId, otherThreadId } = await fixture(context);
  const [granted] = grants.execute({ kind: "record", threadId, id: "a", grantedAt: 5, subject: answer });
  assert.equal(ThreadGrant.holds(grants.execute({ kind: "read", threadId: otherThreadId }), answer), false);
  const revoked = grants.execute({ kind: "revoke", threadId: otherThreadId, grantId: granted!.id, revokedAt: 6 });
  assert.deepEqual(revoked, [], "another thread cannot revoke it");
  assert.equal(ThreadGrant.holds(grants.execute({ kind: "revoke", threadId, grantId: "a", revokedAt: 7 }), answer), false);
  const again = grants.execute({ kind: "record", threadId, id: "b", grantedAt: 8, subject: answer });
  assert.deepEqual(again, [{ id: "a", subject: answer, grantedAt: 8, revokedAt: null }]);
});
