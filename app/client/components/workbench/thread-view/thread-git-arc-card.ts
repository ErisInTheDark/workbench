/*
 * Exports:
 * - GitArcCardState/GitArcCardStyle/GitArcPathGroup/GitArcCard: one Git arc call as a card: its line, its flat body and its
 *   closed preview.
 * - buildGitArcCard: derive that card from the call's intent, outcome, receipt, restack result, history report, tool-facing
 *   read (held, check, tree) or typed failure, and status facts.
 */
import {
  createGitArcOperationRejected,
  parseGitArcFailureReceipt,
  type GitArcFailure,
  type GitArcFailureAction,
} from "workbench-shared/workbench/git/git-arc-failures";
import type { GitArcEditResult } from "workbench-shared/workbench/git/git-arc-edit-contracts";
import { gitArcHistoryApplyRefuses, type GitArcHistoryReport } from "workbench-shared/workbench/git/git-arc-history";
import type { GitArcReceipt } from "workbench-shared/workbench/git/git-arc-receipts";
import type { GitArcRestackResult } from "workbench-shared/workbench/git/git-arc-restack";
import { parseGitArcStatus, type GitArcStatusPresentation } from "workbench-shared/workbench/git/git-arc-status";
import type { GitArcCommandAction, GitArcCommandIntent, ThreadCommandExecutionOutcome } from "../../../workbench/thread/thread-command-matchers";
import type { GitArcEditStep, GitArcHistoryStep } from "../../../workbench/thread/command-matchers/workbench-command-rendering";
import type { ThreadClaimMarker } from "./ThreadClaimedFileList";
import { stepLabel, stepLabels, type StepLabels, type StepState } from "./thread-step";
import {
  createThreadGitArcEditSummaryRows,
  createThreadGitArcStatusCounts,
  type ThreadGitArcCollapsedSummaryContent,
  type ThreadGitArcLineCount,
} from "./ThreadGitArcCollapsedSummary";
import { createThreadGitArcRestackCounts, summarizeGitArcRestack, type GitArcRestackSummary } from "./ThreadGitArcRestackEdits";
import { presentGitArcToolRead, type GitArcToolRead } from "./thread-git-arc-reads";

/** Declined Git arc calls read as failures: the arc did not change. */
export type GitArcCardState = Exclude<StepState, "declined">;

/**
 * How a card draws outside a run: one line opening into its flat body, or a line that also previews its result while
 * closed. In step chrome it is a `step` instead.
 */
export type GitArcCardStyle = "card" | "cardPreview" | "step";

/** One list of paths in a card's body, in the order the body shows them. */
export interface GitArcPathGroup {
  key: string;
  label: string;
  marker: ThreadClaimMarker;
  paths: readonly string[];
  danger: boolean;
  /** Exact path total when the receipt listed only some of them. */
  totalCount?: number;
  /** Per-path change totals, where the failure measured them. */
  totals?: ReadonlyMap<string, { additions: number; deletions: number }>;
}

export interface GitArcCard {
  action: GitArcCommandAction;
  state: GitArcCardState;
  style: GitArcCardStyle;
  /** What happened, such as "Planned"; a transfer's target subagent follows it separately. */
  label: string;
  transferTarget: string | null;
  /** The plan, proposal or layer it happened to; reads of the whole arc and counted releases name none. */
  subject: string | null;
  /** How many claims a completed plain release let go; its body lists them. */
  releasedCount: number | null;
  /**
   * Counts on the line: a status read's, whatever the agent asked to expand, or what a restack did; `empty` says what
   * no counts mean, where that is news.
   */
  lineCounts: { counts: ThreadGitArcLineCount[]; empty?: string } | null;
  /** Names the leading glyph for assistive technology. */
  iconLabel: string;
  failure: GitArcFailure | null;
  /** Conflicts need the user, so those cards open by themselves. */
  defaultOpen: boolean;
  preview: ThreadGitArcCollapsedSummaryContent | null;
  pathGroups: readonly GitArcPathGroup[];
  /** Counts a compact receipt reports instead of paths, such as "40 claimed files". */
  counts: Extract<ThreadGitArcCollapsedSummaryContent, { kind: "counts" }>["rows"];
  /** Repository roots of a multi-root arc, by root id. */
  memberRefs: NonNullable<GitArcReceipt["memberRefs"]>;
  stackedProposals: NonNullable<GitArcReceipt["stackedProposals"]>;
  stackedProposalCount: number | null;
  /** Status facts to lay out in the body, when this is a completed status read. */
  status: Partial<GitArcStatusPresentation> | null;
  /** Unstash conflicts the user resolves by editing markers in place. */
  conflictedPaths: readonly string[];
  /** What an applied edit session changed; previews, views, ends and reverts change nothing themselves, so they have none. */
  editTotals: { additions: number; deletions: number } | null;
  /** What a completed restack dropped, stripped, folded and rebased. */
  restack: GitArcRestackSummary | null;
  /** Where a stack history session stands after this call. */
  history: { report: GitArcHistoryReport } | null;
  /** Facts on the line: a history's stack sizes and step progress, or what a tool-facing read found. */
  meta: string[];
}

