/*
 * Exports:
 * - WorkbenchApprovalControllerOptions: lifecycle, presentation, saved-rule, delivery, and outcome ports.
 * - WorkbenchApprovalOpenResult: whether an opened approval was decided automatically, shown, or closed meanwhile.
 * - WorkbenchApprovalHandoff: opaque pending-approval state a successor controller adopts across core reloads.
 * - default WorkbenchApprovalController: own every live approval across providers, auto-allow patches inside approved claims, apply the thread's approval mode, fail hosted ones an away user would have to answer, wait in-process for Workbench-hosted ones (a reload's replay of the same invocation re-attaches instead of asking again), and expose shown requests a parent agent may decide for its child or a personal agent for the user; transports only adapt native requests and decisions.
 */
import { randomUUID } from "node:crypto";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type {
  WorkbenchApprovalMode, WorkbenchApprovalReviewContext, WorkbenchHarness, WorkbenchPendingUserInputRequest, WorkbenchUserInputRequest,
  WorkbenchUserInputResponse,
} from "workbench-shared/types";
import type { ApprovalReviewVerdict } from "workbench-shared/workbench/approval-review/approval-review-settings";
import type { ProjectId, WorkbenchThreadId, WorkbenchTurnId } from "workbench-shared/workbench/identity";
import type {
  WorkbenchApprovalDecision, WorkbenchApprovalOutcome, WorkbenchApprovalOutcomeEntry, WorkbenchApprovalSubject,
} from "workbench-shared/workbench/provider/provider-approval";
import type { WorkbenchTranscriptNotification } from "workbench-shared/workbench/provider/provider-observation";
import {
  WORKBENCH_APPROVAL_ALLOW_ONCE_LABEL,
  WORKBENCH_APPROVAL_ALLOW_SESSION_LABEL,
  WORKBENCH_APPROVAL_DECISION_QUESTION_ID,
  WORKBENCH_APPROVAL_DECLINE_LABEL,
} from "workbench-shared/workbench/thread/thread-user-input-requests";
import { UserAvailability } from "workbench-shared/workbench/thread/user-availability";
import type { ThreadDelegate } from "workbench-shared/workbench/thread/thread-delegation";
import type WorkbenchCommandApprovalController from "./WorkbenchCommandApprovalController";
import {
  canonicalApprovalWorkdir, COMMAND_APPROVAL_CONFIRMATION, hasApprovalConfirmation, matchesApprovalPrefix, parseApprovalCommand,
} from "../lib/workbench/command-approval-prefix";
import { getPackageScriptPrefix } from "../lib/workbench/package-script-prefixes";
import { buildWorkbenchApprovalPresentation } from "../lib/workbench/approval-presentation";

type LifecycleEvent =
  | { kind: "pendingInput"; questionnaire: null; requestKey: string; turnId: WorkbenchTurnId | null }
  | { kind: "inputResolved"; requestKey: string };

export interface WorkbenchApprovalControllerOptions {
  broadcast(harness: WorkbenchHarness, notification: WorkbenchTranscriptNotification): void;
  collectAnswerContext(harness: WorkbenchHarness, threadId: WorkbenchThreadId, signal: AbortSignal): Promise<void>;
  commandApprovals: Pick<WorkbenchCommandApprovalController, "match" | "save">;
  deliver(harness: WorkbenchHarness, input: { threadId: WorkbenchThreadId; requestKey: string; decision: WorkbenchApprovalDecision }): Promise<boolean>;
  log: ProcessLogPort;
  observeLifecycle(harness: WorkbenchHarness, threadId: WorkbenchThreadId, event: LifecycleEvent): Promise<void>;
  /** The thread's shown approval changed (shown or resolved); observers reread `list()`. */
  pendingChanged(threadId: WorkbenchThreadId): void;
  recordOutcome(entry: WorkbenchApprovalOutcomeEntry): Promise<void>;
  resolveProject(threadId: WorkbenchThreadId): Promise<ProjectId | null>;
  /** The thread's applied approval mode; only daemon-project threads ever carry a non-default mode. */
  resolveApprovalMode(threadId: WorkbenchThreadId): Promise<WorkbenchApprovalMode>;
  /** Ask the selected auto-approve reviewer; throws when no reviewer can judge. */
  review(input: { threadId: WorkbenchThreadId; subject: WorkbenchApprovalSubject }, signal: AbortSignal): Promise<ApprovalReviewVerdict>;
  /** Whether the thread's approved claims already cover every path a file write touches; absent means never. */
  coveredByClaims?(threadId: WorkbenchThreadId, paths: readonly string[]): Promise<boolean>;
  /** Whether this thread's hosted approvals fail for an away user unless they confirm blocking. */
  userAway(threadId: WorkbenchThreadId): Promise<boolean>;
}

