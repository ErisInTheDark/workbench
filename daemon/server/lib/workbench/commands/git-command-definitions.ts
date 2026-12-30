/*
 * Exports:
 * - WORKBENCH_GIT_COMMANDS: deferred commit-selection, commit, push and history amend definitions, commit-owner lookup,
 *   the resumable `wb git history` commit reshape and `wb git integrate` sessions, `wb git transfer` arc work sends
 *   and receives between folders, `wb git mirror` thread mirrors onto other devices, `wb git submodule` adds,
 *   removals, pin updates and syncs, and `wb git worktree` adds, lists and removals; pushes, commits, history edits,
 *   mirror starts, submodule changes and worktree adds and removals ask the user first.
 */
import { z } from "workbench-shared/schema";
import { GitArcHistoryStrategySchema, GitCommitHistoryPlanSchema } from "workbench-shared/workbench/git/git-arc-history";
import {
  CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG, ConfirmBlockUntilUserAvailabilityField, UserAvailability,
} from "workbench-shared/workbench/thread/user-availability";

import { readCwdJsonFile } from "./cwd-json-file";
import { preservePowerShellTrailingPaths, WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import { defineWorkbenchAgentCommand, postWorkbenchAgentCommand } from "./workbench-agent-command-definition";

const requiredText = z.string().trim().min(1);
const pathsSchema = z.array(requiredText).min(1);

/** Pushes, commits and history edits show the user what lands and wait for their answer. */
const ASKS_FIRST = "Asks the user first; Always lets this thread skip asking.";

function requireCallerThreadId(callerThreadId: string | null) {
  if (!callerThreadId) throw new Error("A managed Workbench thread identity is required.");
  return callerThreadId;
}

function confirmOnlyArgs(args: string[]) {
  return UserAvailability.cliInput(new WorkbenchAgentCommandFlags(args, { boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG] }));
}

function selectionCommand(action: "add" | "unstage") {
  return defineWorkbenchAgentCommand({
    description: action === "add"
      ? "Add currently changed files beneath the paths to this thread's commit selection."
      : "Remove exact files or descendants from this thread's commit selection.",
    helpGroups: ["git"],
    mcpDeferred: true,
    mcpWorkdir: true,
    words: ["git", action],
    usage: `wb git ${action} [--worktree <absolute-path>] -- <path> [<path>...]`,
    inputSchema: z.object({ paths: pathsSchema, targetWorktree: requiredText.optional() }).strict(),
    parseCliArgs(args) {
      const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths(args), { trailing: true, values: ["--worktree"] });
      return { paths: flags.trailing, targetWorktree: flags.optional("--worktree") ?? undefined };
    },
    buildRequest(input, { callerThreadId, cwd }) {
      return postWorkbenchAgentCommand("/api/git", {
        action, cwd, paths: input.paths,
        ...(input.targetWorktree ? { targetWorktree: input.targetWorktree } : {}),
        threadId: requireCallerThreadId(callerThreadId),
      });
    },
  });
}

