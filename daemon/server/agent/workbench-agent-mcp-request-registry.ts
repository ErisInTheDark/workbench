/*
 * Exports:
 * - WorkbenchAgentMcpPendingRequest: describe one active request for runtime-drain diagnostics.
 * - WorkbenchAgentMcpThreadWaitState: what one Workbench thread's active waits wait on, if anything.
 * - WorkbenchAgentMcpShellQueueEntry: one live shell's expensive-queue timing and the transcript references naming it.
 * - WorkbenchAgentMcpShellOutputEntry: one live shell's newest output and the transcript references naming it.
 * - WorkbenchAgentMcpYieldedShell: one transcript reference naming a still-running yielded shell, with its command.
 * - WorkbenchAgentMcpYieldedCallName: what a yielded call's waits name it by: a shell's command or another call's `server/tool`.
 * - WorkbenchAgentMcpShellLimit/WorkbenchAgentMcpShellPolicyStop: a parent's policy cap on one subagent shell, and a command it stopped.
 * - WorkbenchAgentBatchTurn: how a serial call's turn in its provider tool batch ended.
 * - WorkbenchAgentMcpUndeliveredMessage: one message admitted for a thread that its agent has not received; a sender marks an agent message,
 *   a server MCP events.
 * - WorkbenchAgentMcpRequestRegistry: own MCP request cancellation, steer interruption of waits and of shell and call yield windows (including
 *   those attaching while a message is undelivered, and windows opening late), user stops of shells and stoppable calls, shell queue skips,
 *   agent stops of yielded calls, yielded calls running on until collected or their turn ends, provider tool batches
 *   and serial call turns, wait, shell-queue and windowed live shell output and yield observation, reload-safe command re-entry, the current MCP
 *   tool generation, the exec node's shell runner, shell policy caps on shells and on calls that run none, with the stops a subagent's
 *   parent has yet to hear about, and the time cap on calls a compacting thread makes.
 * - getProcessWorkbenchAgentMcpRequestRegistry: access reload-stable process state through current module methods.
 * - WorkbenchAgentMcpSteerSource: what interrupted a wait: a user steer, an agent message or MCP events.
 * - isWorkbenchAgentMcpSteerInterruption: identify expected steer cancellation across module generations.
 * - readWorkbenchAgentMcpSteerSource: what a steer interruption came from.
 * - isWorkbenchAgentMcpCallStop: identify a deliberate stop of one shell command or stoppable call, by its user, its agent or its turn ending, across module generations.
 */
import { formatDuration } from "workbench-shared/workbench/format-duration";
import { logProcess } from "workbench-shared/process/process-log";
import {
  NativeThreadIdSchema,
  WorkbenchThreadIdSchema,
  type NativeThreadId,
  type WorkbenchThreadId,
} from "workbench-shared/workbench/identity";
import type { WorkbenchThreadWaitingFor } from "workbench-shared/workbench/thread/thread-state";
import {
  createWorkbenchAgentMcpRuntimeReloadInterruption,
  isWorkbenchAgentMcpRuntimeReloadInterruption,
  type WorkbenchAgentCommandRequest,
  type WorkbenchAgentMcpRuntimeDrainPolicy,
} from "../lib/workbench/commands/workbench-agent-command-definition";
import type { WorkbenchMcpToolGeneration } from "./workbench-mcp-ingress";
import type { WorkbenchShellRun, WorkbenchShellRunResult } from "../providers/provider-execution";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { WorkbenchShellObserver } from "../exec/WorkbenchShellRunner";

export type WorkbenchAgentMcpSteerSource =
  | { kind: "user" }
  | { kind: "agent"; threadId: string }
  | { kind: "events"; server: string };

type WorkbenchAgentMcpRequestId = number | string;
type WorkbenchAgentMcpClientScope = string;
type WorkbenchAgentMcpRuntimeOwner = object;
type WorkbenchAgentMcpRuntimeDrainPhase = "deadline" | "immediate";
type WorkbenchAgentMcpCommandExecutor = (
  request: WorkbenchAgentCommandRequest,
  signal: AbortSignal,
) => Promise<Response>;

interface WorkbenchAgentMcpCommandGeneration {
  controller: AbortController;
  execute: WorkbenchAgentMcpCommandExecutor;
  owner: object;
}

interface WorkbenchAgentMcpRequestEntry {
  controller: AbortController;
  deferredSteerInterruptions?: Map<WorkbenchThreadId, Error>;
  drainIndependent: boolean;
  owner: WorkbenchAgentMcpRuntimeOwner;
  policy: WorkbenchAgentMcpRuntimeDrainPolicy | null;
  /** Transcript references of the shell item this request runs; absent on requests that run no shell. */
  shellItemReferences?: readonly string[];
  /** Transcript references the user stops this request by: a shell's item, or a stoppable command's once its item exists. */
  stopReferences?: readonly string[];
  /** The command that shell item runs, so its waits can name it without the row; or a policy-capped call's command text. */
  shellCommand?: string;
  /** A yielding call's `server/tool`, so its waits can name it without the row. */
  callLabel?: string;
  /** Set once the shell waits for an expensive slot; kept after admission so the run timer starts there. */
  shellQueue?: { admittedAt: number | null; queuedAt: number; skip: AbortController };
  /** The newest output of the running shell, decoded across chunk boundaries; set once it prints. */
  shellOutput?: { decoders: Record<"stdout" | "stderr", StringDecoder>; tail: string };
  startedAt: number;
  /** Fixed for long waits; a shell is interruptible only while a call still waits on it in the expensive queue. */
  steerInterruptible?: boolean;
  /** It waits on its thread's own work (`shell_wait`), so steers end it but its thread never shows as waiting. */
  ownWork?: boolean;
  /** What its long wait waits on; absent reads as `other`. */
  waitsFor?: WorkbenchThreadWaitingFor;
  /** Set once its call yielded: the shell runs on, keyed by `shellId`, until it ends or its turn does. */
  background?: { shellId: string; discard: boolean };
  /** The parent's shell policy rule capping how long this subagent's command may run. */
  shellLimit?: WorkbenchAgentMcpShellLimit;
  /** Cancels the cap timer of a policy-capped call; shells are capped by their runner instead. */
  cancelShellLimit?: () => void;
  /** Cancels the timer stopping a call its compacting thread made. */
  cancelCompactionCap?: () => void;
  /** A yielding call before it yields; a steer aborts it so the call answers now while its work runs on. */
  yieldWindow?: AbortController;
  /**
   * Set while the window waits to open; absent reads as open, so entries an older generation stored keep their windows.
   * Its timer's cancel goes with it.
   */
  yieldWindowOpensLater?: { cancel: () => void };
  /** The provider's call id ordering this call in its tool batch. */
  toolUseKey?: string;
  /** Pre-patch process state retained only until its live request unregisters. */
  threadId?: string;
  workbenchThreadId?: WorkbenchThreadId;
  toolName: string;
}

interface WorkbenchAgentMcpRuntimeOwnerState {
  phase: "active" | WorkbenchAgentMcpRuntimeDrainPhase;
  released: boolean;
}

interface WorkbenchAgentMcpToolGenerationSlot {
  generation: WorkbenchMcpToolGeneration;
  owner: object;
}

type WorkbenchAgentMcpShellRunner = (
  run: WorkbenchShellRun, signal: AbortSignal, observer?: WorkbenchShellObserver,
) => Promise<WorkbenchShellRunResult>;

export interface WorkbenchAgentMcpUndeliveredMessage {
  senderThreadId?: string;
  /** The MCP server whose events the message carries. */
  senderServer?: string;
}

type WorkbenchAgentMcpUndeliveredMessageReader = (threadId: WorkbenchThreadId) => Promise<readonly WorkbenchAgentMcpUndeliveredMessage[]>;