export type WorkbenchApprovalOpenResult =
  | { kind: "decided"; decision: WorkbenchApprovalDecision }
  | { kind: "shown" }
  | { kind: "closed" };

type RememberCandidate = { label: string; prefix: string[] };

/** In-process wait of a Workbench-hosted request; settled here instead of through a provider transport. */
type HostedWaiter = { resolve(decision: WorkbenchApprovalDecision): void; reject(error: unknown): void };

type PendingApproval = {
  harness: WorkbenchHarness;
  threadId: WorkbenchThreadId;
  turnId: WorkbenchTurnId | null;
  itemId: string | null;
  requestKey: string;
  subject: WorkbenchApprovalSubject;
  request: WorkbenchUserInputRequest | null;
  remember: { projectId: ProjectId; workdir: string; candidates: RememberCandidate[] } | null;
  /** `decided`: a hosted decision made while no attempt was attached, waiting for its invocation's replay. */
  status: "opening" | "shown" | "responding" | "decided";
  /** The attached attempt of a hosted request; null while a reload replays its invocation, and for provider requests. */
  waiter: HostedWaiter | null;
  /** A hosted request's original invocation: replays of it re-attach here, and only its end retracts the approval. */
  invocation?: AbortSignal;
  decision?: WorkbenchApprovalDecision;
  /** Stops listening for the invocation's end once the entry is gone. */
  release?: () => void;
};

/** Shared by every controller generation; `current` is the committed owner, `ended` once no successor remains. */
export interface WorkbenchApprovalHandoff {
  readonly pending: Map<string, PendingApproval>;
  current: WorkbenchApprovalController;
  ended: boolean;
}

const key = (harness: WorkbenchHarness, requestKey: string) => `${harness}\0${requestKey}`;

function sanitize(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/[\u0000-\u001f\u007f-\u009f]/gu, "?").slice(0, 300);
}

function displayPrefix(prefix: readonly string[]) {
  return prefix.map(token => /\s/u.test(token) ? JSON.stringify(token) : token).join(" ");
}

export default class WorkbenchApprovalController {
  private readonly shared: WorkbenchApprovalHandoff;
  private readonly lifetime = new AbortController();

  /** A successor adopts `handoff` immediately but owns it only after `activate()`, so a discarded candidate changes nothing. */
  constructor(private readonly options: WorkbenchApprovalControllerOptions, handoff?: WorkbenchApprovalHandoff) {
    this.shared = handoff ?? { pending: new Map(), current: this, ended: false };
  }

  private get pending() { return this.shared.pending; }

  /** Take over the adopted approvals once the reload that created this generation commits. */
  activate() {
    this.shared.current = this;
  }

  captureReloadState(): WorkbenchApprovalHandoff {
    return this.shared;
  }