const commit = defineWorkbenchAgentCommand({
  description: `Commit selected files with a title and optional description, or amend them into one linear unpushed ancestor, then clear the selection on success. ${ASKS_FIRST}`,
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "commit"],
  usage: `wb git commit [--worktree <absolute-path>] [--amend <commit-sha>] --title <title> [--description <description>] [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
  inputSchema: z.object({
    amendTarget: requiredText.optional(),
    description: z.string().default(""),
    targetWorktree: requiredText.optional(),
    title: requiredText,
    ...ConfirmBlockUntilUserAvailabilityField,
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG],
      leadingDashValues: ["--description", "--title"],
      values: ["--amend", "--description", "--title", "--worktree"],
    });
    return {
      amendTarget: flags.optional("--amend") ?? undefined,
      description: flags.optional("--description") ?? "",
      targetWorktree: flags.optional("--worktree") ?? undefined,
      title: flags.required("--title"),
      ...UserAvailability.cliInput(flags),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    const description = input.description.trim();
    return postWorkbenchAgentCommand("/api/git", {
      action: "commit",
      ...(input.amendTarget ? { amendTarget: input.amendTarget } : {}),
      cwd,
      message: description ? `${input.title}\n\n${description}` : input.title,
      ...(input.targetWorktree ? { targetWorktree: input.targetWorktree } : {}),
      threadId: requireCallerThreadId(callerThreadId),
      ...UserAvailability.body(input),
    });
  },
});

const push = defineWorkbenchAgentCommand({
  description: "Push the checked-out branch without force to its upstream, or to `remote`/`branch` when given; a missing remote "
    + "branch is created, and tracked when the branch has no upstream or `setUpstream` is set; a diverged target refuses. "
    + ASKS_FIRST,
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "push"],
  usage: `wb git push [--remote <name>] [--branch <remote-branch>] [--set-upstream] [--worktree <absolute-path>] [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
  inputSchema: z.object({
    remote: requiredText.optional(),
    branch: requiredText.optional().describe("Remote branch name; defaults to the upstream's, else the local branch's."),
    setUpstream: z.boolean().optional(),
    targetWorktree: requiredText.optional(),
    ...ConfirmBlockUntilUserAvailabilityField,
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      boolean: ["--set-upstream", CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG], values: ["--remote", "--branch", "--worktree"],
    });
    return {
      remote: flags.optional("--remote") ?? undefined,
      branch: flags.optional("--branch") ?? undefined,
      setUpstream: flags.has("--set-upstream") || undefined,
      targetWorktree: flags.optional("--worktree") ?? undefined,
      ...UserAvailability.cliInput(flags),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git", {
      action: "push", cwd,
      ...(input.remote ? { remote: input.remote } : {}),
      ...(input.branch ? { branch: input.branch } : {}),
      ...(input.setUpstream ? { setUpstream: true } : {}),
      ...(input.targetWorktree ? { targetWorktree: input.targetWorktree } : {}),
      threadId: requireCallerThreadId(callerThreadId),
      ...UserAvailability.body(input),
    });
  },
});

