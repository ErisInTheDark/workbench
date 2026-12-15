/*
 * No production exports. Tests protect the single live approval owner: approval modes, claim-covered patches, presentation, saved rules, decisions, outcomes and cleanup.
 */
import assert from "node:assert/strict";
import { formatProcessLog } from "workbench-shared/process/process-log";
import { test } from "node:test";
import type { WorkbenchApprovalMode, WorkbenchHarness } from "workbench-shared/types";
import type { ApprovalReviewVerdict } from "workbench-shared/workbench/approval-review/approval-review-settings";
import { ProjectIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchApprovalDecision, WorkbenchApprovalOutcomeEntry, WorkbenchApprovalSubject } from "workbench-shared/workbench/provider/provider-approval";
import { UserAvailability } from "workbench-shared/workbench/thread/user-availability";
import { COMMAND_APPROVAL_CONFIRMATION } from "../lib/workbench/command-approval-prefix";
import WorkbenchApprovalController, { type WorkbenchApprovalHandoff } from "./WorkbenchApprovalController";

const threadId = WorkbenchThreadIdSchema.parse("11111111-1111-4111-8111-111111111111");
const turnId = WorkbenchTurnIdSchema.parse("22222222-2222-4222-8222-222222222222");
const projectId = ProjectIdSchema.parse("33333333-3333-4333-8333-333333333333");
const prefix = ["vp", "run", "service:restart"];

function command(overrides: Partial<Extract<WorkbenchApprovalSubject, { kind: "command" }>> = {}): WorkbenchApprovalSubject {
  return {
    kind: "command", command: "vp run service:restart --watch", cwd: "C:/repo", commandActions: [],
    justification: "Run checks.", networkTarget: null, rememberable: true, ...overrides,
  };
}

function harness(options: {
  saved?: boolean; failSave?: boolean; deliverable?: boolean; handoff?: WorkbenchApprovalHandoff;
  mode?: WorkbenchApprovalMode; review?: () => Promise<ApprovalReviewVerdict>;
  /** Holds every `inputResolved` thread-state update open until it settles. */
  resolvingLifecycle?: Promise<void>;
  claimed?: readonly string[];
  away?: boolean;
} = {}) {
  const events: string[] = [];
  const delivered: WorkbenchApprovalDecision[] = [];
  const outcomes: WorkbenchApprovalOutcomeEntry[] = [];
  const saves: string[][] = [];
  const reviews: string[] = [];
  const errors: string[] = [];
  const controller = new WorkbenchApprovalController({
    resolveApprovalMode: async () => options.mode ?? "approvals",
    review: async ({ subject }) => {
      reviews.push(subject.kind);
      if (!options.review) throw new Error("no reviewer configured");
      return await options.review();
    },
    broadcast: (_harness: WorkbenchHarness, notification) => { events.push(notification.method); },
    collectAnswerContext: async () => { events.push("context"); },
    pendingChanged: () => {},
    commandApprovals: {
      match: async () => options.saved ? { id: "6ec53578-a9ef-44df-8f4b-bb62f2d8ae4a", projectId, workdir: "c:/repo", prefix } : null,
      save: async (_project, _workdir, selected) => {
        if (options.failSave) throw new Error("permission store unavailable");
        saves.push([...selected]);
        return { id: "6ec53578-a9ef-44df-8f4b-bb62f2d8ae4a", projectId, workdir: "c:/repo", prefix: [...selected] };
      },
    },
    deliver: async (_harness, input) => {
      events.push("deliver");
      delivered.push(input.decision);
      return options.deliverable ?? true;
    },
    log: entry => { errors.push(formatProcessLog(entry)); },
    observeLifecycle: async (_harness, _thread, event) => {
      if (event.kind === "inputResolved") await options.resolvingLifecycle;
      events.push(event.kind);
    },
    recordOutcome: async entry => { outcomes.push(entry); },
    resolveProject: async () => projectId,
    userAway: async () => options.away === true,
    ...options.claimed ? { coveredByClaims: async (_thread, paths) => paths.every(candidate => options.claimed!.includes(candidate)) } : {},
  }, options.handoff);
  const open = (requestKey: string, subject = command()) => controller.open({
    harness: "claude", threadId, turnId, itemId: `item-${requestKey}`, requestKey, subject, allowSession: false,
  });
  const choose = (requestKey: string, answers: string[]) => controller.respond({
    threadId, requestKey, response: { answers: { decision: { answers } } },
  });
  const options_ = (requestKey: string) => controller.list().find(pending => pending.requestKey === requestKey)
    ?.request.questions[0]?.options.map(option => option.label) ?? [];
  const review = (requestKey: string) => controller.list().find(pending => pending.requestKey === requestKey)?.request.approval?.review ?? null;
  return { controller, events, delivered, outcomes, saves, reviews, errors, open, choose, options: options_, review };
}

