/*
 * No exports. Protect direct dispatch, caller-scoped store access, claim identity, reload dirt, response adaptation, cancellation
 * and which CLI calls reach the transcript.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { NativeThreadIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";

import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import NativeArtifactStage from "workbench-shared/process/NativeArtifactStage";
import type { WorkbenchDaemonEndpoint } from "workbench-shared/http/workbench-daemon-endpoint";
import { verifyNativeSidecarArtifact } from "workbench-shared/native/native-sidecar-artifact";
import { publishDaemonEndpoint } from "workbench-shared/process/workbench-daemon-endpoint";
import { LAUNCHER_SIDECAR_ARTIFACT } from "workbench-shared/native/native-sidecar-artifacts";
import WorkbenchAgentCommandController from "./WorkbenchAgentCommandController";
import WorkbenchAgentCommandLogger from "./WorkbenchAgentCommandLogger";
import type { WorkbenchCliCall } from "./WorkbenchCliCallTranscript";
import type { WorkbenchToolCallResult } from "../lib/workbench/cli/workbench-agent-cli-responses";
import { issueWorkbenchRunToken, WORKBENCH_RUN_TOKEN_FORM_FIELD } from "../exec/workbench-run-tokens";
import CodexToolsController from "../providers/codex/CodexToolsController";
import type { WorkbenchPatchClaimCheck } from "../providers/provider-execution";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";

const reloadCatalog = [
  { access: "agent" as const, description: "Core", safeAll: true, scope: "server:core" },
  { access: "agent" as const, description: "MCP", safeAll: true, scope: "server:mcp" },
  { access: "agent" as const, description: "Topology", safeAll: false, scope: "server:topology" },
  { access: "cli" as const, description: "Codex harness", destructive: true, safeAll: false, scope: "harness:codex" },
  { access: "operator" as const, description: "Process", destructive: true, safeAll: false, scope: "server:process" },
];

function patchClaimPort(
  resolvePatchCaller: ConstructorParameters<typeof CodexToolsController>[0]["resolvePatchCaller"],
  check: WorkbenchPatchClaimCheck,
) {
  const tools = new CodexToolsController({
    resolvePatchCaller,
    readCallerThread: async () => { throw new Error("Unexpected shell caller lookup"); },
    shell: {},
  });
  return (harness: string, input: Parameters<CodexToolsController["patchClaims"]>[0], signal: AbortSignal) => {
    assert.equal(harness, "codex");
    return tools.patchClaims(input, check, signal);
  };
}

function deferred<TValue>() {
  let resolve!: (value: TValue) => void;
  const promise = new Promise<TValue>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

async function startController(controller: WorkbenchAgentCommandController, onHandled: () => void = () => undefined) {
  let endpoint: WorkbenchDaemonEndpoint | null = null;
  const server = http.createServer((request, response) => {
    if (request.url === "/healthz") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(endpoint));
      return;
    }
    void controller.handleHttpRequest(request, response).finally(onHandled);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  endpoint = { version: 1, instanceId: randomUUID(), pid: process.pid, origin };
  const published = endpoint;
  return {
    close: async () => await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
    origin,
    /** Publish this server as the daemon under `dataRoot`, as launchers discover it. */
    publish: async (dataRoot: string) => await publishDaemonEndpoint(path.join(dataRoot, "daemon", "runtime.json"), published),
  };
}

function agentCommandBody(args: string[], cwd = process.cwd()) {
  const body = new URLSearchParams({ cwd });
  for (const arg of args) body.append("arg", arg);
  return body.toString();
}

function subagentCommandBody(args: string[]) {
  const body = new URLSearchParams(agentCommandBody(args));
  body.set("callerThreadId", "parent-thread");
  return body.toString();
}

function applyPatchHookBody(command: string, sessionId = "parent-thread", callerThreadId: string | null = "parent-thread") {
  const body = new URLSearchParams(agentCommandBody(["__hook", "apply-patch-claim"]));
  if (callerThreadId) body.set("callerThreadId", callerThreadId);
  body.set("callerHarness", "codex");
  body.set("hookInput", JSON.stringify({
    cwd: process.cwd(),
    session_id: sessionId,
    tool_use_id: "patch-one",
    tool_input: { command },
    tool_name: "apply_patch",
    turn_id: "turn-one",
  }));
  return body.toString();
}

function createBrowsePort(executeBrowseRequest: (body: Buffer, signal: AbortSignal) => Promise<Response>) {
  return {
    executeBrowseRequest,
    executeSessionRequest: async () => Response.json({ generatedAt: new Date(0).toISOString(), projectId: null, sessions: [] }),
    readReloadDirtSnapshot: () => ({ dirtyScopes: [], error: null, pendingScopes: [] }),
    getReloadScopeCatalog: () => reloadCatalog,
  };
}

