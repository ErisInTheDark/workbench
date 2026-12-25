/* No production exports. Tests protect native admission, preview visibility, turn-end guidance and companion lifecycle. */
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import path from "node:path";
import type { Result } from "@opencode/plugin/promise/tool";
import { createOpenCodeWorkbenchPlugin, MANAGED_NATIVE_TOOLS } from "./index";
import { OPENCODE_COMMENTARY_TOOL_NAME, OPENCODE_END_TURN_TOOL_NAME } from "../opencode-workbench-rpc";
import { OPENCODE_COMMENTARY_HINT, openCodeCommentaryResult } from "./open-code-commentary-tool";
import { openCodeEndTurnResult } from "./open-code-end-turn-tool";

// dxlint-ignore es-require-yield -- generator waits for abort
async function* lifecycleEvents({ signal }: { signal: AbortSignal }) {
  if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
}

interface FixtureTool {
  name: string;
  execute(input: unknown, context: { sessionID: string; id: string; messageID: string }): Promise<{ content?: unknown }>;
}

async function fixture(options: {
  fail?: string; claim?: () => Response; cwd?: string; catalogue?: string[]; toolFails?: boolean; websearchDefault?: string | false;
} = {}) {
  let websearchDefault = options.websearchDefault;
  const hooks = new Map<string, (input: never) => Promise<void>>();
  const registered: string[] = [];
  const disposed: string[] = [];
  const observations: { kind?: string; files?: { path: string }[] }[] = [];
  const checks: URLSearchParams[] = [];
  const tools = new Map<string, FixtureTool>();
  const synthetic: string[] = [];
  let closed = 0;
  const register = async (name: string, callback?: (input: never) => Promise<void>) => {
    if (name === options.fail) throw new Error("registration failed");
    registered.push(name);
    if (callback) hooks.set(name, callback);
    return { dispose: async () => { disposed.push(name); } };
  };
  const plugin = createOpenCodeWorkbenchPlugin({
    isManagedSession: async session => session === "managed",
    resolveDaemonOrigin: async () => "http://127.0.0.1:43001",
    connectTools: async () => ({
      listTools: async () => ({ tools: (options.catalogue ?? []).map(name => ({ name, inputSchema: { type: "object" as const } })) }),
      callTool: async () => options.toolFails
        ? { content: [{ type: "text" as const, text: "refused" }], isError: true }
        : { content: [] },
      close: async () => { closed++; },
    }),
    fetch: async (_url, init) => {
      checks.push(new URLSearchParams(String(init?.body)));
      return options.claim?.() ?? Response.json({ allowed: true });
    },
  });
  const setup = async () => plugin.setup({
    app: { version: "2.0.9" },
    event: { subscribe: lifecycleEvents },
    rpc: { register: async () => ({ ...await register("rpc"),
      events: { emit: async (_name: string, observation: typeof observations[number]) => { observations.push(observation); } } }) },
    session: {
      get: async () => ({ location: { directory: options.cwd ?? "C:/repo" } }),
      hook: register,
      synthetic: async ({ text }: { text: string }) => { synthetic.push(text); },
    },
    tool: {
      hook: register,
      transform: async (edit: (editor: { add(tool: FixtureTool): void }) => void) => {
        edit({ add: tool => { tools.set(tool.name, tool); } });
        return register("tools");
      },
    },
    permission: { hook: register },
    provider: {
      get: async () => ({ data: {} }),
      reload: async () => undefined,
      transform: async () => register("providers"),
    },
    integration: {
      get: async () => ({ data: { connections: [] } }),
      connection: { active: async () => undefined },
      transform: async () => register("integrations"),
    },
    websearch: {
      transform: async (edit: (editor: { default: { get(): string | false | undefined; set(value: string | false): void } }) => void) => {
        edit({ default: { get: () => websearchDefault, set: value => { websearchDefault = value; } } });
        return register("websearch");
      },
    },
  } as never);
  return {
    setup, hooks, registered, disposed, observations, checks, tools, synthetic, closed: () => closed,
    websearchDefault: () => websearchDefault,
  };
}

