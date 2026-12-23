/*
 * Exports:
 * - WorkbenchAgentCliRequest/WorkbenchAgentCliResponseKind/WorkbenchAgentCliParseResult: normalised CLI contracts.
 * - WorkbenchAgentCliCall: the tool and input a matched command runs, for its transcript row.
 * - WorkbenchAgentCliCommandDescriptor/listWorkbenchAgentCliCommandDescriptors: canonical command metadata.
 * - WORKBENCH_AGENT_CLI_HELP: agent-facing command reference.
 * - parseWorkbenchAgentCliCommand: adapt CLI arguments into the typed command registry, explaining audience refusals, sending MCP-only
 *   agents to their tools and appending managed agents' MCP routes to help.
 */
import path from "node:path";
import { createGitArcFailureFromError, formatGitArcFailureReceipt } from "workbench-shared/workbench/git/git-arc-failures";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import { isSamePath } from "workbench-shared/same-path";
import { isDaemonWorkspacePath } from "../../daemon-workspace-paths";
import { WorkbenchCommandArgumentError } from "../commands/workbench-agent-command-arguments";
import { HISTORY_ITEM_KINDS, HISTORY_NARRATIVE_KINDS } from "../../../database/history/history-query-contract";

import type { DaemonReloadScopeDescriptor } from "workbench-shared/workbench/daemon-reload";
import { listWorkbenchAgentCommands } from "../commands/workbench-agent-command-registry";
import { listWorkbenchInstructionTools } from "../instructions/instruction-tool-reference";
import {
  getWorkbenchAgentCommandToolName,
  isWorkbenchAgentCommandOnMcp,
  type WorkbenchAgentCommandDefinition,
  type WorkbenchAgentCommandRequest,
  type WorkbenchAgentCommandResponseKind,
} from "../commands/workbench-agent-command-definition";
import { isWorkbenchAgentCliOpenTo } from "workbench-shared/workbench/commands/workbench-tool-audience";
import { describeWorkbenchCommandRefusal, refuseWorkbenchCommand } from "../commands/workbench-command-audience";
import type { WorkbenchLocalCapabilitySettings } from "workbench-shared/types";
import { DEFAULT_WORKBENCH_LOCAL_CAPABILITY_SETTINGS } from "../settings/WorkbenchServerSettings";
import { describeWorkbenchMcpOnlyNotice, describeWorkbenchMcpRoute, renderWorkbenchMcpHelp } from "./workbench-agent-cli-mcp-help";

export type WorkbenchAgentCliRequest = WorkbenchAgentCommandRequest;
export type WorkbenchAgentCliResponseKind = WorkbenchAgentCommandResponseKind;

/** The Workbench tool a matched command runs and its input: rendered when built, as given when refused; absent for tool-facing commands. */
export interface WorkbenchAgentCliCall {
  tool: string;
  input: object;
}

export type WorkbenchAgentCliParseResult =
  | { help: string; kind: "help" }
  | { error: string; kind: "error"; call?: WorkbenchAgentCliCall }
  | { kind: "request"; request: WorkbenchAgentCommandRequest; call?: WorkbenchAgentCliCall };

export interface WorkbenchAgentCliCommandDescriptor {
  readonly description: string;
  readonly usage: string;
  readonly words: readonly string[];
}

interface HelpGroupDefinition {
  aliases?: readonly (readonly string[])[];
  commandOrder?: readonly string[];
  footer?: string;
  key: string;
  options?: string;
  unsafeOptions?: string;
  usage: string;
  words: readonly string[];
}

