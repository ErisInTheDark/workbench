/* No exports. Protect where a personal agent's approve goes: live approvals, network prompts through the app, other permission asks by their offered choices, never another agent's delegation ask. */
import assert from "node:assert/strict";
import test from "node:test";
import { mcpToolRequestQuestions } from "workbench-shared/workbench/mcp/mcp-tool-request";
import { NetworkAccessDecision } from "workbench-shared/workbench/network/network-access";
import type { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";
import { createDelegationPorts, type DelegationOwners } from "./delegation-ports";

const delegate = { threadId: "agent", title: "Personal agent" };
const target = { threadId: "target", projectId: "project", title: "Target" };
const signal = new AbortController().signal;

function harness(pending: { permission?: WorkbenchPermissionSubject; kind?: Parameters<typeof mcpToolRequestQuestions>[1] } | null, liveApproval = false) {
  const calls: string[] = [];
  const responses: Array<{ response: unknown; delegate: unknown }> = [];
  const entry = {
    entryKind: "thread", title: "Target", lifecycle: { kind: "needsAttention" },
    pendingQuestionnaire: pending ? {
      requestKey: "key", itemId: null, turnId: null,
      request: { id: "key", questions: mcpToolRequestQuestions("why", pending.kind), ...pending.permission ? { permission: pending.permission } : {} },
    } : null,
  };
  const owners = {
    threadState: { controller: { getCanonicalThreadEntry: async () => entry } },
    approvals: {
      owns: () => liveApproval,
      decide: async (input: { decision: { kind: string } }) => { calls.push(`decide:${input.decision.kind}`); return { ok: true }; },
    },
    questionnaireResponses: {
      respond: async (request: { response: unknown; delegate: unknown }) => {
        responses.push({ response: request.response, delegate: request.delegate });
        return { ok: true, route: "live" };
      },
    },
    relayNetworkGrant: async () => { calls.push("relay"); },
  } as unknown as DelegationOwners;
  const ports = createDelegationPorts(owners);
  const approve = async (decision: "approve" | "always" | "deny") =>
    await ports.run.approve({ action: "approve", threadId: "target", requestKey: "key", decision }, delegate, target, signal);
  return { approve, answer: async () => await ports.run.answer({ action: "answer", threadId: "target", requestKey: "key", answers: { q: ["a"] } }, delegate, target, signal), calls, responses };
}

const network: WorkbenchPermissionSubject = {
  kind: "network", target: { kind: "thread", daemonId: "d" as never, hostname: "h", threadId: "t" as never, title: "T", projectName: "p", daemonProject: false },
};

test("a live approval is decided directly; Always is the session choice", async () => {
  const { approve, calls, responses } = harness(null, true);
  await approve("always");
  await approve("deny");
  assert.deepEqual(calls, ["decide:allowSession", "decide:decline"]);
  assert.equal(responses.length, 0);
});

test("a network prompt has the app write its grant before the delegated yes; a no writes nothing", async () => {
  const yes = harness({ permission: network });
  await yes.approve("approve");
  assert.deepEqual(yes.calls, ["relay"]);
  assert.deepEqual(yes.responses, [{ response: NetworkAccessDecision.response(true), delegate }]);
  const no = harness({ permission: network });
  await no.approve("deny");
  assert.deepEqual(no.calls, []);
  assert.deepEqual(no.responses, [{ response: NetworkAccessDecision.response(false), delegate }]);
});

test("Always only where the request offers it, and never on another agent's delegation ask", async () => {
  const connect = harness({ permission: { kind: "mcpConnection", server: "scratch", url: "http://127.0.0.1:4100/mcp" }, kind: "connect" });
  await assert.rejects(connect.approve("always"), /does not offer Always/u);
  await connect.approve("approve");
  assert.equal(connect.responses.length, 1);
  const tool = harness({ permission: { kind: "mcpTool", server: "s", tool: "t", title: null, description: "" }, kind: "enable" });
  await tool.approve("always");
  assert.equal(tool.responses.length, 1);
  const subscription = harness({ permission: { kind: "mcpSubscription", server: "s", event: "e", description: "", arguments: "{}", maxPerHour: 1 }, kind: "subscribe" });
  await subscription.approve("always");
  assert.equal(subscription.responses.length, 1);
  const delegation = harness({ permission: { kind: "delegation", action: "message", detail: "x" }, kind: "delegate" });
  await assert.rejects(delegation.approve("approve"), /Only the user/u);
  assert.equal(delegation.responses.length, 0);
});

test("answer refuses a permission request and approve refuses a plain questionnaire", async () => {
  await assert.rejects(harness({ permission: network }).answer(), /act approve/u);
  await assert.rejects(harness({}).approve("approve"), /act answer/u);
});