const amend = defineWorkbenchAgentCommand({
  description: `Rewrite unpushed linear commits: fold selected files or a new message into one commit, or change author, committer, dates and co-authors across many. ${ASKS_FIRST}`,
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "amend"],
  usage: `wb git amend [--commit <commit>]... [--range <base>..<tip>]... [--worktree <absolute-path>] [--selected] [--title <title> [--description <description>]] [--author "Name <email>"] [--author-date <date>] [--committer "Name <email>"] [--committer-date <date>] [--co-author "Name <email>"]... [--no-co-authors] [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
  inputSchema: z.object({
    ...ConfirmBlockUntilUserAvailabilityField,
    author: requiredText.optional(),
    authorDate: requiredText.optional(),
    clearCoAuthors: z.boolean().default(false),
    coAuthors: z.array(requiredText).default([]),
    commits: z.array(requiredText).default([]),
    committer: requiredText.optional(),
    committerDate: requiredText.optional(),
    description: z.string().default(""),
    includeSelection: z.boolean().default(false),
    ranges: z.array(requiredText).default([]),
    targetWorktree: requiredText.optional(),
    title: requiredText.optional(),
  }).strict().refine((input) => input.title || !input.description.trim(), {
    message: "--description requires --title.",
  }),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      boolean: ["--no-co-authors", "--selected", CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG],
      leadingDashValues: ["--description", "--title"],
      repeatable: ["--co-author", "--commit", "--range"],
      values: ["--author", "--author-date", "--committer", "--committer-date", "--description", "--title", "--worktree"],
    });
    return {
      author: flags.optional("--author") ?? undefined,
      authorDate: flags.optional("--author-date") ?? undefined,
      clearCoAuthors: flags.has("--no-co-authors"),
      coAuthors: flags.values.get("--co-author") ?? [],
      commits: flags.values.get("--commit") ?? [],
      committer: flags.optional("--committer") ?? undefined,
      committerDate: flags.optional("--committer-date") ?? undefined,
      description: flags.optional("--description") ?? "",
      includeSelection: flags.has("--selected"),
      ranges: flags.values.get("--range") ?? [],
      targetWorktree: flags.optional("--worktree") ?? undefined,
      title: flags.optional("--title") ?? undefined,
      ...UserAvailability.cliInput(flags),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    const description = input.description.trim();
    return postWorkbenchAgentCommand("/api/git", {
      ...UserAvailability.body(input),
      action: "amend",
      ...(input.author ? { author: input.author } : {}),
      ...(input.authorDate ? { authorDate: input.authorDate } : {}),
      clearCoAuthors: input.clearCoAuthors,
      coAuthors: input.coAuthors,
      commits: input.commits,
      ...(input.committer ? { committer: input.committer } : {}),
      ...(input.committerDate ? { committerDate: input.committerDate } : {}),
      cwd,
      includeSelection: input.includeSelection,
      ...(input.title ? { message: description ? `${input.title}\n\n${description}` : input.title } : {}),
      ranges: input.ranges,
      ...(input.targetWorktree ? { targetWorktree: input.targetWorktree } : {}),
      threadId: requireCallerThreadId(callerThreadId),
    });
  },
});

const thread = defineWorkbenchAgentCommand({
  description: "Print the canonical Workbench thread that owns a committed Git arc proposal, its proposing turn, and the recall command reading that turn.",
  effects: { readOnly: true },
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "thread"],
  usage: "wb git thread <commit>",
  inputSchema: z.object({ commit: requiredText }).strict(),
  parseCliArgs(args) {
    if (args.length !== 1) throw new Error("wb git thread requires exactly one commit.");
    return { commit: args[0] };
  },
  buildRequest(input, { cwd }) {
    return postWorkbenchAgentCommand("/api/git", {
      action: "thread", commit: input.commit, cwd,
    });
  },
});

const integrateStart = defineWorkbenchAgentCommand({
  description: "Start integrating incoming commits into the checked-out branch, from its upstream or a peer daemon's same-named branch. Replays local commits (or adds one merge commit with --merge) in memory, moving pending proposals and stacks with them; conflicts pause in scratch files and nothing in the worktree moves until apply.",
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "integrate", "start"],
  usage: "wb git integrate start --from upstream|<host>[:<folder>] [--carry-own] [--merge]",
  inputSchema: z.object({ from: requiredText, carryOwn: z.boolean().default(false), merge: z.boolean().default(false) }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: ["--carry-own", "--merge"], values: ["--from"] });
    return { from: flags.required("--from"), carryOwn: flags.has("--carry-own"), merge: flags.has("--merge") };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git", {
      action: "integrate", operation: "start", cwd, from: input.from, carryOwn: input.carryOwn, merge: input.merge,
      threadId: requireCallerThreadId(callerThreadId),
    });
  },
});

function integrateStep(operation: "view" | "resolve" | "wait" | "end", description: string) {
  return defineWorkbenchAgentCommand({
    description,
    ...(operation === "view" ? { effects: { readOnly: true } } : {}),
    helpGroups: ["git"],
    mcpDeferred: true,
    mcpWorkdir: true,
    words: ["git", "integrate", operation],
    usage: `wb git integrate ${operation}`,
    inputSchema: z.object({}).strict(),
    parseCliArgs(args) {
      if (args.length) throw new Error(`wb git integrate ${operation} takes no arguments.`);
      return {};
    },
    buildRequest(_input, { callerThreadId, cwd }) {
      return postWorkbenchAgentCommand("/api/git", {
        action: "integrate", operation, cwd, threadId: requireCallerThreadId(callerThreadId),
      });
    },
  });
}

const integrateApply = defineWorkbenchAgentCommand({
  description: `Move the branch, index and worktree to the built integration, carrying your dirty claimed files three-way with --carry-own. Replaying local commits rewrites them, so it ${ASKS_FIRST.toLowerCase()}`,
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "integrate", "apply"],
  usage: `wb git integrate apply [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
  inputSchema: z.object(ConfirmBlockUntilUserAvailabilityField).strict(),
  parseCliArgs: confirmOnlyArgs,
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git", {
      action: "integrate", operation: "apply", cwd, threadId: requireCallerThreadId(callerThreadId), ...UserAvailability.body(input),
    });
  },
});

function historyRequest(operation: string, callerThreadId: string | null, cwd: string, fields: Record<string, unknown> = {}) {
  return postWorkbenchAgentCommand("/api/git", { action: "history", operation, cwd, threadId: requireCallerThreadId(callerThreadId), ...fields });
}

const planFileField = requiredText.describe("JSON plan file relative to and inside the caller cwd.");

