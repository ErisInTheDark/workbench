/*
 * Exports:
 * - OpenCodeThreadOperationsOptions: provider-local dependencies for native session operations.
 * - OpenCodeNativeActivity: one connection-recovery observation from native session state.
 * - default OpenCodeThreadOperations: own OpenCode thread admission, session listings that stop at each folder's stored mark, session
 *   relocation and interruption, canonical history, session usage hydration, and turns OpenCode resumed itself after a restart
 *   (reported for the thread's session, interrupted in a session it left).
 */
import { pathToFileURL } from "node:url";
import { z } from "workbench-shared/schema";
import { logProcess } from "workbench-shared/process/process-log";
import { randomUUID } from "node:crypto";
import { describeErrorCauseChain } from "workbench-shared/process/error-cause-chain";
import type { SessionInboxInfo, SessionInfo, SessionMessageInfo, SessionMessageUser } from "@opencode/client";
import {
  NativeThreadIdSchema, NativeTurnIdSchema, ThreadReferenceSchema, WorkbenchItemIdSchema, WorkbenchThreadIdSchema,
  type ProjectId, type WorkbenchThreadId, type WorkbenchTurnId, WorkbenchTurnIdSchema, TurnReferenceSchema,
} from "workbench-shared/workbench/identity";
import type { WorkbenchProviderThreads, WorkbenchProviderTranscriptReconcile } from "workbench-shared/workbench/provider/provider-thread";
import type { WorkbenchProviderInteractions } from "workbench-shared/workbench/provider/provider-interaction";
import type { WorkbenchProviderObservation } from "workbench-shared/workbench/provider/provider-observation";
import type { WorkbenchContextTrigger, WorkbenchProviderContext } from "workbench-shared/workbench/provider/provider-context";
import type { WorkbenchProviderBrowse } from "workbench-shared/workbench/provider/provider-browse";
import { WorkbenchTranscriptRecoveryRequiredError, type WorkbenchThreadMessageResult } from "workbench-shared/workbench/thread/thread-actions";
import type { WorkbenchUserInput } from "workbench-shared/workbench/provider/provider-input";
import { createWorkbenchTextInput, WorkbenchUserInputSchema } from "workbench-shared/workbench/provider/provider-input";
import { createWorkbenchAgentMessageText } from "workbench-shared/workbench/thread/thread-agent-message";
import { createAgentScreenshotSteerText } from "workbench-shared/workbench/thread/thread-steer-markers";
import { fileAttachmentFrame } from "workbench-shared/workbench/thread/attachment-references";
import type { ThreadPayload, WorkbenchComposerProfileTargetSelection, WorkbenchSteerHistoryEntry } from "workbench-shared/types";
import type WorkbenchThreadIdentityController from "../../thread/WorkbenchThreadIdentityController";
import type WorkbenchProjectCatalogController from "../../project/WorkbenchProjectCatalogController";
import type WorkbenchQuestionnaireController from "../../interactions/WorkbenchQuestionnaireController";
import type WorkbenchThreadStateFeature from "../../thread/WorkbenchThreadStateFeature";
import type OpenCodeManagedSessionController from "./OpenCodeManagedSessionController";
import type { WorkbenchOpenCodeClient } from "./OpenCodeServiceController";
import OpenCodeTranscriptAdapter, {
  isOpenCodeTurnRoot,
  openCodeTokenBreakdown,
  subtractOpenCodeTokenBreakdowns,
} from "./OpenCodeTranscriptAdapter";
import { isWorkbenchProviderRestartNotice } from "workbench-shared/workbench/thread/thread-recovery-message";
import type WorkbenchTranscriptReader from "../../transcript/WorkbenchTranscriptReader";
import type { WorkbenchProviderCaller, WorkbenchToolTranscript, WorkbenchToolTranscriptReference, ProviderToolResult } from "../provider-execution";
import type { ToolResultSpill } from "../../database/transcript/workbench-transcript-types";
import type { OpenCodeToolContext } from "./opencode-workbench-rpc";
import OpenCodeThreadWindowLoader from "./OpenCodeThreadWindowLoader";
import { OpenCodeSessionUsage } from "./opencode-session-usage";
import TurnUsageHydrator from "../../transcript/TurnUsageHydrator";
import { nativeLocationKey } from "../../database/thread-identity/native-location-key";
import type WorkbenchTranscriptReconciliationController from "../../transcript/WorkbenchTranscriptReconciliationController";
import { getManagedSubagentName, getWorkbenchLifecycleTurnId } from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchThreadStateRecord } from "../../thread/workbench-thread-state-record";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import type { ThreadTokenUsage } from "workbench-shared/workbench/thread/thread-context-usage";

type OpenCodeSteerEntry = Omit<WorkbenchSteerHistoryEntry, "threadId" | "turnId"> & {
  threadId: WorkbenchThreadId;
  turnId: WorkbenchTurnId;
};

function steerInput(inputs: readonly WorkbenchUserInput[]): WorkbenchSteerHistoryEntry["input"] {
  return inputs.map((input) => {
    if (input.type !== "text") return { ...input };
    return {
      ...input,
      text_elements: input.text_elements.map(element => ({
        ...element,
        placeholder: element.placeholder ?? "",
      })),
    };
  });
}

export interface OpenCodeThreadOperationsOptions {
  acquire: () => Promise<WorkbenchOpenCodeClient>;
  observe: (facts: WorkbenchProviderObservation) => Promise<void>;
  identities: WorkbenchThreadIdentityController;
  projects: Pick<WorkbenchProjectCatalogController, "resolveAgentEndpointProjectFromCwd" | "resolveProjectById">;
  questionnaires: Pick<
    WorkbenchQuestionnaireController,
    "canDeliver" | "deliver" | "interruptRetainingQuestionnaire"
  >;
  state: Pick<WorkbenchThreadStateFeature, "controller" | "installCreatedProfile" | "recordAppliedTurnProfile">;
  managed: Pick<OpenCodeManagedSessionController, "creation" | "refresh">;
  transcript: OpenCodeTranscriptAdapter;
  reader: Pick<WorkbenchTranscriptReader, "latestTurn" | "readListing" | "readPage">;
  signal: AbortSignal;
  reconciliation: Pick<WorkbenchTranscriptReconciliationController, "reconcile">;
  readWorkingRecords(): Promise<Array<Pick<WorkbenchThreadStateRecord, "threadId" | "lifecycle">>>;
  readProviderCursor(threadId: string, turnId: string): Promise<string | null | undefined>;
  /** Native sessions the thread's turns ran in, by first turn. */
  readTurnNativeSessions(threadId: WorkbenchThreadId): Promise<readonly string[]>;
  /** Workbench context due at this input boundary; each delivered text precedes the prompt. */
  collectInputContext(
    threadId: WorkbenchThreadId, trigger: WorkbenchContextTrigger, deliver: (text: string) => void, signal: AbortSignal,
  ): Promise<void>;
  /** Per folder, the newest session `time.updated` the last finished listing saw. */
  listingMarks: {
    read(locationKey: string): Promise<number | null>;
    write(locationKey: string, updatedAt: number): Promise<void>;
  };
}

/** A listing's own paging position: OpenCode's cursor, the newest session it has seen, and the mark it stops at. */
const ListingCursorSchema = z.object({
  native: z.string(),
  newest: z.number().nullable(),
  mark: z.number().nullable(),
});

interface SessionExecution {
  active: boolean;
  /** Compaction and relocation run native executions of their own; their settlement never ends a Workbench turn. */
  kind: "prompt" | "compaction" | "relocation";
  /** Executions settled so far; a wait started before an execution ends compares against it. */
  settlements: number;
  turn: { threadId: WorkbenchThreadId; turnId: WorkbenchTurnId } | null;
  /** The new turn's queued prompt until OpenCode delivers it: `enqueued` settles once OpenCode holds it, `steered` once it is a steer. */
  pendingPrompt: { id: string; enqueued: Promise<void>; steered?: Promise<void> } | null;
  eventSequence: number;
  intentVersion: number;
  admission: Promise<void> | null;
  /** Previous cumulative native usage; consecutive snapshots reveal one model step's context. */
  usageCheckpoint?: ThreadTokenUsage["total"];
  usageContextWindow?: number | null;
}
export interface OpenCodeNativeActivity {
  sessionID: string;
  threadId: WorkbenchThreadId;
  projectId: ProjectId;
  turn: Turn | null;
  active: boolean;
  outcome: SessionInfo["outcome"] | null;
  idleAt: number | null;
  maintenance: boolean;
  /** OpenCode resumed this turn itself after its service restarted; the agent has not been told yet. */
  resumedAfterRestart: boolean;
}

/** Messages read per page while looking back for a restart notice; a resume is found within its turn's newest messages. */
const RESTART_NOTICE_PAGE = 20;

