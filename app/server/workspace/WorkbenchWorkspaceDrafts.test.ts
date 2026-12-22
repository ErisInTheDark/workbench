/* No production exports. Protect saved-draft ownership, launch fencing, profile resolution and uncertain outcomes. */
import assert from "node:assert/strict";
import { plainProcessLog } from "workbench-shared/process/process-log";
import test, { type TestContext } from "node:test";
import fs from "node:fs/promises";
import WorkbenchTemporaryDirectory from "../../../shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "workbench-shared/schema";
import WorkbenchDaemonClient, { WorkbenchDaemonRequestError } from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import { readWorkbenchSkillActivationMismatch } from "workbench-shared/workbench/thread/thread-skill-mentions";
import { WorkbenchRpcRequestInterruptedError } from "workbench-shared/workbench/WorkbenchRpcSocketClient";
import { DaemonIdSchema, ProjectIdSchema, ProjectIdentityKeySchema } from "workbench-shared/workbench/identity";
import { WorkbenchThreadLaunchRequestSchema, type WorkbenchThreadLaunchState } from "workbench-shared/workbench/thread/thread-launch";
import type { WorkbenchComposerProfile, WorkbenchComposerProfileTargetSelection, WorkbenchComposerSettings, WorkbenchHarness } from "workbench-shared/types";
import type { WorkbenchModelOption } from "workbench-shared/workbench/provider/provider-model";
import WorkbenchPresentationController from "../state/WorkbenchPresentationController";
import WorkbenchPresentationRepository from "../state/WorkbenchPresentationRepository";
import { readComposerReferenceMessage } from "workbench-shared/workbench/thread/composer-reference";
import WorkbenchWorkspaceDrafts from "./WorkbenchWorkspaceDrafts";

const daemonId = DaemonIdSchema.parse("10000000-0000-4000-8000-000000000001");
const projectId = ProjectIdSchema.parse("local-project");
const target = { daemonId, projectId };
const identityKey = ProjectIdentityKeySchema.parse("local://C:/local-project");
const model: WorkbenchModelOption = {
  id: "model", displayName: "model", description: "", hidden: false, isDefault: true,
  supportsPersonality: false, supportsReasoningEffort: false, supportedReasoningEfforts: [],
  defaultReasoningEffort: null, supportsVision: true, supportsFastMode: false,
  inputModalities: ["text", "image"], maxContextWindowTokens: null, additionalSpeedTiers: [],
  policyState: null, billingMultiplier: null,
};

function settings(model: string, harness: WorkbenchHarness = "codex"): WorkbenchComposerSettings {
  return { agentPath: null, harness, model, reasoningEffort: null, serviceTier: null };
}

function definition(profileId: string, configured: WorkbenchComposerSettings): WorkbenchComposerProfile {
  return { ...configured, id: profileId, name: profileId, createdAt: 1, updatedAt: 2 };
}

