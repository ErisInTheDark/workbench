/*
 * Exports:
 * - ReplayThreadFacts: the thread facts the status row and composer read: its sidebar entry and live runtime.
 * - ReplayCall: one stored Workbench call, with when it started and finished.
 * - ReplayStatusTurn: one replayed turn's Workbench calls, and whether it had ended at the moment asked about.
 * - readReplayCalls: the Workbench calls of a transcript read, in transcript order.
 * - ReplayStatusFold: best-guess facts at a replayed moment, from the thread's real final facts and the calls
 *   replayed so far: timed facts cut by their own times, the rest folded from calls by `REPLAY_STATUS_MATCHERS`,
 *   ended turns folded once as the replay moves forward.
 */
import type { JsonValue } from "workbench-shared/workbench/thread/workbench-thread-items";
import type {
  ThreadRuntime,
  WorkbenchGitArcLifecycleState,
  WorkbenchGitArcProposalState,
  WorkbenchThreadLifecycle,
  WorkbenchThreadSidebarEntry,
} from "workbench-shared/workbench/thread/thread-state";
import { parseWorkbenchThreadTodos, type WorkbenchThreadTodo } from "workbench-shared/workbench/thread/thread-todo";
import { buildWorkbenchQuestionnaireRequest, type WorkbenchQuestionnaireInputQuestion } from "workbench-shared/workbench/thread/thread-questionnaire-request";
import { readWorkbenchDeferredCall } from "workbench-shared/workbench/mcp/mcp-server-settings";
import type { WorkbenchTranscriptSnapshot } from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import { isWorkbenchMcpServer } from "../command-matchers/workbench-mcp";
import { isWorkbenchCommandPresentationName, type WorkbenchCommandPresentationName } from "../command-matchers/workbench-command-rendering";
import { replayItemEnd } from "./transcript-replay";

type ThreadEntry = Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }>;

export interface ReplayThreadFacts {
  entry: ThreadEntry;
  runtime: ThreadRuntime | undefined;
}

export interface ReplayCall {
  args: Record<string, JsonValue | undefined>;
  at: number;
  end: number;
  itemId: string;
  text: string;
  tool: WorkbenchCommandPresentationName;
  turnId: string;
}

export interface ReplayStatusTurn {
  calls: readonly ReplayCall[];
  ended: boolean;
}

/** A call as folded at one moment: live while it had not finished. */
type FoldedCall = ReplayCall & { live: boolean };

interface ReplayStatusState {
  claimed: Set<string>;
  stashed: Set<string>;
  intentName: string | null;
  proposals: Map<string, WorkbenchGitArcProposalState>;
  todos: Map<number, WorkbenchThreadTodo>;
  touchedArc: boolean;
  touchedTodos: boolean;
  subscribed: boolean;
  /** The questionnaire the agent waits on, as its call asked it. */
  waiting: { call: ReplayCall; questions: readonly WorkbenchQuestionnaireInputQuestion[] } | null;
  asked: Map<string, readonly WorkbenchQuestionnaireInputQuestion[]>;
}

const emptyState = (): ReplayStatusState => ({
  claimed: new Set(), stashed: new Set(), intentName: null, proposals: new Map(), todos: new Map(),
  touchedArc: false, touchedTodos: false, subscribed: false, waiting: null, asked: new Map(),
});

const copyState = (state: ReplayStatusState): ReplayStatusState => ({
  ...state, claimed: new Set(state.claimed), stashed: new Set(state.stashed), proposals: new Map(state.proposals),
  todos: new Map(state.todos), asked: new Map(state.asked),
});

type Fold = (state: ReplayStatusState, call: FoldedCall, final: ReplayThreadFacts) => void;