test("skip approvals decides every request without asking or reviewing, and records it as auto-approved", async () => {
  const h = harness({ mode: "skip", saved: true });
  assert.deepEqual(await h.open("first"), { kind: "decided", decision: { kind: "allowOnce" } });
  assert.deepEqual(await h.open("patch", { kind: "patch", reason: null, grantRoot: null, paths: ["C:/x.txt"] }),
    { kind: "decided", decision: { kind: "allowOnce" } });
  assert.deepEqual(h.outcomes.map(({ outcome }) => outcome), ["autoApproved", "autoApproved"]);
  assert.deepEqual(h.events, [], "nothing is shown");
  assert.deepEqual(h.reviews, []);
});

test("auto-approve allows what the reviewer allows and records it as auto-approved", async () => {
  const h = harness({ mode: "auto", review: async () => ({ decision: "allow", assessment: "allow, low risk", rationale: "Routine read." }) });
  assert.deepEqual(await h.open("first"), { kind: "decided", decision: { kind: "allowOnce" } });
  assert.deepEqual(h.reviews, ["command"]);
  assert.deepEqual(h.outcomes.map(({ outcome }) => outcome), ["autoApproved"]);
  assert.deepEqual(h.events, []);
});

test("auto-approve falls back to the person with the reviewer's verdict when it is unsure or refuses", async () => {
  const h = harness({ mode: "auto", review: async () => ({ decision: "manual", assessment: "deny, high risk", rationale: "Deletes system files." }) });
  assert.deepEqual(await h.open("first"), { kind: "shown" });
  assert.deepEqual(h.review("first"), { outcome: "manual", assessment: "deny, high risk", rationale: "Deletes system files." });
  await h.choose("first", ["Decline"]);
  assert.deepEqual(h.delivered, [{ kind: "decline" }]);
  assert.deepEqual(h.outcomes.map(({ outcome }) => outcome), ["denied"]);
});

test("a failing reviewer never decides: the person is asked and the failure is reported", async () => {
  const h = harness({ mode: "auto", review: async () => { throw new Error("TypeSafe key rejected"); } });
  assert.deepEqual(await h.open("first"), { kind: "shown" });
  const review = h.review("first");
  assert.equal(review?.outcome, "failed");
  assert.match(review?.outcome === "failed" ? review.error : "", /TypeSafe key rejected/u);
  assert.ok(h.errors.some(message => message.includes("TypeSafe key rejected")));
  assert.deepEqual(h.outcomes, []);
});

test("patches wholly inside approved claims decide without asking, even with approvals on; anything else still asks", async () => {
  const h = harness({ mode: "approvals", claimed: ["C:/claimed.txt", "C:/also.txt"] });
  const patch = (paths: string[]): WorkbenchApprovalSubject => ({ kind: "patch", reason: null, grantRoot: null, paths });
  assert.deepEqual(await h.open("covered", patch(["C:/claimed.txt", "C:/also.txt"])), { kind: "decided", decision: { kind: "allowOnce" } });
  assert.deepEqual(h.outcomes.map(({ outcome }) => outcome), ["autoApproved"]);
  assert.deepEqual(await h.open("partial", patch(["C:/claimed.txt", "C:/other.txt"])), { kind: "shown" });
  assert.deepEqual(await h.open("command", command({ command: "C:/claimed.txt" })), { kind: "shown" });
});

test("approvals on keeps asking without consulting a reviewer", async () => {
  const h = harness({ mode: "approvals", review: async () => ({ decision: "allow", assessment: "allow, low risk", rationale: "fine" }) });
  assert.deepEqual(await h.open("first"), { kind: "shown" });
  assert.deepEqual(h.reviews, []);
});

test("an approval closed while its review is running is never decided", async () => {
  let release!: (verdict: ApprovalReviewVerdict) => void;
  const h = harness({ mode: "auto", review: () => new Promise(resolve => { release = resolve; }) });
  const opened = h.open("first");
  for (let attempt = 0; attempt < 20 && !release; attempt++) await Promise.resolve();
  h.controller.close("claude", "first");
  release({ decision: "allow", assessment: "allow, low risk", rationale: "fine" });
  assert.deepEqual(await opened, { kind: "closed" });
  assert.deepEqual(h.outcomes, []);
});

