/*
 * Exports:
 * - renderForwardedBlockedNotice/renderForwardedPromotedNotice: a parent's quiet notices that its forwarded child is blocked or was promoted.
 * - createEmptySubagentQuestionnaireResponse: resolve every pending question without a selection.
 * - renderSubagentQuestionnaireOutput/renderSubagentTurnOutput: render paused and settled WB turns, leading with the lifecycle's thread error or interruption; a user decision (approval or permission) shows what it asks and the parent's forward/deny route.
 * - renderSubagentWaitResultOutput: identify which child triggered a multiplexed wait while preserving singular output.
 * - renderSubagentYieldOutput: a yielded wait's live progress per selected child, including an unanswered model request.
 * - SubagentSettleHandover/SubagentLanes/SubagentSettleReceipt: what a settle moved to the parent, every child's outcome, and the lanes left.
 * - countSubagentLanes: per profile, how many unsettled children work now, which wait on their parent's answer, and which are idle.
 * - renderSubagentListOutput/renderSubagentSettleOutput: render relationship lists, unsettled rows' lock, calls running over two
 *   minutes by transcript item, an unanswered model request and, while working or needing attention, their last edit; and
 *   per-child settlement receipts with lanes.
 * - renderSubagentClaimWait: group a child's blocked paths by their owning agent.
 * - renderSubagentProfilesOutput: list subagent profiles for a parent agent (the user's own only with all), each naming its
 *   quota, then what each shown quota has left.
 */