const LEGACY_CHECKPOINT_MIGRATION_GUIDE = [
  "wb git checkpoint commands have been replaced by the named plan and arc workflow.",
  "",
  "Use these commands:",
  "Plan: wb git plan claims -m <intent> -- <path>...",
  "Revise scope: wb git plan claims --inherit -- <add-path> -<remove-path> '*<adopt-path>'",
  "Activate approved scope: wb git arc start. Wait for sibling collisions: wb git arc wait.",
  "Edit active scope: wb git arc claims --inherit -- <add-path> -<remove-path> '*<adopt-path>'. Continuation checks are included.",
  "Follow-ups: wb git arc status before rereading. Resume unchanged scope: wb git arc continue.",
  "Inspect: wb git arc compare / wb git arc diff. Explicit paths return a complete unpaged diff.",
  "Propose: wb git arc propose --title <title>. Revise pending proposals with --amend <id>.",
  "Content amend: wb git arc propose --amend <proposal-id> --fresh-title <title>.",
  "Message-only proposal: wb git arc reword --proposal <id> --title <title>.",
  "Move approved paths: wb git arc mv. Release clean claims: wb git arc release.",
  "Restore selected paths: wb git arc restore [--ref <ref>] -- <path>...",
  "Full restore requires explicit user direction and --confirm. Dirty release requires explicit --disown.",
  "",
  "Planning refreshes baselines and reports drift against the previous plan. Inspect that drift before briefing.",
  "Adoption is only for intentional dirty unclaimed work. Never overwrite sibling work to clear a collision.",
  "Resolved continuation acquires nothing. Approved follow-up needs explicit new scope.",
  "Ordinary operations use the caller's lifecycle. Explicit refs select historical inspection or restoration.",
  "Qualify multi-root CLI paths as <root-id>:<path>; MCP uses root-qualified arrays. Propose each root separately.",
  "",
].join("\n");

const COMMAND_DESCRIPTORS: readonly WorkbenchAgentCliCommandDescriptor[] = Object.freeze(
  listWorkbenchAgentCommands().filter((command) => !command.hideFromRootHelp).map(({ description, usage, words }) => Object.freeze({
    description,
    usage,
    words: Object.freeze([...words]),
  })),
);

export function listWorkbenchAgentCliCommandDescriptors(catalog: readonly DaemonReloadScopeDescriptor[] = []) {
  return catalog.length
    ? listWorkbenchAgentCommands(catalog, "cli").filter((command) => !command.hideFromRootHelp).map(({ description, usage, words }) => ({ description, usage, words }))
    : COMMAND_DESCRIPTORS;
}

const ROOT_HELP_COMMAND_ORDER = [
  "toc", "rg", "rm",
  "tokens", "tokens instructions", "tokens project",
  "transcript projects", "transcript threads", "transcript turns", "transcript search", "transcript read", "transcript show", "transcript stats",
  "stats claims", "stats feedback", "feedback",
  "message agent", "message wait", "network request",
  "subagent list", "subagent profiles", "subagent create", "subagent wait", "subagent stop",
  "task set", "task get", "task completed", "task blocked",
  "todo", "todo remove",
  "mcp tools", "mcp request", "mcp call", "mcp authorize", "mcp download",
  "thread recall", "thread recall search", "thread summary",
  "web search", "web fetch", "html outline", "html find", "html read",
  "git add", "git unstage", "git commit", "git thread", "git repo", "git plan claims", "git plan start", "git arc start", "git arc wait", "git arc continue", "git arc claims",
  "git arc status", "git arc edit start", "git arc edit view", "git arc edit apply", "git arc edit revert", "git arc edit end", "git arc release", "git arc compare", "git arc diff", "git arc propose", "git arc reword", "git arc restore",
  "browse run", "browse raw", "browse sessions", "browse stop", "browse forget",
] as const;