async function fixture(
  context: TestContext,
  selection: WorkbenchComposerProfileTargetSelection = { kind: "custom", settings: settings(model.id) },
  canAdmit: () => boolean = () => true,
) {
  const temporary = await WorkbenchTemporaryDirectory.create("app-draft-owner-");
  const directory = temporary.path;
  const repository = new WorkbenchPresentationRepository({ databasePath: path.join(directory, "presentation.sqlite3") });
  await repository.start();
  const presentation = new WorkbenchPresentationController(repository);
  presentation.mutate({ kind: "registerLocations", daemonId, hostname: "original", catalog: {
    data: [{ identityKey, rootIdentityKeys: [identityKey], project: {
      id: projectId, kind: "git", name: "local-project", rootPath: "C:/local-project",
      relativePath: "local-project", lastCommitTimeMs: null,
      roots: [{ id: "root", isPrimary: true, name: "root", rootPath: "C:/local-project", relativePath: "" }],
    } }],
  } });
  const logicalProjectId = presentation.read().locations[0]!.logicalProjectId;
  const draftId = randomUUID();
  presentation.mutate({ kind: "putDraft", expectedRevision: null, draft: {
    id: draftId, logicalProjectId, target, prompt: "first message", updatedAt: 1, selection,
  } });
  const requests: Array<{ method: string; params: object }> = [];
  const warnings: string[] = [];
  let available = true;
  let retained = 0;
  let handle: (method: string, params: object) => Promise<object> = async method => {
    if (method === "models/list") return { data: [model] };
    throw new Error(`Unexpected operation ${method}`);
  };
  const daemon = new WorkbenchDaemonClient({
    request: async <Result>(method: string, params: object): Promise<Result> => {
      requests.push({ method, params });
      return await handle(method, params) as Result;
    },
  });
  const source = { daemon, get available() { return available; },
    retain: () => { retained++; return () => { retained--; }; } };
  const owners: WorkbenchWorkspaceDrafts[] = [];
  const deliveries: Array<{ threadId: string; uploadId: string; name: string; content: string; stages: unknown[] }> = [];
  let deliverable = true;
  const createOwner = () => {
    const owner: WorkbenchWorkspaceDrafts = new WorkbenchWorkspaceDrafts({
      presentation, sources: { get: id => { assert.equal(id, daemonId); return source; } },
      transfers: { deliver: async (target, upload) => {
        assert.equal(target, daemonId);
        if (!deliverable) throw new Error("daemon went away");
        const { chunks, ...identity } = upload;
        deliveries.push({ ...identity, content: Buffer.concat([...chunks]).toString(), stages: [...owner.inFlight()] });
        return { name: upload.name, path: `/threads/${upload.threadId}/${upload.name}` };
      } },
      origin: () => "https://app.example", log: entry => warnings.push(plainProcessLog(entry)), canAdmit,
    });
    owners.push(owner);
    return owner;
  };
  context.after(async () => {
    await Promise.all(owners.map(owner => owner.dispose()));
    presentation.close(); await repository.close();
    await temporary.dispose();
  });
  return {
    owner: createOwner(), createOwner, presentation, requests, warnings, draftId, deliveries,
    deliverable: (value: boolean) => { deliverable = value; },
    draft: () => presentation.read().drafts.find(draft => draft.id === draftId)!,
    available: (value: boolean) => { available = value; },
    handle: (value: typeof handle) => { handle = value; },
    retained: () => retained,
  };
}

test("handoff rejects new draft admission while an accepted launch drains", async context => {
  let canAdmit = true;
  const f = await fixture(context, undefined, () => canAdmit);
  const entered = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<object>();
  let launchId = "";
  f.handle(async (method, params) => {
    if (method === "models/list") return { data: [model] };
    const request = WorkbenchThreadLaunchRequestSchema.parse(params);
    launchId = request.launchId;
    entered.resolve();
    return accepted.promise;
  });
  const launching = f.owner.launch(f.draftId, f.draft().revision);
  await entered.promise;
  canAdmit = false;
  const draining = f.owner.drain();
  await assert.rejects(f.owner.launch(f.draftId, f.draft().revision), /reloading/u);
  accepted.resolve({ phase: "accepted", launchId, threadId: randomUUID(), turnId: randomUUID() });
  await launching;
  await draining;
  assert.equal(f.retained(), 0);
});

test("an offline original destination does not reserve or prevent saving the draft", async context => {
  const f = await fixture(context);
  f.available(false);
  await assert.rejects(f.owner.launch(f.draftId, f.draft().revision), /not sent/);
  assert.equal(f.draft().phase, "unsent");
  assert.equal(f.requests.length, 0);
  const draft = f.draft();
  f.presentation.mutate({ kind: "putDraft", expectedRevision: draft.revision, draft: {
    id: draft.id, logicalProjectId: draft.logicalProjectId, target: draft.target,
    prompt: "new offline text", selection: draft.selection, updatedAt: 2,
  } });
  assert.equal(f.draft().prompt, "new offline text");
});