const HISTORY_PHASE_LABELS: Record<GitArcHistoryReport["phase"], string> = {
  applied: "Applied stack history",
  ended: "Ended stack history",
  finished: "Stack history ready to apply",
  held: "Held stack history",
  paused: "Paused stack history",
  undone: "Undid stack history",
};

/** A finished session that apply would refuse says so on its line; otherwise the phase names it. */
function historyLabel(report: GitArcHistoryReport) {
  return report.phase === "finished" && gitArcHistoryApplyRefuses(report) ? "Stack history apply would refuse" : HISTORY_PHASE_LABELS[report.phase];
}

function historyMeta(report: GitArcHistoryReport) {
  const plural = (count: number) => `${count} ${count === 1 ? "proposal" : "proposals"}`;
  return [
    ...report.source && report.rebuilt ? [`${report.source.proposals} → ${plural(report.rebuilt.proposals)}`] : [],
    ...report.steps && (report.phase === "paused" || report.phase === "held") ? [`step ${report.paused?.step ?? report.steps.done} of ${report.steps.total}`] : [],
  ];
}

const ACTION_LABELS: Record<GitArcCommandAction, StepLabels> = {
  adopt: stepLabels("Adopting claims", "Adopted claims", "Failed to adopt claims"),
  check: stepLabels("Checking claims", "Checked claims", "Failed to check claims"),
  claims: stepLabels("Updating claims", "Updated claims", "Failed to update claims"),
  compare: stepLabels("Comparing", "Compared", "Failed to compare"),
  continue: stepLabels("Continuing", "Continued", "Failed to continue"),
  diff: stepLabels("Diffing", "Diffed", "Failed to diff"),
  edit: stepLabels("Editing", "Edited", "Failed to edit"),
  held: stepLabels("Reading held paths", "Read held paths", "Failed to read held paths"),
  history: stepLabels("Reshaping stack history", "Reshaped stack history", "Failed to reshape stack history"),
  plan: stepLabels("Planning", "Planned", "Failed to plan"),
  planStart: stepLabels("Creating and starting", "Started", "Failed to create and start"),
  propose: stepLabels("Proposing", "Proposed", "Failed to propose"),
  release: stepLabels("Releasing", "Released", "Failed to release"),
  rescind: stepLabels("Rescinding", "Rescinded", "Failed to rescind"),
  restack: stepLabels("Restacking", "Restacked", "Failed to restack"),
  restore: stepLabels("Restoring", "Restored", "Failed to restore"),
  scope: stepLabels("Reading scope", "Read scope", "Failed to read scope"),
  stack: stepLabels("Stacking", "Stacked", "Failed to stack"),
  start: stepLabels("Starting", "Started", "Failed to start"),
  stash: stepLabels("Stashing", "Stashed", "Failed to stash"),
  stashDirt: stepLabels("Stashing dirt", "Stashed dirt", "Failed to stash dirt"),
  status: stepLabels("Reading status", "Status", "Failed to read status"),
  tree: stepLabels("Composing arc tree", "Composed arc tree", "Failed to compose arc tree"),
  unknown: stepLabels("Running action on", "Ran unrecognised action on", "Failed to run action on"),
  unstack: stepLabels("Unstacking", "Unstacked", "Failed to unstack"),
  unstash: stepLabels("Unstashing", "Unstashed", "Failed to unstash"),
  unstashDirt: stepLabels("Unstashing dirt", "Unstashed dirt", "Failed to unstash dirt"),
  views: stepLabels("Listing arc views", "Listed arc views", "Failed to list arc views"),
};