const historyStart = defineWorkbenchAgentCommand({
  description: "Start a commit history session: rebuild unpushed linear commits, from the named oldest one to HEAD, in memory into the commits a plan file names (each from listed commits, a path partition of HEAD, or \"rest\"; drops, pinned commits, a conflict strategy), pausing on conflicts in scratch files. Dropped commits leave history as their own hunks only and stay in the worktree uncommitted. Without a plan the current commits are kept, so one spot can be reworked. Nothing moves before apply.",
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "history", "start"],
  usage: "wb git history start (--from <commit> | --plan-file <cwd-json>)",
  inputSchema: z.object({
    planFile: planFileField.optional(),
    from: requiredText.optional().describe("Oldest commit to rewrite when the plan names none."),
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--plan-file", "--from"] });
    return { planFile: flags.optional("--plan-file") ?? undefined, from: flags.optional("--from") ?? undefined };
  },
  async buildRequest(input, { callerThreadId, cwd }) {
    const plan = input.planFile ? await readCwdJsonFile(cwd, input.planFile, GitCommitHistoryPlanSchema, "commit history plan") : undefined;
    return historyRequest("start", callerThreadId, cwd, { ...plan ? { plan } : {}, ...input.from ? { from: input.from } : {} });
  },
});

const historyStrategyFlags = ["--pause", "--defer", "--defer-whole", "--hoist", "--hoist-whole"] as const;

const historyResolve = defineWorkbenchAgentCommand({
  description: "Continue the paused commit history session: read resolved scratch files back (they must hold no conflict markers), or settle paused files by strategy (--defer carries overlapping hunks to the last commit touching the file, --hoist to the first; the -whole forms move the file's whole change), remembering every hand resolution. --forget drops a remembered resolution that was wrong.",
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "history", "resolve"],
  usage: "wb git history resolve [--defer|--defer-whole|--hoist|--hoist-whole|--pause <file>]... [--forget <file>]...",
  inputSchema: z.object({
    strategies: z.array(z.object({ path: requiredText, strategy: GitArcHistoryStrategySchema }).strict()).default([]),
    forget: z.array(requiredText).default([]),
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { repeatable: [...historyStrategyFlags, "--forget"] });
    return {
      strategies: historyStrategyFlags.flatMap(flag => flags.repeated(flag).map(file => ({ path: file, strategy: GitArcHistoryStrategySchema.parse(flag.slice(2)) }))),
      forget: flags.repeated("--forget"),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return historyRequest("resolve", callerThreadId, cwd, { strategies: input.strategies, forget: input.forget });
  },
});

const historyRewind = defineWorkbenchAgentCommand({
  description: "Walk the commit history session back: drop the numbered step and every later one, and hold before it so a replan, strategy or forgotten resolution can change course. Earlier steps stay exactly as built.",
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "history", "rewind"],
  usage: "wb git history rewind <step>",
  inputSchema: z.object({ step: z.number().int().positive() }).strict(),
  parseCliArgs(args) {
    if (args.length !== 1 || !/^\d+$/u.test(args[0]!)) throw new Error("wb git history rewind takes one step number.");
    return { step: Number(args[0]) };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return historyRequest("rewind", callerThreadId, cwd, { step: input.step });
  },
});

const historyReplan = defineWorkbenchAgentCommand({
  description: "Swap the commit history session's plan for another plan file, reusing every built step whose inputs are unchanged and every remembered resolution, so only new merges pause.",
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "history", "replan"],
  usage: "wb git history replan --plan-file <cwd-json>",
  inputSchema: z.object({ planFile: planFileField }).strict(),
  parseCliArgs(args) {
    return { planFile: new WorkbenchAgentCommandFlags(args, { values: ["--plan-file"] }).required("--plan-file") };
  },
  async buildRequest(input, { callerThreadId, cwd }) {
    const plan = await readCwdJsonFile(cwd, input.planFile, GitCommitHistoryPlanSchema, "commit history plan");
    return historyRequest("replan", callerThreadId, cwd, { plan });
  },
});

const historyDiff = defineWorkbenchAgentCommand({
  description: "Show one rebuilt commit of a finished commit history session as a unified diff against the commit before it, with the hunks it carries or absorbs and the resolutions it reused.",
  effects: { readOnly: true, idempotent: true },
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "history", "diff"],
  usage: "wb git history diff <number-or-title>",
  inputSchema: z.object({ commit: requiredText }).strict(),
  parseCliArgs(args) {
    if (args.length !== 1) throw new Error("wb git history diff takes one commit number or title.");
    return { commit: args[0]! };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return historyRequest("diff", callerThreadId, cwd, { commit: input.commit });
  },
});

function historyStep(operation: "view" | "end", description: string) {
  return defineWorkbenchAgentCommand({
    description,
    ...(operation === "view" ? { effects: { readOnly: true, idempotent: true } } : {}),
    helpGroups: ["git"],
    mcpDeferred: true,
    mcpWorkdir: true,
    words: ["git", "history", operation],
    usage: `wb git history ${operation}`,
    inputSchema: z.object({}).strict(),
    parseCliArgs(args) {
      if (args.length) throw new Error(`wb git history ${operation} takes no arguments.`);
      return {};
    },
    buildRequest(_input, { callerThreadId, cwd }) {
      return historyRequest(operation, callerThreadId, cwd);
    },
  });
}