test("a newer save during destination validation fences launch before dispatch", async context => {
  const f = await fixture(context);
  const entered = Promise.withResolvers<void>();
  const models = Promise.withResolvers<object>();
  f.handle(async method => {
    assert.equal(method, "models/list"); entered.resolve(); return models.promise;
  });
  const launching = f.owner.launch(f.draftId, f.draft().revision);
  await entered.promise;
  const draft = f.draft();
  f.presentation.mutate({ kind: "putDraft", expectedRevision: draft.revision, draft: {
    id: draft.id, logicalProjectId: draft.logicalProjectId, target: draft.target,
    prompt: "newer text", selection: draft.selection, updatedAt: 2,
  } });
  models.resolve({ data: [model] });
  await assert.rejects(launching);
  assert.equal(f.requests.some(request => request.method === "thread/launch"), false);
  assert.equal(f.draft().phase, "unsent");
  assert.equal(f.draft().prompt, "newer text");
  assert.equal(f.retained(), 0);
});

test("uncertain dispatch reconciles the original launch and coalesces callers", async context => {
  const f = await fixture(context);
  let recorded: WorkbenchThreadLaunchState | null = null;
  const threadId = randomUUID();
  const entered = Promise.withResolvers<void>();
  const outcome = Promise.withResolvers<object>();
  f.handle(async (method, params) => {
    if (method === "models/list") return { data: [model] };
    if (method === "thread/launch") {
      const request = WorkbenchThreadLaunchRequestSchema.parse(params);
      recorded = { phase: "accepted", launchId: request.launchId, threadId, turnId: randomUUID() };
      entered.resolve();
      return outcome.promise;
    }
    assert.equal(method, "thread/launch/read");
    return { state: recorded };
  });
  const first = f.owner.launch(f.draftId, f.draft().revision);
  const second = f.owner.launch(f.draftId, f.draft().revision);
  assert.equal(first, second);
  await entered.promise;
  outcome.reject(new Error("connection lost after dispatch"));
  assert.equal((await first).threadId, threadId);
  assert.deepEqual(f.presentation.readAcceptedLaunch(f.draftId), { threadId, harness: "codex" });
  assert.equal(f.draft(), undefined);
  f.available(false);
  assert.equal((await f.createOwner().launch(f.draftId, 0)).threadId, threadId);
  assert.equal(f.requests.filter(request => request.method === "thread/launch").length, 1);
  assert.equal(f.retained(), 0);
});

test("a skill activation rejection reaches the caller unchanged instead of launch reconciliation", async context => {
  const f = await fixture(context);
  const mismatch = { unknownPaths: ["C:/gone/stale/SKILL.md"], missedPaths: [], activatableSkills: [] };
  f.handle(async method => {
    if (method === "models/list") return { data: [model] };
    assert.equal(method, "thread/launch");
    throw new WorkbenchDaemonRequestError("Skill activation /stale doesn't exist for this thread.", -32000, { skillActivationMismatch: mismatch });
  });
  const rejected = await f.owner.launch(f.draftId, f.draft().revision).catch(error => error);
  assert.deepEqual(readWorkbenchSkillActivationMismatch(rejected), mismatch);
  assert.equal(f.requests.some(request => request.method === "thread/launch/read"), false);
  await assertEditableAndRelaunchable(f);
});

test("a launch the daemon definitely failed leaves the draft editable instead of locked submitting", async context => {
  const f = await fixture(context);
  let failed: WorkbenchThreadLaunchState | null = null;
  f.handle(async (method, params) => {
    if (method === "models/list") return { data: [model] };
    if (method === "thread/launch/read") return { state: failed };
    assert.equal(method, "thread/launch");
    failed = { phase: "failed", launchId: WorkbenchThreadLaunchRequestSchema.parse(params).launchId, reason: "Profile is unavailable." };
    return failed;
  });
  await assert.rejects(f.owner.launch(f.draftId, f.draft().revision), /Profile is unavailable/u);
  await assertEditableAndRelaunchable(f);
});

