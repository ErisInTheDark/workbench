/*
 * Exports:
 * - OpenCodeEndTurnOutcome: whether an end turn request armed the next response's cut, or why it was refused.
 * - default OpenCodeStreamCutController: end managed model responses early, at open reasoning for a pending steer, before bare text so an unfinished agent retries through the commentary tool, or at the first frame after the agent asked to end its turn; tracks whether each execution set its task status, and which sessions
 *   subscribed to MCP events, which may end turns without one.
 */
import type { SessionHttpResponse } from "@opencode/plugin/promise/session";
import OpenCodeSseTap, { type OpenCodeSseTapDecision } from "./OpenCodeSseTap";
import { openCodeStreamCutTracker, type OpenCodeStreamCutTracker } from "./open-code-stream-cut";
import { OPENCODE_COMMENTARY_TOOL_NAME } from "../opencode-workbench-rpc";

/** Consecutive bare-text cuts without a work tool call before bare text is kept, so a model that ignores hints still ends. */
const BARE_TEXT_CUT_LIMIT = 3;

/** `unavailable`: cutting is disposed, so only a native response without tool calls can end the turn. */
export type OpenCodeEndTurnOutcome = "ending" | "status-missing" | "steer-pending" | "unavailable";

interface LiveResponse {
  sessionID: string;
  tap: OpenCodeSseTap | null;
  /** Undefined until the first JSON frame; null when the wire is unsupported and must never be cut. */
  tracker: OpenCodeStreamCutTracker | null | undefined;
  /** Bare text arrived; it and every later event wait for the hint and cut. */
  bareText: boolean;
  /** The agent ended its turn before this response; every event is held and the first one cuts it empty. */
  ending: boolean;
  cutting: boolean;
}

/**
 * OpenCode delivers steers only between model steps. A clean synthetic finish ends the step early, so OpenCode's own
 * loop promotes the pending steer, or the admitted commentary hint, on the next step. Without either, an empty
 * finished step is OpenCode's native turn end.
 */
export default class OpenCodeStreamCutController {
  /** Undelivered steer inbox IDs per session that have not yet caused a cut. */
  private readonly pending = new Map<string, Set<string>>();
  /** Steers that already cut once; a missed delivery event must not chop every later response. */
  private readonly served = new Map<string, Set<string>>();
  /** Bare-text cuts per session since its last work tool call. */
  private readonly strikes = new Map<string, number>();
  /** Sessions whose current execution set its task completed or blocked, so ending the turn is legal. */
  private readonly taskStatus = new Set<string>();
  /**
   * Sessions that subscribed to MCP events: their turns may end without a status, since the daemon decides whether a bare end
   * leaves the thread waiting for events. Kept across executions; memory only, so an OpenCode restart forgets it.
   */
  private readonly listeningSessions = new Set<string>();
  /** Sessions whose agent ended its turn; their next primary response is cut empty. */
  private readonly ending = new Set<string>();
  private readonly live = new Map<string, Set<LiveResponse>>();
  private disposed = false;

  constructor(private readonly options: {
    isManagedSession(sessionID: string): Promise<boolean>;
    /** Admit the hidden steer that tells the agent its bare text was discarded and how to proceed. */
    hint(sessionID: string): Promise<void>;
    warn(message: string): void;
  }) {}

  async httpResponse(input: SessionHttpResponse) {
    if (this.disposed || input.kind !== "primary" || !input.response.ok || !input.response.body
      || !input.response.headers.get("content-type")?.includes("text/event-stream")) return;
    try {
      if (!await this.options.isManagedSession(input.sessionID) || this.disposed) return;
    } catch {
      this.options.warn("OpenCode stream cut session lookup failed; this response cannot be cut.");
      return;
    }
    const ending = this.ending.delete(input.sessionID);
    const response: LiveResponse = {
      sessionID: input.sessionID, tap: null, tracker: undefined, bareText: false, ending, cutting: false,
    };
    response.tap = OpenCodeSseTap.wrap(input, {
      event: data => this.observe(response, data),
      settle: () => this.evaluate(response),
      failed: async () => {
        response.tracker = null;
        this.options.warn("OpenCode stream cut observation failed; this response cannot be cut.");
      },
      closed: async () => { this.forget(response); },
    });
    let responses = this.live.get(input.sessionID);
    if (!responses) this.live.set(input.sessionID, responses = new Set());
    responses.add(response);
  }

  /** An undelivered user steer exists for the session. */
  async steerPending(sessionID: string, inboxID: string) {
    if (this.disposed || this.served.get(sessionID)?.has(inboxID)) return;
    this.ending.delete(sessionID);
    let steers = this.pending.get(sessionID);
    if (!steers) this.pending.set(sessionID, steers = new Set());
    steers.add(inboxID);
    await Promise.all([...this.live.get(sessionID) ?? []].map(response => this.evaluate(response)));
  }

  /** The steer was delivered, cancelled, or moved back to the queue. */
  steerResolved(sessionID: string, inboxID: string) {
    this.pending.get(sessionID)?.delete(inboxID);
    this.served.get(sessionID)?.delete(inboxID);
  }

  /**
   * The agent called a work tool, so later bare text is cut again. Commentary is what the hint asks for, so it must
   * not disarm the limit a model answering in text relies on to end.
   */
  toolCalled(sessionID: string, tool: string) {
    if (tool !== OPENCODE_COMMENTARY_TOOL_NAME) this.strikes.delete(sessionID);
  }