test("shell store access crosses HTTP per request rather than inheriting daemon permissions", async t => {
  const temporary = await WorkbenchTemporaryDirectory.create("store-cli-access-");
  t.after(() => temporary.dispose());
  const flag = "DANGEROUSLY_ACCESS_ENV_VARS";
  const saved = process.env[flag];
  t.after(() => {
    if (saved === undefined) delete process.env[flag];
    else process.env[flag] = saved;
  });
  const calls: object[] = [];
  const controller = new WorkbenchAgentCommandController("http://127.0.0.1:4500", {
    ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
    executeProjectStoreRequest: async body => {
      calls.push(body);
      return new Response("fixture-value\n");
    },
  }, undefined, undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }));
  const server = await startController(controller);
  t.after(server.close);
  const dataRoot = path.join(temporary.path, "data");
  await server.publish(dataRoot);
  const artifact = await verifyNativeSidecarArtifact(path.resolve(import.meta.dirname, "../../.."), LAUNCHER_SIDECAR_ARTIFACT);
  const launcher = await new NativeArtifactStage({ runtimeRoot: dataRoot }).stage({ label: "launcher", executable: artifact });
  for (const scenario of [
    { daemon: "", child: "1", action: "get", allowed: true },
    { daemon: "", child: "", action: "get", allowed: false },
    { daemon: "", child: "true", action: "get", allowed: false },
    { daemon: "1", child: "", action: "get", allowed: false },
    { daemon: "", child: "1", action: "set", allowed: false },
  ]) {
    await t.test(JSON.stringify(scenario), async () => {
      process.env[flag] = scenario.daemon;
      const previousCalls = calls.length;
      const result = promisify(execFile)(launcher, [
        "store", scenario.action, "API_KEY", ...(scenario.action === "set" ? ["replacement"] : []),
      ], {
        cwd: temporary.path,
        env: {
          ...process.env,
          [flag]: scenario.child,
          WORKBENCH_THREAD_ID: "managed-fixture",
          WORKBENCH_DATA_ROOT: dataRoot,
        },
      });
      if (scenario.allowed) {
        const output = await result;
        assert.equal(output.stdout, "fixture-value\n");
        assert.equal(output.stderr, "");
        assert.equal(calls.length, previousCalls + 1);
        assert.equal(Reflect.get(calls.at(-1)!, "action"), "get");
        assert.equal(Reflect.get(calls.at(-1)!, "key"), "API_KEY");
      } else {
        await assert.rejects(result, error => {
          const failure = error as Error & { stdout: string; stderr: string };
          assert.equal(failure.stdout, "");
          assert.match(failure.stderr, /not available to Workbench-managed agents/);
          return true;
        });
        assert.equal(calls.length, previousCalls);
      }
    });
  }
});

test("native file claim ingress dispatches the exact OpenCode request without trusting form ownership", async t => {
  const requests: object[] = [];
  const controller = new WorkbenchAgentCommandController("http://127.0.0.1:4500", {
    ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
    patchClaims: async (harness, input) => {
      requests.push({ harness, input });
      return JSON.stringify({ allowed: false, reason: "claim required" });
    },
  }, undefined, undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }));
  const server = await startController(controller);
  t.after(server.close);
  const body = new URLSearchParams(agentCommandBody(["__hook", "file-change-claim"], "C:/untrusted"));
  body.set("callerHarness", "opencode");
  const raw = JSON.stringify({ sessionID: "native", resources: ["source.ts", "destination.ts"] });
  body.set("hookInput", raw);
  const response = await fetch(server.origin, { method: "POST", body });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { allowed: false, reason: "claim required" });
  assert.deepEqual(requests, [{ harness: "opencode", input: { raw, callerThreadId: null } }]);
});

test("dispatches token counting and scopes only managed-thread help by cwd", async () => {
  const requests: object[] = [];
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      executeTokenCount: async (body) => {
        requests.push(body);
        return new Response("7 tokens for gpt-5-test\n");
      },
      workbenchProjectRoot: "C:/workbench",
    },
    undefined, undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const counted = await controller.executeStructuredRequest({
    body: { cwd: "C:/other", kind: "text", model: "gpt-5-test", text: "hello" },
    method: "POST",
    path: "/internal/tokens",
    responseKind: "native",
  }, new AbortController().signal);
  assert.equal(await counted.text(), "7 tokens for gpt-5-test\n");
  assert.deepEqual(requests, [{ cwd: "C:/other", kind: "text", model: "gpt-5-test", text: "hello" }]);

  const server = await startController(controller);
  try {
    const request = async (args: string[], cwd: string, callerThreadId: string | null = null) => {
      const body = new URLSearchParams(agentCommandBody(args, cwd));
      if (callerThreadId) body.set("callerThreadId", callerThreadId);
      return await fetch(`${server.origin}/daemon/agent-command`, {
        body,
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
    };
    const userCount = await request(["tokens", "instructions"], "C:/other");
    assert.equal(userCount.status, 200);
    assert.deepEqual(requests.at(-1), {
      callerThreadId: null,
      cwd: "C:/other",
      kind: "instructions",
      model: "gpt-5.6",
    });
    const help = async (cwd: string, callerThreadId: string | null = null) => await request(["--help"], cwd, callerThreadId).then(async (response) => await response.text());
    assert.match(await help("C:/other"), /wb tokens instructions/u);
    assert.doesNotMatch(await help("C:/other", "thread"), /wb tokens instructions/u);
    assert.match(await help("C:/workbench", "thread"), /wb tokens instructions/u);
  } finally {
    await server.close();
  }
});

test("direct Git arc dispatch receives the caller cancellation signal", async () => {
  let receivedSignal: AbortSignal | null = null;
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      executeGitArcRequest: async (_body, signal) => {
        receivedSignal = signal;
        return Response.json({ checkpointCommit: "a".repeat(40), collisions: [], scopePaths: ["src/a.ts"] });
      },
    },
    undefined, undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const cancellation = new AbortController();
  const response = await controller.executeStructuredRequest({
    body: { action: "arcWait", cwd: "C:/repo", harness: "codex", threadId: "thread-one" },
    method: "POST",
    path: "/api/git-checkpoint",
    responseKind: "git-arc-wait",
  }, cancellation.signal);
  assert.equal(response.status, 200);
  assert.equal(receivedSignal, cancellation.signal);
});

