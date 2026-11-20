/*
 * No production exports. Protect what a parent's forward or denial does to its child's user decision (an outside-sandbox approval
 * or a permission questionnaire): what the user is shown, which answer reaches the child, and refusals that decide nothing.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchApprovalSubject } from "workbench-shared/workbench/provider/provider-approval";
import type { WorkbenchUserInputRequest } from "workbench-shared/types";
import { resolveSubagentApproval, type ChildUserDecision, type ChildUserDecisionAnswer } from "./subagent-approvals";

const command: WorkbenchApprovalSubject = {
  kind: "command", command: "pnpm install", cwd: "C:/other", commandActions: [], justification: "Install deps.",
  networkTarget: null, rememberable: true,
};

const subscribe: WorkbenchUserInputRequest = {
  id: "workbench-mcp:child-key", title: "MCP event", summary: "", submitLabel: "Send",
  permission: { kind: "mcpSubscription", server: "wb", event: "timer", description: "Ticks.", arguments: "{}", maxPerHour: 4 },
  questions: [{
    id: "decision", header: "MCP event", question: "Resume my queue.", isSecret: false, allowOther: false,
    options: [{ label: "Approve", description: "" }, { label: "Always allow", description: "" }, { label: "Deny", description: "" }],
  }],
};

const allowOnce: ChildUserDecisionAnswer = { kind: "approval", decision: { kind: "allowOnce" } };

function child(pending: ChildUserDecision[], answer: ChildUserDecisionAnswer = allowOnce) {
  const asked: ChildUserDecision[] = [];
  const decided: Array<[string, ChildUserDecisionAnswer]> = [];
  const told: string[] = [];
  return {
    asked, decided, told,
    input: {
      name: "Marigold",
      threadId: "marigold-thread",
      read: async () => pending,
      decide: async (requestKey: string, decided_: ChildUserDecisionAnswer) => { decided.push([requestKey, decided_]); },
      ask: async (forwarded: ChildUserDecision) => { asked.push(forwarded); return answer; },
      tell: async (feedback: string) => { told.push(feedback); },
    },
  };
}

const signal = new AbortController().signal;

test("forwarding an approval names the child as its requester, keeps its reason unless replaced, saves no rule, and passes the user's decision on", async () => {
  const kept = child([{ kind: "approval", requestKey: "key", subject: command }]);
  assert.match(await resolveSubagentApproval(kept.input, { kind: "forward", justification: null }, signal), /approved/u);
  assert.deepEqual(kept.asked, [{ kind: "approval", requestKey: "key", subject: { ...command, requester: "marigold-thread", rememberable: false } }]);
  assert.deepEqual(kept.decided, [["key", allowOnce]]);

  const patch: WorkbenchApprovalSubject = { kind: "patch", reason: null, grantRoot: null, paths: ["a"] };
  const replaced = child([{ kind: "approval", requestKey: "key", subject: patch }], { kind: "approval", decision: { kind: "decline" } });
  assert.match(await resolveSubagentApproval(replaced.input, { kind: "forward", justification: "Needs the generated file." }, signal), /denied/u);
  assert.deepEqual(replaced.asked, [{ kind: "approval", requestKey: "key", subject: { ...patch, reason: "Needs the generated file.", requester: "marigold-thread" } }]);
  assert.deepEqual(replaced.decided, [["key", { kind: "approval", decision: { kind: "decline" } }]]);
});

test("forwarding a permission asks the user the same permission for the child, and hands their exact answer back", async () => {
  const always: ChildUserDecisionAnswer = { kind: "permission", response: { answers: { decision: { answers: ["Always allow"] } } } };
  const kept = child([{ kind: "permission", requestKey: "child-key", request: subscribe }], always);
  assert.match(await resolveSubagentApproval(kept.input, { kind: "forward", justification: null }, signal), /Always allow/u);
  const [forwarded] = kept.asked;
  assert.equal(forwarded?.kind, "permission");
  if (forwarded?.kind !== "permission") return;
  assert.deepEqual(forwarded.request.permission, { ...subscribe.permission, requester: "marigold-thread" });
  assert.equal(forwarded.request.questions[0]?.question, "Resume my queue.");
  assert.deepEqual(forwarded.request.questions[0]?.options, subscribe.questions[0]?.options);
  assert.deepEqual(kept.decided, [["child-key", always]]);

  const replaced = child([{ kind: "permission", requestKey: "child-key", request: subscribe }], always);
  await resolveSubagentApproval(replaced.input, { kind: "forward", justification: "Keeps the oracle lane looping." }, signal);
  assert.equal(replaced.asked[0]?.kind === "permission" && replaced.asked[0].request.questions[0]?.question, "Keeps the oracle lane looping.");
});

test("denying declines without asking the user, and the child still hears the parent's feedback", async () => {
  const approval = child([{ kind: "approval", requestKey: "key", subject: command }]);
  await resolveSubagentApproval(approval.input, { kind: "deny", feedback: "Use the sandboxed test command." }, signal);
  assert.deepEqual(approval.asked, []);
  assert.deepEqual(approval.decided, [["key", { kind: "approval", decision: { kind: "decline", feedback: "Use the sandboxed test command." } }]]);
  assert.deepEqual(approval.told, [], "an approval denial carries its own feedback");

  const permission = child([{ kind: "permission", requestKey: "child-key", request: subscribe }]);
  await resolveSubagentApproval(permission.input, { kind: "deny", feedback: "No timers; I will message you." }, signal);
  assert.deepEqual(permission.asked, []);
  assert.deepEqual(permission.decided, [["child-key", { kind: "permission", response: { answers: {} } }]]);
  assert.deepEqual(permission.told, ["No timers; I will message you."]);
});

test("no request, or several, decides nothing", async () => {
  const one: ChildUserDecision = { kind: "approval", requestKey: "a", subject: command };
  for (const pending of [[], [one, { kind: "permission", requestKey: "b", request: subscribe } as const]]) {
    const target = child(pending);
    await assert.rejects(resolveSubagentApproval(target.input, { kind: "deny", feedback: null }, signal), /Marigold/u);
    assert.deepEqual([target.asked, target.decided, target.told], [[], [], []]);
  }
});
