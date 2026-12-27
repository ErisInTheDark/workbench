/* Exports: none. Protect Claude admission, launch effort and fast mode, missing-runtime rejection, a lifecycle-stable system prompt, context, fresh sessions after compaction, pre-history and post-compaction rename/delete, thread interruption, turn liveness and reload adoption identity. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { getSessionInfo, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import {
  NativeThreadIdSchema, NativeTurnIdSchema, ProjectIdSchema, TurnReferenceSchema,
  WorkbenchThreadIdSchema, WorkbenchTurnIdSchema,
} from "workbench-shared/workbench/identity";
import type { WorkbenchTranscriptNotification } from "workbench-shared/workbench/provider/provider-observation";
import { WORKBENCH_THREAD_WORKING_STATUS_MESSAGE } from "workbench-shared/workbench/thread/thread-recovery-message";
import WorkbenchThreadIdentityController from "../../thread/WorkbenchThreadIdentityController";
import { ProviderRuntimeMissingError } from "../provider-runtimes";
import ClaudeSessionHost, { ENDED_CLAUDE_SESSION } from "./ClaudeSessionHost";
import ClaudeThreadOperations, { type ClaudeInstructionInput } from "./ClaudeThreadOperations";

const threadId = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000001");
const turnId = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000002");
const projectId = ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003");
const selection = { kind: "custom" as const, settings: {
  harness: "claude", model: "sonnet", agentPath: null, reasoningEffort: null as string | null, serviceTier: null as "fast" | null,
} };

interface Captured {
  /** Each launch's custom system prompt. */
  systemPrompts: string[];
  /** Text of every user message pushed into a live session, in order. */
  pushed: string[];
  /** Input-context collection triggers, in order. */
  collected: string[];
  mcpUrls?: string[];
  instructionNames?: Array<string | null>;
}

/** Live sessions deliver output only to an attached bridge's session policy, as the bridge node always provides. */
function attachedSessions(options: ConstructorParameters<typeof ClaudeSessionHost>[0]) {
  const sessions = new ClaudeSessionHost(options);
  sessions.attach({ observe: () => undefined, hook: async () => ({ output: {} }) });
  return sessions;
}

function messageText(content: unknown) {
  if (typeof content === "string") return content;
  return (content as { type: string; text?: string }[]).map(block => block.text ?? "").join("\n");
}

