/*
 * No exports. One explicitly selected provider journey with paid or test-scripted model calls; fake Codex also edits a
 * machine file through a daemon-project arc, and every fake provider continues a thread whose checkout moved. Antigravity
 * runs the real pinned agy offline against the fake model, refusing to start where this process can reach the internet.
 */
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import ThreadTranscriptProjectionController, { type ThreadTranscriptProjectionState } from "../../app/client/workbench/transcript/ThreadTranscriptProjectionController";
import type { ThreadPayload, WorkbenchSteerHistoryEntry } from "../../shared/types";
import type { WorkbenchComposerProfile, WorkbenchComposerProfileTargetSelection } from "../../shared/types";
import { isWorkbenchThreadRecoveryInput, WORKBENCH_THREAD_WORKING_STATUS_MESSAGE } from "../../shared/workbench/thread/thread-recovery-message";
import { isRecoveredCompactionHandoff } from "../../shared/workbench/thread/thread-compaction-handoff";
import { readAgentSteps } from "../../shared/workbench/thread/agent-steps";
import { readNativeFileChangeMetadata } from "../../shared/workbench/provider/native-file-change-metadata";
import { projectWorkbenchTranscript, type WorkbenchTranscriptProjection } from "../../shared/workbench/transcript/workbench-transcript-projection";
import IsolatedWorkbench, {
  CLAUDE_NATIVE_INSTRUCTION_SENTINEL, WORKBENCH_INSTRUCTION_SENTINEL,
} from "./IsolatedWorkbench";
import WorkbenchBootstrapCommand from "../../package/WorkbenchBootstrapCommand.mjs";
import FakeThreadModelServer, { type FakeThreadWire } from "./FakeThreadModelServer";
import ProviderThreadJourney, { SharedRuntimeCheckpoints } from "./ProviderThreadJourney";
import { runProviderRelocation } from "./provider-relocation-journey";
import { withCleanup } from "../../shared/process/with-cleanup.mjs";
import { runProviderSwitch } from "./provider-switch-journey";
import { parseThreadTestArguments, type ThreadTestMode } from "../thread-test-arguments";
import {
  createProviderBoundaryJourney, PROVIDER_SEARCH_PROOF, PROVIDER_SEARCH_PROOF_FILE, PROVIDER_SHELL_PROOF_FILE, PROVIDER_STEPS_PROOF, PROVIDER_NATIVE_WRITE_FILE, PROVIDER_NATIVE_ALLOWED_WRITE_FILE,
  SCENARIO_HOLD_TIMEOUT_MS,
  fakeCodexTool, fakeOpenCodeDirectTool, SCENARIO_COMPLETION, SCENARIO_READ, scenarioImplement, type ProviderBoundaryToolNames,
  type ScenarioProvider,
} from "./provider-boundary-journey";
import OfflineEgressGuard from "./OfflineEgressGuard";
import { OPENCODE_COMMENTARY_TOOL_NAME } from "../../daemon/server/providers/opencode/opencode-workbench-rpc";
import { CLAUDE_COMMENTARY_TOOL_NAME } from "../../daemon/server/providers/claude/claude-commentary-tool";
import { OPENCODE_COMMENTARY_HINT } from "../../daemon/server/providers/opencode/workbench-plugin/open-code-commentary-tool";

const modelId = "opencode-go/muse-spark-1.3-contributor";
/** agy 1.6.2's default model; its name only routes requests to the fake model. */
const ANTIGRAVITY_MODEL = "gemini-4-neon";
type Provider = ScenarioProvider;
type ProjectedItems = WorkbenchTranscriptProjection["turns"][number]["items"];
type ProviderScenario = {
  initialPrompt?: string;
  tools: ProviderBoundaryToolNames;
  verifyFirstTurn?: (thread: ThreadPayload, id: string, title: string) => Promise<() => Promise<void>>;
  verifySearch: (items: ProjectedItems) => void;
  verifyTaskIdentity?: (items: ProjectedItems, title: string) => void;
  verifyBinding?: (database: Database.Database, projectId: string, id: string) => void;
  verifyCapabilities?: () => Promise<void>;
  verifySteerDelivery?: (threadId: string, proof: string, releasedAt: number) => Promise<void>;
  verifyNativeDeletion?: (id: string) => Promise<void>;
  verifyLegacyFiles?: () => Promise<void>;
};
const selectedArguments = process.env.WORKBENCH_THREAD_TEST_SELECTION
  ? parseThreadTestArguments([
    ...Object.entries(JSON.parse(process.env.WORKBENCH_THREAD_TEST_SELECTION) as Record<string, string>)
      .map(([provider, mode]) => `--${provider}=${mode}`),
    `--compaction=${process.env.WORKBENCH_THREAD_TEST_COMPACTION ?? "warm"}`,
  ])
  : null;
const selectedSelection = selectedArguments?.providers ?? null;
/** Cold: the second cold reopen revises project instructions, so every prefix is stale and the manual compaction recovers instead. */
const coldCompaction = selectedArguments?.compaction === "cold";
const selectedProviders = selectedSelection
  ? (["codex", "opencode", "claude", "antigravity"] as const).filter(provider => selectedSelection[provider])
  : [];

/** Thread-scoped provider events never reach clients, so the durable transcript state is the only terminal evidence. */
function assertFirstTurnPending(durableState?: string) {
  if (durableState && durableState !== "inProgress") {
    throw new Error(`Codex first turn ${durableState} before first-turn checkpoint completed.`);
  }
}

test("first-turn proof wait rejects a terminal turn instead of hanging", () => {
  assertFirstTurnPending();
  assertFirstTurnPending("inProgress");
  assert.throws(() => assertFirstTurnPending("failed"), /failed/u);
  assert.throws(() => assertFirstTurnPending("completed"), /completed/u);
});

function passphrase() {
  const words = [
    "apple", "basket", "beach", "bird", "candle", "cherry", "cloud", "copper",
    "daisy", "drum", "fern", "forest", "garden", "grape", "horse", "island",
    "jacket", "kite", "lemon", "maple", "meadow", "moon", "ocean", "olive",
    "peach", "pencil", "rabbit", "river", "silver", "star", "tiger", "window",
  ];
  return Array.from({ length: 4 }, () => words.splice(randomInt(words.length), 1)[0]).join(" ");
}

/**
 * Steers sent while an OpenCode model reasons must end that reasoning and land in the same turn.
 * Fake mode proves the synthetic ending against OpenCode's real parser for each cuttable wire;
 * paid mode proves real OpenCode Go chat models accept the chopped reasoning on the next request.
 */
async function verifyOpenCodeSteerCuts(input: {
  runtime: IsolatedWorkbench;
  projectId: string;
  profile: WorkbenchComposerProfile;
  fakeModel: FakeThreadModelServer | null;
  signal: AbortSignal;
}) {
  const { runtime, projectId, profile, fakeModel, signal } = input;
  let cases: Array<{ model: string; wire?: FakeThreadWire }> = [
    { model: "workbench-fake/fake-model", wire: "opencode" },
    { model: "workbench-fake-anthropic/fake-model", wire: "claude" },
    { model: "workbench-fake-gemini/fake-model", wire: "gemini" },
  ];
  if (!fakeModel) {
    // Paid probes use OpenCode Go chat-wire reasoning models the user's catalogue actually offers.
    const available = (await runtime.daemon.models.list("opencode")).data
      .filter(entry => entry.policyState !== "disabled").map(entry => entry.id);
    const preferred = ["opencode-go/kimi-k2.6", "opencode-go/glm-5.2", "opencode-go/kimi-k2.7-code",
      "opencode-go/glm-5.1", "opencode-go/deepseek-v4-flash", "opencode-go/qwen3.6-plus"];
    cases = preferred.filter(id => available.includes(id)).slice(0, 2).map(model => ({ model }));
    assert.ok(cases.length, `No preferred OpenCode Go chat reasoning model is available: ${
      available.filter(id => id.startsWith("opencode-go/")).join(", ") || "none"}`);
  }
  for (const { model, wire } of cases) {
    const steerProof = passphrase();
    const answerProof = passphrase();
    const bareProof = passphrase();
    const endedProof = passphrase();
    const steer = `Stop deliberating. Reply with exactly: ${steerProof}`;
    const { agentPath, harness, reasoningEffort, serviceTier, contextWindowTokens } = profile;
    const selection: WorkbenchComposerProfileTargetSelection = {
      kind: "custom",
      settings: { agentPath, harness, model, reasoningEffort, serviceTier, contextWindowTokens },
    };
    // The steered step first answers in bare text, which is cut and hinted; the retried step answers through the
    // commentary tool. That answer ends the turn with its task unfinished, so Workbench continues it once to completion,
    // which ends through the end turn tool: the step after it is cut empty, so its scripted text never lands.
    fakeModel?.enqueue([
      { reasoning: `Weighing ${answerProof}`, hold: true },
      { text: bareProof, bare: true },
      { text: steerProof },
      fakeOpenCodeDirectTool("thread_state", SCENARIO_COMPLETION),
      fakeOpenCodeDirectTool("end_turn", {}),
      { text: endedProof, bare: true },
    ]);
    const held = fakeModel?.nextHeld(signal);
    const threadId = await runtime.launchDraft(projectId, selection, [
      "Before answering, reason carefully and at length about every prime number below 400,",
      "checking each one twice. Only after that, reply with the count.",
    ].join(" "));
    try {
      // A titleless top-level thread's thread_state calls are refused; its first one comes only after the steer.
      await runtime.daemon.threads.title({ threadId, title: `${model} steer` });
      const { thread } = await runtime.daemon.threads.page({ threadId, cursor: null });
      assert.equal(thread.model, model);
      const turnId = thread.turns.at(-1)?.id;
      assert.ok(turnId, `${model} launch must admit its first turn`);
      const owner = new ProviderThreadJourney(runtime, "opencode", projectId, threadId, signal);
      if (held) assert.equal(await held, wire);
      else {
        await owner.waitForFact(() => owner.durable(), projection => {
          const turn = projection.turns.find(candidate => candidate.id === turnId);
          assert.equal(turn?.status, "inProgress", `${model} finished before reasoning was observed`);
          return Boolean(turn?.items.some(item => item.type === "reasoning"));
        });
      }
      const cut = fakeModel?.nextCut(signal);
      fakeModel?.expectNextPromptText(steerProof);
      fakeModel?.expectNextPromptText(OPENCODE_COMMENTARY_HINT);
      fakeModel?.expectNextPromptText("inappropriately ended the turn");
      const steered = await runtime.daemon.threads.message({
        threadId, clientMessageId: randomUUID(), intent: "steer", expectedTurnId: turnId,
        input: [{ type: "text", text: steer, text_elements: [] }],
      });
      assert.deepEqual(steered, { kind: "queued" }, "a steer is held the moment it arrives, before any routing");
      if (cut) assert.equal(await cut, wire, "The steer must end the held reasoning response");
      const projection = await owner.waitTurn(turnId);
      assert.equal(projection.turns[0]?.id, turnId, "A cut must continue the same Workbench turn");
      const items = projection.turns[0].items;
      const reasoningIndex = items.findIndex(item => item.type === "reasoning");
      const steerIndex = items.findIndex(item => item.type === "userMessage"
        && item.content.some(content => content.type === "text" && content.text.includes(steerProof)));
      assert.ok(reasoningIndex >= 0 && steerIndex > reasoningIndex, "The steer must follow the interrupted reasoning");
      const delivered = (await runtime.daemon.threads.history.steers({ threadId })).data
        .find(entry => JSON.stringify(entry.input).includes(steerProof));
      assert.equal(delivered?.status, "sent");
      if (fakeModel) {
        assert.ok(items.slice(steerIndex + 1).some(item => item.type === "agentMessage" && item.phase === "commentary"
          && item.text.includes(steerProof)), "The post-steer step must answer the steer through the commentary tool");
        assert.ok(!JSON.stringify(projection).includes(bareProof), "Cut bare text must never reach the transcript");
        const continued = await owner.waitForFact(() => owner.durable(), value =>
          value.turns.some(turn => turn.id !== turnId && turn.status === "completed"));
        assert.equal(continued.turns.length, 2, "Workbench must continue the unfinished turn exactly once");
        assert.equal(fakeModel.queuedActions, 0, "The continuation must consume its scripted completion");
        assert.ok(!JSON.stringify(continued).includes(endedProof), "The step after an end turn call must be cut empty");
      } else {
        const answeredBeforeSteer = items.slice(reasoningIndex, steerIndex).some(item => item.type === "agentMessage");
        console.log(`[opencode paid] ${model} steer ${answeredBeforeSteer ? "waited for a boundary" : "cut reasoning"}`);
      }
    } finally {
      await runtime.daemon.threads.stop({ threadId, intent: "stop" });
      await runtime.daemon.threads.deleteProvider({ threadId });
    }
  }
}