interface WorkbenchAgentMcpRequestRegistryState {
  commandGeneration: WorkbenchAgentMcpCommandGeneration | null;
  /** The MCP generation that serves requests; held here so in-flight requests never capture one. */
  toolGeneration: WorkbenchAgentMcpToolGenerationSlot | null;
  toolGenerationWaiters: Set<() => void>;
  /** The exec node's entry for running prepared shells; it leases only that node for each command. */
  shellRunner: { owner: object; run: WorkbenchAgentMcpShellRunner } | null;
  shellRunnerWaiters: Set<() => void>;
  /** The core node's read of a thread's undelivered messages; absent while it reloads. */
  undeliveredMessages: { owner: object; read: WorkbenchAgentMcpUndeliveredMessageReader } | null;
  disposed: boolean;
  exitHookInstalled: boolean;
  threadWaitListeners: Set<(state: WorkbenchAgentMcpThreadWaitState | WorkbenchAgentMcpLegacyThreadWaitState) => void>;
  shellQueueListeners: Set<(threadId: WorkbenchThreadId) => void>;
  shellOutputListeners: Set<(threadId: WorkbenchThreadId) => void>;
  /** At most one pending output notification per thread; a burst of chunks publishes once per window. */
  shellOutputPublications: Map<WorkbenchThreadId, () => void>;
  /** Each thread's current provider tool batch, in the order the model issued its calls. */
  toolBatches: Map<WorkbenchThreadId, WorkbenchAgentToolBatch>;
  batchTurnWaiters: Set<WorkbenchAgentBatchTurnWaiter>;
  /** Steers that arrived while the thread still ran a call; they interrupt its queued waits once that ends. */
  heldSteers: Map<WorkbenchThreadId, WorkbenchAgentHeldSteer>;
  ownerStates: WeakMap<WorkbenchAgentMcpRuntimeOwner, WorkbenchAgentMcpRuntimeOwnerState>;
  requestsByClient: Map<WorkbenchAgentMcpClientScope, Map<WorkbenchAgentMcpRequestId, WorkbenchAgentMcpRequestEntry>>;
  /** Finished yielded calls awaiting `shell_wait`, by call id; their running entries live under the background scope. */
  backgroundResults: Map<string, { threadId: WorkbenchThreadId | null; result: CallToolResult; command?: string; callLabel?: string }>;
  backgroundWaiters: Set<() => void>;
  /** Commands each subagent's shell policy stopped that its parent has not been told about yet. */
  shellPolicyStops: Map<WorkbenchThreadId, WorkbenchAgentMcpShellPolicyStop[]>;
}

/** `skipped`: an earlier call in the batch failed, other than a file edit before a file edit. `interrupted`: a steer arrived first. */
export type WorkbenchAgentBatchTurn = "ready" | "skipped" | "interrupted";

interface WorkbenchAgentToolBatch {
  /** The provider message that issued the calls; later parts of the same message extend the batch. */
  id: string;
  /** The provider's call ids, in issue order; MCP requests carry the same ids. */
  keys: string[];
  /** Native file edits are independent of each other, so one failing never skips another. */
  fileEdits: Set<string>;
  failed: Set<string>;
  settled: Set<string>;
}

interface WorkbenchAgentHeldSteer {
  source: WorkbenchAgentMcpSteerSource;
  excludedToolNames: string[];
}

/** Process state outlives module generations: a held steer another generation stored in another shape is none. */
function readHeldSteer(stored: WorkbenchAgentHeldSteer | undefined) {
  return stored && typeof stored.source === "object" && Array.isArray(stored.excludedToolNames) ? stored : null;
}

function isQueuedShell(entry: WorkbenchAgentMcpRequestEntry) {
  return entry.shellQueue !== undefined && entry.shellQueue.admittedAt === null;
}

/** A queued shell never started, so a steer cancels it instead of yielding it. */
function hasOpenYieldWindow(entry: WorkbenchAgentMcpRequestEntry) {
  return entry.yieldWindow !== undefined && !entry.yieldWindowOpensLater && !entry.yieldWindow.signal.aborted
    && !entry.controller.signal.aborted && !isQueuedShell(entry);
}

/** Batch calls held behind earlier calls and waits on the thread's own work never count; only a real long wait does. */
function marksThreadWait(entry: WorkbenchAgentMcpRequestEntry) {
  return entry.steerInterruptible === true && entry.ownWork !== true;
}

function takesSteer(entry: WorkbenchAgentMcpRequestEntry) {
  return !entry.controller.signal.aborted && (entry.steerInterruptible === true || hasOpenYieldWindow(entry));
}

interface WorkbenchAgentBatchTurnWaiter {
  /** The waiting call's own key in its tool batch. */
  key: string;
  threadId: WorkbenchThreadId | null;
  toolName: string;
  wake(): void;
  interrupt(): void;
}

interface WorkbenchAgentMcpRequestRegistrationOptions {
  owner: WorkbenchAgentMcpRuntimeOwner;
  policy?: WorkbenchAgentMcpRuntimeDrainPolicy;
  /** The shell's transcript item: its thread when known, every reference that names the item, and any policy cap on its run. */
  shellItem?: { threadId?: WorkbenchThreadId; references: readonly string[]; command?: string; limit?: WorkbenchAgentMcpShellLimit };
  steerInterruptible?: boolean;
  ownWork?: boolean;
  waitsFor?: WorkbenchThreadWaitingFor;
  toolName: string;
  /** The provider's call id ordering this call in its tool batch. */
  toolUseKey?: string;
  /** The call may yield once its window opens, so a steer then ends its wait early instead of being held behind it. */
  yields?: { opensAfterMs: number };
  /** A yielding call's `server/tool`, which its waits name it by. */
  callLabel?: string;
}

export interface WorkbenchAgentMcpPendingRequest {
  ageMs: number;
  policy: WorkbenchAgentMcpRuntimeDrainPolicy | null;
  toolName: string;
}

export interface WorkbenchAgentMcpThreadWaitState {
  identityKind: "workbench";
  threadId: WorkbenchThreadId;
  /** The one thing every active wait waits on, `other` when they differ, or null without any. */
  waitingFor: WorkbenchThreadWaitingFor | null;
}

export interface WorkbenchAgentMcpShellQueueEntry {
  admittedAt: number | null;
  itemReferences: string[];
  queuedAt: number;
}

export interface WorkbenchAgentMcpShellOutputEntry {
  itemReferences: string[];
  tail: string;
}

export interface WorkbenchAgentMcpYieldedShell {
  reference: string;
  /** Null for shells that yielded before their command was kept. */
  command: string | null;
}

export type WorkbenchAgentMcpYieldedCallName = { command: string } | { call: string };

export interface WorkbenchAgentMcpShellLimit {
  limitMs: number;
  label: string;
  /** What the stopped command's agent reads. */
  reason: string;
}

export interface WorkbenchAgentMcpShellPolicyStop {
  command: string;
  limitMs: number;
  label: string;
}

/** A thread keeps at most this many untold policy stops; older ones give way. */
const MAX_SHELL_POLICY_STOPS = 20;

interface WorkbenchAgentMcpLegacyThreadWaitState {
  threadId: string;
  toolNames: string[];
}

const PROCESS_REGISTRY_KEY = Symbol.for("workbench.agentMcpRequestRegistry.v2");
/** A running shell row shows this much of its newest output; its completed item carries all of it. */
const SHELL_OUTPUT_TAIL_CHARS = 16_384;
/** Live output publishes at most this often per thread, so a chatty command cannot flood thread observers. */
const SHELL_OUTPUT_PUBLISH_MS = 250;
/** A provider declares a batch as its message streams, which may trail the call's own request only briefly. */
const UNDECLARED_BATCH_GRACE_MS = 5_000;
const STEER_INTERRUPTION_KEY = Symbol.for("workbench.agentMcpSteerInterruption.v1");
const STEER_SOURCE_KEY = Symbol.for("workbench.agentMcpSteerSource.v1");
/** Yielded shells keep running under this client scope once their call has answered. */
const BACKGROUND_CLIENT_SCOPE = "background-shells";
/** Message waits answer agent messages and events themselves; shell and call time is work, never a wait on either. */
const AGENT_MESSAGE_IGNORED_TOOLS = ["message_wait", "shell", "shell_wait", "shell_stop", "mcp_call"] as const;