test("transcript CLI dispatch keeps Workbench target ids from any folder and refuses all-projects outside the root", async () => {
  const bodies: object[] = [];
  const controller = new WorkbenchAgentCommandController("http://127.0.0.1:1", {
    ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
    workbenchProjectRoot: "C:/workbench",
    resolveCaller: async () => ({ threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("wb-caller"), nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse("native-caller"), harness: "codex" }),
    executeTranscriptQuery: async (body) => { bodies.push(body); return new Response("stored results"); },
  }, undefined, undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }));
  const server = await startController(controller);
  try {
    const dispatch = async (cwd: string, ...extra: string[]) => {
      const body = new URLSearchParams(agentCommandBody(["transcript", "search", "--thread", "wb-target", "--query", "needle", ...extra], cwd));
      body.set("callerThreadId", "native-caller");
      return (await fetch(`${server.origin}/daemon/agent-command`, { method: "POST", body })).status;
    };
    assert.equal(await dispatch("C:/other"), 200);
    assert.equal(await dispatch("C:/workbench"), 200);
    assert.equal(await dispatch("C:/other", "--all-projects"), 400);
    assert.equal(bodies.length, 2);
    assert.ok("threads" in bodies[0]!);
    assert.deepEqual(bodies[0].threads, ["wb-target"]);
  } finally { await server.close(); await controller.dispose(); }
});

test("claim stats CLI dispatch preserves cwd and cancellation without an HTTP fallback", async () => {
  const signal = new AbortController().signal;
  const controller = new WorkbenchAgentCommandController("http://127.0.0.1:1", {
    ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
    executeClaimStats: async (body, receivedSignal) => {
      assert.equal(receivedSignal, signal);
      assert.deepEqual(body, { cwd: "C:/repo", range: "all", page: 2, file: "root:src/file.ts" });
      return new Response("managed-id  title");
    },
  }, undefined, undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }));
  const response = await controller.executeStructuredRequest({
    body: { cwd: "C:/repo", range: "all", page: 2, file: "root:src/file.ts" },
    method: "POST", path: "/internal/stats/claims", responseKind: "native",
  }, signal);
  assert.equal(await response.text(), "managed-id  title");
});

test("direct questionnaire dispatch receives the caller cancellation signal", async () => {
  let receivedSignal: AbortSignal | null = null;
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      executeQuestionnaireRequest: async (_body, signal) => {
        receivedSignal = signal;
        return Response.json({ answers: { details: { answers: ["answer"] } } });
      },
    },
    undefined, undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const cancellation = new AbortController();
  const response = await controller.executeStructuredRequest({
    body: { callerThreadId: "thread-one", cwd: "C:/repo", questions: [] },
    method: "POST",
    path: "/api/request-user-input",
    responseKind: "json",
  }, cancellation.signal);
  assert.equal(response.status, 200);
  assert.equal(receivedSignal, cancellation.signal);
});

test("dispatches thread Git directly and fails closed without a direct owner", async () => {
  const receivedBodies: object[] = [];
  let fetchCount = 0;
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      executeThreadGitRequest: async (body) => {
        receivedBodies.push(body);
        return Response.json({ ok: true });
      },
    },
    async () => {
      fetchCount += 1;
      throw new Error("unexpected Next fetch");
    },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const signal = new AbortController().signal;
  const response = await controller.executeStructuredRequest({
    body: { action: "status" },
    method: "POST",
    path: "/api/git",
    responseKind: "native",
  }, signal);

  assert.equal(response.status, 200);
  assert.deepEqual(receivedBodies, [{ action: "status" }]);
  await assert.rejects(
    controller.executeStructuredRequest({
      method: "GET",
      path: "/api/unowned",
      responseKind: "native",
    }, signal),
    /no direct daemon dispatch/u,
  );
  assert.equal(fetchCount, 0);
});