function fixture({
  failNative = false, failUsage = false, usage, model, contextWindowTokens, launches = [], launchedModels = [], starts = [], windows = [],
  natives = [], captured, hold, subagentName, interrupt, signal, missingRuntime = false, profiles = [], failProfile = false,
  workbenchRoot = "C:/workbench", saved, settings, launchedTuning = [],
}: {
  /** Selection settings admission resolves beyond the model. */
  settings?: Pick<typeof selection.settings, "reasoningEffort" | "serviceTier">;
  /** The effort and fast mode each native launch received. */
  launchedTuning?: Array<{ effort?: string; fastMode?: boolean; envEffort?: string }>;
  workbenchRoot?: string;
  /** The thread's saved selection when it differs from what admission resolves, as a stale linked snapshot does. */
  saved?: typeof selection;
  failNative?: boolean;
  missingRuntime?: boolean;
  failUsage?: boolean;
  usage: string[];
  profiles?: Array<{ threadId: string; turnId: string; selection: typeof selection }>;
  failProfile?: boolean;
  /** The model admission resolves. */
  model?: string;
  contextWindowTokens?: number;
  /** The window cap each native launch received. */
  launches?: (string | undefined)[];
  /** The model each native launch received. */
  launchedModels?: (string | undefined)[];
  /** Whether each native launch resumed a session or started one. */
  starts?: Array<{ resume?: string; sessionId?: string }>;
  /** The window each live usage notification reported. */
  windows?: (number | null)[];
  /** Models whose native window was looked up. */
  natives?: string[];
  captured?: Captured;
  /** Keeps launched turns live until it resolves. */
  hold?: Promise<void>;
  subagentName?: string;
  interrupt?: () => Promise<void>;
  signal?: AbortSignal;
}) {
  let reads = 0;
  const profile = { ...selection, settings: {
    ...selection.settings, ...settings, ...(model ? { model } : {}), ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
  } };
  const sessions = attachedSessions({
    viewsRoot: null,
    createQuery: ({ options }) => {
      if (failNative) throw new Error("native start failed");
      launches.push(options?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
      launchedModels.push(options?.model);
      const flags = options?.settings;
      launchedTuning.push({
        ...(options?.effort ? { effort: options.effort } : {}),
        ...(flags && typeof flags === "object" && flags.fastMode ? { fastMode: flags.fastMode } : {}),
        ...(options?.env?.CLAUDE_CODE_EFFORT_LEVEL ? { envEffort: options.env.CLAUDE_CODE_EFFORT_LEVEL } : {}),
      });
      starts.push({
        ...(options?.resume ? { resume: options.resume } : {}),
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      });
      const systemPrompt = options?.systemPrompt;
      const wb = options?.mcpServers?.wb;
      if (wb && "url" in wb) captured?.mcpUrls?.push(wb.url);
      if (systemPrompt && typeof systemPrompt === "object" && "prompt" in systemPrompt) {
        captured?.systemPrompts.push(String(systemPrompt.prompt));
      }
      return {
        async *[Symbol.asyncIterator]() {
          yield {
            type: "assistant", parent_tool_use_id: null,
            message: { role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 1 } },
          };
          await hold;
          yield { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {} };
        },
        close: () => undefined,
        interrupt: interrupt ?? (async () => undefined),
      } as never;
    },
  });
  if (captured) {
    const launch = sessions.launch.bind(sessions);
    Object.assign(sessions, {
      launch: async (...args: Parameters<ClaudeSessionHost["launch"]>) => {
        const session = await launch(...args);
        const push = session.push.bind(session);
        Object.assign(session, {
          push: (message: SDKUserMessage) => {
            captured.pushed.push(messageText(message.message.content));
            push(message);
          },
        });
        return session;
      },
    });
  }
  const owner = new ClaudeThreadOperations({
    daemonOrigin: "http://127.0.0.1:1",
    workbenchRoot,
    sessions,
    signal: signal ?? new AbortController().signal,
    resolveExecutable: () => {
      if (missingRuntime) throw new ProviderRuntimeMissingError("Claude Code", "2.1.284");
      return "fake-claude";
    },
    observe: async () => undefined,
    broadcast: (notification: WorkbenchTranscriptNotification) => {
      if (notification.method === "thread/tokenUsage/updated") windows.push(notification.params.tokenUsage.modelContextWindow);
    },
    nativeContextWindow: async (launched: string) => {
      natives.push(launched);
      return 1_000_000;
    },
    buildInstructions: async (input: ClaudeInstructionInput) => {
      captured?.instructionNames?.push(Reflect.get(input, "subagentName") ?? null);
      return "instructions";
    },
    collectInputContext: async (_threadId: string, trigger: string) => { captured?.collected.push(trigger); },
    state: { recordAppliedTurnProfile: async (threadId: string, turnId: string, selection: typeof profile) => {
      profiles.push({ threadId, turnId, selection });
      if (failProfile) throw new Error("profile history unavailable");
    }, controller: {
      getCanonicalThreadEntry: async () => ({
        entryKind: subagentName ? "subagent" : "thread", name: subagentName,
        lifecycle: { kind: "working" }, profile: saved ?? profile,
      }),
      // The controller resolves linked definitions and saves accepted selections; this stands in for both.
      withComposerProfileAdmission: async (
        _slot: unknown, _harness: string,
        admit: (resolved: { selection: typeof profile; subagentName: string | null }) => Promise<{ accepted: boolean; result: unknown }>,
      ) => {
        const outcome = await admit({ selection: profile, subagentName: subagentName ?? null });
        if (outcome.accepted) usage.push(profile.settings.model);
        return { ...outcome, profilePersistenceError: outcome.accepted && failUsage ? "history unavailable" : null };
      },
    } },
    transcript: {
      startTurn: async () => turnId,
      recordSteer: async () => undefined,
      settleTurn: async () => undefined,
      recordAssistant: async () => undefined,
      readContextUsage: async () => null,
      recordContextUsage: async () => undefined,
      recordTurnUsage: async () => undefined,
    },
  } as never);
  Object.assign(owner, {
    identity: async () => ({
      threadId, projectId,
      bindings: [{ harness: "claude", nativeLocation: "C:/repo", nativeThreadId: "native-session" }],
    }),
    read: async () => ({ turns: reads++ === 0 ? [] : [{ id: turnId, status: "inProgress" }] }),
  });
  return owner;
}

