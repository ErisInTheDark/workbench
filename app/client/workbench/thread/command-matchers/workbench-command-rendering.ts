/*
 * Exports:
 * - WorkbenchGitArcOperation/GitArcEditStep/isGitArcEditStep/GitArcHistoryStep/isGitArcHistoryStep: Git operation intent,
 *   scope deltas, edit session steps and stack history session steps.
 * - GitCheckpointCommitCommandIntent: proposal-card message and explicit or target-resolved commit mode.
 * - WorkbenchMessageOperation: global thread-message intent with its user-visible simple version.
 * - WorkbenchFeedbackOperation: titled feedback intent shared by CLI and MCP presentation.
 * - parseWorkbenchFeedbackId: read the stored report id from a feedback call's acknowledgement.
 * - WORKBENCH_VIS_ACTIONS/WorkbenchVisOperation: one vis session start, end, answer read, browser snapshot/screenshot, component
 *   test or MCP matcher test shared by CLI and MCP presentation.
 * - WorkbenchTodoOperation: one wb todo list, add or remove intent.
 * - WorkbenchWebOperation/readWorkbenchWebOperation: one `wb web` search or raw page fetch.
 * - WorkbenchHtmlOperation/readWorkbenchHtmlOperation/isWorkbenchHtmlUrlTarget: one `wb html` outline, text search or section read of
 *   a file or url, and whether its target is a url it may fetch.
 * - WorkbenchSubagentOperation: subagent operation intent.
 * - WorkbenchCommandRendering: shared renderer result.
 * - isWorkbenchCommandPresentationName: recognise supported presentation names.
 * - getUnknownGitArcCommandRoute: keep unrecognised arc requests inside bounded Git presentation.
 * - GIT_ARC_MATCHER_IDS: the command matcher id for each arc action, shared by CLI and MCP routes.
 * - WorkbenchCommandPresentationName/WORKBENCH_COMMAND_PRESENTATION_NAMES: canonical CLI/MCP tool inventory.
 * - WorkbenchCommandRoute/WorkbenchSpecializedOperation/WorkbenchCommandPresentationContext: specialised and simple command routes.
 * - getWorkbenchCommandRoute/getWorkbenchCommandRendering/getWorkbenchCommandSummaryDisplay/getWorkbenchCommandRouteSummaryDisplay: resolve arguments into shared presentation.
 */
import type { JsonValue } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchSkillSummary } from "workbench-shared/types";
import { readWorkbenchSkillDirectoryName } from "workbench-shared/workbench/skill-paths";
import {
  WORKBENCH_FEEDBACK_TITLE_FALLBACK,
  type WorkbenchFeedbackCategory,
  type WorkbenchFeedbackChannel,
} from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import { VirtualRepoWarmRequestSchema } from "workbench-shared/workbench/repo/virtual-repo-contract";
import { WEB_TOOL_ACTIONS } from "workbench-shared/workbench/web/web-tool-results";
import { HTML_TOOL_ACTIONS } from "workbench-shared/workbench/html/html-tool-results";
import type { SkillMcpMatchers } from "workbench-shared/workbench/skills/SkillMcpMatcherRuntime";
import { mcpToolLabel } from "../../mcp-tool-label";

import { readBrowseAction } from "./browse-actions";
import { CommandMatcher } from "./core";
import {
  createEmptyCommandSummaryStats,
  summarizeDisplayParts,
} from "./helpers";
import { tokenizeCommand } from "./helpers";
import RipgrepCommand from "./ripgrep";
import type {
  CommandMatcherResult,
  ThreadCommandDetailRow,
  ThreadCommandDisplayPart,
  ThreadCommandSummaryDisplay,
  ThreadCommandSummaryStats,
} from "./types";
import type { WorkbenchThreadRecallOperation } from "./thread-context";

export const WORKBENCH_COMMAND_PRESENTATION_NAMES = [
  "toc",
  "skill",
  "rg",
  "rm",
  "tokens",
  "tokens_instructions",
  "tokens_project",
  "tokens_skill",
  "feedback",
  "thread_state",
  // Former workflow tools `thread_state` replaced; keep earlier calls rendering.
  "proof_of_work",
  "mode_set",
  "todo",
  "todo_remove",
  "task_slice",
  "mcp_tools",
  // Former enable-request tool; keeps earlier calls rendering.
  "mcp_request",
  "mcp_call",
  "mcp_authorize",
  "mcp_connect",
  "mcp_register",
  "mcp_download",
  "mcp_events",
  "mcp_subscribe",
  "mcp_unsubscribe",
  "mcp_edit_subscription",
  "network_request",
  // Vis is deferred; its CLI matcher and `mcp_call` on server wb render through these names, which also keep earlier MCP calls rendering.
  "vis_start",
  "vis_end",
  "vis_read",
  "vis_snapshot",
  "vis_screenshot",
  "vis_test",
  "vis_match",
  "request_user_input",
  "request_user_input_wait",
  "request_user_input_cancel",
  "message_agent",
  // Former name of `message_agent`; keeps earlier calls rendering.
  "message",
  "message_wait",
  "shell_wait",
  "shell_stop",
  "subagent_list",
  "subagent_profiles",
  "subagent_create",
  "subagent_wait",
  "subagent_stop",
  "subagent_settle",
  "subagent_forward",
  // Parents no longer promote; keeps earlier calls rendering as promote cards.
  "subagent_promote",
  "subagent_approval",
  "subagent_queue",
  "subagent_dequeue",
  "task_get",
  "task_set",
  "task_completed",
  "task_blocked",
  "thread_refresh",
  // Compaction is deferred; its calls run through `mcp_call` on server wb.
  "compaction_start",
  "compaction_include",
  "compaction_note",
  "compaction_finish",
  "thread_recall_search",
  "thread_recall_expand",
  "thread_recall",
  "thread_summary",
  "git_add",
  "git_unstage",
  "git_commit",
  "git_repo",
  "git_plan_claims",
  "git_plan_start",
  "git_arc_claims",
  "git_arc_scope",
  "git_arc_status",
  "git_arc_reword",
  "git_arc_start",
  "git_arc_adopt",
  // The arc stash tools' earlier names; keeps earlier calls rendering as stash cards.
  "git_arc_stash",
  "git_arc_unstash",
  "git_stash_arc",
  "git_unstash_arc",
  "git_stash_dirt",
  "git_unstash_dirt",
  "git_arc_stack",
  "git_arc_unstack",
  "git_arc_restack",
  "git_arc_wait",
  "git_arc_continue",
  "git_arc_edit_start",
  "git_arc_edit_view",
  "git_arc_edit_apply",
  "git_arc_edit_revert",
  "git_arc_edit_end",
  "git_arc_history_start",
  "git_arc_history_view",
  "git_arc_history_resolve",
  "git_arc_history_rewind",
  "git_arc_history_replan",
  "git_arc_history_diff",
  "git_arc_history_apply",
  "git_arc_history_undo",
  "git_arc_history_end",
  "git_arc_tree",
  "git_arc_held",
  "git_arc_views",
  "git_arc_check",
  "git_arc_release",
  "git_arc_compare",
  "git_arc_diff",
  "git_arc_propose",
  "git_arc_rescind",
  "git_arc_restore",
  "browse_run",
  "browse_raw",
  "browse_sessions",
  "browse_stop",
  "browse_forget",
  "web_search",
  "web_fetch",
  "html_outline",
  "html_find",
  "html_read",
] as const;