test("a shown approval carries command context, offers one-shot and remember choices, and records its answered outcome", async () => {
  const h = harness();
  assert.deepEqual(await h.open("first"), { kind: "shown" });
  assert.deepEqual(h.events, ["questionnaire/requested", "pendingInput"]);
  const pending = h.controller.list()[0]!;
  assert.equal(pending.request.approval?.command?.command, "vp run service:restart --watch");
  assert.equal(pending.itemId, "item-first");
  assert.equal(h.options("first").includes("Allow for session"), false);
  assert.ok(h.options("first").some(label => label.includes("Always allow")));
  const remembered = pending.request.questions[0]?.options.find(option => option.label.includes("Always allow"));
  assert.match(remembered?.description ?? "", /vp run service:restart/u);
  assert.doesNotMatch(remembered?.description ?? "", /C:\/repo|future script|confirmation/iu);
  await assert.rejects(h.choose("first", []), /exactly one/u);
  await assert.rejects(h.choose("first", ["Allow once", "Decline"]), /exactly one/u);
  await h.choose("first", ["Allow once"]);
  assert.deepEqual(h.delivered, [{ kind: "allowOnce" }]);
  assert.deepEqual(h.outcomes.map(({ itemId, outcome }) => [itemId, outcome]), [["item-first", "approved"]]);
  assert.deepEqual(h.events.slice(2), ["context", "questionnaire/resolved", "inputResolved", "deliver"]);
  assert.deepEqual(h.controller.list(), []);
  await assert.rejects(h.choose("first", ["Allow once"]), /no longer pending/u);
});

test("a parent reads its child's shown request and decides it directly, carrying feedback and saving no rule", async () => {
  const h = harness();
  await h.open("child", command({ justification: "Install deps." }));
  assert.deepEqual(h.controller.pendingFor(threadId), [{ requestKey: "child", subject: command({ justification: "Install deps." }) }]);
  assert.deepEqual(h.controller.pendingFor("someone-else"), []);
  await h.controller.decide({ threadId, requestKey: "child", decision: { kind: "decline", feedback: "Use the sandbox." } });
  assert.deepEqual(h.delivered, [{ kind: "decline", feedback: "Use the sandbox." }]);
  assert.deepEqual(h.saves, []);
  assert.deepEqual(h.outcomes.map(({ outcome }) => outcome), ["denied"]);
  assert.deepEqual(h.controller.pendingFor(threadId), []);
  await assert.rejects(h.controller.decide({ threadId, requestKey: "child", decision: { kind: "allowOnce" } }), /no longer pending/u);
});

test("the agent receives a decision only after its thread has left pending input", async () => {
  let leavePendingInput!: () => void;
  const h = harness({ resolvingLifecycle: new Promise(resolve => { leavePendingInput = resolve; }) });
  const hosted = await shownHostedRequest(h);
  await h.open("provider");
  let hostedDecided = false;
  void hosted.decision.then(() => { hostedDecided = true; });
  const responses = [h.choose("provider", ["Allow once"]), h.choose(hosted.requestKey, ["Allow once"])];
  for (let attempt = 0; attempt < 20; attempt++) await Promise.resolve();
  assert.deepEqual(h.delivered, [], "the provider resumed while its thread still showed pending input");
  assert.equal(hostedDecided, false, "the hosted wait resumed while its thread still showed pending input");
  leavePendingInput();
  await Promise.all(responses);
  assert.deepEqual(h.delivered, [{ kind: "allowOnce" }]);
  assert.deepEqual(await hosted.decision, { kind: "allowOnce" });
});

test("remembering a prefix saves before delivering, and a failed save keeps the question answerable", async () => {
  const failing = harness({ failSave: true });
  await failing.open("first");
  const always = failing.options("first").find(label => label.includes("Always allow"))!;
  await assert.rejects(failing.choose("first", [always]), /permission store unavailable/u);
  assert.deepEqual(failing.delivered, []);
  assert.equal(failing.controller.list().length, 1);

  const h = harness();
  await h.open("first");
  await h.choose("first", [h.options("first").find(label => label.includes("Always allow"))!]);
  assert.deepEqual(h.saves, [prefix]);
  assert.deepEqual(h.delivered, [{ kind: "allowOnce" }]);
});

test("commands without a Workbench-owned prefix offer no remembered choice", async () => {
  const h = harness();
  await h.open("first", command({ command: "echo hello" }));
  assert.equal(h.options("first").some(label => label.includes("Always allow")), false);
});