import type { WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { GitArcWait } from "workbench-shared/workbench/git/git-arc-wait";
import { isWorkbenchApprovalRequest } from "workbench-shared/workbench/thread/thread-user-input-requests";
import type { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import { formatDuration } from "workbench-shared/workbench/format-duration";
import { getWorkbenchAgentPathLabel } from "workbench-shared/workbench/agent-paths";
import { isSubagentProfile } from "workbench-shared/workbench/state/composer-profile-state";
import { renderSubagentProfileUsage, type SubagentProfileUsage } from "./subagent-profile-usage";
import type {
  WorkbenchComposerProfile, WorkbenchSubagentActivity, WorkbenchSubagentSummary, WorkbenchUserInputRequest, WorkbenchUserInputResponse,
} from "workbench-shared/types";

/** A parent's quiet next-input notice that its forwarded child is blocked on the user; `asks` is the question's first line. */
export function renderForwardedBlockedNotice(name: string, threadId: WorkbenchThreadId, asks: string | null) {
  const asked = asks ? ` (asks: ${JSON.stringify(asks)})` : "";
  return `Notice: forwarded subagent ${name} is blocked${asked}. Read it with thread_recall --thread ${threadId}; message ${name} if you can unblock it.`;
}

/** A parent's next-input notice that the user promoted its forwarded child. */
export function renderForwardedPromotedNotice(name: string, threadId: WorkbenchThreadId) {
  return `Notice: the user promoted your forwarded subagent ${name} to a top-level thread (${threadId}); it is no longer your subagent.`;
}

export function createEmptySubagentQuestionnaireResponse(request: WorkbenchUserInputRequest): WorkbenchUserInputResponse {
  return { answers: Object.fromEntries(request.questions.map((question) => [question.id, { answers: [] }])) };
}

function trailingCommentary(thread: { turns: Turn[] }) {
  const items = thread.turns.at(-1)?.items ?? [];
  const messages: string[] = [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.type === "userMessage") break;
    if (item.type === "agentMessage" && item.phase === "commentary" && item.text.trim()) messages.unshift(item.text.trim());
  }
  return messages.join("\n\n");
}

const USER_DECISION_ROUTE = "Answer with subagent approval: forward it to the user, or deny it. A message does not answer it.";
const QUESTION_ROUTE = "Answer with a message to this subagent.";

function renderApproval(request: WorkbenchUserInputRequest) {
  const { command, files, review } = request.approval ?? {};
  return [
    request.title.trim(),
    ...request.questions.flatMap(question => [question.header.trim(), question.question.trim()]),
    ...(command ? [
      `Command:\n${command.command}`,
      `Working directory: ${command.cwd}`,
      command.justification ? `Reason: ${command.justification}` : "",
      command.networkTarget ? `Network target: ${command.networkTarget}` : "",
    ] : []),
    files ? `${files.action === "claim" ? "Claim" : "Write"} paths:\n${files.paths.join("\n")}` : "",
    review ? review.outcome === "manual"
      ? `Auto-review would not decide this (${review.assessment})${review.rationale ? `: ${review.rationale}` : "."}`
      : `Auto-review failed: ${review.error}` : "",
    USER_DECISION_ROUTE,
  ].filter(Boolean).join("\n");
}

function describePermission(permission: WorkbenchPermissionSubject) {
  switch (permission.kind) {
    case "mcpTool": return `Allow MCP tool call ${permission.server}/${permission.tool}`;
    case "mcpAuthorization": return `Sign in to MCP server ${permission.server} at ${permission.host}`;
    case "mcpConnection": return `Connect MCP server ${permission.server} at ${permission.url}`;
    case "mcpRegistration": return `Add ${permission.scope} MCP server ${permission.server}: ${permission.commandLine}`;
    case "mcpSubscription": return [
      `Subscribe to MCP event ${permission.server}/${permission.event} with ${permission.arguments}, up to ${permission.maxPerHour} an hour`,
      permission.keepAwake ? "keeping the daemon awake" : "",
      permission.holdWhilePaused ? "holding events while paused" : "",
      permission.filter ? `filtered by: ${permission.filter}` : "",
    ].filter(Boolean).join(", ");
    case "network": return "";
    case "delegation": return `Act for the user (${permission.action}): ${permission.detail}`;
    case "git": return [
      `Git ${permission.action}: ${permission.summary}`,
      ...permission.replaced.length ? [`Replaces:`, ...permission.replaced.map(commitLine)] : [],
      ...permission.commits.length ? [permission.replaced.length ? "With:" : "Commits:", ...permission.commits.map(commitLine)] : [],
    ].join("\n");
  }
}

function commitLine(commit: { sha: string | null; title: string }) {
  return `  ${commit.sha ? commit.sha.slice(0, 12) : "(new)"} ${commit.title}`;
}

function renderPermission(request: WorkbenchUserInputRequest, permission: WorkbenchPermissionSubject) {
  return [
    ...request.questions.flatMap(question => [question.header.trim(), question.question.trim()]),
    describePermission(permission),
    USER_DECISION_ROUTE,
  ].filter(Boolean).join("\n");
}

function renderQuestion(request: WorkbenchUserInputRequest) {
  if (isWorkbenchApprovalRequest(request)) return renderApproval(request);
  if (request.permission) return renderPermission(request, request.permission);
  return [...request.questions.map((question) => {
    const lines = [question.header.trim(), question.question.trim()].filter(Boolean);
    lines.push(...question.options.map((option, index) => `${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}`));
    return lines.join("\n");
  }), QUESTION_ROUTE].join("\n\n");
}

export function renderSubagentQuestionnaireOutput(thread: { turns: Turn[] }, request: WorkbenchUserInputRequest) {
  return [trailingCommentary(thread), renderQuestion(request)].filter(Boolean).join("\n\n");
}

function renderLifecycleEnding(lifecycle: WorkbenchThreadLifecycle | null) {
  if (lifecycle?.kind !== "needsAttention") return "";
  if (lifecycle.reason === "providerFailed") {
    const resume = lifecycle.resumeAt !== undefined
      ? ` Usage limit reached; Workbench resumes this subagent by itself around ${new Date(lifecycle.resumeAt).toLocaleString()}.`
      : lifecycle.resumeWhenReachable ? " Provider unreachable; Workbench resumes this subagent by itself once it is reachable again." : "";
    return `Thread error: ${lifecycle.error}${resume}`;
  }
  return lifecycle.reason === "interrupted" ? "Turn was interrupted. Unless its cache expired while auto resume is set to wait, Workbench resumes this subagent by itself shortly." : "";
}

export function renderSubagentTurnOutput(thread: { turns: Turn[] }, lifecycle: WorkbenchThreadLifecycle | null) {
  const messages = (thread.turns.at(-1)?.items ?? []).filter((item): item is Extract<typeof item, { type: "agentMessage" }> => (
    item.type === "agentMessage" && Boolean(item.text.trim())
  ));
  const finalMessage = messages.slice().reverse().find((item) => item.phase === "final_answer");
  return [renderLifecycleEnding(lifecycle), (finalMessage ?? messages.at(-1))?.text.trim() ?? ""].filter(Boolean).join("\n\n");
}

export function renderSubagentWaitResultOutput({
  multiplexed,
  name,
  outcome,
  output,
  threadId,
}: {
  multiplexed: boolean;
  name: string;
  outcome: "finished" | "needs-interaction";
  output: string;
  threadId: string;
}) {
  if (!multiplexed) return output;
  const status = outcome === "needs-interaction" ? "needs interaction" : "finished its current turn";
  return [`Subagent ${name} (${threadId}) ${status}.`, output].filter(Boolean).join("\n\n");
}

/** Shorter calls are ordinary work; longer ones may be hung, so the parent gets their transcript items. */
const LONG_CALL_MS = 2 * 60_000;
const COMMAND_CHARS = 64;

type ReportedActivity = Extract<WorkbenchSubagentActivity, { kind: "reported" }>;

function longCalls(activity: WorkbenchSubagentActivity | undefined, now: number) {
  return activity?.kind === "reported" ? activity.runningCalls.filter(call => now - call.since >= LONG_CALL_MS) : [];
}

function describeCall(call: ReportedActivity["runningCalls"][number], now: number) {
  const label = call.kind === "shell" ? `shell "${clipCommand(call.label)}"` : call.label;
  return `- ${label} for ${formatDuration(now - call.since)} (item ${call.itemId})`;
}

/** Progress facts (mode, edits, reports) only matter while a child still works or waits on its parent. */
function renderActivity(activity: WorkbenchSubagentActivity | undefined, status: WorkbenchThreadLifecycle["kind"], now: number) {
  if (!activity) return [];
  if (activity.kind === "unavailable") return [`Activity: unavailable from ${activity.hostname}`];
  const calls = longCalls(activity, now);
  const ago = (at: number | null) => at === null ? "none" : `${formatDuration(now - at)} ago`;
  return [
    ...calls.length ? ["Running over 2m:", ...calls.map(call => describeCall(call, now))] : [],
    ...activity.modelWait ? [`Waiting for model: ${formatDuration(now - activity.modelWait.since)} (no output yet)`] : [],
    ...status === "working" || status === "needsAttention" ? [
      ...activity.mode ? [`Mode: ${activity.mode.name} (${formatDuration(now - activity.mode.since)})`] : [],
      `Last edit: ${ago(activity.lastEditAt)}`,
      ...activity.lastParentMessageAt === undefined ? [] : [`Last message to you: ${ago(activity.lastParentMessageAt)}`],
    ] : [],
  ];
}

const MODEL_WAIT_HINT = "waiting for model: its provider has not started answering; slow providers can take minutes, so this alone does not mean the subagent is stuck";

function waitsForModel(subagent: WorkbenchSubagentSummary) {
  return subagent.activity?.kind === "reported" && Boolean(subagent.activity.modelWait);
}

/** A yielded wait's progress for each selected child still working, so a queued child never reads as dead. */
export function renderSubagentYieldOutput(children: readonly WorkbenchSubagentSummary[], now = Date.now()) {
  const progress = children.flatMap(child => {
    const status = child.lifecycle?.kind ?? "working";
    const lines = renderActivity(child.activity, status, now);
    return lines.length ? [[`${child.name}:`, ...lines.map(line => `  ${line}`)].join("\n")] : [];
  });
  return [
    `No selected child became ready before the yield time. ${progress.length ? "Wait again, or act on their progress:" : "Wait again."}`,
    ...progress,
    ...children.some(waitsForModel) ? [MODEL_WAIT_HINT] : [],
  ].join("\n\n");
}

const CLAIM_OWNERS = 10;
const CLAIM_PATHS = 5;
const CLAIM_PATH_CHARS = 500;

export function renderSubagentClaimWait(
  name: string, claims: GitArcWait, parent: WorkbenchThreadId, names: ReadonlyMap<WorkbenchThreadId, string>,
) {
  return [
    `${name} is waiting for claims:`,
    ...claims.owners.slice(0, CLAIM_OWNERS).map(owner => {
      const label = owner.threadId === parent ? "you" : names.get(owner.threadId) ?? `thread ${owner.threadId}`;
      const paths = owner.paths.slice(0, CLAIM_PATHS).map(path => path.slice(0, CLAIM_PATH_CHARS)).join(", ");
      return `- ${label}: ${paths}${owner.paths.length > CLAIM_PATHS ? ` (+${owner.paths.length - CLAIM_PATHS} more)` : ""}`;
    }),
    ...(claims.owners.length > CLAIM_OWNERS ? [`${claims.owners.length - CLAIM_OWNERS} more owners.`] : []),
    `Transfer claims or wake ${name} with a message.`,
  ].join("\n");
}
function clipCommand(command: string) {
  const line = command.replace(/\s+/gu, " ").trim();
  return line.length > COMMAND_CHARS ? `${line.slice(0, COMMAND_CHARS)}...` : line;
}

export function renderSubagentListOutput(
  subagents: readonly WorkbenchSubagentSummary[],
  settled: boolean,
  nextCursor: string | null,
  { formatTool, now = Date.now() }: {
    /** One Workbench tool as the caller invokes it. */
    formatTool: (id: string) => string;
    now?: number;
  },
) {
  if (!subagents.length) return settled ? "No settled subagents." : "No unsettled subagents.";
  const names = new Map(subagents.map(child => [child.threadId, child.name]));
  const rows = subagents.map((subagent) => {
    const status = subagent.lifecycle?.kind ?? (subagent.activityStatus === "active" ? "working" : "completed");
    return [
      `Name: ${subagent.name}`,
      `Status: ${status}`,
      `Task: ${subagent.title}`,
      `Last activity: ${new Date(subagent.lastActivityAt).toLocaleString()}`,
      ...(!settled && subagent.claimWait ? [renderSubagentClaimWait(subagent.name, subagent.claimWait, subagent.parentThreadId, names)] : []),
      `Thread ID: ${subagent.threadId}`,
      ...(settled ? [] : [...subagent.forwarded ? ["Control: Forwarded"] : [], ...renderActivity(subagent.activity, status, now)]),
    ].join("\n");
  });
  const hints = [] as string[];
  if (!settled && subagents.some((subagent) => subagent.forwarded)) {
    hints.push("forwarded: the user works with this subagent directly; message it, settle it once done, or take it back with subagent_forward");
  }
  if (!settled && subagents.some(subagent => longCalls(subagent.activity, now).length)) {
    hints.push(`running over 2m: inspect a call with ${formatTool("transcript_show")}, passing the child's thread id and the call's item id`);
  }
  if (!settled && subagents.some(waitsForModel)) hints.push(MODEL_WAIT_HINT);
  if (settled) hints.push("in order to resume a settled thread, use `--id <id>` instead of `--name <name>`");
  if (settled && nextCursor) hints.push(`Next cursor: ${nextCursor}`);
  return [...rows, ...hints].join("\n\n");
}

function formatContextTokens(tokens: number) {
  return tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/u, "")}M` : `${Math.round(tokens / 1000)}k`;
}

function renderProfile(profile: WorkbenchComposerProfile, quota: string | undefined) {
  const agent = getWorkbenchAgentPathLabel(profile.agentPath);
  const facts = [
    profile.model,
    profile.reasoningEffort ? `${profile.reasoningEffort} effort` : null,
    profile.contextWindowTokens ? `${formatContextTokens(profile.contextWindowTokens)} context` : null,
    profile.serviceTier === "fast" ? "fast mode" : null,
    agent ? `agent ${agent}` : null,
    quota ? `quota ${quota}` : null,
  ].filter(Boolean).join(", ");
  return [
    `- ${profile.name || profile.model} (${facts})`,
    ...(profile.description ? [`  ${profile.description.replace(/\s*\n\s*/gu, " ")}`] : []),
    `  id ${profile.id}`,
  ].join("\n");
}

/**
 * With no described profile, every profile is offered: an unmarked library must not leave agents without one. The user's
 * own profiles show only with `all`. Each shown profile names the quota it spends, and one block after them says what
 * each quota a shown profile spends has left.
 */
export function renderSubagentProfilesOutput(
  profiles: readonly WorkbenchComposerProfile[],
  usage: SubagentProfileUsage | null = null,
  { all = false, now = Date.now() }: { all?: boolean; now?: number } = {},
) {
  if (!profiles.length) return "No profiles exist. Ask the user to create one in the composer's profile editor.";
  const described = profiles.filter(isSubagentProfile);
  const offered = described.length ? described : profiles;
  const own = profiles.filter(profile => !offered.includes(profile));
  const shown = all ? profiles : offered;
  const render = (profile: WorkbenchComposerProfile) => renderProfile(profile, usage?.sourceByProfile[profile.id]);
  const usageBlock = usage ? renderSubagentProfileUsage(usage, shown, now) : null;
  const ownBlock = !own.length ? []
    : all ? [["The user's own profiles; use only when the user names one:", ...own.map(render)].join("\n")]
      : [`${own.length} of the user's own profiles hidden; list them with all only when the user names one.`];
  return [
    ["Subagent profiles; pass an id as profileId:", ...offered.map(render)].join("\n"),
    ...ownBlock,
    ...(usageBlock ? [usageBlock] : []),
  ].join("\n\n");
}