test("answers the private apply_patch hook from the active claim owner", async () => {
  const checkedPaths: string[][] = [];
  const checkedThreadIds: string[] = [];
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
        ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
        patchClaims: patchClaimPort(async (threadId) => {
          assert.ok(threadId === "97d84a45-0d43-4d20-a996-e6b8bd8ad149" || threadId === "provider-thread");
          return { harness: "codex", threadId: WorkbenchThreadIdSchema.parse("97d84a45-0d43-4d20-a996-e6b8bd8ad149"), nativeThreadId: NativeThreadIdSchema.parse("provider-thread") };
        }, async ({ paths, threadId }) => {
        checkedPaths.push(paths);
        checkedThreadIds.push(threadId);
        return paths.some((filePath) => filePath.endsWith("unclaimed.ts"))
          ? { allowed: false, pendingProposals: [], uncoveredPaths: paths.filter((filePath) => filePath.endsWith("unclaimed.ts")) }
          : { allowed: true, pendingProposals: [], uncoveredPaths: [] };
      }),
    },
    async () => { throw new Error("claim denial must not wait on marker transport"); },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const request = async (filePath: string) => await fetch(`${server.origin}/daemon/agent-command`, {
      body: applyPatchHookBody(`*** Begin Patch\n*** Update File: ${filePath}\n@@\n-old\n+new\n*** End Patch`, "provider-thread", "97d84a45-0d43-4d20-a996-e6b8bd8ad149"),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    const allowed = await request("claimed.ts");
    assert.equal(allowed.status, 200);
    assert.deepEqual(JSON.parse(await allowed.text()), {});
    const denied = await request("unclaimed.ts");
    assert.equal(denied.status, 200);
    const deniedDecision = JSON.parse(await denied.text()) as {
      additionalContext?: string;
      hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string };
      systemMessage: string;
    };
    assert.deepEqual(deniedDecision.hookSpecificOutput, {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `apply_patch denied. No active Git arc claim covers ${checkedPaths[1]![0]}. Claim every path before editing.`,
    });
    assert.equal(deniedDecision.additionalContext, undefined);
    assert.match(deniedDecision.systemMessage, /^workbench:file-change-failure:v1:/u);
    assert.deepEqual(JSON.parse(deniedDecision.systemMessage.replace(/^workbench:file-change-failure:v1:/u, "")), {
      changes: [{
        additions: 1,
        deletions: 1,
        kind: { move_path: null, type: "update" },
        path: checkedPaths[1]![0],
      }],
    });

    const mixed = await fetch(`${server.origin}/daemon/agent-command`, {
      body: applyPatchHookBody("*** Begin Patch\n*** Add File: claimed.ts\n+claimed\n*** Add File: unclaimed.ts\n+unclaimed\n*** End Patch", "provider-thread", null),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    const mixedDecision = await mixed.json() as { systemMessage: string };
    const mixedPayload = JSON.parse(mixedDecision.systemMessage.replace(/^workbench:file-change-failure:v1:/u, "")) as { changes: Array<{ path: string }> };
    assert.deepEqual(mixedPayload.changes.map((change) => change.path), [checkedPaths[2]![1]]);
    assert.deepEqual(checkedThreadIds, Array(3).fill("97d84a45-0d43-4d20-a996-e6b8bd8ad149"));
  } finally {
    await server.close();
  }
});

test("returns Codex deny decisions for mismatched identity, malformed input, and claim-read failure", async () => {
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      patchClaims: patchClaimPort(async () => ({
        harness: "codex", threadId: WorkbenchThreadIdSchema.parse("97d84a45-0d43-4d20-a996-e6b8bd8ad149"),
        nativeThreadId: NativeThreadIdSchema.parse("parent-thread"),
      }), async () => { throw new Error("claim registry unavailable"); }),
    },
    undefined, undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const send = async (body: string) => await fetch(`${server.origin}/daemon/agent-command`, {
      body,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    const mismatch = await send(applyPatchHookBody("*** Begin Patch\n*** Delete File: claimed.ts\n*** End Patch", "different-thread"));
    assert.equal(mismatch.status, 200);
    assert.match((await mismatch.json() as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput.permissionDecisionReason, /session_id does not match/u);
    const unavailable = await send(applyPatchHookBody("*** Begin Patch\n*** Delete File: claimed.ts\n*** End Patch"));
    assert.equal(unavailable.status, 200);
    assert.match((await unavailable.json() as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput.permissionDecisionReason, /claim registry unavailable/u);
    const malformed = new URLSearchParams(agentCommandBody(["__hook", "apply-patch-claim"]));
    malformed.set("callerHarness", "codex");
    malformed.set("hookInput", "not json");
    const malformedResponse = await send(malformed.toString());
    assert.equal(malformedResponse.status, 200);
    const malformedDecision = await malformedResponse.json() as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
    assert.equal(malformedDecision.hookSpecificOutput.permissionDecision, "deny");
    assert.match(malformedDecision.hookSpecificOutput.permissionDecisionReason, /not valid JSON/u);
  } finally {
    await server.close();
  }
});

test("dispatches Browse commands directly without an internal fetch and preserves response adaptation", async () => {
  let receivedBody = "";
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    createBrowsePort(async (body) => {
      receivedBody = body.toString("utf8");
      return Response.json({
        durationMs: 1,
        exitCode: 0,
        ok: true,
        stderr: "",
        stdout: "direct Browse owner\n",
      });
    }),
    async () => { throw new Error("unexpected internal fetch"); },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const response = await fetch(`${server.origin}/daemon/agent-command`, {
      body: agentCommandBody(["browse", "run", "--thread", "thread-1", "--command", "status"]),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "direct Browse owner\n");
    assert.match(receivedBody, /"commands":\["status"\]/u);
  } finally {
    await server.close();
  }
});

test("renders complete help without an internal capability request", async () => {
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
    async () => { throw new Error("unexpected internal fetch"); },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const response = await fetch(`${server.origin}/daemon/agent-command`, {
      body: agentCommandBody(["--help"]),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /wb git arc restore/u);
  } finally {
    await server.close();
  }
});

test("dispatches rg arguments with the caller's cwd to the search owner", async () => {
  let received = null as { request: object; signal: AbortSignal } | null;
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
    async () => { throw new Error("unexpected internal fetch"); },
    {
      execute: async (request, signal) => {
        received = { request, signal };
        return new Response("one match\n");
      },
    },
    new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const body = new URLSearchParams(agentCommandBody(["rg", "--", "-n", "a pattern with 'quotes'", "webapp"]));
    body.set("callerHarness", "opencode");
    const response = await fetch(`${server.origin}/daemon/agent-command`, {
      body,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "one match\n");
    assert.deepEqual(received?.request, {
      args: ["-n", "a pattern with 'quotes'", "webapp"],
      cwd: process.cwd(),
    });
    assert.equal(received?.signal.aborted, false);
  } finally {
    await server.close();
  }
});

test("dispatches Markdown toc directly with exact heading ranges", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-toc-command-");
  const root = temporary.path;
  await writeFile(path.join(root, "guide.md"), [
    "## Parent",
    "body",
    "### Child",
    "child body",
    "## Next",
  ].join("\n").concat("\n"));
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
    async () => { throw new Error("unexpected internal fetch"); },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const response = await fetch(`${server.origin}/daemon/agent-command`, {
      body: agentCommandBody(["toc", "guide.md"], root),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), [
      "1-4 ## Parent",
      "3-4 ### Child",
      "5-5 ## Next",
      "",
    ].join("\n"));
  } finally {
    await server.close();
    await temporary.dispose();
  }
});

test("dispatches native subagent commands directly without waiting on Next fetch headers", async () => {
  let receivedRequest = null as { method?: string; params?: unknown } | null;
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      requestManagedThread: async (request) => {
        receivedRequest = request;
        return { id: request.id ?? null, result: { text: "profile listing" } };
      },
    },
    async () => { throw new Error("unexpected internal fetch"); },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const response = await fetch(`${server.origin}/daemon/agent-command`, {
      body: subagentCommandBody(["subagent", "profiles"]),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(response.status, 200);
    assert.equal((await response.text()).trim(), "profile listing");
    assert.equal(receivedRequest?.method, "workbench/subagent/profiles");
    assert.deepEqual(receivedRequest?.params, {
      action: "profiles",
      callerThreadId: "parent-thread",
      cwd: process.cwd(),
      workbenchOrigin: "http://127.0.0.1:4500",
    });
  } finally {
    await server.close();
  }
});

test("CLI audience follows canonical child identity before dispatch", async () => {
  const dispatched: string[] = [];
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      resolveCaller: async threadId => ({
        harness: "codex",
        nativeThreadId: NativeThreadIdSchema.parse(`native-${threadId}`),
        subagent: threadId === "child",
        threadId: WorkbenchThreadIdSchema.parse(threadId),
      } as never),
      executeGitArcRequest: async () => {
        dispatched.push("git");
        return Response.json({ proposalId: "proposal" });
      },
      requestManagedThread: async request => {
        dispatched.push(String(request.method));
        return { id: request.id ?? null, result: {} };
      },
    },
    async () => { throw new Error("unexpected internal fetch"); },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const run = async (threadId: string, args: string[]) => {
      const body = new URLSearchParams(agentCommandBody(args));
      body.set("callerThreadId", threadId);
      body.set("callerHarness", "codex");
      return await fetch(`${server.origin}/daemon/agent-command`, {
        body,
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
    };
    for (const args of [
      ["git", "arc", "propose", "--title", "child proposal"],
      ["subagent", "list"],
    ]) {
      const response = await run("child", args);
      assert.equal(response.status, 400);
      assert.match(await response.text(), /belongs to the parent thread/u);
    }
    assert.deepEqual(dispatched, []);

    const parent = await run("parent", ["git", "arc", "propose", "--title", "parent proposal"]);
    assert.equal(parent.status, 200);
    assert.deepEqual(dispatched, ["git"]);
  } finally {
    await server.close();
  }
});

test("skill command returns its daemon-owned plain text without an envelope", async () => {
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      resolveCaller: async () => ({
        harness: "codex",
        nativeThreadId: NativeThreadIdSchema.parse("native-thread"),
        threadId: WorkbenchThreadIdSchema.parse("managed-thread"),
      }),
      executeSkillRequest: async body => {
        assert.deepEqual(body, {
          cwd: process.cwd(),
          name: "react",
          threadId: "managed-thread",
        });
        return new Response("# rendered body\n", { headers: { "content-type": "text/plain" } });
      },
    },
    async () => { throw new Error("unexpected internal fetch"); },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const body = new URLSearchParams(agentCommandBody(["skill", "react"]));
    body.set("callerThreadId", "managed-thread");
    body.set("callerHarness", "codex");
    const response = await fetch(`${server.origin}/daemon/agent-command`, {
      body, headers: { "Content-Type": "application/x-www-form-urlencoded" }, method: "POST",
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "# rendered body\n");
  } finally {
    await server.close();
  }
});

