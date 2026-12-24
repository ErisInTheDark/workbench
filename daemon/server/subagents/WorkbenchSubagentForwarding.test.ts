/*
 * No production exports. Protect that forwarding a subagent switches it to the default workflow and taking it back switches
 * it to the subagent workflow, once per change, telling it with the new workflow's text; that a reload's first sighting
 * switches only a child whose recorded workflow is still the other side's; and that settled children are left alone.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import WorkbenchSubagentForwarding from "./WorkbenchSubagentForwarding";

function harness(recorded: Record<string, string[]>) {
  let listener: ((projectId: string, entry: WorkbenchThreadSidebarEntry) => void) | null = null;
  const events: string[] = [];
  const notices: Array<{ threadId: string; text: string }> = [];
  let settle: (() => void) | null = null;
  const forwarding = new WorkbenchSubagentForwarding({
    subscribe: next => { listener = next; return () => { listener = null; }; },
    readWorkflowIds: async threadId => recorded[threadId] ?? [],
    resetWorkflow: async threadId => { events.push(`reset:${threadId}`); },
    switchWorkflow: async (threadId, workflowId, name) => {
      events.push(`switch:${threadId}:${workflowId}:${name ?? "-"}`);
      recorded[threadId] = [workflowId];
      return `${workflowId} workflow text`;
    },
    notify: async (threadId, text) => { notices.push({ threadId, text }); settle?.(); },
    log: () => undefined,
  });
  const publish = (name: string, forwarded: boolean, settled = false, parentDaemonId?: string) => listener!("project", {
    entryKind: "subagent", threadId: WorkbenchThreadIdSchema.parse(name), name, forwarded,
    lifecycle: { kind: "working", settled }, ...parentDaemonId ? { parentDaemonId } : {},
  } as unknown as WorkbenchThreadSidebarEntry);
  const noticed = () => new Promise<void>(resolve => { settle = resolve; });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return { forwarding, events, notices, publish, noticed, flush };
}

test("forwarding switches a child to the default workflow once, and taking it back switches it to the subagent workflow", async () => {
  const { events, notices, publish, noticed, flush } = harness({ kiko: ["subagent"] });
  publish("kiko", false);
  await flush();
  assert.deepEqual(events, [], "a child first seen on its own workflow is left alone");
  let told = noticed();
  publish("kiko", true);
  publish("kiko", true);
  await told;
  await flush();
  assert.deepEqual(events, ["reset:kiko", "switch:kiko:default:-"]);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!.text, /now forwarded[^]*default workflow text$/u);
  told = noticed();
  publish("kiko", false);
  await told;
  assert.deepEqual(events.slice(2), ["reset:kiko", "switch:kiko:subagent:kiko"], "the subagent workflow names the child");
  assert.match(notices[1]!.text, /no longer forwarded[^]*subagent workflow text$/u);
});

test("a reload's first sighting switches only a forwarded child still on the subagent workflow; settled children are skipped", async () => {
  const { events, notices, publish, noticed, flush } = harness({ nova: ["subagent"], rei: ["default"], gone: ["subagent"] });
  const told = noticed();
  publish("nova", true);
  publish("rei", true);
  publish("gone", true, true);
  await told;
  await flush();
  assert.deepEqual(events, ["reset:nova", "switch:nova:default:-"]);
  assert.deepEqual(notices.map(notice => notice.threadId), ["nova"]);
});

test("a child whose parent lives elsewhere keeps the default workflow and is only told when forwarded or taken back", async () => {
  const { events, notices, publish, noticed, flush } = harness({ dee: ["default"] });
  publish("dee", false, false, "daemon-b");
  await flush();
  let told = noticed();
  publish("dee", true, false, "daemon-b");
  await told;
  told = noticed();
  publish("dee", false, false, "daemon-b");
  await told;
  await flush();
  assert.deepEqual(events, [], "handover never crosses folders, so its workflow stays the default one");
  assert.equal(notices.length, 2);
  assert.match(notices[0]!.text, /now forwarded/u);
  assert.doesNotMatch(notices[0]!.text, /workflow text/u);
  assert.match(notices[1]!.text, /no longer forwarded/u);
});