/** A history step that asks the user before it moves the branch. */
function historyGatedStep(operation: "apply" | "undo", description: string) {
  return defineWorkbenchAgentCommand({
    description: `${description} ${ASKS_FIRST}`,
    helpGroups: ["git"],
    mcpDeferred: true,
    mcpWorkdir: true,
    words: ["git", "history", operation],
    usage: `wb git history ${operation} [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
    inputSchema: z.object(ConfirmBlockUntilUserAvailabilityField).strict(),
    parseCliArgs: confirmOnlyArgs,
    buildRequest(input, { callerThreadId, cwd }) {
      return historyRequest(operation, callerThreadId, cwd, UserAvailability.body(input));
    },
  });
}

const HISTORY_COMMANDS = [
  historyStart,
  historyStep("view", "Show the commit history session: steps done, the paused step's scratch files, and once finished the rebuilt commits with totals, carried hunks, reused resolutions, the top tree check and anything apply would refuse."),
  historyResolve,
  historyRewind,
  historyReplan,
  historyDiff,
  historyGatedStep("apply", "Move the branch to the finished commit history session's commits in one ref transaction, other threads' arcs following: refused when HEAD moved or was pushed since start, the rebuilt top differs anywhere but dropped hunks, another thread holds a changed file, or a pending amend targets a rewritten commit. Dropped hunks stay in the worktree, uncommitted. Records an undo point."),
  historyGatedStep("undo", "Put the branch, index and Workbench Git state back exactly as they were before the last commit history apply; refused once any ref it moved changed since."),
  historyStep("end", "Discard the commit history session and its scratch files; the branch stays as it is."),
] as const;

const transferSend = defineWorkbenchAgentCommand({
  description: "Send copies of this thread's pending stack layers, unsealed proposals and dirty claimed files to another folder of this project, on any device, after the user approves; prints the transfer id that folder's `wb git transfer receive` takes. This thread's own arc is unchanged.",
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "transfer", "send"],
  usage: `wb git transfer send --to <host>[:<folder>] [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
  inputSchema: z.object({ to: requiredText, ...ConfirmBlockUntilUserAvailabilityField }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--to"], boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG] });
    return { to: flags.required("--to"), ...UserAvailability.cliInput(flags) };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git", {
      action: "transfer", operation: "send", cwd, to: input.to, threadId: requireCallerThreadId(callerThreadId), ...UserAvailability.body(input),
    });
  },
});

const transferList = defineWorkbenchAgentCommand({
  description: "List arc transfers other folders sent to this folder and not yet received or discarded.",
  effects: { readOnly: true },
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "transfer", "list"],
  usage: "wb git transfer list",
  inputSchema: z.object({}).strict(),
  parseCliArgs(args) {
    if (args.length) throw new Error("wb git transfer list takes no arguments.");
    return {};
  },
  buildRequest(_input, { cwd }) {
    return postWorkbenchAgentCommand("/api/git", { action: "transfer", operation: "list", cwd });
  },
});

function transferStep(operation: "receive" | "discard", description: string) {
  return defineWorkbenchAgentCommand({
    description,
    helpGroups: ["git"],
    mcpDeferred: true,
    mcpWorkdir: true,
    words: ["git", "transfer", operation],
    usage: `wb git transfer ${operation} <transfer-id>`,
    inputSchema: z.object({ transferId: requiredText }).strict(),
    parseCliArgs(args) {
      if (args.length !== 1) throw new Error(`wb git transfer ${operation} requires exactly one transfer id.`);
      return { transferId: args[0] };
    },
    buildRequest(input, { callerThreadId, cwd }) {
      return postWorkbenchAgentCommand("/api/git", {
        action: "transfer", operation, cwd, transferId: input.transferId, threadId: requireCallerThreadId(callerThreadId),
      });
    },
  });
}

const shellMode = z.enum(["peer", "local"]);