test("history demands queue as explicit, and only an explicit reconcile re-reads the session log", async () => {
  const owner = fixture({ usage: [] });
  const demands: unknown[] = [];
  Object.assign(Reflect.get(owner, "options") as object, { reconciliation: {
    reconcile: async (input: unknown) => { demands.push(input); return { turnIds: [], exhausted: true }; },
  } });
  const signal = new AbortController().signal;
  await owner.history.materialize(threadId, turnId, signal);
  assert.deepEqual(demands, [{ threadId, target: { mode: "exact", turnId }, refresh: false, explicit: true }]);
  let recovered = 0;
  Object.assign(owner, { recoverFromSessionLog: async () => { recovered += 1; return turnId; } });
  const exact = { threadId, target: { mode: "exact" as const, turnId }, gapIds: [] };
  await owner.reconcile(exact, signal);
  assert.equal(recovered, 0, "routine windows keep Claude history sqlite-only");
  assert.deepEqual(await owner.reconcile({ ...exact, explicit: true }, signal), { turnIds: [turnId], exhausted: true });
  assert.equal(recovered, 1);
});

test("a fresh session supersedes an unused one and is reserved in the same folder under a new session id", async () => {
  const owner = fixture({ usage: [] });
  const calls: Array<[string, string]> = [];
  Object.assign(Reflect.get(owner, "options") as object, { identities: {
    releaseReplacementBinding: async ({ native }: { native: { nativeThreadId: string } }) => { calls.push(["release", native.nativeThreadId]); },
    reserveReplacementBinding: async ({ native }: { native: { nativeThreadId: string; nativeLocation: string } }) => {
      calls.push(["reserve", `${native.nativeLocation}|${native.nativeThreadId}`]);
    },
  } });
  Object.assign(owner, { identity: async () => ({
    threadId, projectId,
    bindings: [{ harness: "claude", nativeLocation: "C:/repo", nativeThreadId: "unused-fresh", pending: true }],
  }) });
  try {
    await owner.replaceSession(threadId);
    assert.deepEqual(calls[0], ["release", "unused-fresh"]);
    assert.match(calls[1]![1], /^C:\/repo\|[0-9a-f-]{36}$/u);
    assert.notEqual(calls[1]![1], "C:/repo|unused-fresh");
  } finally { await owner.dispose(); }
});

test("a reserved fresh session starts a new Claude session even though the thread has turns", async () => {
  const starts: Array<{ resume?: string; sessionId?: string }> = [];
  const owner = fixture({ usage: [], starts });
  Object.assign(owner, {
    identity: async () => ({ threadId, projectId, bindings: [{ harness: "claude", nativeLocation: "C:/repo", nativeThreadId: "fresh", pending: true }] }),
    read: async () => ({ turns: [{ id: turnId, status: "completed" }] }),
  });
  try {
    await owner.submit({ threadId, clientMessageId: "first", intent: "newTurn", input: [{ type: "text", text: "go", text_elements: [] }] });
    assert.deepEqual(starts, [{ sessionId: "fresh" }]);
  } finally { await owner.dispose(); }
});

test("Claude records accepted model use and treats recency failure as a warning, not an unsent turn", async context => {
  context.mock.method(console, "warn", () => undefined);
  const usage: string[] = [];
  const profiles: Array<{ threadId: string; turnId: string; selection: typeof selection }> = [];
  const input = { threadId, clientMessageId: "message", intent: "newTurn" as const,
    input: [{ type: "text" as const, text: "hello", text_elements: [] }] };
  const accepted = await fixture({ usage, profiles }).submit(input);
  assert.equal(accepted.kind, "started");
  assert.equal(accepted.warning, undefined);
  const warned = await fixture({ usage, failUsage: true }).submit(input);
  assert.equal(warned.kind, "started");
  assert.match(warned.warning ?? "", /history unavailable/u);
  const historyFailure = fixture({ usage: [], profiles, failProfile: true });
  try {
    const warned = await historyFailure.submit(input);
    assert.equal(warned.kind, "started");
    assert.match(warned.warning ?? "", /profile history unavailable/u);
  } finally { await historyFailure.dispose(); }
  await assert.rejects(fixture({ usage, profiles, failNative: true }).submit(input), /native start failed/u);
  assert.deepEqual(usage, ["sonnet", "sonnet"]);
  assert.deepEqual(profiles, [{ threadId, turnId, selection }, { threadId, turnId, selection }],
    "save the applied selection on the admitted turn, but never on rejected native admission");
});