  /**
   * Show a Workbench-hosted approval and wait in-process for its decision. The wait survives core reloads:
   * whichever generation owns the shared approvals settles it. `signal` is this attempt; `invocation` is the original
   * call a reload replays. A replay re-attaches to its invocation's approval, so the approval mode, reviewer and saved
   * rules run once per invocation; only an answer or the invocation ending settles it.
   */
  async request(input: {
    harness: WorkbenchHarness;
    threadId: WorkbenchThreadId;
    turnId: WorkbenchTurnId | null;
    itemId: string | null;
    subject: WorkbenchApprovalSubject;
    /** The caller accepts waiting for an away user. */
    confirmBlockUntilUserAvailability?: boolean;
  }, signal: AbortSignal, invocation: AbortSignal = signal): Promise<WorkbenchApprovalDecision> {
    signal.throwIfAborted();
    invocation.throwIfAborted();
    let waiter!: HostedWaiter;
    const decided = new Promise<WorkbenchApprovalDecision>((resolve, reject) => { waiter = { resolve, reject }; });
    // Every rejection is also observed below through `await decided` or the signal; this only marks it handled.
    decided.catch(() => undefined);
    let entry = this.replayedEntry(input, invocation);
    const onAbort = () => {
      waiter.reject(signal.reason ?? new Error("The approval request was cancelled."));
      // The approval stays shown for a replay; the invocation's own end retracts it.
      if (entry?.waiter === waiter) entry.waiter = null;
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (entry) {
        if (entry.decision) {
          this.forget(entry);
          return entry.decision;
        }
        entry.waiter?.reject(new Error("A replay of this approval request took it over."));
        entry.waiter = waiter;
      } else {
        const requestKey = randomUUID();
        const { confirmBlockUntilUserAvailability, ...request } = input;
        const opened = this.show({ ...request, requestKey, allowSession: false }, waiter, invocation, confirmBlockUntilUserAvailability === true);
        // `show` registers the entry before its first await.
        entry = this.pending.get(key(input.harness, requestKey)) ?? null;
        await opened;
      }
      // Every path that ends an entry (answer, automatic decision, close, invocation end, shutdown) settles its waiter.
      return await decided;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** The approval an earlier attempt of the same invocation opened; one asking about something else is retracted. */
  private replayedEntry(input: { harness: WorkbenchHarness; threadId: WorkbenchThreadId; subject: WorkbenchApprovalSubject }, invocation: AbortSignal) {
    const entry = [...this.pending.values()].find(candidate => candidate.invocation === invocation
      && candidate.harness === input.harness && candidate.threadId === input.threadId);
    if (!entry) return null;
    if (JSON.stringify(entry.subject) === JSON.stringify(input.subject)) return entry;
    this.close(entry.harness, entry.requestKey);
    return null;
  }

  private forget(entry: PendingApproval) {
    if (this.pending.get(key(entry.harness, entry.requestKey)) === entry) this.pending.delete(key(entry.harness, entry.requestKey));
    entry.release?.();
  }

  /** Settle an approval that was never shown: a hosted attempt takes it now, or its invocation's replay later. */
  private decideUnshown(entry: PendingApproval, decision: WorkbenchApprovalDecision): WorkbenchApprovalOpenResult {
    if (entry.invocation && !entry.waiter) {
      entry.status = "decided";
      entry.decision = decision;
    } else {
      this.forget(entry);
      entry.waiter?.resolve(decision);
    }
    return { kind: "decided", decision };
  }

  /** Idempotent per (harness, requestKey): transports re-open what they still hold after a reload. */
  async open(input: {
    harness: WorkbenchHarness;
    threadId: WorkbenchThreadId;
    turnId: WorkbenchTurnId | null;
    itemId: string | null;
    requestKey: string;
    subject: WorkbenchApprovalSubject;
    allowSession: boolean;
  }): Promise<WorkbenchApprovalOpenResult> {
    return await this.show(input, null);
  }

  private async show(
    input: Parameters<WorkbenchApprovalController["open"]>[0], waiter: HostedWaiter | null, invocation?: AbortSignal,
    confirmedBlocking = false,
  ): Promise<WorkbenchApprovalOpenResult> {
    this.lifetime.signal.throwIfAborted();
    const existing = this.pending.get(key(input.harness, input.requestKey));
    if (existing) return { kind: "shown" };
    const entry: PendingApproval = {
      harness: input.harness, threadId: input.threadId, turnId: input.turnId, itemId: input.itemId,
      requestKey: input.requestKey, subject: input.subject, request: null, remember: null, status: "opening", waiter,
    };
    this.pending.set(key(input.harness, input.requestKey), entry);
    if (invocation) {
      const shared = this.shared;
      const ended = () => { shared.current.close(input.harness, input.requestKey); };
      invocation.addEventListener("abort", ended, { once: true });
      entry.invocation = invocation;
      entry.release = () => { invocation.removeEventListener("abort", ended); };
    }
    const isCurrent = () => this.pending.get(key(input.harness, input.requestKey)) === entry && !this.shared.ended;

    let summary: string | undefined;
    const policy = await this.applyApprovalMode(entry, input.subject);
    if (!isCurrent()) return { kind: "closed" };
    if (policy.kind === "allow") {
      const decided = this.decideUnshown(entry, { kind: "allowOnce" });
      await this.recordOutcome(entry, "autoApproved");
      return decided;
    }
    if (input.subject.kind === "command" && input.subject.rememberable) {
      try {
        const automatic = await this.evaluateSavedRules(entry, input.subject);
        if (!isCurrent()) return { kind: "closed" };
        if (automatic) {
          const decided = this.decideUnshown(entry, automatic);
          if (automatic.kind === "allowOnce") await this.recordOutcome(entry, "autoApproved");
          return decided;
        }
      } catch (error) {
        if (!isCurrent()) return { kind: "closed" };
        this.options.log({ source: "APPROVAL", subject: "saved command approvals", status: "failed", error });
        entry.remember = null;
        summary = "Saved command approvals are unavailable. Review this request manually.";
      }
    }
    // Native provider requests cannot confirm blocking, so only hosted ones fail for an away user. Failing rather than declining
    // keeps a parent's forwarded request from settling its child's as denied.
    if (waiter && !confirmedBlocking) {
      const away = await this.options.userAway(input.threadId);
      if (!isCurrent()) return { kind: "closed" };
      if (away) {
        this.forget(entry);
        waiter.reject(UserAvailability.away());
        return { kind: "closed" };
      }
    }

    entry.request = buildWorkbenchApprovalPresentation({
      id: `approval:${input.harness}:${input.requestKey}`,
      subject: input.subject,
      allowSession: input.allowSession,
      rememberOptions: entry.remember?.candidates.map(candidate => ({
        label: candidate.label,
        description: `Approve commands starting with \`${displayPrefix(candidate.prefix)}\` in this project.`,
      })),
      ...(summary ? { summary } : {}),
      ...(policy.review ? { review: policy.review } : {}),
    });
    entry.status = "shown";
    this.options.broadcast(input.harness, {
      method: "questionnaire/requested",
      params: { threadId: entry.threadId, turnId: entry.turnId, itemId: entry.itemId, requestKey: entry.requestKey, request: entry.request },
    });
    this.options.pendingChanged(entry.threadId);
    await this.observe(entry, { kind: "pendingInput", questionnaire: null, requestKey: entry.requestKey, turnId: entry.turnId });
    return isCurrent() ? { kind: "shown" } : { kind: "closed" };
  }

  /** The transport's native request went away (turn ended, tool aborted, upstream reset). */
  close(harness: WorkbenchHarness, requestKey: string) {
    const entry = this.pending.get(key(harness, requestKey));
    if (!entry) return;
    this.forget(entry);
    entry.waiter?.reject(new Error("The approval request ended before a decision."));
    // Unshown entries were never visible; decided ones already resolved visibly when answered.
    if (entry.status === "opening" || entry.status === "decided") return;
    void this.resolveVisibly(entry);
  }

  owns(threadId: string, requestKey: string) {
    return [...this.pending.values()].some(entry => entry.threadId === threadId && entry.requestKey === requestKey);
  }

  list(): WorkbenchPendingUserInputRequest[] {
    return [...this.pending.values()].flatMap(entry => entry.status === "shown" && entry.request ? [{
      harness: entry.harness, itemId: entry.itemId, request: entry.request,
      requestKey: entry.requestKey, threadId: entry.threadId, turnId: entry.turnId,
    }] : []);
  }

  /** One thread's shown approvals with what each asks, for a parent forwarding or denying its child's. */
  pendingFor(threadId: string): Array<{ requestKey: string; subject: WorkbenchApprovalSubject }> {
    return [...this.pending.values()].flatMap(entry => entry.threadId === threadId && entry.status === "shown"
      ? [{ requestKey: entry.requestKey, subject: entry.subject }] : []);
  }

  async respond(input: { threadId: string; requestKey: string; response: WorkbenchUserInputResponse }) {
    const entry = this.shownEntry(input.threadId, input.requestKey);
    const question = entry.request!.questions.find(candidate => candidate.id === WORKBENCH_APPROVAL_DECISION_QUESTION_ID);
    const offered = new Set(question?.options.map(option => option.label) ?? []);
    const selected = (input.response.answers[WORKBENCH_APPROVAL_DECISION_QUESTION_ID]?.answers ?? []).filter(answer => offered.has(answer));
    if (selected.length !== 1) throw new Error("Choose exactly one offered approval option.");
    const choice = selected[0]!;
    const remembered = entry.remember?.candidates.find(candidate => candidate.label === choice) ?? null;
    const decision: WorkbenchApprovalDecision | null = remembered || choice === WORKBENCH_APPROVAL_ALLOW_ONCE_LABEL
      ? { kind: "allowOnce" }
      : choice === WORKBENCH_APPROVAL_ALLOW_SESSION_LABEL
        ? { kind: "allowSession" }
        : choice === WORKBENCH_APPROVAL_DECLINE_LABEL ? { kind: "decline" } : null;
    if (!decision) throw new Error("Choose exactly one offered approval option.");
    return await this.settle(entry, decision, remembered && entry.remember
      ? () => this.options.commandApprovals.save(entry.remember!.projectId, entry.remember!.workdir, remembered.prefix) : null);
  }

  /**
   * Decide a shown approval without its questionnaire, as a parent agent does for its child or a personal agent for the user, who
   * then shows as `delegate` on the outcome; nothing is remembered.
   */
  async decide(input: { threadId: string; requestKey: string; decision: WorkbenchApprovalDecision; delegate?: ThreadDelegate }) {
    return await this.settle(this.shownEntry(input.threadId, input.requestKey), input.decision, null, input.delegate);
  }

  private shownEntry(threadId: string, requestKey: string) {
    const entry = [...this.pending.values()].find(candidate => candidate.threadId === threadId && candidate.requestKey === requestKey);
    if (!entry || entry.status !== "shown" || !entry.request) throw new Error("That approval is no longer pending.");
    return entry;
  }

  private async settle(
    entry: PendingApproval, decision: WorkbenchApprovalDecision, remember: (() => Promise<unknown>) | null, delegate?: ThreadDelegate,
  ) {
    const gone = () => new Error("That approval is no longer pending.");
    const isCurrent = () => this.pending.get(key(entry.harness, entry.requestKey)) === entry && !this.shared.ended;
    entry.status = "responding";
    try {
      if (remember) await remember();
      try {
        await this.options.collectAnswerContext(entry.harness, entry.threadId, this.lifetime.signal);
      } catch (error) {
        // The decision already owns settlement; context failure must not ask the user to decide twice.
        this.options.log({ source: "APPROVAL", subject: "context preparation", status: "failed", detail: "decision still delivered", error });
      }
    } catch (error) {
      // Nothing reached the transport yet, so the question stays answerable.
      if (isCurrent()) entry.status = "shown";
      throw error;
    }
    if (!isCurrent()) throw gone();
    // Settle ownership before delivery so the transport's own cleanup cannot race a second resolution.
    const awaitingReplay = Boolean(entry.invocation && !entry.waiter);
    if (awaitingReplay) {
      entry.status = "decided";
      entry.decision = decision;
    } else {
      this.forget(entry);
    }
    // The agent resumes on delivery; a status it reports next must land after its thread leaves pending input.
    await this.resolveVisibly(entry);
    if (entry.waiter) entry.waiter.resolve(decision);
    else if (!awaitingReplay && !await this.options.deliver(entry.harness, { threadId: entry.threadId, requestKey: entry.requestKey, decision })) throw gone();
    await this.recordOutcome(entry, decision.kind === "decline" ? "denied" : "approved", delegate);
    return { ok: true as const };
  }

  dispose() {
    this.lifetime.abort(new Error("The approval controller was disposed."));
    // A committed successor owns the shared approvals; a discarded candidate never owned them.
    if (this.shared.current !== this || this.shared.ended) return;
    this.shared.ended = true;
    for (const entry of this.pending.values()) {
      entry.release?.();
      entry.waiter?.reject(new Error("Workbench stopped before the approval was decided."));
      if (entry.status === "opening" || entry.status === "decided") continue;
      // Thread state is retiring with this owner; provider transports re-open what they still hold.
      this.options.broadcast(entry.harness, { method: "questionnaire/resolved", params: { threadId: entry.threadId, requestKey: entry.requestKey } });
    }
    const threadIds = new Set([...this.pending.values()].map(entry => entry.threadId));
    this.pending.clear();
    for (const threadId of threadIds) this.options.pendingChanged(threadId);
  }

  /**
   * Apply the thread's approval mode before anything is shown. Only an explicit skip or a reviewer allow decides;
   * every reviewer doubt or failure leaves the request for the person, with the verdict or failure shown beside it.
   */
  private async applyApprovalMode(entry: PendingApproval, subject: WorkbenchApprovalSubject): Promise<
    { kind: "allow" } | { kind: "ask"; review?: WorkbenchApprovalReviewContext }
  > {
    // Claims were approved as write permission, so a patch inside them needs no second decision.
    if (subject.kind === "patch" && subject.paths.length && this.options.coveredByClaims) {
      try {
        if (await this.options.coveredByClaims(entry.threadId, subject.paths)) return { kind: "allow" };
      } catch (error) {
        this.options.log({ source: "APPROVAL", subject: "claim coverage", status: "unavailable", detail: "applying the approval mode", error });
      }
    }
    let mode: WorkbenchApprovalMode;
    try {
      mode = await this.options.resolveApprovalMode(entry.threadId);
    } catch (error) {
      this.options.log({ source: "APPROVAL", subject: "approval mode", status: "unavailable", detail: "asking instead", error });
      return { kind: "ask" };
    }
    if (mode === "skip") return { kind: "allow" };
    if (mode !== "auto") return { kind: "ask" };
    try {
      const verdict = await this.options.review({ threadId: entry.threadId, subject }, this.lifetime.signal);
      return verdict.decision === "allow" ? { kind: "allow" } : {
        kind: "ask", review: { outcome: "manual", assessment: verdict.assessment, rationale: verdict.rationale },
      };
    } catch (error) {
      this.options.log({ source: "APPROVAL", subject: "auto-review", status: "failed", error });
      return { kind: "ask", review: { outcome: "failed", error: sanitize(error) } };
    }
  }

  private async evaluateSavedRules(entry: PendingApproval, subject: Extract<WorkbenchApprovalSubject, { kind: "command" }>): Promise<WorkbenchApprovalDecision | null> {
    const argv = parseApprovalCommand(subject.command);
    const workdir = canonicalApprovalWorkdir(subject.cwd);
    if (!argv || !workdir) return null;
    const projectId = await this.options.resolveProject(entry.threadId);
    if (!projectId) return null;
    const saved = await this.options.commandApprovals.match(projectId, workdir, argv);
    if (saved) {
      if (hasApprovalConfirmation(subject.justification)) return { kind: "allowOnce" };
      return {
        kind: "decline",
        feedback: `The command prefix ${JSON.stringify(saved.prefix)} has previously been approved to run outside the sandbox in ${saved.workdir} for this thread's project, but you must explicitly state that you are not bundling additional shell code into the command. If true, resubmit with this exact sentence on its own line in justification: "${COMMAND_APPROVAL_CONFIRMATION}" Otherwise, separate the shell operations and request approval normally. This is an automatic Workbench check, not a user rejection.`,
      };
    }
    const prefix = getPackageScriptPrefix(argv);
    entry.remember = prefix && matchesApprovalPrefix(argv, prefix) ? {
      projectId, workdir,
      candidates: [{ prefix, label: "Always allow" }],
    } : null;
    return null;
  }

  private async recordOutcome(entry: PendingApproval, outcome: WorkbenchApprovalOutcome, delegate?: ThreadDelegate) {
    if (!entry.itemId || !entry.turnId) return;
    try {
      await this.options.recordOutcome({
        threadId: entry.threadId, turnId: entry.turnId, itemId: entry.itemId, outcome, resolvedAt: Date.now(),
        ...delegate ? { delegate } : {},
      });
    } catch (error) {
      this.options.log({ source: "APPROVAL", subject: "outcome record", status: "failed", error });
    }
  }

  private async resolveVisibly(entry: PendingApproval) {
    this.options.broadcast(entry.harness, {
      method: "questionnaire/resolved", params: { threadId: entry.threadId, requestKey: entry.requestKey },
    });
    this.options.pendingChanged(entry.threadId);
    await this.observe(entry, { kind: "inputResolved", requestKey: entry.requestKey });
  }

  private async observe(entry: PendingApproval, event: LifecycleEvent) {
    try {
      await this.options.observeLifecycle(entry.harness, entry.threadId, event);
    } catch (error) {
      this.options.log({ source: "APPROVAL", subject: "thread state update", status: "failed", error });
    }
  }
}
