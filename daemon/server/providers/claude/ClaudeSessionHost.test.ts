/* No production exports. Tests protect routing session output and native hooks to the attached bridge generation, hook waits held outside it, and harness disposal of live Claude processes. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HookInput, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import ClaudeSessionHost, { type ClaudeSessionHandlers, type ClaudeSessionHookContext } from "./ClaudeSessionHost";

type HookFunction = (input: object, toolUseId?: string, options?: { signal: AbortSignal }) => Promise<object>;
type Hooks = Record<string, Array<{ matcher?: string; hooks: HookFunction[] }>>;

const stray = { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "plain words" }] } } as unknown as SDKMessage;

/** A bridge generation answering every hook with its own name and what it observed. */
function generation(name: string, hook?: ClaudeSessionHandlers["hook"]) {
  const observed: Array<[string, SDKMessage]> = [];
  const contexts: ClaudeSessionHookContext[] = [];
  const handlers: ClaudeSessionHandlers = {
    observe: (scope, message) => { observed.push([scope, message]); },
    hook: hook ?? (async (scope, input, context) => {
      contexts.push(context);
      return { output: { systemMessage: `${name}:${scope}:${input.hook_event_name}:${observed.length}` } };
    }),
  };
  return { handlers, observed, contexts };
}

function launchedHost(messages: readonly SDKMessage[] = []) {
  let hooks!: Hooks;
  let drained!: () => void;
  const finished = new Promise<void>(resolve => { drained = resolve; });
  const host = new ClaudeSessionHost({
    viewsRoot: null,
    createQuery: (({ options }: { options: { hooks: Hooks } }) => {
      hooks = options.hooks;
      return {
        async *[Symbol.asyncIterator]() { for (const message of messages) yield message; drained(); },
        close: () => undefined,
        interrupt: async () => undefined,
      };
    }) as never,
  });
  const run = (event: string, input: object = {}) => hooks[event]![0]!.hooks[0]!(
    { hook_event_name: event, ...input }, "tool", { signal: new AbortController().signal });
  return { host, finished, run };
}

test("output reaches the attached bridge before its hooks run, under the session's scope, without being consumed", async () => {
  const { host, finished, run } = launchedHost([stray]);
  const bridge = generation("first");
  host.attach(bridge.handlers);
  const session = await host.launch({ scope: "scope", captureStderr: false, options: () => ({}) });
  await finished;
  assert.deepEqual(bridge.observed, [["scope", stray]]);
  assert.deepEqual(await run("PostToolBatch"), { systemMessage: "first:scope:PostToolBatch:1" });
  assert.deepEqual(await session.read(new AbortController().signal), { kind: "message", message: stray });
  await host.dispose();
});

test("detach waits for hook calls in flight and later hooks reach the next bridge generation", async () => {
  const { host, run } = launchedHost();
  let finishFirst!: () => void;
  const detach = host.attach(generation("first", () => new Promise(resolve => {
    finishFirst = () => resolve({ output: { systemMessage: "first" } });
  })).handlers);
  await host.launch({ scope: "scope", captureStderr: false, options: () => ({}) });
  const first = run("Stop");
  let detached = false;
  const detaching = detach().then(() => { detached = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(detached, false, "the retiring bridge must finish its hook call before detach completes");
  const second = run("Stop");
  finishFirst();
  await detaching;
  assert.deepEqual(await first, { systemMessage: "first" });
  host.attach(generation("second").handlers);
  assert.deepEqual(await second, { systemMessage: "second:scope:Stop:0" });
  await host.dispose();
});

test("a hook's wait holds no bridge, and its answer comes from the generation attached when the wait ends", async () => {
  const { host, run } = launchedHost();
  let release!: (value: string) => void;
  const waited = new Promise<string>(resolve => { release = resolve; });
  const retiring = generation("first", async () => ({ wait: waited }));
  const detach = host.attach(retiring.handlers);
  await host.launch({ scope: "scope", captureStderr: false, options: () => ({}) });
  const answer = run("PreToolUse", { tool_name: "Edit" });
  await new Promise(resolve => setImmediate(resolve));
  await detach();
  const current = generation("second");
  host.attach(current.handlers);
  release("ready");
  assert.deepEqual(await answer, { systemMessage: "second:scope:PreToolUse:0" });
  assert.deepEqual(current.contexts.map(context => context.waited), [{ value: "ready" }]);
  await host.dispose();
});

test("harness disposal closes live processes and fails hooks still waiting for a bridge", async () => {
  let closed = false;
  let hooks!: Hooks;
  const host = new ClaudeSessionHost({
    viewsRoot: null,
    createQuery: (({ options }: { options: { hooks: Hooks } }) => {
      hooks = options.hooks;
      return {
        // dxlint-ignore es-require-yield -- iterator waits until closed
        async *[Symbol.asyncIterator]() {
          while (!closed) await new Promise(resolve => setImmediate(resolve));
        },
        close: () => { closed = true; },
        interrupt: async () => undefined,
      };
    }) as never,
  });
  await host.launch({ scope: "scope", captureStderr: false, options: () => ({}) });
  assert.equal(host.hasPendingWork(), true);
  const waiting = hooks.Stop![0]!.hooks[0]!({ hook_event_name: "Stop" } satisfies Partial<HookInput>, undefined, { signal: new AbortController().signal });
  await host.dispose();
  assert.equal(closed, true);
  assert.equal(host.get("scope"), undefined);
  assert.equal(host.hasPendingWork(), false);
  await assert.rejects(waiting, /disposed/u);
});