const EDIT_STEP_LABELS: Record<GitArcEditStep, StepLabels> = {
  apply: stepLabels("Applying edit", "Applied edit", "Failed to apply edit"),
  end: stepLabels("Ending edit", "Ended edit", "Failed to end edit"),
  revert: stepLabels("Reverting edit", "Reverted edit", "Failed to revert edit"),
  start: stepLabels("Previewing edit", "Previewed edit", "Failed to preview edit"),
  view: stepLabels("Viewing edit", "Viewed edit", "Failed to view edit"),
};

const HISTORY_STEP_LABELS: Record<GitArcHistoryStep, StepLabels> = {
  apply: stepLabels("Applying stack history", "Applied stack history", "Failed to apply stack history"),
  diff: stepLabels("Diffing rebuilt proposal", "Diffed rebuilt proposal", "Failed to diff rebuilt proposal"),
  end: stepLabels("Ending stack history", "Ended stack history", "Failed to end stack history"),
  replan: stepLabels("Replanning stack history", "Replanned stack history", "Failed to replan stack history"),
  resolve: stepLabels("Resolving stack history", "Resolved stack history", "Failed to resolve stack history"),
  rewind: stepLabels("Rewinding stack history", "Rewound stack history", "Failed to rewind stack history"),
  start: stepLabels("Starting stack history", "Started stack history", "Failed to start stack history"),
  undo: stepLabels("Undoing stack history", "Undid stack history", "Failed to undo stack history"),
  view: stepLabels("Viewing stack history", "Viewed stack history", "Failed to view stack history"),
};

const TRANSFER_LABELS = stepLabels("Transferring claims to", "Transferred claims to", "Failed to transfer claims to");
const DISOWN_LABELS = stepLabels("Disowning", "Disowned", "Failed to disown");
const DISCARD_DIRT_LABELS = stepLabels("Discarding dirt stash", "Discarded dirt stash", "Failed to discard dirt stash");
const RESTACK_CHECK_LABELS = stepLabels("Checking restack", "Checked restack", "Failed to check restack");
const PLAN_AND_ADOPT_LABELS = stepLabels("Planning and adopting changes", "Planned and adopted changes", "Failed to plan and adopt changes");
const ADOPT_INTO_PLAN_LABELS = stepLabels("Adopting changes into plan", "Adopted changes into plan", "Failed to adopt changes");
const START_WITH_ADOPTED_LABELS = stepLabels("Adopting changes and starting", "Started with adopted changes", "Failed to adopt changes and start");
const ADOPT_AND_START_LABELS = stepLabels("Adopting changes and starting", "Adopted changes and started", "Failed to adopt and start");

const CARD_STYLES: Record<GitArcCommandAction, Exclude<GitArcCardStyle, "step">> = {
  adopt: "card", check: "cardPreview", claims: "card", compare: "card", continue: "card", diff: "card", edit: "cardPreview", held: "card", history: "card", plan: "card",
  planStart: "card", propose: "card", release: "card", rescind: "card", restack: "card", restore: "cardPreview", scope: "cardPreview",
  stack: "card", start: "card", stash: "card", stashDirt: "cardPreview", status: "card", tree: "card", unknown: "card", unstack: "card", unstash: "card",
  unstashDirt: "cardPreview", views: "card",
};