/**
 * A daemon-project Codex thread edits a machine file: claiming it asks once, the patch inside the claim asks nothing more,
 * and the machine repository's baseline holds the file as it was before the claim.
 */
async function verifyCodexMachineArcs(input: {
  runtime: IsolatedWorkbench;
  profile: WorkbenchComposerProfile;
  fakeModel: FakeThreadModelServer;
  signal: AbortSignal;
}) {
  const { runtime, profile, fakeModel, signal } = input;
  // Test temp dirs sit ignored inside this repository, so the claim also crosses a nested-repository boundary.
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "wb-machine-arc-"));
  const target = path.join(directory, "target.txt");
  const display = path.resolve(target).replace(/\\/gu, "/");
  await fs.writeFile(target, "before\n");
  let threadId: string | null = null;
  try {
    const daemonProject = (await runtime.waitForProjects([])).find(project => project.kind === "daemon");
    assert.ok(daemonProject, "The clone catalogue must offer its daemon project");
    const { data: checklists } = await runtime.daemon.proofOfWork.read({ projectId: daemonProject.id });
    fakeModel.enqueue([
      ...scenarioImplement(checklists).map(state => ({ ...state.mode === "Implement" ? { text: "Plan: change the file." } : {}, tool: { nameSuffix: "thread_state", arguments: state } })),
      // Git arc tools are direct Codex tools, not code-mode ones.
      { tool: { nameSuffix: "git_plan_start", arguments: { intentName: "Machine edit", addPaths: [display] } } },
      { tool: { nameSuffix: "apply_patch", input: `*** Begin Patch\n*** Update File: ${display}\n@@\n-before\n+after\n*** End Patch\n` } },
      { tool: { nameSuffix: "thread_state", arguments: SCENARIO_COMPLETION } },
      { text: "Machine edit done." },
    ]);
    const { agentPath, harness, model, reasoningEffort, serviceTier, contextWindowTokens } = profile;
    threadId = await runtime.launchDraft(daemonProject.id, {
      kind: "profile", profileId: profile.id,
      settings: { agentPath, harness, model, reasoningEffort, serviceTier, contextWindowTokens },
    }, `Change ${display} from before to after.`);
    // The whole edit is a few scripted steps; a stall fails here with its transcript instead of eating the runner budget.
    const owner = new ProviderThreadJourney(runtime, "codex", daemonProject.id, threadId, AbortSignal.any([signal, AbortSignal.timeout(90_000)]));
    await owner.subscribe();
    const claim = await owner.pending("decision").catch(async (error: unknown) => {
      const items = (await owner.durable()).turns.at(-1)?.items ?? [];
      throw new Error(`Machine claim approval never appeared: ${JSON.stringify(items).slice(0, 6000)}`, { cause: error });
    });
    assert.ok(JSON.stringify(claim.request).includes(display), "The claim approval must name the machine file it grants");
    assert.equal((await owner.answer(claim, "decision", "Allow once")).route, "live");
    const turnId = claim.turnId;
    assert.ok(turnId, "The claim approval must sit on the turn that asked for it");
    const projection = await owner.waitTurn(turnId);
    await owner.unsubscribe();
    assert.equal(await fs.readFile(target, "utf8"), "after\n");
    assert.equal(fakeModel.queuedActions, 0, "The machine edit must consume its whole script");
    const patchItem = projection.turns.find(turn => turn.id === turnId)?.items.find(item => item.type === "fileChange");
    assert.ok(patchItem, "The patch must reach the canonical transcript");
    const outcomes = (await runtime.daemon.threads.history.approvals({ threadId })).data;
    assert.deepEqual(outcomes.filter(entry => entry.itemId === patchItem.id).map(entry => entry.outcome), ["autoApproved"],
      "A patch inside approved claims must not ask again");
    const drive = path.parse(path.resolve(target)).root;
    const slug = /^[a-z]:/iu.test(drive) ? drive[0].toLowerCase() : "root";
    const baseline = await IsolatedWorkbench.command("git", [
      "--git-dir", path.join(runtime.dataRootPath, "daemon", "machine-git", `${slug}.git`),
      "show", `HEAD:${path.relative(drive, path.resolve(target)).replace(/\\/gu, "/")}`,
    ], directory, process.env, signal);
    assert.equal(baseline.replace(/\r\n/gu, "\n"), "before\n", "Claiming must take the file as it was into the machine baseline");
  } finally {
    if (threadId) {
      await runtime.daemon.threads.stop({ threadId, intent: "stop" });
      await runtime.daemon.threads.deleteProvider({ threadId });
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function prepareJourneyGate(runtime: IsolatedWorkbench) {
  await fs.writeFile(path.join(runtime.project, ".workbench/provider-gate.mjs"), `
import { watch, existsSync } from "node:fs";
const proof = process.argv[2];
if (!/^(active|stop|force)-[0-9a-f-]{36}$/u.test(proof ?? "")) throw new Error("Invalid scenario gate proof");
const release = new URL(\`./release-\${proof}\`, import.meta.url);
console.log(proof);
await new Promise((resolve, reject) => {
  const watcher = watch(new URL(".", import.meta.url), () => {
    if (existsSync(release)) { watcher.close(); resolve(); }
  });
  watcher.on("error", reject);
  if (existsSync(release)) { watcher.close(); resolve(); }
});
`);
  return {
    command: (proof: string) => `node .workbench/provider-gate.mjs ${proof}`,
    release: (proof: string) => fs.writeFile(path.join(runtime.project, `.workbench/release-${proof}`), ""),
  };
}

async function prepareCodexFixture(runtime: IsolatedWorkbench) {
  const legacyRoot = path.join(runtime.project, ".workbench/transcripts/codex");
  const retainedFile = path.join(legacyRoot, "retained-cutover-evidence.json");
  const retainedContents = `{"retained":"${randomUUID()}"}`;
  await fs.mkdir(legacyRoot, { recursive: true });
  await fs.writeFile(retainedFile, retainedContents);
  const gateProof = `gate-${randomUUID()}`;
  const release = path.join(runtime.project, ".workbench", "release-transcript-gate");
  await fs.writeFile(path.join(runtime.project, ".workbench/transcript-gate.mjs"), `
import { watch, existsSync } from "node:fs";
const release = new URL("./release-transcript-gate", import.meta.url);
await new Promise((resolve, reject) => {
  const watcher = watch(new URL(".", import.meta.url), () => {
    if (existsSync(release)) { watcher.close(); resolve(); }
  });
  watcher.on("error", reject);
  console.log(${JSON.stringify(gateProof)});
  if (existsSync(release)) { watcher.close(); resolve(); }
});
`);
  return { gateProof, legacyRoot, release, retainedContents, retainedFile };
}

function codexFirstPrompt() {
  return [
    "This is an authorised Workbench scenario. Follow these steps exactly, in order.",
    "1. Report the prefix proof from project instructions in commentary.",
    `2. Call code-mode exec with JavaScript that awaits \`tools.mcp__wb__shell({command: "node .workbench/transcript-gate.mjs", timeout_ms: ${SCENARIO_HOLD_TIMEOUT_MS}})\` until it finishes.`,
    "3. Wait for that command to finish. The scenario releases it. Do not bypass the gate.",
    `4. Call the direct Workbench MCP mcp__wbex__thread_state tool with exactly ${JSON.stringify(SCENARIO_READ)} to read this task's title.`,
    "5. Report the title and prefix proof together in commentary.",
    `6. Call the direct Workbench MCP mcp__wbex__thread_state tool with exactly ${JSON.stringify(SCENARIO_COMPLETION)}, then end with an empty final response. This completion is authorised.`,
    "Do not edit files, spawn agents, ask questions or make plans.",
  ].join("\n");
}

async function verifyCodexFirstTurn(
  runtime: IsolatedWorkbench,
  thread: ThreadPayload,
  threadId: string,
  title: string,
  prefixProof: string,
  profile: WorkbenchComposerProfile,
  gate: Awaited<ReturnType<typeof prepareCodexFixture>>,
  signal: AbortSignal,
) {
  const errors: Error[] = [];
  const subscriptions = new EventEmitter();
  const observed = { state: { status: "idle" } as ThreadTranscriptProjectionState, resets: 0, texts: 0 };
  const current = () => observed.state.status === "ready" ? observed.state.projection : null;
  const controller = new ThreadTranscriptProjectionController({
    available: true, turnLimit: 10,
    onError: error => errors.push(error),
    onStateChange: state => { observed.state = state; },
    onText: () => { observed.texts++; },
    transcripts: {
      unsubscribe: params => runtime.transcripts.unsubscribe(params),
      subscribe: async (params, _legacy, stream, failure, state) => {
        try {
          await runtime.transcripts.subscribe(params, () => {
            errors.push(new Error("Live scenario received a legacy transcript snapshot"));
          }, update => {
            if (update.kind === "structure" && update.reset) observed.resets++;
            stream?.(update);
          }, failure, state);
        } finally { subscriptions.emit("settled"); }
      },
    },
  });
  try {
    const initialSubscription = once(subscriptions, "settled", { signal });
    controller.select({ thread });
    await initialSubscription;
    const healthy = () => { assert.deepEqual(errors, [], "Projection errors must fail the scenario"); };
    const firstTurn = thread.turns.at(-1);
    assert.ok(firstTurn, "App draft launch must admit the first provider turn");
    const turnId = firstTurn.id;
    controller.select({ thread: { ...thread, turns: [firstTurn] } });
    await runtime.waitForFact(async () => {
      const snapshot = await runtime.transcripts.read({ threadId, turnLimit: 10 });
      assertFirstTurnPending(snapshot?.turns.find(turn => turn.id === turnId)?.state);
      healthy();
      return current()?.turns.flatMap(turn => turn.items).some(item =>
        item.type === "mcpToolCall" && item.tool === "shell" && item.status === "inProgress") ?? false;
    }, Boolean, signal);
    const beforeSwitch = current()!.turns.flatMap(turn => turn.items)
      .filter(item => item.type === "agentMessage").map(item => ({ id: item.id, text: item.text }));
    assert.ok(beforeSwitch.some(item => item.text.includes(prefixProof)), "Commentary must arrive before the held command");
    assertFirstTurnPending((await runtime.transcripts.read({ threadId, turnLimit: 10 }))?.turns.find(turn => turn.id === turnId)?.state);
    const previousResets = observed.resets;
    const replacementSubscription = once(subscriptions, "settled", { signal });
    controller.select(null);
    controller.select({ thread: { ...thread, turns: [firstTurn] } });
    await replacementSubscription;
    await runtime.waitForFact(async () => {
      const snapshot = await runtime.transcripts.read({ threadId, turnLimit: 10 });
      assertFirstTurnPending(snapshot?.turns.find(turn => turn.id === turnId)?.state);
      healthy();
      return observed.resets > previousResets && current() !== null;
    }, Boolean, signal);
    const restored = current()!.turns.flatMap(turn => turn.items);
    for (const earlier of beforeSwitch) {
      const item = restored.find(item => item.id === earlier.id);
      assert.deepEqual(item?.type === "agentMessage" ? { id: item.id, text: item.text } : null,
        earlier, "Resubscription must restore complete earlier commentary");
    }
    await fs.writeFile(gate.release, "");
    const completed = await runtime.waitForFact(
      () => runtime.transcripts.read({ threadId, turnLimit: 10 }),
      snapshot => snapshot?.turns.some(turn => turn.id === turnId && turn.state !== "inProgress") ?? false,
      signal,
    );
    assert.equal(completed?.turns.find(turn => turn.id === turnId)?.state, "completed", "First turn must complete");
    await runtime.until(() => {
      healthy();
      return Boolean(current()?.turns.some(turn => turn.id === turnId && turn.status === "completed"));
    });
    assert.ok(observed.texts > 0, "Incremental text must reach the real projection owner");
    const snapshot = await runtime.transcripts.read({ threadId, turnLimit: 10 });
    assert.ok(snapshot, "Completed thread must have a durable transcript");
    assert.equal(snapshot.thread.id, threadId);
    assert.ok(snapshot.turns.some(turn => turn.id === turnId && turn.state === "completed"));
    const projection = projectWorkbenchTranscript(snapshot);
    assert.ok(projection.success);
    assert.deepEqual(current()!.turns.map(turn => ({ id: turn.id, items: turn.items })),
      projection.data.turns.map(turn => ({ id: turn.id, items: turn.items })));
    const agentMessages = projection.data.turns.flatMap(turn => turn.items)
      .filter(item => item.type === "agentMessage");
    const agentText = agentMessages.map(item => item.text).join("\n");
    assert.ok(agentText.includes(prefixProof),
      `Durable first turn lacks project-instruction proof (${agentMessages.length} agent messages)`);
    assert.ok(agentText.includes(title),
      `Durable first turn lacks managed task title (${agentMessages.length} agent messages)`);
    const read = await runtime.daemon.threads.page({ threadId, cursor: null });
    assert.equal(read.thread.model, thread.model);
    assert.equal(read.thread.reasoningEffort, profile.reasoningEffort);
    const items = read.thread.turns.flatMap(turn => turn.items);
    // The shell's output reaches the agent as structured stdout beside its exit-code text.
    const shells = items.flatMap(item => {
      if (item.type !== "mcpToolCall" || item.tool !== "shell") return [];
      const result = item.result as { content?: Array<{ text?: unknown }>; structuredContent?: { stdout?: unknown; stderr?: unknown } } | null;
      const text = (result?.content ?? []).map(part => String(part.text ?? "")).join(" ").slice(0, 400);
      const output = result?.structuredContent;
      return [{ status: item.status, text, stdout: String(output?.stdout ?? "").slice(0, 2000), stderr: String(output?.stderr ?? "").slice(0, 2000) }];
    });
    assert.ok(items.some(item => item.type === "mcpToolCall" && item.tool === "shell"
      && item.status === "completed" && JSON.stringify(item.result).includes(gate.gateProof)),
    `Held Workbench shell result must contain the command proof; shells: ${JSON.stringify(shells)}`);
    assert.ok(items.some(item => item.type === "mcpToolCall" && item.tool === "shell"
      && item.status === "completed" && JSON.stringify(item.result?.content).includes("Exit code: 0")),
    "Held Workbench shell must exit successfully");
    const lifecycle = new Database(path.join(runtime.dataRootPath, "daemon", "workbench.sqlite3"), {
      readonly: true,
    });
    try {
      assert.deepEqual(lifecycle.prepare(`
        SELECT lifecycle_kind, reason, agent_status
        FROM workbench_thread_lifecycle
        WHERE thread_id = ?
      `).get(threadId), {
        lifecycle_kind: "completed", reason: "agentCompleted", agent_status: "completed",
      }, "Workbench task completion must be durable");
    } finally { lifecycle.close(); }
    const originalTurn = snapshot.turns.find(turn => turn.id === turnId);
    const originalProjection = projection.data.turns.find(turn => turn.id === turnId);
    assert.ok(originalTurn && originalProjection);
    return async () => {
      const reopened = await runtime.transcripts.read({ threadId, turnLimit: 10 });
      assert.ok(reopened);
      assert.deepEqual(reopened.turns.find(turn => turn.id === turnId), originalTurn);
      const reopenedProjection = projectWorkbenchTranscript(reopened);
      assert.ok(reopenedProjection.success);
      assert.deepEqual(reopenedProjection.data.turns.find(turn => turn.id === turnId), originalProjection);
      healthy();
    };
  } finally {
    await fs.writeFile(gate.release, "");
    await controller.dispose();
  }
}

test("selected providers complete the shared thread boundary journey in one clone", {
  skip: !selectedProviders.length
    ? "run with pnpm test:thread --codex=paid|fake, --opencode=paid|fake, --claude=fake, or --antigravity=fake" : false,
}, async t => {
  assert.ok(selectedSelection);
  const now = Date.now();
  const prefixProof = passphrase();
  const source = path.resolve(process.cwd(), "..");
  const openCodePaths = selectedSelection.opencode === "paid" ? await Promise.all([
    IsolatedWorkbench.command("opencode", ["debug", "paths", "db"], source, process.env, t.signal),
    IsolatedWorkbench.command("opencode", ["debug", "paths", "config"], source, process.env, t.signal),
  ]) : null;
  const fakeModels: Partial<Record<Provider, FakeThreadModelServer>> = {};
  const profiles: Partial<Record<Provider, WorkbenchComposerProfile>> = {};
  // The scenario owns its profile: any listed model the installed Codex catalogue offers at low effort.
  const readCachedCodexModel = async () => {
    const cache = JSON.parse(await fs.readFile(
      path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "models_cache.json"), "utf8",
    )) as { models?: Array<{ slug?: unknown; visibility?: unknown; supported_reasoning_levels?: Array<{ effort?: unknown }> }> };
    const model = cache.models?.find(entry => typeof entry.slug === "string" && entry.visibility === "list"
      && entry.supported_reasoning_levels?.some(level => level.effort === "low"))?.slug;
    assert.ok(typeof model === "string", "The installed Codex model cache must list a model supporting low effort");
    return model;
  };
  if (selectedSelection.codex) profiles.codex = {
    id: randomUUID(), name: `codex ${selectedSelection.codex} scenario`,
    description: `Explicit ${selectedSelection.codex}-model Codex provider diagnostic.`,
    harness: "codex", model: await readCachedCodexModel(),
    reasoningEffort: "low", serviceTier: null, agentPath: null,
    createdAt: now, updatedAt: now,
  };
  if (selectedSelection.opencode) profiles.opencode = {
    id: randomUUID(), name: `opencode ${selectedSelection.opencode} scenario`,
    description: `Explicit ${selectedSelection.opencode}-model OpenCode provider diagnostic.`,
    harness: "opencode",
    model: selectedSelection.opencode === "fake" ? "workbench-fake/fake-model" : modelId,
    reasoningEffort: null, serviceTier: null, agentPath: null,
    createdAt: now, updatedAt: now,
  };
  if (selectedSelection.claude) profiles.claude = {
    id: randomUUID(), name: `claude ${selectedSelection.claude} scenario`,
    description: "Claude Code provider diagnostic through the installed executable.",
    harness: "claude", model: "sonnet",
    reasoningEffort: null, serviceTier: null, agentPath: null,
    createdAt: now, updatedAt: now,
  };
  if (selectedSelection.antigravity) profiles.antigravity = {
    id: randomUUID(), name: "antigravity fake scenario",
    description: "The real pinned agy, offline, against the scenario's fake Gemini model.",
    harness: "antigravity", model: ANTIGRAVITY_MODEL,
    reasoningEffort: null, serviceTier: null, agentPath: null,
    createdAt: now, updatedAt: now,
  };
  const activeProfiles = selectedProviders.map(provider => profiles[provider]!);
  // Real agy runs here, so the run must have no internet before anything starts it.
  const egress = selectedSelection.antigravity ? await OfflineEgressGuard.start(t.signal) : null;
  try {
    for (const provider of selectedProviders) {
      if (selectedSelection[provider] === "fake") {
        fakeModels[provider] = await FakeThreadModelServer.start(
          provider === "opencode" ? { commentaryTool: OPENCODE_COMMENTARY_TOOL_NAME }
            : provider === "claude" ? { commentaryTool: CLAUDE_COMMENTARY_TOOL_NAME } : {});
      }
    }
  } catch (error) {
    await Promise.all([...Object.values(fakeModels).map(model => model.close()), egress?.close()]);
    throw error;
  }
  const closeServers = () => Promise.all([...Object.values(fakeModels).map(model => model.close()), egress?.close()]);
  let runtime: IsolatedWorkbench;
  try {
    runtime = await IsolatedWorkbench.create(source, t.signal, {
      // Daemon warnings and errors stream live, so a journey that stalls until the runner budget still shows why.
      processEvent: event => {
        if (event.kind === "output" && event.source === "daemon" && event.stream === "stderr") {
          process.stderr.write(event.text.split(/\r?\n/u).filter(Boolean).map(line => `[daemon] ${line}\n`).join(""));
        }
      },
      codexIdentity: selectedSelection.codex === "paid",
      ...(fakeModels.codex ? { codexModelEndpoint: fakeModels.codex.baseUrl } : {}),
      ...(fakeModels.claude ? { claudeModelEndpoint: fakeModels.claude.baseUrl } : {}),
      ...(fakeModels.antigravity && egress
        ? { antigravity: { modelEndpoint: fakeModels.antigravity.baseUrl, proxyUrl: egress.proxyUrl } } : {}),
      ...(selectedSelection.opencode ? { openCodeIdentity: openCodePaths ? {
        configDirectory: openCodePaths[1].trim(), database: openCodePaths[0].trim(),
      } : {
        configContent: JSON.stringify({
          providers: {
            "workbench-fake": {
              name: "Workbench fake model", package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: `${fakeModels.opencode!.baseUrl}/v1` },
              models: { "fake-model": { name: "Fake model" } },
            },
            "workbench-fake-anthropic": {
              name: "Workbench fake Anthropic model", package: "@opencode/ai/providers/anthropic",
              settings: { baseURL: `${fakeModels.opencode!.baseUrl}/v1`, apiKey: "fake" },
              models: { "fake-model": { name: "Fake Anthropic model" } },
            },
            "workbench-fake-gemini": {
              name: "Workbench fake Gemini model", package: "@opencode/ai/providers/google",
              settings: { baseURL: `${fakeModels.opencode!.baseUrl}/v1beta`, apiKey: "fake" },
              models: { "fake-model": { name: "Fake Gemini model" } },
            },
          },
        }),
      } } : {}),
    });
  } catch (error) {
    await closeServers();
    throw error;
  }
  const groupAbort = new AbortController();
  const scenarioSignal = AbortSignal.any([t.signal, groupAbort.signal]);
  let codexGate: Awaited<ReturnType<typeof prepareCodexFixture>> | null = null;
  let journeyGate: Awaited<ReturnType<typeof prepareJourneyGate>> | null = null;
  let project!: Awaited<ReturnType<IsolatedWorkbench["waitForProjects"]>>[number];
  let checkpoints: SharedRuntimeCheckpoints | null = null;

  const runProvider = async (provider: Provider) => {
  const coordinator = checkpoints;
  assert.ok(coordinator, "Shared clone checkpoints must be ready before launching provider threads.");
  const mode = selectedSelection[provider] as ThreadTestMode;
  const profile = profiles[provider]!;
  const fakeModel = fakeModels[provider] ?? null;
  const attachmentData = provider === "claude" && fakeModel ? [
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  ] : [];
  const attachmentInput = attachmentData.map(data => ({ type: "image" as const, url: `data:image/png;base64,${data}` }));
  if (provider === "claude") {
    fakeModel?.forbidPromptText(CLAUDE_NATIVE_INSTRUCTION_SENTINEL);
    fakeModel?.requirePromptText(WORKBENCH_INSTRUCTION_SENTINEL);
  }
  let threadId: string | null = null;
  let nativeThreadId: string | null = null;
  let nativeSessionDeleted = false;
  let durableProjection: ReturnType<typeof projectWorkbenchTranscript> | null = null;
  const activeProof = `active-${randomUUID()}`;
  const stopProof = `stop-${randomUUID()}`;
  /** The provider compacts its own session: Workbench runs its `/compact` instead of the compaction tools, and never forces it. */
  const nativeCompaction = provider === "antigravity";
  const completionProof = `completion-${randomUUID()}`;
  const title = `${provider} ${mode} ${randomUUID()}`;
  const steerProof = passphrase();
  const liveProof = passphrase();
  const providerRegistry: Record<Provider, ProviderScenario> = {
    codex: {
      initialPrompt: codexFirstPrompt(),
      tools: {
        search: "Workbench MCP rg",
        shell: "Workbench MCP shell",
        taskGet: `the direct Workbench MCP mcp__wbex__thread_state tool with exactly ${JSON.stringify(SCENARIO_READ)}`,
        taskComplete: "the direct Workbench MCP mcp__wbex__thread_state tool",
        questionnaire: "Workbench MCP request_user_input (NOT the native Codex questionnaire)",
      },
      verifyFirstTurn: async (thread: ThreadPayload, id: string, title: string) => {
        assert.ok(codexGate);
        return await verifyCodexFirstTurn(runtime, thread, id, title, prefixProof, profile, codexGate, scenarioSignal);
      },
      verifySearch: (items: ProjectedItems) => {
        assert.ok(items.some(item => item.type === "mcpToolCall"
          && item.tool === "rg" && item.status === "completed"), "Codex must complete WB search");
      },
      verifyBinding: (database: Database.Database, projectId: string, id: string) => {
        assert.deepEqual(database.pragma("foreign_key_check"), []);
        assert.equal(database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'workbench_thread_state_projects'").get(), undefined);
        const owner = database.prepare(`
          SELECT thread.project_id, project.kind FROM workbench_threads AS thread
          JOIN workbench_projects AS project ON project.id = thread.project_id WHERE thread.id = ?
        `).get(id);
        assert.deepEqual(owner, { project_id: projectId, kind: "git" });
      },
      verifyCapabilities: async () => {
        assert.ok((await runtime.daemon.models.list("codex")).data.some(entry => entry.id === profile.model));
        if (mode === "paid") await runtime.daemon.account.limits("codex");
      },
      verifyNativeDeletion: async (_id: string) => {
        assert.ok(threadId);
        await assert.rejects(runtime.request("thread/metadata/read", { threadId }),
          /thread not loaded|not found|unavailable/iu);
        await runtime.request("project/catalog/read", {});
      },
      verifyLegacyFiles: async () => {
        assert.ok(codexGate);
        assert.equal(await fs.readFile(codexGate.retainedFile, "utf8"), codexGate.retainedContents);
        assert.deepEqual((await fs.readdir(codexGate.legacyRoot, { recursive: true }))
          .filter(file => /\.(?:json|jsonl|ndjson)$/u.test(file)), [path.basename(codexGate.retainedFile)]);
      },
    },
    opencode: {
      tools: {
        search: "tools.wb.rg through execute",
        shell: "tools.wb.shell through execute",
        taskGet: `the direct wbex_thread_state tool with exactly ${JSON.stringify(SCENARIO_READ)} (not through execute)`,
        taskComplete: "the direct wbex_thread_state tool (not through execute)",
        questionnaire: "tools.wb.request_user_input through execute",
      },
      verifySearch: (items: ProjectedItems) => {
        assert.ok(items.some(item => item.type === "dynamicToolCall"
          && item.tool === "execute" && item.status === "completed"
          && item.contentItems?.some(content => content.type === "inputText"
            && content.text.includes(PROVIDER_SEARCH_PROOF))),
        "OpenCode must complete WB search and preserve its result");
      },
      verifyCapabilities: async () => {
        if (mode !== "fake") return;
        runtime.markPhase("opencode: checking the native context limit");
        const target = { providerId: "workbench-fake", modelId: "context-limit-check" };
        const id = `${target.providerId}/${target.modelId}`;
        const readMax = async () => (await runtime.daemon.models.list("opencode")).data
          .find(model => model.id === id)?.maxContextWindowTokens;
        const waitForMax = (ready: (tokens: number | null | undefined) => boolean) =>
          runtime.waitForFact(readMax, ready, scenarioSignal, event => event.method === "models/updated");
        const setContext = (tokens: number | null) => runtime.daemon.providerCustomModels.update({
          provider: "opencode", edits: [{ kind: "setModelContextWindow", ...target, tokens }],
        });
        await runtime.daemon.providerCustomModels.update({
          provider: "opencode", edits: [{ kind: "setModel", ...target, name: null }],
        });
        const million = 1_000_000;
        const automatic = await waitForMax(tokens => typeof tokens === "number" && tokens > 0);
        assert.notEqual(automatic, million, "The override must change the native maximum, not already match it");
        await setContext(million);
        await waitForMax(tokens => tokens === million);
        await setContext(null);
        await waitForMax(tokens => tokens === automatic);
        runtime.markPhase(`opencode: native context limit changed ${automatic} -> ${million} -> ${automatic}`);
      },
      verifyNativeDeletion: async (id: string) => {
        const privateDatabase = new Database(path.join(runtime.root, "data", "opencode", "opencode.db"), {
          readonly: true, fileMustExist: true,
        });
        try {
          assert.equal(privateDatabase.prepare("SELECT 1 FROM session_v2 WHERE id = ?").get(id), undefined,
            "The diagnostic must delete only its exact native OpenCode session");
        } finally { privateDatabase.close(); }
      },
    },
    claude: {
      tools: {
        search: "mcp__wb__rg",
        shell: "mcp__wb__shell",
        taskGet: `mcp__wb__thread_state with exactly ${JSON.stringify(SCENARIO_READ)}`,
        taskComplete: "mcp__wb__thread_state",
        questionnaire: "mcp__wb__request_user_input",
      },
      verifySearch: items => {
        assert.ok(items.some(item => item.type === "mcpToolCall"
          && item.tool === "rg" && item.status === "completed"), "Claude must complete WB search");
      },
      verifyTaskIdentity: (items, title) => {
        const taskGet = items.find(item => item.type === "mcpToolCall" && item.tool === "thread_state"
          && JSON.stringify(item.arguments) === JSON.stringify(SCENARIO_READ));
        assert.ok(taskGet?.type === "mcpToolCall" && taskGet.status === "completed", "Claude must complete a WB thread_state read");
        assert.ok(JSON.stringify(taskGet.result).includes(title),
          "Claude's MCP thread_state read must resolve the managed WB thread identity");
      },
      verifyCapabilities: async () => {
        assert.ok((await runtime.daemon.models.list("claude")).data.some(entry =>
          /^claude-(?:sonnet|opus|haiku)-\d/u.test(entry.id)),
        "Claude catalogue must expose a native versioned model alongside legacy alias profile support");
        await runtime.daemon.account.limits("claude");
      },
      verifySteerDelivery: async (id, proof, releasedAt) => {
        const delivered = await runtime.waitForFact<WorkbenchSteerHistoryEntry | undefined>(
          async () => (await runtime.daemon.threads.history.steers({ threadId: id })).data
            .find(entry => entry.status === "sent" && JSON.stringify(entry.input).includes(proof)),
          Boolean, scenarioSignal);
        assert.ok(delivered?.resolvedAt && delivered.resolvedAt >= releasedAt,
          "A Claude steer must stay pending until Claude folds it in after the held tool");
      },
      verifyNativeDeletion: async id => {
        const root = path.join(runtime.root, "claude", "projects");
        const files = await fs.readdir(root, { recursive: true });
        assert.ok(!files.some(file => String(file).endsWith(`${id}.jsonl`)),
          "The diagnostic must delete only its exact native Claude session");
      },
    },
    antigravity: {
      tools: {
        search: "mcp_wb_rg",
        shell: "mcp_wb_shell",
        taskGet: `mcp_wb_thread_state with exactly ${JSON.stringify(SCENARIO_READ)}`,
        taskComplete: "mcp_wb_thread_state",
        questionnaire: "mcp_wb_request_user_input",
      },
      verifySearch: items => {
        assert.ok(items.some(item => item.type === "mcpToolCall"
          && item.tool === "rg" && item.status === "completed"), "Antigravity must complete WB search");
      },
      verifyTaskIdentity: (items, title) => {
        const taskGet = items.find(item => item.type === "mcpToolCall" && item.tool === "thread_state"
          && JSON.stringify(item.arguments).includes(JSON.stringify(SCENARIO_READ.names)));
        assert.ok(taskGet?.type === "mcpToolCall" && taskGet.status === "completed", "Antigravity must complete a WB thread_state read");
        assert.ok(JSON.stringify(taskGet.result).includes(title),
          "Antigravity's MCP thread_state read must resolve the managed WB thread identity");
      },
      // Its models come from agy's own probe session; signed in with an API key, agy reports no account usage.
      verifyCapabilities: async () => {
        assert.ok((await runtime.daemon.models.list("antigravity")).data.some(entry => entry.id === ANTIGRAVITY_MODEL),
          "Antigravity's catalogue must come from the real agy probe");
      },
      verifySteerDelivery: async (id, proof, releasedAt) => {
        const delivered = await runtime.waitForFact<WorkbenchSteerHistoryEntry | undefined>(
          async () => (await runtime.daemon.threads.history.steers({ threadId: id })).data
            .find(entry => entry.status === "sent" && JSON.stringify(entry.input).includes(proof)),
          Boolean, scenarioSignal);
        assert.ok(delivered?.resolvedAt && delivered.resolvedAt >= releasedAt,
          "An Antigravity steer must stay pending until agy's next step reads it after the held tool");
      },
    },
  };
  await withCleanup(async () => {
    try {
      if (provider === "codex" && fakeModel) {
        assert.ok(codexGate);
        fakeModel.enqueue([
          fakeCodexTool("shell", { command: "node .workbench/transcript-gate.mjs", timeout_ms: SCENARIO_HOLD_TIMEOUT_MS }, prefixProof),
          { tool: { nameSuffix: "thread_state", arguments: SCENARIO_READ } },
          { tool: { nameSuffix: "thread_state", arguments: SCENARIO_COMPLETION } },
          { text: `${title} ${prefixProof}` },
        ]);
      }
      assert.ok(journeyGate);
      const { agentPath, harness, model, reasoningEffort, serviceTier, contextWindowTokens } = profile;
      const selection: WorkbenchComposerProfileTargetSelection = {
        kind: "profile", profileId: profile.id,
        settings: { agentPath, harness, model, reasoningEffort, serviceTier, contextWindowTokens },
      };
      await runtime.projectThreads(project.id);
      if (provider === "codex" && mode === "fake") {
        const available = (await runtime.daemon.models.list("codex")).data.map(entry => entry.id);
        assert.ok(available.includes(profile.model), `Fake Codex model ${profile.model} is not in the clone catalog: ${available.join(", ")}`);
      }
      const shellProofFile = `${PROVIDER_SHELL_PROOF_FILE}-${provider}`;
      const journey = createProviderBoundaryJourney(provider, providerRegistry[provider].tools, journeyGate.command, shellProofFile, runtime.project);
      if (provider !== "codex" && fakeModel) {
        const actions = journey.fake.active(prefixProof, activeProof, steerProof, liveProof);
        // agy keeps Google's prompt: Workbench appends its tool mechanics and workflow, never its base prompt or an agent definition.
        const systemText = {
          required: ["## Workbench Tools", "Active Workbench workflows:"],
          forbidden: ["<agent_definition>", "You are a collaborator working with the user"],
        };
        fakeModel.enqueue(provider === "antigravity"
          ? actions.map((action, index) => index === 0 ? { ...action, systemText } : action) : actions);
      }
      threadId = await runtime.launchDraft(project.id, selection,
        providerRegistry[provider].initialPrompt ?? journey.active(prefixProof, activeProof));
      const { thread } = await runtime.daemon.threads.page({ threadId, cursor: null });
      console.log(`[${provider} live] WB thread and native session created at ${new Date().toISOString()}`);
      assert.equal(thread.harness, provider);
      assert.match(threadId, /^[0-9a-f-]{36}$/iu);
      assert.equal(path.resolve(thread.cwd), runtime.project);
      const firstTurn = thread.turns.at(-1);
      assert.ok(firstTurn, "App draft launch must admit the first provider turn");
      const owner = new ProviderThreadJourney(runtime, provider, project.id, threadId,
        fakeModel ? AbortSignal.any([scenarioSignal, fakeModel.failed]) : scenarioSignal);
      // Live journey markers, so a step that stalls until the runner budget is identifiable from the output.
      const step = (label: string) => runtime.markPhase(`${provider}: ${label}`);
      const subscribe = () => owner.subscribe();
      const waitForFact = <T>(read: () => Promise<T>, ready: (value: T) => boolean) =>
        owner.waitForFact(read, ready);
      const durable = () => owner.durable();
      const waitHeldTool = (id: string, proof: string) => owner.waitHeldTool(id, proof);
      const steerText = journey.steer(steerProof) + (attachmentInput.length ? "\ncompare #[attach:2] with #[attach:1]" : "");
      const steerIntoActiveTurn = async (id: string) => {
        await waitHeldTool(id, activeProof);
        if (attachmentInput.length) fakeModel!.expectNextClaudeImages(steerProof, attachmentData);
        const clientMessageId = randomUUID();
        const result = await runtime.daemon.threads.message({
          threadId: threadId!, clientMessageId, intent: "steer", expectedTurnId: id,
          input: [{ type: "text", text: steerText, text_elements: [] }, ...attachmentInput],
        });
        assert.deepEqual(result, { kind: "queued" }, "a steer is held the moment it arrives, before any routing");
        // Routing hands that one hold to the provider's steer: never a second copy, never left admission-owned.
        await waitForFact(async () => (await runtime.daemon.threads.history.steers({ threadId: threadId! })).data
          .filter(entry => entry.clientUserMessageId === clientMessageId),
        entries => entries.length === 1 && !entries[0]!.entryKey.startsWith("admission:") && entries[0]!.turnId === id);
        assert.ok(journeyGate);
        const releasedAt = Date.now();
        await journeyGate.release(activeProof);
        await providerRegistry[provider].verifySteerDelivery?.(threadId!, steerProof, releasedAt);
        return id;
      };
      if (provider !== "codex") await subscribe();
      let activeTurn = provider !== "codex" ? await steerIntoActiveTurn(firstTurn.id) : null;
      await runtime.daemon.threads.title({ threadId, title });

      const database = new Database(path.join(runtime.dataRootPath, "daemon", "workbench.sqlite3"), {
        readonly: true,
      });
      try {
        providerRegistry[provider].verifyBinding?.(database, project.id, threadId);
        const binding = database.prepare(`
          SELECT native_thread_id FROM thread_turns WHERE thread_id = ? AND harness_id = ?
          UNION SELECT native_thread_id FROM workbench_pending_import_threads WHERE thread_id = ? AND harness_id = ?
        `).get(threadId, provider, threadId, provider) as { native_thread_id: string } | undefined;
        assert.ok(binding, "The WB thread must own its private provider session immediately");
        nativeThreadId = binding.native_thread_id;
        assert.notEqual(nativeThreadId, threadId);
      } finally {
        database.close();
      }

      const [bash] = await new WorkbenchBootstrapCommand().resolve("bash");
      const cliTaskGet = IsolatedWorkbench.command(bash, [
        path.join(runtime.project, "wb"), "thread", "state", ...SCENARIO_READ.names.flatMap(name => ["--name", name]),
      ], runtime.project, {
        ...process.env,
        WORKBENCH_DATA_ROOT: runtime.dataRootPath,
        WORKBENCH_HARNESS: provider,
        WORKBENCH_ORIGIN: runtime.origin,
        WORKBENCH_THREAD_ID: threadId,
        ...(provider === "codex" ? { CODEX_THREAD_ID: nativeThreadId } : {}),
      }, t.signal);
      if (provider === "claude") {
        await assert.rejects(cliTaskGet, /Managed claude agents use the wb MCP server/u,
          "Managed Claude threads must be redirected from the CLI to the wb MCP server");
      } else {
        assert.ok((await cliTaskGet).includes(title), "CLI must resolve the managed WB thread identity");
      }
      const verifyFirstTurnReopened = await providerRegistry[provider].verifyFirstTurn?.(thread, threadId, title);
      await providerRegistry[provider].verifyCapabilities?.();

      await fs.writeFile(path.join(runtime.project, PROVIDER_SEARCH_PROOF_FILE), PROVIDER_SEARCH_PROOF);
      if (provider === "codex") await subscribe();
      const submit = (text: string, intent: "newTurn" | "continue" = "continue") => owner.submit(text, intent);
      const waitTurn = (id: string, status: "completed" | "interrupted" = "completed") => owner.waitTurn(id, status);
      const readRetainedQuestions = () => owner.readRetainedQuestions();
      const pending = (id: string) => owner.pending(id);
      const answer = (
        question: Awaited<ReturnType<typeof pending>>, id: string, proof: string, supplementalInput?: string,
      ) => owner.answer(question, id, proof, supplementalInput);

      if (provider === "codex") {
        if (fakeModel) fakeModel.enqueue(journey.fake.active(prefixProof, activeProof, steerProof, liveProof));
        activeTurn = await steerIntoActiveTurn(await submit(journey.active(prefixProof, activeProof)));
      }
      assert.ok(activeTurn);
      const liveQuestion = await pending("live-answer");
      assert.equal(liveQuestion.turnId, activeTurn);
      const activeProjection = await durable();
      assert.ok(JSON.stringify(activeProjection).includes(prefixProof), "Managed instructions must reach the provider");
      assert.ok(JSON.stringify(activeProjection).includes(steerProof), "The provider must receive the active steer");
      const activeItems = activeProjection.turns.find(turn => turn.id === activeTurn)?.items ?? [];
      const gateIndex = activeItems.findIndex(item =>
        ["commandExecution", "mcpToolCall", "dynamicToolCall"].includes(item.type)
        && JSON.stringify(item).includes(activeProof));
      const steerIndex = activeItems.findIndex(item => item.type === "userMessage"
        && item.content.some(content => content.type === "text" && content.text.includes(steerProof)));
      assert.ok(gateIndex >= 0 && steerIndex > gateIndex, "Delivered steer must follow the held tool");
      if (attachmentInput.length) {
        const delivered = activeItems[steerIndex];
        assert.ok(delivered?.type === "userMessage");
        assert.deepEqual(delivered.content.filter(part => part.type === "text").map(part => part.text), [steerText],
          "Provider attachment labels must not become canonical user text");
        assert.equal(delivered.content.filter(part => part.type === "image").length, attachmentInput.length);
      }
      // Admitted at once, then delivered to the live waiter: its history entry stays on the active turn.
      assert.equal((await answer(liveQuestion, "live-answer", liveProof)).route, "admitted");
      const heldQuestion = await pending("held-answer");
      assert.equal(heldQuestion.turnId, activeTurn);
      assert.ok(JSON.stringify(await durable()).includes(liveProof));
      const liveHistory = await runtime.daemon.threads.history.questionnaires({ threadId });
      assert.ok(liveHistory.data.some(entry => entry.requestKey === liveQuestion.requestKey
        && entry.turnId === activeTurn && entry.response.answers["live-answer"]?.answers.includes(liveProof)));
      await runtime.daemon.threads.interrupt({ threadId, requestKey: heldQuestion.requestKey });
      await waitTurn(activeTurn, "interrupted");
      fakeModel?.forgetInterruptedTool();
      assert.ok((await readRetainedQuestions()).some(question => question.requestKey === heldQuestion.requestKey));

      step("waiting for first cold reopen");
      await coordinator.reopen(0);
      step("verifying reopened first turn");
      await verifyFirstTurnReopened?.();
      await runtime.projectThreads(project.id);
      await subscribe();
      step("waiting for the retained held question");
      const retainedQuestions = await waitForFact(
        readRetainedQuestions,
        value => value.some(question => question.request.questions.some(entry => entry.id === "held-answer")),
      );
      const retainedQuestion = retainedQuestions.find(question =>
        question.request.questions.some(entry => entry.id === "held-answer"))!;
      const heldProof = passphrase();
      if (fakeModel) fakeModel.enqueue(journey.fake.held(prefixProof, heldProof));
      // Antigravity takes no injected context, so only the answer itself reaches it.
      if (fakeModel && provider === "antigravity") fakeModel.expectNextConversationText("<wb:questionnaire-response>");
      else if (fakeModel && provider !== "codex") {
        fakeModel.expectNextConversationText(WORKBENCH_THREAD_WORKING_STATUS_MESSAGE, "<wb:questionnaire-response>");
      }
      // From the continuation through the stopped turn, hidden context, new skills and activated skill bodies must never change the cached prefix.
      fakeModel?.holdSystemPrompt();
      step("answering the retained held question");
      assert.equal((await answer(
        retainedQuestion,
        "held-answer",
        heldProof,
        journey.heldContinuation(prefixProof),
      )).route, "admitted");
      const heldHistory = await runtime.daemon.threads.history.questionnaires({ threadId });
      const heldEntry = heldHistory.data.find(entry => entry.requestKey === heldQuestion.requestKey);
      assert.ok(heldEntry && heldEntry.turnId !== activeTurn
        && heldEntry.response.answers["held-answer"]?.answers.includes(heldProof));
      step("waiting for the continued turn's dismiss question");
      const dismissQuestion = await pending("dismiss-preserved");
      const continuedProjection = await durable();
      assert.ok(JSON.stringify(continuedProjection).includes(heldProof));
      const continuedTurnId = dismissQuestion.turnId;
      assert.ok(continuedTurnId, "The retained question must identify its owning turn");
      assert.equal(continuedTurnId, heldEntry.turnId);
      step("snoozing the dismiss question");
      await runtime.daemon.threads.interrupt({ threadId, requestKey: dismissQuestion.requestKey });
      const beforeDismiss = await waitTurn(continuedTurnId, "interrupted");
      step("dismissing the preserved question");
      fakeModel?.forgetInterruptedTool();
      await runtime.daemon.threads.stop({ threadId, intent: "stop", requestKey: dismissQuestion.requestKey });
      await waitForFact(durable, value => value.turns.every(turn => turn.status !== "inProgress"));
      await waitForFact(readRetainedQuestions, questions =>
        !questions.some(question => question.requestKey === dismissQuestion.requestKey));
      assert.deepEqual((await durable()).turns.map(turn => ({ id: turn.id, status: turn.status })),
        beforeDismiss.turns.map(turn => ({ id: turn.id, status: turn.status })),
        "Dismissing a preserved question must not create or interrupt a turn");
      // A retained question keeps the thread waiting on user input, so the provider can only report idle once it's dismissed.
      step("waiting for the provider to settle the snoozed turn");
      await owner.waitProviderIdle();

      step("running the stopped turn with new project skills, one activated");
      const writeSkill = async (name: string, body: string) => {
        const file = path.join(runtime.project, ".agents.local", "skills", name, "SKILL.md");
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, `---\nname: ${name}\ndescription: Scenario proof skill.\n---\n\n${body}\n`);
        return file;
      };
      const skillName = `scenario-proof-${provider}`;
      const skillProof = `skill-body-${randomUUID()}`;
      const skillPath = await writeSkill(skillName, skillProof);
      const listedSkillName = `scenario-listed-${provider}`;
      await writeSkill(listedSkillName, "Listed only.");
      if (fakeModel) fakeModel.enqueue(journey.fake.stop(stopProof));
      const stopText = journey.stop(stopProof);
      // Antigravity reads no injected skill context; the activated skill reaches it as its `/name` line.
      if (provider === "antigravity") fakeModel?.expectNextConversationText(`/${skillName}`);
      else fakeModel?.expectNextConversationText(skillProof, "<wb:skills-changed>", listedSkillName);
      if (attachmentInput.length) fakeModel!.expectNextClaudeImages(stopProof, attachmentData);
      const stopMessageId = randomUUID();
      const admitted = await runtime.daemon.threads.message({
        threadId, clientMessageId: stopMessageId, intent: "continue",
        input: [
          { type: "text", text: stopText, text_elements: [] },
          { type: "skill", name: skillName, path: skillPath },
          ...attachmentInput,
        ],
        context: { workflowIds: [] },
      });
      assert.equal(admitted.kind, "queued");
      const stoppedTurn = await owner.turnCarrying(stopMessageId);
      await waitHeldTool(stoppedTurn, stopProof);
      if (attachmentInput.length) {
        const userMessage = (await durable()).turns.find(turn => turn.id === stoppedTurn)?.items.find(item => item.type === "userMessage");
        assert.ok(userMessage?.type === "userMessage");
        assert.deepEqual(userMessage.content.filter(part => part.type === "text").map(part => part.text), [stopText]);
        assert.equal(userMessage.content.filter(part => part.type === "image").length, attachmentInput.length);
      }
      await runtime.daemon.threads.stop({ threadId, intent: "stop", turnId: stoppedTurn });
      await journeyGate.release(stopProof);
      await waitTurn(stoppedTurn, "interrupted");
      fakeModel?.forgetInterruptedTool();
      fakeModel?.releaseSystemPrompt();
      step("waiting for second cold reopen");
      await coordinator.reopen(1);
      step("compacting between turns");
      await runtime.projectThreads(project.id);
      await subscribe();
      const beforeCompact = await durable();
      const knownCompactions = new Set(beforeCompact.turns.flatMap(turn => turn.items)
        .filter(item => item.type === "contextCompaction").map(item => item.id));
      const visibleUserMessages = (value: typeof beforeCompact) => value.turns.flatMap(turn => turn.items)
        .filter(item => item.type === "userMessage" && !isWorkbenchThreadRecoveryInput(item.content));
      /** The next compaction the thread records, once it completes with its handoff. */
      const waitCompaction = async () => {
        let found: Extract<ProjectedItems[number], { type: "contextCompaction" }> | undefined;
        await waitForFact(durable, value => {
          found = value.turns.flatMap(turn => turn.items).find((item): item is NonNullable<typeof found> =>
            item.type === "contextCompaction" && !knownCompactions.has(item.id));
          assert.notEqual(found?.status, "failed", "Compaction must not fail");
          return found?.status === "completed" && value.turns.every(turn => turn.status !== "inProgress");
        });
        assert.ok(found, "A compaction must have completed");
        if (nativeCompaction) {
          assert.equal(found.inPlace?.harness, provider, "The provider's own compaction must be recorded in place");
          assert.ok(!found.handoff, "An in-place compaction builds no handoff");
        } else assert.ok(found.handoff, "A completed compaction must carry the handoff its fresh session receives");
        knownCompactions.add(found.id);
        // Completion is recorded first; messages wait in the compaction queue until the thread is on its fresh session.
        await runtime.waitForFact(async () => (await runtime.threadSummary(threadId!, scenarioSignal))?.summary.facts.compacting ?? false,
          compacting => !compacting, scenarioSignal);
        return found;
      };
      const manualNote = `manual-handoff-${randomUUID()}`;
      if (fakeModel) {
        // A provider compacting its own session needs no warm cache, so the cold route is the same `/compact`.
        if (coldCompaction && !nativeCompaction) {
          // The changed prefix made the cache cold: the hidden turn opens the fresh session with the Workbench-built handoff.
          fakeModel.expectNextConversationText("<wb:compaction-recovery>");
          fakeModel.enqueue(journey.fake.recovery());
        } else fakeModel.enqueue(journey.fake.compaction(manualNote));
      }
      console.log(`[${provider} live] requesting ${coldCompaction ? "cold" : "warm"} compaction`);
      await runtime.daemon.threads.compact({ threadId });
      const manual = await waitCompaction();
      if (nativeCompaction) {
        // The summary replaced agy's history, so the next request carries it.
        fakeModel?.expectNextConversationText(manualNote);
      } else if (coldCompaction) {
        assert.ok(isRecoveredCompactionHandoff(manual.handoff!.text), "A cold cache must recover instead of writing a handoff");
        const recoveryTurn = (await durable()).turns.find(turn => turn.items.some(item => item.id === manual.id));
        assert.match(JSON.stringify(recoveryTurn?.items ?? []), /transcript_(?:read|search|show)/u, "Recovery must read the transcript");
      } else if (fakeModel) assert.ok(manual.handoff?.text.includes(manualNote), "The agent's note must reach the handoff");
      assert.deepEqual(visibleUserMessages(await durable()), visibleUserMessages(beforeCompact),
        "Compaction must not show a user message");
      console.log(`[${provider} live] compaction recorded at ${new Date().toISOString()}`);
      // A leftover scripted response would answer the next turn's first request instead of its own script.
      assert.equal(fakeModel?.queuedActions ?? 0, 0, "Compaction must consume exactly its scripted work");

      step(nativeCompaction ? "compacting itself at a full context" : "compacting inside a live turn");
      // The compaction turn ends in the transcript before its provider lets go of it.
      await owner.waitProviderIdle();
      const liveNote = `live-handoff-${randomUUID()}`;
      if (nativeCompaction) {
        // Workbench never forces a provider that compacts itself: the turn runs on through the provider's own compaction.
        if (fakeModel) fakeModel.enqueue(journey.fake.selfCompaction(liveNote));
        const selfCompactionTurn = await submit(journey.selfCompaction());
        const compacted = await waitTurn(selfCompactionTurn);
        // agy reports no compaction event; its collapsed context usage is the one sign, recorded as its own in-place compaction.
        const selfCompactions = compacted.turns.flatMap(turn => turn.items)
          .filter(item => item.type === "contextCompaction" && !knownCompactions.has(item.id));
        assert.deepEqual(selfCompactions.map(item => item.type === "contextCompaction" ? item.inPlace?.harness : null), [provider],
          "The provider's own compaction must show once, recorded in place, and Workbench must not compact it");
        assert.equal(compacted.turns.at(-1)?.id, selfCompactionTurn, "Workbench must start no turn of its own around it");
      } else {
        // The fresh session's first input carries the handoff.
        if (fakeModel) {
          fakeModel.expectNextConversationText(coldCompaction ? "<wb:compaction-recovery>" : manualNote);
          fakeModel.enqueue(journey.fake.liveCompaction(liveNote));
        }
        const liveCompactionTurn = await submit(journey.liveCompaction(liveNote));
        const live = await waitCompaction();
        if (fakeModel) assert.ok(live.handoff?.text.includes(liveNote), "The live compaction's note must reach its handoff");
        // compaction_finish ends the agent's turn; Workbench must carry the work on in a hidden turn on the fresh session.
        await waitForFact(durable, value => {
          const after = value.turns.slice(value.turns.findIndex(turn => turn.id === liveCompactionTurn) + 1);
          return after.some(turn => turn.status === "completed") && after.every(turn => turn.status !== "inProgress");
        });
      }
      assert.equal(fakeModel?.queuedActions ?? 0, 0, "The live compaction and its continuation must consume exactly their scripted work");
      await owner.waitProviderIdle();

      const finalProof = passphrase();
      fakeModel?.expectNextConversationText(liveNote);
      if (fakeModel) fakeModel.enqueue(journey.fake.final(prefixProof, finalProof, title, completionProof));
      const finalTurn = await submit(journey.final(prefixProof, finalProof, completionProof));
      console.log(`[${provider} live] final turn admitted at ${new Date().toISOString()}`);
      if (provider !== "codex") {
        const approval = await pending("decision");
        assert.equal(approval.turnId, finalTurn);
        assert.ok(approval.request.approval?.command?.command.includes(`${shellProofFile}-approved`),
          "The approval must carry the exact command for the rich command display");
        assert.ok(approval.itemId, "The approval must name the tool item it gates");
        assert.equal((await answer(approval, "decision", "Allow once")).route, "live");
        console.log(`[${provider} live] outside-sandbox approval answered at ${new Date().toISOString()}`);
      }
      await waitHeldTool(finalTurn, completionProof);
      const pendingCompletion = await runtime.threadSummary(threadId, scenarioSignal);
      assert.equal(pendingCompletion?.summary.row.lifecycle.kind, "working",
        "Agent completion must not end the app's active lifecycle before its turn ends");
      assert.ok(pendingCompletion?.summary.row.lifecycle.kind === "working");
      assert.equal(pendingCompletion.summary.row.lifecycle.agent.agentStatus, "completed");
      await journeyGate.release(completionProof);
      durableProjection = { success: true, data: await waitTurn(finalTurn) };
      console.log(`[${provider} live] final turn completed`);
      assert.equal(fakeModel?.queuedActions ?? 0, 0, "The final turn must consume its whole script, including hinted continuations");
      const finalItems = durableProjection.data.turns.find(turn => turn.id === finalTurn)?.items ?? [];
      if (provider !== "codex") {
        const approvedShell = finalItems.find(item => item.type === "mcpToolCall"
          && JSON.stringify(item).includes(`${shellProofFile}-approved`));
        assert.ok(approvedShell?.type === "mcpToolCall", "Approved shell call must appear in the canonical transcript");
        assert.equal(approvedShell.status, "completed", JSON.stringify(approvedShell).slice(0, 1500));
        const outcomes = (await runtime.daemon.threads.history.approvals({ threadId })).data;
        assert.deepEqual(outcomes.filter(entry => entry.itemId === approvedShell.id).map(entry => entry.outcome), ["approved"],
          "The approval outcome must be recorded on the shell call it gated");
      }
      assert.ok(JSON.stringify(finalItems).includes(finalProof));
      assert.ok(JSON.stringify(finalItems).includes(prefixProof));
      assert.ok(JSON.stringify(finalItems).includes(title));
      providerRegistry[provider].verifySearch(finalItems);
      providerRegistry[provider].verifyTaskIdentity?.(finalItems, title);
      if (provider === "antigravity") {
        const steps = finalItems.flatMap(item => item.type === "dynamicToolCall" ? [readAgentSteps(item)] : [])
          .find(args => args !== null);
        assert.deepEqual(steps && { steps: steps.steps, linked: Object.keys(steps.changedAt).sort() }, {
          steps: PROVIDER_STEPS_PROOF.map((step, index) => ({ title: step.title, status: index ? "inProgress" : "completed" })),
          linked: PROVIDER_STEPS_PROOF.map(step => step.title).sort(),
        }, `agy's update_steps must record as a steps update: ${JSON.stringify(finalItems.filter(item => item.type === "dynamicToolCall")).slice(0, 1500)}`);
        const native = (tool: string) => finalItems.find(item => item.type === "dynamicToolCall" && item.namespace === "antigravity" && item.tool === tool);
        const nativeItems = JSON.stringify(finalItems.filter(item => item.type === "dynamicToolCall")).slice(0, 3000);
        const read = native("read_file");
        assert.ok(read?.type === "dynamicToolCall" && read.status === "completed"
          && JSON.stringify(read.arguments).includes(PROVIDER_SEARCH_PROOF_FILE), `agy's read_file must record under its own name: ${nativeItems}`);
        const writeOf = (file: string) => finalItems.find(item => item.type === "dynamicToolCall" && item.namespace === "antigravity"
          && item.tool === "write_file" && JSON.stringify(item.arguments).includes(path.basename(file)));
        // The claim check allows a gitignored path, so Workbench allows agy's write without putting it to the user.
        const allowed = writeOf(PROVIDER_NATIVE_ALLOWED_WRITE_FILE);
        assert.ok(allowed?.type === "dynamicToolCall" && allowed.status === "completed", `agy's allowed write_file must complete: ${nativeItems}`);
        assert.equal(await fs.readFile(path.join(runtime.project, PROVIDER_NATIVE_ALLOWED_WRITE_FILE), "utf8"), PROVIDER_SEARCH_PROOF);
        // The thread claims nothing, so Workbench refuses agy's write without putting it to the user.
        const write = writeOf(PROVIDER_NATIVE_WRITE_FILE);
        assert.ok(write?.type === "dynamicToolCall" && write.status === "failed", `agy's unclaimed write_file must fail: ${nativeItems}`);
        assert.equal(readNativeFileChangeMetadata(write.metadata).workbenchFailureKind, "unclaimed", `the refusal must read as unclaimed: ${nativeItems}`);
        await assert.rejects(fs.access(path.join(runtime.project, PROVIDER_NATIVE_WRITE_FILE)), "the refused write must not land");
        const asked = (await runtime.daemon.threads.history.approvals({ threadId })).data;
        assert.equal(asked.filter(entry => entry.turnId === finalTurn).length, 1, `only the shell approval may reach the user: ${JSON.stringify(asked).slice(0, 1500)}`);
      }
      const finalPage = await runtime.daemon.threads.page({ threadId, cursor: null });
      assert.equal(finalPage.thread.model, profile.model);
      assert.equal(finalPage.thread.reasoningEffort, profile.reasoningEffort);
      assert.equal(await fs.readFile(path.join(runtime.project, shellProofFile), "utf8"), finalProof);
      if (provider !== "codex") {
        assert.equal(await fs.readFile(path.join(runtime.project, `${shellProofFile}-approved`), "utf8"), finalProof);
      }
      // The transcript settles the turn before the provider's completion observation reaches thread state.
      const settledThreadId = threadId;
      assert.ok(settledThreadId);
      await waitForFact(() => runtime.threadSummary(settledThreadId, scenarioSignal),
        summary => summary?.summary.row.lifecycle.kind !== "working");
      const lifecycle = new Database(path.join(runtime.dataRootPath, "daemon", "workbench.sqlite3"), {
        readonly: true,
      });
      try {
        assert.deepEqual(lifecycle.prepare(`
          SELECT lifecycle_kind, reason, agent_status
          FROM workbench_thread_lifecycle
          WHERE thread_id = ?
        `).get(threadId), {
          lifecycle_kind: "completed",
          reason: "agentCompleted",
          agent_status: "completed",
        });
      } finally {
        lifecycle.close();
      }
      assert.ok([...owner.liveText.values()].some(update => update.text.includes(prefixProof)),
        "The provider text stream must reach the shared live projection");
      await owner.unsubscribe();

      step("waiting for third cold reopen");
      await coordinator.reopen(2);
      step("verifying the final reopened state");
      const reopened = await runtime.transcripts.read({ threadId, turnLimit: 20 });
      assert.ok(reopened, "The transcript must survive a cold WB reopen");
      const reopenedProjection = projectWorkbenchTranscript(reopened);
      assert.ok(reopenedProjection.success && durableProjection.success);
      assert.deepEqual(reopenedProjection.data.turns, durableProjection.data.turns);

      // agy offers no session delete, so its session stays with agy.
      if (provider !== "antigravity") {
        await runtime.daemon.threads.deleteProvider({ threadId });
        const currentNativeThreadId = reopened.turns.at(-1)?.native_thread_id;
        assert.ok(currentNativeThreadId);
        await providerRegistry[provider].verifyNativeDeletion?.(currentNativeThreadId);
      }
      nativeSessionDeleted = true;
      const retained = await runtime.transcripts.read({ threadId, turnLimit: 20 });
      assert.ok(retained, "Deleting provider state must retain isolated WB transcript history");
      await providerRegistry[provider].verifyLegacyFiles?.();
      if (provider === "codex" && fakeModel) {
        step("editing a machine file through a daemon-project arc");
        await verifyCodexMachineArcs({ runtime, profile, fakeModel, signal: scenarioSignal });
      }
      if (provider === "opencode") {
        await verifyOpenCodeSteerCuts({ runtime, projectId: project.id, profile, fakeModel, signal: scenarioSignal });
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("Provider journey failed.");
      coordinator.fail(failure);
      groupAbort.abort(failure);
      console.error(`${provider} thread scenario failed`, error, "\nfake model failure\n", fakeModel?.lastFailure,
        "\napp tail\n", runtime.appOutput.slice(-1500),
        "\ndaemon tail\n", runtime.output.slice(-1500));
      throw error;
    }
  }, async () => {
    const removeNativeSession = async () => {
      if (!threadId || nativeSessionDeleted) return;
      const cleanup = AbortSignal.timeout(45_000);
      const current = await runtime.request<ThreadPayload>("thread/metadata/read", { threadId }, {}, cleanup);
      assert.equal(current.id, threadId);
      assert.equal(path.resolve(current.cwd), runtime.project);
      await runtime.request("thread/stop", { threadId, intent: "stop" }, {}, cleanup);
      let retained;
      for (;;) {
        const offset = runtime.events.length;
        retained = await runtime.transcripts.read({ threadId, turnLimit: 20 });
        if (!retained?.turns.some(turn => turn.state === "inProgress")) break;
        await runtime.until(() => runtime.events.length > offset, cleanup);
      }
      assert.ok(retained, "Stopped thread must retain its transcript before native deletion");
      if (provider === "antigravity") return;
      const before = projectWorkbenchTranscript(retained);
      assert.ok(before.success);
      await runtime.request("thread/provider/delete", { threadId }, {}, cleanup);
      const afterSnapshot = await runtime.transcripts.read({ threadId, turnLimit: 20 });
      assert.ok(afterSnapshot, "Provider deletion must retain WB transcript history");
      const after = projectWorkbenchTranscript(afterSnapshot);
      assert.ok(after.success);
      assert.equal(after.data.thread.id, before.data.thread.id);
      for (const turn of before.data.turns) {
        const preserved: (typeof after.data.turns)[number] | undefined = after.data.turns.find(candidate => candidate.id === turn.id);
        assert.ok(preserved, "Provider deletion must retain each earlier WB turn");
        assert.equal(preserved.status, turn.status);
        assert.deepEqual(preserved.items, turn.items);
      }
    };
    if (provider === "codex" && codexGate) await fs.writeFile(codexGate.release, "");
    if (journeyGate) {
      await Promise.all([activeProof, stopProof, completionProof].map(proof => journeyGate!.release(proof)));
    }
    await removeNativeSession();
  }, "Provider journey and native cleanup failed.");
  };

  const runs: Promise<void>[] = [];
  let failed = false;
  try {
    if (selectedSelection.codex) codexGate = await prepareCodexFixture(runtime);
    journeyGate = await prepareJourneyGate(runtime);
    await runtime.start(activeProfiles, prefixProof);
    checkpoints = new SharedRuntimeCheckpoints(runtime, activeProfiles, prefixProof, selectedProviders.length, phase => {
      if (coldCompaction && phase === 1) runtime.reviseInstructions("cold compaction");
    });
    console.log(`[thread live] isolated runtime started for ${selectedProviders.join(", ")}`);
    // Codex runs from the checkout; the offline clone already holds a copy of the installed Antigravity runtime.
    await runtime.installProviderRuntimes(selectedProviders.filter((provider): provider is "opencode" | "claude" =>
      provider === "opencode" || provider === "claude"));
    await runtime.request("project/discovery-settings/update", { paths: [path.dirname(runtime.project)] });
    const catalog = await runtime.waitForProjects([runtime.project]);
    const found = catalog.find(entry => path.resolve(entry.rootPath) === runtime.project);
    assert.ok(found, "Isolated project must be discoverable");
    project = found;
    if (selectedSelection.codex) {
      runs.push(runProvider("codex"));
    }
    if (selectedSelection.opencode) runs.push(runProvider("opencode"));
    if (selectedSelection.claude) runs.push(runProvider("claude"));
    if (selectedSelection.antigravity) runs.push(runProvider("antigravity"));
    const outcomes = await Promise.allSettled(runs);
    const failures = outcomes.filter(result => result.status === "rejected").map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, "Provider journeys failed.");
    // Scripted models only: every relocation turn is a fixed completion, each provider in its own pair of folders.
    const relocations = await Promise.allSettled(selectedProviders.flatMap(provider => {
      const fakeModel = fakeModels[provider];
      if (!fakeModel) return [];
      const { agentPath, harness, model, reasoningEffort, serviceTier, contextWindowTokens } = profiles[provider]!;
      return [runProviderRelocation({
        runtime, provider, fakeModel, signal: scenarioSignal,
        selection: { kind: "profile", profileId: profiles[provider]!.id,
          settings: { agentPath, harness, model, reasoningEffort, serviceTier, contextWindowTokens } },
      })];
    }));
    const relocationFailures = relocations.filter(result => result.status === "rejected").map(result => result.reason);
    if (relocationFailures.length) throw new AggregateError(relocationFailures, "Provider relocations failed.");
    // Scripted models only, one at a time around the ring, so each provider's script stays in order.
    const switchable = selectedProviders.filter(provider => fakeModels[provider]);
    const side = (provider: Provider) => {
      const { agentPath, harness, model, reasoningEffort, serviceTier, contextWindowTokens } = profiles[provider]!;
      return {
        provider, fakeModel: fakeModels[provider]!,
        selection: { kind: "profile" as const, profileId: profiles[provider]!.id,
          settings: { agentPath, harness, model, reasoningEffort, serviceTier, contextWindowTokens } },
      };
    };
    if (switchable.length > 1) {
      for (const [index, provider] of switchable.entries()) {
        await runProviderSwitch({
          runtime, projectId: project.id, signal: scenarioSignal,
          from: side(provider), to: side(switchable[(index + 1) % switchable.length]!),
        });
      }
    }
  } catch (error) {
    failed = true;
    const failure = error instanceof Error ? error : new Error("Shared provider scenario failed.");
    groupAbort.abort(failure);
    checkpoints?.fail(failure);
    await Promise.allSettled(runs);
    throw error;
  } finally {
    // Every attempt was denied; the list shows what agy tried to reach beyond the fake model.
    if (egress) console.log(`[antigravity] denied egress attempts: ${JSON.stringify(egress.attempts)}`);
    try { await runtime.close({ preserveDiagnostics: failed }); }
    finally { await closeServers(); }
  }
});