test("companion hooks attach write evidence to the native result without replacing the native tool", async () => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-companion-write-");
  const root = temporary.path;
  const owner = await fixture({ cwd: root });
  const cleanup = await owner.setup();
  try {
    const input = { tool: "write", sessionID: "managed", id: "write", input: { path: "new.ts", content: "native content" } };
    await owner.hooks.get("execute.before")!(input as never);
    await fs.writeFile(path.join(root, "new.ts"), "formatted content\n");
    const settled = { ...input, status: "completed", result: { output: { existed: false }, content: "native result" } as Result };
    await owner.hooks.get("execute.after")!(settled as never);
    assert.equal(settled.result.content, "native result");
    assert.equal(settled.result.metadata?.files[0]?.status, "added");
    assert.match(settled.result.metadata?.files[0]?.patch ?? "", /\+formatted content/);
  } finally {
    if (typeof cleanup === "function") await cleanup();
    await temporary.dispose();
  }
});

test("the shared edit permission guards writes, edits and every patch target without changing ordinary sessions", async () => {
  const owner = await fixture({ claim: () => Response.json({ allowed: false, reason: "Claim src/new.ts before editing." }) });
  const cleanup = await owner.setup();
  try {
    for (const resources of [["write.ts"], ["edit.ts"], ["old.ts", "src/new.ts", "deleted.ts"]]) {
      const input = { sessionID: "managed", action: "edit", resources, effect: "allow", message: "" };
      await owner.hooks.get("evaluate")!(input as never);
      assert.equal(input.effect, "deny");
      assert.match(input.message, /src\/new.ts/);
      assert.deepEqual(JSON.parse(owner.checks.at(-1)!.get("hookInput")!), { sessionID: "managed", resources });
    }
    const ordinary = { sessionID: "ordinary", action: "edit", resources: ["ordinary.ts"], effect: "ask" };
    await owner.hooks.get("evaluate")!(ordinary as never);
    assert.equal(ordinary.effect, "ask");
    assert.equal(owner.checks.length, 3);
    const read = { sessionID: "managed", action: "read", resources: ["read.ts"], effect: "allow" };
    await owner.hooks.get("evaluate")!(read as never);
    assert.equal(owner.checks.length, 3);
  } finally { if (typeof cleanup === "function") await cleanup(); }
});

test("claim success preserves native restrictions and invalid responses deny without leaking payloads", async t => {
  let malformed = false;
  const owner = await fixture({ claim: () => malformed ? Response.json({ private: "SECRET" }) : Response.json({ allowed: true }) });
  const cleanup = await owner.setup();
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => { warnings.push(message); });
  try {
    const input = { sessionID: "managed", action: "edit", resources: ["a.ts"], effect: "ask", message: "" };
    await owner.hooks.get("evaluate")!(input as never);
    assert.equal(input.effect, "ask");
    malformed = true;
    await owner.hooks.get("evaluate")!(input as never);
    assert.equal(input.effect, "deny");
    assert.ok(warnings.length);
    assert.doesNotMatch(input.message + warnings.join(""), /SECRET/);
  } finally { if (typeof cleanup === "function") await cleanup(); }
});

test("unavailable claim admission denies native mutation with a bounded agent-visible failure", async t => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => { warnings.push(message); });
  for (const claim of [
    () => new Response("PRIVATE upstream failure", { status: 503 }),
    () => { throw new Error("PRIVATE network failure"); },
  ]) {
    const owner = await fixture({ claim });
    const cleanup = await owner.setup();
    try {
      const input = { sessionID: "managed", action: "edit", resources: ["delete.ts"], effect: "allow", message: "" };
      await owner.hooks.get("evaluate")!(input as never);
      assert.equal(input.effect, "deny");
      assert.ok(input.message.length > 0 && input.message.length < 1000);
      assert.doesNotMatch(input.message + warnings.join(""), /PRIVATE/);
    } finally { if (typeof cleanup === "function") await cleanup(); }
  }
  assert.equal(warnings.length, 2);
});

test("searches naming no provider rotate between providers unless the user's OpenCode config chose a default", async () => {
  for (const [configured, expected] of [[undefined, "random"], ["exa", "exa"], [false, false]] as const) {
    const owner = await fixture({ websearchDefault: configured });
    const cleanup = await owner.setup();
    try {
      assert.equal(owner.websearchDefault(), expected);
    } finally { if (typeof cleanup === "function") await cleanup(); }
  }
});