test("a missing Claude runtime rejects the turn with the Settings pointer before launching", async () => {
  const launches: (string | undefined)[] = [];
  const owner = fixture({ usage: [], launches, missingRuntime: true });
  try {
    await assert.rejects(owner.submit({ threadId, clientMessageId: "missing", intent: "newTurn",
      input: [{ type: "text", text: "hello", text_elements: [] }] }), /Settings › Agents › Providers/u);
    assert.deepEqual(launches, []);
  } finally { await owner.dispose(); }
});

test("Claude child turns carry canonical audience into their prompt and MCP catalogue", async () => {
  for (const subagentName of [undefined, "mira"]) {
    const captured: Captured = { systemPrompts: [], pushed: [], collected: [], mcpUrls: [], instructionNames: [] };
    const owner = fixture({ usage: [], captured, subagentName });
    try {
      await owner.submit({ threadId, clientMessageId: "audience", intent: "newTurn",
        input: [{ type: "text", text: "work", text_elements: [] }] });
      assert.deepEqual(captured.instructionNames, [subagentName ?? null]);
      assert.equal(new URL(captured.mcpUrls![0]!).searchParams.get("subagent"), subagentName ? "true" : null);
    } finally { await owner.dispose(); }
  }
});

test("Claude turns at the Workbench repository root list its root-only MCP tools", async () => {
  for (const workbenchRoot of ["C:/repo", "C:/workbench"]) {
    const captured: Captured = { systemPrompts: [], pushed: [], collected: [], mcpUrls: [] };
    const owner = fixture({ usage: [], captured, workbenchRoot });
    try {
      await owner.submit({ threadId, clientMessageId: "root", intent: "newTurn",
        input: [{ type: "text", text: "work", text_elements: [] }] });
      assert.equal(new URL(captured.mcpUrls![0]!).searchParams.get("project-local"), workbenchRoot === "C:/repo" ? "true" : null);
    } finally { await owner.dispose(); }
  }
});

test("Claude launches at the model's native window whatever window is selected, and reports it before the turn's result", async () => {
  const input = { threadId, clientMessageId: "message", intent: "newTurn" as const,
    input: [{ type: "text" as const, text: "hello", text_elements: [] }] };
  for (const contextWindowTokens of [undefined, 300_000]) {
    const seen = { usage: [], launches: [], windows: [], natives: [], ...(contextWindowTokens ? { contextWindowTokens } : {}) };
    const owner = fixture(seen);
    await owner.submit(input);
    await owner.dispose();
    assert.deepEqual(seen.natives, ["sonnet"]);
    assert.deepEqual(seen.launches, ["1000000"], "Workbench compacts at the selection, so the CLI never caps below the model");
    // The first notification follows the first model round, before Claude's result names any window.
    assert.equal(seen.windows[0], 1_000_000);
  }
});

test("Claude launches with the profile admission resolves, not a stale saved snapshot of the linked profile", async () => {
  const launchedModels: (string | undefined)[] = [];
  const owner = fixture({
    usage: [], launchedModels, model: "opus",
    saved: { ...selection, settings: { ...selection.settings, model: "haiku" } },
  });
  try {
    await owner.submit({ threadId, clientMessageId: "linked", intent: "newTurn",
      input: [{ type: "text", text: "hello", text_elements: [] }] });
    assert.deepEqual(launchedModels, ["opus"]);
  } finally { await owner.dispose(); }
});

