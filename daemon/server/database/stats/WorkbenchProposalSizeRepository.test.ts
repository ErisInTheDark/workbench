/* No production exports. Protect that proposal sizes record only changes and that each turn gets only the files its proposals grew by. */
import assert from "node:assert/strict";
import test from "node:test";

import Database from "better-sqlite3";
import { installWorkbenchDatabaseSchema } from "../workbench-database-schema.ts";
import WorkbenchProposalSizeRepository from "./WorkbenchProposalSizeRepository.ts";

function createDatabase() {
  const database = new Database(":memory:");
  installWorkbenchDatabaseSchema(database);
  return database;
}

const observe = (observedAt: number, ...proposals: Array<[proposalId: string, files: number]>) => ({
  observedAt, threadId: "thread",
  proposals: proposals.map(([proposalId, files]) => ({ files, proposalId, rootId: "workbench" })),
});

test("turns get the files their proposals grew by, unchanged observations add nothing, and turns before recording are unknown", () => {
  const database = createDatabase();
  try {
    const sizes = new WorkbenchProposalSizeRepository(database);
    sizes.record(observe(100, ["first", 5]));
    sizes.record(observe(150, ["first", 5]));
    sizes.record(observe(300, ["first", 7], ["second", 2]));
    sizes.record(observe(350, ["first", 6]));
    sizes.record(observe(500, ["first", 7]));
    assert.equal(database.prepare("SELECT COUNT(*) FROM git_proposal_sizes").pluck().get(), 5);
    const turns = [50, 200, 400, 600].map((endedAt) => ({ endedAt }));
    assert.deepEqual(sizes.proposedFiles(new Map([["thread", turns], ["other", turns]])), new Map([
      ["thread", [null, 5, 4, 0]],
      ["other", [null, 0, 0, 0]],
    ]));
  } finally { database.close(); }
});