for (const failure of ["rpc", "http.response"]) {
  test(`failed ${failure} registration disposes every successful registration and client`, async () => {
    const owner = await fixture({ fail: failure });
    await assert.rejects(owner.setup, /registration failed/);
    assert.deepEqual(owner.disposed.sort(), owner.registered.sort());
    assert.equal(owner.closed(), 1);
  });
}

test("managed sessions keep only allowlisted native tools while ordinary sessions keep skill use, commentary scope and hosted request identity", async () => {
  const owner = await fixture();
  const cleanup = await owner.setup();
  try {
    const retained = [...MANAGED_NATIVE_TOOLS, "wb_shell", "wbex_thread_state", OPENCODE_COMMENTARY_TOOL_NAME,
      OPENCODE_END_TURN_TOOL_NAME];
    const unlisted = [
      "shell", "read", "grep", "glob", "question", "skill", "subagent", "webfetch", "websearch", "opencode_worktree_create", "future_native",
    ];
    const tools = Object.fromEntries([...unlisted, ...retained].map(name => [name, { description: name }]));
    await owner.hooks.get("context")!({ sessionID: "managed", tools } as never);
    assert.deepEqual(Object.keys(tools), retained);
    const ordinaryCommentary = {
      [OPENCODE_COMMENTARY_TOOL_NAME]: { description: "commentary" }, [OPENCODE_END_TURN_TOOL_NAME]: { description: "end" },
      edit: { description: "edit" },
    };
    await owner.hooks.get("context")!({ sessionID: "ordinary", tools: ordinaryCommentary } as never);
    assert.deepEqual(Object.keys(ordinaryCommentary), ["edit"], "ordinary sessions keep native text output and turn ends");
    for (const tool of unlisted) {
      await assert.rejects(owner.hooks.get("execute.before")!({ sessionID: "managed", tool } as never), /unavailable/);
      await owner.hooks.get("execute.before")!({ sessionID: "ordinary", tool } as never);
    }
    for (const tool of retained) await owner.hooks.get("execute.before")!({ sessionID: "managed", tool } as never);
    const ordinaryTools = { skill: { description: "native skill with <available_skills>" } };
    await owner.hooks.get("context")!({ sessionID: "ordinary", tools: ordinaryTools } as never);
    assert.equal(ordinaryTools.skill.description, "native skill with <available_skills>");
    const hosted = { sessionID: "managed", model: { providerID: "opencode" },
      request: new Request("https://example.test", { headers: { existing: "retained" } }) };
    await owner.hooks.get("http.request")!(hosted as never);
    assert.equal(hosted.request.headers.get("existing"), "retained");
    assert.equal(hosted.request.headers.get("x-opencode-session"), "managed");
    const external = { ...hosted, model: { providerID: "anthropic" }, request: new Request("https://example.test") };
    await owner.hooks.get("http.request")!(external as never);
    assert.equal(external.request.headers.has("x-opencode-session"), false);
  } finally { if (typeof cleanup === "function") await cleanup(); }
});