export type WorkbenchCommandPresentationName = typeof WORKBENCH_COMMAND_PRESENTATION_NAMES[number];

const GIT_ARC_EDIT_STEPS = ["start", "view", "apply", "revert", "end"] as const;
export type GitArcEditStep = typeof GIT_ARC_EDIT_STEPS[number];
const GIT_ARC_EDIT_PREFIX = "git_arc_edit_";

export function isGitArcEditStep(value: string | null | undefined): value is GitArcEditStep {
  return GIT_ARC_EDIT_STEPS.includes(value as GitArcEditStep);
}

const GIT_ARC_HISTORY_STEPS = ["start", "view", "resolve", "rewind", "replan", "diff", "apply", "undo", "end"] as const;
export type GitArcHistoryStep = typeof GIT_ARC_HISTORY_STEPS[number];
const GIT_ARC_HISTORY_PREFIX = "git_arc_history_";

export function isGitArcHistoryStep(value: string | null | undefined): value is GitArcHistoryStep {
  return GIT_ARC_HISTORY_STEPS.includes(value as GitArcHistoryStep);
}

export type WorkbenchGitArcOperation = {
  action: "adopt" | "check" | "claims" | "scope" | "status" | "compare" | "continue" | "diff" | "edit" | "held" | "history" | "plan" | "planStart" | "propose" | "release" | "rescind" | "restack" | "restore" | "stack" | "start" | "stash" | "stashDirt" | "tree" | "unstack" | "unstash" | "unstashDirt" | "views" | "unknown";
  adoptPaths?: string[];
  removePaths?: string[];
  /** `unstashDirt` drops the stash instead of restoring it. */
  discard?: boolean;
  disown?: boolean;
  /** Dirt stash named by `stashDirt` or `unstashDirt`. */
  dirtStash?: string;
  /** `restack` only reports what it would do. */
  dryRun?: boolean;
  /** Edit session step requested by `edit`. */
  editStep?: GitArcEditStep;
  /** Stack history session step requested by `history`. */
  historyStep?: GitArcHistoryStep;
  /** `release` selects the child's plan coverage; `paths` then holds plan additions. */
  fromPlan?: boolean;
  intentName: string | null;
  /** Stack layer title requested by `stack`. */
  layerTitle?: string;
  paths: string[];
  proposalId?: string | null;
  /** `adopt` hands the adopted claims to this owned child instead of the caller. */
  releaseToSubagent?: string;
  source?: { name?: string; threadId?: string };
  toSubagent?: string;
  proposalIntent?: GitCheckpointCommitCommandIntent | null;
  ref: string | null;
};

export interface GitCheckpointCommitCommandIntent {
  /** Null when the targeted proposal's stored mode is authoritative. */
  mode: "amend" | "commit" | null;
  description: string;
  freshDescription?: string;
  freshTitle?: string;
  paths: string[];
  rootId?: string;
  title: string;
}

export interface WorkbenchSubagentOperation {
  action: "create" | "forward" | "promote" | "settle" | "stop" | "unforward" | "wait";
  message: string | null;
  name: string | null;
  profileId: string | null;
  targets: Array<{ kind: "id" | "name"; value: string }>;
  title: string | null;
  userVisibleSimpleVersion?: string;
}

export interface WorkbenchMessageOperation {
  message: string | null;
  target: { kind: "name" | "parent" | "thread"; value: string | null };
  userVisibleSimpleVersion: string | null;
}

export interface WorkbenchFeedbackOperation {
  category: WorkbenchFeedbackCategory;
  channel: WorkbenchFeedbackChannel;
  report: string;
  title: string;
}

/** A vis session moment, answer read or browser check; CLI and MCP calls name the file the same way. */
export const WORKBENCH_VIS_ACTIONS = ["start", "end", "read", "snapshot", "screenshot", "test", "match"] as const;
export interface WorkbenchVisOperation {
  action: typeof WORKBENCH_VIS_ACTIONS[number];
  path: string;
}

/** A `wb todo` call: list, add one todo, or remove todos by id. */
export type WorkbenchTodoOperation =
  | { action: "add"; required: boolean; text: string }
  | { action: "list" }
  | { action: "remove"; ids: number[] };

/** A `wb web` call: a search or a raw page fetch. */
export type WorkbenchWebOperation =
  | { action: "search"; query: string }
  | { action: "fetch"; url: string };

/** A `wb html` call on a file path or url: an outline, a text search, or a read of chosen sections. */
export type WorkbenchHtmlOperation =
  | { action: "outline"; target: string }
  | { action: "find"; target: string; pattern: string }
  | { action: "read"; target: string; sections: string[] };

const WEB_ONGOING: Record<WorkbenchWebOperation["action"], string> = { search: "Searching the web", fetch: "Fetching page" };
const HTML_ONGOING: Record<WorkbenchHtmlOperation["action"], string> = { outline: "Outlining page", find: "Searching page", read: "Reading page" };

/** Whether an html call names a url, which it fetches unless the thread already has the page. */
export function isWorkbenchHtmlUrlTarget(target: string) {
  return /^https?:\/\//iu.test(target);
}

/** CLI and MCP calls name a web operation by the same arguments; null when the required ones are missing. */
export function readWorkbenchWebOperation(action: string, args: { [key: string]: JsonValue | undefined }): WorkbenchWebOperation | null {
  switch (WEB_TOOL_ACTIONS.find(candidate => candidate === action)) {
    case "search": {
      const query = readString(args.query)?.trim();
      return query ? { action: "search", query } : null;
    }
    case "fetch": {
      const url = readString(args.url)?.trim();
      return url ? { action: "fetch", url } : null;
    }
    case undefined:
      return null;
  }
}

/** CLI and MCP calls name an html operation by the same arguments; null when the required ones are missing. */
export function readWorkbenchHtmlOperation(action: string, args: { [key: string]: JsonValue | undefined }): WorkbenchHtmlOperation | null {
  const target = readString(args.target)?.trim();
  if (!target) return null;
  switch (HTML_TOOL_ACTIONS.find(candidate => candidate === action)) {
    case "outline":
      return { action: "outline", target };
    case "find": {
      const pattern = readString(args.pattern);
      return pattern ? { action: "find", target, pattern } : null;
    }
    case "read":
      return { action: "read", target, sections: readStringArray(args.sections) };
    case undefined:
      return null;
  }
}

export type WorkbenchSpecializedOperation =
  | { kind: "feedback"; operation: WorkbenchFeedbackOperation }
  | { kind: "web"; operation: WorkbenchWebOperation }
  | { kind: "html"; operation: WorkbenchHtmlOperation }
  | { kind: "todo"; operation: WorkbenchTodoOperation }
  | { kind: "taskSlice"; title: string }
  | { kind: "vis"; operation: WorkbenchVisOperation }
  | { kind: "gitArc"; operation: WorkbenchGitArcOperation }
  | { kind: "gitArcWait"; ref: string | null }
  | { kind: "message"; operation: WorkbenchMessageOperation }
  | { kind: "subagent"; operation: WorkbenchSubagentOperation }
  | { kind: "threadRecall"; operation: WorkbenchThreadRecallOperation }
  | { kind: "threadStatus"; status: "blocked" | "completed" }
  /** `naming`: the call also offered names, so its result names the agent. A naming call without a title has none. */
  | { kind: "threadTitle"; title: string | null; naming: boolean }
  | { kind: "mcpDownload"; server: string; url: string; name: string | null }
  /** `changed` names what the edit sets, as its card says it; `deliveryDetails` is the new notes when it sets any. */
  | { kind: "mcpEditSubscription"; changed: string[]; deliveryDetails: string | null };

