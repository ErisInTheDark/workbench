/* No exports. Protect provider translation, admitted references and preserved opaque content. */
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { installWorkbenchDatabaseSchema } from "../../database/workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../../database/thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchTranscriptIdentityRepository from "../../database/transcript/WorkbenchTranscriptIdentityRepository";
import WorkbenchThreadIdentityController from "../../thread/WorkbenchThreadIdentityController";
import WorkbenchTranscriptIdentityController from "../../transcript/WorkbenchTranscriptIdentityController";
import CodexProviderObservations, { admitCodexTranscriptObservations, mapProviderLifecycleNotification } from "./CodexProviderObservations";
import { NativeThreadIdSchema, NativeTurnIdSchema } from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { UnsupportedCodexMediaReferenceError } from "workbench-shared/codex/thread-adapter";

test("one provider ingress publishes admitted references without rewriting content or native recovery input", async () => {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  const repository = new WorkbenchThreadIdentityRepository(database);
  const itemRepository = new WorkbenchTranscriptIdentityRepository(database);
  const threads = new WorkbenchThreadIdentityController({
    listThreadIdentities: async () => repository.list(),
    readNativeLocationRelocations: async () => repository.readNativeLocationRelocations(),
    settleThreadRelocation: async (threadId, harness, location) => repository.settleRelocation(threadId, harness, location),
    observeThreadIdentities: async input => repository.observeMany(input),
    resolveThreadIdentity: async input => repository.resolve(input),
    resolveNativeThreadIdentity: async input => repository.resolveNative(input),
    observeTurnIdentities: async input => repository.observeTurns(input),
    resolveTurnIdentity: async input => repository.resolveTurn(input),
  });
  const items = new WorkbenchTranscriptIdentityController({
    admitTranscriptItemIdentities: async input => itemRepository.admitMany(input),
    resolveTranscriptItemIdentity: async input => itemRepository.resolve(input),
  });
  try {
    await threads.start();
    const native = { harness: "codex", nativeLocation: "/repo", nativeThreadId: NativeThreadIdSchema.parse("native-thread") };
    const thread = await threads.observe({
      native, projectId: testProjectIds.repo, projectRoot: "/repo",
      title: "Thread", createdAt: 1, updatedAt: 1, activityAt: 1,
    });
    const nativeTurnId = NativeTurnIdSchema.parse("native-turn");
    const item: ThreadItem = { type: "reasoning", id: "item-12", summary: ["native-thread is content"], content: ["native-turn"] };
    const owners = { threads, items };
    await admitCodexTranscriptObservations(owners, [{
      kind: "turn", threadId: native.nativeThreadId, turnId: nativeTurnId, nativeTurnId,
      harnessId: "codex", nativeLocation: native.nativeLocation, nativeThreadId: native.nativeThreadId,
      state: "inProgress", createdAt: 1, startedAt: 1, endedAt: null, durationMs: null,
    }, {
      kind: "item", threadId: native.nativeThreadId, turnId: nativeTurnId, item, lifecycle: "streaming", observedAt: 1,
    }]);
    const turnId = threads.workbenchTurnIdForNative({ ...native, nativeTurnId });
    const itemId = items.itemIdForSource(thread.threadId, { turnId, reference: item.id, kind: "provisional" });
    const edge = new CodexProviderObservations(owners);
    const rateEvent = { method: "account/rateLimits/updated", params: { rateLimits: {
      limitId: "codex", limitName: null,
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1234 },
      secondary: null, credits: null, rateLimitReachedType: null,
    } } };
    const rates = edge.native(rateEvent);
    assert.deepEqual(rates.notification.params, { rateLimits: rates.observation.accountLimits });
    assert.equal(rates.observation.accountLimits?.windows[0]?.resetsAt, 1_234_000);
    assert.equal(rates.observation.accountLimits?.windows[0]?.usedPercent, 25);
    assert.equal(rates.nativeNotification, rateEvent);
    const unreadableRates = edge.native({ method: "account/rateLimits/updated", params: { rateLimits: null } });
    assert.deepEqual(unreadableRates.notification.params, { rateLimits: null });
    assert.equal(unreadableRates.observation.accountLimits, undefined);
    for (const answered of [undefined, true] as const) {
      const resolution = edge.native({
        method: "questionnaire/resolved",
        params: { threadId: native.nativeThreadId, requestKey: "question", ...(answered ? { answered } : {}) },
      });
      assert.deepEqual(resolution.observation.lifecycle, {
        threadId: thread.threadId,
        event: { kind: "inputResolved", requestKey: "question", ...(answered ? { answered } : {}) },
      });
    }
    const nativeEvent = { method: "item/started", params: { threadId: native.nativeThreadId, turnId: nativeTurnId, item, startedAtMs: 1 } };
    const publication = edge.native(nativeEvent);
    assert.equal(publication.nativeNotification, nativeEvent);
    assert.deepEqual(publication.notification.params, {
      ...nativeEvent.params, threadId: thread.threadId, turnId,
      item: { ...item, id: itemId, workbenchIdentityKind: "provisional" },
    });
    assert.equal(publication.observation.projectId, thread.projectId);
    const unsupportedItems: Array<Record<string, unknown>> = [
      { type: "userMessage", id: item.id, clientId: null, content: [{ type: "image", fileId: "private-reference" }] },
      { type: "functionCallOutput", id: item.id, callId: "call", output: [{ type: "input_image", file_id: "private-reference" }] },
      { type: "userMessage", id: item.id, clientId: null, content: [{ type: "audio", fileId: "private-reference" }] },
      { type: "functionCallOutput", id: item.id, callId: "call", output: [{ type: "input_audio", file_id: "private-reference" }] },
      { type: "imageGeneration", id: item.id, status: "completed", revisedPrompt: null,
        failure: null, generationId: null, fileId: "private-reference" },
    ];
    for (const method of ["item/started", "item/completed"]) {
      for (const unsupported of unsupportedItems) {
        const event = { method, params: { threadId: native.nativeThreadId, turnId: nativeTurnId, item: unsupported } };
        const before = structuredClone(event);
        assert.throws(() => edge.native(event), error => error instanceof UnsupportedCodexMediaReferenceError
          && !error.message.includes("private-reference"));
        assert.deepEqual(before, event, "a rejected event is never mutated");
      }
    }
    const delta = edge.native({
      method: "item/reasoning/textDelta",
      params: { threadId: native.nativeThreadId, turnId: nativeTurnId, itemId: item.id, contentIndex: 0, delta: "item-12" },
    });
    assert.deepEqual(delta.notification.params, { threadId: thread.threadId, turnId, itemId, contentIndex: 0, delta: "item-12" });
    assert.equal(delta.observation.lifecycle, null);
    const title = edge.native({ method: "thread/name/updated", params: { threadId: native.nativeThreadId, threadName: "Renamed" } });
    assert.deepEqual(title.observation.displayLabel, { threadId: thread.threadId, label: "Renamed" });
    const pending = edge.workbench({
      method: "turn/started", params: { threadId: thread.threadId, turn: {
        id: "not-admitted", workbenchAdmission: "connecting", items: [{ type: "userMessage" }],
      } },
    });
    assert.equal(pending.lifecycle, null);
  } finally {
    items.dispose();
    threads.dispose();
    database.close();
  }
});