  /** The agent set its task completed or blocked during the current execution. */
  taskStatusSet(sessionID: string) {
    if (!this.disposed) this.taskStatus.add(sessionID);
  }

  /** The agent subscribed to MCP events in this session. */
  listening(sessionID: string) {
    if (!this.disposed) this.listeningSessions.add(sessionID);
  }

  /** Whether the agent may end its turn: it set a task status, or it listens for MCP events. */
  hasTaskStatus(sessionID: string) {
    return this.taskStatus.has(sessionID) || this.listeningSessions.has(sessionID);
  }

  /**
   * The agent asked to end its turn. Ending needs the task status the bare-text guard also requires, and yields to
   * an undelivered steer, which a later steer also does by disarming the cut.
   */
  endTurn(sessionID: string): OpenCodeEndTurnOutcome {
    if (this.disposed) return "unavailable";
    if (!this.hasTaskStatus(sessionID)) return "status-missing";
    if (this.pending.get(sessionID)?.size) return "steer-pending";
    this.ending.add(sessionID);
    return "ending";
  }

  /** The session's execution ended; nothing it admitted can still be pending, and the next turn sets status anew. */
  settleSession(sessionID: string) {
    this.pending.delete(sessionID);
    this.served.delete(sessionID);
    this.strikes.delete(sessionID);
    this.taskStatus.delete(sessionID);
    this.ending.delete(sessionID);
  }

  /** Stop cutting. Live responses keep forwarding their native bytes untouched. */
  dispose() {
    this.disposed = true;
    this.pending.clear();
    this.served.clear();
    this.strikes.clear();
    this.taskStatus.clear();
    this.listeningSessions.clear();
    this.ending.clear();
  }

  private observe(response: LiveResponse, data: string): OpenCodeSseTapDecision {
    if (response.bareText) return "hold";
    if (response.tracker === null) return "forward";
    // Forwarding releases every held event first, so a whole response arriving with its [DONE] would leak.
    if (data === "[DONE]") return response.ending ? "hold" : "forward";
    const value: unknown = JSON.parse(data);
    const frame = value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : null;
    if (!frame) return response.ending ? "hold" : "forward";
    response.tracker ??= openCodeStreamCutTracker(frame);
    if (!response.tracker) {
      if (response.ending) {
        response.ending = false;
        this.options.warn("OpenCode end turn could not cut an unsupported response wire; the turn continues.");
      }
      return "forward";
    }
    if (response.ending) return "hold";
    const text = response.tracker.text(frame);
    const guarded = text !== null && this.cutsBareText(response.sessionID);
    if (guarded && text.trim()) {
      response.bareText = true;
      return "hold";
    }
    response.tracker.observe(frame);
    return guarded ? "hold" : "forward";
  }

  /**
   * After a task status, a text-only response is the turn end OpenCode needs; cutting it would teach the agent that
   * ending in text is wrong and send it back to the commentary tool forever.
   */
  private cutsBareText(sessionID: string) {
    return !this.disposed && !this.hasTaskStatus(sessionID) && (this.strikes.get(sessionID) ?? 0) < BARE_TEXT_CUT_LIMIT;
  }

  private async evaluate(response: LiveResponse) {
    const tracker = response.tracker;
    if (this.disposed || response.cutting || !response.tap || !tracker) return;
    if (response.ending) {
      await this.cut(response, response.tap, tracker);
      return;
    }
    if (response.bareText) {
      await this.cutBareText(response, response.tap, tracker);
      return;
    }
    const steers = this.pending.get(response.sessionID);
    if (!steers?.size || !tracker.reasoningOpen) return;
    await this.cut(response, response.tap, tracker);
  }

  private async cutBareText(response: LiveResponse, tap: OpenCodeSseTap, tracker: OpenCodeStreamCutTracker) {
    response.cutting = true;
    const strikes = (this.strikes.get(response.sessionID) ?? 0) + 1;
    this.strikes.set(response.sessionID, strikes);
    try {
      await this.options.hint(response.sessionID);
    } catch {
      this.strikes.set(response.sessionID, BARE_TEXT_CUT_LIMIT);
      this.options.warn("OpenCode commentary hint could not be admitted; bare text is kept until the next work tool call.");
      response.bareText = false;
      response.cutting = false;
      return;
    }
    if (strikes >= BARE_TEXT_CUT_LIMIT) {
      this.options.warn(`OpenCode agent answered in bare text ${strikes} times in a row; bare text is kept until its next work tool call.`);
    }
    await this.cut(response, tap, tracker);
  }

  /** A cut also delivers every pending steer, so each counts as served. */
  private async cut(response: LiveResponse, tap: OpenCodeSseTap, tracker: OpenCodeStreamCutTracker) {
    response.cutting = true;
    const steers = this.pending.get(response.sessionID);
    if (steers?.size) {
      let served = this.served.get(response.sessionID);
      if (!served) this.served.set(response.sessionID, served = new Set());
      for (const inboxID of steers) served.add(inboxID);
      steers.clear();
    }
    try {
      await tap.cut(tracker.terminator());
    } catch {
      this.options.warn(`OpenCode stream cut ended the ${tracker.wire} response but could not cancel the provider body.`);
    }
  }

  private forget(response: LiveResponse) {
    const responses = this.live.get(response.sessionID);
    responses?.delete(response);
    if (responses?.size === 0) this.live.delete(response.sessionID);
  }
}