test("Claude launches with the selection's effort and fast mode, keeping its own defaults for values it does not accept", async () => {
  const inherited = process.env.CLAUDE_CODE_EFFORT_LEVEL;
  process.env.CLAUDE_CODE_EFFORT_LEVEL = "max";
  try {
    for (const [settings, expected] of [
      [{ reasoningEffort: "high", serviceTier: "fast" }, { effort: "high", fastMode: true }],
      [{ reasoningEffort: "minimal", serviceTier: null }, { envEffort: "max" }],
    ] as const) {
      const launchedTuning: Array<{ effort?: string; fastMode?: boolean; envEffort?: string }> = [];
      const owner = fixture({ usage: [], settings, launchedTuning });
      try {
        await owner.submit({ threadId, clientMessageId: "tuned", intent: "newTurn",
          input: [{ type: "text", text: "hello", text_elements: [] }] });
        assert.deepEqual(launchedTuning, [expected], "a selected effort outranks an inherited effort override");
      } finally { await owner.dispose(); }
    }
  } finally {
    if (inherited === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    else process.env.CLAUDE_CODE_EFFORT_LEVEL = inherited;
  }
});

test("context is refused without a live turn, and context collected at launch rides in the prompt, not the cached system prompt", async () => {
  const captured: Captured = { systemPrompts: [], pushed: [], collected: [] };
  const owner = fixture({ usage: [], captured });
  assert.equal(await owner.context.inject({ threadId, text: WORKBENCH_THREAD_WORKING_STATUS_MESSAGE }), "unsupported");
  Object.assign(Reflect.get(owner, "options") as object, {
    collectInputContext: async () => {
      assert.equal(await owner.context.inject({ threadId, text: WORKBENCH_THREAD_WORKING_STATUS_MESSAGE }), "admitted");
    },
  });
  await owner.submit({ threadId, clientMessageId: "message", intent: "newTurn",
    input: [{ type: "text", text: "hello", text_elements: [] }] });
  await owner.dispose();
  assert.deepEqual(captured.systemPrompts, ["instructions"]);
  const launch = captured.pushed.find(text => text.includes("hello"));
  assert.ok(launch?.includes(WORKBENCH_THREAD_WORKING_STATUS_MESSAGE));
});

test("a Claude steer reaches the live turn and then collects pending agent context", async () => {
  const captured: Captured = { systemPrompts: [], pushed: [], collected: [] };
  const release = Promise.withResolvers<void>();
  const owner = fixture({ usage: [], captured, hold: release.promise });
  await owner.submit({ threadId, clientMessageId: "message", intent: "newTurn",
    input: [{ type: "text", text: "hello", text_elements: [] }] });
  const steered = await owner.submit({ threadId, clientMessageId: "steer", intent: "steer", expectedTurnId: turnId,
    input: [{ type: "text", text: "also this", text_elements: [] }, { type: "skill", name: "review", path: "skills/review" }] });
  release.resolve();
  await (Reflect.get(owner, "live") as Map<string, { whenSettled(): Promise<void> }>).get(threadId)?.whenSettled();
  await owner.dispose();
  assert.equal(steered.kind, "steered");
  assert.ok(captured.pushed.some(text => text.includes("also this")));
  assert.deepEqual(captured.collected, ["start", "steer"]);
});

test("a Claude turn is live only while this daemon runs it or still owns its transcript scope", async () => {
  let owned = false;
  const owner = new ClaudeThreadOperations({
    daemonOrigin: "http://127.0.0.1:1",
    sessions: attachedSessions({ viewsRoot: null }),
    signal: new AbortController().signal,
    transcript: { ownsTurn: () => owned },
  } as never);
  // A turn whose process died with an earlier daemon: no runtime, no scope.
  assert.equal(await owner.isTurnLive(threadId, turnId), false);
  owned = true;
  assert.equal(await owner.isTurnLive(threadId, turnId), true);
  owned = false;
  (Reflect.get(owner, "live") as Map<string, { turnId: string }>).set(threadId, { turnId });
  assert.equal(await owner.isTurnLive(threadId, turnId), true);
  assert.equal(await owner.isTurnLive(threadId, WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000009")), false);
});

test("a Browse screenshot for a different turn never reaches the live Claude turn", async () => {
  const release = Promise.withResolvers<void>();
  const owner = fixture({ usage: [], hold: release.promise });
  const transcript = Reflect.get(Reflect.get(owner, "options") as object, "transcript") as Record<string, unknown>;
  const screenshots: string[] = [];
  transcript.recordScreenshotSteer = async (_threadId: string, turn: string) => { screenshots.push(turn); };
  await owner.submit({ threadId, clientMessageId: "first", intent: "newTurn", input: [{ type: "text", text: "hello", text_elements: [] }] });
  const live = (Reflect.get(owner, "live") as Map<string, { whenSettled(): Promise<void> }>).get(threadId)!;
  try {
    await assert.rejects(owner.browse.screenshot({
      threadId, turnId: "00000000-0000-4000-8000-000000000009", imageUrl: "data:image/png;base64,AA==",
    }), /different turn/u);
    assert.deepEqual(screenshots, []);
  } finally {
    release.resolve();
    await live.whenSettled();
    await owner.dispose();
  }
});

test("a steer held while its Claude turn ends starts a new turn instead of stranding", async () => {
  const release = Promise.withResolvers<void>();
  const owner = fixture({ usage: [], hold: release.promise });
  const transcript = Reflect.get(Reflect.get(owner, "options") as object, "transcript") as Record<string, unknown>;
  const held = Promise.withResolvers<void>();
  const recorded = Promise.withResolvers<void>();
  const steers: string[] = [];
  transcript.recordSteer = async ({ status }: { status: string }) => {
    steers.push(status);
    if (status !== "pending") return;
    recorded.resolve();
    await held.promise;
  };
  let launches = 0;
  let fresh = true;
  transcript.startTurn = async () => { launches++; fresh = false; return turnId; };
  Object.assign(owner, { read: async () => ({ turns: fresh ? [] : [{ id: turnId, status: "inProgress" }] }) });
  const text = (value: string) => [{ type: "text" as const, text: value, text_elements: [] }];
  try {
    await owner.submit({ threadId, clientMessageId: "first", intent: "newTurn", input: text("hello") });
    const first = (Reflect.get(owner, "live") as Map<string, { whenSettled(): Promise<void> }>).get(threadId)!;
    const steering = owner.submit({ threadId, clientMessageId: "late", intent: "continue", input: text("one more thing") });
    await recorded.promise;
    release.resolve();
    await first.whenSettled();
    fresh = true;
    held.resolve();
    assert.equal((await steering).kind, "started");
    assert.equal(launches, 2);
    assert.deepEqual(steers, ["pending", "dismissed"]);
  } finally {
    release.resolve();
    held.resolve();
    await owner.dispose();
  }
});

test("a Claude turn adopted across a database reload is known to the replacement generation's identities", async () => {
  const stored = {
    threadId, turnId, turnIndex: 0,
    native: {
      harness: "claude", nativeLocation: "C:/repo",
      nativeThreadId: NativeThreadIdSchema.parse("native-session"), nativeTurnId: NativeTurnIdSchema.parse(turnId),
    },
  };
  // A fresh controller is what a database reload hands the adopting generation: nothing admitted in memory yet.
  const identities = new WorkbenchThreadIdentityController({
    listThreadIdentities: async () => [],
    readNativeLocationRelocations: async () => [],
    resolveTurnIdentity: async ({ threadId: owner, turnId: reference }: { threadId: string; turnId: string }) => (
      owner === threadId && reference === turnId ? stored : null),
  } as never);
  await identities.start();
  const owner = new ClaudeThreadOperations({
    daemonOrigin: "http://127.0.0.1:1",
    sessions: { get: () => ENDED_CLAUDE_SESSION },
    signal: new AbortController().signal,
    identities,
    transcript: { restoreTurn: () => undefined, recordSteer: async () => undefined, settleTurn: async () => undefined },
    observe: async () => undefined,
    broadcast: () => undefined,
  } as never);
  Object.assign(owner, { read: async () => ({ turns: [] }), refreshUsage: () => undefined });
  const empty = {
    cacheWriteInputTokens: 0, cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0,
  };
  try {
    await owner.adopt([{
      turn: {
        scope: "previous-generation", cwd: "C:/repo", projectId, threadId, turnId,
        launchedContextWindow: null, commentary: { strayText: false, unsentText: false, blindAsks: [], hintedLastStop: false },
        undelivered: [], total: empty, last: null, contextWindow: null,
      },
      transcript: {} as never,
    }]);
    assert.equal(identities.knownTurn(TurnReferenceSchema.parse(turnId)).threadId, threadId);
  } finally {
    await owner.interruptAll();
    identities.dispose();
  }
});

test("a Claude thread without native history renames and deletes without its unwritten native session", async () => {
  const titles: string[] = [];
  const observed: string[] = [];
  const owner = new ClaudeThreadOperations({
    daemonOrigin: "http://127.0.0.1:1",
    sessions: attachedSessions({ viewsRoot: null }),
    signal: new AbortController().signal,
    transcript: { rename: async (_threadId: string, _project: unknown, title: string) => { titles.push(title); } },
    identities: { observe: async ({ title }: { title: string }) => { observed.push(title); } },
  } as never);
  Object.assign(owner, {
    identity: async () => ({
      threadId, projectId, projectRoot: "C:/repo",
      bindings: [{ harness: "claude", nativeLocation: "C:/repo", nativeThreadId: "00000000-0000-4000-8000-0000000000aa", pending: true }],
    }),
    read: async () => ({ turns: [], createdAt: 1 }),
  });
  await owner.rename(threadId, "Child task");
  assert.deepEqual(titles, ["Child task"]);
  assert.deepEqual(observed, ["Child task"]);
  await owner.delete(threadId);
});

test("a compacted Claude thread renames and deletes its written session, not the unlaunched replacement", async (t) => {
  const config = await WorkbenchTemporaryDirectory.create("claude-config-");
  const previousConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config.path;
  t.after(async () => {
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousConfig;
    await config.dispose();
  });
  const cwd = path.join(config.path, "repo");
  const written = "00000000-0000-4000-8000-0000000000bb";
  const sessionFile = path.join(config.path, "projects", cwd.replace(/[^A-Za-z0-9]/gu, "-"), `${written}.jsonl`);
  await fs.mkdir(path.dirname(sessionFile), { recursive: true });
  await fs.writeFile(sessionFile, `${JSON.stringify({
    type: "user", uuid: "00000000-0000-4000-8000-0000000000cc", sessionId: written, cwd,
    timestamp: new Date(0).toISOString(), message: { role: "user", content: "hello" },
  })}\n`);
  const titles: string[] = [];
  const owner = new ClaudeThreadOperations({
    daemonOrigin: "http://127.0.0.1:1",
    sessions: attachedSessions({ viewsRoot: null }),
    signal: new AbortController().signal,
    transcript: { rename: async (_threadId: string, _project: unknown, title: string) => { titles.push(title); } },
    identities: { observe: async () => {} },
  } as never);
  Object.assign(owner, {
    identity: async () => ({
      threadId, projectId, projectRoot: cwd,
      bindings: [
        { harness: "claude", nativeLocation: cwd, nativeThreadId: "00000000-0000-4000-8000-0000000000aa", pending: true },
        { harness: "claude", nativeLocation: cwd, nativeThreadId: written, pending: false },
      ],
    }),
    read: async () => ({ turns: [{ id: turnId }], createdAt: 1 }),
  });
  await owner.rename(threadId, "Reverted title");
  assert.deepEqual(titles, ["Reverted title"]);
  assert.equal((await getSessionInfo(written, { dir: cwd }))?.customTitle, "Reverted title");
  await owner.delete(threadId);
  assert.equal(await getSessionInfo(written, { dir: cwd }), undefined);
});

for (const fails of [false, true]) {
  test(`thread-only Claude interruption ${fails ? "propagates native failure" : "reaches the current runtime"}`, async () => {
    const release = Promise.withResolvers<void>();
    let interrupts = 0;
    const owner = fixture({ usage: [], hold: release.promise, interrupt: async () => {
      interrupts++;
      release.resolve();
      if (fails) throw new Error("native interrupt failed");
    } });
    try {
      await owner.submit({ threadId, clientMessageId: "message", intent: "newTurn",
        input: [{ type: "text", text: "hello", text_elements: [] }] });
      if (fails) await assert.rejects(owner.interrupt(threadId), /native interrupt failed/);
      else await owner.interrupt(threadId);
      assert.equal(interrupts, 1);
    } finally {
      release.resolve();
      await (Reflect.get(owner, "live") as Map<string, { whenSettled(): Promise<void> }>).get(threadId)?.whenSettled();
      await owner.dispose();
    }
  });
}