function modelRef(model: string, effort: string | null | undefined) {
  const separator = model.indexOf("/");
  return separator > 0
    ? { providerID: model.slice(0, separator), id: model.slice(separator + 1), ...(effort ? { variant: effort } : {}) }
    : undefined;
}

function sameModelRef(
  left: { providerID: string; id: string; variant?: string },
  right: { providerID: string; id: string; variant?: string } | undefined,
) {
  return left.providerID === right?.providerID && left.id === right.id
    && (left.variant ?? "default") === (right.variant ?? "default");
}

function prompt(input: readonly WorkbenchUserInput[]) {
  const text: string[] = [];
  const files: { uri: string; name?: string }[] = [];
  let attachmentNumber = 0;
  for (const part of input) {
    if (part.type === "text") text.push(part.text);
    else if (part.type === "skill" || part.type === "mention") text.push(`@${part.name} (${part.path})`);
    // A file part is a path for the agent's own tools; a `file://` part would make OpenCode inline it.
    else if (part.type === "file") text.push(fileAttachmentFrame(++attachmentNumber, part));
    else if (part.type === "image" || part.type === "localImage") files.push({
      uri: part.type === "image" ? part.url : pathToFileURL(part.path).href,
      name: `#[attach:${++attachmentNumber}]`,
    });
    else if (part.type === "localAudio") files.push({ uri: pathToFileURL(part.path).href });
    else files.push({ uri: part.url });
  }
  return { text: text.join("\n"), ...(files.length ? { files } : {}) };
}

function nativeMessageId(clientMessageId: string) {
  return clientMessageId.startsWith("msg_") ? clientMessageId : `msg_${clientMessageId}`;
}

function isManagedWorkbenchPrompt(item: SessionInboxInfo) {
  if (item.type !== "user") return false;
  const metadata = item.payload.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const workbench = metadata.workbench;
  return Boolean(workbench && typeof workbench === "object" && !Array.isArray(workbench));
}

function openCodeFailure(operation: string, error: unknown) {
  if (error instanceof Error) return error;
  if (!error || typeof error !== "object") return new Error(`OpenCode ${operation} failed.`);
  const failure = error as Record<string, unknown>;
  const tag = typeof failure._tag === "string" && /^[A-Za-z][A-Za-z0-9]+$/u.test(failure._tag)
    ? failure._tag : "protocol error";
  const details = [
    typeof failure.kind === "string" ? `kind ${failure.kind.slice(0, 80)}` : null,
    typeof failure.field === "string" ? `field ${failure.field.slice(0, 80)}` : null,
  ].filter(Boolean).join(", ");
  const message = typeof failure.message === "string" ? failure.message.slice(0, 300) : "";
  return new Error(`OpenCode ${operation} failed (${tag}${details ? `, ${details}` : ""})${message ? `: ${message}` : "."}`);
}

export default class OpenCodeThreadOperations implements WorkbenchProviderThreads {
  hasPendingWork() {
    return this.pendingCreations.size > 0 || this.pendingPrompts.size > 0 || this.pendingSteerSessions.size > 0
      || this.usage.hasPendingWork()
      || [...this.executions.values()].some(execution => execution.active || execution.admission !== null);
  }
  private readonly executions = new Map<string, SessionExecution>();
  private readonly settlementWaiters = new Map<string, Set<() => void>>();
  private readonly pendingPrompts = new Set<Promise<void>>();
  private readonly sessions = new Map<string, SessionInfo>();
  private readonly pendingCreations = new Set<Promise<ThreadPayload>>();
  private readonly deferredCreatedSessions = new Set<string>();
  private readonly pendingSteers = new Map<string, Map<string, WorkbenchSteerHistoryEntry>>();
  private readonly pendingSteerSessions = new Map<string, Set<string>>();
  private readonly requestedInterruptions = new Set<string>();
  /** Restart notices already reported or acted on; Workbench's own notice answers them durably once it reaches the session. */
  private readonly answeredRestartNotices = new Set<string>();

  readonly history = {
    materialize: async (threadId: string, turnId: string | null, signal: AbortSignal) => {
      signal.throwIfAborted();
      await this.options.reconciliation.reconcile({
        threadId, target: turnId ? { mode: "exact", turnId } : { mode: "latest" }, refresh: false, explicit: true,
      }, signal);
    },
  };

  private readonly usage: TurnUsageHydrator;

  constructor(private readonly options: OpenCodeThreadOperationsOptions) {
    const sessionUsage = new OpenCodeSessionUsage(options.acquire, options.identities);
    this.usage = new TurnUsageHydrator({
      signal: options.signal,
      derive: async threadId => {
        const { identity, binding } = await this.native(threadId);
        // Compaction and replacement move a thread onto fresh sessions; its earlier turns stay in the old ones.
        const sessions = await options.readTurnNativeSessions(identity.threadId);
        const current = sessions.includes(binding.nativeThreadId) ? sessions : [...sessions, binding.nativeThreadId];
        return await sessionUsage.read(identity.threadId, current, options.signal);
      },
      record: (threadId, usage, observedAt) => options.transcript.recordTurnUsage(threadId, usage, observedAt),
    });
  }

  /** Re-derive the thread's billing usage from its session messages; concurrent calls share one read. */
  hydrateUsage(threadId: string) {
    return this.usage.hydrate(threadId);
  }

  /** Fire-and-forget hydration for lifecycle edges that must not wait on usage. */
  refreshUsage(threadId: string) {
    void this.usage.hydrate(threadId).catch((error: unknown) => {
      if (this.options.signal.aborted) return;
      logProcess({ source: "OPENCODE", subject: "session usage hydration", status: "failed", error });
    });
  }

  /** Context joins the conversation as a hidden steer of a running prompt; without one, Workbench holds it for the next input. */
  readonly context: WorkbenchProviderContext = {
    inject: async (input, signal) => {
      signal?.throwIfAborted();
      const { binding } = await this.native(input.threadId);
      const execution = this.execution(binding.nativeThreadId);
      if (!execution.active || execution.kind !== "prompt") return "unsupported";
      const client = await this.options.acquire();
      await this.steerPendingPrompt(client, binding.nativeThreadId, execution);
      signal?.throwIfAborted();
      await client.session.synthetic({ sessionID: binding.nativeThreadId, text: input.text, delivery: "steer", resume: false });
      return "admitted";
    },
  };

  /**
   * OpenCode promotes pending steers ahead of queued input, all together in enqueue order; a context steer would otherwise
   * replace a new turn's still-queued prompt in the model's first request. As a steer the earlier prompt is promoted first.
   */
  private async steerPendingPrompt(client: WorkbenchOpenCodeClient, sessionID: string, execution: SessionExecution) {
    const pending = execution.pendingPrompt;
    if (!pending) return;
    // Concurrent context shares one move, so none of it reaches OpenCode before the prompt is a steer.
    pending.steered ??= pending.enqueued.then(async () => {
      if (execution.pendingPrompt !== pending) return;
      try {
        await client.session.inbox.update({ sessionID, inboxID: pending.id, delivery: "steer" }, { signal: this.options.signal });
      } catch {
        // OpenCode delivered it first, so the context already follows it.
      }
    });
    await pending.steered;
  }

  /** Accepted input is never undone because background context could not be collected. */
  private async collectInputContext(threadId: WorkbenchThreadId, trigger: WorkbenchContextTrigger) {
    const texts: string[] = [];
    try {
      await this.options.collectInputContext(threadId, trigger, text => { texts.push(text); }, this.options.signal);
    } catch (error) {
      logProcess({ source: "OPENCODE", subject: "input-time agent context collection", status: "failed", error });
    }
    return texts;
  }

  readonly interactions: WorkbenchProviderInteractions = {
    pending: async () => [],
    canDeliver: async (threadId, requestKey) => this.options.questionnaires.canDeliver(
      WorkbenchThreadIdSchema.parse(threadId),
      requestKey,
    ),
    deliver: async input => Boolean(await this.options.questionnaires.deliver({
      ...input,
      threadId: WorkbenchThreadIdSchema.parse(input.threadId),
    })),
    interruptRetaining: async (input, isCurrent) => this.options.questionnaires.interruptRetainingQuestionnaire(
      WorkbenchThreadIdSchema.parse(input.threadId),
      input.requestKey,
      async () => {
        if (!await isCurrent()) return false;
        const { binding } = await this.native(input.threadId);
        if (!await isCurrent()) return false;
        await this.interruptSession(input.threadId, binding.nativeThreadId);
        return isCurrent();
      },
    ),
    respond: async () => {
      throw new Error("OpenCode does not own provider-native questionnaire responses.");
    },
    supplement: async input => {
      await this.submit({
        threadId: input.threadId,
        clientMessageId: input.clientMessageId,
        input: input.input,
        intent: "steer",
        expectedTurnId: input.turnId,
      });
    },
    record: async entry => {
      await this.options.transcript.recordQuestionnaire(entry);
      return {};
    },
  };