/** What each `mcp_edit_subscription` field is called where the edit is shown. */
const SUBSCRIPTION_EDIT_FIELDS = {
  title: "title", deliveryDetails: "notes", arguments: "trigger", maxPerHour: "limit", keepAwake: "keep-awake", filter: "filter",
} as const;

export interface WorkbenchCommandRendering {
  claimedBy: string;
  result: CommandMatcherResult;
}

export interface WorkbenchCommandPresentationContext extends RipgrepCommand.PresentationContext {
  readonly knownSkills?: readonly WorkbenchSkillSummary[];
  /** Active skills' matchers; external calls they present route through them before generic MCP presentation. */
  readonly skillMcpMatchers?: SkillMcpMatchers | null;
}

export type WorkbenchCommandRoute =
  | { kind: "simple"; rendering: WorkbenchCommandRendering }
  | { kind: "specialized"; operation: WorkbenchSpecializedOperation; rendering: WorkbenchCommandRendering };

const PRESENTATION_NAME_SET = new Set<string>(WORKBENCH_COMMAND_PRESENTATION_NAMES);

export function isWorkbenchCommandPresentationName(value: string): value is WorkbenchCommandPresentationName {
  return PRESENTATION_NAME_SET.has(value);
}

function asRecord(value: JsonValue | undefined) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function readString(value: JsonValue | undefined) {
  return typeof value === "string" ? value : null;
}

function readBoolean(value: JsonValue | undefined) {
  return typeof value === "boolean" ? value : false;
}

function readStringArray(value: JsonValue | undefined) {
  return Array.isArray(value) && value.every((entry): entry is string => typeof entry === "string")
    ? value
    : [];
}

function readRootPaths(value: JsonValue | undefined, field: "adoptPaths" | "paths" | "addPaths" | "removePaths") {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    const entry = asRecord(candidate);
    const rootId = readString(entry?.rootId);
    if (!rootId) return [];
    return readStringArray(entry?.[field]).map((filePath) => `${rootId}:${filePath}`);
  });
}

function rendering({
  claimedBy,
  detailRows,
  hideCommandCwd = false,
  hideCommandOutput = false,
  omitFromDisplay = false,
  ongoing,
  ownRow = false,
  stats,
  summary,
}: {
  claimedBy: string;
  detailRows?: ThreadCommandDetailRow[];
  hideCommandCwd?: boolean;
  hideCommandOutput?: boolean;
  omitFromDisplay?: boolean;
  ongoing: string | ThreadCommandDisplayPart[];
  ownRow?: boolean;
  stats?: Partial<ThreadCommandSummaryStats>;
  summary: string | ThreadCommandDisplayPart[];
}): WorkbenchCommandRendering {
  return {
    claimedBy,
    result: CommandMatcher.Result({
      detailRows,
      hideCommandCwd,
      hideCommandOutput,
      omitFromDisplay,
      ownRow,
      ongoingSummaryParts: typeof ongoing === "string" ? [CommandMatcher.Text(ongoing)] : ongoing,
      remainingCommand: null,
      stop: true,
      summaryParts: typeof summary === "string" ? [CommandMatcher.Text(summary)] : summary,
      summaryStats: stats,
    }),
  };
}

function simple(
  claimedBy: string,
  ongoing: string | ThreadCommandDisplayPart[],
  summary: string | ThreadCommandDisplayPart[],
  stats?: Partial<ThreadCommandSummaryStats>,
) {
  return { kind: "simple", rendering: rendering({ claimedBy, ongoing, stats, summary }) } satisfies WorkbenchCommandRoute;
}

/** Locating lists a skill's source copies without loading it, so it counts as a path check, never a Skill Load. */
function renderSkill(name: string | null, locate: boolean, context: WorkbenchCommandPresentationContext) {
  if (!name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name)) return null;
  const known = context.knownSkills?.find(skill => readWorkbenchSkillDirectoryName(skill.relativePath)?.toLocaleLowerCase() === name);
  const target = known
    ? CommandMatcher.Skill({ name: known.name, path: known.path })
    : CommandMatcher.Code(name);
  return locate
    ? simple(
      "workbench-cli.skill",
      [CommandMatcher.Text("Locating copies of "), target],
      [CommandMatcher.Text("Located copies of "), target],
      { pathChecks: 1 },
    )
    : simple(
      "workbench-cli.skill",
      [CommandMatcher.Text("Loading "), target],
      [CommandMatcher.Text("Load "), target],
      { skillLoads: 1 },
    );
}

function hidden(claimedBy: string) {
  return {
    kind: "simple",
    rendering: rendering({
      claimedBy,
      omitFromDisplay: true,
      ongoing: [],
      summary: [],
    }),
  } satisfies WorkbenchCommandRoute;
}

/** Its own renderer draws the row; the ongoing phrase still names the running action for live status. */
function specialized(
  claimedBy: string,
  operation: WorkbenchSpecializedOperation,
  ongoing: string,
  stats?: Partial<ThreadCommandSummaryStats>,
) {
  return {
    kind: "specialized",
    operation,
    rendering: {
      claimedBy,
      result: CommandMatcher.Result({
        omitFromDisplay: true,
        ownRow: true,
        ongoingSummaryParts: [CommandMatcher.Text(ongoing)],
        remainingCommand: null,
        stop: true,
        summaryParts: [],
        summaryStats: stats,
      }),
    },
  } satisfies WorkbenchCommandRoute;
}

/** A specialized route that also keeps a readable summary, for fallbacks that cannot reach its dedicated renderer. */
function specializedWithSummary(
  claimedBy: string,
  operation: WorkbenchSpecializedOperation,
  ongoing: ThreadCommandDisplayPart[],
  summary: ThreadCommandDisplayPart[],
) {
  return {
    kind: "specialized",
    operation,
    rendering: rendering({ claimedBy, ongoing, ownRow: true, summary }),
  } satisfies WorkbenchCommandRoute;
}

function pluralize(count: number, singular: string) {
  return count === 1 ? singular : `${singular}s`;
}

function primary(text: string): ThreadCommandDisplayPart {
  return { text, type: "text", variant: "primary" };
}

function actionTarget(action: string, target: string): ThreadCommandDisplayPart[] {
  return [CommandMatcher.Text(action), primary(target)];
}

/** CLI and MCP calls both acknowledge with `Recorded wb/bug feedback #53. Thanks.` */
export function parseWorkbenchFeedbackId(output: string): number | null {
  const id = /\bfeedback #(\d+)\b/u.exec(output)?.[1];
  return id ? Number(id) : null;
}

