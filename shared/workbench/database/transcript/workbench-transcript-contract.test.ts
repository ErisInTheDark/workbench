/*
 * No production exports. Tests protect shared operation dispatch and database-derived transcript compatibility. Keywords: transcript, protocol, conformance.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  conformWorkbenchTranscriptSnapshot,
  conformWorkbenchTranscriptStreamed,
  decodeWorkbenchTranscriptRequest,
  transcriptSnapshotTables,
  WORKBENCH_TRANSCRIPT_BODIES_MAX_ITEMS,
  workbenchTranscriptOperations,
} from "./workbench-transcript-contract.ts";

const thread = {
  id: "thread",
  project_id: "project",
  project_root: "C:/project",
  title: "Thread",
  archived: 0,
  pinned: 0,
  snoozed: 0,
  transcript_content_version: 1,
  next_turn_index: 0,
  created_at: 1,
  updated_at: 1,
  activity_at: 1,
};

test("tool previews require explicit subscription support and validate only typed file evidence", () => {
  const params = { threadId: "thread", turnLimit: 1, subscriptionId: "sub", protocolVersion: 4 };
  const legacy = decodeWorkbenchTranscriptRequest(workbenchTranscriptOperations.subscribe.method, params);
  assert.ok(legacy?.success);
  assert.equal("toolPatchPreviews" in legacy.data.params, false);
  const optedIn = decodeWorkbenchTranscriptRequest(workbenchTranscriptOperations.subscribe.method, { ...params, toolPatchPreviews: true });
  assert.ok(optedIn?.success && "toolPatchPreviews" in optedIn.data.params && optedIn.data.params.toolPatchPreviews);
  assert.equal(decodeWorkbenchTranscriptRequest(workbenchTranscriptOperations.subscribe.method, { ...params, toolPatchPreviews: "yes" })?.success, false);
  const windowed = decodeWorkbenchTranscriptRequest(workbenchTranscriptOperations.subscribe.method, {
    ...params, initialItemCredit: 96, protocolVersion: 5,
  });
  assert.ok(windowed?.success && windowed.data.kind === "subscribe");
  assert.equal(windowed.data.params.initialItemCredit, 96);
  assert.equal(decodeWorkbenchTranscriptRequest(workbenchTranscriptOperations.subscribe.method, {
    ...params, initialItemCredit: 0, protocolVersion: 5,
  })?.success, false);
  const update = { kind: "toolPatch", threadId: "thread", turnId: "turn", itemId: "item",
    files: [{ path: "src/a.ts", kind: { type: "update", move_path: null }, additions: 1 }] };
  assert.equal(conformWorkbenchTranscriptStreamed({ subscriptionId: "sub", update }).success, true);
  assert.equal(conformWorkbenchTranscriptStreamed({ subscriptionId: "sub", update: { ...update, files: [{ ...update.files[0], additions: -1 }] } }).success, false);
  assert.equal(conformWorkbenchTranscriptStreamed({ subscriptionId: "sub", update: { ...update, files: [] } }).success, true);
});

test("read and subscription decoding retain supported protocol versions and reject unsupported ones", () => {
  for (const method of [workbenchTranscriptOperations.read.method, workbenchTranscriptOperations.subscribe.method]) {
    const input = { threadId: "thread", turnLimit: 1, subscriptionId: "sub", protocolVersion: 2 };
    const decoded = decodeWorkbenchTranscriptRequest(method, input);
    assert.ok(decoded?.success);
    assert.equal((decoded.data.params as { protocolVersion?: number }).protocolVersion, 2);
    assert.equal(decodeWorkbenchTranscriptRequest(method, { ...input, protocolVersion: 0 })?.success, false);
    assert.equal(decodeWorkbenchTranscriptRequest(method, { ...input, protocolVersion: 3 })?.success, true);
    assert.equal(decodeWorkbenchTranscriptRequest(method, { ...input, protocolVersion: 4 })?.success, true);
    assert.equal(decodeWorkbenchTranscriptRequest(method, { ...input, protocolVersion: 5 })?.success, true);
    assert.equal(decodeWorkbenchTranscriptRequest(method, { ...input, protocolVersion: 6 })?.success, false);
  }
});

test("prefetch decoding requires a positive byte budget and a stable optional item cursor", () => {
  const decoded = decodeWorkbenchTranscriptRequest(workbenchTranscriptOperations.prefetch.method, {
    before: { itemId: " item ", itemPosition: 2, turnIndex: 3 },
    maxBytes: 1024,
    protocolVersion: 5,
    threadId: " thread ",
  });
  assert.ok(decoded?.success);
  assert.deepEqual(decoded.data.params, {
    before: { itemId: "item", itemPosition: 2, turnIndex: 3 },
    maxBytes: 1024,
    protocolVersion: 5,
    threadId: "thread",
  });
  assert.equal(decodeWorkbenchTranscriptRequest(workbenchTranscriptOperations.prefetch.method, {
    maxBytes: 0,
    threadId: "thread",
  })?.success, false);
  assert.equal(decodeWorkbenchTranscriptRequest(workbenchTranscriptOperations.prefetch.method, {
    before: { itemId: "item", itemPosition: -1, turnIndex: 3 },
    maxBytes: 1024,
    threadId: "thread",
  })?.success, false);
});

test("body decoding requires a thread and a bounded set of item ids", () => {
  const method = workbenchTranscriptOperations.bodies.method;
  const decoded = decodeWorkbenchTranscriptRequest(method, { itemIds: [" a ", "a", "b"], threadId: " thread " });
  assert.ok(decoded?.success);
  assert.deepEqual(decoded.data.params, { itemIds: ["a", "b"], threadId: "thread" });
  assert.equal(decodeWorkbenchTranscriptRequest(method, { itemIds: [], threadId: "thread" })?.success, false);
  assert.equal(decodeWorkbenchTranscriptRequest(method, { itemIds: [""], threadId: "thread" })?.success, false);
  assert.equal(decodeWorkbenchTranscriptRequest(method, { itemIds: ["a"] })?.success, false);
  assert.equal(decodeWorkbenchTranscriptRequest(method, {
    itemIds: Array.from({ length: WORKBENCH_TRANSCRIPT_BODIES_MAX_ITEMS + 1 }, (_, index) => `item-${index}`), threadId: "thread",
  })?.success, false);
});

test("transcript requests resolve exact shared operation values and decode their params", () => {
  const decoded = decodeWorkbenchTranscriptRequest(
    workbenchTranscriptOperations.read.method,
    { threadId: " thread ", turnLimit: 20, futureOption: true },
  );
  assert.equal(decoded?.success, true);
  if (!decoded?.success) return;
  assert.equal(decoded.data.operation, workbenchTranscriptOperations.read);
  assert.deepEqual(decoded.data.params, { threadId: "thread", turnLimit: 20 });

  const malformed = decodeWorkbenchTranscriptRequest(workbenchTranscriptOperations.read.method, {
    threadId: "thread",
    turnLimit: "20",
  });
  assert.equal(malformed?.success, false);
  assert.equal(decodeWorkbenchTranscriptRequest("workbench/transcript/read/fake", {}), null);
});

test("conformance reports admit only bounded structural paths without payload values", () => {
  const diagnostic = {
    issues: [{ code: "invalidValue", path: ["rows", "threadItems", 2, "type"] }],
    method: "workbench/transcript/updated",
    repairedPaths: [["rows", "threadTurns"]],
  };
  const decoded = decodeWorkbenchTranscriptRequest(
    workbenchTranscriptOperations.reportConformance.method,
    diagnostic,
  );
  assert.equal(decoded?.success, true);
  if (decoded?.success) {
    assert.equal(decoded.data.operation, workbenchTranscriptOperations.reportConformance);
    assert.deepEqual(decoded.data.params, diagnostic);
  }

  assert.equal(decodeWorkbenchTranscriptRequest(
    workbenchTranscriptOperations.reportConformance.method,
    { ...diagnostic, method: "workbench/transcript/updated\nsecret" },
  )?.success, false);
  assert.equal(decodeWorkbenchTranscriptRequest(
    workbenchTranscriptOperations.reportConformance.method,
    { ...diagnostic, repairedPaths: [[{ payload: "secret" }]] },
  )?.success, false);
  assert.equal(decodeWorkbenchTranscriptRequest(
    workbenchTranscriptOperations.reportConformance.method,
    { ...diagnostic, issues: Array.from({ length: 65 }, () => diagnostic.issues[0]) },
  )?.success, false);
});

test("transcript snapshot conformance supplies missing augmentation collections from the table registry", () => {
  const result = conformWorkbenchTranscriptSnapshot({
    thread,
    turns: [],
    loadedTurnIds: [],
    hasPreviousTurns: false,
    rows: {},
    futureRoot: true,
  });

  assert.equal(result.success, true);
  if (!result.success) return;
  assert.deepEqual(result.data.thread, { ...thread, identity_origin: "legacy" });
  assert.deepEqual(Object.keys(result.data.rows), Object.keys(transcriptSnapshotTables));
  assert.ok(Object.values(result.data.rows).every((rows) => rows.length === 0));
  assert.ok(result.repairedPaths.some((path) => path.join(".") === "futureRoot"));
  assert.ok(result.repairedPaths.some((path) => path.join(".") === "rows.threadItems"));
});

test("transcript operation result conformance rejects method-matched malformed payloads", () => {
  const result = workbenchTranscriptOperations.read.conformResult({
    snapshot: {
      thread: { ...thread, archived: "false" },
      turns: [],
      loadedTurnIds: [],
      hasPreviousTurns: false,
      rows: {},
    },
  });
  assert.equal(result.success, false);
  if (!result.success) {
    assert.ok(result.issues.some((issue) => issue.path.join(".") === "snapshot.thread.archived"));
  }
});

test("transcript result and update conformance preserve explicit pre-materialization absence", () => {
  const read = workbenchTranscriptOperations.read.conformResult({
    snapshot: null,
    futureField: true,
  });
  assert.equal(read.success, true);
  if (read.success) {
    assert.equal(read.data.snapshot, null);
    assert.deepEqual(read.repairedPaths, [["futureField"]]);
  }
});