export interface SubagentSettleHandover {
  claimCount: number;
  /** Dirt stashes that stay parked with the settled child until their eviction. */
  leftDirtStashes?: string[];
  stashedPathCount: number;
  todoIds: number[];
}

export type SubagentLanes =
  /**
   * `working`: children working now per profile, most first; `waiting`: names of children waiting on their parent's answer;
   * `idle`: names of other unsettled children not working.
   */
  | { working: Array<{ profile: string; count: number }>; waiting: string[]; idle: string[] }
  | { unreadable: string };

export interface SubagentSettleReceipt {
  settled: Array<{ name: string; threadId: string; handover?: SubagentSettleHandover }>;
  blocked: Array<{ name: string; threadId: string; reason: string }>;
  lanes?: SubagentLanes;
}

const UNNAMED_PROFILE = "unnamed profile";

export function countSubagentLanes(unsettled: readonly WorkbenchSubagentSummary[]): SubagentLanes {
  const counts = new Map<string, number>();
  const waiting: string[] = [];
  const idle: string[] = [];
  for (const child of unsettled) {
    const lifecycle = child.lifecycle;
    if (lifecycle?.kind === "needsAttention" && lifecycle.reason === "pendingInput") { waiting.push(child.name); continue; }
    if (lifecycle?.kind !== "working") { idle.push(child.name); continue; }
    const profile = child.profileName || UNNAMED_PROFILE;
    counts.set(profile, (counts.get(profile) ?? 0) + 1);
  }
  const working = [...counts].map(([profile, count]) => ({ profile, count }))
    .sort((left, right) => right.count - left.count || left.profile.localeCompare(right.profile));
  return { working, waiting, idle };
}