async function assertEditableAndRelaunchable(f: Awaited<ReturnType<typeof fixture>>) {
  const draft = f.draft();
  assert.equal(draft.phase, "unsent");
  assert.equal(draft.launchId, null);
  const rejectedLaunchId = WorkbenchThreadLaunchRequestSchema.parse(
    f.requests.findLast(request => request.method === "thread/launch")!.params).launchId;
  f.presentation.mutate({ kind: "putDraft", expectedRevision: draft.revision, draft: {
    id: draft.id, logicalProjectId: draft.logicalProjectId, target: draft.target,
    prompt: "edited message", selection: draft.selection, updatedAt: 2,
  } });
  let sent: z.infer<typeof WorkbenchThreadLaunchRequestSchema> | null = null;
  f.handle(async (method, params) => {
    if (method === "models/list") return { data: [model] };
    assert.equal(method, "thread/launch");
    sent = WorkbenchThreadLaunchRequestSchema.parse(params);
    return { phase: "accepted", launchId: sent.launchId, threadId: randomUUID(), turnId: randomUUID() };
  });
  await f.owner.launch(f.draftId, f.draft().revision);
  const relaunch = sent as z.infer<typeof WorkbenchThreadLaunchRequestSchema> | null;
  const text = relaunch?.firstInput[0];
  assert.equal(text?.type === "text" ? text.text : null, "edited message");
  assert.notEqual(relaunch?.launchId, rejectedLaunchId);
}

/** A daemon that records every launch with `outcome` and then drops the connection, answering later reads. */
function uncertainDaemon(f: Awaited<ReturnType<typeof fixture>>,
  outcome: (launchId: string) => WorkbenchThreadLaunchState, readable = () => true) {
  let recorded: WorkbenchThreadLaunchState | null = null;
  f.handle(async (method, params) => {
    if (method === "models/list") return { data: [model] };
    if (method === "thread/launch") {
      recorded = outcome(WorkbenchThreadLaunchRequestSchema.parse(params).launchId);
      throw new Error("connection interrupted");
    }
    assert.equal(method, "thread/launch/read");
    if (!readable()) throw new Error("daemon unreachable");
    assert.equal(z.object({ launchId: z.uuid() }).parse(params).launchId, recorded?.launchId);
    return { state: recorded };
  });
}

test("an uncertain launch that created nothing returns its draft for editing instead of fencing it", async context => {
  const f = await fixture(context);
  uncertainDaemon(f, launchId => ({ phase: "unknown", launchId, threadId: null, reason: "dispatch uncertain" }));
  await assert.rejects(f.owner.launch(f.draftId, f.draft().revision), /dispatch uncertain.*editable again/u);
  await assertEditableAndRelaunchable(f);
});

test("an uncertain launch whose thread exists discards its reservation, since the message lives on there", async context => {
  const f = await fixture(context);
  uncertainDaemon(f, launchId => ({ phase: "unknown", launchId, threadId: randomUUID(), reason: "dispatch uncertain" }));
  await assert.rejects(f.owner.launch(f.draftId, f.draft().revision), /removed/u);
  assert.equal(f.draft(), undefined);
  assert.equal(f.presentation.readAcceptedLaunch(f.draftId), null);
});

test("an unreadable outcome keeps the reservation until a later owner reaches its daemon and resolves it", async context => {
  const f = await fixture(context);
  let readable = false;
  const threadId = randomUUID();
  uncertainDaemon(f, launchId => ({ phase: "accepted", launchId, threadId, turnId: randomUUID() }), () => readable);
  await assert.rejects(f.owner.launch(f.draftId, f.draft().revision), error =>
    error instanceof WorkbenchRpcRequestInterruptedError && error.dispatched);
  assert.equal(f.draft().phase, "submitting");
  await f.owner.dispose();

  readable = true;
  const replacement = f.createOwner();
  replacement.start();
  await replacement.drain();
  assert.deepEqual(f.presentation.readAcceptedLaunch(f.draftId), { threadId, harness: "codex" });
  assert.equal(f.requests.filter(request => request.method === "thread/launch").length, 1);
});