/** The `added N`/`removed N` path lists of an arc command's printed result, when it reports an active claim set. */
function readArcClaimChanges(text: string) {
  const lines = text.split(/\r?\n/u).map(line => line.trim());
  if (!/^arc \S+ (?:active|resolved|stashed)$/u.test(lines[0] ?? "")) return null;
  const read = (heading: "added" | "removed") => {
    const at = lines.findIndex(line => new RegExp(`^${heading} \\d+$`, "u").test(line));
    if (at < 0) return [];
    const count = Number(lines[at]?.split(" ")[1]);
    return lines.slice(at + 1, at + 1 + count);
  };
  return { added: read("added"), removed: read("removed") };
}

const foldClaims: Fold = (state, call) => {
  if (call.live) return;
  const changes = readArcClaimChanges(call.text);
  if (!changes) return;
  state.touchedArc = true;
  for (const path of changes.removed) state.claimed.delete(path);
  for (const path of changes.added) state.claimed.add(path);
  if (typeof call.args.intentName === "string") state.intentName = call.args.intentName;
};

const foldTodos: Fold = (state, call, final) => {
  if (call.live) return;
  const printed = parseWorkbenchThreadTodos(call.text);
  if (!printed.length) return;
  state.touchedTodos = true;
  const known = new Map((final.runtime?.todos ?? []).map(todo => [todo.id, todo]));
  const listing = !("text" in call.args) && !("ids" in call.args);
  if (listing) state.todos.clear();
  for (const todo of printed) {
    if (Array.isArray(call.args.ids)) state.todos.delete(todo.id);
    else state.todos.set(todo.id, known.get(todo.id) ?? { ...todo, createdAt: call.at });
  }
};

function questionsOf(args: FoldedCall["args"]): WorkbenchQuestionnaireInputQuestion[] {
  const questions = Array.isArray(args.questions) ? args.questions : [];
  return questions.flatMap(question => {
    if (!question || typeof question !== "object" || Array.isArray(question)) return [];
    const options = question.options;
    return [{
      header: typeof question.header === "string" ? question.header : null,
      id: typeof question.id === "string" ? question.id : null,
      question: typeof question.question === "string" ? question.question : null,
      reaction: options === "reaction",
      options: Array.isArray(options) ? options.flatMap(option => option && typeof option === "object" && !Array.isArray(option)
        && typeof option.label === "string" ? [{ label: option.label, description: typeof option.description === "string" ? option.description : "" }] : []) : [],
    }];
  });
}

const PROPOSAL_ID = /\b(?:proposal|Proposal ready)\s+([0-9a-f-]{8,})/u;

const REPLAY_STATUS_MATCHERS: Partial<Record<WorkbenchCommandPresentationName, Fold>> = {
  todo: foldTodos,
  todo_remove: foldTodos,
  git_arc_start: foldClaims,
  git_plan_start: foldClaims,
  git_arc_claims: foldClaims,
  git_arc_continue: foldClaims,
  git_arc_release: foldClaims,
  git_arc_adopt: foldClaims,
  git_arc_wait: foldClaims,
  git_stash_arc: (state, call) => {
    if (call.live) return;
    state.touchedArc = true;
    for (const path of state.claimed) state.stashed.add(path);
    state.claimed.clear();
  },
  git_unstash_arc: (state, call) => {
    if (call.live) return;
    for (const path of state.stashed) state.claimed.add(path);
    state.stashed.clear();
  },
  git_arc_propose: (state, call, final) => {
    const proposalId = PROPOSAL_ID.exec(call.text)?.[1];
    if (call.live || !proposalId) return;
    state.touchedArc = true;
    const known = final.entry.gitArc?.proposals.find(proposal => proposal.proposalId === proposalId);
    const title = typeof call.args.title === "string" ? call.args.title : "";
    state.proposals.set(proposalId, known ?? { proposalId, status: "proposed", summary: {
      committedSha: null, description: typeof call.args.description === "string" ? call.args.description : "",
      mode: "commit", title, totals: null,
    } });
  },
  git_arc_rescind: (state, call) => {
    if (!call.live && typeof call.args.proposalId === "string") state.proposals.delete(call.args.proposalId);
  },
  mcp_subscribe: (state, call) => { if (!call.live) state.subscribed = true; },
  request_user_input: (state, call) => {
    const questions = questionsOf(call.args);
    if (call.args.background === true) state.asked.set(call.itemId, questions);
    else if (call.live) state.waiting = { call, questions };
  },
  request_user_input_wait: (state, call) => {
    if (call.live) state.waiting = { call, questions: [...state.asked.values()].at(-1) ?? [] };
  },
};

function readJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

/** Read from stored rows: projecting each loaded turn would cost more. */
export function readReplayCalls(snapshot: WorkbenchTranscriptSnapshot): ReplayCall[] {
  const items = new Map(snapshot.rows.threadItems.map(item => [item.id, item]));
  const turns = new Map(snapshot.turns.map(turn => [turn.id, turn]));
  const texts = new Map<number, string[]>();
  for (const part of snapshot.rows.threadCallableMcpResultContent) {
    if (part.text !== null) texts.set(part.item_id, [...texts.get(part.item_id) ?? [], part.text]);
  }
  return snapshot.rows.threadOperationCallableToolSources.flatMap(source => {
    const item = items.get(source.item_id);
    const turn = item && turns.get(item.turn_id);
    if (!item || !turn || !source.server_name || !isWorkbenchMcpServer(source.server_name)) return [];
    const stored = readJson(source.arguments_json);
    const deferred = readWorkbenchDeferredCall(source.tool_name, stored);
    const tool = deferred?.tool ?? source.tool_name;
    const args = (deferred?.arguments ?? stored) as JsonValue;
    if (!isWorkbenchCommandPresentationName(tool)) return [];
    return [{
      order: [turn.turn_index, item.item_position] as const,
      call: {
        args: args && typeof args === "object" && !Array.isArray(args) ? args : {},
        at: item.created_at,
        // A call still running in the live thread stays running for the whole replay.
        end: source.state === "inProgress" ? Infinity : replayItemEnd(item, turn),
        itemId: item.public_id, tool, turnId: item.turn_id,
        text: (texts.get(source.item_id) ?? []).join("\n"),
      } satisfies ReplayCall,
    }];
  }).sort((left, right) => left.order[0] - right.order[0] || left.order[1] - right.order[1]).map(({ call }) => call);
}

const isoAt = (value: string | undefined, at: number) => value !== undefined && Date.parse(value) <= at;

function replayGitArc(state: ReplayStatusState, final: WorkbenchGitArcLifecycleState | null | undefined, at: number): WorkbenchGitArcLifecycleState | null {
  if (!state.touchedArc) return null;
  const proposals = [...state.proposals.values()].map(proposal => (
    proposal.status === "committed" && !isoAt(proposal.summary?.committedAt, at) ? { ...proposal, status: "proposed" as const } : proposal
  ));
  const shared = {
    checkpointCommit: final?.checkpointCommit ?? "0".repeat(40),
    intentDescription: final?.intentDescription ?? "",
    intentName: state.intentName ?? final?.intentName ?? "replay",
    proposals,
    stackLayers: (final?.stackLayers ?? []).filter(layer => isoAt(layer.sealedAt, at)),
    updatedAt: new Date(at).toISOString(),
  };
  const claimedPaths = [...state.claimed];
  const stashedPaths = [...state.stashed];
  if (claimedPaths.length) return { ...shared, claimedPaths, stashedPaths, phase: "active" };
  if (stashedPaths.length) return { ...shared, claimedPaths: [], stashedPaths, phase: "stashed" };
  return { ...shared, claimedPaths: [], stashedPaths: [], phase: "resolved" };
}