function readFeedbackOperation(args: Record<string, JsonValue | undefined>): WorkbenchFeedbackOperation | null {
  const category = readString(args.category);
  const channel = readString(args.channel);
  const report = readString(args.report)?.trim();
  const title = readString(args.title)?.trim() || WORKBENCH_FEEDBACK_TITLE_FALLBACK;
  if (
    !category || !["bug", "waste", "confusion", "opportunity"].includes(category)
    || !channel || !["wb", "project"].includes(channel)
    || !report
  ) return null;
  return {
    category: category as WorkbenchFeedbackCategory,
    channel: channel as WorkbenchFeedbackChannel,
    report,
    title,
  };
}

/** BrowseMD runs page JavaScript from a fenced `js` or `init-js` block; its body is the step's target. */
function readBrowseScriptFence(command: string) {
  const fence = /^```(init-js|js)[^\n]*\n([\s\S]*?)\n?```\s*$/u.exec(command.trim());
  return fence ? { action: fence[1] === "js" ? "eval" : "init-js", body: fence[2]!.trim() } : null;
}

function buildBrowseDetailRow(command: string, index: number): ThreadCommandDetailRow {
  const script = readBrowseScriptFence(command);
  if (script) {
    const { label } = readBrowseAction(script.action);
    return { action: script.action, id: `browse-command-${index}`, label, summaryParts: [CommandMatcher.Text(label)], target: { kind: "code", text: script.body } };
  }
  const tokens = tokenizeCommand(command) ?? [command];
  const action = tokens[0] ?? "command";
  const args = tokens.slice(1);
  const targetText = ["open", "click", "fill", "get", "is", "highlight", "select", "eval", "wait"].includes(action)
    ? args.filter((value) => !value.startsWith("--"))[0] ?? null
    : ["mouse", "move"].includes(action) ? args.join(" ") || null : null;
  const { label } = readBrowseAction(action);
  return {
    action,
    id: `browse-command-${index}`,
    label,
    summaryParts: [CommandMatcher.Text(label)],
    ...(targetText
      ? { target: { kind: /^https?:\/\//iu.test(targetText) ? "url" as const : "code" as const, text: targetText } }
      : {}),
  };
}

function appendBrowseSession(parts: ThreadCommandDisplayPart[], session: string | null) {
  if (session) parts.push(CommandMatcher.Text(" in "), CommandMatcher.Code(session));
}

function renderBrowse(name: WorkbenchCommandPresentationName, args: { [key: string]: JsonValue | undefined }): WorkbenchCommandRoute {
  const session = readString(args.session);
  if (name === "browse_run") {
    const commands = readStringArray(args.commands);
    const scriptPath = readString(args.scriptPath);
    const requestedSummary = readString(args.summary);
    const summaryParts: ThreadCommandDisplayPart[] = requestedSummary
      ? [CommandMatcher.Text("Browse: "), primary(requestedSummary)]
      : scriptPath
        ? [CommandMatcher.Text("Browse: run script "), CommandMatcher.Code(scriptPath)]
        : actionTarget("Browse: run ", `${commands.length} ${pluralize(commands.length, "action")}`);
    const ongoingParts: ThreadCommandDisplayPart[] = requestedSummary
      ? [CommandMatcher.Text("Browsing: "), primary(requestedSummary)]
      : scriptPath
        ? [CommandMatcher.Text("Browsing: running script "), CommandMatcher.Code(scriptPath)]
        : actionTarget("Browsing: running ", `${commands.length} ${pluralize(commands.length, "action")}`);
    appendBrowseSession(summaryParts, session);
    appendBrowseSession(ongoingParts, session);
    return {
      kind: "simple",
      rendering: rendering({
        claimedBy: "browse.command",
        detailRows: commands.map(buildBrowseDetailRow),
        hideCommandCwd: true,
        hideCommandOutput: true,
        ongoing: ongoingParts,
        stats: { browseActions: Math.max(commands.length, 1) },
        summary: summaryParts,
      }),
    };
  }
  if (name === "browse_raw") {
    const rawAction = readString(args.rawAction) ?? "raw";
    const actionLabel = readBrowseAction(rawAction).label.toLowerCase();
    const summaryParts = actionTarget("Browse: ", actionLabel);
    const ongoingParts = actionTarget("Browsing: running ", actionLabel);
    appendBrowseSession(summaryParts, session);
    appendBrowseSession(ongoingParts, session);
    return {
      kind: "simple",
      rendering: rendering({ claimedBy: "browse.command", hideCommandCwd: true, hideCommandOutput: true, ongoing: ongoingParts, stats: { browseActions: 1 }, summary: summaryParts }),
    };
  }
  const action = name.slice("browse_".length);
  const label = action === "sessions" ? "list sessions" : action === "stop" ? "stop session" : "forget persistent profile";
  const ongoingLabel = action === "sessions" ? "listing sessions" : action === "stop" ? "stopping session" : "forgetting persistent profile";
  const summaryParts = actionTarget("Browse: ", label);
  const ongoingParts = actionTarget("Browsing: ", ongoingLabel);
  appendBrowseSession(summaryParts, session);
  appendBrowseSession(ongoingParts, session);
  return {
    kind: "simple",
    rendering: rendering({ claimedBy: "browse.command", hideCommandCwd: true, hideCommandOutput: true, ongoing: ongoingParts, stats: { browseActions: 1 }, summary: summaryParts }),
  };
}

function gitArcAction(name: WorkbenchCommandPresentationName): WorkbenchGitArcOperation["action"] | null {
  const actions: Partial<Record<WorkbenchCommandPresentationName, WorkbenchGitArcOperation["action"]>> = {
    git_plan_claims: "plan",
    git_plan_start: "planStart",
    git_arc_claims: "claims",
    git_arc_scope: "scope",
    git_arc_status: "status",
    git_arc_reword: "propose",
    git_arc_compare: "compare",
    git_arc_continue: "continue",
    git_arc_diff: "diff",
    git_arc_edit_start: "edit",
    git_arc_edit_view: "edit",
    git_arc_edit_apply: "edit",
    git_arc_edit_revert: "edit",
    git_arc_edit_end: "edit",
    git_arc_history_start: "history",
    git_arc_history_view: "history",
    git_arc_history_resolve: "history",
    git_arc_history_rewind: "history",
    git_arc_history_replan: "history",
    git_arc_history_diff: "history",
    git_arc_history_apply: "history",
    git_arc_history_undo: "history",
    git_arc_history_end: "history",
    git_arc_held: "held",
    git_arc_check: "check",
    git_arc_tree: "tree",
    git_arc_views: "views",
    git_arc_propose: "propose",
    git_arc_release: "release",
    git_arc_rescind: "rescind",
    git_arc_restore: "restore",
    git_arc_start: "start",
    git_arc_adopt: "adopt",
    git_arc_stash: "stash",
    git_arc_unstash: "unstash",
    git_stash_arc: "stash",
    git_unstash_arc: "unstash",
    git_stash_dirt: "stashDirt",
    git_unstash_dirt: "unstashDirt",
    git_arc_stack: "stack",
    git_arc_unstack: "unstack",
    git_arc_restack: "restack",
  };
  return actions[name] ?? null;
}

const GIT_ARC_ONGOING: Record<WorkbenchGitArcOperation["action"], string> = {
  adopt: "Adopting claims",
  check: "Checking claims",
  claims: "Claiming files",
  compare: "Comparing changes",
  continue: "Continuing arc",
  diff: "Diffing changes",
  edit: "Editing files",
  held: "Reading held paths",
  history: "Reshaping stack history",
  plan: "Planning claims",
  planStart: "Planning claims",
  propose: "Proposing changes",
  release: "Releasing claims",
  rescind: "Rescinding proposal",
  restack: "Restacking proposals",
  restore: "Restoring files",
  scope: "Scoping claims",
  stack: "Stacking proposals",
  start: "Starting arc",
  stash: "Stashing arc",
  stashDirt: "Stashing dirt",
  status: "Checking arc status",
  tree: "Composing arc tree",
  unknown: "Executing arc command",
  unstack: "Unstacking proposals",
  unstash: "Unstashing arc",
  unstashDirt: "Unstashing dirt",
  views: "Listing arc views",
};

export const GIT_ARC_MATCHER_IDS = {
  adopt: "git-arc.adopt",
  check: "git-arc.check",
  claims: "git-arc.claims",
  scope: "git-arc.scope",
  status: "git-arc.status",
  compare: "git-arc.compare",
  continue: "git-arc.continue",
  diff: "git-arc.diff",
  edit: "git-arc.edit",
  held: "git-arc.held",
  history: "git-arc.history",
  plan: "git-arc.plan",
  planStart: "git-arc.plan-start",
  propose: "git-arc.propose",
  release: "git-arc.release",
  rescind: "git-arc.rescind",
  restack: "git-arc.restack",
  restore: "git-arc.restore",
  stack: "git-arc.stack",
  start: "git-arc.start",
  stash: "git-arc.stash",
  stashDirt: "git-arc.stash-dirt",
  tree: "git-arc.tree",
  unstack: "git-arc.unstack",
  unstash: "git-arc.unstash",
  unstashDirt: "git-arc.unstash-dirt",
  views: "git-arc.views",
  unknown: "git-arc.unknown",
} as const satisfies Record<WorkbenchGitArcOperation["action"], string>;

export function getUnknownGitArcCommandRoute(): WorkbenchCommandRoute {
  return specialized("git-arc.unknown", {
    kind: "gitArc",
    operation: { action: "unknown", intentName: null, paths: [], ref: null },
  }, GIT_ARC_ONGOING.unknown);
}

function renderGitArc(name: WorkbenchCommandPresentationName, args: { [key: string]: JsonValue | undefined }) {
  const action = gitArcAction(name);
  if (!action) return null;
  const editStep = name.startsWith(GIT_ARC_EDIT_PREFIX) ? name.slice(GIT_ARC_EDIT_PREFIX.length) : null;
  const historyStep = name.startsWith(GIT_ARC_HISTORY_PREFIX) ? name.slice(GIT_ARC_HISTORY_PREFIX.length) : null;
  const messages = [readString(args.title), readString(args.description)].filter((value): value is string => value !== null);
  const fromPlan = action === "release" && readBoolean(args.fromPlan);
  const combined = name === "git_plan_claims" || name === "git_plan_start" || name === "git_arc_claims" || fromPlan;
  const pathField = combined ? "addPaths" : "paths";
  const paths = [...readStringArray(args[pathField]), ...readRootPaths(args.roots, pathField)];
  const removePaths = [...readStringArray(args.removePaths), ...readRootPaths(args.roots, "removePaths")];
  const adoptPaths = [...readStringArray(args.adoptPaths), ...readRootPaths(args.roots, "adoptPaths")];
  const intentName = readString(args.intentName);
  const freshDescription = readString(args.freshDescription);
  const freshTitle = readString(args.freshTitle);
  const proposalId = readString(args.proposalId) ?? readString(args.amend) ?? readString(args.replace) ?? readString(args.amendProposalId) ?? readString(args.replaceProposalId);
  const targetsProposal = proposalId !== null;
  const operation: WorkbenchGitArcOperation = {
    action,
    ...(adoptPaths.length ? { adoptPaths } : {}),
    ...(removePaths.length ? { removePaths } : {}),
    ...(action === "release" ? { disown: readBoolean(args.disown) } : {}),
    ...(action === "restack" ? { dryRun: readBoolean(args.dryRun) } : {}),
    ...(action === "stashDirt" || action === "unstashDirt" ? { dirtStash: readString(args.name) ?? "" } : {}),
    ...(action === "unstashDirt" ? { discard: readBoolean(args.discard) } : {}),
    ...(action === "release" && readString(args.toSubagent) ? { toSubagent: readString(args.toSubagent)! } : {}),
    ...(fromPlan ? { fromPlan } : {}),
    intentName,
    ...(action === "stack" && readString(args.title) ? { layerTitle: readString(args.title)! } : {}),
    ...(action === "edit" && isGitArcEditStep(editStep) ? { editStep } : {}),
    ...(action === "history" && isGitArcHistoryStep(historyStep) ? { historyStep } : {}),
    paths,
    ...(proposalId ? { proposalId } : {}),
    ...(action === "adopt" && readString(args.releaseToSubagent) ? { releaseToSubagent: readString(args.releaseToSubagent)! } : {}),
    ...(action === "adopt" ? { source: {
      ...(readString(args.name) ? { name: readString(args.name)! } : {}),
      ...(readString(args.threadId) ? { threadId: readString(args.threadId)! } : {}),
    } } : {}),
    ...(action === "propose"
      ? {
        proposalIntent: {
          mode: readBoolean(args.amend) ? "amend" : targetsProposal ? null : "commit",
          description: messages[1] ?? readString(args.description) ?? "",
          ...(freshDescription !== null ? { freshDescription } : {}),
          ...(freshTitle ? { freshTitle } : {}),
          paths,
          ...(readString(args.rootId) ? { rootId: readString(args.rootId)! } : {}),
          title: messages[0] ?? "",
        },
      }
      : {}),
    ref: readString(args.ref),
  };
  const stats = action === "compare" || action === "diff" || action === "start"
    ? { gitCheckpointDiffs: 1 }
    : action === "restore"
      ? { gitCheckpointRestores: 1 }
      : action === "check" || action === "held" || action === "history" || action === "propose" || action === "rescind" || action === "restack" || action === "scope"
        || action === "stack" || action === "tree" || action === "unstack" || action === "views"
        ? undefined
        : { gitCheckpointCreates: 1 };
  return specialized(GIT_ARC_MATCHER_IDS[action], { kind: "gitArc", operation }, GIT_ARC_ONGOING[action], stats);
}

function renderSubagentQueue(action: "queue" | "dequeue", args: { [key: string]: JsonValue | undefined }): WorkbenchCommandRoute {
  const queueName = readString(args.queue) ?? "";
  const queue = `queue ${queueName}`.trim();
  const member = readString(args.name);
  if (action === "dequeue") {
    return member
      ? simple("workbench-cli.subagent", actionTarget(`Removing ${member} from `, queue), actionTarget(`Removed ${member} from `, queue))
      : simple("workbench-cli.subagent", actionTarget("Leaving ", queue), actionTarget("Left ", queue));
  }
  if (member) return simple("workbench-cli.subagent", actionTarget(`Moving ${member} in `, queue), actionTarget(`Moved ${member} in `, queue));
  return readString(args.description) || readString(args.after) || readString(args.before)
    ? simple("workbench-cli.subagent", actionTarget("Waiting for ", queue), actionTarget("Joined ", queue))
    : simple(
      "workbench-cli.subagent",
      [CommandMatcher.Text("Checking "), CommandMatcher.Code(queueName), CommandMatcher.Text(" queue")],
      [CommandMatcher.Text("Checked "), CommandMatcher.Code(queueName), CommandMatcher.Text(" queue")],
    );
}

function renderSubagent(name: WorkbenchCommandPresentationName, args: { [key: string]: JsonValue | undefined }): WorkbenchCommandRoute {
  const named = name.slice("subagent_".length) as "approval" | "create" | "dequeue" | "forward" | "list" | "profiles" | "promote" | "queue" | "settle" | "stop" | "wait";
  const action = named === "forward" && args.forwarded === false ? "unforward" : named;
  if (action === "queue" || action === "dequeue") return renderSubagentQueue(action, args);
  const names = readStringArray(args.names);
  const threadIds = readStringArray(args.threadIds);
  const singleName = readString(args.name);
  const singleThreadId = readString(args.threadId);
  const targets = [
    ...names.map((value) => ({ kind: "name" as const, value })),
    ...threadIds.map((value) => ({ kind: "id" as const, value })),
    ...(singleName ? [{ kind: "name" as const, value: singleName }] : []),
    ...(singleThreadId ? [{ kind: "id" as const, value: singleThreadId }] : []),
  ];
  if (
    action === "create"
    || action === "wait"
    || action === "stop"
    || action === "settle"
    || action === "promote"
    || action === "forward"
    || action === "unforward"
  ) {
    const userVisibleSimpleVersion = action === "create"
      ? readString(args.userVisibleSimpleVersion)
      : null;
    const ongoing = {
      create: "Creating subagent", forward: "Forwarding subagents", promote: "Promoting subagents", settle: "Settling subagents",
      stop: "Stopping subagents", unforward: "Taking back subagents", wait: "Waiting for subagents",
    }[action];
    return specialized("workbench-cli.subagent", {
      kind: "subagent",
      operation: {
        action,
        message: readString(args.message),
        name: action === "create" ? singleName : null,
        profileId: readString(args.profileId),
        targets,
        title: readString(args.title),
        ...(userVisibleSimpleVersion ? { userVisibleSimpleVersion } : {}),
      },
    }, ongoing);
  }
  if (action === "approval") {
    const decision = readString(args.decision) === "deny" ? "Denying" : "Forwarding";
    return simple("workbench-cli.subagent", actionTarget(`${decision} approval for `, singleName ?? "subagent"),
      actionTarget(`${decision === "Denying" ? "Denied" : "Forwarded"} approval for `, singleName ?? "subagent"));
  }
  const target = action === "list" ? "subagents" : "subagent profiles";
  return simple(
    "workbench-cli.subagent",
    actionTarget("Listing ", target),
    actionTarget("Listed ", target),
  );
}

function renderMessage(args: { [key: string]: JsonValue | undefined }): WorkbenchCommandRoute {
  const name = readString(args.name);
  const threadId = readString(args.threadId);
  const parent = readBoolean(args.parent);
  const target = parent
    ? { kind: "parent" as const, value: null }
    : name
      ? { kind: "name" as const, value: name }
      : { kind: "thread" as const, value: threadId };
  if (!target.value && target.kind !== "parent") {
    return simple("workbench-cli.message", "Messaging thread", "Messaged thread");
  }
  return specialized("workbench-cli.message", {
    kind: "message",
    operation: { message: readString(args.message), target, userVisibleSimpleVersion: readString(args.userVisibleSimpleVersion) },
  }, "Messaging thread");
}

export function getWorkbenchCommandRoute(
  name: WorkbenchCommandPresentationName,
  argumentsValue: JsonValue,
  context: WorkbenchCommandPresentationContext = {},
): WorkbenchCommandRoute | null {
  const args = asRecord(argumentsValue) ?? {};
  const gitArc = renderGitArc(name, args);
  if (gitArc) return gitArc;
  if (name === "message_agent" || name === "message") return renderMessage(args);
  if (name.startsWith("subagent_")) return renderSubagent(name, args);
  if (name.startsWith("browse_")) return renderBrowse(name, args);
  if (name.startsWith("web_")) {
    const operation = readWorkbenchWebOperation(name.slice("web_".length), args);
    return operation
      ? specialized("workbench-cli.web", { kind: "web", operation }, WEB_ONGOING[operation.action], { webRequests: 1 })
      : null;
  }
  if (name.startsWith("html_")) {
    const operation = readWorkbenchHtmlOperation(name.slice("html_".length), args);
    return operation
      ? specialized("workbench-cli.html", { kind: "html", operation }, HTML_ONGOING[operation.action],
        isWorkbenchHtmlUrlTarget(operation.target) ? { webRequests: 1 } : undefined)
      : null;
  }
  switch (name) {
    case "message_wait": {
      const senders = [
        ...readStringArray(args.names).map(primary),
        ...readStringArray(args.threadIds).map(CommandMatcher.Thread),
      ].flatMap((part, index) => index ? [CommandMatcher.Text(", "), part] : [part]);
      const target = senders.length ? senders : [primary("selected senders")];
      return simple(
        "workbench-cli.message-wait",
        [CommandMatcher.Text("Waiting for a message from "), ...target],
        [CommandMatcher.Text("Waited for a message from "), ...target],
      );
    }
    // Shown only when the yielded call is not in view; otherwise the wait draws as that shell's command, or not at all beside another call.
    case "shell_wait": {
      const call = readString(args.call);
      const shellId = readString(args.shellId);
      const target = (action: string) => call
        ? [CommandMatcher.Text(`${action} `), CommandMatcher.Code(call)]
        : shellId
          ? [CommandMatcher.Text(`${action} yielded call `), CommandMatcher.Code(shellId)]
          : actionTarget(`${action} `, "a yielded call");
      return simple("workbench-cli.shell-wait", target("Waiting for"), target("Waited for"));
    }
    // The stopped shell's own row shows the stop.
    case "shell_stop":
      return hidden("workbench-cli.shell-stop");
    case "skill":
      return renderSkill(readString(args.name), args.locate === true, context);
    case "git_arc_wait": {
      const proposalId = readString(args.proposalId);
      if (proposalId) {
        const target = proposalId === "*" ? "all pending proposals" : proposalId;
        return simple(
          "git-arc.wait-proposal",
          actionTarget("Waiting for acceptance of ", target),
          actionTarget("Waited for acceptance of ", target),
        );
      }
      return specialized("git-arc.wait", { kind: "gitArcWait", ref: readString(args.ref) }, "Waiting for claims");
    }
    // A waited-on questionnaire shows as the pending one, as an ordinary ask does.
    case "request_user_input":
    case "request_user_input_wait":
      return hidden("workbench-cli.questionnaire");
    case "request_user_input_cancel": {
      const count = Array.isArray(args.ids) ? args.ids.length : 0;
      const target = count > 1 ? `${count} questions` : "a question";
      return simple("workbench-cli.questionnaire-cancel", actionTarget("Withdrawing ", target), actionTarget("Withdrew ", target));
    }
    case "toc": {
      const file = readString(args.file) || "Markdown file";
      return simple(
        "workbench-cli.toc",
        actionTarget("Listing headings in ", file),
        actionTarget("Listed headings in ", file),
      );
    }
    case "rg":
      return {
        kind: "simple",
        rendering: {
          claimedBy: "workbench-cli.ripgrep",
          result: RipgrepCommand.presentationResult(readStringArray(args.args), context)
            ?? CommandMatcher.Result({
              ongoingSummaryParts: actionTarget("Searching ", "project files"),
              summaryParts: actionTarget("Searched ", "project files"),
              summaryStats: { searchedFiles: 1 },
            }),
        },
      };
    case "rm": {
      const paths = readStringArray(args.paths);
      const target = paths.length === 1 ? paths[0]! : paths.length ? `${paths.length} paths` : "files";
      return simple(
        "workbench-cli.rm",
        actionTarget("Deleting ", target),
        actionTarget("Deleted ", target),
        { deletedPaths: Math.max(paths.length, 1) },
      );
    }
    case "tokens":
      return simple("workbench-cli.tokens", actionTarget("Counting ", "text tokens"), actionTarget("Counted ", "text tokens"));
    case "tokens_instructions":
      return simple("workbench-cli.tokens", actionTarget("Counting ", "instruction tokens"), actionTarget("Counted ", "instruction tokens"));
    case "tokens_project":
      return simple("workbench-cli.tokens", actionTarget("Counting ", "project instruction tokens"), actionTarget("Counted ", "project instruction tokens"));
    case "tokens_skill":
      return simple("workbench-cli.tokens", actionTarget("Counting ", "skill tokens"), actionTarget("Counted ", "skill tokens"));
    case "thread_state": {
      // Mode switches draw as mode lines and refused calls draw nothing; these are the rest.
      const status = args.status === "completed" || args.status === "blocked" ? args.status : null;
      if (status) return specialized("workbench-cli.task-status", { kind: "threadStatus", status }, `Marking task ${status}`);
      // Process documents waive mode edit denials, so they outrank every other row.
      if (Array.isArray(args.processDocuments)) {
        const paths = args.processDocuments.filter((entry): entry is string => typeof entry === "string");
        const target = paths.length ? `process documents: ${paths.join(", ")}` : "process documents";
        return paths.length
          ? simple("workbench-cli.thread-state", actionTarget("Setting ", target), actionTarget("Set ", target))
          : simple("workbench-cli.thread-state", actionTarget("Clearing ", target), actionTarget("Cleared ", target));
      }
      const title = readString(args.title);
      const naming = Array.isArray(args.names);
      if (title || naming) return specialized("workbench-cli.task-title-set", { kind: "threadTitle", title: title || null, naming }, "Naming task");
      const mode = readString(args.mode);
      if (mode) return simple("workbench-cli.thread-state", actionTarget("Entering ", mode), actionTarget("Entered ", mode));
      if (args.proofs || args.notApplicable) {
        return simple("workbench-cli.thread-state", actionTarget("Filing ", "proof of work"), actionTarget("Filed ", "proof of work"));
      }
      return simple("workbench-cli.thread-state", actionTarget("Checking ", "thread state"), actionTarget("Checked ", "thread state"));
    }
    case "proof_of_work":
      return simple("workbench-cli.proof-of-work", actionTarget("Filing ", "proof of work"), actionTarget("Filed ", "proof of work"));
    case "mode_set": {
      const mode = readString(args.mode) ?? "mode";
      return simple("workbench-cli.mode", actionTarget("Entering ", mode), actionTarget("Entered ", mode));
    }
    case "feedback": {
      const operation = readFeedbackOperation(args);
      if (!operation) {
        const kind = [readString(args.channel), readString(args.category)].filter(Boolean).join(" ") || "agent";
        return simple("workbench-cli.feedback", actionTarget("Reporting ", `${kind} feedback`), actionTarget("Reported ", `${kind} feedback`));
      }
      return specializedWithSummary(
        "workbench-cli.feedback",
        { kind: "feedback", operation },
        actionTarget("Reporting ", operation.title),
        actionTarget("Reported ", operation.title),
      );
    }
    case "todo": {
      const text = readString(args.text)?.trim();
      if (!text) {
        return specializedWithSummary("workbench-cli.todo", { kind: "todo", operation: { action: "list" } },
          actionTarget("Listing ", "todos"), actionTarget("Listed ", "todos"));
      }
      const required = readBoolean(args.required);
      const kind = required ? "required todo " : "todo ";
      const firstLine = text.split("\n")[0]!.trim();
      return specializedWithSummary("workbench-cli.todo", { kind: "todo", operation: { action: "add", required, text } },
        actionTarget(`Adding ${kind}`, firstLine), actionTarget(`Added ${kind}`, firstLine));
    }
    case "todo_remove": {
      const ids = Array.isArray(args.ids) ? args.ids.filter((id): id is number => typeof id === "number") : [];
      const target = ids.length ? ids.map(id => `#${id}`).join(", ") : "todos";
      return specializedWithSummary("workbench-cli.todo", { kind: "todo", operation: { action: "remove", ids } },
        actionTarget("Removing ", target), actionTarget("Removed ", target));
    }
    case "task_slice": {
      const title = readString(args.title)?.trim() || "a task";
      return specializedWithSummary("workbench-cli.task-slice", { kind: "taskSlice", title },
        actionTarget("Slicing ", title), actionTarget("Sliced ", title));
    }
    case "vis_start":
    case "vis_end":
    case "vis_read":
    case "vis_snapshot":
    case "vis_screenshot":
    case "vis_test":
    case "vis_match": {
      const action = WORKBENCH_VIS_ACTIONS.find(action => name === `vis_${action}`)!;
      const path = action === "test"
        ? (readString(args.markup)?.trim() || readString(args.path)?.trim()) && "component markup"
        : action === "match" ? (readString(args.tool) ?? readString(args.path))?.trim() : readString(args.path)?.trim();
      // Browser checks are routine enough to group; the stat names them in the block summary.
      const stats = action === "snapshot" || action === "screenshot" || action === "test" || action === "match" ? { visChecks: 1 } : undefined;
      const ongoing = {
        end: "Ending vis", match: "Testing", read: "Reading vis", screenshot: "Checking vis", snapshot: "Checking vis", start: "Showing vis", test: "Testing",
      }[action];
      return path ? specialized("workbench-cli.vis", { kind: "vis", operation: { action, path } }, ongoing, stats) : null;
    }
    case "mcp_tools": {
      const query = readString(args.query);
      const server = readString(args.server);
      const scope = `${readBoolean(args.includeDisabled) ? "all " : ""}${server ? `${server} ` : ""}MCP tools`;
      return query
        ? simple("workbench-cli.mcp", [...actionTarget("Searching ", scope), ...actionTarget(" for ", query)],
          [...actionTarget("Searched ", scope), ...actionTarget(" for ", query)])
        : simple("workbench-cli.mcp", actionTarget("Listing ", scope), actionTarget("Listed ", scope));
    }
    case "mcp_request":
    case "mcp_authorize":
    case "mcp_connect":
    case "mcp_register":
    case "mcp_subscribe":
      // The composer request and its transcript decision card own this call's presentation.
      return hidden("workbench-cli.mcp-request");
    case "mcp_events": {
      const server = readString(args.server);
      const scope = server ? `${server} events` : "MCP events";
      return simple("workbench-cli.mcp", actionTarget("Listing ", scope), actionTarget("Listed ", scope));
    }
    case "mcp_unsubscribe": {
      const ids = readStringArray(args.ids);
      const target = ids.length ? `subscription ${ids.join(", ")}` : readString(args.server) ?? "MCP events";
      return simple("workbench-cli.mcp", actionTarget("Unsubscribing from ", target), actionTarget("Unsubscribed from ", target));
    }
    case "mcp_edit_subscription": {
      const changed = Object.entries(SUBSCRIPTION_EDIT_FIELDS).flatMap(([field, name]) => args[field] === undefined ? [] : [name]);
      const target = changed.length ? `subscription ${changed.join(", ")}` : "subscription";
      return specializedWithSummary("workbench-cli.mcp-edit-subscription",
        { kind: "mcpEditSubscription", changed, deliveryDetails: readString(args.deliveryDetails)?.trim() ?? null },
        actionTarget("Editing ", target), actionTarget("Edited ", target));
    }
    case "network_request":
      return hidden("workbench-cli.network-request");
    case "mcp_download": {
      const server = readString(args.server);
      const url = readString(args.url);
      if (!server || !url) return null;
      const name = readString(args.name) ?? null;
      const file = name ?? "a file";
      return specializedWithSummary("workbench-cli.mcp-download", { kind: "mcpDownload", server, url, name },
        [...actionTarget("Downloading ", file), ...actionTarget(" from ", server)],
        [...actionTarget("Downloaded ", file), ...actionTarget(" from ", server)]);
    }
    case "mcp_call": {
      const server = readString(args.server);
      const tool = readString(args.tool);
      if (!server || !tool) return simple("workbench-cli.mcp", actionTarget("Running ", "an MCP tool"), actionTarget("Ran ", "an MCP tool"));
      const label = mcpToolLabel({ name: tool });
      return simple("workbench-cli.mcp", [...actionTarget("Running ", label), ...actionTarget(" on ", server)],
        [...actionTarget("Ran ", label), ...actionTarget(" on ", server)]);
    }
    case "task_get":
      return simple("workbench-cli.task-title-get", actionTarget("Checking ", "task title"), actionTarget("Checked ", "task title"));
    case "task_set": {
      const title = readString(args.title);
      return title ? specialized("workbench-cli.task-title-set", { kind: "threadTitle", title, naming: false }, "Naming task") : null;
    }
    case "task_completed":
      return specialized("workbench-cli.task-status", { kind: "threadStatus", status: "completed" }, "Marking task completed");
    case "task_blocked":
      return specialized("workbench-cli.task-status", { kind: "threadStatus", status: "blocked" }, "Marking task blocked");
    case "thread_refresh":
      return simple("workbench-cli.thread-refresh", actionTarget("Refreshing ", "thread"), actionTarget("Refreshed ", "thread"));
    case "compaction_start":
      return simple("workbench-cli.compaction", actionTarget("Starting ", "compaction"), actionTarget("Started ", "compaction"));
    case "compaction_include": {
      const count = readStringArray(args.results).length;
      const target = count === 1 ? "1 tool result" : `${count} tool results`;
      return simple("workbench-cli.compaction", [...actionTarget("Including ", target), ...actionTarget(" in ", "handoff")],
        [...actionTarget("Included ", target), ...actionTarget(" in ", "handoff")]);
    }
    case "compaction_note":
      return simple("workbench-cli.compaction", actionTarget("Writing ", "handoff notes"), actionTarget("Wrote ", "handoff notes"));
    case "compaction_finish":
      return simple("workbench-cli.compaction", actionTarget("Finishing ", "compaction"), actionTarget("Finished ", "compaction"));
    case "thread_recall_search":
      return specialized("thread-context.read", {
        kind: "threadRecall",
        operation: { action: "search", query: readString(args.query) },
      }, "Recalling thread history", { threadRecalls: 1 });
    case "thread_recall_expand":
      return specialized("thread-context.read", {
        kind: "threadRecall",
        operation: { action: "expand", query: null },
      }, "Recalling thread history", { threadRecalls: 1 });
    case "thread_recall":
      return specialized("thread-context.read", {
        kind: "threadRecall",
        operation: { action: "recall", query: null },
      }, "Recalling thread history", { threadRecalls: 1 });
    case "thread_summary": {
      const count = readStringArray(args.threadIds).length;
      const target = count > 1 ? `${count} thread summaries` : "thread summary";
      return simple("workbench-cli.thread-summary", actionTarget("Reading ", target), actionTarget("Read ", target));
    }
    case "git_add":
      return simple("workbench-git.selection", actionTarget("Selecting ", "files for commit"), actionTarget("Selected ", "files for commit"));
    case "git_unstage":
      return simple("workbench-git.selection", actionTarget("Removing ", "files from commit selection"), actionTarget("Removed ", "files from commit selection"));
    case "git_commit":
      return simple("workbench-git.commit", actionTarget("Committing ", "selected files"), actionTarget("Committed ", "selected files"));
    case "git_repo": {
      const parsed = VirtualRepoWarmRequestSchema.safeParse(argumentsValue);
      if (!parsed.success) return null;
      const parts: ThreadCommandDisplayPart[] = [CommandMatcher.Code(parsed.data.url)];
      if (parsed.data.ref) parts.push(CommandMatcher.Text(" at "), CommandMatcher.Code(parsed.data.ref));
      return simple("workbench-git.repo",
        [CommandMatcher.Text("Warming repository "), ...parts],
        [CommandMatcher.Text("Warmed repository "), ...parts]);
    }
  }
  return null;
}

export function getWorkbenchCommandRendering(
  name: WorkbenchCommandPresentationName,
  argumentsValue: JsonValue,
  context: WorkbenchCommandPresentationContext = {},
) {
  return getWorkbenchCommandRoute(name, argumentsValue, context)?.rendering ?? null;
}

export function getWorkbenchCommandSummaryDisplay(
  name: WorkbenchCommandPresentationName,
  argumentsValue: JsonValue,
  context: WorkbenchCommandPresentationContext = {},
): ThreadCommandSummaryDisplay | null {
  return getWorkbenchCommandRouteSummaryDisplay(getWorkbenchCommandRoute(name, argumentsValue, context));
}

export function getWorkbenchCommandRouteSummaryDisplay(
  route: WorkbenchCommandRoute | null,
): ThreadCommandSummaryDisplay | null {
  if (!route || route.kind !== "simple") return null;
  const { rendering: renderingValue } = route;
  const { result } = renderingValue;
  const summaryStats = { ...createEmptyCommandSummaryStats(), ...(result.summaryStats ?? {}) };
  return {
    claimedBy: renderingValue.claimedBy,
    detailRows: result.detailRows,
    hideCommandCwd: result.hideCommandCwd,
    hideCommandOutput: result.hideCommandOutput,
    omitFromDisplay: result.omitFromDisplay ?? false,
    ...(result.ownRow ? { ownRow: true } : {}),
    ongoingSummaryParts: result.ongoingSummaryParts,
    ongoingSummaryText: summarizeDisplayParts(result.ongoingSummaryParts),
    shell: null,
    showShell: false,
    ...(result.skillMcp ? { skillMcp: result.skillMcp } : {}),
    summaryKind: "matched",
    summaryParts: result.summaryParts,
    summaryStats,
    summaryText: summarizeDisplayParts(result.summaryParts),
  };
}