  /**
   * A delivered screenshot reaches the model as the marked image steer every provider renders. Workbench records
   * Browse results itself; this only carries the image into the live turn it targets.
   */
  readonly browse: WorkbenchProviderBrowse = {
    screenshot: async input => {
      const result = await this.submitTo({
        threadId: WorkbenchThreadIdSchema.parse(input.threadId),
        clientMessageId: randomUUID(),
        input: [
          createWorkbenchTextInput(createAgentScreenshotSteerText({ hidden: input.hidden })),
          { type: "image", url: input.imageUrl },
        ],
        intent: "steer",
        expectedTurnId: input.turnId,
      }, true);
      if (result.kind !== "steered") throw new Error("OpenCode screenshot delivery needs an active turn on this thread.");
      return { kind: "steered", turnId: result.turnId };
    },
  };

  async create(input: Parameters<WorkbenchProviderThreads["create"]>[0]) {
    const operation = this.createOwned(input);
    this.pendingCreations.add(operation);
    try {
      return await operation;
    } finally {
      while (this.pendingCreations.size === 1 && this.deferredCreatedSessions.size) {
        const sessionId = this.deferredCreatedSessions.values().next().value!;
        this.deferredCreatedSessions.delete(sessionId);
        if (!this.sessions.has(sessionId)) {
          logProcess({ source: "OPENCODE", subject: `early session ${sessionId}`, status: "skipped", detail: "no captured creation to correlate with" });
          continue;
        }
        try { await this.syncNative(sessionId); }
        catch (error) {
          logProcess({ source: "OPENCODE", subject: `deferred session ${sessionId} admission`, status: "failed", error });
        }
      }
      this.pendingCreations.delete(operation);
    }
  }

  private async createOwned(input: Parameters<WorkbenchProviderThreads["create"]>[0]) {
    const client = await this.options.acquire();
    const project = input.projectLocation
      ? await this.options.projects.resolveProjectById(input.projectLocation.id)
      : (await this.options.projects.resolveAgentEndpointProjectFromCwd(
        input.cwd, { endpointName: "OpenCode provider thread admission" },
      )).project;
    if (input.projectLocation && project.rootPath !== input.cwd) {
      throw new Error("OpenCode creation target disagrees with its captured project.");
    }
    const settings = input.profile.settings;
    const session = await client.session.create({
      location: { directory: input.cwd },
      ...(settings.model ? { model: modelRef(settings.model, settings.reasoningEffort) } : {}),
      ...this.options.managed.creation(),
    });
    this.sessions.set(session.id, session);
    const identity = await this.options.transcript.record(session, [], {
      id: project.id, rootPath: project.rootPath,
      ...(input.projectLocation?.launchId ? { launchId: input.projectLocation.launchId } : {}),
    });
    const thread = await this.read(identity.threadId);
    await this.options.state.installCreatedProfile("opencode", thread, input.profile);
    return thread;
  }

  async syncCreatedNative(nativeThreadId: string) {
    if (this.pendingCreations.size && !this.sessions.has(nativeThreadId)) {
      this.deferredCreatedSessions.add(nativeThreadId);
      return null;
    }
    return await this.syncNative(nativeThreadId);
  }

  async list(input: Parameters<WorkbenchProviderThreads["list"]>[0]): ReturnType<WorkbenchProviderThreads["list"]> {
    const client = await this.options.acquire();
    const locationKey = nativeLocationKey(input.cwd);
    const position = input.cursor
      ? ListingCursorSchema.parse(JSON.parse(input.cursor))
      : { native: null, newest: null, mark: await this.options.listingMarks.read(locationKey) };
    const response = await client.session.list({
      directory: input.cwd,
      cursor: position.native ?? undefined,
      limit: input.limit,
      order: "desc",
    });
    // OpenCode orders `desc` by `time.updated`: the first session is the newest, and every one past the mark is unchanged since then.
    const { mark } = position;
    const changed = mark === null ? response.data : response.data.filter(session => session.time.updated >= mark);
    const newest = position.newest ?? changed[0]?.time.updated ?? null;
    const stopped = changed.length < response.data.length;
    const next = stopped ? null : response.cursor.next ?? null;
    const data = await this.listedThreads(changed);
    if (next !== null) {
      const cursor: z.infer<typeof ListingCursorSchema> = { native: next, newest, mark };
      return { data, nextCursor: JSON.stringify(cursor) };
    }
    if (newest !== null && (mark === null || newest > mark)) await this.options.listingMarks.write(locationKey, newest);
    return { data, nextCursor: null, ...(stopped ? { partial: true as const } : {}) };
  }

  private async listedThreads(sessions: readonly SessionInfo[]) {
    const data = [];
    for (const session of sessions) {
      // List snapshots only seed sessions Workbench has no row for; known sessions change through their own events and reads.
      const known = this.options.identities.findNativeThread({
        harness: "opencode", nativeLocation: session.location.directory, nativeThreadId: NativeThreadIdSchema.parse(session.id),
      });
      const stored = known ? await this.readListedThread(known.threadId).catch((error: unknown) => {
        // A known session without a stored thread row is recorded again, which writes that row.
        if (error instanceof WorkbenchTranscriptRecoveryRequiredError) return null;
        throw error;
      }) : null;
      if (stored) {
        this.sessions.set(session.id, session);
        data.push(stored);
        continue;
      }
      const identity = await this.syncSession(session, []);
      data.push(await this.readListedThread(identity.threadId));
    }
    return data;
  }

  async read(threadId: string) {
    const identity = await this.identity(threadId);
    const { thread } = await this.options.reader.readPage({ threadId: identity.threadId, cursor: null });
    return await this.withOwnedActiveTurn(identity.threadId, thread);
  }

  private async readListedThread(threadId: WorkbenchThreadId) {
    return await this.withOwnedActiveTurn(threadId, await this.options.reader.readListing(threadId));
  }

  private async withOwnedActiveTurn(threadId: WorkbenchThreadId, thread: Awaited<ReturnType<WorkbenchTranscriptReader["readListing"]>>) {
    const activeTurn = [...thread.turns].reverse().find(turn => turn.status === "inProgress");
    if (activeTurn) {
      const identity = await this.options.identities.resolveTurn({
        threadId, turnId: TurnReferenceSchema.parse(activeTurn.id),
      });
      if (!identity || identity.threadId !== threadId) {
        throw new Error("The canonical active turn does not belong to this Workbench thread.");
      }
    }
    return thread;
  }

  async readLatest(threadId: string) {
    await this.sync(threadId);
    return this.read(threadId);
  }

  async latestTurn(threadId: string) {
    return await this.options.reader.latestTurn((await this.identity(threadId)).threadId);
  }

  async admitTurn(threadId: string) {
    await this.sync(threadId);
  }

  async submit(input: Parameters<WorkbenchProviderThreads["submit"]>[0]): Promise<WorkbenchThreadMessageResult> {
    return await this.submitTo(input, false);
  }

  /** `liveOnly` input only steers the session's own live turn it expects, refusing before anything reaches OpenCode. */
  private async submitTo(input: Parameters<WorkbenchProviderThreads["submit"]>[0], liveOnly: boolean) {
    const native = await this.native(input.threadId);
    const execution = this.execution(native.binding.nativeThreadId);
    execution.intentVersion++;
    // Earlier turns a reload killed never settled their usage; the session still has their messages.
    this.refreshUsage(native.identity.threadId);
    return this.admit(execution, () => this.submitNative(input, native, execution, liveOnly));
  }

  private async ownsTurn(threadId: WorkbenchThreadId, turnId: string, nativeThreadId: string) {
    const turn = await this.options.identities.resolveTurn({ threadId, turnId: TurnReferenceSchema.parse(turnId) });
    return turn?.native.harness === "opencode" && turn.native.nativeThreadId === nativeThreadId;
  }

  private async admit<T>(execution: SessionExecution, operation: () => Promise<T>): Promise<T> {
    const previous = execution.admission;
    const release = Promise.withResolvers<void>();
    execution.admission = release.promise;
    try {
      await previous;
      this.options.signal.throwIfAborted();
      return await operation();
    } finally {
      if (execution.admission === release.promise) execution.admission = null;
      release.resolve();
    }
  }