function replayLifecycle(working: boolean, waiting: ReplayStatusState["waiting"]): WorkbenchThreadLifecycle {
  if (waiting) return { kind: "needsAttention", reason: "pendingInput", requestKey: waiting.call.itemId, settled: false };
  if (working) return { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working" } };
  return { kind: "completed", reason: "agentCompleted", settled: false, agent: { agentStatus: "completed" } };
}

function fold(state: ReplayStatusState, calls: readonly ReplayCall[], at: number, final: ReplayThreadFacts) {
  for (const call of calls) {
    if (call.at <= at) REPLAY_STATUS_MATCHERS[call.tool]?.(state, { ...call, live: call.end > at }, final);
  }
}

export class ReplayStatusFold {
  /** Every call of the ended turns folded so far. */
  #base = emptyState();
  #folded = 0;
  #final: ReplayThreadFacts | null = null;

  /** Forget what was folded, for a replay that moved backwards or restarted elsewhere. */
  reset() {
    this.#base = emptyState();
    this.#folded = 0;
  }

  /**
   * `turns` are the replayed turns so far in order, the same ones each call until a reset, so the ended ones fold once.
   * `ended`: the replay reached the thread's end, so its real facts stand.
   */
  facts({ at, ended, final, turns, working }: {
    at: number;
    ended: boolean;
    final: ReplayThreadFacts;
    turns: readonly ReplayStatusTurn[];
    working: boolean;
  }): ReplayThreadFacts {
    if (ended) return final;
    if (final !== this.#final) {
      this.reset();
      this.#final = final;
    }
    for (; this.#folded < turns.length && turns[this.#folded].ended; this.#folded++) fold(this.#base, turns[this.#folded].calls, at, final);
    const state = copyState(this.#base);
    for (const turn of turns.slice(this.#folded)) fold(state, turn.calls, at, final);
    return replayedFacts(state, at, final, working);
  }
}

function replayedFacts(state: ReplayStatusState, at: number, final: ReplayThreadFacts, working: boolean): ReplayThreadFacts {
  const lifecycle = replayLifecycle(working, state.waiting);
  const pendingQuestionnaire = state.waiting ? {
    itemId: state.waiting.call.itemId, requestKey: state.waiting.call.itemId, turnId: null,
    request: buildWorkbenchQuestionnaireRequest({ id: state.waiting.call.itemId, questions: state.waiting.questions, waiting: true }),
  } : null;
  // Accepted history counts only commits the live arc no longer shows; replayed arcs show theirs, so it starts empty.
  const entry = {
    ...final.entry, lifecycle, pendingQuestionnaire, gitArc: replayGitArc(state, final.entry.gitArc, at), gitCommitHistory: undefined,
  } as ThreadEntry;
  const runtime = final.runtime;
  if (!runtime) return { entry, runtime };
  const live = <Value extends { revokedAt: number | null }>(value: Value): Value =>
    value.revokedAt !== null && value.revokedAt > at ? { ...value, revokedAt: null } : value;
  return {
    entry,
    runtime: {
      ...runtime,
      turnLive: lifecycle.kind !== "completed",
      pendingApproval: null,
      shellQueue: [],
      shellOutput: [],
      backgroundShells: [],
      skills: (runtime.skills ?? []).filter(skill => skill.activatedAt <= at),
      todos: state.touchedTodos ? [...state.todos.values()] : (runtime.todos ?? []).filter(todo => todo.createdAt <= at),
      // Not yet answered at the replayed moment, it still asks.
      backgroundQuestionnaires: (runtime.backgroundQuestionnaires ?? []).filter(question => question.createdAt <= at)
        .map(({ answer, ...question }) => ({ ...question, waiting: false, ...answer && answer.answeredAt <= at ? { answer } : {} })),
      taskSlices: [],
      networkHistory: (runtime.networkHistory ?? []).filter(entry => entry.approvedAt <= at).map(live),
      grants: (runtime.grants ?? []).filter(grant => grant.grantedAt <= at).map(live),
      eventSubscriptions: state.subscribed ? runtime.eventSubscriptions ?? [] : [],
    },
  };
}