const FAILURE_ACTIONS: Record<Exclude<GitArcCommandAction, "edit">, GitArcFailureAction> = {
  adopt: "arcAdoptSource", check: "arcCheck", claims: "arcClaims", compare: "compare", continue: "arcContinue", diff: "diff", held: "arcHeld", history: "arcHistory", plan: "planClaims",
  planStart: "planStart", propose: "proposalCreate", release: "arcRelease", rescind: "proposalRescind", restack: "arcRestack", restore: "restore",
  scope: "arcScope", stack: "arcStack", start: "arcStart", stash: "arcStash", stashDirt: "arcStashDirt", status: "arcStatus", tree: "arcTree", unknown: "unknown",
  unstack: "arcUnstack", unstash: "arcUnstash", unstashDirt: "arcUnstashDirt", views: "arcViews",
};

const EDIT_STEP_FAILURE_ACTIONS: Record<GitArcEditStep, GitArcFailureAction> = {
  apply: "arcEditApply", end: "arcEditEnd", revert: "arcEditRevert", start: "arcEditStart", view: "arcEditView",
};

/** Actions that set what the arc plans or claims; their cards list the resulting scope. */
const SCOPE_UPDATES: ReadonlySet<GitArcCommandAction> = new Set(["claims", "plan", "planStart", "start"]);
/** Actions that claim files, so a failure names the files it could not claim. */
const CLAIMING: ReadonlySet<GitArcCommandAction> = new Set(["claims", "continue", "plan", "planStart", "start"]);

function cardState(outcome: ThreadCommandExecutionOutcome, interrupted: boolean): GitArcCardState {
  if (interrupted) return "interrupted";
  return outcome === "completed" || outcome === "inProgress" || outcome === "timedOut" ? outcome : "failed";
}

function labelsFor(intent: GitArcCommandIntent, adoptOnly: boolean, adoptWithSelected: boolean): StepLabels {
  if (intent.action === "edit" && intent.editStep) return EDIT_STEP_LABELS[intent.editStep];
  if (intent.action === "history" && intent.historyStep) return HISTORY_STEP_LABELS[intent.historyStep];
  if (intent.action === "release" && intent.toSubagent) return TRANSFER_LABELS;
  if (intent.action === "release" && intent.disown) return DISOWN_LABELS;
  if (intent.action === "unstashDirt" && intent.discard) return DISCARD_DIRT_LABELS;
  if (intent.action === "restack" && intent.dryRun) return RESTACK_CHECK_LABELS;
  if (intent.action === "plan" && (adoptOnly || adoptWithSelected)) return adoptWithSelected ? PLAN_AND_ADOPT_LABELS : ADOPT_INTO_PLAN_LABELS;
  if (intent.action === "planStart" && (adoptOnly || adoptWithSelected)) return adoptWithSelected ? START_WITH_ADOPTED_LABELS : ADOPT_AND_START_LABELS;
  return ACTION_LABELS[intent.action];
}

function failureAction(intent: GitArcCommandIntent): GitArcFailureAction {
  if (intent.action !== "edit") return FAILURE_ACTIONS[intent.action];
  return intent.editStep ? EDIT_STEP_FAILURE_ACTIONS[intent.editStep] : "unknown";
}

/** Files a claim failure names: ignored paths, or every overlapping and drifted path. */
function failurePaths(failure: GitArcFailure | null) {
  if (!failure) return [];
  if (failure.code === "ignoredPaths") return failure.paths;
  if (failure.code !== "siblingClaimCollision" && failure.code !== "planDrift") return [];
  const paths = failure.conflicts.flatMap(({ overlaps }) => overlaps.map(({ requestedPath }) => requestedPath));
  if (failure.code === "planDrift") paths.push(...failure.snapshotPaths);
  return [...new Set(paths)];
}