test("dispatches global messages through the direct managed-thread transport", async () => {
  let receivedRequest: { method?: string; params?: unknown } | null = null;
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      requestManagedThread: async (request) => {
        receivedRequest = request;
        return { id: request.id ?? null, result: {} };
      },
    },
    async () => { throw new Error("unexpected internal fetch"); },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const response = await fetch(`${server.origin}/daemon/agent-command`, {
      body: subagentCommandBody([
        "message", "agent", "--thread", "review-target", "--message", "Review feedback.", "--user-visible-simple-version", "Sent review notes.",
      ]),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(response.status, 200);
    assert.deepEqual(receivedRequest, {
      id: 0,
      method: "workbench/message",
      params: {
        callerThreadId: "parent-thread",
        cwd: process.cwd(),
        message: "Review feedback.",
        threadId: "review-target",
        userVisibleSimpleVersion: "Sent review notes.",
        workbenchOrigin: "http://127.0.0.1:4500",
      },
    });
  } finally {
    await server.close();
  }
});

test("native message waits return their owner's reply and cancel on caller disconnect", async () => {
  const started = deferred<AbortSignal>();
  const aborted = deferred<Error>();
  let block = false;
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      executeMessageWaitRequest: async (_body, signal) => {
        if (!block) return new Response("reply from the selected sender\n");
        started.resolve(signal);
        return await new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted.resolve(signal.reason);
            reject(signal.reason);
          }, { once: true });
        });
      },
    },
    async () => { throw new Error("unexpected internal fetch"); },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const body = subagentCommandBody(["message", "wait", "--thread", "sender", "--name", "luna"]);
    const response = await fetch(`${server.origin}/daemon/agent-command`, {
      body, method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "reply from the selected sender\n");
    block = true;
    const request = http.request(`${server.origin}/daemon/agent-command`, {
      method: "POST", headers: {
        "Content-Length": Buffer.byteLength(body), "Content-Type": "application/x-www-form-urlencoded",
      },
    });
    request.on("error", () => undefined);
    request.end(body);
    await started.promise;
    request.destroy();
    assert.match((await aborted.promise).message, /disconnected/u);
  } finally {
    await server.close();
  }
});