function createWorkbenchAgentMcpSteerInterruption(source: WorkbenchAgentMcpSteerSource) {
  const error = new Error("Wait interrupted.");
  Reflect.set(error, STEER_INTERRUPTION_KEY, true);
  Reflect.set(error, STEER_SOURCE_KEY, source);
  return error;
}

export function isWorkbenchAgentMcpSteerInterruption(error: unknown): error is Error {
  return error instanceof Error && Reflect.get(error, STEER_INTERRUPTION_KEY) === true;
}

/** Null for an interruption an older module generation made, which says what interrupted it in its message instead. */
export function readWorkbenchAgentMcpSteerSource(error: Error): WorkbenchAgentMcpSteerSource | null {
  const source: unknown = Reflect.get(error, STEER_SOURCE_KEY);
  return typeof source === "object" && source !== null && "kind" in source ? source as WorkbenchAgentMcpSteerSource : null;
}

const CALL_STOP_KEY = Symbol.for("workbench.agentMcpUserStop.v1");

function createCallStop(message: string) {
  const error = new Error(message);
  Reflect.set(error, CALL_STOP_KEY, true);
  return error;
}

export function isWorkbenchAgentMcpCallStop(error: unknown) {
  return error instanceof Error && Reflect.get(error, CALL_STOP_KEY) === true;
}

function createState(): WorkbenchAgentMcpRequestRegistryState {
  return {
    commandGeneration: null,
    toolGeneration: null,
    toolGenerationWaiters: new Set(),
    shellRunner: null,
    shellRunnerWaiters: new Set(),
    undeliveredMessages: null,
    disposed: false,
    exitHookInstalled: false,
    threadWaitListeners: new Set(),
    shellQueueListeners: new Set(),
    shellOutputListeners: new Set(),
    shellOutputPublications: new Map(),
    toolBatches: new Map(),
    batchTurnWaiters: new Set(),
    heldSteers: new Map(),
    ownerStates: new WeakMap(),
    requestsByClient: new Map(),
    backgroundResults: new Map(),
    backgroundWaiters: new Set(),
    shellPolicyStops: new Map(),
  };
}

function disposeState(state: WorkbenchAgentMcpRequestRegistryState, reason: string) {
  if (state.disposed) return;
  state.disposed = true;
  state.commandGeneration?.controller.abort(new Error(reason));
  state.commandGeneration = null;
  state.toolGeneration = null;
  for (const wake of [...state.toolGenerationWaiters]) wake();
  state.shellRunner = null;
  for (const wake of [...state.shellRunnerWaiters]) wake();
  state.undeliveredMessages = null;
  for (const requests of state.requestsByClient.values()) {
    for (const entry of requests.values()) {
      if (!entry.controller.signal.aborted) entry.controller.abort(new Error(reason));
    }
  }
  state.requestsByClient.clear();
  state.threadWaitListeners.clear();
  state.shellQueueListeners.clear();
  state.shellOutputListeners.clear();
  for (const cancel of state.shellOutputPublications.values()) cancel();
  state.shellOutputPublications.clear();
  state.toolBatches.clear();
  state.heldSteers.clear();
  for (const waiter of [...state.batchTurnWaiters]) waiter.wake();
  state.backgroundResults.clear();
  for (const wake of [...state.backgroundWaiters]) wake();
  state.shellPolicyStops.clear();
  state.ownerStates = new WeakMap();
}

function getProcessState() {
  let state = Reflect.get(globalThis, PROCESS_REGISTRY_KEY) as WorkbenchAgentMcpRequestRegistryState | undefined;
  if (!state) {
    state = createState();
    Reflect.set(globalThis, PROCESS_REGISTRY_KEY, state);
  }
  state.commandGeneration ??= null;
  // Process state outlives module generations, so fields added later start empty on older state.
  state.toolGeneration ??= null;
  state.toolGenerationWaiters ??= new Set();
  state.shellRunner ??= null;
  state.shellRunnerWaiters ??= new Set();
  state.undeliveredMessages ??= null;
  state.threadWaitListeners ??= new Set();
  state.shellQueueListeners ??= new Set();
  state.shellOutputListeners ??= new Set();
  state.shellOutputPublications ??= new Map();
  state.toolBatches ??= new Map();
  state.batchTurnWaiters ??= new Set();
  state.heldSteers ??= new Map();
  state.backgroundResults ??= new Map();
  state.backgroundWaiters ??= new Set();
  state.shellPolicyStops ??= new Map();
  if (!state.exitHookInstalled) {
    state.exitHookInstalled = true;
    process.once("exit", () => disposeState(state, "Workbench daemon is shutting down."));
  }
  return state;
}

function phaseCancels(policy: WorkbenchAgentMcpRuntimeDrainPolicy | null, phase: WorkbenchAgentMcpRuntimeDrainPhase) {
  return policy === "abort-immediately" || (policy === "abort-at-deadline" && phase === "deadline");
}

export class WorkbenchAgentMcpRequestRegistry {
  constructor(
    private readonly state = createState(),
    private readonly now: () => number = Date.now,
    private readonly schedule: (publish: () => void, delayMs: number) => () => void = (publish, delayMs) => {
      const timer = setTimeout(publish, delayMs);
      return () => clearTimeout(timer);
    },
  ) {}