test("a failed turn completion forwards the provider error", () => {
  const identities = {
    knownThread: (threadId: string) => ({ threadId: threadId as never }),
    knownTurn: (turnId: string) => ({ turnId: turnId as never }),
  };
  const complete = (turn: Record<string, unknown>) => mapProviderLifecycleNotification({
    method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", ...turn } },
  }, identities)?.event;
  assert.deepEqual(complete({ status: "failed", error: { message: "Selected model is at capacity." } }), {
    kind: "turnCompleted", status: "failed", turnId: "turn", error: "Selected model is at capacity.",
  });
  assert.deepEqual(complete({ status: "failed", error: null }), { kind: "turnCompleted", status: "failed", turnId: "turn" });
  assert.deepEqual(complete({ status: "failed", error: { message: "Limit.", codexErrorInfo: "usageLimitExceeded" } }), {
    kind: "turnCompleted", status: "failed", turnId: "turn", error: "Limit.", usageLimit: { resumeAt: null },
  });
  const transient = { kind: "turnCompleted", status: "failed", turnId: "turn", error: "Lost.", transient: true };
  for (const codexErrorInfo of [
    "serverOverloaded", "internalServerError", { httpConnectionFailed: { httpStatusCode: null } },
    { responseStreamDisconnected: { httpStatusCode: null } }, { responseStreamConnectionFailed: { httpStatusCode: 502 } },
  ]) assert.deepEqual(complete({ status: "failed", error: { message: "Lost.", codexErrorInfo } }), transient, JSON.stringify(codexErrorInfo));
  for (const codexErrorInfo of ["badRequest", "unauthorized", { httpConnectionFailed: { httpStatusCode: 401 } }]) {
    assert.deepEqual(complete({ status: "failed", error: { message: "No.", codexErrorInfo } }), {
      kind: "turnCompleted", status: "failed", turnId: "turn", error: "No.",
    }, JSON.stringify(codexErrorInfo));
  }
  assert.deepEqual(complete({ status: "completed", error: { message: "ignored" } }), { kind: "turnCompleted", status: "completed", turnId: "turn" });
});