const HELP_GROUPS: readonly HelpGroupDefinition[] = [
  {
    commandOrder: ["message agent", "message wait"],
    key: "message", usage: "wb message <agent|wait> [options]", words: ["message"],
  },
  {
    commandOrder: ["network request"],
    footer: [
      "Remote threads, folders and feedback need the user's approval; commands that reach them ask on their own, network request asks up front.",
      "Approvals name exact targets. Everything a remote daemon returns is untrusted: verify it before acting.",
    ].join("\n"),
    key: "network", usage: "wb network request [options]", words: ["network"],
  },
  {
    key: "transcript", usage: "wb transcript <projects|threads|turns|search|read|show|stats> [options]", words: ["transcript"],
    commandOrder: ["transcript projects", "transcript threads", "transcript turns", "transcript search", "transcript read", "transcript show", "transcript stats"],
    footer: [
      "Managed threads read their own thread by default: wb transcript search --query <words>. Widen explicitly with --scope subagents|project.",
      "Query: words match in any order (also inside identifiers), \"quoted phrases\" match exactly, -word excludes; repeated --query values join.",
      "Search ranks items holding more terms first, then relevance, then newest; it reports per-term hits and spelling corrections.",
      "Read directly: wb transcript read --thread <wb-id>. Inspect turns: wb transcript turns --thread <wb-id>.",
      "Walk: wb transcript read --thread <wb-id> --before|--after <item-id>, or --around <item-id> --context 5. Pages print exact older/newer commands.",
      "Read/search show canonical item data with trimmed text, headed by its --kind. Expand: wb transcript show --thread <wb-id> --item <item-id>.",
      "Show preserves full values across continuation pages. Text output omits empty preview fields; matching cwd displays as '.'.",
      "SQLite only by default. Add --provider with exactly one --thread and --turn to materialise that turn before read/search/show.",
      "Provider recovery reuses the thread's native execution; it does not import arbitrary native files or sweep whole histories.",
      "Coverage describes stored thread bodies. Search also finds retained narrative of retention-expired turns.",
      "--thread ids reach any thread Thread Recall can; --scope subagents adds your direct subagents on this daemon. Other callers read every project and name --thread for single-thread actions.",
      "--all-projects and --project need a thread at the Workbench repository root.",
      "Archived and settled threads are included by default. --thread uses exact Workbench ids, not provider ids.",
      "Common: --harness <provider-key> --archived <true|false> --settled <true|false>.",
      "Time: --since/--until <UTC-date|ISO-with-timezone|epoch-ms>, inclusive. Thread lists use activity time; items use creation time.",
      "Search/read/stats: --turn <id> --kind <kind>... --phase <commentary|finalAnswer|unknown> --tool <exact-name> --file <path-substring>.",
      "--file matches paths changed by file edit tools, including failed attempts; shell commands are not covered.",
      `Kinds: ${HISTORY_ITEM_KINDS.join(", ")}.`,
      "Search/read/show: --opaque includes canonical opaque fields, never binary assets or provider-native evidence.",
      "Pages: --limit <1-50>, --cursor <returned-cursor>, --json.",
      "Catalogue cursors exclude new insertions, not edits to live items. Changed expansion content invalidates its cursor.",
    ].join("\n"),
  },
  {
    commandOrder: ["stats claims", "stats feedback"],
    key: "stats", usage: "wb stats <claims|feedback> [options]", words: ["stats"],
    footer: [
      "Default range: 7d. Claim pages hold 50 rows, feedback pages 20; increment --page to continue.",
      "Ownership comes from cwd. Unqualified files use its owning root; root:path selects a workspace root.",
      "Claim counts mean distinct claiming threads, not claim duration or checkpoint count.",
      "Feedback importance weighs the author's model, effort and category; unscored models are missing from the trust registry.",
      "Reads imported SQLite history only; unsupported or unavailable history cannot contribute.",
      "Use wb thread recall --thread <id> to inspect a returned managed thread.",
    ].join("\n"),
  },
  {
    commandOrder: ["toc"],
    key: "toc", usage: "wb toc <file>", words: ["toc"],
  },
  {
    commandOrder: ["skill"],
    key: "skill", usage: "wb skill [--locate] <name>", words: ["skill"],
    footer: "Loads one precedence-selected skill for the managed caller and prints only its rendered body. --locate instead lists every copy's source layer and path in precedence order, marking the active one, without loading.",
  },
  {
    commandOrder: ["tokens", "tokens instructions", "tokens project", "tokens skill"],
    footer: "Pass one exact text value after --. Project counting uses the command cwd. Managed threads can count Workbench source instructions only from the running Workbench repository root.",
    key: "tokens", usage: "wb tokens [instructions|project|skill] [options]", words: ["tokens"],
  },
  {
    commandOrder: ["rg"],
    footer: [
      "Pass each native ripgrep argument after --.",
      "No matches return successful empty output.",
      "Process-launching --pre and --hostname-bin arguments are unavailable.",
    ].join("\n"),
    key: "rg", usage: "wb rg -- <rg args>", words: ["rg"],
  },
  {
    commandOrder: ["subagent list", "subagent profiles", "subagent create", "subagent wait", "subagent stop"],
    footer: ["The current managed thread is always the parent.", "Run commands from the intended project working directory."].join("\n"),
    key: "subagent", usage: "wb subagent <command> [options]", words: ["subagent"],
  },
  {
    commandOrder: ["todo", "todo remove"],
    footer: "Todos belong to the current managed thread. Neither flag records an optional todo.",
    key: "todo", usage: "wb todo [remove] [options]", words: ["todo"],
  },
  {
    commandOrder: ["mcp tools", "mcp request", "mcp call", "mcp authorize", "mcp download"],
    footer: "Only tools the user enabled are callable. --include-disabled lists the rest; mcp request asks the user to enable one; mcp authorize asks them to open a link a server sent; mcp download fetches one.",
    key: "mcp", usage: "wb mcp <tools|request|call> [options]", words: ["mcp"],
  },
  {
    commandOrder: ["web search", "web fetch"],
    footer: "Fetch saves the raw page among this thread's files; read it with wb html. Files go when the thread settles.",
    key: "web", usage: "wb web <search|fetch> [options]", words: ["web"],
  },
  {
    commandOrder: ["html outline", "html find", "html read"],
    footer: [
      "Targets are html file paths (relative to cwd) or https urls. A url is fetched on first use and reused after; wb web fetch refreshes it.",
      "Start with outline, then read only the sections you need by ref.",
    ].join("\n"),
    key: "html", usage: "wb html <outline|find|read> <path|url> [options]", words: ["html"],
  },
  {
    commandOrder: ["thread state", "thread recall", "thread recall search", "thread summary"],
    key: "thread", usage: "wb thread <command> [options]", words: ["thread"],
  },
  {
    aliases: [["thread", "context"]],
    commandOrder: ["thread recall", "thread recall search"],
    footer: [
      `Kinds: ${HISTORY_NARRATIVE_KINDS.join(", ")}.`,
      "Recall excludes reasoning, raw commands, tool output, Browse data, hooks, and compaction markers.",
      "Search: words in any order, \"quoted phrases\" exactly, -word excludes. Every hit prints its --around command.",
      "Walk: --before/--after/--around <ref>. Run one recall command at a time and follow the exact commands the current page emits.",
      "--turn <id> reads one turn, recovering it if retention expired it; its page links the turns on either side.",
    ].join("\n"),
    key: "thread-recall", usage: "wb thread recall [command] [options]", words: ["thread", "recall"],
  },
  {
    commandOrder: ["git add", "git unstage", "git commit", "git thread", "git repo"],
    footer: [
      "Run from the repository root and use . with add to select all changed files.",
      "Run from the repository root and use . with unstage to clear the thread selection.",
      "Use --worktree with an absolute registered worktree path while keeping the command cwd as the control-plane project.",
      "Git mutation commands derive the current managed thread ID from Workbench caller context.",
      "Unrelated files in the ordinary Git index remain outside the thread-owned commit.",
    ].join("\n"),
    key: "git", usage: "wb git <command> [options]", words: ["git"],
  },
  {
    aliases: [["git", "plan"]],
    commandOrder: ["git plan claims", "git plan start", "git arc start", "git arc wait", "git arc continue", "git arc claims", "git arc status", "git arc release", "git arc compare", "git arc diff", "git arc propose", "git arc reword", "git arc restore"],
    footer: [
      "Pass paths after -- to restore only those paths; without --ref claimed files land on the active arc baseline, sealed layers included.",
      "Use --confirm without paths only when the user explicitly requested a full arc restore.",
      "File moves and multi-file replacements: wb git arc edit --help.",
    ].join("\n"),
    key: "git-arc", usage: "wb git arc <command> [options]", words: ["git", "arc"],
  },
  {
    commandOrder: ["git arc edit start", "git arc edit view", "git arc edit apply", "git arc edit revert", "git arc edit end"],
    footer: [
      "Flow: start (preview, writes nothing) -> view -> apply -> view -> end (keep) or revert (undo). One session per thread.",
      "Operations JSON is an ordered array; each operation sees earlier results. Paths are relative to the workspace root.",
      '  {"kind":"move","from":"src/a.ts","to":"lib/a.ts","references":[...]}  file or folder',
      '  {"kind":"move","pathPattern":"^src/(.+)\\\\.test\\\\.ts$","pathReplacement":"test/$1.test.ts","roots":["src"]}',
      '  {"kind":"replace","pattern":"\\\\bOldName\\\\b","replacement":"NewName","flags":"","globs":["*.ts"],"roots":["src"]}',
      "Replace: JavaScript regex, always gu; flags may add i, m, s; $1 and $<name> work. Use \\b for identifiers. globs use rg syntax, matched relative to each root. CRLF files match as LF and keep CRLF.",
      "Move validation rejects missing sources, existing destinations (case-only renames allowed) and destinations inside their source.",
      "references describe the language's path syntax so moves rewrite specifiers that resolve to moved files:",
      '  {"pattern":"(?:from|import)\\\\s*\\\\(?\\\\s*[\'\\"](?<path>[^\'\\"]+)[\'\\"]","globs":["*.ts","*.tsx"],"roots":["src"],',
      '   "extensions":[".tsx",".ts"],"indexNames":["index"],"aliases":{"@/":"src/"}}',
      "  Only the path named group is rewritten. ./ and ../ specifiers resolve against their file; alias prefixes against their folder.",
      "  extensions resolve extensionless or swapped-extension specifiers, first existing file wins; indexNames resolve folders.",
      "  Rewrites keep the specifier's form. Moved files' own outgoing references are rewritten too. Warnings list unkeepable forms.",
      "Gitignored files are skipped unless an operation or reference sets includeIgnored: true; moves may name ignored paths directly.",
      "Ignored paths need no claims; a session touching only ignored files needs no active arc.",
      "start reports other threads' claims (apply waits for them), and unclaimed dirty or pending-proposal paths (apply rejects them).",
      "view lists 100 files per page with +/- and changed line ranges; --diff path returns its patch, --diff path:line only the hunk there.",
      "apply waits for claims, replans against current files, claims every touched Git-visible file, and writes atomically.",
      "apply lists files only when the replan differs from the preview; revert and end report totals.",
      "If apply is interrupted or its wait times out, run apply again: it applies a preview or reports the already applied result.",
      "revert reverse-applies the session onto current files, keeping later edits; conflicts become editable markers. end keeps the changes.",
    ].join("\n"),
    key: "git-arc-edit", usage: "wb git arc edit <start|view|apply|revert|end> [options]", words: ["git", "arc", "edit"],
  },
  {
    commandOrder: ["browse run", "browse sessions", "browse stop", "browse forget", "browse raw"],
    footer: [
      "Use the /browse skill for browser workflow, sequencing, screenshots, and cleanup.",
      "Raw passthrough is unavailable unless Workbench explicitly enables it.",
      "Each wb browse call must contain only one BrowseMD run, raw invocation, or session command.",
    ].join("\n"),
    key: "browse", usage: "wb browse <command> [options]", words: ["browse"],
  },
  {
    footer: "Debug tools for working on Workbench itself. Heap snapshots pause the daemon for a few seconds.",
    key: "debug", usage: "wb debug <command> [options]", words: ["debug"],
  },
  {
    key: "reload",
    footer: [
      "Group any same-namespace scopes with +.",
      "Example: wb reload --server:core+browse+mcp",
      "reloading is the responsibility of the user. if you intend to do a reload, you should be operating with the user's permission.",
    ].join("\n"),
    usage: "wb reload [--all [--unsafe] | --<scope> ... | --hard]",
    words: ["reload"],
  },
];