const mirrorStart = defineWorkbenchAgentCommand({
  description: "After the user approves, mirror this thread's claimed and sealed files, plus chosen ignored files or folders, into another folder of this project on another device, held there so that folder's threads cannot claim them; later claims join the mirror, and submodules' claimed files mirror into the same submodule there. `--clone <parent>` first copies the project into that parent folder on the host. Shell commands then run there by default.",
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "mirror", "start"],
  usage: `wb git mirror start --to <host>[:<folder>] [--clone <parent-folder>] [--ignored <path>]... [--shell peer|local] [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
  inputSchema: z.object({
    to: requiredText, clone: requiredText.optional(), ignored: z.array(requiredText).optional(), shell: shellMode.optional(),
    ...ConfirmBlockUntilUserAvailabilityField,
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      values: ["--to", "--clone", "--shell"], repeatable: ["--ignored"], boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG],
    });
    const shell = flags.optional("--shell");
    return {
      to: flags.required("--to"), clone: flags.optional("--clone") ?? undefined, ignored: flags.repeated("--ignored"),
      shell: shell === null ? undefined : shellMode.parse(shell), ...UserAvailability.cliInput(flags),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git", {
      action: "mirror", operation: "start", cwd, to: input.to, clone: input.clone ?? null, ignored: input.ignored ?? [],
      shell: input.shell ?? "peer", threadId: requireCallerThreadId(callerThreadId), ...UserAvailability.body(input),
    });
  },
});

function mirrorStep(operation: "status" | "stop", description: string) {
  return defineWorkbenchAgentCommand({
    description,
    ...operation === "status" ? { effects: { readOnly: true } } : {},
    helpGroups: ["git"],
    mcpDeferred: true,
    mcpWorkdir: true,
    words: ["git", "mirror", operation],
    usage: `wb git mirror ${operation}`,
    inputSchema: z.object({}).strict(),
    parseCliArgs(args) {
      if (args.length) throw new Error(`wb git mirror ${operation} takes no arguments.`);
      return {};
    },
    buildRequest(_input, { callerThreadId, cwd }) {
      return postWorkbenchAgentCommand("/api/git", { action: "mirror", operation, cwd, threadId: requireCallerThreadId(callerThreadId) });
    },
  });
}

const mirrorIgnored = defineWorkbenchAgentCommand({
  description: "Add or remove ignored files or folders this thread mirrors one way to its peer; removed ones stay there.",
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "mirror", "ignored"],
  usage: "wb git mirror ignored -- <add-path> -<remove-path>...",
  inputSchema: z.object({ add: z.array(requiredText).optional(), remove: z.array(requiredText).optional() }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths(args), { trailing: true });
    return {
      add: flags.trailing.filter(item => !item.startsWith("-")),
      remove: flags.trailing.filter(item => item.startsWith("-")).map(item => item.slice(1)).filter(Boolean),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git", {
      action: "mirror", operation: "ignored", cwd, add: input.add ?? [], remove: input.remove ?? [],
      threadId: requireCallerThreadId(callerThreadId),
    });
  },
});

const mirrorShell = defineWorkbenchAgentCommand({
  description: "Run this mirrored thread's shell commands on its peer (`peer`) or on this device (`local`).",
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "mirror", "shell"],
  usage: "wb git mirror shell peer|local",
  inputSchema: z.object({ shell: shellMode }).strict(),
  parseCliArgs(args) {
    if (args.length !== 1) throw new Error("wb git mirror shell takes exactly one of peer or local.");
    return { shell: shellMode.parse(args[0]) };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git", {
      action: "mirror", operation: "shell", cwd, shell: input.shell, threadId: requireCallerThreadId(callerThreadId),
    });
  },
});

const MIRROR_COMMANDS = [
  mirrorStart,
  mirrorStep("status", "Show this thread's mirror: peer folder and platform, where shell commands run, ignored roots, last sync and any problem."),
  mirrorIgnored,
  mirrorShell,
  mirrorStep("stop", "Stop mirroring: the peer drops this thread's hold and returns its copies of the mirrored files to its own HEAD; mirrored ignored files stay. Shell commands run here again."),
] as const;

function submoduleRequest(operation: string, callerThreadId: string | null, cwd: string, fields: Record<string, unknown>) {
  return postWorkbenchAgentCommand("/api/git", { action: "submodule", operation, cwd, threadId: requireCallerThreadId(callerThreadId), ...fields });
}

const submoduleAdd = defineWorkbenchAgentCommand({
  description: "Add a submodule at `path`, cloned from `url` or copied from another project's folder (`folder`, keeping its "
    + "project identity), and register it in `.gitmodules`; claim `.gitmodules` and `path` first, then propose both. A "
    + "folder copy carries every local branch (even unpushed ones open in other worktrees), tags, `origin` with its tracking "
    + "refs and the checked-out branch; never other remotes, stashes, worktrees, or uncommitted, untracked or ignored files. "
    + `\`patch\` makes it patch-mode, landing its changes as that file; \`floating\` stops recording its pin. ${ASKS_FIRST}`,
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "submodule", "add"],
  usage: `wb git submodule add (--url <url> | --folder <host>[:<folder>]) --path <path> [--patch <file>] [--floating] [--branch <branch-or-tag>] [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
  inputSchema: z.object({
    path: requiredText,
    url: requiredText.optional(),
    folder: requiredText.optional().describe("`<host>[:<folder>]`: a folder of another project, on this or another daemon; `<host>` is a device name, which a failed address lists."),
    patch: requiredText.optional(),
    floating: z.boolean().optional(),
    branch: requiredText.optional(),
    ...ConfirmBlockUntilUserAvailabilityField,
  }).strict().refine(input => Boolean(input.url) !== Boolean(input.folder), { message: "Name exactly one of url or folder." }),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      boolean: ["--floating", CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG], values: ["--url", "--folder", "--path", "--patch", "--branch"],
    });
    return {
      path: flags.required("--path"), url: flags.optional("--url") ?? undefined, folder: flags.optional("--folder") ?? undefined,
      patch: flags.optional("--patch") ?? undefined, floating: flags.has("--floating") || undefined,
      branch: flags.optional("--branch") ?? undefined, ...UserAvailability.cliInput(flags),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return submoduleRequest("add", callerThreadId, cwd, {
      path: input.path, url: input.url ?? null, folder: input.folder ?? null, patch: input.patch ?? null,
      floating: input.floating ?? false, branch: input.branch ?? null, ...UserAvailability.body(input),
    });
  },
});

const submoduleRemove = defineWorkbenchAgentCommand({
  description: "Remove a submodule's checkout, Git data and `.gitmodules` section, refused while it holds uncommitted, unpushed "
    + `or unrecorded commits or arc work; claim \`.gitmodules\` and \`path\` first, then propose both. ${ASKS_FIRST}`,
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "submodule", "remove"],
  usage: `wb git submodule remove --path <path> [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
  inputSchema: z.object({ path: requiredText, ...ConfirmBlockUntilUserAvailabilityField }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG], values: ["--path"] });
    return { path: flags.required("--path"), ...UserAvailability.cliInput(flags) };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return submoduleRequest("remove", callerThreadId, cwd, { path: input.path, ...UserAvailability.body(input) });
  },
});

const submoduleUpdate = defineWorkbenchAgentCommand({
  description: "Start moving a submodule's pin to `to` (a commit, branch or tag, fetched first) as this thread's integration "
    + "in that submodule: patch-mode ones carry their patch three-way, others replay their branch's local commits or "
    + "fast-forward a detached HEAD; continue with `wb git integrate` run there.",
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "submodule", "update"],
  usage: "wb git submodule update --path <path> --to <revision> [--carry-own]",
  inputSchema: z.object({ path: requiredText, to: requiredText, carryOwn: z.boolean().default(false) }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: ["--carry-own"], values: ["--path", "--to"] });
    return { path: flags.required("--path"), to: flags.required("--to"), carryOwn: flags.has("--carry-own") };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return submoduleRequest("update", callerThreadId, cwd, { path: input.path, to: input.to, carryOwn: input.carryOwn });
  },
});

const submoduleSync = defineWorkbenchAgentCommand({
  description: "Populate unpopulated submodules at the pins HEAD records, then move patch-mode ones onto the patch HEAD "
    + `records, at once unless commits replay; all submodules, or those under \`paths\`. Populating ${ASKS_FIRST.toLowerCase()}`,
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "submodule", "sync"],
  usage: `wb git submodule sync [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}] [-- <path>...]`,
  inputSchema: z.object({ paths: z.array(requiredText).default([]), ...ConfirmBlockUntilUserAvailabilityField }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths(args), {
      boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG], trailing: true,
    });
    return { paths: flags.trailing, ...UserAvailability.cliInput(flags) };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return submoduleRequest("sync", callerThreadId, cwd, { paths: input.paths, ...UserAvailability.body(input) });
  },
});

