/*
 * No production exports. Protect that a parent hears, once per request, about each child that starts waiting on input only the
 * parent can unblock, with what it asks and how to answer; that a forwarded child's block is one quiet notice instead; and that
 * settled, top-level, busy and slice-running threads tell nobody.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchUserInputRequest } from "workbench-shared/types";
import WorkbenchSubagentAttention from "./WorkbenchSubagentAttention";

const subscribe: WorkbenchUserInputRequest = {
  id: "workbench-mcp:sub", title: "MCP event", summary: "", submitLabel: "Send",
  permission: { kind: "mcpSubscription", server: "wb", event: "timer", description: "Ticks.", arguments: "{}", maxPerHour: 4 },
  questions: [{
    id: "decision", header: "MCP event", question: "Resume my queue.", isSecret: false, allowOther: false,
    options: [{ label: "Approve", description: "" }, { label: "Deny", description: "" }],
  }],
};
const question: WorkbenchUserInputRequest = {
  id: "workbench-mcp:q", title: "Direction", summary: "", submitLabel: "Send",
  questions: [{ id: "q", header: "Direction", question: "Which oracle case next?", isSecret: false, allowOther: true, options: [] }],
};

function harness(requests: Record<string, WorkbenchUserInputRequest>, sealedNames: string[] = []) {
  let listener: ((projectId: string, entry: WorkbenchThreadSidebarEntry) => void) | null = null;
  const told: Array<{ childThreadId: string; message: string }> = [];
  const noticed: Array<{ name: string; text: string }> = [];
  let settle!: () => void;
  const attention = new WorkbenchSubagentAttention({
    subscribe: next => { listener = next; return () => { listener = null; }; },
    pendingRequest: async entry => entry.lifecycle.kind === "needsAttention" && entry.lifecycle.reason === "pendingInput"
      ? requests[entry.lifecycle.requestKey] ?? null : null,
    readLatest: async () => ({ turns: [] }),
    tellParent: async input => { told.push(input); settle?.(); },
    noticeParent: (entry, text) => { noticed.push({ name: entry.name, text }); settle?.(); },
    sealed: async entry => sealedNames.includes(entry.name),
    log: () => undefined,
  });
  const publish = (entry: WorkbenchThreadSidebarEntry) => listener!("project", entry);
  const delivered = () => new Promise<void>(resolve => { settle = resolve; });
  return { attention, told, noticed, publish, delivered, subscribed: () => listener !== null };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function child(name: string, lifecycle: object, extra: Partial<{ forwarded: boolean }> = {}) {
  return {
    entryKind: "subagent", threadId: WorkbenchThreadIdSchema.parse(`${name}-id`), name, parentThreadId: WorkbenchThreadIdSchema.parse("parent"),
    forwarded: false, lifecycle, ...extra,
  } as unknown as WorkbenchThreadSidebarEntry;
}

const waiting = (requestKey: string) => ({ kind: "needsAttention", reason: "pendingInput", requestKey, settled: false });

test("a child that starts waiting on a permission tells its parent once, with what it asks and the forward/deny route", async () => {
  const { told, publish, delivered } = harness({ sub: subscribe });
  const sent = delivered();
  publish(child("Lovage", waiting("sub")));
  publish(child("Lovage", waiting("sub")));
  await sent;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(told.length, 1, "repeated publishes of the same wait are one notice");
  assert.equal(told[0]!.childThreadId, "Lovage-id");
  for (const fact of ["Lovage", "wb/timer", "Resume my queue.", "subagent approval"]) assert.ok(told[0]!.message.includes(fact), fact);
});

test("a new request after the child moved on is a new notice, and an ordinary question says to answer by message", async () => {
  const { told, publish, delivered } = harness({ sub: subscribe, q: question });
  let sent = delivered();
  publish(child("Lovage", waiting("sub")));
  await sent;
  publish(child("Lovage", { kind: "working", settled: false }));
  sent = delivered();
  publish(child("Lovage", waiting("q")));
  await sent;
  assert.equal(told.length, 2);
  assert.match(told[1]!.message, /Which oracle case next\?/u);
  assert.match(told[1]!.message, /message/u);
});

test("settled and top-level threads, and waits whose request is already gone, tell nobody", async () => {
  const { told, noticed, publish, attention, subscribed } = harness({ sub: subscribe });
  publish(child("Settled", { ...waiting("sub"), settled: true }));
  publish({ ...child("Top", waiting("sub")), entryKind: "thread" } as unknown as WorkbenchThreadSidebarEntry);
  publish(child("Gone", waiting("answered-meanwhile")));
  await flush();
  assert.deepEqual(told, []);
  assert.deepEqual(noticed, []);
  attention.dispose();
  assert.equal(subscribed(), false, "disposal stops watching");
});

test("a forwarded child's question or block is one quiet notice, never a waking message", async () => {
  const { told, noticed, publish, delivered } = harness({ q: question });
  let sent = delivered();
  publish(child("Kiko", waiting("q"), { forwarded: true }));
  publish(child("Kiko", waiting("q"), { forwarded: true }));
  await sent;
  await flush();
  assert.deepEqual(told, [], "forwarded children never wake their parent");
  assert.equal(noticed.length, 1, "repeated publishes of the same question are one notice");
  assert.match(noticed[0]!.text, /Kiko is blocked \(asks: "Which oracle case next\?"\)/u);
  publish(child("Kiko", { kind: "working", settled: false }, { forwarded: true }));
  sent = delivered();
  publish(child("Kiko", { kind: "needsAttention", reason: "blocked", settled: false }, { forwarded: true }));
  await sent;
  assert.equal(noticed.length, 2, "a later block is a new notice");
  assert.doesNotMatch(noticed[1]!.text, /asks/u);
});

test("a child running the user's task slice tells its parent nothing", async () => {
  const { told, noticed, publish } = harness({ q: question }, ["Slice"]);
  publish(child("Slice", waiting("q"), { forwarded: true }));
  await flush();
  await flush();
  assert.deepEqual(told, []);
  assert.deepEqual(noticed, []);
});
