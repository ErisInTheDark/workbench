/*
 * No production exports. Protect that an agent's daemon sees only its own threads and new-thread drafts, newest composer draft
 * first, with snooze, pins and folders as the sidebar places them; and that attachments copy only from the asking daemon's drafts.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { DaemonIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import type { StoredThreadDraft } from "../state/WorkbenchBrowserStateRegistry";
import WorkbenchAgentAppView from "./WorkbenchAgentAppView";

const home = DaemonIdSchema.parse("11111111-1111-4111-8111-111111111111");
const tower = DaemonIdSchema.parse("22222222-2222-4222-8222-222222222222");
const thread = (n: number) => WorkbenchThreadIdSchema.parse(`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
const folderId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function draft(id: string, daemonId: typeof home, attachments: PresentationSnapshot["drafts"][number]["attachments"] = []) {
  return {
    id, logicalProjectId: "logical", target: { daemonId, projectId: "p" }, prompt: "new idea", references: [], updatedAt: 5,
    selection: { kind: "custom", settings: { harness: "codex", model: "gpt-5", reasoningEffort: "high", agentPath: null, serviceTier: null }, approvalMode: "approvals" },
    revision: 1, phase: "unsent", pinned: true, snoozed: false, launchId: null, acceptedThreadId: null, attachments,
  };
}

function composer(threadId: string, text: string, updatedAt: number, browserStateId: string | undefined = undefined): StoredThreadDraft {
  return {
    browserStateId,
    record: {
      kind: "composerDraft", daemonRegistrationId: "reg", projectId: "p", threadId,
      value: { text, attachments: [{ id: "f", kind: "file", url: "u", name: "a.txt", bytes: 3, mediaType: "text/plain" }], references: [], updatedAt },
    },
  } as StoredThreadDraft;
}

function view(stored: StoredThreadDraft[], log: string[] = []) {
  const snapshot = {
    drafts: [draft("mine", home, [{ id: "img", mediaType: "image/png", contentHash: "h" }]), draft("theirs", tower)],
    folders: [{ id: folderId, scope: "project", logicalProjectId: "logical", title: "tray work", position: 0 }],
    members: [{ id: folderId, scope: "project", logicalProjectId: "logical", folderId, kind: "thread", draftId: null, thread: { location: { daemonId: home, projectId: "p" }, threadId: thread(2) }, position: 0 }],
    threadSnoozes: [{ threadId: thread(1), basis: { lifecycleKind: "completed", turnId: null, questionnaireKey: null }, targets: [] }],
    threadPins: [thread(3)],
  } as unknown as PresentationSnapshot;
  return new WorkbenchAgentAppView({
    presentation: {
      read: () => snapshot,
      readAttachment: () => ({ media_type: "image/png", content_length: 3, file_name: null, *chunks() { yield { content: Buffer.from("png") }; } }),
    },
    state: {
      readThreadDrafts: async (daemonId, ids) => daemonId === home ? stored.filter(item => ids.has(item.record.threadId)) : [],
      readBrowserAttachment: async browserStateId => {
        log.push(`read:${browserStateId ?? "shared"}`);
        return { kind: "file", mediaType: "text/plain", name: "a.txt", bytes: 3, *chunks() { yield new Uint8Array(3); } };
      },
    },
    deliver: async (daemonId, upload) => {
      log.push(`deliver:${daemonId}:${upload.threadId}:${upload.name}`);
      return { name: upload.name, path: `/files/${upload.name}` };
    },
  });
}

test("the asking daemon sees its threads' priority, snooze, folder and newest draft first, and only its own new-thread drafts", async () => {
  const result = await view([composer(thread(4), "older", 1, "browser-a"), composer(thread(4), "newer", 9), composer(thread(9), "unasked", 9)])
    .read(home, { threadIds: [thread(1), thread(2), thread(3), thread(4), thread(5)], newThreadDrafts: true });
  assert.deepEqual(result.threads.map(item => [item.threadId, item.priority, item.folder, item.drafts.map(entry => entry.text)]), [
    [thread(1), "snoozed", null, []],
    [thread(2), "main", "tray work", []],
    [thread(3), "pinned", null, []],
    [thread(4), "main", null, ["newer", "older"]],
  ], "a thread the app shows nothing special for is left out, and unasked threads never appear");
  assert.deepEqual(result.newThreadDrafts.map(item => [item.draftId, item.priority, item.runner]), [["mine", "pinned", "codex gpt-5 high"]]);
});

test("attachments copy into the caller's files only from the asking daemon's drafts; images get a name", async () => {
  const log: string[] = [];
  const app = view([composer(thread(4), "with file", 9, "browser-a")], log);
  const caller = thread(7);
  assert.deepEqual(await app.attachment(home, { threadId: thread(4), attachmentId: "f", callerThreadId: caller }), { name: "a.txt", path: "/files/a.txt" });
  assert.match((await app.attachment(home, { threadId: "mine", attachmentId: "img", callerThreadId: caller })).name, /^image-img\.png$/u);
  await assert.rejects(app.attachment(home, { threadId: "theirs", attachmentId: "img", callerThreadId: caller }), /No such attachment/u);
  await assert.rejects(app.attachment(tower, { threadId: thread(4), attachmentId: "f", callerThreadId: caller }), /No such attachment/u);
  assert.deepEqual(log, [`read:browser-a`, `deliver:${home}:${caller}:a.txt`, `deliver:${home}:${caller}:image-img.png`]);
});