function worktreeRequest(operation: string, callerThreadId: string | null, cwd: string, fields: Record<string, unknown>) {
  return postWorkbenchAgentCommand("/api/git", { action: "worktree", operation, cwd, threadId: requireCallerThreadId(callerThreadId), ...fields });
}

const worktreeAdd = defineWorkbenchAgentCommand({
  description: "Open `branch`, or a new branch `newBranch` from `from` (default HEAD), in a new linked worktree of the "
    + "repository this runs in (a submodule's too) at `path`, default `.workbench/worktrees/<branch>`; a folder inside a "
    + `checkout is excluded there. It joins the folder list, and an arc root when inside a project. ${ASKS_FIRST}`,
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "worktree", "add"],
  usage: `wb git worktree add [--path <dest>] (--branch <existing> | --new-branch <name> [--from <revision>]) [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
  inputSchema: z.object({
    path: requiredText.optional(), branch: requiredText.optional(), newBranch: requiredText.optional(), from: requiredText.optional(),
    ...ConfirmBlockUntilUserAvailabilityField,
  }).strict()
    .refine(input => Boolean(input.branch) !== Boolean(input.newBranch), { message: "Name exactly one of branch or newBranch." })
    .refine(input => !input.from || Boolean(input.newBranch), { message: "from needs newBranch." }),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG], values: ["--path", "--branch", "--new-branch", "--from"],
    });
    return {
      path: flags.optional("--path") ?? undefined, branch: flags.optional("--branch") ?? undefined,
      newBranch: flags.optional("--new-branch") ?? undefined, from: flags.optional("--from") ?? undefined,
      ...UserAvailability.cliInput(flags),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return worktreeRequest("add", callerThreadId, cwd, {
      path: input.path ?? null, branch: input.newBranch ?? input.branch, create: Boolean(input.newBranch), from: input.from ?? null,
      ...UserAvailability.body(input),
    });
  },
});

const worktreeList = defineWorkbenchAgentCommand({
  description: "List the linked worktrees of the repository this runs in: path, branch or detached commit, and whether "
    + "each is dirty, locked or prunable.",
  effects: { readOnly: true },
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "worktree", "list"],
  usage: "wb git worktree list",
  inputSchema: z.object({}).strict(),
  parseCliArgs(args) {
    if (args.length) throw new Error("wb git worktree list takes no arguments.");
    return {};
  },
  buildRequest(_input, { callerThreadId, cwd }) {
    return worktreeRequest("list", callerThreadId, cwd, {});
  },
});

const worktreeRemove = defineWorkbenchAgentCommand({
  description: "Remove a linked worktree with its ignored files, keeping its branch; refused while it holds uncommitted "
    + `or untracked files, arc work or commits no branch holds, or while this runs inside it. ${ASKS_FIRST}`,
  helpGroups: ["git"],
  mcpDeferred: true,
  mcpWorkdir: true,
  words: ["git", "worktree", "remove"],
  usage: `wb git worktree remove --path <worktree> [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
  inputSchema: z.object({ path: requiredText, ...ConfirmBlockUntilUserAvailabilityField }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG], values: ["--path"] });
    return { path: flags.required("--path"), ...UserAvailability.cliInput(flags) };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return worktreeRequest("remove", callerThreadId, cwd, { path: input.path, ...UserAvailability.body(input) });
  },
});

export const WORKBENCH_GIT_COMMANDS = [
  selectionCommand("add"), selectionCommand("unstage"), commit, push, amend, thread, ...HISTORY_COMMANDS, integrateStart,
  integrateStep("view", "Show this thread's integration: progress, conflicted scratch files, and dirty files that would block apply."),
  integrateStep("resolve", "Read resolved scratch files back into the conflicted step and continue building the integration."),
  integrateStep("wait", "Wait until other threads' dirty claimed files no longer block applying this thread's integration."),
  integrateApply,
  integrateStep("end", "Discard this thread's integration session and its scratch files; the branch and worktree stay as they are."),
  transferSend, transferList,
  transferStep("receive", "Land a staged arc transfer as this thread's own stack layers, proposals (new ids) and dirty claimed files. Needs a thread with no arc work, this folder's HEAD equal to the sender's, and every carried path clean and unclaimed here; a refusal changes nothing."),
  transferStep("discard", "Delete a staged arc transfer without landing it."),
  ...MIRROR_COMMANDS,
  submoduleAdd, submoduleRemove, submoduleUpdate, submoduleSync,
  worktreeAdd, worktreeList, worktreeRemove,
] as const;
