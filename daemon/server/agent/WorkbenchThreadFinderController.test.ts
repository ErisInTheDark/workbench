/*
 * No exports. Protect `thread list` ordering, status and count filters, and cursor paging over search pages; and that snooze, pins and
 * drafts come only from the same-device app, new-thread drafts list beside threads, and an unreachable app still lists threads.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { WorkbenchSearchRequest } from "workbench-shared/workbench/search/workbench-search";
import { WorkbenchThreadSidebarRowSchema } from "workbench-shared/workbench/thread/thread-sidebar-row";
import type { LocatedThreadSummary, ThreadSummaryFacts } from "workbench-shared/workbench/thread/thread-summary";
import type {
  AppNewThreadDraft, AppThreadView, AppView, AppViewAttachment,
} from "workbench-shared/workbench/thread/thread-app-view";
import WorkbenchThreadFinderController from "./WorkbenchThreadFinderController";

const PROJECT = "project" as ProjectId;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const completed = { kind: "completed", reason: "providerInactive", settled: false } as const;
const working = { agent: { agentStatus: "working", turnId: id(999) }, kind: "working", reason: "acceptedIntent", settled: false } as const;
const asking = { kind: "needsAttention", reason: "pendingInput", requestKey: "request", settled: false } as const;
const proposedArc = { checkpointCommit: "a".repeat(40), claimCount: 1, phase: "active", proposals: [{ proposalId: "p", status: "proposed" }] } as const;

function summary(n: number, fields: object, facts: ThreadSummaryFacts = {}): LocatedThreadSummary {
  const row = WorkbenchThreadSidebarRowSchema.parse({
    activityAt: n, entryKind: "thread", provider: "codex", threadId: id(n), title: `thread ${n}`,
    metadata: { archived: false, pinned: false, snoozed: false }, waitingOnThreads: [], lifecycle: completed, ...fields,
  });
  return { projectId: PROJECT, summary: { facts, row: row as LocatedThreadSummary["summary"]["row"] } };
}

function finder(summaries: LocatedThreadSummary[], view: AppView | Error = { threads: [], newThreadDrafts: [] }) {
  const searches: WorkbenchSearchRequest[] = [];
  const byId = new Map<string, LocatedThreadSummary>(summaries.map(located => [located.summary.row.threadId, located]));
  const controller = new WorkbenchThreadFinderController({
    resolveCaller: async threadId => ({ threadId: threadId as WorkbenchThreadId, projectId: PROJECT }),
    search: async request => {
      searches.push(request);
      const offset = request.offset ?? 0;
      const page = summaries.slice(offset, offset + (request.limit ?? 50));
      return {
        more: offset + page.length < summaries.length,
        results: page.map(located => ({
          kind: "thread" as const, id: located.summary.row.threadId, threadId: located.summary.row.threadId, title: located.summary.row.title,
          detail: "", harnessId: "codex", projectId: PROJECT, score: located.summary.row.activityAt,
        })),
      };
    },
    readSummary: async threadId => byId.get(threadId) ?? null,
    readEntry: async () => null,
    readRuntime: async () => null,
    pendingApprovals: () => [],
    projectName: () => "glitter",
    readAppView: async request => {
      if (view instanceof Error) throw view;
      const asked = new Set<string>(request.threadIds);
      return { threads: view.threads.filter(thread => asked.has(thread.threadId)), newThreadDrafts: request.newThreadDrafts ? view.newThreadDrafts : [] };
    },
    fetchAttachment: async () => ({ name: "a.png", path: "/files/a.png" }),
    now: () => 1_000,
  });
  const signal = new AbortController().signal;
  const caller = { callerThreadId: id(3), cwd: "C:/glitter" };
  const list = async (body: object) => await (await controller.list({ ...caller, ...body }, signal)).text();
  const show = async (...threadIds: string[]) => await (await controller.show({ ...caller, threadIds }, signal)).text();
  return { list, show, searches };
}

const image: AppViewAttachment = { id: "img", kind: "image", name: null, mediaType: "image/png", bytes: null, path: null };
const file: AppViewAttachment = { id: "doc", kind: "file", name: "notes.txt", mediaType: "text/plain", bytes: 12, path: null };
const pointer: AppViewAttachment = { id: "src", kind: "projectFile", name: "a.ts", mediaType: null, bytes: 4, path: "src/a.ts" };
const appThread = (n: number, fields: Partial<AppThreadView>): AppThreadView => ({
  threadId: id(n) as WorkbenchThreadId, priority: "main", snooze: null, folder: null, drafts: [], answers: [], ...fields,
});
const newThread: AppNewThreadDraft = {
  draftId: "draft-1", projectId: PROJECT, prompt: "look into the tray\nicon flicker", truncated: false, references: [],
  attachments: [file], runner: "codex gpt-5", priority: "main", folder: null, updatedAt: 900,
};

const threadsIn = (text: string) => [...text.matchAll(/0{8}-0{4}-4000-8000-(\d{12})/gu)].map(match => Number(match[1]));

test("without a query, what needs the user leads, then proposals, then moving work; settled threads stay out", async () => {
  const { list } = finder([
    summary(1, { lifecycle: working }),
    summary(2, { lifecycle: { ...completed, settled: true } }),
    summary(3, { lifecycle: completed, gitArc: proposedArc }),
    summary(4, { lifecycle: asking }),
    summary(5, { lifecycle: working }),
  ]);
  const text = await list({});
  assert.deepEqual(threadsIn(text), [4, 3, 5, 1]);
  assert.match(text, /^Needs attention.*\(glitter\)$/mu);
  assert.match(text, /thread 3" {2}\(glitter\) \(you\)\n {2}1 proposal/u);
});

test("status and count filters keep paging search until the page fills, and the cursor resumes after the last hit read", async () => {
  const all = Array.from({ length: 120 }, (_, index) => summary(index + 1, {}, (index + 1) % 30 === 0 ? { requiredTodoCount: 1 } : {}));
  const { list, searches } = finder(all);
  const first = await list({ query: "thread", has: ["todos"], limit: 2 });
  assert.deepEqual(threadsIn(first), [30, 60]);
  assert.deepEqual(searches.map(search => search.offset), [0, 50]);
  const cursor = /--cursor (\S+)/u.exec(first)?.[1];
  assert.ok(cursor);
  assert.deepEqual(threadsIn(await list({ query: "thread", has: ["todos"], limit: 2, cursor })), [90, 120]);
  assert.deepEqual(threadsIn(await list({ query: "thread", statuses: ["working"] })), []);
});

test("snooze, pins and drafts come from the app: snoozed attention waits behind awake work, and unsent new threads list beside threads", async () => {
  const { list } = finder([
    summary(1, { lifecycle: working }),
    // The daemon's own flag is stale; only the app decides snooze.
    summary(2, { lifecycle: asking, metadata: { archived: false, pinned: false, snoozed: true } }),
    summary(4, { lifecycle: asking }),
    summary(5, { lifecycle: completed }),
  ], {
    threads: [
      appThread(4, { priority: "snoozed", snooze: { threadId: id(4) as WorkbenchThreadId, basis: { lifecycleKind: "needsAttention", turnId: null, questionnaireKey: "request" }, targets: [] } }),
      appThread(5, { priority: "pinned", drafts: [{ text: "half a thought", truncated: false, references: [], attachments: [image, file, pointer], updatedAt: 950 }] }),
    ],
    newThreadDrafts: [newThread],
  });
  const text = await list({});
  assert.deepEqual(threadsIn(text), [2, 5, 1, 4]);
  assert.match(text, /^Done \(pinned\).*thread 5.*\n {2}unsent draft · 2 attached files$/mu);
  assert.match(text, /^Needs attention: Questionnaire \(snoozed\).*thread 4/mu);
  assert.doesNotMatch(text, /thread 2.*snoozed/u);
  assert.match(text, /^Unsent new thread {2}now {2}draft draft-1 {2}"look into the tray" {2}\(glitter\)\n {2}1 attached file$/mu);
  assert.ok(text.indexOf("draft-1") > text.indexOf("thread 5") && text.indexOf("draft-1") < text.indexOf("thread 1\""), "drafts rank after done work");
  assert.deepEqual(threadsIn(await list({ priorities: ["snoozed"] })), [4]);
  assert.deepEqual(threadsIn(await list({ has: ["drafts"] })), [5]);
  assert.match(await list({ has: ["drafts"] }), /draft-1/u, "an unsent new thread is a draft");
  assert.doesNotMatch(await list({ has: ["todos"] }), /draft-1/u);
  assert.doesNotMatch(await list({ query: "tray" }), /draft-1/u, "search ranks threads only");
});

test("without the same-device app, threads still list and the output says what is missing", async () => {
  const { list, show } = finder([summary(1, { lifecycle: working })], new Error("No Workbench app is connected to this daemon."));
  const text = await list({});
  assert.match(text, /^App view unavailable \(snoozes, pins, drafts\): No Workbench app is connected/u);
  assert.deepEqual(threadsIn(text), [1]);
  assert.match(await show(id(1)), /^App view unavailable/u);
});

test("show prints the app's snooze, folder, unsent draft with fetchable attachments, half-filled answers, and new-thread drafts", async () => {
  const pendingQuestionnaire = {
    itemId: null, requestKey: "request", turnId: null,
    request: { id: "request", questions: [{ allowOther: true, header: "", id: "q", isSecret: false, options: [], question: "Ship it?" }], submitLabel: "Send", summary: "", title: "Plan" },
  };
  const blocking = (requestKey: string, typed: string) => ({ requestKey, selected: {}, custom: { q: typed }, questions: null, attachments: [], updatedAt: 990 });
  const { show } = finder([summary(4, { lifecycle: asking, pendingQuestionnaire })], {
    threads: [appThread(4, {
      priority: "snoozed", folder: "tray work",
      snooze: { threadId: id(4) as WorkbenchThreadId, basis: { lifecycleKind: "completed", turnId: null, questionnaireKey: null },
        targets: [{ projectId: PROJECT, threadId: id(9) as WorkbenchThreadId, title: "build tray" }] },
      drafts: [{ text: "ship it\nafter tests", truncated: false, references: [], attachments: [image], updatedAt: 940 }],
      answers: [{ requestKey: "old", selected: { approve: ["Approve"] }, custom: { approve: "with the blue colour" },
        questions: [{ id: "approve", question: "Approve this plan?" }], attachments: [], updatedAt: 700 },
      blocking("request", "yes ship"), blocking("withdrawn", "how is it still not")],
    })],
    newThreadDrafts: [newThread],
  });
  const text = await show(id(4), "draft-1");
  assert.match(text, /^Snoozed until these finish: "build tray" 0{8}-0{4}-4000-8000-0{11}9$/mu);
  assert.match(text, /^Folder: tray work$/mu);
  assert.match(text, /^Unsent draft \(updated just now\):\n {2}ship it\n {2}after tests\n {2}attachment img: image image\/png\n {2}\(read one: wb thread attachment --thread \S+ --attachment <id>\)$/mu);
  assert.match(text, /request old \(no longer pending\).*:\n {4}approve: Approve this plan\?\n {6}picked: Approve\n {6}typed:\n {8}with the blue colour/u);
  assert.match(text, /request request, updated just now:\n {4}q\n {6}typed:\n {8}yes ship/u, "the pending blocking questionnaire's draft shows");
  assert.doesNotMatch(text, /withdrawn|how is it still not/u, "a gone blocking questionnaire's draft never shows again in the app, so agents skip it too");
  assert.match(text, /2 half-filled questionnaires/u);
  assert.match(text, /^Unsent new thread .*draft-1.*\nRuns as: codex gpt-5\nPrompt:\n {2}look into the tray\n {2}icon flicker\n {2}attachment doc: file "notes.txt" text\/plain 12 bytes/mu);
});