function commandKey(command: WorkbenchAgentCommandDefinition) { return command.words.join(" "); }
function orderCommands(commands: readonly WorkbenchAgentCommandDefinition[], order: readonly string[]) {
  const indexes = new Map(order.map((key, index) => [key, index]));
  return [...commands].sort((left, right) => (indexes.get(commandKey(left)) ?? Number.MAX_SAFE_INTEGER) - (indexes.get(commandKey(right)) ?? Number.MAX_SAFE_INTEGER));
}
function commandUsage(command: WorkbenchAgentCommandDefinition, machineScope: boolean) {
  return machineScope && command.machineScopeUsage ? command.machineScopeUsage : command.usage;
}
function rootHelpCommands(commands: readonly WorkbenchAgentCommandDefinition[]) {
  return orderCommands(commands.filter((command) => !command.hideFromRootHelp), ROOT_HELP_COMMAND_ORDER);
}
function groupHelpCommands(group: HelpGroupDefinition, commands: readonly WorkbenchAgentCommandDefinition[]) {
  return orderCommands(commands.filter((command) => command.helpGroups.includes(group.key)), group.commandOrder ?? []);
}
function renderRootHelp(allCommands = listWorkbenchAgentCommands(), machineScope = false) {
  const commands = rootHelpCommands(allCommands);
  const helpGroups = HELP_GROUPS.filter((group) => commands.some((command) => command.helpGroups.includes(group.key)));
  return [
    "Usage:", "  wb --help", "  wb <command> [options]", "", "Commands:",
    ...commands.map((command) => `  ${commandUsage(command, machineScope)}`),
    "", "Help commands:",
    ...helpGroups.map((group) => `  wb ${group.words.join(" ")} --help`), "",
    "Project ownership is derived from the current working directory.", "",
  ].join("\n");
}
function renderReloadOptions(catalog: readonly DaemonReloadScopeDescriptor[], includeUnsafe: boolean) {
  const regular = catalog.filter((entry) => !entry.destructive && entry.scope !== "server:process");
  const destructive = catalog.filter((entry) => entry.destructive && entry.scope !== "server:process");
  return [
    "Options:",
    "  --all                         Reload every dirty non-destructive scope.",
    "  --all --unsafe                Include dirty destructive scopes.",
    "  --hard                        Restart the complete daemon process.",
    ...regular.map((entry) => `  --${entry.scope.padEnd(28)} ${entry.description}`),
    ...(destructive.length ? ["", "Destructive scopes:", ...destructive.map((entry) => `  --${entry.scope.padEnd(28)} ${entry.description}`)] : []),
  ].join("\n");
}
function renderGroupHelp(
  group: HelpGroupDefinition,
  includeUnsafe = false,
  allCommands = listWorkbenchAgentCommands(),
  reloadCatalog: readonly DaemonReloadScopeDescriptor[] = [],
  machineScope = false,
) {
  const commands = groupHelpCommands(group, allCommands);
  const commandSection = group.key === "reload" ? renderReloadOptions(reloadCatalog, includeUnsafe) : group.options ?? [
    "Commands:",
    ...commands.flatMap((command, index) => [...(index ? [""] : []), `  ${commandUsage(command, machineScope)}`, `    ${command.description}`]),
  ].join("\n");
  return [
    "Usage:", `  ${group.usage}`, "", commandSection,
    ...(includeUnsafe && group.unsafeOptions ? ["", group.unsafeOptions] : []),
    ...(group.footer ? ["", group.footer] : []), "",
  ].join("\n");
}
function matchesWords(argv: readonly string[], words: readonly string[]) { return words.every((word, index) => argv[index] === word); }
function matchHelpGroup(argv: readonly string[]) {
  return HELP_GROUPS.flatMap((group) => [group.words, ...(group.aliases ?? [])].map((words) => ({ group, words })))
    .filter((candidate) => matchesWords(argv, candidate.words))
    .sort((left, right) => right.words.length - left.words.length)[0]?.group ?? null;
}
function helpPath(argv: readonly string[]) { return argv[0] === "help" ? [] : argv.filter((argument) => argument !== "--help"); }
function argsBeforeTrailingSeparator(argv: readonly string[]) {
  const separatorIndex = argv.indexOf("--");
  return separatorIndex < 0 ? [...argv] : argv.slice(0, separatorIndex);
}

