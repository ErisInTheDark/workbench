/*
 * Exports:
 * - WORKBENCH_GIT_ARC_COMMANDS: typed planning, status, lifecycle, arc and dirt stash, inspection and proposal commands shared by CLI/MCP, plus the deferred build view tree and its held paths (as the caller, a named thread, the thread-less base view or, for held paths, a commit), the listing of threads' views, per-path claim checks for shell tools, edit sessions and stack history sessions.
 */
import path from "node:path";
import { z } from "workbench-shared/schema";
import { GitArcRejectionError, gitArcRejectionIssue } from "workbench-shared/workbench/git/git-arc-rejections";
import {
  GitArcClaimsSchema, GitArcRestackEditsSchema, GitArcViewIncludeSchema, type GitArcViewInclude, type GitCheckpointRequest,
} from "workbench-shared/workbench/git/checkpoint-contracts";
import { GitArcHistoryPlanSchema, GitArcHistoryStrategySchema } from "workbench-shared/workbench/git/git-arc-history";
import { GitArcEditOperationsSchema } from "workbench-shared/workbench/git/git-arc-edit-contracts";
import { GitArcStatusFullSchema } from "workbench-shared/workbench/git/git-arc-status";
import { GitArcDirtStashNameSchema } from "workbench-shared/workbench/git/git-arc-storage";
import { parseGitClaimArguments, parseGitClaimOperands } from "workbench-shared/workbench/git/git-claim-arguments";
import { WORKBENCH_GIT_PLAN_COMMANDS } from "./git-plan-command-definitions";
import { WORKBENCH_GIT_ARC_PROPOSAL_COMMANDS } from "./git-arc-proposal-commands";

import { preservePowerShellTrailingPaths, WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import {
  defineWorkbenchAgentCommand,
  postWorkbenchAgentCommand,
} from "./workbench-agent-command-definition";
import { readCwdJsonFile } from "./cwd-json-file";
import { readGitClaimPathFile } from "./git-claim-path-file";

const requiredText = z.string().trim().min(1);
const paths = z.array(requiredText);
const requiredPaths = paths.min(1);
const rootPathsSchema = z.object({ paths: requiredPaths, rootId: requiredText }).strict();
const memberRefSchema = z.object({ ref: requiredText, rootId: requiredText }).strict();
const claimsCommandSchema = GitArcClaimsSchema.extend({
  pathsFile: requiredText.optional().describe("JSON file relative to and inside the caller cwd, containing addPaths, removePaths, adoptPaths and roots."),
}).strict().superRefine((input, context) => {
  if (input.pathsFile && (input.addPaths.length || input.removePaths.length || input.adoptPaths.length || input.roots.length)) {
    context.addIssue({ code: "custom", message: "pathsFile cannot be combined with inline claim arrays." });
  }
});

function parseClaimsCommandArguments(args: readonly string[]) {
  const remaining: string[] = [];
  let pathsFile: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "--paths-file") {
      remaining.push(args[index]!);
      continue;
    }
    if (pathsFile !== undefined) throw new Error("--paths-file was supplied twice.");
    const value = args[++index];
    if (!value?.trim()) throw new Error("--paths-file requires a cwd-relative JSON file.");
    pathsFile = value;
  }
  const parsed = parseGitClaimArguments(remaining);
  return {
    addPaths: parsed.addPaths,
    removePaths: parsed.removePaths,
    adoptPaths: parsed.adoptPaths,
    inherit: true as const,
    roots: parsed.roots,
    ...(pathsFile ? { pathsFile } : {}),
  };
}

function requireCallerThreadId(callerThreadId: string | null) {
  if (!callerThreadId) throw new GitArcRejectionError({ reason: "missingManagedIdentity" }, "A managed Workbench thread identity is required.");
  return callerThreadId;
}

function baseBody(callerThreadId: string | null, cwd: string) {
  return { cwd, threadId: requireCallerThreadId(callerThreadId) };
}

const BASE_VIEW = "base";
const viewOption = requiredText.optional().describe(
  "Read this thread id's view, or `base`: every thread's claims held back at HEAD. Needs no caller; omit for the caller's own view.",
);
const includeOption = GitArcViewIncludeSchema.default("live");
const includeWithBaseView = (input: { include: GitArcViewInclude; view?: string | undefined }) => !(input.include !== "live" && input.view === BASE_VIEW);
const includeWithBaseViewMessage = "--include needs a thread's view; the base view holds every thread already.";
const includeFlag = (flags: WorkbenchAgentCommandFlags) => GitArcViewIncludeSchema.optional().parse(flags.optional("--include") ?? undefined);

/** Whose view a read asks for: the named thread's, the base view (no thread at all), or the caller's own. */
function viewBody(view: string | undefined, callerThreadId: string | null, cwd: string) {
  if (view === BASE_VIEW) return { cwd };
  return view ? { cwd, threadId: view } : baseBody(callerThreadId, cwd);
}

const start = defineWorkbenchAgentCommand({
  description: "Activate the caller's plan and claim its files after checking for changes.",
  helpGroups: ["git-arc"],
  words: ["git", "arc", "start"],
  usage: "wb git arc start [--ref <ref>]",
  inputSchema: z.object({ ref: requiredText.optional(), refs: z.array(memberRefSchema).default([]) }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--ref"] });
    return { ref: flags.optional("--ref") ?? undefined, refs: [] };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      action: "arcStart", ...(input.ref ? { checkpointCommit: input.ref } : {}),
      ...(input.refs.length ? { refs: input.refs } : {}), ...baseBody(callerThreadId, cwd),
    }, "git-arc-start");
  },
});