test("an orphaned reservation duplicating an unsent draft is discarded rather than reopened beside it", async context => {
  const f = await fixture(context);
  uncertainDaemon(f, launchId => ({ phase: "unknown", launchId, threadId: null, reason: "dispatch uncertain" }), () => false);
  await assert.rejects(f.owner.launch(f.draftId, f.draft().revision));
  await f.owner.dispose();
  const reservation = f.draft();
  f.presentation.mutate({ kind: "putDraft", expectedRevision: null, draft: {
    id: randomUUID(), logicalProjectId: reservation.logicalProjectId, target: reservation.target,
    prompt: reservation.prompt, selection: reservation.selection, updatedAt: 3,
  } });
  f.handle(async (method, params) => {
    assert.equal(method, "thread/launch/read");
    return { state: { phase: "unknown", launchId: z.object({ launchId: z.uuid() }).parse(params).launchId, threadId: null, reason: "x" } };
  });
  const replacement = f.createOwner();
  replacement.start();
  await replacement.drain();
  assert.equal(f.draft(), undefined);
  assert.equal(f.presentation.read().drafts.filter(draft => draft.prompt === reservation.prompt).length, 1);
});

test("in-flight launches are published from start until they settle", async context => {
  const f = await fixture(context);
  const entered = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<object>();
  f.handle(async (method, params) => {
    if (method === "models/list") return { data: [model] };
    const request = WorkbenchThreadLaunchRequestSchema.parse(params);
    entered.resolve();
    return accepted.promise.then(() => ({ phase: "accepted", launchId: request.launchId, threadId: randomUUID(), turnId: randomUUID() }));
  });
  const seen: Array<ReadonlyArray<readonly [string, string]>> = [];
  f.owner.subscribe(() => seen.push([...f.owner.inFlight()]));
  const launching = f.owner.launch(f.draftId, f.draft().revision);
  await entered.promise;
  assert.deepEqual([...f.owner.inFlight()], [[f.draftId, "connecting"]]);
  accepted.resolve({});
  await launching;
  await f.owner.drain();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, [[[f.draftId, "connecting"]], []]);
});

/** A saved draft carrying one stored file and one project file pointer. */
function attachFiles(f: Awaited<ReturnType<typeof fixture>>) {
  const uploadId = randomUUID();
  f.presentation.putAttachmentChunk(f.draftId, uploadId, 0, Buffer.from("zip bytes"));
  f.presentation.completeAttachment(f.draftId, uploadId, { kind: "file", count: 1, mediaType: "application/zip", name: "repo.zip" });
  f.presentation.mutate({ kind: "putProjectFileAttachment", draftId: f.draftId, expectedRevision: f.draft().revision,
    attachment: { id: "csv", name: "big.csv", path: "C:/local-project/big.csv", bytes: 3 } });
  return uploadId;
}

test("a launch carrying a file uploads it to the created thread, shown as Uploading, then resumes as Connecting", async context => {
  const f = await fixture(context);
  const uploadId = attachFiles(f);
  const threadId = randomUUID();
  let sent: z.infer<typeof WorkbenchThreadLaunchRequestSchema> | null = null;
  const stagesAtResume: unknown[] = [];
  f.handle(async (method, params) => {
    if (method === "models/list") return { data: [model] };
    if (method === "thread/launch") {
      sent = WorkbenchThreadLaunchRequestSchema.parse(params);
      return { phase: "created", launchId: sent.launchId, threadId };
    }
    assert.equal(method, "thread/launch/resume");
    stagesAtResume.push(...f.owner.inFlight());
    return { state: { phase: "accepted", launchId: z.object({ launchId: z.uuid() }).parse(params).launchId, threadId, turnId: randomUUID() } };
  });
  assert.equal((await f.owner.launch(f.draftId, f.draft().revision)).threadId, threadId);
  const request = sent as z.infer<typeof WorkbenchThreadLaunchRequestSchema> | null;
  assert.deepEqual(request?.firstInput.slice(1), [
    { type: "fileUpload", uploadId, name: "repo.zip" },
    { type: "file", name: "big.csv", path: "C:/local-project/big.csv" },
  ]);
  assert.deepEqual(f.deliveries, [{ threadId, uploadId, name: "repo.zip", content: "zip bytes", stages: [[f.draftId, "uploading"]] }]);
  assert.deepEqual(stagesAtResume, [[f.draftId, "connecting"]]);
  assert.deepEqual(f.presentation.readAcceptedLaunch(f.draftId), { threadId, harness: "codex" });
});