test("dispatches thread refresh through the direct managed-thread transport", async () => {
  let receivedRequest: { method?: string; params?: unknown } | null = null;
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      requestManagedThread: async (request) => {
        receivedRequest = request;
        return { id: request.id ?? null, result: { accepted: true, threadId: "parent-thread", turnId: "turn-one" } };
      },
    },
    async () => { throw new Error("unexpected internal fetch"); },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const response = await fetch(`${server.origin}/daemon/agent-command`, {
      body: subagentCommandBody(["thread", "refresh"]),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "Thread refresh scheduled.\n");
    assert.deepEqual(receivedRequest, {
      id: 0,
      method: "workbench/thread/resume",
      params: { callerThreadId: "parent-thread", cwd: process.cwd() },
    });
  } finally {
    await server.close();
  }
});

test("aborts the direct subagent wait when the native caller disconnects", async () => {
  const waitStarted = deferred<AbortSignal>();
  const waitAborted = deferred<void>();
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      requestManagedThread: async (message, signal) => {
        assert.equal(message.method, "workbench/subagent/wait");
        assert.ok(signal);
        waitStarted.resolve(signal);
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        waitAborted.resolve();
        return { id: 0, error: { code: -32000, message: "Subagent wait cancelled." } };
      },
    },
    async () => { throw new Error("unexpected internal fetch"); },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const body = subagentCommandBody(["subagent", "wait", "--id", "child-thread", "--yield-ms", "60000"]);
    const request = http.request(`${server.origin}/daemon/agent-command`, {
      headers: {
        "Content-Length": Buffer.byteLength(body),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      method: "POST",
    });
    request.on("error", () => undefined);
    request.end(body);
    assert.equal((await waitStarted.promise).aborted, false);
    request.destroy();
    await waitAborted.promise;
  } finally {
    await server.close();
  }
});

test("aborts direct Browse execution when the native caller disconnects", async () => {
  const started = deferred<AbortSignal>();
  const aborted = deferred<Error>();
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    createBrowsePort(async (_body, signal) => {
      started.resolve(signal);
      return await new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const error = signal.reason instanceof Error ? signal.reason : new Error("aborted");
          aborted.resolve(error);
          reject(error);
        }, { once: true });
      });
    }),
    undefined, undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const body = agentCommandBody(["browse", "run", "--thread", "thread-1", "--command", "status"]);
    const request = http.request(`${server.origin}/daemon/agent-command`, {
      headers: {
        "Content-Length": Buffer.byteLength(body),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      method: "POST",
    });
    request.on("error", () => undefined);
    request.end(body);
    await started.promise;
    request.destroy();
    assert.match((await aborted.promise).message, /disconnected/u);
  } finally {
    await server.close();
  }
});