test("saved rules decide without asking: confirmed runs auto-approve, unconfirmed ones refuse with feedback", async () => {
  const confirmed = harness({ saved: true });
  assert.deepEqual(
    await confirmed.open("first", command({ justification: `Run checks.\n${COMMAND_APPROVAL_CONFIRMATION}` })),
    { kind: "decided", decision: { kind: "allowOnce" } },
  );
  assert.deepEqual(confirmed.outcomes.map(({ outcome }) => outcome), ["autoApproved"]);
  assert.deepEqual(confirmed.events, [], "nothing is shown for an automatic decision");

  const unconfirmed = harness({ saved: true });
  const result = await unconfirmed.open("first");
  assert.ok(result.kind === "decided" && result.decision.kind === "decline" && result.decision.feedback?.includes(COMMAND_APPROVAL_CONFIRMATION));
  assert.deepEqual(unconfirmed.outcomes, []);

  const unrememberable = harness({ saved: true });
  assert.deepEqual(await unrememberable.open("first", command({ rememberable: false })), { kind: "shown" });
});

test("closing, failed delivery and disposal retract the question; re-opening a held request is idempotent", async () => {
  const h = harness();
  await h.open("held");
  assert.deepEqual(await h.open("held"), { kind: "shown" });
  assert.equal(h.events.filter(event => event === "questionnaire/requested").length, 1);
  h.controller.close("claude", "held");
  await Promise.resolve();
  assert.deepEqual(h.events.slice(-2), ["questionnaire/resolved", "inputResolved"]);
  await assert.rejects(h.choose("held", ["Decline"]), /no longer pending/u);

  const gone = harness({ deliverable: false });
  await gone.open("first");
  await assert.rejects(gone.choose("first", ["Decline"]), /no longer pending/u);
  assert.deepEqual(gone.outcomes, []);
  assert.ok(gone.events.includes("questionnaire/resolved"));
  assert.deepEqual(gone.controller.list(), []);

  const disposed = harness();
  await disposed.open("first");
  disposed.controller.dispose();
  assert.equal(disposed.events.at(-1), "questionnaire/resolved");
  assert.deepEqual(disposed.controller.list(), []);
});

async function shownHostedRequest(h: ReturnType<typeof harness>, signal = new AbortController().signal, invocation?: AbortSignal) {
  const decision = h.controller.request({ harness: "claude", threadId, turnId, itemId: "item-hosted", subject: command() }, signal, invocation);
  for (let attempt = 0; attempt < 20 && !h.controller.list().length; attempt++) await Promise.resolve();
  const shown = h.controller.list()[0];
  assert.ok(shown, "the hosted approval was not shown");
  return { decision, requestKey: shown.requestKey };
}

test("hosted waits settle in-process on response, and cancellation or shutdown rejects and retracts them", async () => {
  const h = harness();
  const answered = await shownHostedRequest(h);
  await h.choose(answered.requestKey, ["Allow once"]);
  assert.deepEqual(await answered.decision, { kind: "allowOnce" });
  assert.equal(h.events.includes("deliver"), false, "hosted decisions never route through a provider");

  const abort = new AbortController();
  const cancelled = await shownHostedRequest(h, abort.signal);
  abort.abort(new Error("tool call cancelled"));
  await assert.rejects(cancelled.decision, /tool call cancelled/u);
  assert.deepEqual(h.controller.list(), []);
  assert.deepEqual(h.events.slice(-2), ["questionnaire/resolved", "inputResolved"]);

  const stopping = await shownHostedRequest(h);
  h.controller.dispose();
  await assert.rejects(stopping.decision, /stopped/u);
});

test("an away user fails hosted approvals unshown, without deciding them, unless the caller confirms blocking", async () => {
  const h = harness({ away: true });
  await assert.rejects(
    h.controller.request({ harness: "claude", threadId, turnId, itemId: "item-hosted", subject: command() }, new AbortController().signal),
    error => UserAvailability.isAway(error),
  );
  assert.deepEqual(h.events, [], "nothing is shown");
  assert.deepEqual(h.outcomes, []);
  assert.deepEqual(h.controller.list(), []);

  const confirmed = h.controller.request({
    harness: "claude", threadId, turnId, itemId: "item-confirmed", subject: command(), confirmBlockUntilUserAvailability: true,
  }, new AbortController().signal);
  for (let attempt = 0; attempt < 20 && !h.controller.list().length; attempt++) await Promise.resolve();
  const shown = h.controller.list()[0];
  assert.ok(shown, "the confirmed approval was not shown");
  await h.choose(shown.requestKey, ["Allow once"]);
  assert.deepEqual(await confirmed, { kind: "allowOnce" });
});