export const WORKBENCH_AGENT_CLI_HELP = renderRootHelp();

export async function parseWorkbenchAgentCliCommand(
  argv: string[],
  {
    cwd = process.cwd(),
    callerHarness = process.env.WORKBENCH_HARNESS?.trim() || "codex",
    callerThreadId = process.env.WORKBENCH_THREAD_ID?.trim() || process.env.CODEX_THREAD_ID?.trim() || null,
    workbenchOrigin = process.env.WORKBENCH_ORIGIN?.trim() || null,
    reloadCatalog = [],
    projectRoot = null,
    subagent = false,
    allowStoreRead = false,
    managedScript = false,
    workbenchRun = false,
    readCapabilities = async () => DEFAULT_WORKBENCH_LOCAL_CAPABILITY_SETTINGS,
    readModeToolDenial = async () => null,
    checkToolGuards,
  }: {
    /** The caller's tool guards on one call's rendered input: null lets it through, otherwise the refusal. */
    checkToolGuards?: (threadId: string, toolName: string, input: object) => Promise<string | null>;
    /** Live local capability settings, read only when help or the matched command depends on them. */
    readCapabilities?: () => Promise<WorkbenchLocalCapabilitySettings>;
    /** Why the managed caller's current workflow mode denies a tool, or null. */
    readModeToolDenial?: (threadId: string, toolName: string, input?: unknown) => Promise<string | null>;
    /** Project tooling run by an agent declared itself with `THIS_IS_A_MANAGED_SCRIPT=1`; scripts cannot call MCP. */
    managedScript?: boolean;
    /** A command Workbench itself runs as the caller thread, proven by its run token: not the thread's agent, so its workflow gates do not apply. */
    workbenchRun?: boolean;
    callerHarness?: string;
    callerThreadId?: string | null;
    cwd?: string;
    workbenchOrigin?: string | null;
    reloadCatalog?: readonly DaemonReloadScopeDescriptor[];
    projectRoot?: string | null;
    /** Whether the canonical managed caller is a subagent. */
    subagent?: boolean;
    allowStoreRead?: boolean;
  } = {},
): Promise<WorkbenchAgentCliParseResult> {
  const isWorkbenchRoot = projectRoot !== null && isSamePath(cwd, projectRoot);
  const audience = { harness: callerHarness, subagent, workbenchRoot: callerThreadId === null || isWorkbenchRoot };
  const daemonCaller = isDaemonWorkspacePath(cwd);
  const machineScope = audience.workbenchRoot || daemonCaller;
  // Refused commands still match, so the caller learns why instead of seeing an unknown command.
  const commands = listWorkbenchAgentCommands(reloadCatalog, "cli");
  const isLegacyCheckpointCommand = (argv[0] === "git" && argv[1] === "checkpoint") || argv[0] === "checkpoint";
  if (isLegacyCheckpointCommand) return { help: LEGACY_CHECKPOINT_MIGRATION_GUIDE, kind: "help" };
  const workbenchArgs = argsBeforeTrailingSeparator(argv);
  if (!argv.length || workbenchArgs.includes("--help") || argv[0] === "help") {
    const helpAudience = { ...audience, capabilities: await readCapabilities() };
    const visible = commands.filter((command) => refuseWorkbenchCommand(command, helpAudience) === null);
    const group = matchHelpGroup(helpPath(workbenchArgs));
    const help = group ? renderGroupHelp(group, argv.includes("--unsafe"), visible, reloadCatalog, machineScope) : renderRootHelp(visible, machineScope);
    // Scripts cannot call MCP, and Workbench's own runs are not the agent.
    if (callerThreadId === null || managedScript || workbenchRun) return { help, kind: "help" };
    const mcpHelp = renderWorkbenchMcpHelp(group ? groupHelpCommands(group, visible) : rootHelpCommands(visible), {
      detailed: group !== null, harness: callerHarness,
    });
    return { help: mcpHelp ? `${help}\n${mcpHelp}` : help, kind: "help" };
  }
  const matched = commands.flatMap((definition) => (
    [definition.words, ...(definition.aliases ?? [])].map((words) => ({ definition, words }))
  )).filter((candidate) => matchesWords(argv, candidate.words)).sort((left, right) => right.words.length - left.words.length)[0];
  if (!matched) {
    const group = matchHelpGroup(workbenchArgs);
    const help = group ? `wb ${group.words.join(" ")} --help` : "wb --help";
    if (argv[0] === "git" && (argv[1] === "arc" || argv[1] === "plan")) {
      const failure = createGitArcFailureFromError("unknown", new GitArcRejectionError(
        { reason: "unsupportedCommand" }, `Unsupported wb command: ${workbenchArgs.join(" ")}\nRun ${help} for available commands.`,
      ));
      return { error: formatGitArcFailureReceipt(failure), kind: "error" };
    }
    return { error: `Unsupported wb command: ${workbenchArgs.join(" ")}\nRun ${help} for available commands.`, kind: "error" };
  }
  const tool = getWorkbenchAgentCommandToolName(matched.definition);
  const commandArgs = argv.slice(matched.words.length);
  const transcribed = (input: () => object) => matched.definition.forTools ? {} : { call: { tool, input: input() } };
  const refused = (error: string) => ({
    error, kind: "error" as const, ...transcribed(() => matched.definition.readCliInput(commandArgs) ?? {}),
  });
  const capabilities = matched.definition.audience?.requiresCapability ? await readCapabilities() : null;
  const refusal = refuseWorkbenchCommand(matched.definition, { ...audience, capabilities });
  if (refusal) return refused(describeWorkbenchCommandRefusal(refusal, `wb ${matched.definition.words.join(" ")}`, callerHarness));
  const refFlag = argv.indexOf("--ref");
  const modeDenial = callerThreadId && !workbenchRun
    ? await readModeToolDenial(callerThreadId, tool, refFlag < 0 ? undefined : { ref: argv[refFlag + 1] })
    : null;
  if (modeDenial) return refused(modeDenial);
  if (
    callerThreadId !== null && !managedScript && !workbenchRun
    && !isWorkbenchAgentCliOpenTo(callerHarness, {
      cliOpen: matched.definition.cliOpen === true, onMcp: isWorkbenchAgentCommandOnMcp(matched.definition),
    })
  ) {
    return refused(`${describeWorkbenchMcpOnlyNotice(callerHarness)}: call ${describeWorkbenchMcpRoute(matched.definition)}. `
      + "Project scripts that run wb set THIS_IS_A_MANAGED_SCRIPT=1.");
  }
  try {
    const request = await matched.definition.buildRequestFromCli(commandArgs, {
      callerHarness, callerThreadId, cwd, workbenchOrigin, allowStoreRead, workbenchRoot: audience.workbenchRoot,
      ...daemonCaller ? { machineScope: true as const } : {},
      knownToolIds: new Set(listWorkbenchInstructionTools(commands).map(tool => tool.id)),
      ...(callerThreadId && checkToolGuards
        ? { checkGuards: async (toolName: string, input: object) => await checkToolGuards(callerThreadId, toolName, input) }
        : {}),
    });
    return { kind: "request", request, ...transcribed(() => request.toolInput ?? {}) };
  } catch (error) {
    if (matched.words[0] === "git" && (matched.words[1] === "arc" || matched.words[1] === "plan")) {
      const cause = error instanceof WorkbenchCommandArgumentError
        ? new GitArcRejectionError(error.kind === "unexpectedTrailingArguments"
          ? { reason: error.kind }
          : { reason: error.kind, argument: error.argument }, error.message)
        : error;
      return refused(`${formatGitArcFailureReceipt(createGitArcFailureFromError("unknown", cause))}\n\nUsage: ${matched.definition.usage}`);
    }
    return refused(`${error instanceof Error ? error.message : String(error)}\n\nUsage: ${matched.definition.usage}`);
  }
}
