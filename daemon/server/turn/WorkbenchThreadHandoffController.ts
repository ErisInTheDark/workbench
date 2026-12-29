/*
 * Exports:
 * - WorkbenchThreadHandoffPorts: provider-neutral turn, session, transcript, instruction and handoff-part ports.
 * - WorkbenchCompactionStoppedError / isWorkbenchCompactionStopped: a stop ended the compaction, matched by stable name.
 * - default WorkbenchThreadHandoffController: own agent-driven context compaction for every provider: context pressure (one notice,
 *   paced warnings and kept-short results past it, then a forced compaction at the selected window), the compaction session the
 *   `compaction_*` tools build (in the live turn or a hidden compaction turn), completion with a durable handoff before any interrupt,
 *   the move to a fresh native session, and the turn that continues the work, which the ended live turn's end waits for.
 *   A provider that compacts its own session (such as Antigravity's `/compact`) runs that as the hidden turn instead and keeps the
 *   session, is never forced (it compacts itself at its edge); only a provider switch then needs the handoff.
 *   When the current session cannot be replayed (a cold provider cache, or a usage-limited provider) it builds the handoff itself and runs the hidden turn on the fresh session, recovering context there;
 *   a failed or interrupted hidden turn resumes once while warm, then recovers the same way. A stop fails the compaction. Also gives
 *   compaction context for a hidden turn its provider resumed itself after a restart. The fresh session runs on the provider the thread's
 *   selection names, so compaction is also how a thread switches provider. Also answers whether a thread is compacting now, whether
 *   its large results are kept short, and whether a starting hidden turn must keep the applied profile because it runs on the session
 *   being compacted.
 */