  private async submitNative(
    input: Parameters<WorkbenchProviderThreads["submit"]>[0],
    { binding, identity }: Awaited<ReturnType<OpenCodeThreadOperations["native"]>>,
    execution: SessionExecution,
    liveOnly: boolean,
  ): Promise<WorkbenchThreadMessageResult> {
    const client = await this.options.acquire();
    const entry = await this.options.state.controller.getCanonicalThreadEntry(identity.projectId, identity.threadId);
    const recoverExecution = !this.sessions.has(binding.nativeThreadId) || !execution.turn;
    let session = await client.session.get({ sessionID: binding.nativeThreadId }, { signal: this.options.signal });
    this.sessions.set(binding.nativeThreadId, session);
    if (recoverExecution) {
      const [inbox, stored] = await Promise.all([
        client.session.inbox.list({ sessionID: binding.nativeThreadId }, { signal: this.options.signal }),
        this.options.reader.readPage({ threadId: identity.threadId, cursor: null }),
      ]);
      const latest = stored?.thread.turns.at(-1);
      // After a provider switch the thread's latest turn can belong to another session; only this session's turns are its execution.
      const owned = latest && await this.ownsTurn(identity.threadId, latest.id, binding.nativeThreadId) ? latest : null;
      if (owned) {
        execution.turn = {
          threadId: identity.threadId,
          turnId: WorkbenchTurnIdSchema.parse(owned.id),
        };
      }
      execution.active = Boolean(owned && (
          inbox.some(isManagedWorkbenchPrompt)
          || owned.status === "inProgress" && session.outcome === undefined
        ));
    }
    const activeTurn = execution.active ? execution.turn : null;
    if (liveOnly && (input.intent !== "steer" || activeTurn?.turnId !== input.expectedTurnId)) {
      throw new Error("OpenCode screenshot delivery needs its target turn live in this session.");
    }
    const delivery = input.intent === "newTurn" || !activeTurn ? "queue" : "steer";
    const subagentName = getManagedSubagentName(entry);
    const deliver = (applied: WorkbenchComposerProfileTargetSelection | null) => this.deliverNative({
      input, binding, identity, execution, client, session, activeTurn, delivery, subagentName, applied,
    });
    if (!entry || entry.entryKind === "draft") return await deliver(null);
    const slot = { kind: "thread" as const, projectId: identity.projectId, threadId: identity.threadId };
    // A steer joins a turn that already applied its profile; a thread with no selection to resolve keeps the session's own choice.
    if (delivery === "steer" || (!entry.profile && !(entry.entryKind === "subagent" && entry.profileId))) {
      return await deliver(await this.options.state.controller.readComposerProfileSnapshot(slot, "opencode"));
    }
    const admitted = await this.options.state.controller.withComposerProfileAdmission(
      slot, "opencode", async ({ selection }) => ({ accepted: true, result: await deliver(selection) }), this.options.signal,
    );
    if (admitted.result.kind !== "started" || !admitted.profilePersistenceError) return admitted.result;
    const warning = [admitted.result.warning, admitted.profilePersistenceError].filter(Boolean).join(" ");
    return { ...admitted.result, warning };
  }

  /** Deliver one prompt with the profile its admission resolved: a steer into the running turn, or a new turn. */
  private async deliverNative({ input, binding, identity, execution, client, session: current, activeTurn, delivery, subagentName, applied }: {
    input: Parameters<WorkbenchProviderThreads["submit"]>[0];
    binding: Awaited<ReturnType<OpenCodeThreadOperations["native"]>>["binding"];
    identity: Awaited<ReturnType<OpenCodeThreadOperations["native"]>>["identity"];
    execution: SessionExecution;
    client: WorkbenchOpenCodeClient;
    session: SessionInfo;
    activeTurn: SessionExecution["turn"] | null;
    delivery: "queue" | "steer";
    subagentName: string | null;
    applied: WorkbenchComposerProfileTargetSelection | null;
  }): Promise<WorkbenchThreadMessageResult> {
    let session = current;
    const settings = applied?.settings;
    await this.options.managed.refresh({
      sessionID: binding.nativeThreadId,
      cwd: session.location.directory,
      projectId: identity.projectId,
      threadId: identity.threadId,
      model: settings?.model ?? null,
      agentPath: settings?.agentPath ?? null,
      workflowIds: input.context?.workflowIds ?? [],
      subagentName,
    });
    // Display reads metadata input, so collected hidden context reaches only the model.
    const preamble = await this.collectInputContext(identity.threadId, delivery === "steer" ? "steer" : "start");
    const nativePrompt = prompt(input.input);
    const request = { ...nativePrompt, text: [...preamble, nativePrompt.text].filter(Boolean).join("\n\n") };
    const messageId = nativeMessageId(input.clientMessageId);
    const itemId = WorkbenchItemIdSchema.parse(randomUUID());
    const metadata = {
      workbench: {
        version: 1 as const,
        delivery,
        ...(delivery === "steer" && activeTurn ? { turnId: activeTurn.turnId } : {}),
        itemId,
        clientMessageId: input.clientMessageId,
        input: input.input,
      },
    };
    let resolvePromptOwner!: (owner: { threadId: WorkbenchThreadId; turnId: WorkbenchTurnId } | null) => void;
    const promptOwner = new Promise<{ threadId: WorkbenchThreadId; turnId: WorkbenchTurnId } | null>(resolve => {
      resolvePromptOwner = resolve;
    });
    let providerRequest: ReturnType<WorkbenchOpenCodeClient["session"]["prompt"]>;
    const admittedSteer = activeTurn && delivery === "steer"
      ? this.createPendingSteer(
        binding.nativeThreadId,
        identity.threadId,
        activeTurn.turnId,
        itemId,
        input,
      )
      : null;
    try {
      if (admittedSteer) {
        await this.options.transcript.recordSteer(admittedSteer);
        providerRequest = client.session.prompt({
          sessionID: binding.nativeThreadId,
          id: messageId,
          ...request,
          delivery,
          metadata,
        }, { signal: this.options.signal });
        await providerRequest;
        resolvePromptOwner({
          threadId: identity.threadId,
          turnId: admittedSteer.turnId,
        });
        return { kind: "steered", turnId: admittedSteer.turnId };
      }
      const selected = settings?.model ? modelRef(settings.model, settings.reasoningEffort) : undefined;
      if (selected && !sameModelRef(selected, session.model)) {
        await client.session.switchModel({ sessionID: binding.nativeThreadId, model: selected }, { signal: this.options.signal });
        session = { ...session, model: selected };
        this.sessions.set(binding.nativeThreadId, session);
      }
      const message: SessionMessageUser = {
        id: messageId,
        type: "user",
        text: request.text,
        time: { created: Date.now() },
        metadata,
      };
      const recorded = await this.options.transcript.record(session, [message], {
        id: identity.projectId,
        rootPath: identity.projectRoot,
      });
      if (!recorded.latestTurnId) {
        throw new Error("OpenCode accepted a root intent without admitting its Workbench turn.");
      }
      execution.turn = {
        threadId: recorded.threadId,
        turnId: recorded.latestTurnId,
      };
      execution.active = true;
      execution.kind = "prompt";
      execution.usageCheckpoint = openCodeTokenBreakdown(session.tokens);
      execution.usageContextWindow = undefined;
      resolvePromptOwner({
        threadId: recorded.threadId,
        turnId: recorded.latestTurnId,
      });
      providerRequest = client.session.prompt({
        sessionID: binding.nativeThreadId,
        id: messageId,
        ...request,
        delivery,
        metadata,
      }, { signal: this.options.signal });
      execution.pendingPrompt = { id: messageId, enqueued: providerRequest.then(() => undefined, () => undefined) };
      this.trackPrompt(providerRequest, promptOwner, binding.nativeThreadId, messageId);
    } catch (error) {
      resolvePromptOwner(null);
      if (execution.pendingPrompt?.id === messageId) execution.pendingPrompt = null;
      const failure = openCodeFailure("prompt", error);
      if (admittedSteer) {
        this.deletePendingSteer(admittedSteer);
        await this.options.transcript.recordSteer({
          ...admittedSteer,
          status: "failed",
          error: failure.message,
          resolvedAt: Date.now(),
        });
      }
      throw failure;
    }
    const turn = (await this.read(identity.threadId)).turns.at(-1);
    if (!turn) throw new Error("OpenCode accepted a root intent without materialising its Workbench turn.");
    try {
      if (applied) await this.options.state.recordAppliedTurnProfile(identity.threadId, turn.id, applied);
      return { kind: "started", turn };
    } catch (error) {
      const warning = `Turn accepted, but its profile history could not be saved: ${
        error instanceof Error ? error.message.slice(0, 300) : "unknown failure"
      }`;
      logProcess({ source: "OPENCODE", subject: "turn start", status: "warning", detail: warning });
      return { kind: "started", turn, warning };
    }
  }

