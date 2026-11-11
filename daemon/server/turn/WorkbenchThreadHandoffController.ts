/*
 * Exports:
 * - WorkbenchThreadHandoffPorts: provider-neutral turn, session, transcript, instruction and handoff-part ports.
 * - default WorkbenchThreadHandoffController: own agent-driven context compaction for every provider: context pressure (reminders each
 *   model step, then a forced compaction), the compaction session the `compaction_*` tools build (in the live turn or a hidden compaction
 *   turn), completion with a durable handoff before any interrupt, the move to a fresh native session, and the turn that continues the work.
 */
import { randomUUID } from "node:crypto";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import { WorkbenchItemIdSchema, type WorkbenchItemId, type WorkbenchThreadId, type WorkbenchTurnId } from "workbench-shared/workbench/identity";
import type { UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import {
  COMPACTION_FORCE_HEADROOM_TOKENS, COMPACTION_INCLUDED_RESULT_CHARACTERS, COMPACTION_NARRATIVE_PAGES,
  createCompactionContinueInput, createCompactionRequestInput, readCompactionPressure, wrapCompactionHandoff, wrapCompactionReminder,
  wrapCompactionResult, type ContextCompactionHandoff,
} from "workbench-shared/workbench/thread/thread-compaction-handoff";
import type { WorkbenchThreadAdmissionTicket } from "../thread/WorkbenchThreadAdmissionController";
import type { WorkbenchTranscriptContextCompactionObservation } from "../database/transcript/workbench-transcript-types";
import type { WorkbenchTranscriptContextUsage } from "../database/transcript/WorkbenchTranscriptController";
import type { WorkbenchTranscriptTurnSettlement } from "../database/transcript/workbench-transcript-types";

const INSTRUCTIONS = {
  request: "wb/compaction/request.md",
  reminder: "wb/compaction/reminder.md",
  procedure: "wb/compaction/procedure.md",
  continue: "wb/compaction/continue.md",
  handoff: "wb/compaction/handoff.md",
} as const;

export interface WorkbenchThreadHandoffPorts {
  /** The owning reload generation remains available, including before its disposal begins. */
  isCurrent(): boolean;
  /** The thread's newest turn and whether it still runs; null before any turn. */
  latestTurn(threadId: WorkbenchThreadId): Promise<{ id: WorkbenchTurnId; live: boolean } | null>;
  interrupt(threadId: WorkbenchThreadId): Promise<void>;
  replaceSession(threadId: WorkbenchThreadId): Promise<void>;
  /** Start a hidden turn inside an admission the caller holds; it never changes thread lifecycle. */
  startCompactionTurn(threadId: WorkbenchThreadId, input: UserInput[], admission: WorkbenchThreadAdmissionTicket): Promise<WorkbenchTurnId>;
  /** Start a hidden turn that continues the work, unless a turn runs or anything newer than `after` was admitted first. */
  continueTurn(threadId: WorkbenchThreadId, input: UserInput[], after: WorkbenchTurnId): Promise<void>;
  /** Compact between turns through the thread's compaction admission and queue. */
  compact(threadId: WorkbenchThreadId): Promise<void>;
  /** Hold the thread's messages in its compaction queue until `done` settles, then deliver them to the fresh session. */
  queueBehind(threadId: WorkbenchThreadId, done: Promise<void>): Promise<void>;
  /** Live-turn context the provider places now or not at all. */
  offer(threadId: WorkbenchThreadId, text: string): Promise<void>;
  record(observation: WorkbenchTranscriptContextCompactionObservation): Promise<void>;
  /** A Library instruction file rendered for this thread's agent, runtime slots left as `{name}`. */
  instruction(threadId: WorkbenchThreadId, relativePath: string): Promise<string>;
  narrative(threadId: WorkbenchThreadId, start: { from: string | null; maxPages: number }): Promise<string>;
  threadState(threadId: WorkbenchThreadId): Promise<string>;
  /** One of the thread's transcript items as its agent reads it; throws when the thread has no such stored item. */
  readResult(threadId: WorkbenchThreadId, itemId: string): Promise<string>;
  /** The model's full window and the profile's selected one; null when the full window is unknown. */
  readWindow(threadId: WorkbenchThreadId): Promise<{ fullTokens: number; selectedTokens: number | null } | null>;
  now(): number;
  itemId?(): string;
  log: ProcessLogPort;
}

/** One running compaction: in the agent's live turn, or in a hidden compaction turn Workbench started between turns. */
interface Session {
  threadId: WorkbenchThreadId;
  itemId: WorkbenchItemId;
  turnId: WorkbenchTurnId;
  mode: "live" | "turn";
  /** The agent called `compaction_start`. */
  started: boolean;
  /** Completion is under way; later tool calls and turn ends change nothing. */
  closing: boolean;
  /** Live mode: the agent was stopped mid-task, so a turn continues its work on the fresh session. */
  continues: boolean;
  results: Map<string, string>;
  notes: string[];
  /** What the compaction's admission waits for: the hidden turn's caller, or the live compaction's message queue. */
  done: PromiseWithResolvers<void>;
}

function fill(template: string, slots: Readonly<Record<string, string>>) {
  return template.replace(/\{([a-z][a-z0-9.-]*)\}/gu, (match, name: string) => slots[name] ?? match);
}

export default class WorkbenchThreadHandoffController {
  readonly #sessions = new Map<WorkbenchThreadId, Session>();
  /** Threads Workbench is stopping to compact by force. */
  readonly #forcing = new Set<WorkbenchThreadId>();
  /** Threads whose hidden compaction turn is starting, until its session is open; tool calls from that turn wait for it. */
  readonly #opening = new Map<WorkbenchThreadId, Promise<void>>();
  /** Turn ends seen while a hidden compaction turn was opening; replayed once its session is open, so a quick turn still completes. */
  readonly #endedWhileOpening = new Map<WorkbenchThreadId, WorkbenchTranscriptTurnSettlement[]>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #lifetime = new AbortController();

  constructor(private readonly ports: WorkbenchThreadHandoffPorts) {}

  hasPendingWork() { return this.#sessions.size > 0 || this.#forcing.size > 0 || this.#pending.size > 0; }

  /** Compaction work turns never move thread lifecycle. */
  isCompactionTurn(threadId: WorkbenchThreadId, turnId: WorkbenchTurnId) {
    const session = this.#sessions.get(threadId);
    // Before its id is known, any turn the thread starts is the hidden compaction turn.
    if (!session) return this.#opening.has(threadId);
    return session.mode === "turn" && session.turnId === turnId;
  }

  /** Each live model step: remind past the notice threshold until compaction starts, and compact by force past the last headroom. */
  observeUsage(event: WorkbenchTranscriptContextUsage) {
    const checking = this.#observeUsage(event).catch(error => {
      if (this.#isCurrent()) throw error;
    });
    this.#track(checking);
    return checking;
  }

  async #observeUsage(event: WorkbenchTranscriptContextUsage) {
    const threadId = event.threadId;
    if (!this.#isCurrent() || this.#forcing.has(threadId) || this.#sessions.get(threadId)?.started) return;
    if (this.#sessions.get(threadId)?.mode === "turn") return;
    const window = await this.ports.readWindow(threadId);
    if (!this.#isCurrent()) return;
    const fullTokens = window?.fullTokens ?? event.modelContextWindow;
    if (!fullTokens) return;
    const pressure = readCompactionPressure(event.contextTokens, { fullTokens, selectedTokens: window?.selectedTokens ?? null });
    if (pressure === "none") return;
    if (pressure === "force") {
      this.#track(this.#force(threadId));
      return;
    }
    const template = await this.ports.instruction(threadId, INSTRUCTIONS.reminder);
    if (!this.#isCurrent()) return;
    await this.ports.offer(threadId, wrapCompactionReminder(fill(template, {
      "context.tokens": String(event.contextTokens),
      "window.tokens": String(fullTokens),
      "force.tokens": String(fullTokens - COMPACTION_FORCE_HEADROOM_TOKENS),
    })));
  }

  /** `compaction_start`: open the item in the live turn, or mark the hidden compaction turn's work begun. Returns the procedure. */
  async start(threadId: WorkbenchThreadId) {
    await this.#opening.get(threadId);
    let session = this.#sessions.get(threadId);
    if (session?.closing) throw new Error("This compaction is already finishing.");
    if (!session) {
      const turn = await this.ports.latestTurn(threadId);
      if (!turn?.live) throw new Error("Compaction starts only inside a running turn.");
      session = this.#open(threadId, turn.id, "live");
      try {
        await this.#mark(session, "started");
      } catch (error) {
        this.#close(session);
        throw error;
      }
      this.#track(this.ports.queueBehind(threadId, session.done.promise));
    }
    session.started = true;
    return await this.ports.instruction(threadId, INSTRUCTIONS.procedure);
  }

  /** `compaction_include`: carry these tool results verbatim, within the total size cap. */
  async include(threadId: WorkbenchThreadId, itemIds: readonly string[]) {
    const session = this.#requireStarted(threadId);
    const read = await Promise.all(itemIds.filter(id => !session.results.has(id)).map(async id => [id, await this.ports.readResult(threadId, id)] as const));
    const total = [...session.results.values(), ...read.map(([, text]) => text)].reduce((sum, text) => sum + text.length, 0);
    if (total > COMPACTION_INCLUDED_RESULT_CHARACTERS) {
      throw new Error(`Included results would total ${total} characters; the cap is ${COMPACTION_INCLUDED_RESULT_CHARACTERS}. Include fewer or smaller results.`);
    }
    for (const [id, text] of read) session.results.set(id, text);
    return `Included ${session.results.size} result(s), ${total} of ${COMPACTION_INCLUDED_RESULT_CHARACTERS} characters.`;
  }

  /** `compaction_note`: append one note. */
  note(threadId: WorkbenchThreadId, text: string) {
    const session = this.#requireStarted(threadId);
    session.notes.push(text.trim());
    return `Recorded note ${session.notes.length}.`;
  }

  /** `compaction_finish`: complete now; the fresh session takes over once this tool result is returned. */
  async finish(threadId: WorkbenchThreadId, narrativeFrom: string | null) {
    const session = this.#requireStarted(threadId);
    session.continues = session.mode === "live";
    await this.#complete(session, narrativeFrom);
    return "Compaction complete. End your turn now; your work continues on a fresh session with the handoff.";
  }

  /** A compaction's turn ended: completion with what was recorded, or failure when the hidden turn failed. */
  async observeTurnSettled(event: WorkbenchTranscriptTurnSettlement) {
    const ended = this.#endedWhileOpening.get(event.threadId);
    if (ended) {
      ended.push(event);
      return;
    }
    const session = this.#sessions.get(event.threadId);
    if (!session || session.closing || session.turnId !== event.turnId) return;
    if (session.mode === "turn" && event.state === "failed") {
      await this.#fail(session, new Error("The compaction turn failed."));
      return;
    }
    await this.#complete(session, null).catch(error => this.#warn(event.threadId, "completion after turn end", error));
  }

  /**
   * Compact between turns inside the caller's admission: run a hidden compaction turn on the current session, and resolve once
   * its handoff is recorded and the thread has a fresh native session.
   */
  async compactInTurn(threadId: WorkbenchThreadId, admission: WorkbenchThreadAdmissionTicket) {
    if (this.#sessions.has(threadId)) throw new Error("This thread is already compacting.");
    const request = await this.ports.instruction(threadId, INSTRUCTIONS.request);
    const opened = Promise.withResolvers<void>();
    this.#opening.set(threadId, opened.promise);
    this.#endedWhileOpening.set(threadId, []);
    let session: Session;
    let ended: WorkbenchTranscriptTurnSettlement[] = [];
    try {
      const turnId = await this.ports.startCompactionTurn(threadId, createCompactionRequestInput(request), admission);
      session = this.#open(threadId, turnId, "turn");
      await this.#mark(session, "started");
    } catch (error) {
      const failed = this.#sessions.get(threadId);
      if (failed) this.#close(failed);
      await this.ports.interrupt(threadId).catch(() => {});
      throw error;
    } finally {
      ended = this.#endedWhileOpening.get(threadId) ?? [];
      this.#endedWhileOpening.delete(threadId);
      this.#opening.delete(threadId);
      opened.resolve();
    }
    for (const event of ended) await this.observeTurnSettled(event);
    await session.done.promise;
  }

  async dispose() {
    if (!this.#lifetime.signal.aborted) this.#lifetime.abort(new Error("Thread compaction is reloading."));
    for (const session of [...this.#sessions.values()]) {
      await this.#fail(session, this.#lifetime.signal.reason).catch(() => {});
    }
    await Promise.allSettled([...this.#pending]);
  }

  #open(threadId: WorkbenchThreadId, turnId: WorkbenchTurnId, mode: Session["mode"]): Session {
    const session: Session = {
      threadId, turnId, mode, itemId: WorkbenchItemIdSchema.parse(this.ports.itemId?.() ?? randomUUID()),
      started: false, closing: false, continues: false, results: new Map(), notes: [], done: Promise.withResolvers<void>(),
    };
    // Settled by whoever finishes or fails the session; its waiter may already be gone.
    session.done.promise.catch(() => {});
    this.#sessions.set(threadId, session);
    return session;
  }

  #requireStarted(threadId: WorkbenchThreadId) {
    const session = this.#sessions.get(threadId);
    if (!session?.started) throw new Error("Call compaction_start first.");
    if (session.closing) throw new Error("This compaction is already finishing.");
    return session;
  }

  async #mark(session: Session, phase: "started" | "failed") {
    await this.ports.record({
      kind: "contextCompaction", itemId: session.itemId, threadId: session.threadId, turnId: session.turnId,
      phase, observedAt: this.ports.now(), reference: null,
    });
  }

  async #handoff(session: Session, narrativeFrom: string | null): Promise<ContextCompactionHandoff> {
    const { threadId } = session;
    const [template, narrative, state] = await Promise.all([
      this.ports.instruction(threadId, INSTRUCTIONS.handoff),
      this.ports.narrative(threadId, {
        from: narrativeFrom,
        maxPages: narrativeFrom ? COMPACTION_NARRATIVE_PAGES.explicit : COMPACTION_NARRATIVE_PAGES.default,
      }),
      this.ports.threadState(threadId),
    ]);
    const results = [...session.results].map(([id, text]) => wrapCompactionResult(id, text)).join("\n\n");
    const text = wrapCompactionHandoff(fill(template, {
      narrative: narrative.trim() || "(none)",
      results: results || "(none)",
      notes: session.notes.join("\n\n") || "(none)",
      state: state.trim(),
    }));
    return { narrativeFrom, text };
  }

  /**
   * Save the handoff and refreeze instructions before the session swap. Closing prevents the retiring turn's end from completing twice;
   * a failed swap fails this undelivered handoff and its message queue instead of delivering into the old session.
   */
  async #complete(session: Session, narrativeFrom: string | null) {
    session.closing = true;
    try {
      const handoff = await this.#handoff(session, narrativeFrom);
      if (!this.#owns(session)) return;
      await this.ports.record({
        kind: "contextCompaction", itemId: session.itemId, threadId: session.threadId, turnId: session.turnId,
        phase: "completed", observedAt: this.ports.now(), reference: null, handoff,
      });
    } catch (error) {
      if (!this.#owns(session)) return;
      await this.#fail(session, error);
      throw error;
    }
    this.#track(this.#takeOver(session));
  }

  async #takeOver(session: Session) {
    const { threadId } = session;
    try {
      const turn = await this.ports.latestTurn(threadId);
      if (!this.#owns(session)) return;
      if (turn?.live && turn.id === session.turnId) await this.ports.interrupt(threadId);
      if (!this.#owns(session)) return;
      await this.ports.replaceSession(threadId);
    } catch (error) {
      if (!this.#owns(session)) return;
      this.#warn(threadId, "fresh session", error);
      await this.#fail(session, error);
      return;
    }
    if (!this.#owns(session)) return;
    this.#close(session);
    session.done.resolve();
    if (!session.continues) return;
    try {
      const text = await this.ports.instruction(threadId, INSTRUCTIONS.continue);
      if (!this.#isCurrent()) return;
      await this.ports.continueTurn(threadId, createCompactionContinueInput(text), session.turnId);
    } catch (error) {
      if (this.#isCurrent()) this.#warn(threadId, "continuation", error);
    }
  }

  async #fail(session: Session, error: unknown) {
    if (this.#sessions.get(session.threadId) !== session) return;
    session.closing = true;
    try {
      await this.#mark(session, "failed");
    } catch (recordError) {
      this.#warn(session.threadId, "failure record", recordError);
    }
    this.#close(session);
    session.done.reject(error);
  }

  #close(session: Session) {
    if (this.#sessions.get(session.threadId) === session) this.#sessions.delete(session.threadId);
  }

  #owns(session: Session) {
    return this.#isCurrent() && this.#sessions.get(session.threadId) === session;
  }

  #isCurrent() {
    return !this.#lifetime.signal.aborted && this.ports.isCurrent();
  }

  /** Stop the turn, compact between turns, then continue the work on the fresh session. */
  async #force(threadId: WorkbenchThreadId) {
    if (this.#forcing.has(threadId)) return;
    this.#forcing.add(threadId);
    try {
      if (!(await this.ports.latestTurn(threadId))?.live) return;
      if (!this.#isCurrent()) return;
      await this.ports.interrupt(threadId);
      if (!this.#isCurrent()) return;
      await this.ports.compact(threadId);
      if (!this.#isCurrent()) return;
      const [text, latest] = await Promise.all([this.ports.instruction(threadId, INSTRUCTIONS.continue), this.ports.latestTurn(threadId)]);
      if (!this.#isCurrent()) return;
      if (latest && !latest.live) await this.ports.continueTurn(threadId, createCompactionContinueInput(text), latest.id);
    } catch (error) {
      if (this.#isCurrent()) this.#warn(threadId, "forced compaction", error);
    } finally {
      this.#forcing.delete(threadId);
    }
  }

  #track(work: Promise<unknown>) {
    const tracked = work.catch(() => {}).finally(() => { this.#pending.delete(tracked); });
    this.#pending.add(tracked);
  }

  #warn(threadId: string, step: string, error: unknown) {
    this.ports.log({ source: "THREAD", subject: `${threadId} compaction ${step}`, status: "failed", error });
  }
}