/** What the primary path list means, from the outcome, the failure and the action. */
function primaryLabel(intent: GitArcCommandIntent, state: GitArcCardState, failure: GitArcFailure | null) {
  const { action } = intent;
  if (state === "timedOut") {
    if (action === "plan") return "Timed out planning";
    if (action === "planStart" || action === "start" || action === "continue") return "Timed out claiming";
    return action === "restore" ? "Timed out restoring" : "Timed out changing";
  }
  if (state === "failed") {
    if (failure?.code === "ignoredPaths") return action === "plan" || action === "planStart" ? "Failed to plan ignored file" : "Failed to claim ignored file";
    if (failure?.code === "dirtyPaths" && action === "plan") return "Failed to plan changed file";
    if (failure?.code === "planDrift") return "Failed to claim drifted file";
    if (action === "plan") return "Failed to plan";
    if (action === "planStart" || action === "start" || action === "continue") return "Failed to claim";
    if (action === "stashDirt") return "Failed to stash";
    if (action === "unstashDirt") return intent.discard ? "Failed to discard" : "Failed to unstash";
    return action === "release" ? "Failed to release" : "Failed to restore";
  }
  const completed: Partial<Record<GitArcCommandAction, string>> = {
    plan: "Planned", release: intent.disown ? "Disowned" : "Released", restore: "Restored", stash: "Stashed", stashDirt: "Stashed",
    unstash: "Unstashed", unstashDirt: intent.discard ? "Discarded" : "Restored",
  };
  return completed[action] ?? "Claimed";
}

/** The files the action itself is about, before any receipt inventory. */
function primaryPaths(intent: GitArcCommandIntent, receipt: GitArcReceipt | null, failure: GitArcFailure | null, selected: readonly string[], ordinarySelected: readonly string[]) {
  if (failure?.code === "ignoredPaths") return failure.paths;
  switch (intent.action) {
    case "plan":
    case "planStart":
      return intent.adoptPaths?.length ? ordinarySelected : receipt?.claimedPaths.length ? receipt.claimedPaths : selected;
    // A release names what it actually let go; the request only names what it asked for.
    case "release": return receipt?.removedClaims?.length ? receipt.removedClaims : selected;
    case "restore": return selected;
    case "stash": return receipt?.stashedPaths ?? [];
    case "unstash": return receipt?.claimedPaths ?? [];
    case "stashDirt": return receipt?.stashedPaths ?? selected;
    case "unstashDirt": return receipt?.restoredPaths ?? receipt?.stashedPaths ?? [];
    case "start":
    case "continue": return failurePaths(failure);
    default: return [];
  }
}