test("an away user does not stop approvals the approval mode or saved rules decide", async () => {
  const skipped = harness({ away: true, mode: "skip" });
  assert.deepEqual(await skipped.controller.request({ harness: "claude", threadId, turnId, itemId: "item", subject: command() }, new AbortController().signal),
    { kind: "allowOnce" });
  const saved = harness({ away: true, saved: true });
  const subject = command({ justification: `Run checks.\n${COMMAND_APPROVAL_CONFIRMATION}` });
  assert.deepEqual(await saved.controller.request({ harness: "claude", threadId, turnId, itemId: "item", subject }, new AbortController().signal),
    { kind: "allowOnce" });
});

test("native provider approvals are still shown to an away user; they cannot confirm blocking", async () => {
  const h = harness({ away: true });
  assert.deepEqual(await h.open("native"), { kind: "shown" });
});

test("a core reload hands pending approvals to the committed successor without retracting them", async () => {
  const previous = harness();
  const hosted = await shownHostedRequest(previous);
  await previous.open("native");

  // A discarded reload candidate never takes over.
  const discarded = harness({ handoff: previous.controller.captureReloadState() });
  discarded.controller.dispose();
  assert.equal(previous.controller.list().length, 2);

  const successor = harness({ handoff: previous.controller.captureReloadState() });
  successor.controller.activate();
  previous.controller.dispose();
  assert.equal(previous.events.includes("questionnaire/resolved"), false, "the retiring generation retracts nothing");
  assert.deepEqual(await successor.open("native"), { kind: "shown" }, "a provider re-open after reload stays idempotent");
  assert.deepEqual(successor.events, []);

  await successor.choose(hosted.requestKey, ["Decline"]);
  assert.deepEqual(await hosted.decision, { kind: "decline" });
  await successor.choose("native", ["Allow once"]);
  assert.deepEqual(successor.delivered, [{ kind: "allowOnce" }]);
});

/** A reload aborts the attempt, then the registry replays the same invocation on the successor. */
async function reloadAndReplay(review: () => Promise<ApprovalReviewVerdict>) {
  const invocation = new AbortController();
  const attempt = new AbortController();
  const previous = harness({ mode: "auto", review });
  const first = await shownHostedRequest(previous, attempt.signal, invocation.signal);
  const successor = harness({ mode: "auto", review, handoff: previous.controller.captureReloadState() });
  successor.controller.activate();
  previous.controller.dispose();
  attempt.abort(new Error("runtime reload"));
  await assert.rejects(first.decision, /runtime reload/u);
  const replay = () => successor.controller.request(
    { harness: "claude", threadId, turnId, itemId: "item-hosted", subject: command() }, new AbortController().signal, invocation.signal);
  return { previous, successor, invocation, requestKey: first.requestKey, replay };
}

test("a replayed hosted request re-attaches to the shown approval without reviewing it again", async () => {
  let reviews = 0;
  const { previous, successor, requestKey, replay } = await reloadAndReplay(async () => (
    ++reviews === 1 ? { decision: "manual", assessment: "deny, high risk", rationale: "Machine files." }
      : { decision: "allow", assessment: "allow, low risk", rationale: "Claims write nothing." }
  ));
  assert.deepEqual(successor.controller.list().map(pending => pending.requestKey), [requestKey], "the reload retracted nothing");
  assert.equal([...previous.events, ...successor.events].includes("questionnaire/resolved"), false);
  const decision = replay();
  await Promise.resolve();
  assert.equal(reviews, 1);
  assert.deepEqual(successor.controller.list().map(pending => pending.requestKey), [requestKey]);
  await successor.choose(requestKey, ["Decline"]);
  assert.deepEqual(await decision, { kind: "decline" });
  assert.deepEqual(successor.controller.list(), []);
});

test("an answer given between the reload and its replay reaches the replay", async () => {
  const { successor, requestKey, replay } = await reloadAndReplay(async () => ({ decision: "manual", assessment: "deny, high risk", rationale: null }));
  await successor.choose(requestKey, ["Allow once"]);
  assert.deepEqual(await replay(), { kind: "allowOnce" });
});

test("ending the invocation without a replay retracts its approval", async () => {
  const { successor, invocation } = await reloadAndReplay(async () => ({ decision: "manual", assessment: "deny, high risk", rationale: null }));
  invocation.abort(new Error("tool call cancelled"));
  await Promise.resolve();
  assert.deepEqual(successor.controller.list(), []);
  assert.deepEqual(successor.events.slice(-2), ["questionnaire/resolved", "inputResolved"]);
});