const wait = defineWorkbenchAgentCommand({
  description: "With proposalId, wait for that owned proposal or every currently pending proposal (`*`) to commit; otherwise wait until sibling claims clear, then start the inactive plan.",
  helpGroups: ["git-arc"],
  words: ["git", "arc", "wait"],
  usage: "wb git arc wait [--ref <ref> | --proposal <proposal-id|*>]",
  inputSchema: z.object({
    proposalId: requiredText.optional(),
    ref: requiredText.optional(),
    refs: z.array(memberRefSchema).default([]),
  }).strict().superRefine((input, context) => {
    if (input.proposalId && (input.ref || input.refs.length)) {
      context.addIssue(gitArcRejectionIssue(
        { reason: "invalidArguments", fields: ["proposalId", "ref", "refs"] },
        "proposalId cannot be combined with plan refs.",
      ));
    }
  }),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--proposal", "--ref"] });
    const proposalId = flags.optional("--proposal") ?? undefined;
    const ref = flags.optional("--ref") ?? undefined;
    if (proposalId && ref) {
      throw new GitArcRejectionError(
        { reason: "invalidArguments", fields: ["proposalId", "ref"] },
        "proposalId cannot be combined with plan refs.",
      );
    }
    return {
      proposalId,
      ref,
      refs: [],
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      action: "arcWait", ...(input.ref ? { checkpointCommit: input.ref } : {}),
      ...(input.proposalId ? { proposalId: input.proposalId } : {}),
      ...(input.refs.length ? { refs: input.refs } : {}), ...baseBody(callerThreadId, cwd),
    }, "git-arc-wait");
  },
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  mcpSteerInterruptible: true,
  mcpWaitsFor: input => input.proposalId ? "other" : "claims",
});

const continueArc = defineWorkbenchAgentCommand({
  description: "Continue an active arc or resume it after its proposal was committed.",
  helpGroups: ["git-arc"],
  words: ["git", "arc", "continue"],
  usage: "wb git arc continue [--ref <ref>]",
  inputSchema: z.object({ ref: requiredText.optional(), refs: z.array(memberRefSchema).default([]) }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--ref"] });
    return { ref: flags.optional("--ref") ?? undefined, refs: [] };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      action: "arcContinue", ...(input.ref ? { checkpointCommit: input.ref } : {}),
      ...(input.refs.length ? { refs: input.refs } : {}), ...baseBody(callerThreadId, cwd),
    }, "git-arc-continue");
  },
});

const editRoot = requiredText.optional().describe("Workspace root id; defaults to the caller's project root.");

function editRootFlag(args: string[], values: string[] = [], repeatable: string[] = []) {
  return new WorkbenchAgentCommandFlags(args, { repeatable, values: ["--root", ...values] });
}

