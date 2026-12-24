/*
 * No exports. Two isolated installations with fake Codex models; installation A's app also reaches installation B's daemon,
 * standing in for a tailnet. Threads on A and B network only through that app relay and B's own grants; a parent forwards a
 * child across daemons and still settles it once done; a forwarded child's block reaches its parent quietly and the user promotes
 * it from the parent's app, ending the parent's record; taking back a forwarded child on B moves the child it made to its
 * parent on A once the parent confirms; a thread mirrored into B's folder holds its
 * claim there against B's threads and runs its shell there until it stops.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { WorkbenchComposerProfile, WorkbenchComposerProfileTargetSelection, WorkbenchUserInputRequest } from "../../shared/types";
import { WorkspaceThreadActionResultSchema } from "../../shared/workbench/workspace/workspace-commands";
import IsolatedWorkbench from "./IsolatedWorkbench";
import FakeThreadModelServer, { type FakeThreadAction } from "./FakeThreadModelServer";
import ProviderThreadJourney from "./ProviderThreadJourney";
import { fakeCodexTool, SCENARIO_COMPLETION, SCENARIO_NAMES, SCENARIO_SUBAGENT_COMPLETION, SCENARIO_TITLE } from "./provider-boundary-journey";

const STALL_MS = 120_000;
const TOP_LEVEL = { names: SCENARIO_NAMES, ...SCENARIO_TITLE };

/** The kind of remote target a network prompt names, or null when it is not a network prompt. */
function networkTargetKind(request: WorkbenchUserInputRequest) {
  return request.permission?.kind === "network" ? request.permission.target.kind : null;
}

/** The installed Codex model cache names a model the fake endpoint answers for. */
async function codexProfile(): Promise<WorkbenchComposerProfile> {
  const cache = JSON.parse(await fs.readFile(
    path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "models_cache.json"), "utf8",
  )) as { models?: Array<{ slug?: unknown; visibility?: unknown; supported_reasoning_levels?: Array<{ effort?: unknown }> }> };
  const model = cache.models?.find(entry => typeof entry.slug === "string" && entry.visibility === "list"
    && entry.supported_reasoning_levels?.some(level => level.effort === "low"))?.slug;
  assert.ok(typeof model === "string", "The installed Codex model cache must list a model supporting low effort");
  const now = Date.now();
  return {
    id: randomUUID(), name: "codex fake networking", description: "Fake Codex profile for cross-daemon networking.",
    harness: "codex", model, reasoningEffort: "low", serviceTier: null, agentPath: null,
    createdAt: now, updatedAt: now,
  };
}

/**
 * One scripted turn. Its last tool marks the task completed, so its end never wakes an unfinished-turn continuation.
 * `incoming` must be in the message that started it.
 */
function turn({ incoming = [], steps = [], subagent = false, text }: {
  incoming?: readonly string[]; steps?: readonly FakeThreadAction[]; subagent?: boolean; text: string;
}): FakeThreadAction[] {
  const completion = subagent ? SCENARIO_SUBAGENT_COMPLETION : { ...SCENARIO_COMPLETION, ...TOP_LEVEL };
  const [first, ...rest] = [...steps, { tool: { nameSuffix: "thread_state", arguments: completion } }, { text }] as FakeThreadAction[];
  return [incoming.length ? { ...first!, requiredPromptText: incoming } : first!, ...rest];
}

/** What each answered call of `tool` returned, oldest first, read from the thread's durable transcript. */
async function toolResults(journey: ProviderThreadJourney, tool: string) {
  return (await journey.durable()).turns.flatMap(turn => turn.items).flatMap(entry => {
    const { tool: name, result, error } = entry as { tool?: unknown; result?: unknown; error?: unknown };
    return name === tool && (result !== null || error !== null) ? [JSON.stringify({ result, error })] : [];
  });
}

/** What the thread's latest answered call of `tool` returned. */
async function toolResult(journey: ProviderThreadJourney, tool: string) {
  const result = (await toolResults(journey, tool)).at(-1);
  assert.ok(result, `The thread must have called ${tool}`);
  return result;
}

/** A rejected request fails the scenario at once rather than leaving a wait to run out the deadline. */
function throwFakeFailure(fakes: readonly FakeThreadModelServer[]) {
  for (const fake of fakes) if (fake.lastFailure) throw fake.lastFailure;
}

/** Re-reads until `ready`; for facts whose changes reach the scenario through no event it waits on. */
async function poll<T>(read: () => Promise<T>, ready: (value: T) => boolean, signal: AbortSignal, fakes: readonly FakeThreadModelServer[] = []) {
  for (;;) {
    throwFakeFailure(fakes);
    const value = await read();
    if (ready(value)) return value;
    await delay(250, undefined, { signal });
  }
}