test("dispatches Thread Recall directly and preserves caller cancellation", async () => {
  const started = deferred<AbortSignal>();
  const aborted = deferred<Error>();
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      executeThreadRecallRequest: async (_request, signal) => {
        started.resolve(signal);
        return await new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            const error = signal.reason instanceof Error ? signal.reason : new Error("aborted");
            aborted.resolve(error);
            reject(error);
          }, { once: true });
        });
      },
    },
    async () => { throw new Error("unexpected Next fetch"); },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const body = agentCommandBody(["thread", "recall", "--thread", "thread-1"]);
    const request = http.request(`${server.origin}/daemon/agent-command`, {
      headers: {
        "Content-Length": Buffer.byteLength(body),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      method: "POST",
    });
    request.on("error", () => undefined);
    request.end(body);
    await started.promise;
    request.destroy();
    assert.match((await aborted.promise).message, /disconnected/u);
  } finally {
    await server.close();
  }
});

test("reload admission releases the handler before terminal polling completes", async () => {
  const handled = deferred<void>();
  const pollStarted = deferred<void>();
  const terminal = deferred<Response>();
  const fetchRequest: typeof fetch = async (_input, init) => {
    if (init?.method === "POST") {
      return Response.json({
        appliedScopes: [], completedAt: null, error: null, ok: true,
        queuedScopes: [], requestedScopes: ["server:core"], startedAt: 1, state: "running",
      });
    }
    pollStarted.resolve();
    return await terminal.promise;
  };
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
    fetchRequest,
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller, () => handled.resolve());
  try {
    let clientSettled = false;
    const client = fetch(`${server.origin}/daemon/agent-command`, {
      body: agentCommandBody(["reload", "--server:core"]),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    }).then((response) => {
      clientSettled = true;
      return response;
    });

    await handled.promise;
    assert.equal(clientSettled, false);
    await pollStarted.promise;
    controller.beginRuntimeDrain();
    terminal.resolve(Response.json({
      appliedScopes: ["server:core"], completedAt: 2, error: null, ok: true,
      queuedScopes: [], requestedScopes: ["server:core"], startedAt: 1, state: "succeeded",
    }));

    const response = await client;
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "Reload succeeded.\nApplied: server:core\nQueued: none\n");
  } finally {
    await server.close();
  }
});

test("caller metadata cannot convert a user reload into managed admission", async () => {
  const requests: Record<string, unknown>[] = [];
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
    },
    async (_input, init) => {
      requests.push(typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {});
      return Response.json({
        appliedScopes: ["server:mcp", "server:topology"], completedAt: 2, error: null, ok: true,
        queuedScopes: [], requestedScopes: ["server:mcp", "server:topology"], startedAt: 1, state: "succeeded",
      });
    },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const body = new URLSearchParams(agentCommandBody(["reload", "--server:mcp", "--server:topology"]));
    body.set("callerHarness", "codex");
    body.set("callerThreadId", "thread-one");
    const response = await fetch(`${server.origin}/daemon/agent-command`, {
      body: body.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Applied: server:mcp, server:topology/u);
    assert.deepEqual(requests, [{ scopes: ["server:mcp", "server:topology"] }]);
  } finally {
    await server.close();
  }
});

test("dirt and all share the live dirt snapshot while unsafe remains explicit", async () => {
  const requestBodies: Record<string, unknown>[] = [];
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      readReloadDirtSnapshot: () => ({
        dirtyScopes: [
          { description: "Core", destructive: false, scope: "server:core" },
          { description: "Codex harness", destructive: true, scope: "harness:codex" },
        ],
        error: null,
        pendingScopes: [],
      }),
    },
    async (_input, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      requestBodies.push(body);
      const scopes = body.scopes as string[];
      return Response.json({
        appliedScopes: scopes, completedAt: 2, error: null, ok: true,
        queuedScopes: [], requestedScopes: scopes, startedAt: 1, state: "succeeded",
      });
    },
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  const run = async (args: string[]) => await fetch(`${server.origin}/daemon/agent-command`, {
    body: agentCommandBody(args), headers: { "Content-Type": "application/x-www-form-urlencoded" }, method: "POST",
  });
  try {
    assert.equal(await (await run(["dirt"])).text(), "server:core\nharness:codex\n");
    assert.match(await (await run(["reload", "--all"])).text(), /Applied: server:core/u);
    assert.match(await (await run(["reload", "--all", "--unsafe"])).text(), /Applied: server:core, harness:codex/u);
    assert.deepEqual(requestBodies, [
      { scopes: ["server:core"] },
      { scopes: ["server:core", "harness:codex"] },
    ]);
  } finally {
    await server.close();
  }
});