function describeLanes(lanes: SubagentLanes) {
  if ("unreadable" in lanes) return [`Working now: could not be read: ${lanes.unreadable}`];
  return [
    `Working now: ${lanes.working.length ? lanes.working.map(({ profile, count }) => `${count} ${profile}`).join(", ") : "none"}.`,
    ...lanes.waiting.length ? [`Waiting on your answer: ${lanes.waiting.join(", ")}.`] : [],
    ...lanes.idle.length ? [`Not working, unsettled: ${lanes.idle.join(", ")}.`] : [],
  ];
}

function describeHandover({ claimCount, leftDirtStashes = [], stashedPathCount, todoIds }: SubagentSettleHandover) {
  const git = [
    claimCount ? `${claimCount} claim${claimCount === 1 ? "" : "s"}` : "",
    stashedPathCount ? "saved stash" : "",
  ].filter(Boolean).join(" and ");
  const parts = [
    git ? `adopted ${git}` : "",
    todoIds.length ? `moved todo${todoIds.length === 1 ? "" : "s"} ${todoIds.join(", ")} to you` : "",
    leftDirtStashes.length ? `left dirt stashes ${leftDirtStashes.join(", ")} with the child, evicted 14 days after settling` : "",
  ].filter(Boolean);
  return parts.length ? ` with handover: ${parts.join("; ")}` : " with handover: nothing to move";
}

export function renderSubagentSettleOutput({ settled, blocked, lanes }: SubagentSettleReceipt) {
  const lines = [
    ...settled.map(entry => `Settled ${entry.name} (${entry.threadId})${entry.handover ? describeHandover(entry.handover) : ""}.`),
    ...blocked.map(entry => `Not settled ${entry.name} (${entry.threadId}): ${entry.reason}`),
  ];
  return [lines.length ? lines.join("\n") : "No subagents were settled.", ...lanes ? describeLanes(lanes) : []].join("\n");
}