  register(
    clientScope: WorkbenchAgentMcpClientScope,
    requestId: WorkbenchAgentMcpRequestId,
    options: WorkbenchAgentMcpRequestRegistrationOptions,
  ) {
    if (this.state.disposed) throw new Error("Workbench MCP request registry is disposed.");
    const ownerState = this.state.ownerStates.get(options.owner) ?? { phase: "active", released: false };
    if (ownerState.released) throw new Error("Workbench MCP runtime owner is disposed.");
    this.state.ownerStates.set(options.owner, ownerState);
    const requests = this.state.requestsByClient.get(clientScope) ?? new Map<WorkbenchAgentMcpRequestId, WorkbenchAgentMcpRequestEntry>();
    if (requests.has(requestId)) throw new Error(`Workbench MCP request ID is already active for client ${clientScope}: ${requestId}`);
    const entry: WorkbenchAgentMcpRequestEntry = {
      controller: new AbortController(),
      drainIndependent: false,
      owner: options.owner,
      policy: options.policy ?? null,
      startedAt: this.now(),
      steerInterruptible: options.steerInterruptible,
      ...(options.ownWork ? { ownWork: true } : {}),
      ...(options.waitsFor ? { waitsFor: options.waitsFor } : {}),
      toolName: options.toolName,
      ...(options.shellItem?.references.length
        ? { shellItemReferences: [...options.shellItem.references], stopReferences: [...options.shellItem.references] } : {}),
      ...(options.shellItem?.command ? { shellCommand: options.shellItem.command } : {}),
      ...(options.shellItem?.limit ? { shellLimit: options.shellItem.limit } : {}),
      ...(options.shellItem?.threadId ? { workbenchThreadId: WorkbenchThreadIdSchema.parse(options.shellItem.threadId) } : {}),
      ...(options.yields ? { yieldWindow: new AbortController() } : {}),
      ...(options.callLabel ? { callLabel: options.callLabel } : {}),
      ...(options.toolUseKey ? { toolUseKey: options.toolUseKey } : {}),
    };
    requests.set(requestId, entry);
    this.state.requestsByClient.set(clientScope, requests);
    if (ownerState.phase !== "active" && phaseCancels(entry.policy, ownerState.phase)) {
      entry.controller.abort(new Error("Workbench MCP tool call was cancelled for runtime reload."));
    }
    if (options.yields && options.yields.opensAfterMs > 0) {
      entry.yieldWindowOpensLater = {
        cancel: this.schedule(() => {
          entry.yieldWindowOpensLater = undefined;
          // Steers that arrived meanwhile were held for the agent; the window takes them now.
          this.replayUndeliveredMessages(entry);
        }, options.yields.opensAfterMs),
      };
    } else if (entry.yieldWindow) {
      this.replayUndeliveredMessages(entry);
    }
    return {
      /**
       * Caps a call that runs no shell by its thread's shell policy, stopping it as its runner stops a capped shell. A
       * call re-entering after reload keeps its first cap, so the cap runs from the original call.
       */
      capByShellPolicy: (limit: WorkbenchAgentMcpShellLimit, command: string) => {
        if (entry.shellLimit) return;
        entry.shellLimit = limit;
        entry.shellCommand = command;
        entry.cancelShellLimit = this.schedule(() => {
          if (!entry.controller.signal.aborted) entry.controller.abort(this.recordShellPolicyStop(entry));
        }, limit.limitMs);
      },
      /** Stops a call its compacting thread made once `limitMs` passes, saying why; the first cap stands. */
      capWhileCompacting: (limitMs: number, reason: string) => {
        if (entry.cancelCompactionCap) return;
        entry.cancelCompactionCap = this.schedule(() => {
          if (!entry.controller.signal.aborted) entry.controller.abort(createCallStop(reason));
        }, limitMs);
      },
      earlyYield: entry.yieldWindow?.signal,
      markDrainIndependent: () => { entry.drainIndependent = true; },
      /**
       * A call that waits only part of the time (an edit apply blocked by claims) is a long wait only while waiting, as a queued shell
       * is: steers and undelivered messages end that stretch, never the work around it.
       */
      waitPhase: (waiting: boolean) => {
        if (entry.controller.signal.aborted || entry.steerInterruptible === waiting) return;
        entry.steerInterruptible = waiting;
        if (entry.workbenchThreadId) this.notifyThreadWaits(entry.workbenchThreadId);
        if (waiting) this.replayUndeliveredMessages(entry);
      },
      /** Lets the user stop this request from the transcript item these references name. */
      setStopReferences: (references: readonly string[]) => {
        if (references.length) entry.stopReferences = [...references];
      },
      setWorkbenchThreadId: (threadId: WorkbenchThreadId) => {
        const workbenchThreadId = WorkbenchThreadIdSchema.parse(threadId);
        if (entry.workbenchThreadId === workbenchThreadId) return;
        if (entry.workbenchThreadId) throw new Error("Workbench MCP request thread identity cannot change.");
        entry.workbenchThreadId = workbenchThreadId;
        const deferredInterruption = entry.deferredSteerInterruptions?.get(workbenchThreadId);
        entry.deferredSteerInterruptions = undefined;
        // A queued shell may have been admitted since the steer; only a still-interruptible request takes it.
        if (deferredInterruption && entry.steerInterruptible && !entry.controller.signal.aborted) {
          entry.controller.abort(deferredInterruption);
        }
        if (entry.steerInterruptible && !entry.controller.signal.aborted) this.notifyThreadWaits(workbenchThreadId);
        if (takesSteer(entry)) this.replayUndeliveredMessages(entry);
        if (entry.shellQueue) this.notifyShellQueue(workbenchThreadId);
        if (entry.shellOutput) this.scheduleShellOutput(workbenchThreadId);
      },
      ...(options.shellItem ? { shellQueue: this.shellQueueTicket(entry) } : {}),
      signal: entry.controller.signal,
      // A yielded shell has moved to the background scope; its call's unregister then finds nothing.
      unregister: () => this.removeEntry(clientScope, requestId, entry),
    };
  }

  private removeEntry(clientScope: WorkbenchAgentMcpClientScope, key: WorkbenchAgentMcpRequestId, entry: WorkbenchAgentMcpRequestEntry) {
    entry.cancelShellLimit?.();
    entry.cancelShellLimit = undefined;
    entry.cancelCompactionCap?.();
    entry.cancelCompactionCap = undefined;
    entry.yieldWindowOpensLater?.cancel();
    entry.yieldWindowOpensLater = undefined;
    const requests = this.state.requestsByClient.get(clientScope);
    if (!requests || requests.get(key) !== entry) return;
    requests.delete(key);
    if (requests.size === 0) this.state.requestsByClient.delete(clientScope);
    if (entry.steerInterruptible && entry.workbenchThreadId) this.notifyThreadWaits(entry.workbenchThreadId);
    if (entry.shellQueue && entry.workbenchThreadId) this.notifyShellQueue(entry.workbenchThreadId);
    // The finished item carries the whole output and its yield; its live state leaves now rather than one window later.
    if ((entry.shellOutput || entry.background) && entry.workbenchThreadId) this.publishShellOutput(entry.workbenchThreadId);
    if (entry.workbenchThreadId) this.releaseHeldSteer(entry.workbenchThreadId);
  }

  /**
   * The call `requestId` answered before its work ended: a shell's command or another call runs on, keeping its row's stop
   * and live output, freeing the request id, and no longer counting as a running call or a wait. Its id is its row's item
   * id, so the transcript can show the `shell_wait` that collects it on that row.
   */
  backgroundCall(clientScope: WorkbenchAgentMcpClientScope, requestId: WorkbenchAgentMcpRequestId) {
    const requests = this.state.requestsByClient.get(clientScope);
    const entry = requests?.get(requestId);
    if (!requests || !entry || entry.controller.signal.aborted) throw new Error("Only a running call can yield.");
    const shellId = (entry.shellItemReferences ?? entry.stopReferences)?.[0] ?? randomUUID();
    requests.delete(requestId);
    if (requests.size === 0) this.state.requestsByClient.delete(clientScope);
    const wasWaiting = entry.steerInterruptible === true;
    entry.background = { shellId, discard: false };
    entry.steerInterruptible = false;
    entry.yieldWindow = undefined;
    entry.yieldWindowOpensLater?.cancel();
    entry.yieldWindowOpensLater = undefined;
    const background = this.state.requestsByClient.get(BACKGROUND_CLIENT_SCOPE) ?? new Map();
    background.set(shellId, entry);
    this.state.requestsByClient.set(BACKGROUND_CLIENT_SCOPE, background);
    if (entry.workbenchThreadId) {
      if (wasWaiting) this.notifyThreadWaits(entry.workbenchThreadId);
      this.releaseHeldSteer(entry.workbenchThreadId);
      this.publishShellOutput(entry.workbenchThreadId);
    }
    return shellId;
  }

  /** Every transcript reference naming a still-running shell of `threadId` whose call already answered, with its command. */
  readYieldedShells(threadId: WorkbenchThreadId): WorkbenchAgentMcpYieldedShell[] {
    return [...this.state.requestsByClient.get(BACKGROUND_CLIENT_SCOPE)?.values() ?? []].flatMap(entry =>
      entry.workbenchThreadId === threadId
        ? (entry.shellItemReferences ?? []).map(reference => ({ reference, command: entry.shellCommand ?? null }))
        : []);
  }

  /** What the waits of a yielded call that is running or finished but not yet collected name it by. */
  readBackgroundCallName(shellId: string): WorkbenchAgentMcpYieldedCallName | null {
    const running = this.state.requestsByClient.get(BACKGROUND_CLIENT_SCOPE)?.get(shellId);
    const finished = running ? undefined : this.state.backgroundResults.get(shellId);
    const command = running ? running.shellCommand : finished?.command;
    if (command) return { command };
    const call = running ? running.callLabel : finished?.callLabel;
    return call ? { call } : null;
  }