  async messageAgent(input: Parameters<WorkbenchProviderThreads["messageAgent"]>[0]) {
    const result = await this.submit({
      threadId: input.threadId,
      clientMessageId: randomUUID(),
      input: [createWorkbenchTextInput(createWorkbenchAgentMessageText(input.message))],
      intent: "continue",
      context: input.context,
    });
    return { kind: result.kind, turnId: result.kind === "started" ? result.turn.id : result.turnId };
  }

  async rename(threadId: string, title: string) {
    const { binding } = await this.native(threadId);
    await (await this.options.acquire()).session.update({ sessionID: binding.nativeThreadId, title });
    await this.sync(threadId);
  }

  /**
   * A new OpenCode session in the folder the thread runs in, whichever provider runs it now, created with current managed instructions;
   * it waits as the thread's next binding.
   */
  async replaceSession(threadId: string) {
    const identity = await this.identity(threadId);
    const current = identity.bindings[0];
    if (!current) throw new Error("The thread has no native session identity.");
    const client = await this.options.acquire();
    const entry = await this.options.state.controller.getCanonicalThreadEntry(identity.projectId, identity.threadId);
    if (!entry || entry.entryKind === "draft") throw new Error("OpenCode thread state is unavailable for a fresh session.");
    const settings = entry.profile?.settings;
    const session = await client.session.create({
      location: { directory: current.nativeLocation },
      ...(settings?.model ? { model: modelRef(settings.model, settings.reasoningEffort) } : {}),
      ...this.options.managed.creation(),
    });
    this.sessions.set(session.id, session);
    // An unused fresh session from an earlier compaction is superseded by this one.
    if (current.pending) await this.options.identities.releaseReplacementBinding({ threadId: identity.threadId, native: current });
    await this.options.identities.reserveReplacementBinding({
      threadId: identity.threadId,
      native: { harness: "opencode", nativeLocation: session.location.directory, nativeThreadId: NativeThreadIdSchema.parse(session.id) },
      reservedAt: Date.now(),
    });
  }

  /**
   * A move is a native execution of its own, so it runs as maintenance and returns only after Workbench absorbed its
   * settlement; otherwise that settlement would arrive after the next turn's admission and end it.
   */
  async relocate(threadId: string, location: string) {
    const { binding } = await this.native(threadId);
    const sessionID = binding.nativeThreadId;
    const signal = this.options.signal;
    const client = await this.options.acquire();
    const session = await client.session.get({ sessionID }, { signal });
    if (nativeLocationKey(session.location.directory) === nativeLocationKey(location)) return session.location.directory;
    const execution = this.execution(sessionID);
    if (execution.active) throw new Error("Wait for the active OpenCode turn to finish before moving the thread.");
    const settledBefore = execution.settlements;
    execution.kind = "relocation";
    try {
      await client.session.move({ sessionID, directory: location }, { signal });
      await client.session.wait({ sessionID }, { signal });
      await this.waitForSettlement(sessionID, settledBefore, signal);
    } finally {
      execution.kind = "prompt";
      this.sessions.delete(sessionID);
    }
    const moved = await client.session.get({ sessionID }, { signal });
    if (nativeLocationKey(moved.location.directory) !== nativeLocationKey(location)) {
      throw new Error("OpenCode did not move the session to its new folder.");
    }
    return moved.location.directory;
  }