const editStart = defineWorkbenchAgentCommand({
  description: "Preview an edit session of ordered imports from another checkout, then moves (with path reference rewrites) and regex replacements, reporting claim intersections and conflicts. Writes no files.",
  helpGroups: ["git-arc-edit"],
  mcpDeferred: true,
  words: ["git", "arc", "edit", "start"],
  usage: "wb git arc edit start (--operations-json <file> | --operations <json>) [--root <root>]",
  inputSchema: z.object({
    operations: GitArcEditOperationsSchema.optional(),
    operationsFile: requiredText.optional(),
    rootId: editRoot,
  }).strict().refine(input => (input.operations === undefined) !== (input.operationsFile === undefined), "Supply exactly one of --operations-json or --operations."),
  parseCliArgs(args) {
    const flags = editRootFlag(args, ["--operations", "--operations-json"]);
    const inline = flags.optional("--operations");
    let operations: z.input<typeof GitArcEditOperationsSchema> | undefined;
    if (inline !== null) {
      try {
        operations = JSON.parse(inline);
      } catch (error) {
        throw new Error(`--operations must be JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
    return { operations, operationsFile: flags.optional("--operations-json") ?? undefined, rootId: flags.optional("--root") ?? undefined };
  },
  async buildRequest(input, { callerThreadId, cwd }) {
    const operations = input.operations ?? await readCwdJsonFile(cwd, input.operationsFile!, GitArcEditOperationsSchema, "edit operations");
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      action: "arcEditStart", ...baseBody(callerThreadId, cwd), operations,
      ...(input.rootId ? { rootId: input.rootId } : {}),
    }, "git-arc-edit");
  },
});

const editView = defineWorkbenchAgentCommand({
  description: "Page through the edit session's changed files and line numbers, or diff selected files or lines.",
  effects: { idempotent: true, readOnly: true },
  helpGroups: ["git-arc-edit"],
  mcpDeferred: true,
  words: ["git", "arc", "edit", "view"],
  usage: "wb git arc edit view [--page <n>] [--diff <path>[:<line>]]... [--root <root>]",
  inputSchema: z.object({ diffs: paths.default([]), page: z.number().int().positive().default(1), rootId: editRoot }).strict(),
  parseCliArgs(args) {
    const flags = editRootFlag(args, ["--page"], ["--diff"]);
    return { diffs: flags.repeated("--diff"), page: flags.optionalNonNegativeInteger("--page") ?? 1, rootId: flags.optional("--root") ?? undefined };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      action: "arcEditView", ...baseBody(callerThreadId, cwd), diffs: input.diffs, page: input.page,
      ...(input.rootId ? { rootId: input.rootId } : {}),
    }, "git-arc-edit");
  },
});

function editStep(step: "apply" | "revert" | "end", description: string, effects: { destructive?: boolean } = {}) {
  const action = step === "apply" ? "arcEditApply" : step === "revert" ? "arcEditRevert" : "arcEditEnd";
  return defineWorkbenchAgentCommand({
    // Apply waits for sibling claims like git_arc_wait, but only while other threads hold its files; its own write never yields to a steer.
    ...(step === "apply" ? {
      mcpCodeModeEligible: true, mcpRuntimeDrainPolicy: "preserve-across-reload" as const,
      mcpSteerInterruptible: "while-waiting" as const, mcpWaitsFor: () => "claims" as const,
    } : {}),
    description,
    effects: { idempotent: false, ...effects },
    helpGroups: ["git-arc-edit"],
    mcpDeferred: true,
    words: ["git", "arc", "edit", step],
    usage: `wb git arc edit ${step} [--root <root>]`,
    inputSchema: z.object({ rootId: editRoot }).strict(),
    parseCliArgs(args) {
      return { rootId: editRootFlag(args).optional("--root") ?? undefined };
    },
    buildRequest(input, { callerThreadId, cwd }) {
      return postWorkbenchAgentCommand("/api/git-checkpoint", {
        action, ...baseBody(callerThreadId, cwd), ...(input.rootId ? { rootId: input.rootId } : {}),
      }, "git-arc-edit");
    },
  });
}

const editApply = editStep("apply", "Wait until no other thread claims a touched Git-visible file, then recompute, claim and write the session atomically.");
const editRevert = editStep("revert", "Undo the applied session while keeping later edits; text conflicts become editable markers.", { destructive: true });
const editEnd = editStep("end", "Keep the applied session's changes (or discard a preview) and drop the session.", { destructive: true });

const release = defineWorkbenchAgentCommand({
  description: "Release clean claims, disown all or selected dirty claims, or transfer selected live claims and/or saved stash atomically to an owned subagent without changing workspace content.",
  effects: { destructive: true },
  helpGroups: ["git-arc"],
  words: ["git", "arc", "release"],
  usage: "wb git arc release [--disown [-- <claim-path>...]] | wb git arc release --to-subagent <name> [--transfer-stash|--leave-stash] [--transfer-dirty|--keep-dirty] [-- <claim-path>...] | wb git arc release --to-subagent <name> --from-plan [--transfer-stash|--leave-stash] [--transfer-dirty|--keep-dirty] [-- <add-path> -<remove-path>...]",
  inputSchema: z.object({
    disown: z.boolean().default(false).describe("Release ownership of dirty claims without changing their workspace or Git content."),
    toSubagent: requiredText.optional().describe("Owned unsettled subagent receiving selected live claims."),
    paths: paths.default([]).describe("Selected live claims to transfer, or with disown to release; omit with disown to release every claim."),
    fromPlan: z.boolean().default(false).describe("Transfer every live claim the subagent's inactive plan covers, instead of listing paths."),
    addPaths: paths.default([]).describe("With fromPlan: widen the subagent's plan with these, transferring the claims they cover."),
    removePaths: paths.default([]).describe("With fromPlan: narrow the subagent's plan by these; their claims stay with the caller."),
    transferStash: z.boolean().optional().describe("Required when saved stash exists: true transfers it; false leaves it."),
    transferDirty: z.boolean().optional()
      .describe("Required when selected claims hold your changed files: true hands them over as the child's work; false keeps them and moves the rest."),
  }).strict().superRefine((input, context) => {
    if (input.toSubagent && ((!input.paths.length && !input.fromPlan && input.transferStash !== true) || input.disown)
      || !input.toSubagent && (input.paths.length && !input.disown || input.transferStash !== undefined || input.transferDirty !== undefined)) {
      context.addIssue({ code: "custom", message: "A subagent transfer requires paths, fromPlan or transferStash: true and cannot use disown; disown accepts paths; ordinary release accepts neither." });
    }
    if (input.fromPlan ? !input.toSubagent || input.paths.length : input.addPaths.length || input.removePaths.length) {
      context.addIssue({ code: "custom", message: "fromPlan requires toSubagent and replaces paths; addPaths and removePaths require fromPlan." });
    }
  }),
  parseCliArgs(args) {
    const boolean = ["--disown", "--from-plan", "--leave-stash", "--transfer-stash", "--transfer-dirty", "--keep-dirty"];
    const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths(args, {
      boolean, values: ["--to-subagent"],
    }), { boolean, trailing: true, values: ["--to-subagent"] });
    if (flags.has("--leave-stash") && flags.has("--transfer-stash")) throw new Error("Choose either --leave-stash or --transfer-stash.");
    if (flags.has("--keep-dirty") && flags.has("--transfer-dirty")) throw new Error("Choose either --keep-dirty or --transfer-dirty.");
    const fromPlan = flags.has("--from-plan");
    const edit = fromPlan ? parseGitClaimOperands(flags.trailing) : null;
    if (edit?.adoptPaths.length) throw new Error("--from-plan accepts add and -remove paths, not *adopt paths.");
    return {
      disown: flags.has("--disown"), toSubagent: flags.optional("--to-subagent") ?? undefined,
      ...(edit ? { addPaths: edit.addPaths, fromPlan, paths: [], removePaths: edit.removePaths } : { paths: flags.trailing }),
      ...(flags.has("--leave-stash") ? { transferStash: false } : flags.has("--transfer-stash") ? { transferStash: true } : {}),
      ...(flags.has("--keep-dirty") ? { transferDirty: false } : flags.has("--transfer-dirty") ? { transferDirty: true } : {}),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      ...(input.toSubagent
        ? {
          action: "arcTransferClaims" as const,
          destination: { kind: "subagent" as const, name: input.toSubagent },
          paths: input.paths,
          ...(input.fromPlan ? { fromPlan: { addPaths: input.addPaths, removePaths: input.removePaths } } : {}),
          ...(input.transferStash === undefined ? {} : { transferStash: input.transferStash }),
          ...(input.transferDirty === undefined ? {} : { transferDirty: input.transferDirty }),
        }
        : { action: "arcRelease" as const }),
      ...baseBody(callerThreadId, cwd),
      ...(!input.toSubagent ? { disown: input.disown, ...(input.paths.length ? { paths: input.paths } : {}) } : {}),
    }, "git-arc-release");
  },
});

function inspectionCommand(action: "compare" | "diff") {
  const valueFlags = action === "diff" ? ["--ref", "--page", "--thread"] : ["--ref"];
  return defineWorkbenchAgentCommand({
    description: action === "compare"
      ? "Show per-file change counts for an arc's claimed set or selected paths."
      : "Show unified diff content for the caller's or another Workbench thread's claimed set or selected paths.",
    effects: { idempotent: true, readOnly: true },
    helpGroups: ["git-arc"],
    mcpCodeModeEligible: true,
    words: ["git", "arc", action],
    usage: `wb git arc ${action}${action === "diff" ? " [--thread <id>]" : ""} [--ref <arc-sha|proposal-id>]${action === "diff" ? " [--page <page>]" : ""} [-- <path> [<path>...]]`,
    inputSchema: z.object({
      ...(action === "diff" ? { page: z.number().int().positive().optional() } : {}),
      paths: paths.default([]),
      ref: requiredText.optional().describe("An arc SHA or proposal ID owned by the selected or caller thread."),
      refs: z.array(memberRefSchema).default([]),
      roots: z.array(rootPathsSchema).default([]),
      ...(action === "diff" ? {
        threadId: requiredText.optional().describe("Workbench thread to inspect; omit for the caller."),
      } : {}),
    }).strict().superRefine((input, context) => {
      if (
        action === "diff"
        && "page" in input
        && input.page !== undefined && input.page !== 1
        && (input.paths.length || input.roots.some(({ paths: rootPaths }) => rootPaths.length > 0))
      ) {
        context.addIssue(gitArcRejectionIssue({ reason: "selectedPathPaging" }, "Selected paths return one complete diff. Only page 1 is valid."));
      }
    }),
    parseCliArgs(args) {
      const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths(args, { values: valueFlags }), { trailing: true, values: valueFlags });
      const page = action === "diff" ? flags.optionalNonNegativeInteger("--page") : null;
      return {
        ...(page !== null ? { page } : {}),
        paths: flags.trailing,
        ref: flags.optional("--ref") ?? undefined,
        refs: [],
        roots: [],
        ...(action === "diff" ? { threadId: flags.optional("--thread") ?? undefined } : {}),
      };
    },
    buildRequest(input, { callerThreadId, cwd }) {
      return postWorkbenchAgentCommand("/api/git-checkpoint", {
        action, ...baseBody(callerThreadId, cwd),
        ...("page" in input && typeof input.page === "number" ? { page: input.page } : {}),
        ...(input.ref ? { ref: input.ref } : {}),
        ...(input.paths.length ? { paths: input.paths } : {}),
        ...(input.refs.length ? { refs: input.refs } : {}),
        ...(input.roots.length ? { roots: input.roots } : {}),
        ...("threadId" in input && typeof input.threadId === "string" ? { targetThreadId: input.threadId } : {}),
      }, action === "compare" ? "git-arc-compare" : "git-arc-diff");
    },
  });
}

const rescind = defineWorkbenchAgentCommand({
  description: "Rescind one pending proposal without changing the arc.",
  helpGroups: ["git-arc"],
  words: ["git", "arc", "rescind"],
  usage: "wb git arc rescind --proposal <proposal-id>",
  inputSchema: z.object({ proposalId: requiredText }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--proposal"] });
    return { proposalId: flags.required("--proposal") };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      action: "proposalRescind", ...baseBody(callerThreadId, cwd), proposalId: input.proposalId,
    }, "git-arc-propose");
  },
});

const restore = defineWorkbenchAgentCommand({
  description: "Restore selected paths, or an arc's full snapshot after explicit confirmation. Ref `process-documents` or `process-documents~N` restores selected process documents from their backups in any mode. Files are written as Git checks them out, so line endings follow the repository's settings; compare, not file bytes, proves a match.",
  effects: { destructive: true },
  helpGroups: ["git-arc"],
  words: ["git", "arc", "restore"],
  usage: "wb git arc restore (--ref <ref> --confirm | [--ref <ref>] -- <path> [<path>...])",
  inputSchema: z.object({
    confirmRestore: z.boolean().default(false), paths: paths.default([]),
    ref: requiredText.optional().describe("Omit with paths for the active arc baseline, sealed layers included. Proposal ID: that proposal's version of files it changed. Arc SHA: that historical snapshot."),
    refs: z.array(memberRefSchema).default([]), roots: z.array(rootPathsSchema).default([]),
  }).strict().refine(({ confirmRestore, paths: selectedPaths, roots }) => confirmRestore || selectedPaths.length > 0 || roots.length > 0, { message: "Full arc restore requires confirmRestore; otherwise provide paths." }),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths(args, { boolean: ["--confirm"], values: ["--ref"] }), {
      boolean: ["--confirm"], trailing: true, values: ["--ref"],
    });
    const confirmRestore = flags.has("--confirm");
    return { confirmRestore, paths: flags.trailing, ref: confirmRestore ? flags.required("--ref") : flags.optional("--ref") ?? undefined, refs: [], roots: [] };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      action: "restore", ...(input.ref ? { checkpointCommit: input.ref } : {}),
      ...(input.confirmRestore ? { confirmRestore: true } : {}),
      ...baseBody(callerThreadId, cwd),
      ...(input.paths.length ? { paths: input.paths } : {}),
      ...(input.refs.length ? { refs: input.refs } : {}),
      ...(input.roots.length ? { roots: input.roots } : {}),
    }, "git-arc-restore");
  },
});

const claims = defineWorkbenchAgentCommand({
  description: "Edit active claims atomically, including continuation checks. Inheritance is required. Adopt only intentional dirty unclaimed work.",
  helpGroups: ["git-arc"], words: ["git", "arc", "claims"],
  usage: "wb git arc claims --inherit [--paths-file <cwd-json> | -- <add-path> -<remove-path> '*<adopt-path>'...]",
  inputSchema: claimsCommandSchema,
  parseCliArgs: parseClaimsCommandArguments,
  async buildRequest(input, { callerThreadId, cwd }) {
    const { pathsFile, ...inline } = input;
    const changes = pathsFile ? await readGitClaimPathFile(cwd, pathsFile) : inline;
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      ...baseBody(callerThreadId, cwd), action: "arcClaims", ...changes, inherit: true,
    }, "git-arc-claims");
  },
});

const adopt = defineWorkbenchAgentCommand({
  description: "Adopt selected live claims, or omit paths to move all live claims and pending sealed layers. Whole adoption invalidates and reports unsealed proposals. Thread IDs require explicit user instruction; names select an owned unsettled unlocked child.",
  helpGroups: ["git-arc"],
  words: ["git", "arc", "adopt"],
  usage: "wb git arc adopt (--thread <id> | --name <name>) [--transfer-stash|--leave-stash|--discard-stash] [--release-to-subagent <name>] [-- <claim-path>...]",
  inputSchema: z.object({
    threadId: requiredText.optional(),
    name: requiredText.optional(),
    paths: paths.default([]).describe("Move only these live claims without inheriting the stack. Any file covered by a source pending proposal rejects the whole selection."),
    releaseToSubagent: requiredText.optional().describe("Owned unsettled subagent receiving the selected claims instead of the caller."),
    transferStash: z.boolean().optional().describe("Required when saved stash exists, unless discarding: true transfers it; false leaves it."),
    discardStash: z.literal(true).optional().describe("Delete the source's saved stash instead of moving or leaving it."),
  }).strict()
    .refine(input => Boolean(input.threadId) !== Boolean(input.name), "Supply exactly one threadId or name source.")
    .refine(input => !input.discardStash || input.transferStash === undefined, "Choose either discardStash or transferStash.")
    .refine(input => !input.releaseToSubagent || input.paths.length > 0 && input.releaseToSubagent !== input.name,
      "releaseToSubagent requires paths and a different subagent than the source."),
  parseCliArgs(args) {
    const values = ["--thread", "--name", "--release-to-subagent"];
    const booleans = ["--leave-stash", "--transfer-stash", "--discard-stash"];
    const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths(args, { boolean: booleans, values }), {
      boolean: booleans, trailing: true, values,
    });
    if (booleans.filter(flag => flags.has(flag)).length > 1) {
      throw new Error("Choose one of --transfer-stash, --leave-stash or --discard-stash.");
    }
    return {
      threadId: flags.optional("--thread") ?? undefined, name: flags.optional("--name") ?? undefined,
      paths: flags.trailing, releaseToSubagent: flags.optional("--release-to-subagent") ?? undefined,
      ...(flags.has("--leave-stash") ? { transferStash: false } : flags.has("--transfer-stash") ? { transferStash: true } : {}),
      ...(flags.has("--discard-stash") ? { discardStash: true as const } : {}),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      ...baseBody(callerThreadId, cwd), action: "arcAdoptSource",
      source: input.name ? { kind: "subagent", name: input.name } : { kind: "thread", threadId: input.threadId! },
      ...(input.paths.length ? { paths: input.paths } : {}),
      ...(input.releaseToSubagent ? { releaseToSubagent: { kind: "subagent" as const, name: input.releaseToSubagent } } : {}),
      ...(input.transferStash === undefined ? {} : { transferStash: input.transferStash }),
      ...(input.discardStash ? { discardStash: true } : {}),
    }, "git-arc-adopt");
  },
});

function stashArcCommand(action: "arcStash" | "arcUnstash", word: "stash" | "unstash") {
  return defineWorkbenchAgentCommand({
    description: word === "stash"
      ? "Pause the caller's complete active arc, preserving its changes while releasing every claim."
      : "Resume the caller's complete stashed arc, reacquiring every claim before restoring its changes.",
    effects: { destructive: true },
    helpGroups: ["git-arc"],
    words: ["git", word, "arc"],
    usage: `wb git ${word} arc`,
    inputSchema: z.object({}).strict(),
    parseCliArgs(args) {
      if (args.length) throw new Error(`Git ${word} arc accepts no paths or flags.`);
      return {};
    },
    buildRequest(_input, { callerThreadId, cwd }) {
      return postWorkbenchAgentCommand("/api/git-checkpoint", {
        action,
        ...baseBody(callerThreadId, cwd),
      }, `git-arc-${word}`);
    },
  });
}

const stashArc = stashArcCommand("arcStash", "stash");
const unstashArc = stashArcCommand("arcUnstash", "unstash");

const dirtStashName = GitArcDirtStashNameSchema.describe("Name unique among the caller's dirt stashes.");

const stashDirt = defineWorkbenchAgentCommand({
  description: "Save selected claimed files' changes as a named dirt stash and reset those files to the arc baseline; claims stay, and the stash itself holds none.",
  effects: { destructive: true },
  helpGroups: ["git-arc"],
  words: ["git", "stash", "dirt"],
  usage: "wb git stash dirt --name <name> -- <path>...",
  inputSchema: z.object({ name: dirtStashName, paths: requiredPaths }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths(args, { values: ["--name"] }), {
      trailing: true, values: ["--name"],
    });
    return { name: flags.required("--name"), paths: flags.trailing };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      ...baseBody(callerThreadId, cwd), action: "arcStashDirt", name: input.name, paths: input.paths,
    }, "git-arc-stash-dirt");
  },
});

const unstashDirt = defineWorkbenchAgentCommand({
  description: "Three-way merge a named dirt stash back onto the files' current content, claiming its files no other thread holds and leaving text conflicts as markers, or with discard drop it without touching files.",
  effects: { destructive: true },
  helpGroups: ["git-arc"],
  words: ["git", "unstash", "dirt"],
  usage: "wb git unstash dirt --name <name> [--discard]",
  inputSchema: z.object({
    name: dirtStashName,
    discard: z.boolean().default(false).describe("Drop the stash instead of restoring it."),
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: ["--discard"], values: ["--name"] });
    return { discard: flags.has("--discard"), name: flags.required("--name") };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      ...baseBody(callerThreadId, cwd), action: "arcUnstashDirt", discard: input.discard, name: input.name,
    }, "git-arc-unstash-dirt");
  },
});

const stack = defineWorkbenchAgentCommand({
  description: "Seal all pending unsealed proposals as one titled stack layer; their result becomes the arc baseline while claims stay.",
  helpGroups: ["git-arc"],
  words: ["git", "arc", "stack"],
  usage: "wb git arc stack --title <title>",
  inputSchema: z.object({ title: requiredText.describe("Commit-message-style layer title; no description.") }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--title"], leadingDashValues: ["--title"] });
    return { title: flags.required("--title") };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      action: "arcStack", ...baseBody(callerThreadId, cwd), title: input.title,
    }, "git-arc-stack");
  },
});

const unstack = defineWorkbenchAgentCommand({
  description: "Reopen the caller's top stack layer when nothing builds on it, returning its proposals to ordinary pending proposals.",
  helpGroups: ["git-arc"],
  words: ["git", "arc", "unstack"],
  usage: "wb git arc unstack",
  inputSchema: z.object({}).strict(),
  parseCliArgs(args) {
    if (args.length) throw new Error("Git arc unstack accepts no paths or flags.");
    return {};
  },
  buildRequest(_input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      action: "arcUnstack", ...baseBody(callerThreadId, cwd),
    }, "git-arc-unstack");
  },
});

function splitPair(flag: string, value: string) {
  const separator = value.indexOf("=");
  if (separator <= 0 || separator === value.length - 1) throw new Error(`${flag} takes <proposal-id>=<value>.`);
  return [value.slice(0, separator), value.slice(separator + 1)] as const;
}

const restackEditsFileSchema = GitArcRestackEditsSchema.pick({ drop: true, fold: true, strip: true }).strict();

const restack = defineWorkbenchAgentCommand({
  description: "Atomically drop pending proposals, strip paths from them, or fold one into another anywhere in the caller's own stack, rebasing later proposals by merge; the worktree is untouched and dropped or stripped paths return to active claims. Folds alone never change the stacked files.",
  helpGroups: ["git-arc"],
  words: ["git", "arc", "restack"],
  usage: "wb git arc restack [--edits-file <cwd-json> | [--drop <proposal-id>]... [--strip <proposal-id>=<path>]... [--fold <proposal-id>=<into-proposal-id>]...] [--partial] [--dry-run]",
  inputSchema: GitArcRestackEditsSchema.extend({
    drop: GitArcRestackEditsSchema.shape.drop.describe("Proposals to remove; they become rescinded."),
    dryRun: GitArcRestackEditsSchema.shape.dryRun.describe("Report the outcomes without changing anything; new ids it reports are placeholders."),
    editsFile: requiredText.optional().describe("JSON file relative to and inside the caller cwd, containing drop, strip and fold; replaces those inline arrays."),
    fold: GitArcRestackEditsSchema.shape.fold.describe("Merge each proposal's changes into `into`, in any layer of the own stack."),
    partial: GitArcRestackEditsSchema.shape.partial.describe(
      "Folds move what merges cleanly instead of rejecting; files (or, folding down, hunks) that conflict stay at the source as a residual proposal, reported as split or unmoved.",
    ),
    strip: GitArcRestackEditsSchema.shape.strip.describe("Path prefixes whose changes leave the proposal."),
  }).strict().superRefine(({ drop, editsFile, fold, strip }, context) => {
    const inline = drop.length + fold.length + strip.length > 0;
    if (editsFile && inline) context.addIssue({ code: "custom", message: "editsFile cannot be combined with inline drop, strip or fold." });
    if (!editsFile && !inline) context.addIssue({ code: "custom", message: "Supply editsFile or at least one drop, strip or fold." });
  }),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      boolean: ["--dry-run", "--partial"], repeatable: ["--drop", "--fold", "--strip"], values: ["--edits-file"],
    });
    const strip = new Map<string, string[]>();
    for (const value of flags.repeated("--strip")) {
      const [proposalId, stripPath] = splitPair("--strip", value);
      strip.set(proposalId, [...strip.get(proposalId) ?? [], stripPath]);
    }
    return {
      drop: flags.repeated("--drop"),
      dryRun: flags.has("--dry-run"),
      editsFile: flags.optional("--edits-file") ?? undefined,
      fold: flags.repeated("--fold").map(value => {
        const [proposalId, into] = splitPair("--fold", value);
        return { into, proposalId };
      }),
      partial: flags.has("--partial"),
      strip: [...strip].map(([proposalId, stripPaths]) => ({ paths: stripPaths, proposalId })),
    };
  },
  async buildRequest(input, { callerThreadId, cwd }) {
    const { drop, fold, strip } = input.editsFile ? await readCwdJsonFile(cwd, input.editsFile, restackEditsFileSchema, "restack edits") : input;
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      action: "arcRestack", ...baseBody(callerThreadId, cwd),
      drop, dryRun: input.dryRun, fold, partial: input.partial, strip,
    }, "git-arc-restack");
  },
});

type HistoryOperation = Extract<GitCheckpointRequest, { action: "arcHistory" }>["operation"];
const rootOption = { rootId: requiredText.optional().describe("Workspace root whose repository's stack the session rewrites; the caller's by default.") };

/** Every operation answers a history report but `diff`, which answers a unified diff. */
function historyRequest(operation: HistoryOperation, callerThreadId: string | null, cwd: string, fields: Record<string, unknown> = {}) {
  return postWorkbenchAgentCommand("/api/git-checkpoint", { action: "arcHistory", operation, ...baseBody(callerThreadId, cwd), ...fields },
    operation === "diff" ? "native" : "git-arc-history");
}

function historyRoot(flags: WorkbenchAgentCommandFlags) {
  const rootId = flags.optional("--root");
  return rootId ? { rootId } : {};
}

const historyStart = defineWorkbenchAgentCommand({
  description: "Start a stack history session: rebuild the caller's own sealed stack in memory into the shape a plan file names (layers of proposals from listed sources, path partitions from the old top, \"rest\"; drops, pinned proposals, a conflict strategy), pausing on conflicts in scratch files. A source may also be one of the caller's superseded or rescinded proposals, which brings its own change back under a new id. Planned proposals that rebuild empty refuse apply. Without a plan the current shape is kept, so one spot can be reworked. Nothing lands before apply; the worktree is never touched.",
  helpGroups: ["git-arc"],
  mcpDeferred: true,
  words: ["git", "arc", "history", "start"],
  usage: "wb git arc history start [--plan-file <cwd-json>] [--from <proposal-id>] [--root <root>]",
  inputSchema: z.object({
    planFile: requiredText.optional().describe("JSON plan file relative to and inside the caller cwd."),
    from: requiredText.optional().describe("Lowest proposal to rewrite from when there is no plan; its layer and everything above join."),
    ...rootOption,
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--plan-file", "--from", "--root"] });
    return { planFile: flags.optional("--plan-file") ?? undefined, from: flags.optional("--from") ?? undefined, ...historyRoot(flags) };
  },
  async buildRequest(input, { callerThreadId, cwd }) {
    const plan = input.planFile ? await readCwdJsonFile(cwd, input.planFile, GitArcHistoryPlanSchema, "stack history plan") : undefined;
    return historyRequest("start", callerThreadId, cwd, { ...plan ? { plan } : {}, ...input.from ? { from: input.from } : {}, ...input.rootId ? { rootId: input.rootId } : {} });
  },
});

const historyStrategyFlags = ["--pause", "--defer", "--defer-whole", "--hoist", "--hoist-whole"] as const;

const historyResolve = defineWorkbenchAgentCommand({
  description: "Continue the paused stack history session: read resolved scratch files back (they must hold no conflict markers), or settle paused files by strategy (--defer carries overlapping hunks to the last proposal touching the file, --hoist to the first; the -whole forms move the file's whole change), remembering every hand resolution. --forget drops a remembered resolution that was wrong.",
  helpGroups: ["git-arc"],
  mcpDeferred: true,
  words: ["git", "arc", "history", "resolve"],
  usage: "wb git arc history resolve [--defer|--defer-whole|--hoist|--hoist-whole|--pause <file>]... [--forget <file>]... [--root <root>]",
  inputSchema: z.object({
    strategies: z.array(z.object({ path: requiredText, strategy: GitArcHistoryStrategySchema }).strict()).default([]),
    forget: paths.default([]),
    ...rootOption,
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { repeatable: [...historyStrategyFlags, "--forget"], values: ["--root"] });
    return {
      strategies: historyStrategyFlags.flatMap(flag => flags.repeated(flag).map(file => ({ path: file, strategy: GitArcHistoryStrategySchema.parse(flag.slice(2)) }))),
      forget: flags.repeated("--forget"),
      ...historyRoot(flags),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return historyRequest("resolve", callerThreadId, cwd, { strategies: input.strategies, forget: input.forget, ...input.rootId ? { rootId: input.rootId } : {} });
  },
});

const historyRewind = defineWorkbenchAgentCommand({
  description: "Walk the stack history session back: drop the numbered step and every later one, and hold before it so a replan, strategy or forgotten resolution can change course. Earlier steps stay exactly as built.",
  helpGroups: ["git-arc"],
  mcpDeferred: true,
  words: ["git", "arc", "history", "rewind"],
  usage: "wb git arc history rewind <step> [--root <root>]",
  inputSchema: z.object({ step: z.number().int().positive(), ...rootOption }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { trailing: true, values: ["--root"] });
    if (flags.trailing.length !== 1 || !/^\d+$/u.test(flags.trailing[0]!)) throw new Error("wb git arc history rewind takes one step number.");
    return { step: Number(flags.trailing[0]), ...historyRoot(flags) };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return historyRequest("rewind", callerThreadId, cwd, { step: input.step, ...input.rootId ? { rootId: input.rootId } : {} });
  },
});

const historyReplan = defineWorkbenchAgentCommand({
  description: "Swap the stack history session's plan for another plan file, reusing every built step whose inputs are unchanged and every remembered resolution, so only new merges pause.",
  helpGroups: ["git-arc"],
  mcpDeferred: true,
  words: ["git", "arc", "history", "replan"],
  usage: "wb git arc history replan --plan-file <cwd-json> [--root <root>]",
  inputSchema: z.object({ planFile: requiredText.describe("JSON plan file relative to and inside the caller cwd."), ...rootOption }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--plan-file", "--root"] });
    return { planFile: flags.required("--plan-file"), ...historyRoot(flags) };
  },
  async buildRequest(input, { callerThreadId, cwd }) {
    const plan = await readCwdJsonFile(cwd, input.planFile, GitArcHistoryPlanSchema, "stack history plan");
    return historyRequest("replan", callerThreadId, cwd, { plan, ...input.rootId ? { rootId: input.rootId } : {} });
  },
});

const historyDiff = defineWorkbenchAgentCommand({
  description: "Show one rebuilt proposal of a finished stack history session as a unified diff against its layer's base, with the hunks it carries or absorbs and the resolutions it reused.",
  effects: { readOnly: true, idempotent: true },
  helpGroups: ["git-arc"],
  mcpDeferred: true,
  words: ["git", "arc", "history", "diff"],
  usage: "wb git arc history diff <number-or-title> [--root <root>]",
  inputSchema: z.object({ proposal: requiredText, ...rootOption }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { trailing: true, values: ["--root"] });
    if (flags.trailing.length !== 1) throw new Error("wb git arc history diff takes one proposal number or title.");
    return { proposal: flags.trailing[0]!, ...historyRoot(flags) };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return historyRequest("diff", callerThreadId, cwd, { proposal: input.proposal, ...input.rootId ? { rootId: input.rootId } : {} });
  },
});

function historyStep(operation: "view" | "apply" | "undo" | "end", description: string) {
  return defineWorkbenchAgentCommand({
    description,
    ...(operation === "view" ? { effects: { readOnly: true, idempotent: true } } : {}),
    helpGroups: ["git-arc"],
    mcpDeferred: true,
    words: ["git", "arc", "history", operation],
    usage: `wb git arc history ${operation} [--root <root>]`,
    inputSchema: z.object(rootOption).strict(),
    parseCliArgs(args) {
      return historyRoot(new WorkbenchAgentCommandFlags(args, { values: ["--root"] }));
    },
    buildRequest(input, { callerThreadId, cwd }) {
      return historyRequest(operation, callerThreadId, cwd, input.rootId ? { rootId: input.rootId } : {});
    },
  });
}

const HISTORY_COMMANDS = [
  historyStart,
  historyStep("view", "Show the stack history session: steps done, the paused step's scratch files, and once finished the rebuilt layers with totals, carried hunks, reused resolutions, the top tree check and anything apply would refuse."),
  historyResolve,
  historyRewind,
  historyReplan,
  historyDiff,
  historyStep("apply", "Land the finished stack history session in one ref transaction, like restack: refused when the stack moved since start, the rebuilt top differs anywhere a dropped proposal does not explain, or another thread holds a changed file. Records an undo point."),
  historyStep("undo", "Put the stack back exactly as it was before the last stack history apply; refused once the caller or a thread the apply moved changed anything since."),
  historyStep("end", "Discard the stack history session and its scratch files; the stack stays as it is."),
] as const;

const status = defineWorkbenchAgentCommand({
  description: "Read compact proposals, active unproposed-dirty/clean claims and unclaimed dirt for the caller or another Workbench thread. Use --full=baseline to list pending sealed-proposal guards. On follow-ups use status before rereading; lost claims include changes since their exact loss boundary.",
  effects: { readOnly: true, idempotent: true },
  helpGroups: ["git-arc"],
  words: ["git", "arc", "status"],
  usage: "wb git arc status [--thread <id>] [--full=dirty,clean,unclaimed-dirt,baseline,layers]",
  inputSchema: z.object({
    full: z.array(GitArcStatusFullSchema).default([]).describe("Groups to expand; baseline also includes pending sealed-proposal guards."),
    threadId: requiredText.optional().describe("Workbench thread to inspect; omit for the caller."),
  }).strict(),
  parseCliArgs(args) {
    const normalized = args.flatMap(arg => arg.startsWith("--full=") ? ["--full", arg.slice(7)] : [arg]);
    const flags = new WorkbenchAgentCommandFlags(normalized, { values: ["--full", "--thread"] });
    const value = flags.optional("--full");
    return {
      full: value === null ? [] : value.split(",").map(part => GitArcStatusFullSchema.parse(part)),
      threadId: flags.optional("--thread") ?? undefined,
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      ...baseBody(callerThreadId, cwd), action: "arcStatus", full: input.full,
      ...(input.threadId ? { targetThreadId: input.threadId } : {}),
    }, "git-arc-status");
  },
});

const tree = defineWorkbenchAgentCommand({
  description: "Print JSON with a Git tree of the worktree as the caller builds it: other live threads' claimed paths at HEAD plus the sealed layers the caller builds on. --include picks the caller's own work: live (default) reads it from disk; proposed holds its claims at those layers plus its unsealed pending proposals as they left them, the work it has up for review; sealed holds them at its top sealed layer apart from unclaimed dirt, the view for gates. --into mirrors the view's paths (all when none) into a gitignored directory inside the repository, rewriting only changed files and removing files it previously mirrored that left the view; files it didn't write are never touched.",
  effects: { idempotent: true },
  forTools: true,
  helpGroups: ["git-arc"],
  mcpDeferred: true,
  words: ["git", "arc", "tree"],
  usage: "wb git arc tree [--view <thread-id|base>] [--include <live|proposed|sealed>] [--into <ignored-dir>] [-- <path>...]",
  inputSchema: z.object({ include: includeOption, into: requiredText.optional(), paths: paths.default([]), view: viewOption }).strict()
    .refine(input => input.into || !input.paths.length, "Paths select what --into mirrors; supply --into with them.")
    .refine(includeWithBaseView, includeWithBaseViewMessage),
  parseCliArgs(args) {
    const values = ["--include", "--into", "--view"];
    const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths(args, { values }), { trailing: true, values });
    return { include: includeFlag(flags), into: flags.optional("--into") ?? undefined, paths: flags.trailing, view: flags.optional("--view") ?? undefined };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", {
      action: "arcTree", ...viewBody(input.view, callerThreadId, cwd), ...input.view === BASE_VIEW ? {} : { include: input.include },
      // The caller's cwd anchors a relative mirror; the daemon resolves requests from the project root.
      ...(input.into ? { into: path.resolve(cwd, input.into) } : {}),
      paths: input.paths,
    }, "json");
  },
});

const held = defineWorkbenchAgentCommand({
  description: "Print JSON with the paths `wb git arc tree` holds (other live threads' claimed files, clean ones included) and a baseline tree whose bytes at those paths match the caller's view, without composing the view. --contents adds `contents`: each held path's bytes as a checkout writes them (base64), null when absent in the view. --include picks the caller's own work as `tree` does. --ref instead holds every path where the worktree differs from that commit, at that commit, as one null-owner entry of the cwd's repository; it needs no caller.",
  effects: { idempotent: true },
  forTools: true,
  helpGroups: ["git-arc"],
  mcpDeferred: true,
  words: ["git", "arc", "held"],
  usage: "wb git arc held [--view <thread-id|base> | --ref <commit-ish>] [--include <live|proposed|sealed>] [--contents]",
  inputSchema: z.object({
    contents: z.boolean().default(false), include: includeOption, ref: requiredText.optional(), view: viewOption,
  }).strict()
    .refine(includeWithBaseView, includeWithBaseViewMessage)
    .refine(input => input.ref === undefined || (!input.view && input.include === "live"), "--ref reads a commit, not a thread's view; it takes no --view or --include."),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: ["--contents"], values: ["--include", "--ref", "--view"] });
    return {
      contents: flags.has("--contents"), include: includeFlag(flags),
      ref: flags.optional("--ref") ?? undefined, view: flags.optional("--view") ?? undefined,
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    // Contents run to megabytes of base64 read by tools, so they stream through as sent instead of being collected and re-indented.
    const view: Record<string, string | boolean> = input.ref !== undefined
      ? { cwd, ref: input.ref }
      : { ...viewBody(input.view, callerThreadId, cwd), ...input.view === BASE_VIEW ? {} : { include: input.include } };
    return postWorkbenchAgentCommand("/api/git-checkpoint", { action: "arcHeld", ...view, contents: input.contents }, input.contents ? "native" : "json");
  },
});

const views = defineWorkbenchAgentCommand({
  description: "Print JSON with `views`: each thread whose live claims other views hold, with `threadId`, `title`, `intent`, `heldPaths` (files held) and `parentThreadId` (a subagent's parent, else null). Pass a listed id to `tree` or `held` `--view` to read that thread's view. Needs no caller.",
  effects: { idempotent: true, readOnly: true },
  forTools: true,
  helpGroups: ["git-arc"],
  mcpDeferred: true,
  words: ["git", "arc", "views"],
  usage: "wb git arc views",
  inputSchema: z.object({}).strict(),
  parseCliArgs(args) {
    if (args.length) throw new Error("Git arc views accepts no paths or flags.");
    return {};
  },
  buildRequest(_input, { cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", { action: "arcViews", cwd }, "json");
  },
});

const check = defineWorkbenchAgentCommand({
  description: "Print JSON with each path's claim state for the caller, for tools that write files from an agent's shell and must pick what they may touch, and for coordinators checking a brief's files before spawning: `denial` (workflow mode or no active arc: write nothing Git-visible) and `paths` of `{ path, state }` echoing each given path (absolute or project-root-relative), state `claimed`, `ignored` (writable now), `unclaimed` (writable after `wb git arc claims --inherit -- <path>`, including new files), `held` (another thread, with `threadId` and `owner`), `planned` (unclaimed, but another thread's inactive plan covers it, with `threadId` and `owner`), `dirty` (unowned changes), `frozen` (in the caller's unsealed pending proposal, with `proposalId`) or `sliced` (a task slice holds it, with `sliceId`). Changes nothing; a tool writing every path should claim directly, since claims are atomic.",
  effects: { idempotent: true, readOnly: true },
  forTools: true,
  // Deferred: no preloaded tool list carries it, but mcp_call and tool authors' scripts reach it.
  helpGroups: ["git-arc"],
  mcpDeferred: true,
  words: ["git", "arc", "check"],
  usage: "wb git arc check -- <path> [<path>...]",
  inputSchema: z.object({ paths: paths.min(1) }).strict(),
  parseCliArgs(args) {
    return { paths: new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths(args, {}), { trailing: true }).trailing };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/git-checkpoint", { action: "arcCheck", ...baseBody(callerThreadId, cwd), paths: input.paths }, "json");
  },
});

export const WORKBENCH_GIT_ARC_COMMANDS = [
  ...WORKBENCH_GIT_PLAN_COMMANDS,
  start,
  wait,
  continueArc,
  claims,
  adopt,
  status,
  editStart,
  editView,
  editApply,
  editRevert,
  editEnd,
  release,
  stashArc,
  unstashArc,
  stashDirt,
  unstashDirt,
  stack,
  unstack,
  restack,
  ...HISTORY_COMMANDS,
  inspectionCommand("compare"),
  inspectionCommand("diff"),
  tree,
  held,
  views,
  check,
  ...WORKBENCH_GIT_ARC_PROPOSAL_COMMANDS,
  rescind,
  restore,
] as const;