test("a launch stopped after creating its thread is resumed by a later owner instead of discarding its draft", async context => {
  const f = await fixture(context);
  attachFiles(f);
  const threadId = randomUUID();
  let state: WorkbenchThreadLaunchState | null = null;
  f.handle(async (method, params) => {
    if (method === "models/list") return { data: [model] };
    const { launchId } = z.object({ launchId: z.uuid() }).parse(params);
    if (method === "thread/launch") return state = { phase: "created", launchId, threadId };
    if (method === "thread/launch/read") return { state };
    assert.equal(method, "thread/launch/resume");
    return { state: state = { phase: "accepted", launchId, threadId, turnId: randomUUID() } };
  });
  f.deliverable(false);
  await assert.rejects(f.owner.launch(f.draftId, f.draft().revision), /waiting for its files/u);
  assert.equal(f.draft().phase, "submitting");
  await f.owner.dispose();

  f.deliverable(true);
  const replacement = f.createOwner();
  replacement.start();
  await replacement.drain();
  await new Promise(resolve => setImmediate(resolve));
  await replacement.drain();
  assert.deepEqual(f.presentation.readAcceptedLaunch(f.draftId), { threadId, harness: "codex" });
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.requests.filter(request => request.method === "thread/launch").length, 1);
});

test("launch reads stored image bytes and disposal drains the accepted operation", async context => {
  const f = await fixture(context);
  const content = Buffer.from("owned image bytes");
  f.presentation.putAttachmentChunk(f.draftId, "image", 0, content);
  f.presentation.completeAttachment(f.draftId, "image", {
    kind: "image", count: 1, mediaType: "image/png", hash: createHash("sha256").update(content).digest("hex"),
  });
  const entered = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<object>();
  let launchId = "";
  f.handle(async (method, params) => {
    if (method === "models/list") return { data: [model] };
    assert.equal(method, "thread/launch");
    const request = WorkbenchThreadLaunchRequestSchema.parse(params);
    launchId = request.launchId;
    const image = request.firstInput.find(input => input.type === "image");
    assert.equal(request.firstInput.filter(input => input.type === "text").length, 1);
    assert.equal(image?.type === "image" ? image.url : null, `data:image/png;base64,${content.toString("base64")}`);
    assert.equal(request.projectId, projectId);
    entered.resolve();
    return accepted.promise;
  });
  const launching = f.owner.launch(f.draftId, f.draft().revision);
  await Promise.race([entered.promise, launching]);
  const closing = f.owner.dispose();
  await assert.rejects(f.owner.launch(f.draftId, f.draft().revision), /closing/);
  assert.equal(f.retained(), 1);
  const threadId = randomUUID();
  accepted.resolve({ phase: "accepted", launchId, threadId, turnId: randomUUID() });
  assert.equal((await launching).threadId, threadId);
  await closing;
  assert.equal(f.retained(), 0);
  assert.deepEqual(f.presentation.readAcceptedLaunch(f.draftId), { threadId, harness: "codex" });
  assert.equal(f.draft(), undefined);
});