export function buildGitArcCard(input: {
  /** In step chrome (a run's command group, a retry's history) every call is a step; which calls get there is the host's rule. */
  asRunStep: boolean;
  /** The thread's current plan, which names a start that did not say which plan it started. */
  currentPlan: { checkpointCommit: string; intentName: string } | null;
  editResult: GitArcEditResult | null;
  failureReason: string | null;
  intent: GitArcCommandIntent;
  interruptedBySteer: boolean;
  name: string | null;
  outcome: ThreadCommandExecutionOutcome;
  receipt: GitArcReceipt | null;
  restackResult: GitArcRestackResult | null;
  /** A history session's report, from its typed result or its CLI text. */
  historyReport?: GitArcHistoryReport | null;
  statusFacts: Partial<GitArcStatusPresentation> | null | undefined;
  statusOutput: string | undefined;
  typedFailure: GitArcFailure | null;
  /** What a completed `held`, `check` or `tree` call printed, when its output came with the row. */
  read?: GitArcToolRead | null;
  /** Names a thread a read mentions: a known subagent's name, else a short id. */
  threadName?: (threadId: string) => string;
}): GitArcCard {
  const { editResult, intent, receipt } = input;
  const { action } = intent;
  const state = cardState(input.outcome, input.interruptedBySteer);
  const failed = state === "failed" || state === "timedOut";

  const failure = input.interruptedBySteer ? null : input.typedFailure
    ?? (failed ? parseGitArcFailureReceipt(input.failureReason ?? "") : null)
    ?? (state === "failed" ? createGitArcOperationRejected(failureAction(intent), input.failureReason?.trim() || "This Git arc action did not complete.") : null);

  const adoptPaths = intent.adoptPaths ?? [];
  const selected = receipt?.selectedPaths ?? intent.paths;
  const ordinarySelected = selected.filter(path => !adoptPaths.includes(path));
  const stateLabels = labelsFor(intent, adoptPaths.length > 0 && !ordinarySelected.length, adoptPaths.length > 0 && ordinarySelected.length > 0);

  const stackAction = action === "stack" || action === "unstack";
  const plannedRef = failure?.code === "planDrift" ? failure.planRef : intent.ref;
  const startsCurrentPlan = action === "start" && Boolean(input.currentPlan && plannedRef && input.currentPlan.checkpointCommit.startsWith(plannedRef));
  const subjectName = input.name
    ?? (intent.dirtStash || null)
    ?? (editResult ? `${editResult.fileCount} ${editResult.fileCount === 1 ? "file" : "files"}` : action === "edit" ? "edit session" : null)
    ?? (stackAction ? receipt?.layer ?? intent.layerTitle : null)
    ?? receipt?.intentName ?? intent.intentName
    ?? (startsCurrentPlan ? input.currentPlan?.intentName : null)
    ?? "git arc";

  // Path groups, in the order the body lists them.
  const claimedPaths = receipt?.claimedPaths ?? [];
  const scopeUpdate = SCOPE_UPDATES.has(action);
  const fullInventory = Boolean(receipt && (receipt.fullScope === true || (receipt.fullScope === undefined && scopeUpdate)));
  const showsUpdate = state === "completed" && scopeUpdate && receipt !== null;
  const ignored = failure?.code === "ignoredPaths";
  const drift = action === "start" && failure?.code === "planDrift" ? failure : null;
  const primaryMarker: ThreadClaimMarker = (state === "failed" && CLAIMING.has(action)) || (state === "completed" && action === "release")
    ? "unclaimed" : action === "plan" ? "planned" : "claimed";
  const adoptedMarker: ThreadClaimMarker = action === "plan" ? "planned" : "claimed";
  const primary = primaryPaths(intent, receipt, failure, selected, ordinarySelected);
  const primaryText = primaryLabel(intent, state, failure);
  const group = (key: string, label: string, marker: ThreadClaimMarker, paths: readonly string[], extra: Partial<GitArcPathGroup> = {}): GitArcPathGroup =>
    ({ danger: false, key, label, marker, paths, ...extra });
  const updates = showsUpdate ? [
    group("added", action === "plan" ? "Added to plan" : "Claimed", primaryMarker, receipt.additionalClaims ?? [],
      receipt.additionalClaimCount === undefined ? {} : { totalCount: receipt.additionalClaimCount }),
    group("removed", action === "plan" ? "Removed from plan" : "Released", "unclaimed", receipt.removedClaims ?? [],
      receipt.removedClaimCount === undefined ? {} : { totalCount: receipt.removedClaimCount }),
  ] : [];
  const inventory = fullInventory && receipt ? [
    group("planned", "Planned", "planned", receipt.plannedPaths ?? []),
    group("claimed", "Claimed", "claimed", claimedPaths),
    group("adopted", "Adopted", adoptedMarker, receipt.adoptedPaths ?? []),
  ] : [];
  const primaryGroup = group("primary", primaryText, primaryMarker, primary, {
    danger: failed,
    ...(drift?.comparison ? { totals: new Map(drift.comparison.map(({ additions, deletions, path }) => [path, { additions, deletions }])) } : {}),
  });
  const adoptGroup = group("adopt", state === "failed" ? "Failed to adopt" : state === "timedOut" ? "Timed out adopting" : state === "inProgress" ? "Adopting"
    : action === "planStart" ? "Adopted and claimed" : "Adopted into plan", state === "failed" ? "unclaimed" : adoptedMarker, ignored ? [] : adoptPaths, { danger: failed });
  const heldGroup = group("held", "Claimed", "claimed", claimedPaths);
  const read = state === "completed" && input.read
    ? presentGitArcToolRead(input.read, input.threadName ?? (threadId => `thread ${threadId.slice(0, 8)}`))
    : null;
  // A scope update's change is the news; its full inventory only matters when nothing changed.
  const pathGroups = [
    ...updates,
    ...(updates.some(entry => entry.paths.length) ? [] : inventory),
    ...(receipt?.planningDrift ?? []).map(entry => group(`drift:${entry.previousRef}`, "Changed since planning", "dirty", entry.paths)),
    ...(!fullInventory && !showsUpdate ? [primaryGroup, adoptGroup] : []),
    // A receipt that did not say whether it is the full scope still names what the arc holds.
    ...(!fullInventory && receipt?.fullScope === undefined && action !== "plan" && action !== "planStart" ? [heldGroup] : []),
  ].filter(entry => entry.paths.length);

  const status = action === "status" && state === "completed"
    ? input.statusFacts ?? (input.statusOutput === undefined ? null : parseGitArcStatus(input.statusOutput).data ?? null)
    : null;
  const stackedProposals = stackAction ? receipt?.stackedProposals ?? [] : [];
  const counts = ([
    [receipt?.claimedPathCount, "claimed", "claimed"],
    [receipt?.plannedPathCount, "planned", "planned"],
    [receipt?.adoptedPathCount, "adopted", adoptedMarker],
  ] as const).flatMap(([count, noun, marker]) => count === undefined ? [] : [{ label: `${count} ${noun} ${count === 1 ? "file" : "files"}`, marker }]);

  const historyReport = action === "history" && state === "completed" ? input.historyReport ?? null : null;
  // A report previews where the session stands while closed: its conflicts, or whether apply would land.
  const style: GitArcCardStyle = input.asRunStep ? "step" : historyReport ? "cardPreview" : CARD_STYLES[action];
  const restack = action === "restack" && state === "completed" && input.restackResult ? summarizeGitArcRestack(input.restackResult) : null;
  const restackCounts = restack ? createThreadGitArcRestackCounts(restack) : [];
  // Only preview cards keep a result visible while closed: edited files, or the first file list.
  const editRows = editResult ? createThreadGitArcEditSummaryRows(editResult.files) : [];
  // A read's lists draw in its opened body, which loads them; the closed line previews the first when it already has it.
  const first = pathGroups[0] ?? read?.pathGroups[0];
  const preview: ThreadGitArcCollapsedSummaryContent | null = style !== "cardPreview" ? null
    : editRows.length ? { changes: editRows, kind: "files" }
      : first ? { kind: "claims", label: first.label, marker: first.marker, paths: [...first.paths], totalCount: first.totalCount ?? first.paths.length }
        : counts.length ? { kind: "counts", rows: counts } : null;

  const transfer = action === "release" && intent.toSubagent ? intent.toSubagent : null;
  // A plain release or disown is about how many claims it let go, not which plan they belonged to.
  const releasedCount = action === "release" && !transfer && state === "completed" && primary.length
    ? receipt?.removedClaimCount ?? primary.length : null;
  const adoptFromSubagent = action === "adopt" && Boolean(intent.source?.name || intent.source?.threadId);
  return {
    action,
    state,
    style,
    label: historyReport ? historyLabel(historyReport) : stepLabel(stateLabels, state),
    transferTarget: transfer,
    subject: action === "check" || action === "held" || action === "history" || action === "tree" || action === "views" || action === "rescind" || action === "restack" || action === "status" || action === "scope" || releasedCount !== null ? null : subjectName,
    releasedCount,
    lineCounts: status ? { counts: createThreadGitArcStatusCounts(status), empty: "nothing claimed, pending or dirty" }
      : restackCounts.length ? { counts: restackCounts } : null,
    iconLabel: transfer ? "release claims to subagent" : adoptFromSubagent ? "adopt claims from subagent" : `${action} git arc`,
    failure,
    defaultOpen: Boolean(receipt?.conflictedPaths?.length || editResult?.conflictedPaths.length) || action === "unknown",
    preview,
    pathGroups,
    counts,
    memberRefs: receipt?.memberRefs ?? [],
    stackedProposals,
    stackedProposalCount: stackAction ? receipt?.stackedProposals?.length ?? receipt?.proposals?.length ?? null : null,
    status,
    conflictedPaths: action === "unstash" || action === "unstashDirt" ? receipt?.conflictedPaths ?? [] : [],
    editTotals: editResult?.phase === "applied" ? { additions: editResult.additions, deletions: editResult.deletions } : null,
    restack,
    history: historyReport ? { report: historyReport } : null,
    meta: historyReport ? historyMeta(historyReport) : read?.meta ?? [],
  };
}