/** Every fake consumed its script. */
async function drained(fakes: readonly FakeThreadModelServer[], signal: AbortSignal) {
  for (;;) {
    throwFakeFailure(fakes);
    if (fakes.every(fake => fake.queuedActions === 0)) return;
    await delay(100, undefined, { signal });
  }
}

/**
 * The turn that ended with `finalText` completed and nothing runs after it. Another thread's message may start or steer
 * a turn at any moment, and durable status trails the provider, so the scripted last words mark the end.
 */
async function settled(fakes: readonly FakeThreadModelServer[], journey: ProviderThreadJourney, finalText: string) {
  await journey.waitForFact(() => journey.durable(), projection => {
    throwFakeFailure(fakes);
    return projection.turns.some(turn => turn.status === "completed" && JSON.stringify(turn.items).includes(finalText))
      && projection.turns.every(turn => turn.status !== "inProgress");
  });
  await journey.waitProviderIdle();
}

interface Followed { name: string; runtime: IsolatedWorkbench; projectId: string; threadId: string; journey: ProviderThreadJourney }

/** A tool answer's text: MCP results carry it in content parts. */
function answerText(result: unknown) {
  const parts = (result as { content?: Array<{ text?: unknown }> } | null)?.content;
  return Array.isArray(parts) ? parts.map(part => String(part.text ?? "")).join(" ") : JSON.stringify(result);
}

/**
 * Each followed thread's last two durable turns with prompts and tool answers, since the isolated installations and
 * their transcripts are deleted after a run: a refused call ends one turn and its consequence starts the next.
 */