test("references lead the first message and feedback ones travel as addressed feedback", async context => {
  const f = await fixture(context);
  const feedback = {
    kind: "feedback" as const, id: 7, daemonId: "other-daemon", category: "bug" as const, title: "rg drops files",
    author: "model", thread: "thread", createdAt: 1_000, report: "report text",
  };
  const issue = { kind: "updateIssue" as const, text: "update broke" };
  const { references: _stored, ...draft } = f.draft();
  f.presentation.mutate({ kind: "putDraft", expectedRevision: f.draft().revision, draft: {
    id: draft.id, logicalProjectId: draft.logicalProjectId, target: draft.target, prompt: "", selection: draft.selection,
    updatedAt: 2, references: [feedback, issue],
  } });
  let sent: z.infer<typeof WorkbenchThreadLaunchRequestSchema> | null = null;
  f.handle(async (method, params) => {
    if (method === "models/list") return { data: [model] };
    sent = WorkbenchThreadLaunchRequestSchema.parse(params);
    return { phase: "accepted", launchId: sent.launchId, threadId: randomUUID(), turnId: randomUUID() };
  });
  await f.owner.launch(f.draftId, f.draft().revision);
  const request = sent as z.infer<typeof WorkbenchThreadLaunchRequestSchema> | null;
  const text = request?.firstInput[0];
  assert.deepEqual(readComposerReferenceMessage(text?.type === "text" ? text.text : ""), {
    references: [{ ...feedback, daemonId: null }, issue], message: "",
  });
  assert.deepEqual(request?.addressedFeedback, [feedback]);
});

test("a renamed draft launches carrying its title; an unrenamed one sends none", async context => {
  const f = await fixture(context);
  const sent: Array<z.infer<typeof WorkbenchThreadLaunchRequestSchema>> = [];
  f.handle(async (method, params) => {
    if (method === "models/list") return { data: [model] };
    const request = WorkbenchThreadLaunchRequestSchema.parse(params);
    sent.push(request);
    return { phase: "accepted", launchId: request.launchId, threadId: randomUUID(), turnId: randomUUID() };
  });
  f.presentation.mutate({ kind: "setDraftTitle", draftId: f.draftId, expectedRevision: f.draft().revision, title: "Login bug" });
  await f.owner.launch(f.draftId, f.draft().revision);
  assert.equal(sent[0]?.title, "Login bug");

  const g = await fixture(context);
  g.handle(async (method, params) => {
    if (method === "models/list") return { data: [model] };
    const request = WorkbenchThreadLaunchRequestSchema.parse(params);
    sent.push(request);
    return { phase: "accepted", launchId: request.launchId, threadId: randomUUID(), turnId: randomUUID() };
  });
  await g.owner.launch(g.draftId, g.draft().revision);
  assert.equal(sent.length, 2);
  assert.equal("title" in sent[1]!, false);
});

test("a linked draft launches with its stored profile's current definition", async context => {
  const f = await fixture(context, { kind: "profile", profileId: "profile-1", settings: settings("stale model"), approvalMode: "skip" });
  const threadId = randomUUID();
  f.handle(async (method, params) => {
    if (method === "profiles/read") return { profiles: [definition("profile-1", settings(model.id, "opencode"))] };
    if (method === "models/list") return { data: [model] };
    assert.equal(method, "thread/launch");
    const request = WorkbenchThreadLaunchRequestSchema.parse(params);
    assert.deepEqual(request.profile, { kind: "profile", profileId: "profile-1", settings: settings(model.id, "opencode"), approvalMode: "skip" });
    assert.deepEqual(f.draft().selection, request.profile);
    return { phase: "accepted", launchId: request.launchId, threadId, turnId: randomUUID() };
  });
  assert.deepEqual(await f.owner.launch(f.draftId, f.draft().revision), { threadId, harness: "opencode" });
  assert.deepEqual(f.presentation.readAcceptedLaunch(f.draftId), { threadId, harness: "opencode" });
});

test("a draft whose linked profile is gone launches with its saved settings as Custom", async context => {
  const f = await fixture(context, { kind: "profile", profileId: "gone", settings: settings(model.id), approvalMode: "auto" });
  const threadId = randomUUID();
  f.handle(async (method, params) => {
    if (method === "profiles/read") return { profiles: [] };
    if (method === "models/list") return { data: [model] };
    assert.equal(method, "thread/launch");
    const request = WorkbenchThreadLaunchRequestSchema.parse(params);
    assert.deepEqual(request.profile, { kind: "custom", settings: settings(model.id), approvalMode: "auto" });
    return { phase: "accepted", launchId: request.launchId, threadId, turnId: randomUUID() };
  });
  assert.deepEqual(await f.owner.launch(f.draftId, f.draft().revision), { threadId, harness: "codex" });
});