test("patch targets appear while both response and arguments are unfinished and native bytes stay unchanged", async () => {
  const owner = await fixture();
  const cleanup = await owner.setup();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
  const prefix = JSON.stringify({ patchText: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n" }).slice(0, -2);
  const bytes = new TextEncoder().encode(
    frame({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call-a", name: "patch", input: {} } })
    + frame({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: prefix } }),
  );
  const input = { sessionID: "managed", kind: "primary", model: { providerID: "anthropic", modelID: "test" },
    request: new Request("https://example.test/v1/messages"),
    response: new Response(new ReadableStream<Uint8Array>({
      start(controller) { source = controller; controller.enqueue(bytes); },
      cancel() { cancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } }),
  };
  try {
    await owner.hooks.get("http.response")!(input as never);
    const reader = input.response.body!.getReader();
    assert.deepEqual((await reader.read()).value, bytes);
    assert.ok(owner.observations.some(observation => observation.files?.some(file => file.path === "src/a.ts")));
    const second = new TextEncoder().encode(frame({ type: "content_block_delta", index: 0,
      delta: { type: "input_json_delta", partial_json: "*** Add File: src/b.ts\\n+second\\n" } }));
    source.enqueue(second);
    assert.deepEqual((await reader.read()).value, second);
    assert.deepEqual(owner.observations.at(-1)?.files?.map(file => file.path), ["src/a.ts", "src/b.ts"]);
    await reader.cancel();
    assert.equal(cancelled, true);
    assert.equal(owner.observations.at(-1)?.kind, "withdraw");
  } finally { if (typeof cleanup === "function") await cleanup(); }
});

/** A managed chat-wire model response answering "Done." in bare text, as OpenCode reads it through the companion. */
async function bareText(owner: Awaited<ReturnType<typeof fixture>>) {
  const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
  const input = { sessionID: "managed", kind: "primary", model: { providerID: "opencode-go", modelID: "test" },
    request: new Request("https://example.test/v1/chat/completions"),
    response: new Response(new TextEncoder().encode(
      frame({ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { role: "assistant" } }] })
      + frame({ choices: [{ index: 0, delta: { content: "Done." } }] }),
    ), { headers: { "content-type": "text/event-stream" } }),
  };
  await owner.hooks.get("http.response")!(input as never);
  return await input.response.text();
}

test("the end turn tool needs a task status, then turns the session's next response into an empty finished step", async () => {
  const owner = await fixture({ catalogue: ["thread_state"] });
  const cleanup = await owner.setup();
  const call = { sessionID: "managed", id: "call", messageID: "message" };
  try {
    const end = owner.tools.get(OPENCODE_END_TURN_TOOL_NAME)!;
    assert.equal((await end.execute({}, call)).content, openCodeEndTurnResult("status-missing"));
    await owner.tools.get("thread_state")!.execute({ mode: "Inspect" }, call);
    assert.equal((await end.execute({}, call)).content, openCodeEndTurnResult("status-missing"), "only a status ends the turn");
    await owner.tools.get("thread_state")!.execute({ status: "completed" }, call);
    assert.equal((await end.execute({}, { ...call, sessionID: "other" })).content, openCodeEndTurnResult("status-missing"),
      "status belongs to the session that set it");
    assert.equal((await end.execute({}, call)).content, openCodeEndTurnResult("ending"));
    const ended = await bareText(owner);
    assert.doesNotMatch(ended, /Done\.|"role"/u, "nothing from the ending response reaches OpenCode");
    assert.match(ended, /"finish_reason":"stop"[\s\S]*data: \[DONE\]/u);
    assert.match(await bareText(owner), /Done\./u, "only the response after the call is ended");
    assert.deepEqual(owner.synthetic, []);
  } finally { if (typeof cleanup === "function") await cleanup(); }
});

test("a successful task status call turns commentary results into turn-end guidance and lets bare text end the turn", async () => {
  const call = { sessionID: "managed", id: "call", messageID: "message" };
  const failing = await fixture({ catalogue: ["thread_state"], toolFails: true });
  const failingCleanup = await failing.setup();
  try {
    await assert.rejects(failing.tools.get("thread_state")!.execute({ status: "completed" }, call), /refused/u);
    assert.equal((await failing.tools.get(OPENCODE_COMMENTARY_TOOL_NAME)!.execute({ text: "x" }, call)).content,
      openCodeCommentaryResult(false), "a failed status call changes nothing");
  } finally { if (typeof failingCleanup === "function") await failingCleanup(); }

  const owner = await fixture({ catalogue: ["thread_state", "git_arc_status"] });
  const cleanup = await owner.setup();
  try {
    const commentary = owner.tools.get(OPENCODE_COMMENTARY_TOOL_NAME)!;
    assert.doesNotMatch(await bareText(owner), /Done\./u);
    await owner.tools.get("git_arc_status")!.execute({}, call);
    assert.equal((await commentary.execute({ text: "x" }, call)).content, openCodeCommentaryResult(false));
    await owner.tools.get("thread_state")!.execute({ status: "blocked" }, call);
    assert.equal((await commentary.execute({ text: "x" }, call)).content, openCodeCommentaryResult(true));
    assert.equal((await commentary.execute({ text: "x" }, { ...call, sessionID: "other" })).content,
      openCodeCommentaryResult(false), "status belongs to the session that set it");
    assert.match(await bareText(owner), /Done\./u, "a finished agent's bare text ends its turn");
    assert.deepEqual(owner.synthetic, [OPENCODE_COMMENTARY_HINT]);
  } finally { if (typeof cleanup === "function") await cleanup(); }
});