async function describeThreads(followed: readonly Followed[]) {
  for (const { name, runtime, projectId, threadId } of followed) {
    const journey = new ProviderThreadJourney(runtime, "codex", projectId, threadId, AbortSignal.timeout(30_000));
    try {
      const turns = (await journey.durable()).turns.slice(-2).map(turn => `${turn.status}: ${turn.items.map(item => {
        const { type, tool, text, content, result, error } = item as Record<string, unknown>;
        const said = typeof text === "string" ? text : Array.isArray(content) ? answerText({ content }) : "";
        const answer = result !== undefined || error ? ` -> ${error ? JSON.stringify(error) : answerText(result)}` : "";
        return `${String(type)}${tool ? ` ${String(tool)}` : ""} ${said}${answer}`.replace(/\s+/gu, " ").slice(0, 300);
      }).join("\n    ")}`);
      console.error(`[threads] ${name}\n  ${turns.join("\n  ")}`);
    } catch (error) {
      console.error(`[threads] ${name}: unreadable (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}

/** The thread id the thread's `index`th `subagent_create` returned, once that call has answered. */
async function createdSubagent(journey: ProviderThreadJourney, index: number, signal: AbortSignal, fakes: readonly FakeThreadModelServer[]) {
  const answered = await poll(() => toolResults(journey, "subagent_create"), results => results.length > index, signal, fakes);
  const id = answered[index]!.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u)?.[0];
  assert.ok(id, `subagent_create must return the created thread id: ${answered[index]!.slice(0, 300)}`);
  return id;
}

function selection(profile: WorkbenchComposerProfile): WorkbenchComposerProfileTargetSelection {
  const { agentPath, harness, model, reasoningEffort, serviceTier, contextWindowTokens } = profile;
  return { kind: "profile", profileId: profile.id, settings: { agentPath, harness, model, reasoningEffort, serviceTier, contextWindowTokens } };
}

test("threads on two daemons network only through the app relay and the target's own grants", async t => {
  const source = path.resolve(process.cwd(), "..");
  const profile = await codexProfile();
  const fakeA = await FakeThreadModelServer.start({});
  const fakeB = await FakeThreadModelServer.start({});
  const fakes = [fakeA, fakeB];
  // A scripted step never takes minutes, so a phase where neither fake moves has hung; fail it with diagnostics.
  // Installations keep only the deadline, so a stalled run can still read their transcripts for diagnostics.
  const deadline = AbortSignal.any([t.signal, AbortSignal.timeout(900_000)]);
  const stalled = new AbortController();
  const signal = AbortSignal.any([deadline, stalled.signal]);
  let phase: string | null = null;
  let progress = "";
  let quietSince = Date.now();
  const watchdog = setInterval(() => {
    const now = `${phase}|${fakeA.queuedActions}|${fakeB.queuedActions}`;
    if (now !== progress) [progress, quietSince] = [now, Date.now()];
    else if (phase && Date.now() - quietSince > STALL_MS) stalled.abort(new Error(`Scenario stalled in phase: ${phase}`));
  }, 1_000);
  const runtimes: IsolatedWorkbench[] = [];
  const followed: Followed[] = [];
  let failed = false;
  const follow = async (name: string, runtime: IsolatedWorkbench, projectId: string, threadId: string) => {
    const journey = new ProviderThreadJourney(runtime, "codex", projectId, threadId, signal);
    await journey.subscribe();
    followed.push({ name, runtime, projectId, threadId, journey });
    return journey;
  };
  try {
    const b = await IsolatedWorkbench.create(source, deadline, { codexIdentity: false, codexModelEndpoint: fakeB.baseUrl });
    runtimes.push(b);
    const a = await IsolatedWorkbench.create(source, deadline, { codexIdentity: false, codexModelEndpoint: fakeA.baseUrl });
    runtimes.push(a);
    await b.start([profile], "networking-b");
    a.reachPeers([b.peerDaemon("tower")]);
    await a.start([profile], "networking-a");
    // Each installation's library folder is the one folder pair that forms a single project across both daemons.
    const library = async (runtime: IsolatedWorkbench) => {
      const rootPath = path.join(runtime.root, "library");
      const project = (await runtime.waitForProjects([rootPath])).find(candidate =>
        path.resolve(candidate.rootPath).toLowerCase() === path.resolve(rootPath).toLowerCase());
      assert.ok(project, "Each installation must catalogue its library folder");
      return project;
    };
    const projectA = await library(a);
    const projectB = await library(b);
    // Folder targets resolve within A's logical project, so A's app must have grouped B's folder into it.
    await a.until(() => {
      const locations = a.presentation.snapshot().data?.locations ?? [];
      const logical = (daemonId: string, projectId: string) => locations.find(item =>
        item.target.daemonId === daemonId && item.target.projectId === projectId)?.logicalProjectId;
      const own = logical(a.daemonId, projectA.id);
      return !!own && own === logical(b.daemonId, projectB.id);
    }, AbortSignal.any([signal, AbortSignal.timeout(90_000)]));
    const mark = (name: string) => { phase = name; a.markPhase(name); };

    // U waits on B; T on A asks to message it, which B refuses until the user approves through A's app.
    mark("U starts on B");
    fakeB.enqueue(turn({ text: "U is ready." }));
    const u = await b.launchDraft(projectB.id, selection(profile), "Wait for a message.");
    const uJourney = await follow("U (B)", b, projectB.id, u);
    await drained(fakes, signal);
    await settled(fakes, uJourney, "U is ready.");

    mark("T messages U and needs approval");
    fakeA.enqueue(turn({ steps: [
      { tool: { nameSuffix: "message_agent", arguments: { threadId: u, message: "hello from T", userVisibleSimpleVersion: "Hello." } } },
    ], text: "Sent to U." }));
    const tId = await a.launchDraft(projectA.id, selection(profile), "Message U.");
    const tJourney = await follow("T (A)", a, projectA.id, tId);
    const prompt = await tJourney.pending("decision");
    assert.equal(networkTargetKind(prompt.request), "thread", "The prompt must name the remote thread it reaches");

    mark("approval writes B's grant; U receives T's message marked untrusted and replies without a prompt");
    fakeB.enqueue(turn({ incoming: ["UNTRUSTED", "hello from T"], text: "U read T's message." }));
    await a.workspace.approveNetwork(tId, prompt.requestKey);
    await drained(fakes, signal);
    await settled(fakes, tJourney, "Sent to U.");
    await settled(fakes, uJourney, "U read T's message.");
    // U replies only once both turns ended; a reply racing T's ending turn would steer it instead of starting one.
    fakeB.enqueue(turn({ steps: [
      { tool: { nameSuffix: "message_agent", arguments: { threadId: tId, message: "reply from U", userVisibleSimpleVersion: "Reply." } } },
    ], text: "Replied to T." }));
    fakeA.enqueue(turn({ incoming: ["UNTRUSTED", "reply from U"], text: "T read the reply." }));
    await uJourney.waitTurn(await uJourney.submit("Reply to T."));
    await drained(fakes, signal);
    await settled(fakes, tJourney, "T read the reply.");

    mark("the thread grant covers recall; settling U drops it, so the next recall asks again, and a denial reads nothing");
    fakeA.enqueue(turn({ steps: [fakeCodexTool("thread_recall", { threadId: u })], text: "Read U." }));
    await tJourney.waitTurn(await tJourney.submit("Recall U."));
    const recalled = await toolResult(tJourney, "thread_recall");
    assert.ok(recalled.includes("UNTRUSTED") && recalled.includes("Wait for a message."), "T must read U's history, marked untrusted");
    assert.ok(WorkspaceThreadActionResultSchema.parse(await a.workspace.rpc.requestRaw({
      method: "workspace/thread/action", params: { threadId: u, intent: { kind: "settle" } },
    })).accepted, "U must settle");
    await poll(() => b.threadSummary(u, signal), summary => summary?.summary.row.lifecycle.settled === true, signal, fakes);
    fakeA.enqueue(turn({ steps: [fakeCodexTool("thread_recall", { threadId: u })], text: "Denied as expected." }));
    const again = await tJourney.submit("Recall U again.");
    const retry = await tJourney.pending("decision");
    assert.equal(networkTargetKind(retry.request), "thread");
    assert.equal((await tJourney.answer(retry, "decision", "Deny")).ok, true);
    await tJourney.waitTurn(again);
    await drained(fakes, signal);
    const denied = await toolResult(tJourney, "thread_recall");
    assert.ok(!denied.includes("Thread Recall History"), `A denied recall must read nothing: ${denied.slice(0, 400)}`);

    // A parent cannot end a turn while a child is unsettled, so T orchestrates both children in one turn, waiting in tools
    // while they work. T and its local child Ada share A's fake, each on its own lane.
    mark("a folder grant lets T list B's profiles and create Bea there");
    const tool = (nameSuffix: string, args: Record<string, unknown>): FakeThreadAction => ({ tool: { nameSuffix, arguments: args } });
    // Every settle needs the triage checklist filed since the previous one.
    const triage = (child: string) => tool("thread_state", { proofs: {
      "triage.findings": `${child} reported no findings: its fixture task only proves it ran.`,
    } });
    fakeA.enqueueLane("Message U.", [
      tool("subagent_profiles", { folder: "tower" }),
      tool("subagent_create", {
        folder: "tower", profileId: profile.id, name: "Bea", title: "Remote child", message: "Say done.", userVisibleSimpleVersion: "Say done.",
      }),
      fakeCodexTool("subagent_wait", { names: ["Bea"], yield_ms: 60_000 }),
      tool("subagent_list", {}),
      tool("subagent_create", {
        profileId: profile.id, name: "Ada", title: "Local child", message: "Wait for Bea.", userVisibleSimpleVersion: "Wait for Bea.",
      }),
      tool("message_agent", { name: "Bea", message: "Message Ada.", userVisibleSimpleVersion: "Message Ada." }),
      fakeCodexTool("message_wait", { names: ["Ada"] }),
      fakeCodexTool("subagent_wait", { names: ["Ada"], yield_ms: 60_000 }),
      fakeCodexTool("subagent_wait", { names: ["Bea"], yield_ms: 60_000 }),
      tool("subagent_forward", { names: ["Bea"], forwarded: true }),
      triage("Ada"),
      tool("subagent_settle", { names: ["Ada"] }),
      // A forwarded child is still the parent's to settle once done.
      triage("Bea"),
      tool("subagent_settle", { names: ["Bea"] }),
      ...turn({ text: "Children settled." }),
    ]);
    fakeB.enqueue([
      ...turn({ incoming: ["Say done."], subagent: true, text: "Bea is done." }),
      ...turn({ incoming: ["Message Ada."], steps: [tool("message_agent", { name: "Ada", message: "hi Ada", userVisibleSimpleVersion: "Hi." })],
        subagent: true, text: "Bea messaged Ada." }),
    ]);
    fakeA.enqueueLane("Wait for Bea.", [
      ...turn({ incoming: ["Wait for Bea."], subagent: true, text: "Ada waits." }),
      ...turn({ subagent: true, text: "Ada heard Bea." }),
      ...turn({ steps: [tool("message_agent", { parent: true, message: "Bea reached me.", userVisibleSimpleVersion: "Bea reached me." })],
        subagent: true, text: "Ada told T." }),
    ]);
    const orchestration = await tJourney.submit("Orchestrate children across daemons.");
    const folderPrompt = await tJourney.pending("decision");
    assert.equal(networkTargetKind(folderPrompt.request), "folder", "The prompt must name the folder it reaches");
    await a.workspace.approveNetwork(tId, folderPrompt.requestKey);
    const bea = await createdSubagent(tJourney, 0, signal, fakes);
    assert.ok((await toolResult(tJourney, "subagent_profiles")).includes(profile.name), "T must list B's profiles");

    mark("Bea is networked with A: B's own app sees only her summary, A's app opens her");
    await poll(() => b.threadSummary(bea, signal), summary => !!summary?.summary.facts.networkDaemonIds?.includes(a.daemonId), signal, fakes);
    await assert.rejects(b.transcripts.read({ threadId: bea, turnLimit: 1 }), "B's app must not open a thread networked beyond its reach");
    const beaJourney = await follow("Bea (B, via A's app)", a, projectB.id, bea);
    const listed = await poll(() => toolResults(tJourney, "subagent_list"), results => results.length > 0, signal, fakes);
    assert.ok(listed[0]!.includes("Bea") && listed[0]!.includes("completed"), `T's subagent list must show Bea's lifecycle from B: ${listed[0]!.slice(0, 600)}`);
    const orchestrationTurn = (await tJourney.durable()).turns.find(turn => turn.id === orchestration);
    assert.ok(orchestrationTurn);
    const calls = orchestrationTurn.items.filter(item => item.type === "mcpToolCall"
      && ["subagent_profiles", "subagent_create", "subagent_wait", "subagent_list"].includes(item.tool));
    assert.ok(calls.length >= 3, "The scripted turn must exercise several separate model responses");
    const responses = calls.map(call => {
      const response = orchestrationTurn.itemTimeline.find(entry => entry.itemId === call.id)?.modelResponse;
      assert.ok(response, "Live tool calls must retain their recorded model response through SQLite and app hydration");
      return response;
    });
    assert.equal(new Set(responses).size, calls.length, "Separate scripted model responses must not collapse into one roundtrip");

    mark("a local sibling on A is on Bea's roster, so Bea reaches it by name without any grant");
    const ada = await createdSubagent(tJourney, 1, signal, fakes);
    const adaJourney = await follow("Ada (A)", a, projectA.id, ada);
    await settled(fakes, adaJourney, "Ada heard Bea.");
    assert.match(JSON.stringify(await adaJourney.durable()), /hi Ada[\s\S]*UNTRUSTED|UNTRUSTED[\s\S]*hi Ada/u,
      "Ada must receive Bea's message marked untrusted");

    // T is still waiting for Ada, so Bea is alive and unsettled while a stranger tries her.
    mark("a thread outside the family cannot reach Bea without a grant");
    fakeA.enqueue(turn({ steps: [tool("message_agent", { threadId: bea, message: "forged", userVisibleSimpleVersion: "Forged." })],
      text: "Refused as expected." }));
    const strangerId = await a.launchDraft(projectA.id, selection(profile), "Message Bea.");
    const stranger = await follow("stranger (A)", a, projectA.id, strangerId);
    const strangerPrompt = await stranger.pending("decision");
    assert.equal(networkTargetKind(strangerPrompt.request), "thread", "A stranger needs its own grant to reach Bea");
    assert.equal((await stranger.answer(strangerPrompt, "decision", "Deny")).ok, true);
    await settled(fakes, stranger, "Refused as expected.");
    assert.ok(!JSON.stringify(await beaJourney.durable()).includes("forged"), "Bea must not receive a message from outside its family");

    mark("Ada reports back; T forwards Bea on her own daemon, then settles Ada and Bea before completing");
    await adaJourney.waitTurn(await adaJourney.submit("Tell T."));
    await tJourney.waitTurn(orchestration);
    await drained(fakes, signal);
    const forwarded = await toolResult(tJourney, "subagent_forward");
    assert.match(forwarded, /Forwarded Bea/u, `T must forward Bea across daemons: ${forwarded.slice(0, 400)}`);
    for (const settle of await toolResults(tJourney, "subagent_settle")) {
      assert.ok(!/fail|cannot/iu.test(settle), `T must settle Ada and the forwarded Bea: ${settle.slice(0, 400)}`);
    }
    const beaSettled = await poll(() => b.threadSummary(bea, signal), summary => summary?.summary.row.lifecycle.settled === true, signal, fakes);
    assert.equal(beaSettled?.summary.row.entryKind === "subagent" && beaSettled.summary.row.forwarded, true,
      "settling keeps forwarding, so no managed child ever holds children");

    mark("a remote child's Git claim wait wakes its parent without ending the child");
    fakeB.enqueue(turn({ steps: [
      tool("thread_state", { mode: "Inspect", ...TOP_LEVEL }),
      tool("git_plan_start", { intentName: "hold claim-wait fixture", addPaths: ["claim-wait-proof.txt"] }),
    ], text: "Holding the fixture claim." }));
    const blockerId = await b.launchDraft(projectB.id, selection(profile), "Hold a fixture claim.");
    const blocker = await follow("claim holder (B)", b, projectB.id, blockerId);
    await settled(fakes, blocker, "Holding the fixture claim.");

    fakeB.enqueueLane("Wait for held claims.", [
      tool("thread_state", { mode: "Inspect" }),
      tool("git_plan_claims", { intentName: "wait for fixture claim", addPaths: ["claim-wait-proof.txt"] }),
      fakeCodexTool("git_arc_wait", {}),
      ...turn({ steps: [tool("git_arc_release", {})], subagent: true, text: "Cora acquired and released the claim." }),
    ]);
    fakeA.enqueueLane("Message U.", [
      tool("thread_state", { proofs: {
        "coordination.notes": "The previous fixture children are settled; this phase observes a remote claim wait.",
        "coordination.lanes": "No children are working before Cora starts.",
        "coordination.refill": "Cora is the only new independent fixture task.",
        "coordination.own_work": "No further work I can do until Cora returns: the fixture owes nothing else.",
      } }),
      tool("subagent_create", {
        folder: "tower", profileId: profile.id, name: "Cora", title: "Waiting child",
        message: "Wait for held claims.", userVisibleSimpleVersion: "Wait for held claims.",
      }),
      fakeCodexTool("subagent_wait", { names: ["Cora"], yield_ms: 60_000 }),
      tool("subagent_list", {}),
      fakeCodexTool("message_wait", { threadIds: [strangerId] }),
      fakeCodexTool("subagent_wait", { names: ["Cora"], yield_ms: 60_000 }),
      triage("Cora"),
      tool("subagent_settle", { names: ["Cora"] }),
      ...turn({ text: "Observed and resolved the remote claim wait." }),
    ]);
    const observation = await tJourney.submit("Observe a remote claim wait.");
    const claimWait = await poll(() => toolResults(tJourney, "subagent_wait"),
      results => results.some(result => result.includes("claim-wait-proof.txt")), signal, fakes);
    assert.ok(claimWait.some(result => result.includes("UNTRUSTED") && result.includes(blockerId)),
      "The parent must receive the remote blocker, marked untrusted");
    const dependencyList = await poll(() => toolResults(tJourney, "subagent_list"),
      results => results.some(result => result.includes("claim-wait-proof.txt")), signal, fakes);
    assert.ok(dependencyList.some(result => result.includes(blockerId)),
      "The parent's list must retain the claim owner");
    const coraId = await createdSubagent(tJourney, 2, signal, fakes);
    assert.equal((await b.threadSummary(coraId, signal))?.summary.row.lifecycle.kind, "working",
      "Reporting a claim dependency must not end the child's turn");
    const cora = await follow("Cora (B, via A's app)", a, projectB.id, coraId);
    fakeB.enqueue(turn({ steps: [tool("git_arc_release", {})], text: "Released the fixture claim." }));
    await blocker.waitTurn(await blocker.submit("Release the fixture claim."));
    await settled(fakes, cora, "Cora acquired and released the claim.");
    fakeA.enqueue(turn({ steps: [
      tool("message_agent", { threadId: tId, message: "The claim wait resolved.", userVisibleSimpleVersion: "The claim wait resolved." }),
    ], text: "Woke the observer." }));
    await stranger.waitTurn(await stranger.submit("Wake the observer."));
    await tJourney.waitTurn(observation);
    await drained(fakes, signal);
    await settled(fakes, tJourney, "Observed and resolved the remote claim wait.");

    mark("a forwarded child on B blocks: its parent on A hears quietly; the user promotes it from A's app and the parent's record ends");
    fakeB.enqueue([
      ...turn({ incoming: ["Get forwarded."], subagent: true, text: "Dee is ready." }),
      { tool: { nameSuffix: "thread_state", arguments: { status: "blocked" } }, requiredPromptText: ["Block now."] },
      { text: "Dee is blocked." },
    ]);
    fakeA.enqueueLane("Message U.", [
      tool("thread_state", { proofs: {
        "coordination.notes": "Cora is settled; this phase forwards Dee to the user.",
        "coordination.lanes": "No children are working before Dee starts.",
        "coordination.refill": "Dee is the only new independent fixture task.",
        "coordination.own_work": "No further work I can do until Dee is ready: the fixture owes nothing else.",
      } }),
      tool("subagent_create", {
        folder: "tower", profileId: profile.id, name: "Dee", title: "Forwarded child",
        message: "Get forwarded.", userVisibleSimpleVersion: "Get forwarded.",
      }),
      fakeCodexTool("subagent_wait", { names: ["Dee"], yield_ms: 60_000 }),
      tool("subagent_forward", { names: ["Dee"], forwarded: true }),
      fakeCodexTool("message_wait", { threadIds: [strangerId] }),
      tool("subagent_list", {}),
      ...turn({ text: "Dee left for the user." }),
    ]);
    const forwarding = await tJourney.submit("Forward a child elsewhere to the user.");
    const deeId = await createdSubagent(tJourney, 3, signal, fakes);
    await poll(() => toolResults(tJourney, "subagent_forward"), results => results.some(result => result.includes("Dee")), signal, fakes);
    await poll(() => b.threadSummary(deeId, signal), summary => summary?.summary.row.entryKind === "subagent"
      && summary.summary.row.forwarded && summary.summary.row.lifecycle.kind === "completed", signal, fakes);
    const dee = await follow("Dee (B, via A's app)", a, projectB.id, deeId);
    fakeB.expectNextConversationText("you're now forwarded");
    await dee.waitTurn(await dee.submit("Block now."));
    await poll(() => b.threadSummary(deeId, signal), summary => summary?.summary.row.lifecycle.kind === "needsAttention", signal, fakes);
    assert.ok(WorkspaceThreadActionResultSchema.parse(await a.workspace.rpc.requestRaw({
      method: "workspace/thread/action", params: { threadId: deeId, intent: { kind: "promote" } },
    })).accepted, "The user must promote Dee from A's app");
    await poll(() => b.threadSummary(deeId, signal), summary => summary?.summary.row.entryKind === "thread", signal, fakes);
    fakeA.expectNextConversationText("forwarded subagent Dee is blocked", "promoted your forwarded subagent Dee");
    await tJourney.submit("Dee was promoted.");
    await tJourney.waitTurn(forwarding);
    await drained(fakes, signal);
    assert.ok(!(await toolResult(tJourney, "subagent_list")).includes("Dee"), "A promoted child leaves its parent's list");

    mark("a forwarded child on B makes its own child; taking it back from A moves that child to its parent on A");
    fakeB.enqueueLane("Get forwarded too.", [
      ...turn({ incoming: ["Get forwarded too."], subagent: true, text: "Eve is ready." }),
      { tool: { nameSuffix: "thread_state", arguments: { mode: "Inspect" } }, requiredPromptText: ["Make a child."] },
      // Its session started as a managed subagent's, so top-level tools reach it through mcp_call until a fresh session.
      fakeCodexTool("mcp_call", { server: "wb", tool: "subagent_create", arguments: {
        profileId: profile.id, name: "Taro", title: "Grandchild", message: "Say hi.", userVisibleSimpleVersion: "Say hi.",
      } }),
      fakeCodexTool("mcp_call", { server: "wb", tool: "subagent_wait", arguments: { names: ["Taro"], yield_ms: 60_000 } }),
      // An unsettled child holds Eve's blocked and completed status, so she keeps working until her parent stops her.
      fakeCodexTool("message_wait", { names: ["Taro"] }),
    ]);
    fakeB.enqueueLane("Say hi.", turn({ incoming: ["Say hi."], subagent: true, text: "Taro is here." }));
    fakeA.enqueueLane("Message U.", [
      tool("thread_state", { proofs: {
        "coordination.notes": "Dee is promoted; this phase forwards Eve and takes her back.",
        "coordination.lanes": "No children are working before Eve starts.",
        "coordination.refill": "Eve is the only new independent fixture task.",
        "coordination.own_work": "No further work I can do until Eve is ready: the fixture owes nothing else.",
      } }),
      tool("subagent_create", {
        folder: "tower", profileId: profile.id, name: "Eve", title: "Forwarded parent",
        message: "Get forwarded too.", userVisibleSimpleVersion: "Get forwarded too.",
      }),
      fakeCodexTool("subagent_wait", { names: ["Eve"], yield_ms: 60_000 }),
      tool("subagent_forward", { names: ["Eve"], forwarded: true }),
      fakeCodexTool("message_wait", { threadIds: [strangerId] }),
      tool("subagent_forward", { names: ["Eve"], forwarded: false }),
      tool("subagent_forward", { names: ["Eve"], forwarded: false, confirm_adopt_children: true }),
      tool("subagent_list", {}),
      triage("Eve"),
      tool("subagent_stop", { names: ["Eve"], settle: true }),
      triage("Taro"),
      tool("subagent_settle", { names: ["Taro"] }),
      ...turn({ text: "Eve went back." }),
    ]);
    const takingBack = await tJourney.submit("Forward a child and take it back.");
    const eveId = await createdSubagent(tJourney, 4, signal, fakes);
    await poll(() => b.threadSummary(eveId, signal), summary => summary?.summary.row.entryKind === "subagent"
      && summary.summary.row.forwarded && summary.summary.row.lifecycle.kind === "completed", signal, fakes);
    const eve = await follow("Eve (B, via A's app)", a, projectB.id, eveId);
    fakeB.expectNextConversationText("you're now forwarded");
    await eve.submit("Make a child.");
    const eveCalls = await poll(() => toolResults(eve, "mcp_call"), results => results.length >= 2, signal, fakes);
    const taroId = eveCalls[0]!.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u)?.[0];
    assert.ok(taroId, `Eve must create Taro through mcp_call: ${eveCalls[0]!.slice(0, 300)}`);
    await tJourney.submit("Eve made a child.");
    await tJourney.waitTurn(takingBack);
    await drained(fakes, signal);
    const [refusedTakeBack, tookBack] = (await toolResults(tJourney, "subagent_forward")).slice(-2);
    assert.match(refusedTakeBack ?? "", /confirm_adopt_children/u, "A parent agent must confirm adopting its child's subagents");
    assert.ok(!/confirm_adopt_children|fail/iu.test(tookBack ?? ""), `The confirmed take-back must succeed: ${tookBack?.slice(0, 400)}`);
    const taro = await poll(() => b.threadSummary(taroId, signal), summary => summary?.summary.row.entryKind === "subagent"
      && summary.summary.row.parentThreadId === tId, signal, fakes);
    assert.equal(taro?.summary.row.entryKind === "subagent" && taro.summary.row.parentDaemonId, a.daemonId,
      "The moved child's daemon records its new parent on A");
    assert.ok((await toolResult(tJourney, "subagent_list")).includes("Taro"), "The parent lists the child it adopted");

    mark("M mirrors its claim into B's folder after approval; B's threads are denied it, M's shell runs on tower, stop frees it");
    // Mirrors measure both folders against their HEAD, and a fresh library has no commits yet.
    await Promise.all([a, b].map(runtime => IsolatedWorkbench.command("git", [
      "-c", "user.name=scenario", "-c", "user.email=scenario@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "--allow-empty", "--no-verify", "-q", "-m", "scenario base",
    ], path.join(runtime.root, "library"), process.env, signal)));
    const mirrorCall = (toolName: string, args: Record<string, unknown> = {}) =>
      fakeCodexTool("mcp_call", { server: "wb", tool: toolName, arguments: args });
    fakeA.enqueue(turn({ steps: [
      tool("thread_state", { mode: "Inspect", ...TOP_LEVEL }),
      tool("git_plan_start", { intentName: "mirror fixture", addPaths: ["mirror-proof.txt"] }),
      mirrorCall("git_mirror_start", { to: "tower" }),
    ], text: "Mirroring." }));
    const mirrorId = await a.launchDraft(projectA.id, selection(profile), "Mirror a claim.");
    const mirrored = await follow("mirroring thread (A)", a, projectA.id, mirrorId);
    const mirrorPrompt = await mirrored.pending("decision");
    assert.equal(networkTargetKind(mirrorPrompt.request), "folder", "Mirroring must ask for B's folder");
    await a.workspace.approveNetwork(mirrorId, mirrorPrompt.requestKey);
    await settled(fakes, mirrored, "Mirroring.");
    const started = await toolResult(mirrored, "mcp_call");
    assert.match(started, /Mirroring into tower:/u, `M must mirror into B's folder: ${started.slice(0, 400)}`);

    fakeB.enqueue(turn({ steps: [
      tool("thread_state", { mode: "Inspect", ...TOP_LEVEL }),
      tool("git_plan_start", { intentName: "grab mirrored path", addPaths: ["mirror-proof.txt"] }),
    ], text: "Tried the mirrored path." }));
    const grabberId = await b.launchDraft(projectB.id, selection(profile), "Claim the mirrored path.");
    const grabber = await follow("grabber (B)", b, projectB.id, grabberId);
    await settled(fakes, grabber, "Tried the mirrored path.");
    const grabbed = await toolResult(grabber, "git_plan_start");
    assert.ok(grabbed.includes(mirrorId), `B's thread must be denied the mirrored path, naming M: ${grabbed.slice(0, 400)}`);

    fakeA.enqueue(turn({ steps: [fakeCodexTool("shell", { command: "echo mirrored-run" })], text: "Ran on tower." }));
    await mirrored.waitTurn(await mirrored.submit("Run a command on tower."));
    const ran = await toolResult(mirrored, "shell");
    assert.match(ran, /mirrored-run[\s\S]*\[ran on tower in /u, `M's shell must run in B's folder: ${ran.slice(0, 400)}`);

    fakeA.enqueue(turn({ steps: [mirrorCall("git_mirror_stop")], text: "Stopped mirroring." }));
    await mirrored.waitTurn(await mirrored.submit("Stop mirroring."));
    assert.match(await toolResult(mirrored, "mcp_call"), /Stopped mirroring into tower/u);
    fakeB.enqueue(turn({ steps: [tool("git_plan_start", { intentName: "grab freed path", addPaths: ["mirror-proof.txt"] })],
      text: "Claimed the freed path." }));
    await grabber.waitTurn(await grabber.submit("Claim it now."));
    const freed = await toolResult(grabber, "git_plan_start");
    assert.ok(!freed.includes(mirrorId), `Stopping must free the path on B: ${freed.slice(0, 400)}`);
  } catch (error) {
    failed = true;
    await describeThreads(followed);
    throw error;
  } finally {
    clearInterval(watchdog);
    await Promise.allSettled(followed.map(({ journey }) => journey.unsubscribe()));
    await Promise.allSettled(runtimes.map(runtime => runtime.close({ preserveDiagnostics: failed })));
    await Promise.allSettled([fakeA.close(), fakeB.close()]);
  }
});