test("launch validation follows the resolved definition's model", async context => {
  const f = await fixture(context, { kind: "profile", profileId: "profile-1", settings: settings(model.id) });
  f.handle(async method => {
    if (method === "profiles/read") return { profiles: [definition("profile-1", settings("missing model"))] };
    assert.equal(method, "models/list");
    return { data: [model] };
  });
  await assert.rejects(f.owner.launch(f.draftId, f.draft().revision), /does not support this draft's model/u);
  assert.equal(f.requests.some(request => request.method === "thread/launch"), false);
});

test("draft admission accepts a provider-reported alias but not an unrelated model", async context => {
  const f = await fixture(context, { kind: "custom", settings: settings("sonnet", "claude") });
  const native = { ...model, id: "claude-sonnet-4-6", aliases: ["sonnet"] };
  f.handle(async (method, params) => {
    if (method === "models/list") return { data: [native] };
    assert.equal(method, "thread/launch");
    const request = WorkbenchThreadLaunchRequestSchema.parse(params);
    assert.equal(request.profile.settings.model, "sonnet");
    return { phase: "accepted", launchId: request.launchId, threadId: randomUUID(), turnId: randomUUID() };
  });
  assert.equal((await f.owner.launch(f.draftId, f.draft().revision)).harness, "claude");

  const missing = await fixture(context, { kind: "custom", settings: settings("opus", "claude") });
  missing.handle(async method => {
    assert.equal(method, "models/list");
    return { data: [native] };
  });
  await assert.rejects(missing.owner.launch(missing.draftId, missing.draft().revision), /does not support/u);

  const disabled = await fixture(context, { kind: "custom", settings: settings("sonnet", "claude") });
  disabled.handle(async method => {
    assert.equal(method, "models/list");
    return { data: [{ ...native, policyState: "disabled" }] };
  });
  await assert.rejects(disabled.owner.launch(disabled.draftId, disabled.draft().revision), /does not support/u);
});

test("a Custom draft cannot launch before its provider reports a model", async context => {
  const f = await fixture(context, { kind: "custom", settings: settings("", "opencode") });
  f.handle(async method => {
    if (method === "models/list") return { data: [model] };
    throw new Error(`Unexpected ${method}`);
  });
  await assert.rejects(f.owner.launch(f.draftId, f.draft().revision), /model/u);
  assert.equal(f.requests.some(request => request.method === "thread/launch"), false);
});

test("a submitting retry replays the recorded applied selection", async context => {
  const f = await fixture(context, { kind: "profile", profileId: "profile-1", settings: settings("stale model"), approvalMode: "auto" });
  const threadId = randomUUID();
  let firstProfile: unknown = null;
  f.handle(async (method, params) => {
    if (method === "profiles/read") return { profiles: [definition("profile-1", settings(model.id))] };
    if (method === "models/list") return { data: [model] };
    if (method === "thread/launch/read") return { state: null };
    assert.equal(method, "thread/launch");
    firstProfile = WorkbenchThreadLaunchRequestSchema.parse(params).profile;
    throw new Error("connection interrupted");
  });
  await assert.rejects(f.owner.launch(f.draftId, f.draft().revision), error =>
    error instanceof WorkbenchRpcRequestInterruptedError && error.dispatched);
  assert.equal(f.draft().phase, "submitting");
  assert.deepEqual(firstProfile, { kind: "profile", profileId: "profile-1", settings: settings(model.id), approvalMode: "auto" });
  assert.deepEqual(f.draft().selection, firstProfile);
  f.handle(async (method, params) => {
    if (method === "thread/launch/read") return { state: null };
    assert.equal(method, "thread/launch");
    const request = WorkbenchThreadLaunchRequestSchema.parse(params);
    assert.deepEqual(request.profile, firstProfile);
    return { phase: "accepted", launchId: request.launchId, threadId, turnId: randomUUID() };
  });
  assert.deepEqual(await f.owner.launch(f.draftId, f.draft().revision), { threadId, harness: "codex" });
  assert.deepEqual(f.presentation.readAcceptedLaunch(f.draftId), { threadId, harness: "codex" });
});