import { randomUUID } from "node:crypto";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import { WorkbenchItemIdSchema, type WorkbenchItemId, type WorkbenchThreadId, type WorkbenchTurnId } from "workbench-shared/workbench/identity";
import type { WorkbenchHarness } from "workbench-shared/types";
import type { ContextCompactionProviderSwitch, UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import {
  COMPACTION_INCLUDED_RESULT_CHARACTERS, COMPACTION_KEPT_RESULT_TOKENS, COMPACTION_NARRATIVE_PAGES,
  createCompactionContinueInput, createCompactionRequestInput, wrapCompactionHandoff, wrapCompactionHandoffSection,
  wrapCompactionRecovery, wrapCompactionReminder, wrapCompactionResult, type ContextCompactionHandoff,
} from "workbench-shared/workbench/thread/thread-compaction-handoff";
import {
  readCompactionPressure, readCompactionWindow, type CompactionModel, type CompactionSelection,
} from "workbench-shared/workbench/thread/thread-compaction-window";
import type { WorkbenchThreadAdmissionTicket } from "../thread/WorkbenchThreadAdmissionController";
import { COMPACTION_RECOVERY_TOOLS } from "../lib/workbench/commands/compaction-command-definitions";
import { fillInstructionSlots } from "../lib/workbench/instructions/instruction-file-generation";
import type { WorkbenchTranscriptContextCompactionObservation } from "../database/transcript/workbench-transcript-types";
import type { WorkbenchTranscriptContextUsage } from "../database/transcript/WorkbenchTranscriptController";
import type { WorkbenchTranscriptTurnSettlement } from "../database/transcript/workbench-transcript-types";
import type WorkbenchHeldTurnEnds from "./WorkbenchHeldTurnEnds";

const INSTRUCTIONS = {
  request: "wb/compaction/request.md",
  notice: "wb/compaction/notice.md",
  warning: "wb/compaction/warning.md",
  procedure: "wb/compaction/procedure.md",
  continue: "wb/compaction/continue.md",
  resume: "wb/compaction/resume.md",
  handoff: "wb/compaction/handoff.md",
  recover: "wb/compaction/recover.md",
  recoveredHandoff: "wb/compaction/recovered-handoff.md",
  restarted: "wb/compaction/restarted.md",
} as const;

/** A stop ended the compaction; recognised by its stable name across reloaded generations. */
export class WorkbenchCompactionStoppedError extends Error {
  override readonly name = "WorkbenchCompactionStoppedError";
  constructor() { super("The compaction was stopped."); }
}

export function isWorkbenchCompactionStopped(error: unknown) {
  return error instanceof Error && error.name === "WorkbenchCompactionStoppedError";
}

export interface WorkbenchThreadHandoffPorts {
  /** The owning reload generation remains available, including before its disposal begins. */
  isCurrent(): boolean;
  /** The live turn a compaction ends belongs to it: its end waits until a turn continues the work, and applies when none does. */
  heldEnds: Pick<WorkbenchHeldTurnEnds, "stopping" | "settle">;
  /** The thread's newest turn and whether it still runs; null before any turn. */
  latestTurn(threadId: WorkbenchThreadId): Promise<{ id: WorkbenchTurnId; live: boolean } | null>;
  interrupt: (threadId: WorkbenchThreadId) => Promise<void>;
  /** Reserve a fresh native session on `provider` as the thread's next binding; every later turn runs there. */
  replaceSession(threadId: WorkbenchThreadId, provider: WorkbenchHarness): Promise<void>;
  /** The provider the thread's fresh session runs on: its selection's; with the applied profiles when that moves the thread. */
  readSwitch(threadId: WorkbenchThreadId): Promise<{ target: WorkbenchHarness; providerSwitch: ContextCompactionProviderSwitch | null }>;
  /** Whether the thread's current native session cannot serve a hidden turn: its provider's cache would miss, or it is usage limited. */
  replayUnavailable(threadId: WorkbenchThreadId): Promise<boolean>;
  /** The thread now runs on a fresh native session: what its context was told is reset before anything reaches it. */
  observeFreshSession(threadId: WorkbenchThreadId): Promise<void>;
  /** Full specs of the tools the thread's current context has not yet been shown; empty when it has seen them all. */
  revealTools(threadId: WorkbenchThreadId, toolIds: readonly string[]): Promise<string>;
  /** The current provider's own in-place compaction for the thread's session; null when it only compacts through a handoff. */
  nativeCompaction(threadId: WorkbenchThreadId): Promise<{ harness: WorkbenchHarness; input: UserInput[] } | null>;
  /** Start a hidden turn inside an admission the caller holds; it never changes thread lifecycle. */
  startCompactionTurn: (threadId: WorkbenchThreadId, input: UserInput[], admission: WorkbenchThreadAdmissionTicket) => Promise<WorkbenchTurnId>;
  /**
   * Start a hidden turn that continues the work, unless a turn runs or anything newer than `after` was admitted first. False when no
   * turn carries the work, such as when a due compaction held it for the user.
   */
  continueTurn(threadId: WorkbenchThreadId, input: UserInput[], after: WorkbenchTurnId): Promise<boolean>;
  /** Compact between turns through the thread's compaction admission and queue. */
  compact(threadId: WorkbenchThreadId): Promise<void>;
  /** Hold the thread's messages in its compaction queue until `done` settles, then deliver them to the fresh session. */
  queueBehind(threadId: WorkbenchThreadId, done: Promise<void>): Promise<void>;
  /** Live-turn context the provider places now or not at all. */
  offer(threadId: WorkbenchThreadId, text: string): Promise<void>;
  record(observation: WorkbenchTranscriptContextCompactionObservation): Promise<void>;
  /** A Library instruction file rendered for this thread's agent, runtime slots left as `{name}`. */
  instruction(threadId: WorkbenchThreadId, relativePath: string): Promise<string>;
  /** Narrative text, its first record's ref, and a line naming that start, why, and how to list records after and before it. */
  narrative(threadId: WorkbenchThreadId, start: { from: string | null; maxPages: number }): Promise<{ text: string; startRef: string | null; start: string }>;
  threadState(threadId: WorkbenchThreadId): Promise<string>;
  /** One of the thread's transcript items as its agent reads it; throws when the thread has no such stored item. */
  readResult(threadId: WorkbenchThreadId, itemId: string): Promise<string>;
  /** The running provider's models and the thread's current selection, read at each step so a changed window applies at once. */
  readWindowSource(threadId: WorkbenchThreadId): Promise<{ models: readonly CompactionModel[]; selection: CompactionSelection } | null>;
  now(): number;
  itemId?(): string;
  log: ProcessLogPort;
}

/** One running compaction: in the agent's live turn, or in a hidden compaction turn Workbench started between turns. */
interface Session {
  threadId: WorkbenchThreadId;
  itemId: WorkbenchItemId;
  /** The turn the item belongs to: the live turn, or the first hidden compaction turn. */
  itemTurnId: WorkbenchTurnId;
  /** The turn doing the work now; a resumed or recovering hidden turn replaces the first one. */
  turnId: WorkbenchTurnId;
  mode: "live" | "turn";
  /** The provider the fresh session runs on, fixed when the compaction opens. */
  target: WorkbenchHarness;
  providerSwitch: ContextCompactionProviderSwitch | null;
  /** Turn mode: the admission the hidden turns run inside. */
  admission: WorkbenchThreadAdmissionTicket | null;
  /** A failed hidden turn was already resumed once. */
  resumed: boolean;
  /** The agent called `compaction_start`. */
  started: boolean;
  /** Where `compaction_start` told the agent its narrative starts; finishing without a choice keeps that start. */
  narrativeStart: string | null;
  /** Completion is under way; later tool calls and turn ends change nothing. */
  closing: boolean;
  /** Live mode: the agent was stopped mid-task, so a turn continues its work on the fresh session. */
  continues: boolean;
  /**
   * The cache was cold: Workbench built this handoff itself and the hidden turn already runs on the fresh session that received it,
   * recovering context, so completion records nothing more and swaps no session.
   */
  recovery: ContextCompactionHandoff | null;
  results: Map<string, string>;
  notes: string[];
  /** What the compaction's admission waits for: the hidden turn's caller, or the live compaction's message queue. */
  done: PromiseWithResolvers<void>;
  /** The provider compacts its own session in the hidden turn; the thread keeps that session, with no handoff or retry. */
  native: WorkbenchHarness | null;
}

export default class WorkbenchThreadHandoffController {
  readonly #sessions = new Map<WorkbenchThreadId, Session>();
  /** Threads past the compaction notice, with the last notice or warning mark told; context back under the notice clears it. */
  readonly #marks = new Map<WorkbenchThreadId, number>();
  /** Threads Workbench is stopping to compact by force. */
  readonly #forcing = new Set<WorkbenchThreadId>();
  /** Threads whose hidden compaction turn is starting, until its session is open; tool calls from that turn wait for it. */
  readonly #opening = new Map<WorkbenchThreadId, Promise<void>>();
  /** Threads starting a hidden compaction turn whose id is not known yet. */
  readonly #unbound = new Set<WorkbenchThreadId>();
  /** Threads starting a hidden compaction turn on the session being compacted, whose provider cache must stay warm. */
  readonly #warm = new Set<WorkbenchThreadId>();
  /** Turn ends seen while a hidden compaction turn was opening; replayed once its session is open, so a quick turn still completes. */
  readonly #endedWhileOpening = new Map<WorkbenchThreadId, WorkbenchTranscriptTurnSettlement[]>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #lifetime = new AbortController();

  constructor(private readonly ports: WorkbenchThreadHandoffPorts) {}

  hasPendingWork() { return this.#sessions.size > 0 || this.#forcing.size > 0 || this.#pending.size > 0; }

  /** From a hidden compaction turn opening or `compaction_start` until the fresh session takes over or the compaction fails. */
  isCompacting(threadId: WorkbenchThreadId) {
    return this.#sessions.has(threadId) || this.#opening.has(threadId);
  }

  /** Compaction work turns never move thread lifecycle. */
  isCompactionTurn(threadId: WorkbenchThreadId, turnId: WorkbenchTurnId) {
    // Before its id is known, any turn the thread starts is the hidden compaction turn.
    if (this.#unbound.has(threadId)) return true;
    const session = this.#sessions.get(threadId);
    return session?.mode === "turn" && (session.turnId === turnId || session.itemTurnId === turnId);
  }

  /**
   * A hidden turn starting on the session being compacted applies the profile the thread's last turn applied: another model would
   * replay that session uncached, and a smaller window might not hold it. Recovery turns run on the fresh session and resolve normally.
   */
  keepsAppliedProfile(threadId: WorkbenchThreadId) {
    return this.#warm.has(threadId);
  }

  /** Each live model step: one notice, then a warning per new mark, until compaction starts; at the edge compact by force. */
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
    const source = await this.ports.readWindowSource(threadId);
    if (!this.#isCurrent()) return;
    const window = readCompactionWindow(source?.models ?? [], source?.selection ?? null, event.modelContextWindow);
    if (!window) return;
    const pressure = readCompactionPressure(event.contextTokens, window);
    if (pressure.kind === "none") {
      this.#marks.delete(threadId);
      return;
    }
    if (pressure.kind === "force") {
      // A provider compacting its own session does so at its own edge; forcing would cut its turn short and prompt it unasked.
      if (!await this.ports.nativeCompaction(threadId) && this.#isCurrent()) this.#track(this.#force(threadId));
      return;
    }
    if (pressure.mark <= (this.#marks.get(threadId) ?? -1)) return;
    this.#marks.set(threadId, pressure.mark);
    // Notices ask for `compaction_start`, which a provider compacting its own session refuses.
    if (await this.ports.nativeCompaction(threadId) || !this.#isCurrent()) return;
    const template = await this.ports.instruction(threadId, INSTRUCTIONS[pressure.kind]);
    if (!this.#isCurrent()) return;
    await this.ports.offer(threadId, wrapCompactionReminder(fillInstructionSlots(template, {
      "used.tokens": String(pressure.usedTokens),
      "left.tokens": String(pressure.leftTokens),
      "edge.tokens": String(pressure.edgeTokens),
      "kept.tokens": String(COMPACTION_KEPT_RESULT_TOKENS),
    })));
  }

  /** Past the compaction notice, large results reach the agent cut short so one step cannot overrun the edge. */
  keepsResults(threadId: WorkbenchThreadId) {
    return this.#marks.has(threadId);
  }

  /** `compaction_start`: open the item in the live turn, or mark the hidden compaction turn's work begun. Returns the procedure. */
  async start(threadId: WorkbenchThreadId) {
    await this.#opening.get(threadId);
    let session = this.#sessions.get(threadId);
    if (session?.closing) throw new Error("This compaction is already finishing.");
    if (session?.native) throw new Error("Your provider is compacting this session itself; there is no handoff to build.");
    if (session?.recovery) return await this.ports.instruction(threadId, INSTRUCTIONS.recover);
    if (!session) {
      const turn = await this.ports.latestTurn(threadId);
      if (!turn?.live) throw new Error("Compaction starts only inside a running turn.");
      const selection = await this.ports.readSwitch(threadId);
      if (!selection.providerSwitch && await this.ports.nativeCompaction(threadId)) {
        throw new Error("Your provider compacts this session itself; Workbench compacts it when the context fills.");
      }
      session = this.#open(threadId, turn.id, "live", { ...selection, admission: null });
      this.ports.heldEnds.stopping(threadId, turn.id);
      try {
        await this.#mark(session, "started");
      } catch (error) {
        this.#close(session);
        this.ports.heldEnds.settle(threadId, turn.id, false);
        throw error;
      }
      this.#track(this.ports.queueBehind(threadId, session.done.promise));
    }
    session.started = true;
    const [procedure, narrative] = await Promise.all([
      this.ports.instruction(threadId, INSTRUCTIONS.procedure),
      this.ports.narrative(threadId, { from: null, maxPages: COMPACTION_NARRATIVE_PAGES.default }),
    ]);
    session.narrativeStart = narrative.startRef;
    return fillInstructionSlots(procedure, { "narrative.start": narrative.start });
  }

  /** `compaction_include`: carry these tool results verbatim, within the total size cap. */
  async include(threadId: WorkbenchThreadId, itemIds: readonly string[]) {
    await this.#opening.get(threadId);
    const session = this.#requireHandoff(threadId);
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
    const session = this.#requireHandoff(threadId);
    session.notes.push(text.trim());
    return `Recorded note ${session.notes.length}.`;
  }

  /** `compaction_finish`: complete now; the fresh session takes over once this tool result is returned. */
  async finish(threadId: WorkbenchThreadId, narrativeFrom: string | null) {
    await this.#opening.get(threadId);
    const session = this.#requireStarted(threadId);
    session.continues = session.mode === "live";
    await this.#complete(session, narrativeFrom);
    return session.recovery ? "Context recovered. End your turn now."
      : "Compaction complete. End your turn now; your work continues on a fresh session with the handoff.";
  }

  /** A user or parent stop ends an open compaction as failed, so its queue is never delivered and the thread keeps its session. */
  async stop(threadId: WorkbenchThreadId) {
    await this.#opening.get(threadId);
    const session = this.#sessions.get(threadId);
    if (!session || session.closing) return;
    await this.#fail(session, new WorkbenchCompactionStoppedError());
  }

  /** Compaction context for a turn its provider resumed itself after a restart; null unless it is the open hidden compaction turn. */
  async restartNotice(threadId: WorkbenchThreadId, turnId: WorkbenchTurnId) {
    const session = this.#sessions.get(threadId);
    if (session?.mode !== "turn" || session.closing || session.turnId !== turnId) return null;
    return await this.ports.instruction(threadId, INSTRUCTIONS.restarted);
  }

  /** A compaction's turn ended: completion with what was recorded, or, when a hidden turn failed or was interrupted, a resume or recovery. */
  async observeTurnSettled(event: WorkbenchTranscriptTurnSettlement) {
    const ended = this.#endedWhileOpening.get(event.threadId);
    if (ended) {
      ended.push(event);
      return;
    }
    const session = this.#sessions.get(event.threadId);
    if (!session || session.closing || session.turnId !== event.turnId) return;
    if (session.native) {
      await (event.state === "completed" ? this.#completeInPlace(session) : this.#fail(session, new Error("The provider's compaction ended before it finished.")));
      return;
    }
    if (session.mode === "turn" && event.state !== "completed") {
      await this.#retry(session).catch(error => this.#fail(session, error));
      return;
    }
    await this.#complete(session, null).catch(error => this.#warn(event.threadId, "completion after turn end", error));
  }

  /**
   * Compact between turns inside the caller's admission, resolving once the thread runs on a fresh native session holding its handoff.
   * A warm cache runs a hidden compaction turn on the current session for the agent's handoff. A cold one would replay that whole
   * session uncached, and a usage-limited provider cannot run it at all, so Workbench builds the handoff itself, moves to the fresh session first, and the hidden turn recovers context there.
   * The fresh session runs on the provider the thread's selection names, so a staged provider switch happens here.
   */
  async compactInTurn(threadId: WorkbenchThreadId, admission: WorkbenchThreadAdmissionTicket) {
    if (this.#sessions.has(threadId)) throw new Error("This thread is already compacting.");
    const { target, providerSwitch } = await this.ports.readSwitch(threadId);
    // A provider that compacts its own session keeps it, so only a switch needs Workbench's handoff and fresh session.
    const native = providerSwitch ? null : await this.ports.nativeCompaction(threadId);
    if (native) {
      await this.#compactInPlace(threadId, native, admission, target);
      return;
    }
    const recovery = await this.ports.replayUnavailable(threadId) ? await this.#recoveryHandoff(threadId) : null;
    if (recovery) await this.#moveTo(threadId, target);
    const input = recovery ? await this.#recoveryInput(threadId, recovery)
      : createCompactionRequestInput(await this.ports.instruction(threadId, INSTRUCTIONS.request));
    const opened: { session?: Session } = {};
    try {
      await this.#startHiddenTurn(threadId, input, admission, !recovery, async turnId => {
        opened.session = this.#open(threadId, turnId, "turn", { target, providerSwitch, recovery, admission });
        await this.#mark(opened.session, "started");
      });
    } catch (error) {
      if (!opened.session && recovery) {
        await this.#deferRecovery(threadId, recovery, providerSwitch, error);
        return;
      }
      if (opened.session) this.#close(opened.session);
      await this.ports.interrupt(threadId).catch(() => {});
      throw error;
    }
    await opened.session!.done.promise;
  }

  /** Run the provider's own compaction as a hidden turn on the session, which the thread keeps once it completes. */
  async #compactInPlace(
    threadId: WorkbenchThreadId, native: { harness: WorkbenchHarness; input: UserInput[] },
    admission: WorkbenchThreadAdmissionTicket, target: WorkbenchHarness,
  ) {
    const opened: { session?: Session } = {};
    try {
      await this.#startHiddenTurn(threadId, native.input, admission, true, async turnId => {
        opened.session = this.#open(threadId, turnId, "turn", { target, providerSwitch: null, admission, native: native.harness });
        await this.#mark(opened.session, "started");
      });
    } catch (error) {
      if (opened.session) this.#close(opened.session);
      await this.ports.interrupt(threadId).catch(() => {});
      throw error;
    }
    await opened.session!.done.promise;
  }

  async #completeInPlace(session: Session) {
    session.closing = true;
    try {
      await this.ports.record({
        kind: "contextCompaction", itemId: session.itemId, threadId: session.threadId, turnId: session.itemTurnId,
        phase: "completed", observedAt: this.ports.now(), reference: null, inPlace: { harness: session.native! },
      });
    } catch (error) {
      if (!this.#owns(session)) return;
      await this.#fail(session, error);
      return;
    }
    if (!this.#owns(session)) return;
    this.#marks.delete(session.threadId);
    this.#close(session);
    session.done.resolve();
  }

  /**
   * Start a hidden turn inside `admission`, on the session being compacted when `warm`. Until `bind` has taken its id, any turn the
   * thread starts counts as compaction work, and turn ends seen meanwhile are replayed after, so a quick turn still completes.
   */
  async #startHiddenTurn(
    threadId: WorkbenchThreadId,
    input: UserInput[],
    admission: WorkbenchThreadAdmissionTicket,
    warm: boolean,
    bind: (turnId: WorkbenchTurnId) => void | Promise<void>,
  ) {
    const opened = Promise.withResolvers<void>();
    this.#opening.set(threadId, opened.promise);
    this.#endedWhileOpening.set(threadId, []);
    this.#unbound.add(threadId);
    if (warm) this.#warm.add(threadId);
    let ended: WorkbenchTranscriptTurnSettlement[];
    try {
      const turnId = await this.ports.startCompactionTurn(threadId, input, admission);
      this.#unbound.delete(threadId);
      this.#warm.delete(threadId);
      await bind(turnId);
    } finally {
      this.#unbound.delete(threadId);
      this.#warm.delete(threadId);
      ended = this.#endedWhileOpening.get(threadId) ?? [];
      this.#endedWhileOpening.delete(threadId);
      this.#opening.delete(threadId);
      opened.resolve();
    }
    for (const event of ended) await this.observeTurnSettled(event);
  }

  /**
   * A hidden compaction turn failed or was interrupted. While the cache is warm it resumes once on the same session, keeping what was
   * recorded; otherwise Workbench builds the handoff itself and recovers context on the fresh session. Only a recovery turn ending
   * early fails the compaction.
   */
  async #retry(session: Session) {
    const { threadId } = session;
    if (session.recovery || !session.admission) throw new Error("The compaction turn ended before it finished.");
    const admission = session.admission;
    if (!session.resumed && !await this.ports.replayUnavailable(threadId)) {
      session.resumed = true;
      try {
        const input = createCompactionRequestInput(await this.ports.instruction(threadId, INSTRUCTIONS.resume));
        await this.#startHiddenTurn(threadId, input, admission, true, turnId => { session.turnId = turnId; });
        return;
      } catch (error) {
        if (!this.#owns(session)) return;
        this.#warn(threadId, "resume", error);
      }
    }
    if (!this.#owns(session)) return;
    const recovery = await this.#recoveryHandoff(threadId);
    await this.#moveTo(threadId, session.target);
    session.recovery = recovery;
    session.started = true;
    try {
      await this.#startHiddenTurn(threadId, await this.#recoveryInput(threadId, recovery), admission, false, async turnId => {
        session.turnId = turnId;
        await this.#mark(session, "started");
      });
    } catch (error) {
      if (!this.#owns(session)) return;
      await this.#deferRecovery(threadId, recovery, session.providerSwitch, error, session);
      this.#close(session);
      session.done.resolve();
    }
  }

  /** Every later turn runs on a fresh native session on `provider`, whose context starts empty. */
  async #moveTo(threadId: WorkbenchThreadId, provider: WorkbenchHarness) {
    await this.ports.replaceSession(threadId, provider);
    await this.ports.observeFreshSession(threadId);
  }

  async #recoveryInput(threadId: WorkbenchThreadId, recovery: ContextCompactionHandoff) {
    return createCompactionRequestInput([
      await this.ports.instruction(threadId, INSTRUCTIONS.recover),
      await this.ports.revealTools(threadId, COMPACTION_RECOVERY_TOOLS),
      recovery.text,
    ].filter(Boolean).join("\n\n"));
  }

  async dispose() {
    if (!this.#lifetime.signal.aborted) this.#lifetime.abort(new Error("Thread compaction is reloading."));
    for (const session of [...this.#sessions.values()]) {
      await this.#fail(session, this.#lifetime.signal.reason).catch(() => {});
    }
    await Promise.allSettled([...this.#pending]);
  }

  #open(
    threadId: WorkbenchThreadId,
    turnId: WorkbenchTurnId,
    mode: Session["mode"],
    { target, providerSwitch, recovery = null, admission, native = null }: Pick<Session, "target" | "providerSwitch" | "admission"> & {
      recovery?: ContextCompactionHandoff | null;
      native?: WorkbenchHarness | null;
    },
  ): Session {
    const session: Session = {
      threadId, itemTurnId: turnId, turnId, mode, target, providerSwitch, admission, resumed: false, itemId: this.#newItemId(), recovery, native,
      // A recovery has no handoff to build, so it is under way from its first step.
      started: recovery !== null, narrativeStart: null, closing: false, continues: false, results: new Map(), notes: [],
      done: Promise.withResolvers<void>(),
    };
    // Settled by whoever finishes or fails the session; its waiter may already be gone.
    session.done.promise.catch(() => {});
    this.#sessions.set(threadId, session);
    return session;
  }

  #requireStarted(threadId: WorkbenchThreadId) {
    const session = this.#sessions.get(threadId);
    if (!session) throw new Error("No compaction is running; any earlier compaction already finished. Continue your task.");
    if (!session.started) throw new Error("Call compaction_start first.");
    if (session.closing) throw new Error("This compaction is already finishing.");
    return session;
  }

  #requireHandoff(threadId: WorkbenchThreadId) {
    const session = this.#requireStarted(threadId);
    if (session.recovery) throw new Error("This compaction recovers context; its handoff is already built. Run compaction_finish once recovered.");
    return session;
  }

  #newItemId() {
    return WorkbenchItemIdSchema.parse(this.ports.itemId?.() ?? randomUUID());
  }

  /**
   * A recovery's start carries its handoff, already received by the fresh session, so the item shows as recovery from the first moment.
   * A start also records the profiles a provider switch moves between, or the provider compacting its own session.
   */
  async #mark(session: Session, phase: "started" | "failed") {
    const recovery = phase === "started" && session.recovery;
    await this.ports.record({
      kind: "contextCompaction", itemId: session.itemId, threadId: session.threadId, turnId: session.itemTurnId,
      phase, observedAt: this.ports.now(), reference: null,
      ...recovery ? { handoff: recovery, handoffDelivered: true } : {},
      ...phase === "started" && session.providerSwitch ? { providerSwitch: session.providerSwitch } : {},
      ...phase === "started" && session.native ? { inPlace: { harness: session.native } } : {},
    });
  }

  async #recoveryHandoff(threadId: WorkbenchThreadId): Promise<ContextCompactionHandoff> {
    const [template, narrative, state] = await Promise.all([
      this.ports.instruction(threadId, INSTRUCTIONS.recoveredHandoff),
      this.ports.narrative(threadId, { from: null, maxPages: COMPACTION_NARRATIVE_PAGES.default }),
      this.ports.threadState(threadId),
    ]);
    return {
      narrativeFrom: null,
      text: wrapCompactionRecovery(fillInstructionSlots(template, {
        narrative: wrapCompactionHandoffSection("narrative", narrative.text), state: wrapCompactionHandoffSection("state", state),
      })),
    };
  }

  /**
   * The fresh session is in place but its recovery turn never started: record the compaction complete with its handoff pending, so
   * the thread's next admission opens the fresh session with it instead of leaving the agent without context. A compaction that
   * already has an item completes that one.
   */
  async #deferRecovery(
    threadId: WorkbenchThreadId,
    recovery: ContextCompactionHandoff,
    providerSwitch: ContextCompactionProviderSwitch | null,
    error: unknown,
    item?: Pick<Session, "itemId" | "itemTurnId">,
  ) {
    this.#warn(threadId, "recovery turn", error);
    const turnId = item?.itemTurnId ?? (await this.ports.latestTurn(threadId))?.id;
    if (!turnId) throw error;
    const base = { kind: "contextCompaction", itemId: item?.itemId ?? this.#newItemId(), threadId, turnId, reference: null } as const;
    await this.ports.record({
      ...base, phase: "started", observedAt: this.ports.now(), handoff: recovery, ...providerSwitch ? { providerSwitch } : {},
    });
    await this.ports.record({ ...base, phase: "completed", observedAt: this.ports.now() });
  }

  /** The narrative starts where the agent chose, else where `compaction_start` said, so a brief posted since cannot move it. */
  async #handoff(session: Session, narrativeFrom: string | null): Promise<ContextCompactionHandoff> {
    const { threadId } = session;
    const from = narrativeFrom ?? session.narrativeStart;
    const [template, narrative, state] = await Promise.all([
      this.ports.instruction(threadId, INSTRUCTIONS.handoff),
      this.ports.narrative(threadId, {
        from,
        maxPages: from ? COMPACTION_NARRATIVE_PAGES.explicit : COMPACTION_NARRATIVE_PAGES.default,
      }),
      this.ports.threadState(threadId),
    ]);
    const results = [...session.results].map(([id, text]) => wrapCompactionResult(id, text)).join("\n\n");
    const text = wrapCompactionHandoff(fillInstructionSlots(template, {
      narrative: wrapCompactionHandoffSection("narrative", narrative.text),
      results: wrapCompactionHandoffSection("results", results),
      notes: wrapCompactionHandoffSection("notes", session.notes.join("\n\n")),
      state: wrapCompactionHandoffSection("state", state),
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
      const handoff = session.recovery ? null : await this.#handoff(session, narrativeFrom);
      if (!this.#owns(session)) return;
      await this.ports.record({
        kind: "contextCompaction", itemId: session.itemId, threadId: session.threadId, turnId: session.itemTurnId,
        phase: "completed", observedAt: this.ports.now(), reference: null, ...handoff ? { handoff } : {},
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
      if (!session.recovery) await this.#moveTo(threadId, session.target);
    } catch (error) {
      if (!this.#owns(session)) return;
      this.#warn(threadId, "fresh session", error);
      await this.#fail(session, error);
      return;
    }
    if (!this.#owns(session)) return;
    this.#close(session);
    session.done.resolve();
    if (session.mode !== "live") return;
    let carried = false;
    try {
      if (!session.continues) return;
      const text = await this.ports.instruction(threadId, INSTRUCTIONS.continue);
      if (!this.#isCurrent()) return;
      carried = await this.ports.continueTurn(threadId, createCompactionContinueInput(text), session.turnId);
    } catch (error) {
      if (this.#isCurrent()) this.#warn(threadId, "continuation", error);
    } finally {
      this.ports.heldEnds.settle(threadId, session.itemTurnId, carried);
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
    if (session.mode === "live") this.ports.heldEnds.settle(session.threadId, session.itemTurnId, false);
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
    let stopped: WorkbenchTurnId | null = null;
    let carried = false;
    try {
      const live = await this.ports.latestTurn(threadId);
      if (!live?.live || !this.#isCurrent()) return;
      stopped = live.id;
      this.ports.heldEnds.stopping(threadId, stopped);
      await this.ports.interrupt(threadId);
      if (!this.#isCurrent()) return;
      await this.ports.compact(threadId);
      if (!this.#isCurrent()) return;
      const [text, latest] = await Promise.all([this.ports.instruction(threadId, INSTRUCTIONS.continue), this.ports.latestTurn(threadId)]);
      if (!this.#isCurrent()) return;
      carried = latest?.live === true
        || (latest !== null && await this.ports.continueTurn(threadId, createCompactionContinueInput(text), latest.id));
    } catch (error) {
      if (this.#isCurrent()) this.#warn(threadId, "forced compaction", error);
    } finally {
      if (stopped) this.ports.heldEnds.settle(threadId, stopped, carried);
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
