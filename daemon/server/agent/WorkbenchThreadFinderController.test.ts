/* No exports. Protect `thread list` ordering, status and count filters, and cursor paging over search pages. */
import assert from "node:assert/strict";
import test from "node:test";
import type { ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { WorkbenchSearchRequest } from "workbench-shared/workbench/search/workbench-search";
import { WorkbenchThreadSidebarRowSchema } from "workbench-shared/workbench/thread/thread-sidebar-row";
import type { LocatedThreadSummary, ThreadSummaryFacts } from "workbench-shared/workbench/thread/thread-summary";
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

function finder(summaries: LocatedThreadSummary[]) {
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
    now: () => 1_000,
  });
  const list = async (body: object) => await (await controller.list({ callerThreadId: id(3), cwd: "C:/glitter", ...body })).text();
  return { list, searches };
}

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