  /** The newest output of a yielded shell, for the answer its call gives; other calls print none. */
  readBackgroundCallTail(shellId: string) {
    return this.state.requestsByClient.get(BACKGROUND_CLIENT_SCOPE)?.get(shellId)?.shellOutput?.tail ?? "";
  }

  /** A yielded call ended: keep its row's result for `shell_wait`, unless its turn already ended. */
  finishBackgroundCall(shellId: string, result: CallToolResult) {
    const entry = this.state.requestsByClient.get(BACKGROUND_CLIENT_SCOPE)?.get(shellId);
    if (!entry) return;
    this.removeEntry(BACKGROUND_CLIENT_SCOPE, shellId, entry);
    if (entry.background?.discard) return;
    this.state.backgroundResults.set(shellId, {
      threadId: entry.workbenchThreadId ?? null, result,
      ...(entry.shellCommand ? { command: entry.shellCommand } : {}),
      ...(entry.callLabel ? { callLabel: entry.callLabel } : {}),
    });
    for (const wake of [...this.state.backgroundWaiters]) wake();
  }

  /** Hand a yielded call's result to its own thread once, waiting while it still runs. */
  async awaitBackgroundCall(shellId: string, threadId: WorkbenchThreadId, signal: AbortSignal): Promise<CallToolResult> {
    for (;;) {
      signal.throwIfAborted();
      if (this.state.disposed) throw new Error("Workbench MCP request registry is disposed.");
      const finished = this.state.backgroundResults.get(shellId);
      if (finished && finished.threadId === threadId) {
        this.state.backgroundResults.delete(shellId);
        return finished.result;
      }
      const running = this.state.requestsByClient.get(BACKGROUND_CLIENT_SCOPE)?.get(shellId);
      if (!running || running.workbenchThreadId !== threadId) {
        throw new Error(`No yielded call ${shellId} is waiting for this thread: it was already collected, or its turn ended.`);
      }
      await new Promise<void>(resolve => {
        const wake = () => {
          this.state.backgroundWaiters.delete(wake);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        this.state.backgroundWaiters.add(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
    }
  }

  /** A turn ended: its yielded calls stop, and nobody can collect them any more. */
  stopBackgroundCalls(threadId: WorkbenchThreadId) {
    let stopped = 0;
    for (const entry of this.state.requestsByClient.get(BACKGROUND_CLIENT_SCOPE)?.values() ?? []) {
      if (entry.workbenchThreadId !== threadId || !entry.background) continue;
      entry.background.discard = true;
      if (entry.controller.signal.aborted) continue;
      entry.controller.abort(createCallStop(`Stopped when its turn ended, after ${formatDuration(this.now() - entry.startedAt)}.`));
      stopped += 1;
    }
    for (const [shellId, finished] of this.state.backgroundResults) {
      if (finished.threadId === threadId) this.state.backgroundResults.delete(shellId);
    }
    for (const wake of [...this.state.backgroundWaiters]) wake();
    return stopped;
  }

  /** The agent stops one of its own yielded calls; its row then records the stop as a user's stop would. */
  stopYieldedCall(threadId: WorkbenchThreadId, shellId: string) {
    const entry = this.state.requestsByClient.get(BACKGROUND_CLIENT_SCOPE)?.get(shellId);
    if (!entry || entry.workbenchThreadId !== threadId || entry.controller.signal.aborted) return false;
    const noun = entry.shellItemReferences ? "command" : "call";
    entry.controller.abort(createCallStop(`The agent stopped this ${noun} after ${formatDuration(this.now() - entry.startedAt)}.`));
    return true;
  }

  /** A policy limit ran out: remember the stop for the parent and give the runner the error its command ends with. */
  private recordShellPolicyStop(entry: WorkbenchAgentMcpRequestEntry) {
    const limit = entry.shellLimit!;
    if (entry.workbenchThreadId) {
      const stops = this.state.shellPolicyStops.get(entry.workbenchThreadId) ?? [];
      stops.push({ command: entry.shellCommand ?? "", limitMs: limit.limitMs, label: limit.label });
      this.state.shellPolicyStops.set(entry.workbenchThreadId, stops.slice(-MAX_SHELL_POLICY_STOPS));
    }
    return createCallStop(limit.reason);
  }

  /** The policy stops of `threadId` not yet reported to its parent; reading them reports them. */
  takeShellPolicyStops(threadId: WorkbenchThreadId): WorkbenchAgentMcpShellPolicyStop[] {
    const stops = this.state.shellPolicyStops.get(threadId) ?? [];
    this.state.shellPolicyStops.delete(threadId);
    return stops;
  }

  /**
   * Records a shell's expensive-queue wait, while which the shell is a long wait that steers interrupt, and keeps the
   * newest output it prints for its running row.
   */
  private shellQueueTicket(entry: WorkbenchAgentMcpRequestEntry): WorkbenchShellObserver {
    const skip = new AbortController();
    const changed = () => {
      if (!entry.workbenchThreadId) return;
      this.notifyThreadWaits(entry.workbenchThreadId);
      this.notifyShellQueue(entry.workbenchThreadId);
    };
    return {
      queued: at => {
        entry.shellQueue = { admittedAt: null, queuedAt: at, skip };
        // Nobody waits on a yielded shell's queue, so no steer has a wait to interrupt.
        entry.steerInterruptible = !entry.background;
        changed();
        if (entry.steerInterruptible) this.replayUndeliveredMessages(entry);
      },
      admitted: at => {
        if (entry.shellQueue) entry.shellQueue.admittedAt = at;
        entry.steerInterruptible = false;
        changed();
      },
      skip: skip.signal,
      ...(entry.shellLimit ? { limit: { ms: entry.shellLimit.limitMs, reached: () => this.recordShellPolicyStop(entry) } } : {}),
      output: (stream, chunk) => {
        entry.shellOutput ??= { decoders: { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") }, tail: "" };
        const text = entry.shellOutput.decoders[stream].write(chunk);
        if (!text) return;
        entry.shellOutput.tail = (entry.shellOutput.tail + text).slice(-SHELL_OUTPUT_TAIL_CHARS);
        if (entry.workbenchThreadId) this.scheduleShellOutput(entry.workbenchThreadId);
      },
    };
  }

  private scheduleShellOutput(threadId: WorkbenchThreadId) {
    if (this.state.shellOutputPublications.has(threadId)) return;
    this.state.shellOutputPublications.set(threadId, this.schedule(() => {
      this.state.shellOutputPublications.delete(threadId);
      this.notifyShellOutput(threadId);
    }, SHELL_OUTPUT_PUBLISH_MS));
  }

  /** Publishes now, replacing any pending windowed publication. */
  private publishShellOutput(threadId: WorkbenchThreadId) {
    this.state.shellOutputPublications.get(threadId)?.();
    this.state.shellOutputPublications.delete(threadId);
    this.notifyShellOutput(threadId);
  }

  activateCommandExecutor(owner: object, execute: WorkbenchAgentMcpCommandExecutor) {
    if (this.state.disposed) throw new Error("Workbench MCP request registry is disposed.");
    const previous = this.state.commandGeneration;
    const current = { controller: new AbortController(), execute, owner };
    this.state.commandGeneration = current;
    if (previous && !previous.controller.signal.aborted) {
      previous.controller.abort(createWorkbenchAgentMcpRuntimeReloadInterruption());
    }
  }

  releaseCommandExecutor(owner: object) {
    const current = this.state.commandGeneration;
    if (!current || current.owner !== owner) return;
    this.state.commandGeneration = null;
    if (!current.controller.signal.aborted) {
      current.controller.abort(new Error("Workbench command runtime is shutting down."));
    }
  }

  activateToolGeneration(owner: object, generation: WorkbenchMcpToolGeneration) {
    if (this.state.disposed) throw new Error("Workbench MCP request registry is disposed.");
    this.state.toolGeneration = { generation, owner };
    for (const wake of [...this.state.toolGenerationWaiters]) wake();
  }

  releaseToolGeneration(owner: object) {
    if (this.state.toolGeneration?.owner === owner) this.state.toolGeneration = null;
  }

  /** The current MCP generation, waiting through a reload's gap between retirement and replacement. */
  async awaitToolGeneration(signal?: AbortSignal): Promise<WorkbenchMcpToolGeneration> {
    return (await this.awaitSlot(() => this.state.toolGeneration, this.state.toolGenerationWaiters, signal)).generation;
  }

  activateShellRunner(owner: object, run: WorkbenchAgentMcpShellRunner) {
    if (this.state.disposed) throw new Error("Workbench MCP request registry is disposed.");
    this.state.shellRunner = { owner, run };
    for (const wake of [...this.state.shellRunnerWaiters]) wake();
  }

  releaseShellRunner(owner: object) {
    if (this.state.shellRunner?.owner === owner) this.state.shellRunner = null;
  }

  /** Runs a prepared shell through the exec node, waiting through its reload gap; only the caller's signal cancels. */
  async executeShell(run: WorkbenchShellRun, signal: AbortSignal, observer?: WorkbenchShellObserver) {
    return await (await this.awaitSlot(() => this.state.shellRunner, this.state.shellRunnerWaiters, signal)).run(run, signal, observer);
  }

  activateUndeliveredMessages(owner: object, read: WorkbenchAgentMcpUndeliveredMessageReader) {
    if (this.state.disposed) throw new Error("Workbench MCP request registry is disposed.");
    this.state.undeliveredMessages = { owner, read };
  }

  releaseUndeliveredMessages(owner: object) {
    if (this.state.undeliveredMessages?.owner === owner) this.state.undeliveredMessages = null;
  }

  private async awaitSlot<T>(read: () => T | null, waiters: Set<() => void>, signal?: AbortSignal): Promise<T> {
    for (;;) {
      signal?.throwIfAborted();
      if (this.state.disposed) throw new Error("Workbench MCP request registry is disposed.");
      const current = read();
      if (current) return current;
      await new Promise<void>(resolve => {
        const wake = () => {
          waiters.delete(wake);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        waiters.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
      });
    }
  }

  async executeCommand(request: WorkbenchAgentCommandRequest, callerSignal: AbortSignal) {
    const lifetime = new AbortController();
    Object.defineProperty(request, "lifetimeSignal", {
      configurable: true,
      value: AbortSignal.any([callerSignal, lifetime.signal]),
    });
    try {
      return await this.executeCommandGenerations(request, callerSignal);
    } finally {
      lifetime.abort(new Error("Workbench command invocation ended."));
    }
  }

  private async executeCommandGenerations(request: WorkbenchAgentCommandRequest, callerSignal: AbortSignal) {
    while (true) {
      callerSignal.throwIfAborted();
      const generation = this.state.commandGeneration;
      if (!generation) throw new Error("Workbench command runtime is unavailable.");
      const signal = AbortSignal.any([callerSignal, generation.controller.signal]);
      try {
        const response = await generation.execute(request, signal);
        // An ok answer finished its work, whether the caller or a reload aborted it meanwhile.
        if (callerSignal.aborted && !response.ok) throw callerSignal.reason;
        if (!generation.controller.signal.aborted) return response;
        const reason = generation.controller.signal.reason;
        if (!isWorkbenchAgentMcpRuntimeReloadInterruption(reason)) throw reason;
        if (response.ok) return response;
        if (this.state.commandGeneration === generation) throw reason;
      } catch (error) {
        callerSignal.throwIfAborted();
        if (
          !generation.controller.signal.aborted
          || !isWorkbenchAgentMcpRuntimeReloadInterruption(generation.controller.signal.reason)
        ) {
          throw error;
        }
        if (this.state.commandGeneration === generation) throw generation.controller.signal.reason;
      }
    }
  }

  subscribeThreadWaits(
    listener: (state: WorkbenchAgentMcpThreadWaitState) => void,
    resolveLegacyThreadId?: (nativeThreadId: NativeThreadId) => WorkbenchThreadId,
  ) {
    this.associateLegacyThreadWaits(resolveLegacyThreadId);
    const compatibleListener = (state: WorkbenchAgentMcpThreadWaitState | WorkbenchAgentMcpLegacyThreadWaitState) => {
      if ("identityKind" in state) {
        listener(state);
        return;
      }
      if (!resolveLegacyThreadId) throw new Error("A live pre-reload MCP wait requires native thread identity resolution.");
      const nativeThreadId = NativeThreadIdSchema.parse(state.threadId);
      const workbenchThreadId = resolveLegacyThreadId(nativeThreadId);
      this.associateLegacyThreadWaits(resolveLegacyThreadId, nativeThreadId);
      listener(this.threadWaitState(workbenchThreadId));
    };
    this.state.threadWaitListeners.add(compatibleListener);
    for (const state of this.listThreadWaitStates()) listener(state);
    return () => this.state.threadWaitListeners.delete(compatibleListener);
  }

  private listThreadWaitStates() {
    const threadIds = new Set<WorkbenchThreadId>();
    for (const requests of this.state.requestsByClient.values()) {
      for (const entry of requests.values()) {
        if (entry.workbenchThreadId && marksThreadWait(entry)) threadIds.add(entry.workbenchThreadId);
      }
    }
    return [...threadIds].sort((left, right) => left.localeCompare(right)).map(threadId => this.threadWaitState(threadId));
  }

  private notifyThreadWaits(threadId: WorkbenchThreadId) {
    const state = this.threadWaitState(threadId);
    for (const listener of this.state.threadWaitListeners) listener(state);
  }

  /**
   * Record the calls one provider message issued, in order, before any of them runs. A message delivered in parts
   * extends its batch; another message replaces it, releasing anything still waiting on the old one.
   */
  declareToolBatch(threadId: WorkbenchThreadId, id: string, keys: readonly string[], fileEditKeys: readonly string[] = []) {
    const current = this.readToolBatch(this.state.toolBatches.get(threadId));
    if (current?.id === id) {
      current.keys.push(...keys.filter(key => !current.keys.includes(key)));
      for (const key of fileEditKeys) current.fileEdits.add(key);
    } else {
      this.state.toolBatches.set(threadId, {
        id, keys: [...keys], fileEdits: new Set(fileEditKeys), failed: new Set(), settled: new Set(),
      });
    }
    this.wakeBatchTurns();
  }

  /** The provider reported a batch call's result; a failure skips the serial calls after it, except a failed file edit's later file edits. */
  settleToolUse(key: string, failed: boolean) {
    const found = this.findToolBatch(key);
    if (!found) return;
    found.batch.settled.add(key);
    if (failed) found.batch.failed.add(key);
    this.wakeBatchTurns();
  }

  /** The provider resolved every call of the thread's batch, or its turn ended; nothing waits on it any more. */
  endToolBatch(threadId: WorkbenchThreadId) {
    // The agent reads any held steer with the batch's results.
    this.state.heldSteers.delete(threadId);
    if (this.state.toolBatches.delete(threadId)) this.wakeBatchTurns();
  }

  /**
   * A serial call's long wait for its turn: every earlier call of its batch reported its result. Results arrive on
   * the provider's own stream, so waiting, not a point check, is what sees a failure that raced the call here. Waiting
   * covers a batch not yet declared; once its batch ends or is replaced the call runs, so no other thread or batch
   * can hold it, and earlier calls never wait on later ones.
   */
  async awaitBatchTurn(
    key: string, signal: AbortSignal, toolName = "shell", undeclaredGraceMs = UNDECLARED_BATCH_GRACE_MS,
  ): Promise<WorkbenchAgentBatchTurn> {
    let declared = false;
    // A call never declared, such as one the provider issued outside any observed message, must not wait forever.
    const grace = undeclaredGraceMs > 0 ? AbortSignal.timeout(undeclaredGraceMs) : null;
    for (;;) {
      signal.throwIfAborted();
      if (this.state.disposed) throw new Error("Workbench MCP request registry is disposed.");
      const found = this.findToolBatch(key);
      if (!found && (declared || !grace || grace.aborted)) return "ready";
      if (found) {
        declared = true;
        const { failed, fileEdits } = found.batch;
        const earlier = found.batch.keys.slice(0, found.index);
        const isFileEdit = fileEdits.has(key);
        if (earlier.some(earlierKey => failed.has(earlierKey) && !(isFileEdit && fileEdits.has(earlierKey)))) return "skipped";
        if (earlier.every(earlierKey => found.batch.settled.has(earlierKey))) return "ready";
      }
      const threadId = found?.threadId ?? null;
      const interrupted = await new Promise<boolean>(resolve => {
        const finish = (value: boolean) => {
          this.state.batchTurnWaiters.delete(waiter);
          signal.removeEventListener("abort", abort);
          grace?.removeEventListener("abort", abort);
          resolve(value);
        };
        const abort = () => finish(false);
        const waiter: WorkbenchAgentBatchTurnWaiter = { key, threadId, toolName, wake: () => finish(false), interrupt: () => finish(true) };
        this.state.batchTurnWaiters.add(waiter);
        signal.addEventListener("abort", abort, { once: true });
        if (!found) grace?.addEventListener("abort", abort, { once: true });
      });
      if (interrupted) return "interrupted";
    }
  }

  private findToolBatch(key: string) {
    for (const [threadId, stored] of this.state.toolBatches) {
      const batch = this.readToolBatch(stored);
      const index = batch?.keys.indexOf(key) ?? -1;
      if (batch && index >= 0) return { batch, index, threadId };
    }
    return null;
  }

  /** Process state outlives module generations: a batch another generation stored in another shape is no batch. */
  private readToolBatch(stored: WorkbenchAgentToolBatch | undefined) {
    return stored && Array.isArray(stored.keys) && stored.fileEdits instanceof Set && stored.failed instanceof Set
      && stored.settled instanceof Set ? stored : null;
  }

  private wakeBatchTurns() {
    for (const waiter of [...this.state.batchTurnWaiters]) waiter.wake();
  }

  /** Every live shell of `threadId` that has waited in the expensive queue, oldest first. */
  readShellQueue(threadId: WorkbenchThreadId): WorkbenchAgentMcpShellQueueEntry[] {
    const queue: WorkbenchAgentMcpShellQueueEntry[] = [];
    for (const requests of this.state.requestsByClient.values()) {
      for (const entry of requests.values()) {
        if (!entry.shellQueue || entry.workbenchThreadId !== threadId) continue;
        queue.push({
          admittedAt: entry.shellQueue.admittedAt,
          itemReferences: [...entry.shellItemReferences ?? []],
          queuedAt: entry.shellQueue.queuedAt,
        });
      }
    }
    return queue.sort((left, right) => left.queuedAt - right.queuedAt);
  }

  /** Calls `listener` with a thread whose shell queue changed; read it with `readShellQueue`. */
  subscribeShellQueue(listener: (threadId: WorkbenchThreadId) => void) {
    this.state.shellQueueListeners.add(listener);
    return () => { this.state.shellQueueListeners.delete(listener); };
  }

  private notifyShellQueue(threadId: WorkbenchThreadId) {
    for (const listener of this.state.shellQueueListeners) listener(threadId);
  }

  /** The newest output of every live shell of `threadId` that has printed. */
  readShellOutput(threadId: WorkbenchThreadId): WorkbenchAgentMcpShellOutputEntry[] {
    const output: WorkbenchAgentMcpShellOutputEntry[] = [];
    for (const requests of this.state.requestsByClient.values()) {
      for (const entry of requests.values()) {
        if (!entry.shellOutput?.tail || entry.workbenchThreadId !== threadId) continue;
        output.push({ itemReferences: [...entry.shellItemReferences ?? []], tail: entry.shellOutput.tail });
      }
    }
    return output;
  }

  /** Calls `listener` with a thread whose live shell output or yields changed; read them with `readShellOutput` and `readYieldedShells`. */
  subscribeShellOutput(listener: (threadId: WorkbenchThreadId) => void) {
    this.state.shellOutputListeners.add(listener);
    return () => { this.state.shellOutputListeners.delete(listener); };
  }

  private notifyShellOutput(threadId: WorkbenchThreadId) {
    for (const listener of this.state.shellOutputListeners) listener(threadId);
  }

  private threadWaitState(threadId: WorkbenchThreadId): WorkbenchAgentMcpThreadWaitState {
    const kinds = new Set<WorkbenchThreadWaitingFor>();
    for (const requests of this.state.requestsByClient.values()) {
      for (const entry of requests.values()) {
        if (entry.workbenchThreadId === threadId && marksThreadWait(entry)) kinds.add(entry.waitsFor ?? "other");
      }
    }
    const [only] = kinds;
    return { identityKind: "workbench", threadId, waitingFor: kinds.size > 1 ? "other" : only ?? null };
  }

  private associateLegacyThreadWaits(
    resolveLegacyThreadId: ((nativeThreadId: NativeThreadId) => WorkbenchThreadId) | undefined,
    matchingNativeThreadId?: NativeThreadId,
  ) {
    for (const requests of this.state.requestsByClient.values()) {
      for (const entry of requests.values()) {
        if (!entry.steerInterruptible || entry.workbenchThreadId || !entry.threadId) continue;
        const nativeThreadId = NativeThreadIdSchema.parse(entry.threadId);
        if (matchingNativeThreadId && nativeThreadId !== matchingNativeThreadId) continue;
        if (!resolveLegacyThreadId) throw new Error("A live pre-reload MCP wait requires native thread identity resolution.");
        entry.workbenchThreadId = resolveLegacyThreadId(nativeThreadId);
      }
    }
  }

  beginRuntimeDrain(owner: WorkbenchAgentMcpRuntimeOwner, phase: WorkbenchAgentMcpRuntimeDrainPhase, reason: string) {
    const ownerState = this.state.ownerStates.get(owner) ?? { phase: "active", released: false };
    if (ownerState.phase === "deadline" || (ownerState.phase === "immediate" && phase === "immediate")) return 0;
    ownerState.phase = phase;
    this.state.ownerStates.set(owner, ownerState);
    let cancelled = 0;
    for (const requests of this.state.requestsByClient.values()) {
      for (const entry of requests.values()) {
        if (entry.owner !== owner || entry.controller.signal.aborted || !phaseCancels(entry.policy, phase)) continue;
        entry.controller.abort(new Error(reason));
        cancelled += 1;
      }
    }
    return cancelled;
  }

  cancel(clientScope: WorkbenchAgentMcpClientScope, requestId: WorkbenchAgentMcpRequestId, reason?: string) {
    const controller = this.state.requestsByClient.get(clientScope)?.get(requestId)?.controller;
    if (!controller || controller.signal.aborted) return false;
    controller.abort(new Error(reason?.trim() || "Workbench MCP tool call was cancelled."));
    return true;
  }

  /**
   * Stop the running shell or stoppable call whose transcript item any of `references` names; aborting its signal kills the
   * command or cancels the call. A request registered without thread identity matches on its references alone.
   */
  stopCall(threadId: WorkbenchThreadId, references: readonly string[]) {
    const workbenchThreadId = WorkbenchThreadIdSchema.parse(threadId);
    for (const requests of this.state.requestsByClient.values()) {
      for (const entry of requests.values()) {
        if (entry.controller.signal.aborted || !entry.stopReferences?.some(reference => references.includes(reference))) continue;
        if (entry.workbenchThreadId && entry.workbenchThreadId !== workbenchThreadId) continue;
        const noun = entry.shellItemReferences ? "command" : "call";
        entry.controller.abort(createCallStop(`The user stopped this ${noun} after ${formatDuration(this.now() - entry.startedAt)}.`));
        return true;
      }
    }
    return false;
  }

  /** Start the matching shell now if it still waits in the expensive queue, as though it was never expensive. */
  startShellNow(threadId: WorkbenchThreadId, references: readonly string[]) {
    const queue = this.findLiveShell(threadId, references)?.shellQueue;
    if (!queue || queue.admittedAt !== null || queue.skip.signal.aborted) return false;
    queue.skip.abort();
    return true;
  }

  /** The unaborted shell whose transcript item any of `references` names; one without thread identity matches on references alone. */
  private findLiveShell(threadId: WorkbenchThreadId, references: readonly string[]) {
    const workbenchThreadId = WorkbenchThreadIdSchema.parse(threadId);
    for (const requests of this.state.requestsByClient.values()) {
      for (const entry of requests.values()) {
        if (entry.controller.signal.aborted || !entry.shellItemReferences?.some(reference => references.includes(reference))) continue;
        if (entry.workbenchThreadId && entry.workbenchThreadId !== workbenchThreadId) continue;
        return entry;
      }
    }
    return null;
  }

  interruptThreadWaits(
    threadId: WorkbenchThreadId,
    source: WorkbenchAgentMcpSteerSource = { kind: "user" },
    excludedToolNames: readonly string[] = [],
  ) {
    const workbenchThreadId = WorkbenchThreadIdSchema.parse(threadId);
    let interrupted = 0;
    for (const requests of this.state.requestsByClient.values()) {
      for (const entry of requests.values()) {
        if (excludedToolNames.includes(entry.toolName)) continue;
        if (entry.workbenchThreadId === workbenchThreadId && hasOpenYieldWindow(entry)) {
          // The call answers now and the command runs on; its backgrounding then releases any steer held behind it.
          entry.yieldWindow!.abort();
          interrupted += 1;
          continue;
        }
        if (!entry.steerInterruptible || entry.controller.signal.aborted) continue;
        if (entry.workbenchThreadId && entry.workbenchThreadId !== workbenchThreadId) continue;
        const interruption = createWorkbenchAgentMcpSteerInterruption(source);
        if (!entry.workbenchThreadId) {
          (entry.deferredSteerInterruptions ??= new Map()).set(workbenchThreadId, interruption);
          continue;
        }
        if (isQueuedShell(entry)) continue;
        entry.controller.abort(interruption);
        interrupted += 1;
      }
    }
    if (this.hasRunningCall(workbenchThreadId)) {
      // The agent reads the steer only once its running calls end, so interrupting queued work now gains nothing.
      if (this.queuedWaits(workbenchThreadId, source, excludedToolNames).length) {
        this.state.heldSteers.set(workbenchThreadId, { source, excludedToolNames: [...excludedToolNames] });
      }
      return interrupted;
    }
    return interrupted + this.interruptQueuedWaits(workbenchThreadId, source, excludedToolNames);
  }

  /** A message admitted for the thread interrupts its waits; no sender marks a user steer, which skips none. */
  interruptForSteer(threadId: WorkbenchThreadId, { senderThreadId, senderServer }: WorkbenchAgentMcpUndeliveredMessage = {}) {
    if (senderServer) return this.interruptThreadWaits(threadId, { kind: "events", server: senderServer }, AGENT_MESSAGE_IGNORED_TOOLS);
    return senderThreadId
      ? this.interruptThreadWaits(threadId, { kind: "agent", threadId: senderThreadId }, AGENT_MESSAGE_IGNORED_TOOLS)
      : this.interruptThreadWaits(threadId);
  }

  /**
   * The agent receives a message only after its pending calls end, so a wait that starts while one is undelivered
   * would outlast it. Replaying the message treats it as arriving now.
   */
  private replayUndeliveredMessages(entry: WorkbenchAgentMcpRequestEntry) {
    const threadId = entry.workbenchThreadId;
    const source = this.state.undeliveredMessages;
    if (!threadId || !source) return;
    void source.read(threadId).then(messages => {
      if (!takesSteer(entry)) return;
      for (const message of messages) this.interruptForSteer(threadId, message);
    }, (error: unknown) => {
      logProcess({ source: "MCP", subject: `thread ${threadId.slice(0, 8)} wait undelivered-message check`, status: "failed", error });
    });
  }

  /** A queued shell or batch-turn wait of the thread, which a steer interrupts once nothing else of its thread runs. */
  private queuedWaits(threadId: WorkbenchThreadId, source: WorkbenchAgentMcpSteerSource, excludedToolNames: readonly string[]) {
    const waits: Array<() => void> = [];
    for (const requests of this.state.requestsByClient.values()) {
      for (const entry of requests.values()) {
        if (entry.workbenchThreadId !== threadId || !isQueuedShell(entry) || entry.controller.signal.aborted) continue;
        if (excludedToolNames.includes(entry.toolName)) continue;
        waits.push(() => entry.controller.abort(createWorkbenchAgentMcpSteerInterruption(source)));
      }
    }
    for (const waiter of this.state.batchTurnWaiters) {
      if (waiter.threadId === threadId && !excludedToolNames.includes(waiter.toolName)) waits.push(() => waiter.interrupt());
    }
    return waits;
  }

  private interruptQueuedWaits(threadId: WorkbenchThreadId, source: WorkbenchAgentMcpSteerSource, excludedToolNames: readonly string[]) {
    const waits = this.queuedWaits(threadId, source, excludedToolNames);
    for (const interrupt of waits) interrupt();
    return waits.length;
  }

  /** Whether a call of the thread is doing work a steer never interrupts, such as an admitted shell. */
  private hasRunningCall(threadId: WorkbenchThreadId) {
    for (const requests of this.state.requestsByClient.values()) {
      for (const entry of requests.values()) {
        if (entry.workbenchThreadId === threadId && !entry.steerInterruptible && !entry.background && !entry.controller.signal.aborted) {
          return true;
        }
      }
    }
    return false;
  }

  /** A held steer takes effect once the thread's last running call ends. */
  private releaseHeldSteer(threadId: WorkbenchThreadId) {
    const held = readHeldSteer(this.state.heldSteers.get(threadId));
    if (!held || this.hasRunningCall(threadId)) return;
    this.state.heldSteers.delete(threadId);
    this.interruptQueuedWaits(threadId, held.source, held.excludedToolNames);
  }

  listRuntimeDrainPending(owner: WorkbenchAgentMcpRuntimeOwner): WorkbenchAgentMcpPendingRequest[] {
    const now = this.now();
    const pending: WorkbenchAgentMcpPendingRequest[] = [];
    for (const requests of this.state.requestsByClient.values()) {
      for (const entry of requests.values()) {
        if (entry.owner !== owner || entry.drainIndependent) continue;
        pending.push({
          ageMs: Math.max(0, now - entry.startedAt),
          policy: entry.policy,
          toolName: entry.toolName,
        });
      }
    }
    return pending.sort((left, right) => left.toolName.localeCompare(right.toolName));
  }

  releaseRuntimeOwner(owner: WorkbenchAgentMcpRuntimeOwner) {
    const ownerState = this.state.ownerStates.get(owner) ?? { phase: "active", released: false };
    ownerState.released = true;
    this.state.ownerStates.set(owner, ownerState);
  }

  dispose(reason = "Workbench daemon is shutting down.") {
    disposeState(this.state, reason);
  }
}

export function getProcessWorkbenchAgentMcpRequestRegistry() {
  return new WorkbenchAgentMcpRequestRegistry(getProcessState());
}