test("managed hard reloads bypass the direct coordinator", async () => {
  const requests: Array<{ body: Record<string, unknown>; method: string }> = [];
  const fetchRequest: typeof fetch = async (_input, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    requests.push({ body, method });
    if (method === "POST") {
      return Response.json({
        appliedScopes: [], completedAt: null, error: null, ok: true,
        queuedScopes: [], requestedScopes: ["server:process"], startedAt: 1, state: "running",
      });
    }
    return Response.json({
      appliedScopes: ["server:process"], completedAt: 2, error: null, ok: true,
      queuedScopes: [], requestedScopes: ["server:process"], startedAt: 1, state: "succeeded",
    });
  };
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    {
      ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
      getReloadScopeCatalog: () => reloadCatalog,
    },
    fetchRequest,
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller);
  try {
    const body = new URLSearchParams(agentCommandBody(["reload", "--hard"]));
    body.set("callerThreadId", "thread-one");
    const response = await fetch(`${server.origin}/daemon/agent-command`, {
      body: body.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Applied: server:process/u);
    assert.deepEqual(requests, [
      {
        body: { scopes: ["server:process"] },
        method: "POST",
      },
      { body: {}, method: "GET" },
    ]);
  } finally {
    await server.close();
  }
});

test("disconnecting after reload admission aborts terminal polling", async () => {
  const handled = deferred<void>();
  const pollStarted = deferred<AbortSignal>();
  const aborted = deferred<Error>();
  const fetchRequest: typeof fetch = async (_input, init) => {
    if (init?.method === "POST") {
      return Response.json({
        appliedScopes: [], completedAt: null, error: null, ok: true,
        queuedScopes: [], requestedScopes: ["server:core"], startedAt: 1, state: "running",
      });
    }
    const signal = init?.signal;
    assert.ok(signal);
    pollStarted.resolve(signal);
    return await new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        const error = signal.reason instanceof Error ? signal.reason : new Error("aborted");
        aborted.resolve(error);
        reject(error);
      }, { once: true });
    });
  };
  const controller = new WorkbenchAgentCommandController(
    "http://127.0.0.1:4500",
    createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
    fetchRequest,
    undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }),
  );
  const server = await startController(controller, () => handled.resolve());
  try {
    const body = agentCommandBody(["reload", "--server:core"]);
    const request = http.request(`${server.origin}/daemon/agent-command`, {
      headers: {
        "Content-Length": Buffer.byteLength(body),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      method: "POST",
    });
    request.on("error", () => undefined);
    request.end(body);
    await handled.promise;
    await pollStarted.promise;
    request.destroy();
    assert.match((await aborted.promise).message, /disconnected/u);
  } finally {
    await server.close();
  }
});

test("an agent's matched CLI calls are recorded with their input, arguments and result; Workbench runs, tool-facing commands and unknown commands are not", async t => {
  const calls: Array<{ call: WorkbenchCliCall; result?: WorkbenchToolCallResult }> = [];
  const threadId = WorkbenchThreadIdSchema.parse("thread");
  const controller = new WorkbenchAgentCommandController("http://127.0.0.1:4500", {
    ...createBrowsePort(async () => { throw new Error("unexpected Browse dispatch"); }),
    resolveCaller: async () => ({ threadId, nativeThreadId: NativeThreadIdSchema.parse("native"), harness: "codex" }),
    executeTokenCount: async () => new Response("7 tokens\n"),
    readModeToolDenial: async (_threadId, toolName) => toolName === "tokens_project" ? "Inspect mode denies tokens_project." : null,
    cliCalls: {
      begin: async call => {
        const entry: (typeof calls)[number] = { call };
        calls.push(entry);
        return { signal: new AbortController().signal, finish: async result => { entry.result = result; } };
      },
    },
  }, undefined, undefined, new WorkbenchAgentCommandLogger({ writeLine: () => {} }));
  const server = await startController(controller);
  t.after(server.close);
  const run = async (args: string[], extra: Record<string, string> = {}) => {
    const body = new URLSearchParams(agentCommandBody(args));
    body.set("callerThreadId", "native");
    body.set("managedScript", "1");
    for (const [key, value] of Object.entries(extra)) body.set(key, value);
    return await fetch(server.origin, { method: "POST", body });
  };

  assert.equal((await run(["tokens", "--", "hello"])).status, 200);
  assert.deepEqual(calls.map(({ call }) => call), [{
    threadId, tool: "tokens", input: { model: "gpt-5.6", text: "hello" }, argv: ["tokens", "--", "hello"],
  }]);
  assert.deepEqual(calls[0]!.result, { content: [{ type: "text", text: "7 tokens\n" }], isError: false });

  assert.equal((await run(["tokens", "project"])).status, 400);
  assert.equal(calls[1]?.call.tool, "tokens_project");
  assert.deepEqual(calls[1]?.result, { content: [{ type: "text", text: "Inspect mode denies tokens_project." }], isError: true });

  const runToken = issueWorkbenchRunToken(threadId);
  t.after(runToken.release);
  assert.equal((await run(["tokens", "--", "guard"], { [WORKBENCH_RUN_TOKEN_FORM_FIELD]: runToken.token })).status, 200);
  assert.equal((await run(["no-such-command"])).status, 400);
  assert.equal((await run(["tokens", "--help"])).status, 200);
  await run(["git", "arc", "held", "--contents"]);
  await run(["git", "arc", "check", "--", "a.ts"]);
  assert.equal(calls.length, 2);
});
