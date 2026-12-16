/* No exports. Protect that a personal agent acts only with the user's say: a held grant, or an ask answered Approve or Always. */
import assert from "node:assert/strict";
import test from "node:test";
import type { McpToolRequestDecision } from "workbench-shared/workbench/mcp/mcp-tool-request";
import type { ThreadGrantSubject } from "workbench-shared/workbench/thread/thread-grants";
import type { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";
import WorkbenchDelegationController, { type DelegationRequest } from "./WorkbenchDelegationController";

function harness(answers: McpToolRequestDecision[]) {
  const asked: WorkbenchPermissionSubject[] = [];
  const granted: ThreadGrantSubject[] = [];
  const ran: Array<{ action: string; delegate: object }> = [];
  const run = async (request: DelegationRequest, delegate: object) => { ran.push({ action: request.action, delegate }); return "done"; };
  const controller = new WorkbenchDelegationController({
    resolveCaller: async threadId => ({ threadId, title: "Personal agent" }),
    holds: async (_threadId, subject) => granted.some(held => JSON.stringify(held) === JSON.stringify(subject)),
    grant: async (_threadId, subject) => { granted.push(subject); },
    ask: async (_caller, permission) => { asked.push(permission); return answers.shift() ?? "deny"; },
    readThread: async threadId => threadId === "missing" ? null : { threadId, projectId: "p", title: "Target" },
    launchProject: choice => "chat" in choice ? null : { projectId: choice.projectId, name: "glitter", chat: false },
    run: { answer: run, approve: run, message: run, review: run, manage: run, launch: run },
  });
  const act = async (request: DelegationRequest) =>
    await (await controller.execute({ callerThreadId: "agent", cwd: "C:/x", request }, new AbortController().signal)).text();
  return { act, asked, granted, ran };
}

const message = { action: "message", threadId: "target", message: "ship it" } as const;

test("a denied ask runs nothing; Approve runs once and asks again next time", async () => {
  const { act, asked, ran } = harness(["deny", "approve", "approve"]);
  assert.match(await act(message), /did not let you/u);
  assert.deepEqual(ran, []);
  await act(message);
  await act(message);
  assert.equal(asked.length, 3);
  assert.deepEqual(asked[0], { kind: "delegation", action: "message", detail: "Send as you in \"Target\":\nship it", targetThreadId: "target", targetTitle: "Target" });
  assert.deepEqual(ran, [
    { action: "message", delegate: { threadId: "agent", title: "Personal agent" } },
    { action: "message", delegate: { threadId: "agent", title: "Personal agent" } },
  ]);
});

test("Always grants only that action, which then runs without asking", async () => {
  const { act, asked, granted, ran } = harness(["always", "deny"]);
  await act(message);
  await act(message);
  assert.deepEqual(granted, [{ kind: "delegation", action: "message" }]);
  assert.equal(asked.length, 1);
  assert.match(await act({ action: "manage", threadId: "target", operation: "archive" }), /did not let you/u, "another action still asks");
  assert.equal(ran.length, 2);
});

test("acting on itself, an unknown thread or no single launch place is refused before anyone is asked", async () => {
  const { act, asked } = harness(["approve"]);
  assert.match(await act({ ...message, threadId: "agent" }), /your own thread/u);
  assert.match(await act({ ...message, threadId: "missing" }), /not on this daemon/u);
  assert.match(await act({ action: "launch", message: "hi" }), /exactly one/u);
  assert.match(await act({ action: "launch", projectId: "p", chat: true, message: "hi" }), /exactly one/u);
  assert.match(await act({ action: "launch", chat: true, message: "hi" }), /no chat project/u);
  assert.equal(asked.length, 0);
});