  private waitForSettlement(sessionID: string, after: number, signal: AbortSignal) {
    const execution = this.execution(sessionID);
    if (execution.settlements > after) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiters = this.settlementWaiters.get(sessionID) ?? new Set<() => void>();
      this.settlementWaiters.set(sessionID, waiters);
      const finish = () => {
        waiters.delete(check);
        if (!waiters.size) this.settlementWaiters.delete(sessionID);
        signal.removeEventListener("abort", abort);
      };
      const check = () => { if (execution.settlements > after) { finish(); resolve(); } };
      const abort = () => { finish(); reject(signal.reason); };
      waiters.add(check);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  async delete(threadId: string) {
    const { binding } = await this.native(threadId);
    await (await this.options.acquire()).session.remove({ sessionID: binding.nativeThreadId });
  }

  async interrupt(threadId: string) {
    const { binding } = await this.native(threadId);
    await this.interruptSession(threadId, binding.nativeThreadId);
  }

  /** The shared OpenCode service can outlive the daemon; its active sessions are the runtime truth. */
  async isTurnLive(threadId: string, _turnId: string) {
    const { binding } = await this.native(threadId);
    const active = await (await this.options.acquire()).session.active({ signal: this.options.signal });
    return Boolean(active[binding.nativeThreadId]);
  }

  async materialize(threadId: string, turnIds: string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    for (const turnId of turnIds) await this.demand(threadId, { mode: "exact", turnId }, false, signal);
  }

  private demand(threadId: string, target: WorkbenchProviderTranscriptReconcile["target"], refresh: boolean, signal = this.options.signal) {
    signal.throwIfAborted();
    return this.options.reconciliation.reconcile({ threadId, target, refresh }, signal);
  }

  async reconcile(input: WorkbenchProviderTranscriptReconcile, signal: AbortSignal) {
    signal = AbortSignal.any([signal, this.options.signal]);
    signal.throwIfAborted();
    const { identity, binding } = await this.native(input.threadId);
    const target = input.target;
    const turn = target.mode === "latest" ? null : await this.options.identities.resolveTurn({
      threadId: identity.threadId,
      turnId: TurnReferenceSchema.parse(target.mode === "exact" ? target.turnId : target.beforeTurnId),
    });
    if (target.mode !== "latest" && (!turn?.native.nativeTurnId || turn.native.harness !== "opencode")) {
      throw new Error("OpenCode recovery has no matching native turn.");
    }
    const native = turn?.native ?? binding;
    const execution = this.execution(native.nativeThreadId);
    const intentVersion = execution.intentVersion;
    const client = await this.options.acquire();
    const nativeTarget = target.mode === "latest" ? target
      : target.mode === "exact" ? { mode: "exact" as const, turnId: turn!.native.nativeTurnId! }
        : { mode: "previous" as const, beforeTurnId: turn!.native.nativeTurnId! };
    const cursor = target.mode === "previous"
      ? await this.options.readProviderCursor(identity.threadId, turn!.turnId) : undefined;
    try {
      const eventSequence = execution.eventSequence;
      const [session, window, active] = await Promise.all([
        client.session.get({ sessionID: native.nativeThreadId }, { signal }),
        new OpenCodeThreadWindowLoader(client).load(native.nativeThreadId, nativeTarget, cursor, signal),
        target.mode === "latest" ? client.session.active({ signal }) : null,
      ]);
      signal.throwIfAborted();
      if (target.mode === "previous" && !window.messages.length) {
        await this.options.transcript.recordCursor(identity.threadId, turn!.turnId, null);
        return { turnIds: [], exhausted: true };
      }
      const successor = target.mode === "previous" ? {
        kind: "turn" as const, threadId: identity.threadId, turnId: turn!.turnId,
        nativeTurnId: turn!.native.nativeTurnId!, nativeThreadId: native.nativeThreadId,
        nativeLocation: native.nativeLocation, harnessId: "opencode",
        // Existing successor identity is only an ordering anchor, never re-recorded.
        state: "completed" as const, createdAt: 0, startedAt: null, endedAt: null, durationMs: null,
      } : undefined;
      const recorded = await this.syncSession(session, window.messages, {
        canCommit: () => execution.intentVersion === intentVersion && execution.eventSequence === eventSequence,
        keepLatestTurnOpen: Boolean(active?.[native.nativeThreadId]),
        window: { ...window, latest: target.mode === "latest", gapIds: input.gapIds, successor, ...(input.explicit ? { explicit: true as const } : {}) },
      });
      return { turnIds: recorded.latestTurnId ? [recorded.latestTurnId] : [], exhausted: window.previousCursor === null };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw openCodeFailure("turn reconciliation", error);
    }
  }

  async sync(threadId: string, signal?: AbortSignal) {
    const { identity } = await this.native(threadId);
    const result = await this.demand(identity.threadId, { mode: "latest" }, true, signal);
    const latestTurnId = result.turnIds.at(-1);
    return { ...identity, latestTurnId: latestTurnId ? WorkbenchTurnIdSchema.parse(latestTurnId) : null, hasPendingSteers: this.pendingSteers.has(identity.threadId) };
  }

  async syncNative(nativeThreadId: string, signal?: AbortSignal) {
    const client = await this.options.acquire();
    signal?.throwIfAborted();
    const session = await client.session.get({ sessionID: nativeThreadId }, { signal });
    const execution = this.execution(nativeThreadId);
    if (execution.active && execution.usageCheckpoint === undefined) {
      execution.usageCheckpoint = openCodeTokenBreakdown(session.tokens);
    }
    const identity = await this.syncSession(session, []);
    const result = await this.sync(identity.threadId, signal);
    const thread = await this.read(identity.threadId);
    const turn = thread.turns.at(-1) ?? null;
    if (execution.active) {
      if (execution.usageContextWindow === undefined) {
        execution.usageContextWindow = thread.tokenUsage?.modelContextWindow ?? null;
      }
    }
    return {
      ...result, turn, maintenance: this.execution(nativeThreadId).kind !== "prompt",
      outcome: session.outcome ?? null, idleAt: session.time.idle ?? null,
    };
  }

  /** Native activity of every candidate session, or only `only`; a session whose read fails is skipped so others still recover. */
  async reconcileActivity(
    signal: AbortSignal, wasTouched: (sessionID: string) => boolean, only?: string,
  ): Promise<OpenCodeNativeActivity[]> {
    signal.throwIfAborted();
    const client = await this.options.acquire();
    const active = await client.session.active({ signal });
    const durableWorking = new Map<string, WorkbenchTurnId>();
    for (const record of await this.options.readWorkingRecords()) {
      signal.throwIfAborted();
      const turnId = getWorkbenchLifecycleTurnId(record.lifecycle);
      if (!turnId) continue;
      try {
        const { binding } = await this.native(record.threadId);
        durableWorking.set(binding.nativeThreadId, turnId);
      } catch (error) {
        if (signal.aborted) throw error;
        logProcess({ source: "OPENCODE", subject: `working thread ${record.threadId.slice(0, 8)} reconciliation`, status: "unavailable", detail: "no native session", error });
      }
    }
    const candidates = new Set([
      ...Object.keys(active),
      ...[...this.executions].filter(([sessionID, execution]) => execution.active
        || execution.admission !== null || this.pendingSteerSessions.has(sessionID)).map(([sessionID]) => sessionID),
      ...durableWorking.keys(),
    ]);
    const observations: OpenCodeNativeActivity[] = [];
    for (const sessionID of candidates) {
      signal.throwIfAborted();
      if (only !== undefined && sessionID !== only) continue;
      try {
        const observation = await this.sessionActivity(client, sessionID, Boolean(active[sessionID]),
          durableWorking.get(sessionID), signal, wasTouched);
        if (observation) observations.push(observation);
      } catch (error) {
        if (signal.aborted) throw error;
        logProcess({ source: "OPENCODE", subject: `session ${sessionID} activity reconciliation`, status: "failed", error });
      }
    }
    return observations;
  }

  /**
   * Whether OpenCode resumed this session's turn itself after its service restarted, with its own "continue" notice no Workbench
   * notice has answered yet: `resumed` once per notice while the session is its thread's current one; a session its thread left is
   * `interrupted` instead, since nobody there can be told. Executions Workbench is admitting are its own.
   */
  async restartResumption(sessionID: string, signal = this.options.signal): Promise<"resumed" | "interrupted" | null> {
    if (this.executions.get(sessionID)?.admission) return null;
    try {
      return await this.readRestartResumption(sessionID, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      // Only the notice is lost; the turn itself must still be adopted.
      logProcess({ source: "OPENCODE", subject: `session ${sessionID} restart resumption check`, status: "failed", error });
      return null;
    }
  }

  private async readRestartResumption(sessionID: string, signal: AbortSignal): Promise<"resumed" | "interrupted" | null> {
    const client = await this.options.acquire();
    const walk = await this.unansweredRestartNotice(client, sessionID, signal);
    if (!walk) return null;
    const session = this.sessions.get(sessionID) ?? await client.session.get({ sessionID }, { signal });
    const native = {
      harness: "opencode" as const, nativeLocation: session.location.directory, nativeThreadId: NativeThreadIdSchema.parse(sessionID),
    };
    const bound = this.options.identities.findNativeThread(native);
    const left = !bound && walk.rootId !== null
      && this.options.identities.findNativeTurn({ ...native, nativeTurnId: NativeTurnIdSchema.parse(walk.rootId) });
    if (this.answeredRestartNotices.has(walk.noticeId) || (!bound && !left)) return null;
    this.answeredRestartNotices.add(walk.noticeId);
    if (bound) return "resumed";
    await client.session.interrupt({ sessionID }, { signal });
    logProcess({ source: "OPENCODE", subject: `session ${sessionID} resumed after restart`, status: "refused", detail: "its thread left this session; interrupted" });
    return "interrupted";
  }

  /** The newest restart notice back to the turn root, unless a Workbench notice or a newer turn already answered it. */
  private async unansweredRestartNotice(client: WorkbenchOpenCodeClient, sessionID: string, signal: AbortSignal) {
    let noticeId: string | null = null;
    let cursor: string | null = null;
    do {
      const page = await client.message.list(
        { sessionID, limit: RESTART_NOTICE_PAGE, ...cursor === null ? { order: "desc" as const } : { cursor } },
        { signal },
      );
      for (const message of page.data) {
        if (isOpenCodeTurnRoot(message)) return noticeId ? { noticeId, rootId: message.id } : null;
        if (message.type !== "synthetic" || noticeId) continue;
        if (isWorkbenchProviderRestartNotice(message.text)) return null;
        if (message.metadata?.notice === "restart") noticeId = message.id;
      }
      cursor = page.data.length ? page.cursor.next ?? null : null;
    } while (cursor !== null);
    return noticeId ? { noticeId, rootId: null } : null;
  }

  private async sessionActivity(
    client: WorkbenchOpenCodeClient,
    sessionID: string,
    nativeActive: boolean,
    durableTurnId: WorkbenchTurnId | undefined,
    signal: AbortSignal,
    wasTouched: (sessionID: string) => boolean,
  ): Promise<OpenCodeNativeActivity | null> {
    if (wasTouched(sessionID)) return null;
    const resumption = nativeActive ? await this.restartResumption(sessionID, signal) : null;
    if (resumption === "interrupted" || wasTouched(sessionID)) return null;
    if (!this.executions.has(sessionID) && !this.sessions.has(sessionID)) {
      const session = await client.session.get({ sessionID }, { signal });
      const admitted = this.options.identities.findNativeThread({
        harness: "opencode",
        nativeLocation: session.location.directory,
        nativeThreadId: NativeThreadIdSchema.parse(sessionID),
      });
      if (!admitted || wasTouched(sessionID)) return null;
    }
    const identity = await this.syncNative(sessionID, signal);
    if (wasTouched(sessionID)) return null;
    const turn = (await this.read(identity.threadId)).turns.at(-1) ?? null;
    if (wasTouched(sessionID)) return null;
    if (!nativeActive && durableTurnId && turn?.id !== durableTurnId) return null;
    let inbox = !nativeActive ? await client.session.inbox.list({ sessionID }, { signal }) : [];
    const interruptedRoot = !nativeActive && durableTurnId === turn?.id
      && turn?.status === "interrupted" && identity.outcome === "interrupted";
    if (interruptedRoot && durableTurnId && inbox.length) {
      inbox = await this.retireInterruptedRoot(
        client, sessionID, identity.threadId, durableTurnId, inbox, signal, wasTouched,
      );
    }
    if (wasTouched(sessionID)) return null;
    const pending = !nativeActive && (this.execution(sessionID).admission !== null
      || this.pendingSteerSessions.has(sessionID) || inbox.some(isManagedWorkbenchPrompt));
    if (pending || wasTouched(sessionID)) return null;
    if (interruptedRoot && Boolean((await client.session.active({ signal }))[sessionID])) return null;
    return {
      sessionID, threadId: identity.threadId, projectId: identity.projectId, turn,
      active: nativeActive && turn?.status === "inProgress",
      outcome: identity.outcome, idleAt: identity.idleAt,
      maintenance: identity.maintenance && !interruptedRoot,
      resumedAfterRestart: resumption === "resumed",
    };
  }

  private async retireInterruptedRoot(
    client: WorkbenchOpenCodeClient,
    sessionID: string,
    threadId: WorkbenchThreadId,
    turnId: WorkbenchTurnId,
    inbox: SessionInboxInfo[],
    signal: AbortSignal,
    wasTouched: (sessionID: string) => boolean,
  ) {
    const identity = await this.options.identities.resolveTurn({
      threadId, turnId: TurnReferenceSchema.parse(turnId),
    });
    const nativeTurnId = identity?.native.nativeTurnId;
    if (!nativeTurnId || identity.native.nativeThreadId !== sessionID) return inbox;
    const queued = inbox.find(item => item.id === nativeTurnId
      && item.delivery === "queue" && isManagedWorkbenchPrompt(item));
    if (!queued) return inbox;
    signal.throwIfAborted();
    if (wasTouched(sessionID)) return inbox;
    await client.session.inbox.cancel({ sessionID, inboxID: queued.id }, { signal });
    return await client.session.inbox.list({ sessionID }, { signal });
  }

  currentTurn(nativeThreadId: string) {
    return this.executions.get(nativeThreadId)?.turn ?? null;
  }

  async startToolTranscript(
    input: Parameters<WorkbenchToolTranscript["start"]>[0],
    context: OpenCodeToolContext,
    caller: WorkbenchProviderCaller,
  ): Promise<WorkbenchToolTranscriptReference> {
    const sessionID = input.metadata.sessionID;
    if (typeof sessionID !== "string") throw new Error("OpenCode tool session is missing.");
    let active = this.currentTurn(sessionID);
    if (!active) {
      await this.syncNative(sessionID);
      active = this.currentTurn(sessionID);
    }
    if (!active || active.threadId !== caller.threadId) throw new Error("OpenCode tool has no matching admitted turn.");
    return this.options.transcript.startToolTranscript({
      ...active, sourceId: context.childID, parentId: context.parentID,
      tool: input.tool, arguments: input.arguments, startedAt: Date.now(),
      ...(context.assistantMessageID ? { modelResponse: context.assistantMessageID } : {}),
    });
  }

  async finishToolTranscript(reference: WorkbenchToolTranscriptReference, result: ProviderToolResult) {
    await this.options.transcript.finishToolTranscript(reference, result);
  }

  async spilledToolTranscript(reference: WorkbenchToolTranscriptReference, spill: ToolResultSpill) {
    await this.options.transcript.spilledToolTranscript(reference, spill);
  }

  markExecutionStarted(nativeThreadId: string) {
    const execution = this.execution(nativeThreadId);
    if (!execution.active) {
      execution.usageCheckpoint = this.sessions.has(nativeThreadId)
        ? openCodeTokenBreakdown(this.sessions.get(nativeThreadId)!.tokens)
        : undefined;
      execution.usageContextWindow = undefined;
    }
    execution.active = true;
  }

  /** OpenCode delivered or cancelled an inbox item; a new turn's prompt that left the inbox needs no move. */
  promptDelivered(nativeThreadId: string, inboxID: string) {
    this.forgetPendingPrompt(nativeThreadId, inboxID);
  }

  promptCancelled(nativeThreadId: string, inboxID: string) {
    this.forgetPendingPrompt(nativeThreadId, inboxID);
  }

  private forgetPendingPrompt(nativeThreadId: string, inboxID: string) {
    const execution = this.executions.get(nativeThreadId);
    if (execution?.pendingPrompt?.id === inboxID) execution.pendingPrompt = null;
  }

  markExecutionSettled(nativeThreadId: string) {
    const execution = this.execution(nativeThreadId);
    execution.active = false;
    execution.pendingPrompt = null;
    execution.settlements++;
    for (const waiter of this.settlementWaiters.get(nativeThreadId) ?? []) waiter();
  }

  async recordUsage(
    nativeThreadId: string,
    tokens: SessionInfo["tokens"],
    _observedAt: number,
  ): Promise<{ contextTokens: number; threadId: WorkbenchThreadId; turnId: WorkbenchTurnId; tokenUsage: ThreadTokenUsage } | null> {
    const execution = this.execution(nativeThreadId);
    const active = execution.active && execution.kind === "prompt" ? execution.turn : null;
    if (!active) return null;
    const intentVersion = execution.intentVersion;
    const isCurrent = () => this.execution(nativeThreadId) === execution
      && execution.active && execution.kind === "prompt"
      && execution.turn?.turnId === active.turnId && execution.intentVersion === intentVersion;
    let session = this.sessions.get(nativeThreadId);
    if (!session) {
      session = await (await this.options.acquire()).session.get({
        sessionID: nativeThreadId,
      }, { signal: this.options.signal });
      this.sessions.set(nativeThreadId, session);
    }
    if (!isCurrent()) return null;
    if (execution.usageCheckpoint === undefined || execution.usageContextWindow === undefined) {
      const thread = await this.read(active.threadId);
      if (!isCurrent()) return null;
      execution.usageCheckpoint ??= thread.tokenUsage?.total ?? {
        cacheWriteInputTokens: 0,
        cachedInputTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: 0,
      };
      execution.usageContextWindow = thread.tokenUsage?.modelContextWindow ?? null;
    }
    const current = openCodeTokenBreakdown(tokens);
    const last = subtractOpenCodeTokenBreakdowns(current, execution.usageCheckpoint);
    const tokenUsage = await this.options.transcript.recordContextUsage({
      threadId: active.threadId,
      current: tokens,
      last,
      model: session.model ?? null,
      nativeLocation: session.location.directory,
      modelContextWindow: execution.usageContextWindow ?? null,
      canCommit: isCurrent,
    });
    if (!tokenUsage || !isCurrent()) return null;
    execution.usageCheckpoint = current;
    return { ...active, contextTokens: last.inputTokens, tokenUsage };
  }

  acceptExecutionEvent(nativeThreadId: string, sequence: number) {
    const execution = this.execution(nativeThreadId);
    if (sequence <= execution.eventSequence) return false;
    execution.eventSequence = sequence;
    return true;
  }

  private execution(nativeThreadId: string) {
    let execution = this.executions.get(nativeThreadId);
    if (!execution) {
      execution = {
        active: false, kind: "prompt", settlements: 0, turn: null, pendingPrompt: null, eventSequence: -1, intentVersion: 0, admission: null,
      };
      this.executions.set(nativeThreadId, execution);
    }
    return execution;
  }

  async resolveToolCaller(nativeThreadId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const identity = await this.options.identities.resolve({
      harness: "opencode",
      threadId: ThreadReferenceSchema.parse(nativeThreadId),
    });
    if (!identity) throw new Error("OpenCode MCP session is not bound to a managed Workbench thread.");
    const session = await (await this.options.acquire()).session.get({ sessionID: nativeThreadId }, { signal });
    signal.throwIfAborted();
    return { harness: "opencode" as const, threadId: identity.threadId, cwd: session.location.directory };
  }

  async settle() {
    await Promise.all([...this.executions.values()].map(execution => execution.admission));
    await Promise.allSettled(this.pendingPrompts);
    await this.usage.settle();
  }

  consumeRequestedInterrupt(nativeThreadId: string) {
    const requested = this.requestedInterruptions.has(nativeThreadId);
    this.requestedInterruptions.delete(nativeThreadId);
    return requested;
  }

  private trackPrompt(
    request: ReturnType<WorkbenchOpenCodeClient["session"]["prompt"]>,
    owner: Promise<{ threadId: WorkbenchThreadId; turnId: WorkbenchTurnId } | null>,
    nativeThreadId: string,
    messageId: string,
  ) {
    const tracked = Promise.all([
      request.then(() => null, (error: unknown) => openCodeFailure("prompt", error)),
      owner,
    ]).then(async ([rejection, resolvedOwner]) => {
      if (!rejection || !resolvedOwner || this.options.signal.aborted) return;
      const inbox = await (await this.options.acquire()).session.inbox.list(
        { sessionID: nativeThreadId },
        { signal: this.options.signal },
      );
      if (inbox.some(item => item.id === messageId)) return;
      const execution = this.execution(nativeThreadId);
      if (execution.pendingPrompt?.id === messageId) execution.pendingPrompt = null;
      if (execution.turn?.turnId === resolvedOwner.turnId) execution.active = false;
      await this.options.observe({
        turnStarted: null,
        lifecycle: {
          threadId: resolvedOwner.threadId,
          event: { kind: "turnCompleted", turnId: resolvedOwner.turnId, status: "failed", error: rejection.message },
        },
        displayLabel: null,
      });
    }).catch(error => {
      logProcess({ source: "OPENCODE", subject: "prompt failure reconciliation", status: "failed", error });
    }).finally(() => {
      this.pendingPrompts.delete(tracked);
    });
    this.pendingPrompts.add(tracked);
  }

  private async syncSession(
    session: SessionInfo,
    messages: SessionMessageInfo[],
    options: Parameters<OpenCodeTranscriptAdapter["record"]>[3] = {},
  ) {
    const execution = this.execution(session.id);
    const startingTurn = execution.turn;
    const startingIntent = execution.intentVersion;
    this.sessions.set(session.id, session);
    const retained = this.options.identities.findNativeThread({
      harness: "opencode",
      nativeLocation: session.location.directory,
      nativeThreadId: NativeThreadIdSchema.parse(session.id),
    });
    const resolution = retained
      ? { project: { id: retained.projectId, rootPath: retained.projectRoot } }
      : await this.options.projects.resolveAgentEndpointProjectFromCwd(
        session.location.directory, { endpointName: "OpenCode provider history" },
      );
    const latest = options.window?.latest !== false;
    const canCommit = (latestTurnId: WorkbenchTurnId | null) => options.canCommit?.(latestTurnId) !== false
      && execution.turn === startingTurn && execution.intentVersion === startingIntent
      && !(latest && execution.active && execution.turn && latestTurnId !== execution.turn.turnId);
    const result = await this.options.transcript.record(session, messages, {
      id: resolution.project.id,
      rootPath: resolution.project.rootPath,
    }, {
      keepLatestTurnOpen: latest && this.pendingSteerSessions.has(session.id),
      settleContextUsage: latest && Boolean(options.window),
      ...options,
      ...(options.window ? { canCommit } : {}),
    });
    if (!latest || !options.window || !canCommit(result.latestTurnId)) {
      return { ...result, hasPendingSteers: this.pendingSteerSessions.has(session.id) };
    }
    for (const clientMessageId of result.deliveredSteerClientMessageIds ?? []) {
      this.pendingSteers.get(result.threadId)?.delete(clientMessageId);
      this.deletePendingSteerSession(clientMessageId);
    }
    if (!this.pendingSteers.get(result.threadId)?.size) this.pendingSteers.delete(result.threadId);
    if (result.latestTurnId) {
      execution.turn = { threadId: result.threadId, turnId: result.latestTurnId };
      execution.active = result.latestTurnState === "inProgress" || this.pendingSteerSessions.has(session.id);
      execution.kind = result.latestOperation ?? "prompt";
    } else {
      this.execution(session.id).active = false;
    }
    return { ...result, hasPendingSteers: this.pendingSteerSessions.has(session.id) };
  }

  private createPendingSteer(
    nativeThreadId: string,
    threadId: WorkbenchThreadId,
    turnId: WorkbenchTurnId,
    itemId: ReturnType<typeof WorkbenchItemIdSchema.parse>,
    input: Parameters<WorkbenchProviderThreads["submit"]>[0],
  ): OpenCodeSteerEntry {
    const entry: OpenCodeSteerEntry = {
      threadId,
      turnId,
      itemId,
      entryKey: itemId,
      input: steerInput(input.input),
      status: "pending",
      attemptedAt: Date.now(),
      resolvedAt: null,
      requestId: null,
      canonicalItemId: null,
      clientUserMessageId: input.clientMessageId,
      dispatchSequence: null,
      error: null,
    };
    const entries = this.pendingSteers.get(threadId) ?? new Map<string, WorkbenchSteerHistoryEntry>();
    entries.set(input.clientMessageId, entry);
    this.pendingSteers.set(threadId, entries);
    const sessionEntries = this.pendingSteerSessions.get(nativeThreadId) ?? new Set<string>();
    sessionEntries.add(input.clientMessageId);
    this.pendingSteerSessions.set(nativeThreadId, sessionEntries);
    return entry;
  }

  private deletePendingSteer(entry: WorkbenchSteerHistoryEntry) {
    const entries = this.pendingSteers.get(entry.threadId);
    entries?.delete(entry.clientUserMessageId ?? "");
    if (!entries?.size) this.pendingSteers.delete(entry.threadId);
    if (entry.clientUserMessageId) this.deletePendingSteerSession(entry.clientUserMessageId);
  }

  private deletePendingSteerSession(clientMessageId: string) {
    for (const [nativeThreadId, entries] of this.pendingSteerSessions) {
      entries.delete(clientMessageId);
      if (!entries.size) this.pendingSteerSessions.delete(nativeThreadId);
    }
  }

  private async interruptSession(
    threadId: string,
    nativeThreadId: string,
  ) {
    const execution = this.execution(nativeThreadId);
    const interruptedTurnId = execution.active ? execution.turn?.turnId : undefined;
    let intentVersion = ++execution.intentVersion;
    this.requestedInterruptions.add(nativeThreadId);
    let client: WorkbenchOpenCodeClient;
    try {
      client = await this.options.acquire();
      await client.session.interrupt({ sessionID: nativeThreadId });
    } catch (error) {
      this.requestedInterruptions.delete(nativeThreadId);
      throw error;
    }
    if (execution.intentVersion === intentVersion) intentVersion = ++execution.intentVersion;
    const retiredSession = await client.session.get({ sessionID: nativeThreadId }, { signal: this.options.signal });
    const retiredIdentity = await this.syncSession(retiredSession, []);
    this.refreshUsage(retiredIdentity.threadId);
    const retiredThread = await this.options.reader.readPage({ threadId: retiredIdentity.threadId, cursor: null });
    const latest = retiredThread.thread.turns.at(-1);
    const synced = {
      ...retiredIdentity,
      projectId: (await this.identity(threadId)).projectId,
      latestTurnId: latest ? WorkbenchTurnIdSchema.parse(latest.id) : null,
    };
    const turnId = interruptedTurnId ?? synced.latestTurnId;
    if (!turnId) return;
    if (execution.intentVersion === intentVersion && execution.turn?.turnId === turnId) {
      execution.active = false;
    }
    try {
      await this.options.transcript.recordTurnState({
        threadId: synced.threadId,
        turnId,
        state: "interrupted",
        observedAt: Date.now(),
      });
    } catch (error) {
      logProcess({ source: "OPENCODE", subject: "interrupted turn transcript settlement", status: "failed", error });
    }
    await this.retireStoppedInbox(client, nativeThreadId, synced.threadId, turnId);
    const [active, inbox] = await Promise.all([
      client.session.active({ signal: this.options.signal }),
      client.session.inbox.list({ sessionID: nativeThreadId }, { signal: this.options.signal }),
    ]);
    if (execution.intentVersion !== intentVersion || active[nativeThreadId]
      || inbox.some(isManagedWorkbenchPrompt)) return;
    await this.options.observe({
      projectId: synced.projectId,
      turnStarted: null,
      displayLabel: null,
      lifecycle: { threadId: synced.threadId, event: { kind: "turnCompleted", turnId, status: "interrupted" } },
    });
  }

  private async retireStoppedInbox(
    client: WorkbenchOpenCodeClient,
    sessionID: string,
    threadId: WorkbenchThreadId,
    turnId: WorkbenchTurnId,
  ) {
    const inbox = await client.session.inbox.list({ sessionID }, { signal: this.options.signal });
    const turn = await this.options.identities.resolveTurn({
      threadId, turnId: TurnReferenceSchema.parse(turnId),
    });
    const nativeTurnId = turn?.native.nativeThreadId === sessionID ? turn.native.nativeTurnId : null;
    for (const item of inbox) {
      if (!isManagedWorkbenchPrompt(item)) continue;
      if (item.id === nativeTurnId) {
        await client.session.inbox.cancel({ sessionID, inboxID: item.id }, { signal: this.options.signal });
        continue;
      }
      if (item.type !== "user" || item.delivery !== "steer") continue;
      const workbench = item.payload.metadata?.workbench;
      if (!workbench || typeof workbench !== "object" || Array.isArray(workbench)) continue;
      const clientMessageId = typeof workbench.clientMessageId === "string" ? workbench.clientMessageId : null;
      const pending = clientMessageId ? this.pendingSteers.get(threadId)?.get(clientMessageId) : null;
      if (workbench.turnId !== turnId && pending?.turnId !== turnId) continue;
      const itemId = WorkbenchItemIdSchema.safeParse(workbench.itemId);
      const input = WorkbenchUserInputSchema.array().safeParse(workbench.input);
      if (!pending && (!itemId.success || !input.success || !clientMessageId)) {
        throw new Error("OpenCode managed steer metadata is incomplete for stop.");
      }
      await client.session.inbox.cancel({ sessionID, inboxID: item.id }, { signal: this.options.signal });
      if (pending) {
        await this.options.transcript.recordSteer({
          ...pending, threadId, turnId, status: "interrupted", resolvedAt: Date.now(),
        });
        this.deletePendingSteer(pending);
      } else if (itemId.success && input.success && clientMessageId) {
        await this.options.transcript.recordSteer({
          threadId, turnId, itemId: itemId.data, entryKey: itemId.data,
          input: steerInput(input.data), status: "interrupted",
          attemptedAt: item.time.created, resolvedAt: Date.now(),
          requestId: null, canonicalItemId: null, clientUserMessageId: clientMessageId,
          dispatchSequence: null, error: null,
        });
      }
    }
  }

  private async identity(threadId: string) {
    const identity = await this.options.identities.resolve({
      threadId: ThreadReferenceSchema.parse(threadId),
      harness: "opencode",
    });
    if (!identity) throw new Error("OpenCode thread identity is unavailable.");
    return identity;
  }

  private async native(threadId: string) {
    const identity = await this.identity(threadId);
    const binding = identity.bindings.find(candidate => candidate.harness === "opencode");
    if (!binding) throw new Error("OpenCode thread has no provider binding.");
    NativeThreadIdSchema.parse(binding.nativeThreadId);
    return { binding, identity };
  }
}
